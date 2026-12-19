// MATLAB Online 执行原语
//
//   node lib/cli/mrun.js --code "disp(1+1)"
//   node lib/cli/mrun.js --file C:\path\to\script.m [--cwd "/MATLAB Drive/实验1"]
//   node lib/cli/mrun.js --code "..." --timeout 300
//
// 工作机制：
//   1. 找到 MATLAB Online 的 IDE iframe 执行上下文；
//   2. 上传 helper `matlab/dsh_run.m`（隔离工作区 + 哨兵包裹 + try/catch）；
//   3. 上传目标 .m 脚本（--code 模式则先写成临时文件再上传）；
//   4. 输入短命令 `clc; dsh_run('<脚本>','<token>')`；
//   5. 轮询命令行窗口文本，取最后一个开始/结束哨兵之间的内容；
//   6. 打印结果。
//
// 为什么用 helper 而不是把代码直接敲进去：
//   - 长代码逐字符输入太慢且易错；
//   - 脚本在函数工作区执行，脚本里的 clear 不会清掉哨兵变量；
//   - try/catch 保证脚本报错时结束哨兵仍会打印（否则只能等超时）。
//
// 为什么不用 .liveOutputRegion：它只保留最后一块输出。
// .commandWindowView 的 innerText 保留完整滚动区，但末尾会镜像最后一块，
// 所以必须用 lastIndexOf 定位哨兵对。
//
// 退出码由 CLI 决定：0 成功；1 失败/超时；2 参数错误。

import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { hasControlCharacters, isPlainAscii, randomToken, sleep, throwIfAborted, toMatlabCharExpr } from '../utils.js';
import type { Cdp } from '../cdp/client.js';
import { MatlabError } from './errors.js';
import {
  CMD_WINDOW,
  READ_WINDOW,
  UPLOAD_INPUT,
  ensureIde,
  isIdeReady,
  openOnlineSession,
  waitForIdeReady,
  waitForUploadInput,
  refreshOnlineIdeContext,
  isInvalidExecutionContextError,
  buildHashFromUrl,
  readIdeUrl,
  resolveConnection,
  type SessionConnection,
} from './session.js';

/** 连接参数（CLI 从 CDP_PORT / CDP_MATCH / MATLAB_FRAME 环境变量读取后传入）。 */
export type RunConnection = SessionConnection;

export type RunMode = 'code' | 'file' | 'run' | 'cd' | 'raw' | 'help' | null;

/** 解析后的 CLI 参数。 */
export interface RunOptions {
  mode: RunMode;
  value: string | null;
  timeoutMs: number;
  cwd: string | null;
  quiet: boolean;
  /** 额外要上传的本地文件（与主脚本一起落到 MATLAB Online 的当前上传目录）。 */
  uploadFiles?: readonly string[];
  /**
   * 运行成功后清理插件生成的一次性脚本（只有 code 模式会生效；file/run 模式
   * 永远不删用户文件）。缺省视为 true。
   */
  cleanupTempScripts?: boolean;
  /** Keep script variables in MATLAB's base workspace for this run. */
  persistWorkspace?: boolean;
  /** 可选取消信号。 */
  signal?: AbortSignal;
}

/** Injectable session seams for deterministic online execution tests. */
export interface RunRemoteDeps {
  openSession?: typeof openOnlineSession;
  readIdeUrl?: typeof readIdeUrl;
  helperPath?: string;
}

/** 执行结果；CLI 负责把它翻译成 stdout / stderr / 退出码。 */
export type RunOutcome =
  | { kind: 'raw-ok'; output: string }
  | { kind: 'raw-timeout'; output: string }
  | {
      kind: 'ok';
      output: string;
      logName: string | null;
      fullChars: number | null;
      /** local 后端产物的完整路径；online 没有这个字段。 */
      logPath?: string | null;
      /** 本次结果由哪个后端产生；缺省按 online 处理。 */
      backend?: 'online' | 'local';
    }
  | { kind: 'timeout'; output: string }
  | { kind: 'pwd'; pwd: string };

export interface SentinelWaitOk {
  status: 'ok';
  output: string;
}

export interface SentinelWaitTimeout {
  status: 'timeout';
  output: string;
}

export type SentinelWaitResult = SentinelWaitOk | SentinelWaitTimeout;

/** 解析 CLI 参数；未知参数直接抛错（CLI 会打印 `[mrun] ERROR:`）。 */
export function parseArgs(argv: string[]): RunOptions {
  const out: RunOptions = { mode: null, value: null, timeoutMs: 180000, cwd: null, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--code') out.mode = 'code', out.value = argv[++i] ?? null;
    else if (a === '--file') out.mode = 'file', out.value = argv[++i] ?? null;
    else if (a === '--run') out.mode = 'run', out.value = argv[++i] ?? null;
    else if (a === '--cd') out.mode = 'cd', out.value = argv[++i] ?? null;
    else if (a === '--raw') out.mode = 'raw', out.value = argv[++i] ?? null;
    else if (a === '--cwd') out.cwd = argv[++i] ?? null;
    else if (a === '--timeout') {
      const raw = argv[++i];
      const value = Number(raw);
      if (raw === undefined || !Number.isFinite(value) || value <= 0) {
        throw new Error('invalid --timeout value: must be a positive finite number');
      }
      out.timeoutMs = value * 1000;
    }
    else if (a === '--quiet') out.quiet = true;
    else if (a === '--help' || a === '-h') out.mode = 'help';
    else throw new Error('unknown argument: ' + a);
  }
  return out;
}

/** 本次运行的哨兵对（唯一 token 防止读到历史输出）。 */
export function sentinelMarks(token: string): { begin: string; end: string } {
  return { begin: `<<<DSH:B:${token}>>>`, end: `<<<DSH:E:${token}>>>` };
}

/**
 * 构造 `--raw` 模式下逐字符敲入的命令。
 *
 * 哨兵在 MATLAB 运行时才拼接（`['<<<DSH',':B:',...]`），回显里不会出现完整
 * 哨兵，避免把命令回显误当成执行结果。
 */
