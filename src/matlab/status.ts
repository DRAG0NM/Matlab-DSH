/**
 * 会话自检：只读取页面事实与关键结构，回答「现在能不能跑、不能跑是为什么」。
 *
 * 设计原则（docs/DESIGN.md「自检」）：
 *   - 失败要明确报版本/结构不匹配，而不是产生乱七八糟的行为；
 *   - 判断不依赖界面文案（中文界面才有"就绪提示符"）；
 *   - 构建哈希记录下来，未列入已验证表的构建照常运行但明确提示。
 *
 * `deep` 模式会真的敲一条只读探针命令（pwd / 版本 / 工具箱授权），
 * 因此它会清屏并占用一次执行轮次，默认关闭。
 */

import { sleep, throwIfAborted } from '../utils.js';
import { MatlabError, classifyPage, type PageState } from './errors.js';
import { runRemote } from './run.js';
import {
  buildHashFromUrl,
  missingStructures,
  openOnlineSession,
  readIdeStructure,
  readIdeUrl,
  readPageFacts,
  resolveConnection,
  type IdeStructure,
  type SessionConnection,
} from './session.js';

/** 会话状态（比 PageState 多了 IDE 结构与就绪态）。 */
export type SessionState = 'ready' | 'needs-login' | 'ide-closed' | 'loading' | 'ui-changed' | 'unknown';

/** 深度探针结果（一次只读命令的输出）。 */
export interface ServerProbe {
  pwd: string;
  release: string;
  version: string;
  /** `license('test','Signal_Toolbox')` 的结果。 */
  signalToolbox: boolean;
  /** `license('test','Control_Toolbox')` 的结果。 */
  controlToolbox: boolean;
  /** MATLAB 侧探针自身的错误信息，空串表示没有。 */
  error: string;
}

/** 本地引擎（local 后端）的展示信息。 */
export interface SessionEngineInfo {
  kind: 'matlab' | 'octave';
  executable: string;
  /** 深度探针取到的版本；没跑 deep 或取不到时为 null。 */
  version?: string | null;
}

/** 一次自检的完整结果。 */
export interface SessionStatus {
  state: SessionState;
  pageTitle: string;
  pageUrl: string;
  /** 用于匹配 IDE 执行上下文的 origin 子串。 */
  frame: string;
  /** IDE 构建哈希，形如 `R427387d161`；取不到时为空串。 */
  build: string;
  /** 构建哈希是否在已验证列表里。 */
  buildKnown: boolean;
  structures: IdeStructure;
  server: ServerProbe | null;
  notes: string[];
  /** 实际使用的后端；本地自检时才有意义，online 可省略。 */
  backend?: 'online' | 'local';
  /** local 后端发现的引擎（online 没有这个字段）。 */
  engine?: SessionEngineInfo;
  /** 官方 matlab-mcp-server 的检测结果（只检测，不 vendor）。 */
  mcpServer?: string | null;
}

/**
 * 已验证过的 IDE 构建哈希。
 *
 * 只记录真实跑通过的版本（docs/FINDINGS.md 的实测记录）。不在表里的构建照常运行，
 * 但会提示「选择器可能随版本变化」。
 */
const VERIFIED_BUILDS = new Set(['R427387d161']);

const EMPTY_STRUCTURE: IdeStructure = { commandWindow: false, commandWindowView: false, liveOutput: false };

/** 页面状态 → 会话状态。 */
function toSessionState(state: PageState): SessionState {
  switch (state) {
    case 'signin':
      return 'needs-login';
    case 'home':
      return 'ide-closed';
    case 'loading':
      return 'loading';
    default:
      return 'unknown';
  }
}

/** 构造只读探针命令（纯 ASCII，逐字符敲进命令行）。 */
export function buildProbeCommand(): string {
  return [
    "fprintf('PWD=<%s>\\n', pwd)",
    "try, v = ver('MATLAB'); fprintf('RELEASE=<%s>\\n', v.Release); fprintf('VERSION=<%s>\\n', v.Version); catch err, fprintf('PROBE_ERROR=<%s>\\n', err.message); end",
    "try, fprintf('SIGNAL=<%d>\\n', license('test', 'Signal_Toolbox')); catch, fprintf('SIGNAL=<0>\\n'); end",
    "try, fprintf('CONTROL=<%d>\\n', license('test', 'Control_Toolbox')); catch, fprintf('CONTROL=<0>\\n'); end",
  ].join('; ');
}

