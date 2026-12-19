/**
 * 目标发现与帧选择：纯函数 + 一个网络请求，不依赖 WebSocket。
 *
 * 关键事实（详见 docs/FINDINGS.md）：
 *   - MATLAB Online 的 IDE 在跨域 iframe 里，`/json/list` 里**没有**独立的
 *     iframe target，只能靠 `Runtime.executionContextCreated` 的 origin 区分；
 *   - 同一站点可能同时开着 IDE 和 "MATLAB Home" 两个标签页，URL 完全一样，
 *     所以选 tab 时按标题打分，而不是简单取第一个。
 */

import type { ExecutionContextDescription, PageTarget, TargetInfo } from './types.js';

/** 拉取 `GET /json/list`（零依赖，Node ≥ 22 自带 fetch）。 */
export async function listTargets(
  port = 9222,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<TargetInfo[]> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`/json/list timeout after ${timeoutMs}ms`)), timeoutMs);
  const onAbort = (): void => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: controller.signal });
    if (!res.ok) throw new Error(`/json/list -> HTTP ${res.status}`);
    return (await res.json()) as TargetInfo[];
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

function isPageTarget(t: TargetInfo): t is PageTarget {
  return t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string' && t.webSocketDebuggerUrl.length > 0;
}

/**
 * 从目标列表里选一个 page，并保证它带 `webSocketDebuggerUrl`。
 *
 * 同一个站点可能同时开着 IDE 和 "MATLAB Home" 两个标签页，URL 完全一样。
 * 优先选 IDE（标题为 MATLAB / MATLAB Online …），排除 "MATLAB Home"。
 */
export function pickPage(targets: TargetInfo[], match = 'matlab.mathworks.com'): PageTarget {
  const pages = targets.filter(isPageTarget);
  if (!pages.length) throw new Error('no page targets');
  const score = (t: TargetInfo): number => {
    const title = t.title || '';
    let s = 0;
    if (/^MATLAB\b/.test(title)) s += 2;
    if (/MATLAB\s*Home/i.test(title)) s -= 4;
    if ((t.url || '').includes(match)) s += 1;
    return s;
  };
  const matching = pages.filter((t) => (t.url || '').includes(match));
  const candidates = matching.length && !matching.every((t) => /MATLAB\s*Home/i.test(t.title || '')) ? matching : pages;
  return [...candidates].sort((a, b) => score(b) - score(a))[0];
}

/**
 * 在已收集的执行上下文里挑一个。
 *
 * 不传 frameMatch 时取主框架的 default 上下文（跳过 chrome-extension 的
 * isolated world）；传了则按 origin 子串匹配，优先 `isDefault` 的那个。
 */
export function findContext(
  contexts: ExecutionContextDescription[],
  frameMatch?: string | null,
): ExecutionContextDescription | undefined {
  if (!frameMatch) {
    const main = contexts.find((c) => c.auxData && c.auxData.isDefault && c.origin && !c.origin.startsWith('chrome-extension'));
    return main || contexts[0];
  }
  const hit = contexts.find((c) => (c.origin || '').includes(frameMatch) && c.auxData && c.auxData.isDefault);
  return hit || contexts.find((c) => (c.origin || '').includes(frameMatch));
}