export function buildRawCommand(token: string, code: string): string {
  return `clc; fprintf('%s\\n', ['<<<DSH',':B:','${token}','>>>']); ${code}; fprintf('\\n%s\\n', ['<<<DSH',':E:','${token}','>>>'])`;
}

/**
 * 从命令行窗口文本里提取开始/结束哨兵之间的内容。
 *
 * 返回 null 表示还没看到结束哨兵（继续轮询）。
 */
export function extractSentinelOutput(windowText: string, begin: string, end: string): string | null {
  const ei = windowText.lastIndexOf(end);
  if (ei < 0) return null;
  // 命令行窗口只保留约 900 字符滚动区，长输出会把开始哨兵挤出窗口，
  // 因此结束哨兵才是可靠的完成信号；完整输出由 dsh_run 写入 .log 文件。
  const bi = windowText.lastIndexOf(begin);
  const body = bi >= 0 && bi < ei ? windowText.slice(bi + begin.length, ei) : windowText.slice(0, ei);
  return body.trim();
}

/**
 * 解析 dsh_run 写在窗口摘要里的日志信息。
 *
 * helper 输出 `[dsh_run] 完整输出已写入 <文件>（<N> 字符[，已省略前面 <N> 字符]）`；
 * 窗口里只显示末尾若干行，N 大于窗口字数时说明输出被截断。
 */
export function parseRunMarker(text: string): { logName: string | null; fullChars: number | null } {
  const match = /\[dsh_run\][ \t]*完整输出已写入[ \t]+([^\r\n]+?)[ \t]*（\s*(\d+)\s*字符(?:，已省略前面\s*\d+\s*字符)?）/.exec(text);
  if (!match) return { logName: null, fullChars: null };
  return { logName: match[1], fullChars: Number(match[2]) };
}

/**
 * 解析 dsh_run 摘要中的显式省略标记。
 *
 * helper 只在**确实截取**时输出 `[dsh_run] ...已省略前面 N 字符`（N 按 MATLAB
 * numel 计）；短输出没有该标记。这比"完整字符数 - 窗口文本长度"的启发式可靠，
 * 不会把正常短输出误报成截断。
 */
export function parseOmittedChars(text: string): number | null {
  const match = /\[dsh_run\][^\r\n]*已省略前面\s*(\d+)\s*字符/.exec(text);
  if (!match) return null;
  return Number(match[1]);
}

/**
 * 判断一次执行输出是否像「上传的脚本没在 pwd 里」。
 *
 * 实测坑：`#fileupload` 的落点跟随 Files 面板的当前文件夹，而面板目录与
 * MATLAB 的 `pwd` 可能漂移（例如脚本里 cd 过、页面曾被后台节流）。
 * 这时 dsh_run 会报「未找到 <脚本名>」。本函数只做语言容忍的文本判断，
 * 命中后用一次带检索的重试自愈（脚本从未执行过，重试不会产生重复副作用）。
 */
export function looksLikeMissingUpload(output: string, scriptName: string): boolean {
  if (!output.includes(scriptName)) return false;
  return /未找到|找不到|not\s*found|cannot\s+find|no such file|未定义函数|undefined function/i.test(output);
}

/** 构造「从任意目录找回上传文件并执行」的自愈命令。 */
export function buildSearchRunCommand(
  scriptName: string,
  token: string,
  cleanupScript = false,
  persistBase = false,
): string {
  const scriptExpr = toMatlabCharExpr(scriptName);
  const command = [
    'clc',
    `dshv_files = [dir(${toMatlabCharExpr(`**/${scriptName}`)}); dir(${toMatlabCharExpr(`/MATLAB Drive/**/${scriptName}`)})]`,
    "if ~isempty(dshv_files), dshv_script_prev_path = addpath(dshv_files(1).folder, '-begin'); end",
    `dshv_script_path = ${scriptExpr}`,
    `if ~isempty(dshv_files), dshv_script_path = fullfile(dshv_files(1).folder, ${scriptExpr}); end`,
    'clear dshv_files dshv_script_prev_path',
  ];
  command.push(
    ...helperVersionGate(
      token,
      `dsh_run(dshv_script_path, '${token}', dshv_orig_pwd, ${cleanupScript ? 'true' : 'false'}, ${persistBase ? 'true' : 'false'})`,
    ),
    'clear dshv_script_path',
  );
  return command.join('; ');
}

export interface UploadAlias {
  alias: string;
  originalName: string;
}

export function buildUploadAliasCleanupCommand(aliases: readonly UploadAlias[]): string {
  const suffix = randomToken();
  const found = `dshv_alias_found_${suffix}`;
  const index = `dshv_alias_index_${suffix}`;
  const lines: string[] = [];
  for (const { alias } of aliases) {
    const expr = toMatlabCharExpr(alias);
    lines.push(`${found} = dir(${expr})`);
    lines.push(`if isempty(${found}), ${found} = dir(${toMatlabCharExpr(`/MATLAB Drive/**/${alias}`)}); end`);
    lines.push(`for ${index} = 1:numel(${found}), if ~${found}(${index}).isdir, delete(fullfile(${found}(${index}).folder, ${found}(${index}).name)); end; end`);
  }
  lines.push(`clear ${found} ${index}`);
  return lines.join('; ');
}

/**
 * 构造 code 模式（上传临时脚本后按名运行）的短命令。
 *
 * cleanupScript 只应在 code 模式为 true：file/run 模式传入的脚本可能是用户自己的
 * .m，绝不能删。dsh_run 的第 4 个参数默认 false，这里显式写成 true/false 便于排查。
 */