/** 解析探针输出；没有 PWD 标记说明命令没被正确执行，返回 null。 */
export function parseProbeOutput(text: string): ServerProbe | null {
  const grab = (label: string): string | null => {
    const match = new RegExp(label + '=<([^>\\n]*)>').exec(text);
    return match ? match[1] : null;
  };
  const pwd = grab('PWD');
  if (pwd === null) return null;
  const release = grab('RELEASE') ?? '';
  return {
    pwd,
    // `ver('MATLAB').Release` 实测形如 "(R2026b)"，展示前剥掉括号。
    release: release.replace(/^\((.*)\)$/, '$1'),
    version: grab('VERSION') ?? '',
    signalToolbox: grab('SIGNAL') === '1',
    controlToolbox: grab('CONTROL') === '1',
    error: grab('PROBE_ERROR') ?? '',
  };
}

/** 敲一条只读命令收集 MATLAB 侧事实；失败返回 null（自检不应因深度探针失败而整体失败）。 */
async function probeServer(connection: SessionConnection, signal?: AbortSignal): Promise<ServerProbe | null> {
  try {
    const outcome = await runRemote(
      { mode: 'raw', value: buildProbeCommand(), timeoutMs: 60000, cwd: null, quiet: true, signal },
      { ...connection, signal },
    );
    if (outcome.kind !== 'raw-ok') return null;
    return parseProbeOutput(outcome.output);
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof MatlabError) return null;
    throw error;
  }
}

/** 等待 IDE 结构出现（IDE 刚打开时命令行窗口会晚几秒才挂载）。 */
async function waitForStructure(
  session: Parameters<typeof readIdeStructure>[0],
  waitMs: number,
  signal?: AbortSignal,
): Promise<IdeStructure | null> {
  throwIfAborted(signal);
  let structure = await readIdeStructure(session, signal);
  const deadline = Date.now() + waitMs;
  while (structure && !structure.commandWindow && Date.now() < deadline) {
    await sleep(400, signal);
    structure = await readIdeStructure(session, signal);
  }
  return structure;
}

/**
 * 自检一次会话。
 *
 * @param connection 调试端口 / iframe origin 匹配串。
 * @param options.deep 是否执行只读探针（pwd / 版本 / 工具箱）。
 * @param options.ideWaitMs IDE 已出现但结构未就绪时最多等多久，默认 4s。
 * @param options.signal 可选取消信号（DSH 宿主取消任务时立刻停止）。
 */
export async function probeSession(
  connection: SessionConnection = {},
  options: { deep?: boolean; ideWaitMs?: number; signal?: AbortSignal } = {},
): Promise<SessionStatus> {
  const signal = options.signal ?? connection.signal;
  throwIfAborted(signal);
  const { frame } = resolveConnection(connection);
  const session = await openOnlineSession({ ...connection, signal });
  const notes: string[] = [];
  try {
    const facts = await readPageFacts(session, signal);
    if (!session.ide) {
      const state = toSessionState(classifyPage(facts));
      if (state === 'needs-login') notes.push('浏览器停在登录页；登录动作必须由用户手动完成。');
      if (state === 'ide-closed') notes.push('已登录但还没进 IDE；在 MATLAB Home 点「打开 MATLAB Online」。');
      return {
        state,
        pageTitle: facts.title,
        pageUrl: facts.href,
        frame,
        build: '',
        buildKnown: false,
        structures: { ...EMPTY_STRUCTURE },
        server: null,
        notes,
      };
    }

    throwIfAborted(signal);
    const ideUrl = await readIdeUrl(session, signal);
    const hash = buildHashFromUrl(ideUrl);
    const build = hash ?? '';
    const buildKnown = hash !== null && VERIFIED_BUILDS.has(hash);
    const structure = (await waitForStructure(session, options.ideWaitMs ?? 4000, signal)) ?? {
      ...EMPTY_STRUCTURE,
    };
    const missing = missingStructures(structure);
    const state: SessionState = structure.commandWindow ? 'ready' : 'ui-changed';

    if (state === 'ui-changed') notes.push(`关键结构缺失：${missing.join('、')}。`);
    if (missing.includes('实时输出区（.liveOutputRegion）') && state === 'ready') {
      notes.push('实时输出区（.liveOutputRegion）缺失：不影响执行，但依赖它的判定可能不准。');
    }
    if (hash === null) notes.push('没能从 IDE iframe 的 URL 里取到构建哈希。');
    else if (!buildKnown) notes.push(`构建 ${hash} 未列入已验证表：照常运行，但选择器可能随版本变化。`);

    // 深度探针要在会话关闭后单独连一次：runRemote 自己管理连接生命周期。
    let server: ServerProbe | null = null;
    if (options.deep) {
      if (state === 'ready') {
        server = await probeServer(connection, signal);
        if (!server) notes.push('深度探针没能取回结果（命令可能超时或未落键）。');
      } else {
        notes.push('深度探针需要 IDE 就绪，已跳过。');
      }
    }

    return {
      state,
      pageTitle: facts.title,
      pageUrl: facts.href,
      frame,
      build,
      buildKnown,
      structures: { ...structure },
      server,
      notes,
    };
  } finally {
    session.cdp.close();
  }
}

