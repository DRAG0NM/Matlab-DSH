/**
 * MATLAB Drive → 本地 的文件回传通道。
 *
 * 为什么不能用「Files 面板右键下载」：实测面板目录与上传落点会漂移、后台页面会
 * 停更（docs/FINDINGS.md §12），下载链路不可靠。这里改用一条**不依赖 UI 状态**
 * 的通道：MATLAB 侧把文件按块 base64 打到命令行窗口，驱动器边打边读，最后用
 * 「总字节数 + 字节和」在本地校验，不完整就整次重读。
 *
 * 速度量级：约 1.5–2 KB/s（20KB 文件 ~13s），所以只适合中小产物的快速取回；
 * 超大文件应让用户手动从 MATLAB Drive 下载。
 *
 * 关键细节：
 *   - helper 函数名带唯一 token（文件名随之变化），避免「替换文件」对话框和旧副本；
 *   - helper 上传后按递归 dir 检索 + 最新 mtime 定位，兼容上传落点漂移；
 *   - Unicode 路径编码为纯 ASCII MATLAB 表达式。
 */

import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { hasControlCharacters, randomToken, sleep, throwIfAborted, toMatlabCharExpr } from '../utils.js';
import { MatlabError } from './errors.js';
import {
  ensureIde,
  openOnlineSession,
  READ_WINDOW,
  waitForIdeReady,
  waitForUploadInput,
  refreshOnlineIdeContext,
  isInvalidExecutionContextError,
  type SessionConnection,
} from './session.js';
import { focusCommandWindow, typeAndVerify } from './run.js';

/** 回读参数。 */
export interface ReadRemoteOptions {
  /** MATLAB Drive 里的路径（绝对路径或相对当前文件夹），允许 Unicode。 */
  remotePath: string;
  connection?: SessionConnection;
  outDir?: string;
  /** 整体超时（含上传与最多 3 次重读），默认 180s。 */
  timeoutMs?: number;
  /** 允许回读的最大字节数，默认 256KB。 */
  maxBytes?: number;
  /**
   * 回读成功后清理本次上传的一次性 helper（`dsh_readfile_<tok>.m`）。
   * 缺省视为 true；在本次回读结束后清理，所有重试共用同一个 helper。
   * `.log` 与用户文件永远不动。
   */
  cleanupTempScripts?: boolean;
  /** 可选取消信号：DSH 宿主取消任务时立即停止上传/输入/轮询。 */
  signal?: AbortSignal;
}

/** 回读结果。 */
export interface ReadRemoteResult {
  data: Buffer;
  /** 实际重读次数（1 表示一次成功）。 */
  attempts: number;
  /** 本地保存路径。 */
  savedPath: string;
}

/** 一条回读块。 */
export interface ReadBlock {
  len: number;
  payload: string;
}

/** 从命令行窗口文本里累积解析出的回读状态。 */
export interface ParsedRead {
  blocks: Map<number, ReadBlock>;
  total: number | null;
  checksum: number | null;
  error: string | null;
  done: boolean;
}

const HELPER_TEMPLATE = fileURLToPath(new URL('../../matlab/dsh_readfile.m', import.meta.url));
const DEFAULT_MAX_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 180_000;
export const READ_BLOCK_BYTES = 480;
const POLL_MS = 50;
/** 每轮重读的块间隔（秒）：校验失败时放慢一点，降低漏块概率。 */
export const READ_ATTEMPT_PAUSES = [0.08, 0.16, 0.30] as const;
const MAX_ATTEMPTS = READ_ATTEMPT_PAUSES.length;

const CHECKSUM_MOD = 2147483647;

/** 校验和：字节和 mod (2^31-1)，与 matlab/dsh_readfile.m 保持一致。 */
export function readChecksum(data: Buffer): number {
  let sum = 0;
  for (const byte of data) sum += byte;
  return sum % CHECKSUM_MOD;
}

/** 把 helper 模板改造成带唯一函数名的版本（文件名必须与函数名一致）。 */
export function prepareReadHelper(template: string, functionName: string): string {
  const patched = template.replace('function dsh_readfile(', `function ${functionName}(`);
  if (patched === template) throw new Error('dsh_readfile.m 模板缺少 function dsh_readfile( 声明');
  return patched;
}