export function buildCodeRunCommand(
  scriptName: string,
  token: string,
  options: { cwd?: string | null; cleanupScript?: boolean; persistBase?: boolean } = {},
): string {
  const command = ['clc'];
  const scriptExpr = toMatlabCharExpr(scriptName);
  if (options.cwd) command.push(`cd(${toMatlabCharExpr(options.cwd)})`);
  command.push(
    'dshv_run_dir = pwd',
    `dshv_script_path = which(${scriptExpr})`,
    `if isempty(dshv_script_path), dshv_script_info = dir(${scriptExpr}); if ~isempty(dshv_script_info), dshv_script_path = fullfile(dshv_script_info(1).folder, dshv_script_info(1).name); else, dshv_script_path = ${scriptExpr}; end, end`,
    ...helperVersionGate(
      token,
      `dsh_run(dshv_script_path, '${token}', dshv_run_dir, ${options.cleanupScript === true ? 'true' : 'false'}, ${options.persistBase === true ? 'true' : 'false'})`,
    ),
    'clear dshv_run_dir dshv_script_path dshv_script_info',
  );
  return command.join('; ');
}

/**
 * 判断超时输出里是否像「helper 根本没上传成功」。
 *
 * 上传目标目录失效（例如 Files 面板停在已删除的文件夹）时，命令行会报
 * `函数或变量 'dsh_run' 无法识别`，而且不会打印结束哨兵，只能等超时。
 * 命中时给出「刷新页面」这种真正能解决问题的提示。
 */
export function looksLikeMissingHelper(output: string): boolean {
  if (hasMissingRunHelperMarker(output)) return true;
  if (!output.includes('dsh_run')) return false;
  return /无法识别|未定义函数或变量|is not recognized|undefined function|is not defined/i.test(output);
}

/**
 * 上传模式下驱动器写在命令行窗口里的「脚本没找到」标记。
 *
 * 上传落点跟随 Files 面板目录，可能和 pwd 漂移；文件模式下命令会先递归检索
 * 脚本，找不到就打印这个标记并补一个结束哨兵，避免驱动器干等超时。
 */
export const UPLOAD_MISS_MARKER = 'DSH-UPLOAD-MISS';
const ALIAS_RESTORE_FAILED = 'DSH-ALIAS-RESTORE-FAILED';
export const RUN_HELPER_VERSION = 'wave3-p3';
export const RUN_HELPER_VERSION_MARKER = `% DSH_RUN_VERSION=${RUN_HELPER_VERSION}`;

const runHelperCache = new Set<string>();

function helperCacheKey(
  connection: RunConnection,
  session: Awaited<ReturnType<typeof openOnlineSession>>,
  ideUrl: string | null,
): string {
  const resolved = resolveConnection(connection);
  return [
    resolved.port,
    session.page.id ?? session.page.webSocketDebuggerUrl,
    resolved.frame,
    buildHashFromUrl(ideUrl) ?? ideUrl ?? '',
    RUN_HELPER_VERSION,
  ].join('|');
}

function helperVersionGate(token: string, invocation: string): string[] {
  const escapedBegin = `['<<<DSH',':B:','${token}','>>>']`;
  const escapedEnd = `['<<<DSH',':E:','${token}','>>>']`;
  return [
    "dshv_prev_path = addpath('/MATLAB Drive', '-begin')",
    'clear dsh_run',
    "dshv_orig_pwd = pwd",
    "dshv_run_path = '/MATLAB Drive/dsh_run.m'",
    "dshv_run_ok = exist(dshv_run_path, 'file') == 2",
    'if dshv_run_ok',
    'try',
    'dshv_run_s = fileread(dshv_run_path)',
    `dshv_run_ok = ~isempty(strfind(dshv_run_s, '${RUN_HELPER_VERSION_MARKER}'))`,
    'catch',
    'dshv_run_ok = false',
    'end',
    'end',
    'if dshv_run_ok',
    'try',
    "cd('/MATLAB Drive')",
    invocation,
    "if exist('dshv_orig_pwd', 'var'), cd(dshv_orig_pwd); end",
    'catch dshv_run_error',
    "if exist('dshv_orig_pwd', 'var'), cd(dshv_orig_pwd); end",
    'rethrow(dshv_run_error)',
    'end',
    'else',
    `fprintf('%s\\n', ${escapedBegin})`,
    "fprintf('<<<DSH:HELPER:MISSING>>>\\n')",
    `fprintf('%s\\n', ${escapedEnd})`,
    'end',
    'clear dshv_orig_pwd dshv_run_path dshv_run_ok dshv_run_s dshv_run_error dshv_prev_path',
  ];
}

/** Install only the current helper version into the Drive root, independent of upload cwd. */
export function buildInstallRunHelperCommand(token: string): string {
  return [
    'clc',
    "dshv_root = '/MATLAB Drive/dsh_run.m'",
    "dshv_r = [dir('/MATLAB Drive/dsh_run.m'); dir('dsh_run.m')]",
    'dshv_h = dshv_r([])',
    'for dshv_k = 1:numel(dshv_r)',
    'dshv_p = fullfile(dshv_r(dshv_k).folder, dshv_r(dshv_k).name)',
    `try, if isempty(dshv_h) && ~isempty(strfind(fileread(dshv_p), '${RUN_HELPER_VERSION_MARKER}')), dshv_h = [dshv_h; dshv_r(dshv_k)]; end, catch, end`,
    'end',
    'if isempty(dshv_h)',
    "dshv_r = dir('/MATLAB Drive/**/dsh_run.m')",
    'for dshv_k = 1:numel(dshv_r)',
    'dshv_p = fullfile(dshv_r(dshv_k).folder, dshv_r(dshv_k).name)',
    `try, if isempty(dshv_h) && ~isempty(strfind(fileread(dshv_p), '${RUN_HELPER_VERSION_MARKER}')), dshv_h = [dshv_h; dshv_r(dshv_k)]; end, catch, end`,
    'end',
    'end',
    'if isempty(dshv_h)',
    `fprintf('%s\\n', ['<<<DSH',':B:','${token}','>>>'])`,
    "fprintf('<<<DSH:HELPER:MISSING>>>\\n')",
    `fprintf('%s\\n', ['<<<DSH',':E:','${token}','>>>'])`,
    'else',
    '[~, dshv_i] = max([dshv_h.datenum])',
    'dshv_source = fullfile(dshv_h(dshv_i).folder, dshv_h(dshv_i).name)',
    "if ~strcmp(dshv_source, dshv_root), copyfile(dshv_source, dshv_root, 'f'); end",
    "dshv_prev_path = addpath('/MATLAB Drive', '-begin')",
    'clear dsh_run',
    "dshv_ready = exist(dshv_root, 'file') == 2",
    'if dshv_ready',
    'try',
    'dshv_root_contents = fileread(dshv_root)',
    `dshv_ready = ~isempty(strfind(dshv_root_contents, '${RUN_HELPER_VERSION_MARKER}'))`,
    'catch',
    'dshv_ready = false',
    'end',
    'end',
    `fprintf('%s\\n', ['<<<DSH',':B:','${token}','>>>'])`,
    "if dshv_ready, fprintf('<<<DSH:HELPER:READY>>>\\n'); else, fprintf('<<<DSH:HELPER:MISSING>>>\\n'); end",
    `fprintf('%s\\n', ['<<<DSH',':E:','${token}','>>>'])`,
    'end',
    'clear dshv_root dshv_root_contents dshv_r dshv_h dshv_k dshv_p dshv_i dshv_source dshv_ready dshv_prev_path',
  ].join('; ');
}