/** 把状态结果渲染成模型可读文本。 */
export function formatStatus(status: SessionStatus): string {
  if (status.backend === 'local') return formatLocalStatus(status);
  const lines: string[] = [];
  lines.push(`状态：${statusLabel(status.state)}（${status.state}）`);
  lines.push(`页面：${status.pageTitle} — ${status.pageUrl}`);
  if (status.build) {
    lines.push(`IDE 构建：${status.build}${status.buildKnown ? '（已验证）' : '（未验证）'}`);
  }
  lines.push(
    '结构：' +
      [
        `命令行输入区 ${status.structures.commandWindow ? '✓' : '✗'}`,
        `窗口文本区 ${status.structures.commandWindowView ? '✓' : '✗'}`,
        `实时输出区 ${status.structures.liveOutput ? '✓' : '✗'}`,
      ].join(' / '),
  );
  if (status.server) {
    const server = status.server;
    lines.push(`工作目录：${server.pwd}`);
    lines.push(`MATLAB：${server.release || '未知版本'}${server.version ? `（${server.version}）` : ''}`);
    lines.push(
      `工具箱：Signal ${server.signalToolbox ? '✓' : '✗'} / Control ${server.controlToolbox ? '✓' : '✗'}`,
    );
    if (server.error) lines.push(`探针错误：${server.error}`);
  }
  for (const note of status.notes) lines.push(`注意：${note}`);
  return lines.join('\n');
}

/**
 * 本地后端的自检渲染：不输出页面标题/URL/构建哈希这些 online 专属字段，
 * 只报引擎与实际生效的能力，避免出现一排空值让模型误判。
 */
function formatLocalStatus(status: SessionStatus): string {
  const lines: string[] = [];
  lines.push(`状态：${statusLabel(status.state)}（${status.state}）`);
  lines.push('后端：本地引擎（local）');
  const engine = status.engine;
  if (engine) {
    const kind = engine.kind === 'octave' ? 'GNU Octave' : 'MATLAB';
    const version = engine.version ? `（${engine.version}）` : '';
    lines.push(`引擎：${kind} — ${engine.executable}${version}`);
  }
  lines.push(
    status.mcpServer
      ? `MCP Server：已检测到官方 matlab-mcp-server（${status.mcpServer}，仅提示，不 vendor）`
      : 'MCP Server：未检测到官方 matlab-mcp-server（可选；本插件不 vendor）',
  );
  lines.push('结构：本地后端不依赖页面结构，命令行输入区/窗口文本区/实时输出区均视为可用。');
  for (const note of status.notes) lines.push(`注意：${note}`);
  return lines.join('\n');
}

const STATUS_LABELS: Record<SessionState, string> = {
  ready: '就绪',
  'needs-login': '未登录',
  'ide-closed': '未打开 IDE',
  loading: '加载中',
  'ui-changed': '页面结构不匹配',
  unknown: '无法识别',
};

function statusLabel(state: SessionState): string {
  return STATUS_LABELS[state];
}
