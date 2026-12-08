// 在 MATLAB Online 的 Files 面板里双击进入一个文件夹，然后报告目标文件是否可见。
//
//   node lib/cli/enter-folder.js <folder> [file]
//
// 会话发现（选页面、收上下文）统一交给 session.ts：这里只负责 Files 面板的
// 定位与双击，失败走 errors.ts 的错误模型（不再抛裸 Error）。

import { sleep, throwIfAborted } from '../utils.js';
import { MatlabError } from './errors.js';
import { ensureIde, openOnlineSession, type OnlineSession } from './session.js';

/** 进入文件夹的参数；port / match / frame 不传时用原型阶段的默认值。 */
export interface EnterFolderOptions {
  folder: string;
  /** 可选的期望文件名：进入后检查它是否出现在文件面板里。 */
  file?: string | null;
  port?: number;
  match?: string;
  frame?: string;
  /** 可选取消信号：宿主取消任务时立即停止连接、求值与点击。 */
  signal?: AbortSignal;
}

export interface FolderHitFound {
  found: true;
  x: number;
  y: number;
}

export interface FolderHitMissing {
  found: false;
}

export type FolderHit = FolderHitFound | FolderHitMissing;

export interface EnterFolderResult {
  entered: true;
  fileVisible?: boolean;
  target?: FolderHit;
}

interface Point {
  x: number;
  y: number;
}

/** 执行一段返回 JSON 字符串的表达式并解析。 */
async function evalJson<T>(
  session: OnlineSession,
  expression: string,
  contextId: number,
  signal?: AbortSignal,
): Promise<T> {
  return JSON.parse(String(await session.cdp.eval(expression, contextId, { signal }))) as T;
}

/** 取主页面里 IDE iframe 的左上角偏移（页面坐标 = iframe 偏移 + IDE 内坐标）。 */
async function readIframeOffset(session: OnlineSession, signal?: AbortSignal): Promise<Point> {
  if (!session.main) {
    throw new MatlabError(
      'connect-failed',
      '连上了浏览器，但没有拿到 MATLAB Online 主页面的执行上下文。',
      '刷新 MATLAB Online 页面后重试。',
    );
  }
  return evalJson<Point>(
    session,
    `(() => { const f = document.querySelector('iframe'); const r = f.getBoundingClientRect(); return JSON.stringify({ x: r.x, y: r.y }); })()`,
    session.main.id,
    signal,
  );
}

/** 双击 Files 面板里的文件夹；`file` 给定时再确认目标文件可见。 */
export async function enterFolder(options: EnterFolderOptions): Promise<EnterFolderResult> {
  const signal = options.signal;
  throwIfAborted(signal);
  const session = await openOnlineSession({
    port: options.port,
    match: options.match,
    frame: options.frame,
    signal,
  });
  try {
    // IDE 上下文缺失时 ensureIde 会按页面状态抛 needs-login / ide-closed / ui-changed。
    const ide = await ensureIde(session, signal);
    const iframe = await readIframeOffset(session, signal);

    const find = (name: string): Promise<FolderHit> =>
      evalJson<FolderHit>(
        session,
        `(() => {
      const hits = [...document.querySelectorAll('span,div,td')]
        .filter(e => e.children.length === 0 && e.textContent.trim() === ${JSON.stringify(name)} && e.getClientRects().length)
        .map(e => ({ e, r: e.getBoundingClientRect() }))
        .filter(o => o.r.height > 5 && o.r.width > 5 && o.r.x < 430);
      if (!hits.length) return JSON.stringify({ found: false });
      const best = hits[0];
      best.e.scrollIntoView({ block: 'center' });
      const r = best.e.getBoundingClientRect();
      return JSON.stringify({ found: true, x: r.x + 20, y: r.y + r.height / 2 });
    })()`,
        ide.id,
        signal,
      );

    const folder = await find(options.folder);
    if (!folder.found) {
      throw new MatlabError(
        'ui-changed',
        `Files 面板里没有找到文件夹行：${options.folder}。`,
        '刷新 Files 面板（或重新进入父目录）后重试，并确认当前目录下确实有该文件夹。',
      );
    }
    const fx = iframe.x + folder.x,
      fy = iframe.y + folder.y;
    // 双击进入
    for (const clickCount of [1, 2]) {
      throwIfAborted(signal);
      await session.cdp.send(
        'Input.dispatchMouseEvent',
        { type: 'mousePressed', x: fx, y: fy, button: 'left', clickCount },
        { signal },
      );
      await session.cdp.send(
        'Input.dispatchMouseEvent',
        { type: 'mouseReleased', x: fx, y: fy, button: 'left', clickCount },
        { signal },
      );
      await sleep(120, signal);
    }
    await sleep(1500, signal);

    if (options.file) {
      const target = await find(options.file);
      return { entered: true, fileVisible: target.found, target };
    }
    return { entered: true };
  } finally {
    session.cdp.close();
  }
}