export function hasMissingRunHelperMarker(output: string): boolean {
  return output.includes('<<<DSH:HELPER:MISSING>>>');
}

async function handleReplaceAll(
  cdp: Cdp,
  contextId: number,
  signal?: AbortSignal,
  refreshContext?: () => Promise<number>,
): Promise<void> {
  const readAndClick = (activeContextId: number): Promise<unknown> => cdp.eval(`(() => {
    const btns = [...document.querySelectorAll('button,[role=button],.dijitButtonNode')]
      .filter(e => e.getClientRects().length);
    const hit = btns.find(e => /全部替换|Replace All/.test(e.innerText || ''));
    if (!hit) return 'none';
    hit.click();
    return 'clicked';
  })()`, activeContextId, { signal });
  let replaced: unknown;
  try {
    replaced = await readAndClick(contextId);
  } catch (error) {
    throwIfAborted(signal);
    if (!refreshContext || !isInvalidExecutionContextError(error)) throw error;
    replaced = await readAndClick(await refreshContext());
  }
  if (replaced === 'clicked') await sleep(1200, signal);
}

async function uploadRunHelper(
  cdp: Cdp,
  helperPath: string,
  getContextId: () => number,
  refreshContext: () => Promise<number>,
  signal?: AbortSignal,
): Promise<void> {
  let contextId = getContextId();
  try {
    await waitForUploadInput(cdp, contextId, 6000, signal);
  } catch (error) {
    throwIfAborted(signal);
    if (!isInvalidExecutionContextError(error)) throw error;
    contextId = await refreshContext();
    await waitForUploadInput(cdp, contextId, 6000, signal);
  }
  await cdp.setFileInput(UPLOAD_INPUT, [helperPath], contextId, signal);
  await sleep(1200, signal);
  await handleReplaceAll(cdp, getContextId(), signal, refreshContext);
}

async function installRunHelper(
  cdp: Cdp,
  getContextId: () => number,
  refreshContext: () => Promise<number>,
  signal?: AbortSignal,
): Promise<void> {
  let contextId = getContextId();
  try {
    await focusCommandWindow(cdp, contextId, signal);
  } catch (error) {
    throwIfAborted(signal);
    if (!isInvalidExecutionContextError(error)) throw error;
    contextId = await refreshContext();
    await focusCommandWindow(cdp, contextId, signal);
  }
  const token = randomToken();
  await typeAndVerify(cdp, contextId, buildInstallRunHelperCommand(token), 2, signal, refreshContext);
  await cdp.press('Enter', signal);
  const installed = await waitForSentinels(cdp, getContextId(), token, 15_000, signal, refreshContext);
  if (installed.status !== 'ok' || !installed.output.includes('<<<DSH:HELPER:READY>>>')) {
    throw new MatlabError(
      'upload-failed',
      '上传的 dsh_run helper 没有安装到 MATLAB Drive 根目录，或版本校验失败。',
      '确认 MATLAB Drive 根目录可写后刷新页面重试。',
    );
  }
}

/**
 * 构造「上传后按名运行」的命令：递归找最新副本、临时 cd 到脚本目录再运行。
 *
 * 先搜当前工作目录子树，找不到再兜底搜 `/MATLAB Drive` 全盘，避免 `pwd`
 * 与 Files 面板落点目录在不同分支时误报失踪。用 mtime 选最新副本，防止
 * 同名旧副本干扰；临时 cd 是为了让脚本用相对路径访问同目录的数据文件。
 */
