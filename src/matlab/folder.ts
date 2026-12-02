// 在 MATLAB Online 的 Files 面板里双击进入一个文件夹，然后报告目标文件是否可见。
//
//   node lib/cli/enter-folder.js <folder> [file]

import { Cdp } from '../cdp/client.js';
import { findContext, listTargets, pickPage } from '../cdp/frames.js';

/** 进入文件夹的参数；port / match / frame 不传时用原型阶段的默认值。 */
export interface EnterFolderOptions {
  folder: string;
  /** 可选的期望文件名：进入后检查它是否出现在文件面板里。 */
  file?: string | null;
  port?: number;
  match?: string;
  frame?: string;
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
async function evalJson<T>(cdp: Cdp, expression: string, contextId: number): Promise<T> {
  return JSON.parse(String(await cdp.eval(expression, contextId))) as T;
}

/** 双击 Files 面板里的文件夹；`file` 给定时再确认目标文件可见。 */
export async function enterFolder(options: EnterFolderOptions): Promise<EnterFolderResult> {
  const port = options.port ?? 9222;
  const match = options.match ?? 'matlab.mathworks.com';
  const frame = options.frame ?? 'matlab-1b';
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  const page = pickPage(await listTargets(port), match);
  const cdp = await new Cdp(page.webSocketDebuggerUrl).open();
  try {
    const contexts = await cdp.collectContexts(900);
    const main = findContext(contexts, 'matlab.mathworks.com');
    const ide = findContext(contexts, frame);
    if (!main) throw new Error('main frame context not found');
    if (!ide) throw new Error('IDE frame not found');

    const iframe = await evalJson<Point>(cdp,
      `(() => { const f = document.querySelector('iframe'); const r = f.getBoundingClientRect(); return JSON.stringify({ x: r.x, y: r.y }); })()`,
      main.id,
    );
    const find = (name: string): Promise<FolderHit> => evalJson<FolderHit>(cdp,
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
    );

    const folder = await find(options.folder);
    if (!folder.found) throw new Error('文件夹行未找到: ' + options.folder + '（文件面板可能需要刷新）');
    const fx = iframe.x + folder.x, fy = iframe.y + folder.y;
    // 双击进入
    for (const clickCount of [1, 2]) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: fx, y: fy, button: 'left', clickCount });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: fx, y: fy, button: 'left', clickCount });
      await sleep(120);
    }
    await sleep(1500);

    if (options.file) {
      const target = await find(options.file);
      return { entered: true, fileVisible: target.found, target };
    }
    return { entered: true };
  } finally {
    cdp.close();
  }
}