/** 构造读取命令：按最新 mtime 找到刚上传的 helper，addpath 后调用。 */
export function buildReadCommand(
  functionName: string,
  remotePath: string,
  token: string,
  options: { maxBytes: number; blockBytes: number; pauseSeconds: number },
): string {
  return [
    'clc',
    'try',
    `dshv_rd_r = dir('**/${functionName}.m')`,
    // 上传落点跟随 Files 面板目录，可能与 pwd 漂移（FINDINGS §12）：
    // 当前目录子树找不到时再按 Drive 根检索一次，之后仍取最新副本。
    `if isempty(dshv_rd_r), dshv_rd_r = dir('/MATLAB Drive/**/${functionName}.m'); end`,
    `[~, dshv_rd_i] = max([dshv_rd_r.datenum])`,
    `dshv_rd_oldpath = addpath(dshv_rd_r(dshv_rd_i).folder, '-begin')`,
    `${functionName}(${toMatlabCharExpr(remotePath)}, '${token}', ${options.blockBytes}, ${options.pauseSeconds}, ${options.maxBytes})`,
    'catch dshv_rd_error',
    `fprintf('[DSH:RD:%s:error]%s\\n', '${token}', dshv_rd_error.message)`,
    'end',
    'clear dshv_rd_r dshv_rd_i dshv_rd_oldpath dshv_rd_error',
  ].join('; ');
}

/**
 * 构造「删除本次一次性 helper」的命令。
 *
 * 优先用 which 找已加载的 helper。上传后尚未执行读取命令时按精确文件名查找。
 */