export function buildUploadRunCommand(
  scriptName: string,
  token: string,
  cwd?: string | null,
  persistBase = false,
  uploadAliases: readonly UploadAlias[] = [],
  originalScriptName = scriptName,
  companionNames: readonly string[] = [],
  cleanupScript = false,
  cleanupAliases = false,
): string {
  const endMark = `['<<<DSH',':E:','${token}','>>>']`;
  const uploadDir = 'dshv_upload_dir';
  const runDir = cwd ? toMatlabCharExpr(cwd) : uploadDir;
  const persist = persistBase ? 'true' : 'false';
  const normalRun = `dsh_run(fullfile(${uploadDir}, ${toMatlabCharExpr(scriptName)}), '${token}', ${runDir}, false, ${persist})`;
  const stagedNames = [scriptName, ...companionNames];
  const copyToRunDir = (from: string, to: string) =>
    `copyfile(fullfile(${uploadDir}, ${toMatlabCharExpr(from)}), fullfile(dshv_alias_run_dir, ${toMatlabCharExpr(to)}), 'f')`;
  const aliasPaths = cleanupAliases ? uploadAliases.flatMap(({ alias }) => [
    `fullfile(${uploadDir}, ${toMatlabCharExpr(alias)})`,
    `fullfile(dshv_alias_run_dir, ${toMatlabCharExpr(alias)})`,
  ]) : [];
  if (cleanupScript) aliasPaths.push(`fullfile(${uploadDir}, ${toMatlabCharExpr(scriptName)})`);
  const aliasRun = [
    'dshv_alias_ready = true',
    'try',
    `dshv_alias_run_dir = ${runDir}`,
    ...(cwd ? [
      "if ~startsWith(dshv_alias_run_dir, '/'), dshv_alias_run_dir = fullfile(dshv_orig_pwd, dshv_alias_run_dir); end",
      'cd(dshv_alias_run_dir)',
      'dshv_alias_run_dir = pwd',
      "cd('/MATLAB Drive')",
      `if ~strcmp(${uploadDir}, dshv_alias_run_dir), ${stagedNames.map((name) => copyToRunDir(name, name)).join('; ')}; end`,
    ] : []),
    ...uploadAliases.map(({ alias, originalName }) => copyToRunDir(alias, originalName)),
    'catch',
    'dshv_alias_ready = false',
    `fprintf('${ALIAS_RESTORE_FAILED}\\n')`,
    `fprintf('%s\\n', ${endMark})`,
    'end',
    'if dshv_alias_ready',
    `dsh_run(fullfile(dshv_alias_run_dir, ${toMatlabCharExpr(scriptName)}), '${token}', dshv_alias_run_dir, ${cleanupScript ? 'true' : 'false'}, ${persist}, ${toMatlabCharExpr(originalScriptName)}, {${aliasPaths.join(', ')}}, dshv_orig_pwd)`,
    'end',
    'clear dshv_alias_run_dir dshv_alias_ready',
  ];
  const command = [
    'clc',
    `dshv_files = dir(${toMatlabCharExpr(`**/${scriptName}`)})`,
    `if isempty(dshv_files), dshv_files = dir(${toMatlabCharExpr(`/MATLAB Drive/**/${scriptName}`)}); end`,
    'if isempty(dshv_files)',
    `fprintf('${UPLOAD_MISS_MARKER}\\n')`,
    `fprintf('%s\\n', ${endMark})`,
    'else',
    '[~, dshv_file_index] = max([dshv_files.datenum])',
    `${uploadDir} = dshv_files(dshv_file_index).folder`,
    `dshv_script_prev_path = addpath(${uploadDir}, '-begin')`,
    'clear dshv_files dshv_file_index dshv_script_prev_path',
    ...helperVersionGate(
      token,
      uploadAliases.length || (cwd && companionNames.length > 0) ? aliasRun.join('; ') : normalRun,
    ),
    'end',
    'clear dshv_files dshv_upload_dir',
  ];
  return command.join('; ');
}

/** 轮询命令行窗口，等结束哨兵出现（超时返回窗口末尾一段文本）。 */
export async function waitForSentinels(
  cdp: Cdp,
  ctxId: number,
  token: string,
  timeoutMs: number,
  signal?: AbortSignal,
  refreshContext?: () => Promise<number>,
): Promise<SentinelWaitResult> {
  const { begin, end } = sentinelMarks(token);
  const deadline = Date.now() + timeoutMs;
  let activeContextId = ctxId;
  let last = '';
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    let text: unknown;
    try {
      text = await cdp.eval(READ_WINDOW, activeContextId, { signal });
    } catch (error) {
      throwIfAborted(signal);
      if (!refreshContext || !isInvalidExecutionContextError(error)) throw error;
      activeContextId = await refreshContext();
      text = await cdp.eval(READ_WINDOW, activeContextId, { signal });
    }
    if (typeof text === 'string') last = text;
    if (typeof text === 'string') {
      const output = extractSentinelOutput(text, begin, end);
      if (output !== null) return { status: 'ok', output };
    }
    await sleep(350, signal);
  }
  return { status: 'timeout', output: last.trim().slice(-4000) };
}

/** 把焦点放到命令行窗口的 textarea 上；不是目标元素就拒绝输入。 */
export async function focusCommandWindow(cdp: Cdp, ctxId: number, signal?: AbortSignal): Promise<void> {
  const r = await cdp.eval(`(() => {
    const el = ${CMD_WINDOW};
    if (!el) return 'missing';
    el.focus();
    const active = document.activeElement;
    return active === el ? 'ok' : 'focus-failed:' + (active ? active.tagName + '/' + (active.getAttribute('aria-label') || '') : 'none');
  })()`, ctxId, { signal });
  if (r === 'missing') {
    throw new MatlabError(
      'ui-changed',
      '找不到 MATLAB Online 的命令行输入区（textarea.keyCapture）。',
      '用 matlab_session_status 检查页面结构；不要盲目输入，可能把字符打进用户的编辑器文件。',
    );
  }
  if (r !== 'ok') {
    throw new MatlabError(
      'focus-refused',
      `命令行窗口没有取得焦点（当前焦点：${String(r)}），拒绝输入。`,
      '把鼠标点进 MATLAB Online 的命令行窗口后重试。',
    );
  }
}

/**
 * 确保命令行是干净的，再输入新命令。
 *
 * 为什么需要：上一次调用如果留下未闭合的语句（例如语法错误后停在续行状态），
 * 下一条命令会被粘在同一行里，MATLAB 报"文本字符无效"，而错误信息看起来
 * 像是新命令的问题 —— 排查成本很高。
 *
 * 判定与中文界面无关：空闲时 textarea 的值是"提示符 + \n"，
 * 最后一段（换行之后）为空；有残留输入时最后一段非空。
 */
