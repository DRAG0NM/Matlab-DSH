// 从 MATLAB Online 的 Files 面板下载一个文件到本地（右键 → 下载）。
//
//   node lib/cli/mdownload.js <远端文件名> [本地目录]
//
// 实现要点：
//   1. Page.setDownloadBehavior 指定下载目录；
//   2. 文件行先 scrollIntoView，确认落在可视区（被裁掉时右键会落空）；
//   3. 右键 → 找「下载」菜单项 → 左键点击；
//   4. 轮询下载目录，等文件落盘（跳过 .crdownload 临时文件）。

import { mkdirSync, readdirSync, statSync } from 'node:fs';

import { Cdp } from '../cdp/client.js';
import { findContext, listTargets, pickPage } from '../cdp/frames.js';

/** 下载参数；port / match / frame 不传时用原型阶段的默认值。 */
export interface DownloadOptions {
  /** 远端文件名（Files 面板里显示的名字）。 */
  name: string;
  /** 本地下载目录（不存在会自动创建）。 */
  outDir: string;
  port?: number;
  match?: string;
  frame?: string;
}

export interface DownloadResult {
  file: string;
  path: string;
  bytes: number;
}

interface Point {
  x: number;
  y: number;
}

type FileRow = { found: false } | { found: true; inView: boolean; x: number; y: number };
type MenuItem = { found: false } | { found: true; x: number; y: number };

/** 执行一段返回 JSON 字符串的表达式并解析（避免各处重复写 JSON.parse）。 */
async function evalJson<T>(cdp: Cdp, expression: string, contextId: number): Promise<T> {
  return JSON.parse(String(await cdp.eval(expression, contextId))) as T;
}

/** 右键 Files 面板里的一个文件并保存到 `outDir`，等文件真正落盘后返回信息。 */
export async function downloadRemoteFile(options: DownloadOptions): Promise<DownloadResult> {
  const port = options.port ?? 9222;
  const match = options.match ?? 'matlab.mathworks.com';
  const frame = options.frame ?? 'matlab-1b';
  const outDir = options.outDir;
  const name = options.name;

  mkdirSync(outDir, { recursive: true });
  const before = new Set(readdirSync(outDir));

  const page = pickPage(await listTargets(port), match);
  const cdp = await new Cdp(page.webSocketDebuggerUrl).open();
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    const contexts = await cdp.collectContexts(900);
    const main = findContext(contexts, 'matlab.mathworks.com');
    const ide = findContext(contexts, frame);
    if (!main) throw new Error('main frame context not found');
    if (!ide) throw new Error('IDE frame context not found');

    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: outDir });

    const iframe = await evalJson<Point>(cdp,
      `(() => { const f = document.querySelector('iframe'); const r = f.getBoundingClientRect(); return JSON.stringify({ x: r.x, y: r.y }); })()`,
      main.id,
    );

    const row = await evalJson<FileRow>(cdp,
      `(() => {
      const target = ${JSON.stringify(name)};
      const hits = [...document.querySelectorAll('span,div,td')]
        .filter(e => e.children.length === 0 && e.textContent.trim() === target && e.getClientRects().length)
        .map(e => ({ e, r: e.getBoundingClientRect() }))
        .filter(o => o.r.height > 5 && o.r.width > 5);
      if (!hits.length) return JSON.stringify({ found: false });
      const best = hits.sort((a, b) => a.r.x - b.r.x || b.r.width - a.r.width)[0];
      best.e.scrollIntoView({ block: 'center' });
      const r = best.e.getBoundingClientRect();
      const inView = r.top > 0 && r.bottom < window.innerHeight && r.left > 0 && r.right < window.innerWidth;
      return JSON.stringify({ found: true, inView, x: r.x + 20, y: r.y + r.height / 2 });
    })()`,
      ide.id,
    );
    if (!row.found) throw new Error('文件行未找到（当前文件夹里没有该文件？）: ' + name);
    if (!row.inView) throw new Error('滚动后文件行仍不在可视区');

    const rx = iframe.x + row.x, ry = iframe.y + row.y;
    // 先按 Esc 清掉可能残留的菜单：否则右键会被当成"关掉旧菜单"，抓不到新菜单。
    await cdp.press('Escape');
    await sleep(200);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rx, y: ry, button: 'right', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rx, y: ry, button: 'right', clickCount: 1 });
    await sleep(900);

    const item = await evalJson<MenuItem>(cdp,
      `(() => {
      // 菜单项是 <span class="mwTextLine">下载</span>，也可能被包在 div 里；
      // 取可见、文字恰好为"下载"的最深层元素。
      const hits = [...document.querySelectorAll('span.mwTextLine,span,div')]
        .filter(e => e.children.length === 0 && e.textContent.trim() === '下载' && e.getClientRects().length);
      if (!hits.length) return JSON.stringify({ found: false });
      const r = hits[hits.length - 1].getBoundingClientRect();
      return JSON.stringify({ found: true, x: r.x + r.width / 2, y: r.y + r.height / 2 });
    })()`,
      ide.id,
    );
    if (!item.found) throw new Error('「下载」菜单项未找到');

    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: iframe.x + item.x, y: iframe.y + item.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: iframe.x + item.x, y: iframe.y + item.y, button: 'left', clickCount: 1 });

    const deadline = Date.now() + 60000;
    let got: string | null = null;
    while (Date.now() < deadline) {
      await sleep(700);
      const fresh = readdirSync(outDir).filter((f) => !before.has(f) && !f.endsWith('.crdownload') && !f.endsWith('.tmp'));
      if (fresh.length) { got = fresh[0]; break; }
    }
    if (!got) throw new Error('下载超时（60s）');
    const downloadedPath = `${outDir}\\${got}`;
    return { file: got, path: downloadedPath, bytes: statSync(downloadedPath).size };
  } finally {
    cdp.close();
  }
}
