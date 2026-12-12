/**
 * MATLAB Online 会话发现：把「连浏览器 → 选页面 → 收集执行上下文 → 判断页面状态」
 * 收敛到一处，run / status / screenshot 共用，失败统一走 errors.ts 的错误模型。
 *
 * 关键事实（详见 docs/FINDINGS.md）：
 *   - IDE 在跨域 iframe 里，`/json/list` 没有独立的 iframe target，
 *     只能靠 `Runtime.executionContextCreated` 的 origin 区分；
 *   - 同一站点可能同时开着 IDE 和 MATLAB Home，选 tab 要按标题打分；
 *   - 登录状态不能靠文案判断（"就绪提示符"只是中文界面），
 *     这里用密码框、IDE 入口按钮这类结构信号。
 */

import { sleep, throwIfAborted } from '../utils.js';
import { Cdp } from '../cdp/client.js';
import { findContext, listTargets, pickPage } from '../cdp/frames.js';
import type { ExecutionContextDescription, PageTarget } from '../cdp/types.js';
import {
  MatlabError,
  classifyPage,
  connectionFailure,
  pageMissing,
  pageStateError,
  structureError,
  type PageFacts,
} from './errors.js';

/** 连接参数（CLI 从环境变量读取后传入）。 */
export interface SessionConnection {
  port?: number;
  match?: string;
  frame?: string;
  /** 可选取消信号；触发时立即中止连接与轮询。 */
  signal?: AbortSignal;
}

/** 补全默认值后的连接参数。 */
export interface ResolvedConnection {
  port: number;
  match: string;
  frame: string;
}

/** 已建立连接的会话；`ide` 为 undefined 表示还没进入 IDE。 */
export interface OnlineSession {
  readonly cdp: Cdp;
  readonly page: PageTarget;
  readonly contexts: readonly ExecutionContextDescription[];
  readonly main: ExecutionContextDescription | undefined;
  readonly ide: ExecutionContextDescription | undefined;
}

const DEFAULT_PORT = 9222;
const DEFAULT_MATCH = 'matlab.mathworks.com';
const DEFAULT_FRAME = 'matlab-1b';

/** 命令行输入区（两个同名 keyCapture 之一，必须按 aria-label 选）。 */
export const CMD_WINDOW = `[...document.querySelectorAll('textarea.keyCapture')].find(t => t.getAttribute('aria-label') === 'Command Window')`;

/** 命令行窗口的可读文本容器（保留滚动区，末尾会镜像最后一块输出）。 */
export const READ_WINDOW = `(() => {
  const v = [...document.querySelectorAll('.commandWindowView')].find(e => e.getClientRects().length);
  return v ? v.innerText : null;
})()`;

/** 补全连接默认值。 */
export function resolveConnection(connection: SessionConnection = {}): ResolvedConnection {
  return {
    port: connection.port ?? DEFAULT_PORT,
    match: connection.match ?? DEFAULT_MATCH,
    frame: connection.frame ?? DEFAULT_FRAME,
  };
}

/** 从 URL 取 origin；非法 URL 返回 null。 */
function originOf(url: string | undefined): string | null {
  try {
    return new URL(url ?? '').origin;
  } catch {
    return null;
  }
}

/** 取顶层页面上下文：IDE 加载后 `findContext` 可能先返回 iframe，这里按页面 origin 锁定。 */
function findMainContext(
  contexts: readonly ExecutionContextDescription[],
  page: PageTarget,
): ExecutionContextDescription | undefined {
  const pageOrigin = originOf(page.url);
  if (pageOrigin) {
    const hit = contexts.find(
      (context) => context.origin === pageOrigin && context.auxData?.isDefault,
    );
    if (hit) return hit;
  }
  return findContext([...contexts]);
}

/** 建立到目标页面的 CDP 连接；失败时抛带错误码的 MatlabError。 */
export async function openOnlineSession(connection: SessionConnection = {}): Promise<OnlineSession> {
  const { port, match, frame } = resolveConnection(connection);
  const signal = connection.signal;
  throwIfAborted(signal);
  let targets;
  try {
    targets = await listTargets(port, { signal });
  } catch (error) {
    throwIfAborted(signal);
    throw connectionFailure(port, error);
  }
  let page: PageTarget;
  try {
    page = pickPage(targets, match);
  } catch {
    throw pageMissing(port);
  }
  let cdp: Cdp;
  try {
    cdp = await new Cdp(page.webSocketDebuggerUrl).open({ signal });
  } catch (error) {
    throwIfAborted(signal);
    throw connectionFailure(port, error);
  }
  try {
    // 后台标签页会被浏览器节流：命令行文本更新滞后、Files 面板收不到目录变更。
    // 尽量把页面拉成「活跃可见」状态；这些命令在部分目标上不可用，失败不影响主流程。
    try {
      await cdp.send('Page.enable', {}, { signal });
      await cdp.send('Page.bringToFront', {}, { signal });
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, { signal });
      await cdp.send('Page.setWebLifecycleState', { state: 'active' }, { signal });
    } catch {
      throwIfAborted(signal);
    }
    const contexts = await cdp.collectContexts(800, {
      signal,
      ready: (collected) => Boolean(findMainContext(collected, page) && findContext([...collected], frame)),
    });
    return {
      cdp,
      page,
      contexts,
      main: findMainContext(contexts, page),
      ide: findContext(contexts, frame),
    };
  } catch (error) {
    cdp.close();
    throwIfAborted(signal);
    const detail = error instanceof Error ? error.message : String(error);
    throw new MatlabError(
      'connect-failed',
      `连上了浏览器，但收集执行上下文失败：${detail}`,
      '刷新 MATLAB Online 页面后重试。',
    );
  }
}