export async function ensureCleanCommandLine(
  cdp: Cdp,
  ctxId: number,
  attempts = 3,
  signal?: AbortSignal,
): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    throwIfAborted(signal);
    const raw = await cdp.eval(
      `(() => { const t = ${CMD_WINDOW}; return t ? t.value : null; })()`,
      ctxId,
      { signal },
    );
    if (raw === null || raw === undefined) {
      throw new MatlabError(
        'ui-changed',
        '找不到命令行输入区（MATLAB Online 结构可能已变）。',
        '用 matlab_session_status 记录版本与结构检查结果。',
      );
    }
    const tail = String(raw).split('\n').pop() ?? '';
    if (tail.trim() === '') return;
    // Esc 在 MATLAB 命令行里取消当前输入
    await cdp.press('Escape', signal);
    await sleep(250, signal);
  }
  throw new MatlabError(
    'input-failed',
    '命令行有残留输入且无法自动清空。',
    '让用户手动在 MATLAB Online 命令行按 Esc，然后重试。',
  );
}

const READ_INPUT = `(() => { const t = ${CMD_WINDOW}; return t ? t.value : null; })()`;

/**
 * 输入命令并回读校验。
 *
 * 为什么需要：MATLAB Online 刚初始化（或刚从卡死恢复）时，命令行还没开始
 * 接收键盘事件，逐字符输入会**丢掉头部字符**，结果变成
 * `code_x.m', 'tok')` 这种残缺命令，MATLAB 报的是"不匹配的 )"，
 * 看上去像命令写错了，实际是输入没进去。
 *
 * 这里输入后回读 textarea，确认完整命中才按回车。
 */
export async function typeAndVerify(
  cdp: Cdp,
  ctxId: number,
  text: string,
  attempts = 2,
  signal?: AbortSignal,
  refreshContext?: () => Promise<number>,
): Promise<void> {
  let activeContextId = ctxId;
  const readInput = async (): Promise<string> => {
    try {
      return String((await cdp.eval(READ_INPUT, activeContextId, { signal })) ?? '');
    } catch (error) {
      throwIfAborted(signal);
      if (!refreshContext || !isInvalidExecutionContextError(error)) throw error;
      activeContextId = await refreshContext();
      return String((await cdp.eval(READ_INPUT, activeContextId, { signal })) ?? '');
    }
  };
  const matchesInput = (raw: string): boolean => raw.replace(/[\r\n]+$/, '').endsWith(text);
  const clearLine = async (): Promise<void> => {
    await cdp.press('Escape', signal);
    try {
      await ensureCleanCommandLine(cdp, activeContextId, 3, signal);
    } catch (error) {
      throwIfAborted(signal);
      if (!refreshContext || !isInvalidExecutionContextError(error)) throw error;
      activeContextId = await refreshContext();
      await ensureCleanCommandLine(cdp, activeContextId, 3, signal);
    }
  };

  for (let i = 0; i < attempts; i += 1) {
    try {
      await ensureCleanCommandLine(cdp, activeContextId, 3, signal);
    } catch (error) {
      throwIfAborted(signal);
      if (!refreshContext || !isInvalidExecutionContextError(error)) throw error;
      activeContextId = await refreshContext();
      await ensureCleanCommandLine(cdp, activeContextId, 3, signal);
    }
    try {
      await cdp.insertText(text, signal);
      if (matchesInput(await readInput())) return;
    } catch (error) {
      throwIfAborted(signal);
      if (isInvalidExecutionContextError(error) && refreshContext) {
        activeContextId = await refreshContext();
        if (matchesInput(await readInput())) return;
      }
    }

    // A failed fast insertion may have written a prefix. Clear it before the keyboard fallback.
    await clearLine();
    try {
      await cdp.typeText(text, signal);
    } catch (error) {
      throwIfAborted(signal);
      await clearLine();
      if (i + 1 >= attempts) throw error;
      await sleep(300, signal);
      continue;
    }
    if (matchesInput(await readInput())) return;
    await clearLine();
    await sleep(300, signal);
  }
  throw new MatlabError(
    'input-failed',
    '命令没有完整进入 MATLAB Online 命令行（界面可能仍在初始化）。',
    '等几秒重试；仍然失败就刷新 MATLAB Online 页面。',
  );
}

/**
 * 执行一次 mrun，返回结果供 CLI 打印。
 *
 * 只负责浏览器侧的动作，不直接 console / process.exit（保持可测试、可复用）。
 */