export function buildReadHelperCleanupCommand(functionName: string): string {
  const escaped = functionName.replace(/'/g, "''");
  return [
    'try',
    `dshv_rd_p = which('${escaped}')`,
    `if ~isempty(dshv_rd_p), delete(dshv_rd_p); else`,
    `dshv_rd_r = dir('**/${escaped}.m')`,
    `if isempty(dshv_rd_r), dshv_rd_r = dir('/MATLAB Drive/**/${escaped}.m'); end`,
    'for dshv_rd_i = 1:numel(dshv_rd_r), if ~dshv_rd_r(dshv_rd_i).isdir, delete(fullfile(dshv_rd_r(dshv_rd_i).folder, dshv_rd_r(dshv_rd_i).name)); end; end',
    'end',
    'catch',
    'end',
    'clear dshv_rd_p dshv_rd_r dshv_rd_i',
  ].join('; ');
}

/** 解析一行命令行输出，累积到 ParsedRead（纯函数，便于单测）。 */
export function parseReadWindow(text: string, token: string, into?: ParsedRead): ParsedRead {
  const state: ParsedRead = into ?? { blocks: new Map(), total: null, checksum: null, error: null, done: false };
  const prefix = `[DSH:RD:${token}:`;
  for (const rawLine of text.split(/\r?\n/)) {
    const index = rawLine.indexOf(prefix);
    if (index < 0) continue;
    const line = rawLine.slice(index);
    const block = /^\[DSH:RD:[^:]+:(\d{4,}):(\d+)\](.*)$/.exec(line);
    if (block) {
      const number = Number(block[1]);
      const len = Number(block[2]);
      const payload = block[3];
      // 同一块可能被重复看到：保留最完整的一份。
      const known = state.blocks.get(number);
      if (!known || known.payload.length < payload.length) state.blocks.set(number, { len, payload });
      continue;
    }
    const total = /^\[DSH:RD:[^:]+:total\](\d+):(\d+)\s*$/.exec(line);
    if (total) {
      state.total = Number(total[1]);
      state.checksum = Number(total[2]);
      continue;
    }
    const error = /^\[DSH:RD:[^:]+:error\](.*)$/.exec(line);
    if (error) {
      state.error = error[1].trim();
      state.done = true;
      continue;
    }
    if (line.startsWith(`[DSH:RD:${token}:end]`)) state.done = true;
  }
  return state;
}

/**
 * 校验并组装回读结果；不完整时返回 null（调用方重读）。
 * 校验三项：块序号连续、每块解码后长度与声明一致、总长度与校验和一致。
 */
export function decodeReadResult(state: ParsedRead): Buffer | null {
  if (state.error || state.total === null || state.checksum === null) return null;
  const total = state.total;
  const indices = [...state.blocks.keys()].sort((a, b) => a - b);
  if (total === 0) {
    if (indices.length !== 0) return null;
    return readChecksum(Buffer.alloc(0)) === state.checksum ? Buffer.alloc(0) : null;
  }
  if (!indices.length) return null;
  if (indices[0] !== 1) return null;
  if (indices[indices.length - 1] !== indices.length) return null;
  const parts: Buffer[] = [];
  for (const index of indices) {
    const block = state.blocks.get(index);
    if (!block) return null;
    const data = Buffer.from(block.payload, 'base64');
    if (data.length !== block.len) return null;
    parts.push(data);
  }
  const data = Buffer.concat(parts);
  if (data.length !== total) return null;
  if (readChecksum(data) !== state.checksum) return null;
  return data;
}

/** 文件名安全化（只用于本地保存，保留可读性）。 */
export function safeLocalName(remotePath: string): string {
  const leaf = remotePath.split(/[\\/]/).pop() || 'artifact';
  const cleaned = leaf.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
  return cleaned.length ? cleaned : 'artifact';
}

/** 回读的默认本地目录。 */
export function defaultArtifactDir(): string {
  return join(homedir(), '.dsh', 'browser-lab', 'artifacts');
}

async function writeUniqueArtifact(dir: string, base: string, data: Buffer): Promise<string> {
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  for (;;) {
    const candidate = join(dir, base);
    try {
      const handle = await open(candidate, 'wx');
      try {
        await handle.writeFile(data);
      } finally {
        await handle.close();
      }
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      base = `${stem}-${randomToken().slice(0, 8)}${ext}`;
    }
  }
}

/** 打开会话并准备（IDE 就绪、结构完整）。 */
async function openReadySession(openSession: typeof openOnlineSession, connection: SessionConnection | undefined, signal?: AbortSignal) {
  throwIfAborted(signal);
  const session = await openSession({ ...(connection ?? {}), signal });
  try {
    await ensureIde(session, signal);
    await waitForIdeReady(session, 10_000, signal);
    return session;
  } catch (error) {
    session.cdp.close();
    throw error;
  }
}

/** 上传一个本地文件到 MATLAB Online（落到 Files 面板当前目录）。 */
async function uploadFile(
  session: Awaited<ReturnType<typeof openReadySession>>,
  localPath: string,
  getContextId: () => number,
  refreshContext: () => Promise<number>,
  signal?: AbortSignal,
): Promise<void> {
  let contextId = getContextId();
  // 冷启动时命令行结构已出现，但 #fileupload 还会晚几秒挂载：先等它就绪，
  // 避免上传直接报 "file input selector did not resolve"（与 run.ts 同一处理）。
  try {
    await waitForUploadInput(session.cdp, contextId, 6000, signal);
  } catch (error) {
    throwIfAborted(signal);
    if (!isInvalidExecutionContextError(error)) throw error;
    contextId = await refreshContext();
    await waitForUploadInput(session.cdp, contextId, 6000, signal);
  }
  // File chooser interaction may already have taken effect when its CDP response is lost.
  // Do not retry setFileInput after an execution-context failure.
  await session.cdp.setFileInput('#fileupload', [localPath], contextId, signal);
}

/** 等待命令行窗口出现回读结束标记，边读边累积块。 */
async function collectRead(
  session: Awaited<ReturnType<typeof openReadySession>>,
  token: string,
  timeoutMs: number,
  getContextId: () => number,
  refreshContext: () => Promise<number>,
  signal?: AbortSignal,
): Promise<ParsedRead> {
  const deadline = Date.now() + timeoutMs;
  const state: ParsedRead = { blocks: new Map(), total: null, checksum: null, error: null, done: false };
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    let text: unknown;
    try {
      text = await session.cdp.eval(READ_WINDOW, getContextId(), { signal });
    } catch (error) {
      throwIfAborted(signal);
      if (!isInvalidExecutionContextError(error)) throw error;
      const contextId = await refreshContext();
      text = await session.cdp.eval(READ_WINDOW, contextId, { signal });
    }
    if (typeof text === 'string') parseReadWindow(text, token, state);
    if (state.done) return state;
    await sleep(POLL_MS, signal);
  }
  return state;
}

/**
 * 回读结束后删除本次上传的一次性 helper。
 *
 * 只按 helper 的精确函数名删除（文件名带唯一 token），不碰用户文件与 .log；
 * 命令失败或 helper 已被移走都不影响已经回读的数据。
 */
async function cleanupReadHelper(
  session: Awaited<ReturnType<typeof openReadySession>>,
  ctxId: number,
  helperName: string,
  refreshContext: () => Promise<number>,
  signal?: AbortSignal,
): Promise<void> {
  let contextId = ctxId;
  try {
    await focusCommandWindow(session.cdp, contextId, signal);
  } catch (error) {
    throwIfAborted(signal);
    if (!isInvalidExecutionContextError(error)) throw error;
    contextId = await refreshContext();
  }
  await typeAndVerify(session.cdp, contextId, buildReadHelperCleanupCommand(helperName), 2, signal, refreshContext);
  await session.cdp.press('Enter', signal);
  // 给命令行一点时间执行 delete，避免紧接着的下一次输入与它抢焦点。
  await sleep(250, signal);
}

