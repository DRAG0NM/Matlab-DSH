#!/usr/bin/env node
// 在 MATLAB Online 的 Files 面板里双击进入一个文件夹，然后报告目标文件是否可见。
//   node enter-folder.mjs <folder> [file]
import { listTargets, pickPage, Cdp } from 'file:///C:/Users/Administrator/projects/dsh-matlab-online/src/cdp-lib.mjs';

const FOLDER = process.argv[2];
const FILE = process.argv[3] || null;
const page = pickPage(await listTargets(9222), 'matlab.mathworks.com');
const cdp = await new Cdp(page.webSocketDebuggerUrl).open();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  await cdp.collectContexts(900);
  const main = cdp.findContext('matlab.mathworks.com');
  const ide = cdp.findContext('matlab-1b');
  if (!ide) throw new Error('IDE frame not found');
  const iframe = JSON.parse(await cdp.eval(
    `(() => { const f = document.querySelector('iframe'); const r = f.getBoundingClientRect(); return JSON.stringify({ x: r.x, y: r.y }); })()`,
    main.id,
  ));
  const find = async (name) => JSON.parse(await cdp.eval(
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
  ));

  const folder = await find(FOLDER);
  if (!folder.found) throw new Error('文件夹行未找到: ' + FOLDER + '（文件面板可能需要刷新）');
  const fx = iframe.x + folder.x, fy = iframe.y + folder.y;
  // 双击进入
  for (const clickCount of [1, 2]) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: fx, y: fy, button: 'left', clickCount });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: fx, y: fy, button: 'left', clickCount });
    await sleep(120);
  }
  await sleep(1500);

  if (FILE) {
    const target = await find(FILE);
    console.log(JSON.stringify({ entered: true, fileVisible: target.found, target }));
  } else {
    console.log(JSON.stringify({ entered: true }));
  }
} finally {
  cdp.close();
}