/** Recover from an iframe navigation that invalidated its execution context ID. */
export async function refreshOnlineIdeContext(
  session: OnlineSession,
  frameMatch: string = DEFAULT_FRAME,
  signal?: AbortSignal,
): Promise<ExecutionContextDescription> {
  throwIfAborted(signal);
  // Runtime.enable is idempotent but keeps the old context table alive; disable first
  // so collectContexts sees only contexts that still exist after the iframe reload.
  await session.cdp.send('Runtime.disable', {}, { signal }).catch(() => {
    throwIfAborted(signal);
  });
  session.cdp.contexts.length = 0;
  const contexts = await session.cdp.collectContexts(2500, {
    signal,
    ready: (collected) => Boolean(
      findMainContext(collected, session.page) && findContext([...collected], frameMatch),
    ),
  });
  const refreshed: OnlineSession = {
    ...session,
    contexts,
    main: findMainContext(contexts, session.page),
    ide: findContext([...contexts], frameMatch),
  };
  return ensureIde(refreshed, signal);
}

/** Match CDP errors that specifically indicate the selected execution context expired. */
export function isInvalidExecutionContextError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /cannot find context with specified id|execution context was destroyed|cannot find context|context.*not found/i.test(message);
}

/** 读取主页面事实；主上下文缺失时退回 `/json/list` 里的标题与 URL。 */
export async function readPageFacts(session: OnlineSession, signal?: AbortSignal): Promise<PageFacts> {
  throwIfAborted(signal);
  if (!session.main) {
    return {
      title: session.page.title ?? '',
      href: session.page.url ?? '',
      hasPassword: false,
      hasIdeButton: false,
    };
  }
  const raw = await session.cdp
    .eval(
      `(() => {
        const buttons = [...document.querySelectorAll('button')];
        return JSON.stringify({
          title: document.title,
          href: location.href,
          hasPassword: !!document.querySelector('input[type="password"]'),
          hasIdeButton: buttons.some((b) => /MATLAB\\s*Online/i.test(b.innerText || '')),
        });
      })()`,
      session.main.id,
      { signal },
    )
    .catch(() => {
      throwIfAborted(signal);
      return null;
    });
  if (typeof raw === 'string') {
    try {
      const facts = JSON.parse(raw) as Partial<PageFacts>;
      return {
        title: typeof facts.title === 'string' ? facts.title : (session.page.title ?? ''),
        href: typeof facts.href === 'string' ? facts.href : (session.page.url ?? ''),
        hasPassword: facts.hasPassword === true,
        hasIdeButton: facts.hasIdeButton === true,
      };
    } catch {
      /* 解析失败时退回目标信息 */
    }
  }
  return {
    title: session.page.title ?? '',
    href: session.page.url ?? '',
    hasPassword: false,
    hasIdeButton: false,
  };
}

/** 从 IDE iframe 的 URL 里取构建哈希（形如 `R427387d161`）。 */
export function buildHashFromUrl(url: string | null | undefined): string | null {
  const match = /(R[0-9a-f]{6,})/i.exec(url ?? '');
  return match ? match[1] : null;
}

/** 读取 IDE iframe 自己的 location.href（构建哈希在这里）。 */
export async function readIdeUrl(session: OnlineSession, signal?: AbortSignal): Promise<string | null> {
  if (!session.ide) return null;
  const href = await session.cdp.eval('location.href', session.ide.id, { signal }).catch(() => {
    throwIfAborted(signal);
    return null;
  });
  return typeof href === 'string' ? href : null;
}

/** IDE 关键结构的存在性。 */
export interface IdeStructure {
  commandWindow: boolean;
  commandWindowView: boolean;
  liveOutput: boolean;
}