export async function runRemote(
  options: RunOptions,
  connection: RunConnection = {},
  deps: RunRemoteDeps = {},
): Promise<RunOutcome> {
  const mode = options.mode;
  if (!mode || mode === 'help') throw new Error('runRemote: missing execution mode');
  const value = options.value;
  if (value === null) throw new Error('missing value for --' + mode);
  const signal = options.signal ?? connection.signal;
  throwIfAborted(signal);
  if (options.cwd && hasControlCharacters(options.cwd)) {
    throw new MatlabError(
      'input-failed',
      `cwd 包含控制字符：${options.cwd}`,
      '移除路径中的换行或控制字符后重试。',
    );
  }
  if (mode !== 'code' && mode !== 'raw' && (!value || hasControlCharacters(value))) {
    throw new MatlabError('input-failed', '路径不能为空或包含控制字符。', '检查路径后重试。');
  }

  const session = await (deps.openSession ?? openOnlineSession)({ ...connection, signal });
  const cdp = session.cdp;
  let ctxId = 0;
  const refreshContext = async (): Promise<number> => {
    const refreshed = await refreshOnlineIdeContext(session, connection.frame, signal);
    ctxId = refreshed.id;
    await focusCommandWindow(cdp, refreshed.id, signal);
    return refreshed.id;
  };
  const focusWithRefresh = async (signalOverride: AbortSignal | undefined = signal): Promise<void> => {
    if (ctxId === 0) throw new Error('IDE context is not available');
    try {
      await focusCommandWindow(cdp, ctxId, signalOverride);
    } catch (error) {
      throwIfAborted(signalOverride);
      if (!isInvalidExecutionContextError(error)) throw error;
      if (signalOverride !== signal) return;
      await refreshContext();
    }
  };
  let tempScriptPath: string | null = null;
  let tempUploadDir: string | null = null;
  try {
    const ctx = await ensureIde(session, signal);
    ctxId = ctx.id;
    await waitForIdeReady(session, 10_000, signal);

    // --raw：直接敲一段 ASCII 命令，不上传任何文件。
    // 用于复位状态（cd / 清理 / 诊断），因为上传目标依赖当前文件夹。
    if (mode === 'raw') {
      const uploadFiles = [...new Set(options.uploadFiles ?? [])];
      if (uploadFiles.length > 0) {
        let uploadContextId = ctxId;
        try {
          await waitForUploadInput(cdp, uploadContextId, 6000, signal);
        } catch (error) {
          throwIfAborted(signal);
          if (!isInvalidExecutionContextError(error)) throw error;
          uploadContextId = await refreshContext();
          await waitForUploadInput(cdp, uploadContextId, 6000, signal);
        }
        await cdp.setFileInput(UPLOAD_INPUT, uploadFiles, uploadContextId, signal);
        await sleep(1200, signal);
        await handleReplaceAll(cdp, ctxId, signal, refreshContext);
      }
      const token = randomToken();
      const cmd = buildRawCommand(token, value);
      await focusWithRefresh();
      await typeAndVerify(cdp, ctxId, cmd, 2, signal, refreshContext);
      await cdp.press('Enter', signal);
      const res = await waitForSentinels(cdp, ctxId, token, options.timeoutMs, signal, refreshContext);
      if (res.status !== 'ok') return { kind: 'raw-timeout', output: res.output };
      return { kind: 'raw-ok', output: res.output };
    }

    // 单独成一个模式的原因：上传目标跟随当前文件夹，如果在同一条命令里先 cd
    // 再 run，脚本就被传到了旧文件夹，run 必然找不到。
    if (mode === 'cd') {
      const target = toMatlabCharExpr(value);
      const token = randomToken();
      const pwdBegin = `<<<DSH:PWD:${token}>>>`;
      const pwdEnd = `<<<DSH:PWDEND:${token}>>>`;
      await focusWithRefresh();
      await typeAndVerify(
        cdp,
        ctxId,
        `clc; cd(${target}); fprintf('%s%s%s', ['<<<DSH',':PWD:','${token}','>>>'], pwd, ['<<<DSH',':PWDEND:','${token}','>>>'])`,
        2,
        signal,
        refreshContext,
      );
      await cdp.press('Enter', signal);
      const deadline = Date.now() + Math.min(options.timeoutMs, 15_000);
      let text = '';
      let matched: RegExpExecArray | null = null;
      const marker = new RegExp(`${pwdBegin}([\\s\\S]*?)${pwdEnd}`);
      while (Date.now() < deadline) {
        throwIfAborted(signal);
        let windowText: unknown;
        try {
          windowText = await cdp.eval(READ_WINDOW, ctxId, { signal });
        } catch (error) {
          throwIfAborted(signal);
          if (!isInvalidExecutionContextError(error)) throw error;
          await refreshContext();
          windowText = await cdp.eval(READ_WINDOW, ctxId, { signal });
        }
        text = String(windowText || '');
        const matches = [...text.matchAll(new RegExp(marker.source, 'g'))];
        matched = matches.at(-1) ?? null;
        if (matched) break;
        await sleep(250, signal);
      }
      if (!matched) {
        throw new MatlabError(
          'input-failed',
          'cd 命令没有返回预期的 PWD 标记，输出：' + text.slice(-300),
          '确认目标文件夹在当前 MATLAB Drive 里存在，或先刷新 Files 面板。',
        );
      }
      return { kind: 'pwd', pwd: matched[1] };
    }

    // 1) 准备要运行的脚本
    let scriptPath: string | null = null;
    let scriptName: string;
    let originalScriptName: string | null = null;
    if (mode === 'run') {
      // 脚本已在 Drive 里，只在版本门禁发现缺失时补传 helper。
      scriptName = value;
    } else if (mode === 'file') {
      const buf = await readFile(value);
      if (!buf.length) throw new Error('empty script: ' + value);
      scriptPath = value;
      scriptName = basename(value);
      originalScriptName = scriptName;
    } else {
      tempScriptPath = join(tmpdir(), 'dsh_code_' + randomToken() + '.m');
      await writeFile(tempScriptPath, value, 'utf8');
      scriptPath = tempScriptPath;
      scriptName = basename(tempScriptPath);
    }

    // 2) 先只上传业务脚本。helper 位于 Drive 根目录并带版本门禁，缺失时再补传。
    // helper 的绝对路径：源码在 src/matlab/run.ts、产物在 lib/matlab/run.js，
    // 两者相对仓库根都相差两级目录，所以同一个相对路径在两种布局下都成立。
    const helperPath = deps.helperPath ?? fileURLToPath(new URL('../../matlab/dsh_run.m', import.meta.url));
    const uploadList = [...new Set([...(options.uploadFiles ?? []), ...(scriptPath ? [scriptPath] : [])])];
    const uploadAliases: UploadAlias[] = [];
    const uploadToken = randomToken();
    const localUploads: string[] = [];
    for (let index = 0; index < uploadList.length; index += 1) {
      const localPath = uploadList[index];
      const originalName = basename(localPath);
      if (hasControlCharacters(localPath)) {
        throw new MatlabError('input-failed', `上传文件名包含控制字符：${originalName}`, '移除文件名中的换行或控制字符后重试。');
      }
      if (isPlainAscii(originalName)) {
        localUploads.push(localPath);
        continue;
      }
      if (!tempUploadDir) tempUploadDir = await mkdtemp(join(tmpdir(), 'dsh-upload-'));
      const extension = extname(originalName);
      const safeExtension = /^[.][A-Za-z0-9]+$/.test(extension) ? extension : '';
      const alias = `dsh_alias_${uploadToken}_${index}${safeExtension}`;
      const aliasPath = join(tempUploadDir, alias);
      await copyFile(localPath, aliasPath);
      localUploads.push(aliasPath);
      uploadAliases.push({ alias, originalName });
      if (mode === 'file' && localPath === scriptPath) scriptName = alias;
    }
    const files = localUploads;
    if (files.length > 0) {
      let uploadContextId = ctxId;
      try {
        await waitForUploadInput(cdp, uploadContextId, 6000, signal);
      } catch (error) {
        throwIfAborted(signal);
        if (!isInvalidExecutionContextError(error)) throw error;
        uploadContextId = await refreshContext();
        await waitForUploadInput(cdp, uploadContextId, 6000, signal);
      }
      await cdp.setFileInput(UPLOAD_INPUT, files, uploadContextId, signal);
      await sleep(1200, signal);
      // 同名业务文件仍按现有逻辑处理「全部替换」弹窗。
      await handleReplaceAll(cdp, ctxId, signal, refreshContext);
    }

    // 3) 提交短命令
    const ideUrl = await (deps.readIdeUrl ?? readIdeUrl)(session, signal);
    const helperKey = helperCacheKey(connection, session, ideUrl);
    const helperWasCached = runHelperCache.has(helperKey);
    const cleanupUploadAliases = async (): Promise<void> => {
      if (!uploadAliases.length || options.cleanupTempScripts === false) return;
      const cleanupToken = randomToken();
      const cleanupSignal = signal?.aborted ? AbortSignal.timeout(8_000) : signal;
      try {
        await focusWithRefresh(cleanupSignal);
        await typeAndVerify(cdp, ctxId, buildRawCommand(cleanupToken, buildUploadAliasCleanupCommand(uploadAliases)), 1, cleanupSignal, refreshContext);
        await cdp.press('Enter', cleanupSignal);
        await waitForSentinels(cdp, ctxId, cleanupToken, 5000, cleanupSignal, refreshContext);
      } catch {
        if (!signal?.aborted && cleanupSignal === signal) throwIfAborted(signal);
        // Alias files are temporary conveniences. A MATLAB Drive cleanup miss does not
        // invalidate an already completed run.
      }
    };
    const executeUploadedScript = async (): Promise<SentinelWaitResult> => {
      const token = randomToken();
      const command =
        mode === 'file' || uploadAliases.length > 0
          ? buildUploadRunCommand(
              scriptName,
              token,
              options.cwd,
              options.persistWorkspace === true,
              uploadAliases,
              originalScriptName ?? scriptName,
              uploadList.filter((path) => path !== scriptPath && isPlainAscii(basename(path))).map((path) => basename(path)),
              mode === 'code' && options.cleanupTempScripts !== false,
              options.cleanupTempScripts !== false,
            )
          : buildCodeRunCommand(scriptName, token, {
              cwd: options.cwd,
              cleanupScript: mode === 'code' && options.cleanupTempScripts !== false,
              persistBase: options.persistWorkspace === true,
            });
      await focusWithRefresh();
      await typeAndVerify(cdp, ctxId, command, 2, signal, refreshContext);
      await cdp.press('Enter', signal);
      return waitForSentinels(cdp, ctxId, token, options.timeoutMs, signal, refreshContext);
    };

    // The command checks the fixed Drive-root path and source version every time.
    // A process cache hit avoids helper transfer unless that gate detects stale state.
    let result = await executeUploadedScript();
    const helperWasMissing =
      (result.status === 'ok' && hasMissingRunHelperMarker(result.output)) ||
      (helperWasCached && result.status === 'timeout' && looksLikeMissingHelper(result.output));
    if (helperWasMissing) {
      runHelperCache.delete(helperKey);
      await uploadRunHelper(cdp, helperPath, () => ctxId as number, refreshContext, signal);
      await installRunHelper(cdp, () => ctxId as number, refreshContext, signal);
      runHelperCache.add(helperKey);
      result = await executeUploadedScript();
    } else if (result.status === 'ok') {
      runHelperCache.add(helperKey);
    }

    // 5) 等哨兵
    if (result.status === 'ok') {
      if (hasMissingRunHelperMarker(result.output)) {
        runHelperCache.delete(helperKey);
        throw new MatlabError(
          'upload-failed',
          'MATLAB Drive 根目录中的 dsh_run helper 版本不匹配。',
          '刷新 MATLAB Online 页面后重试，确保 helper 可以上传并替换到 Drive 根目录。',
        );
      }
      // 文件模式自带检索：找不到脚本时命令会打印标记 + 结束哨兵，直接给出可行动错误。
      if (result.output.split(/\r?\n/).some((line) => line.trim() === ALIAS_RESTORE_FAILED || line.trim() === UPLOAD_MISS_MARKER)) {
        await cleanupUploadAliases();
        throw new MatlabError(
          'upload-failed',
          `MATLAB 未能定位上传文件或在运行目录恢复原文件名：${originalScriptName ?? scriptName}`,
          '刷新 MATLAB Online 页面并重新进入 IDE 后重试。',
        );
      }
      // 上传落点与 pwd 漂移时脚本会「未找到」：用检索方式自愈一次。
      if (mode !== 'file' && !uploadAliases.length && looksLikeMissingUpload(result.output, scriptName)) {
        const retryToken = randomToken();
        await focusWithRefresh();
        await typeAndVerify(
          cdp,
          ctxId,
          buildSearchRunCommand(scriptName, retryToken, mode === 'code' && options.cleanupTempScripts !== false, options.persistWorkspace === true),
          2,
          signal,
          refreshContext,
        );
        await cdp.press('Enter', signal);
        const retried = await waitForSentinels(cdp, ctxId, retryToken, options.timeoutMs, signal, refreshContext);
        if (retried.status === 'ok') {
          const marker = parseRunMarker(retried.output);
          return { kind: 'ok', output: retried.output, logName: marker.logName, fullChars: marker.fullChars };
        }
        return { kind: 'timeout', output: retried.output };
      }
      const marker = parseRunMarker(result.output);
      return { kind: 'ok', output: result.output, logName: marker.logName, fullChars: marker.fullChars };
    }
    return { kind: 'timeout', output: result.output };
  } finally {
    cdp.close();
    if (tempScriptPath) await rm(tempScriptPath, { force: true }).catch(() => {});
    if (tempUploadDir) await rm(tempUploadDir, { recursive: true, force: true }).catch(() => {});
  }
}