/**
 * 从 MATLAB Online 回读一个文件到本地。
 *
 * @throws MatlabError `read-failed`（含「文件不存在」「超过上限」「内容不完整」）
 */
export async function readRemoteFile(
  options: ReadRemoteOptions,
  deps: { openSession?: typeof openOnlineSession; helperTemplate?: string } = {},
): Promise<ReadRemoteResult> {
  if (!options.remotePath || hasControlCharacters(options.remotePath)) {
    throw new MatlabError(
      'read-failed',
      '远程路径不能为空或包含控制字符。',
      '传入不含换行或控制字符的 MATLAB Drive 路径。',
    );
  }
  const connection = options.connection ?? {};
  const signal = options.signal ?? connection.signal;
  throwIfAborted(signal);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const session = await openReadySession(deps.openSession ?? openOnlineSession, connection, signal);
  const initialContextId = session.ide?.id;
  if (initialContextId === undefined) throw new MatlabError('needs-login', 'MATLAB Online IDE 未就绪。', '打开 MATLAB Online 后重试。');
  let contextId = initialContextId;
  const refreshContext = async (): Promise<number> => {
    const refreshed = await refreshOnlineIdeContext(session, connection.frame, signal);
    contextId = refreshed.id;
    await focusCommandWindow(session.cdp, contextId, signal);
    return contextId;
  };
  const focusWithRefresh = async (): Promise<void> => {
    try {
      await focusCommandWindow(session.cdp, contextId as number, signal);
    } catch (error) {
      throwIfAborted(signal);
      if (!isInvalidExecutionContextError(error)) throw error;
      await refreshContext();
    }
  };
  let uploadedHelper: string | undefined;
  try {
    throwIfAborted(signal);
    const helperName = `dsh_readfile_${randomToken()}`;
    const template = await readFile(deps.helperTemplate ?? HELPER_TEMPLATE, 'utf8');
    const helperPath = join(tmpdir(), `${helperName}.m`);
    await writeFile(helperPath, prepareReadHelper(template, helperName), 'utf8');
    try {
      await uploadFile(session, helperPath, () => contextId, refreshContext, signal);
      uploadedHelper = helperName;
      await sleep(1200, signal);
    } finally {
      await rm(helperPath, { force: true });
    }

    const deadline = Date.now() + timeoutMs;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      throwIfAborted(signal);
      if (Date.now() > deadline) break;
      const token = randomToken();
      const command = buildReadCommand(helperName, options.remotePath, token, {
        maxBytes,
        blockBytes: READ_BLOCK_BYTES,
        pauseSeconds: READ_ATTEMPT_PAUSES[attempt - 1],
      });
      await focusWithRefresh();
      await typeAndVerify(session.cdp, contextId, command, 2, signal, refreshContext);
      await session.cdp.press('Enter', signal);

      const state = await collectRead(
        session,
        token,
        Math.max(1, deadline - Date.now()),
        () => contextId as number,
        refreshContext,
        signal,
      );
      if (state.error) {
        throw new MatlabError(
          'read-failed',
          `MATLAB 侧读取失败：${state.error}`,
          '确认文件在当前文件夹或 /MATLAB Drive 里，并检查路径拼写。',
        );
      }
      const data = decodeReadResult(state);
      if (data) {
        const dir = options.outDir ?? defaultArtifactDir();
        await mkdir(dir, { recursive: true });
        const savedPath = await writeUniqueArtifact(dir, safeLocalName(options.remotePath), data);
        return { data, attempts: attempt, savedPath };
      }
      // 未收全：换新 token 重读（块间隔逐次放慢）。每轮命令本身以 clc 开头，
      // 无需在浏览器 JS 上下文里再 eval 一次 clc。
      throwIfAborted(signal);
      await sleep(300, signal);
    }
    throw new MatlabError(
      'read-failed',
      `回读 ${options.remotePath} 时没有收齐全部数据（${MAX_ATTEMPTS} 次尝试）。`,
      '页面可能被后台节流导致漏块；保持 Edge 窗口可见、或把文件拆小后重试。',
    );
  } finally {
    if (uploadedHelper && options.cleanupTempScripts !== false) {
      const cleanupSignal = signal?.aborted ? AbortSignal.timeout(8_000) : signal;
      await cleanupReadHelper(session, contextId, uploadedHelper, refreshContext, cleanupSignal).catch(() => {});
    }
    session.cdp.close();
  }
}