/** 检查 IDE 关键结构是否存在（纯读取，不输入任何东西）。 */
export async function readIdeStructure(session: OnlineSession, signal?: AbortSignal): Promise<IdeStructure | null> {
  throwIfAborted(signal);
  if (!session.ide) return null;
  const raw = await session.cdp
    .eval(
      `(() => {
        const input = ${CMD_WINDOW};
        const view = [...document.querySelectorAll('.commandWindowView')].find((e) => e.getClientRects().length);
        return JSON.stringify({
          commandWindow: !!input,
          commandWindowView: !!view,
          liveOutput: !!document.querySelector('.liveOutputRegion'),
        });
      })()`,
      session.ide.id,
      { signal },
    )
    .catch(() => {
      throwIfAborted(signal);
      return null;
    });
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as Partial<IdeStructure>;
    return {
      commandWindow: parsed.commandWindow === true,
      commandWindowView: parsed.commandWindowView === true,
      liveOutput: parsed.liveOutput === true,
    };
  } catch {
    return null;
  }
}

/** 列出缺失的结构名（给状态报告用，包含非阻塞项）。 */
export function missingStructures(structure: IdeStructure): string[] {
  const missing: string[] = [];
  if (!structure.commandWindow) missing.push('命令行输入区（textarea.keyCapture）');
  if (!structure.commandWindowView) missing.push('命令行窗口文本区（.commandWindowView）');
  if (!structure.liveOutput) missing.push('实时输出区（.liveOutputRegion）');
  return missing;
}

/**
 * 执行必需的结构：输入区（打字）和窗口文本区（读输出）。
 * `.liveOutputRegion` 只在状态报告里作为提示，不阻塞执行（不同构建可能没有它）。
 */
export function blockingStructures(structure: IdeStructure): string[] {
  const missing: string[] = [];
  if (!structure.commandWindow) missing.push('命令行输入区（textarea.keyCapture）');
  if (!structure.commandWindowView) missing.push('命令行窗口文本区（.commandWindowView）');
  return missing;
}

/** 取 IDE 上下文；没有就按页面状态抛出带行动建议的错误。 */
export async function ensureIde(session: OnlineSession, signal?: AbortSignal): Promise<ExecutionContextDescription> {
  throwIfAborted(signal);
  if (session.ide) return session.ide;
  const facts = await readPageFacts(session, signal);
  throw pageStateError(classifyPage(facts), facts);
}

/** 检查执行必需的 IDE 结构；缺失时抛 ui-changed。 */
export async function ensureIdeStructure(session: OnlineSession): Promise<IdeStructure> {
  const structure = await readIdeStructure(session);
  if (!structure) {
    throw new MatlabError(
      'ui-changed',
      '无法读取 MATLAB Online IDE 的页面结构。',
      '用 matlab_session_status 记录版本与结构检查结果；确认 IDE 已真正加载后重试。',
    );
  }
  const missing = blockingStructures(structure);
  if (missing.length) throw structureError(missing);
  return structure;
}

/** 结构是否已满足执行（纯函数，便于测试）。 */
export function isIdeReady(structure: IdeStructure | null): boolean {
  return !!structure && blockingStructures(structure).length === 0;
}

/** 文件上传控件选择器（由 run 与 transfer 共用）。 */
export const UPLOAD_INPUT = '#fileupload';

/**
 * 等上传控件就绪。
 *
 * 刚打开 IDE 或页面刚重连时，命令行结构已出现但 `#fileupload` 还没挂载，
 * 直接上传会失败；这里轮询几秒，超时才报可行动错误。
 */
export async function waitForUploadInput(
  cdp: Cdp,
  ctxId: number,
  timeoutMs = 6000,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    const present = await cdp
      .eval(`!!document.querySelector(${JSON.stringify(UPLOAD_INPUT)})`, ctxId, { signal })
      .catch((error: unknown) => {
        throwIfAborted(signal);
        if (isInvalidExecutionContextError(error)) throw error;
        return false;
      });
    if (present === true) return;
    await sleep(250, signal);
  }
  throw new MatlabError(
    'ui-changed',
    'IDE 里找不到文件上传控件（#fileupload）。',
    '刷新 MATLAB Online 页面并重新进入 IDE 后重试。',
  );
}

/**
 * 等 IDE 真正可执行。
 *
 * 实测：刚点开 IDE 时命令行结构已经出现，但文件上传控件等部件还会晚几秒挂载，
 * 此时直接上传会报 "file input selector did not resolve"。这里多等一会儿，
 * 超时仍不 ready 才报错。
 */
export async function waitForIdeReady(
  session: OnlineSession,
  timeoutMs = 10000,
  signal?: AbortSignal,
): Promise<IdeStructure> {
  throwIfAborted(signal);
  const deadline = Date.now() + timeoutMs;
  let structure = await readIdeStructure(session, signal);
  while (!isIdeReady(structure) && Date.now() < deadline) {
    await sleep(250, signal);
    structure = await readIdeStructure(session, signal);
  }
  if (!structure) {
    throw new MatlabError(
      'ui-changed',
      '无法读取 MATLAB Online IDE 的页面结构。',
      '刷新 MATLAB Online 页面后重试。',
    );
  }
  const missing = blockingStructures(structure);
  if (missing.length) throw structureError(missing);
  return structure;
}
