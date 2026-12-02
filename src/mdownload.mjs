#!/usr/bin/env node
// 从 MATLAB Online 的 Files 面板下载一个文件到本地（右键 → 下载）。
//
//   node mdownload.mjs <远端文件名> [本地目录]
//
// 实现要点：
//   1. Page.setDownloadBehavior 指定下载目录；
//   2. 文件行先 scrollIntoView，确认落在可视区（被裁掉时右键会落空）；
//   3. 右键 → 找「下载」菜单项 → 左键点击；
//   4. 轮询下载目录，等文件落盘（跳过 .crdownload 临时文件）。

import { listTargets, pickPage, Cdp } from './cdp-lib.mjs';
import { mkdirSync, readdirSync, statSync, existsSync } from 'node:fs';

const PORT = Number(process.env.CDP_PORT || 9222);
const MATCH = process.env.CDP_MATCH || 'matlab.mathworks.com';
const FRAME = process.env.MATLAB_FRAME || 'matlab-1b';
const NAME = process.argv[2];
const OUT = process.argv[3] || `${process.env.USERPROFILE}\\.dsh\\browser-lab\\downloads`;

if (!NAME) {
  console.error('usage: node mdownload.mjs <remote-file-name> [local-dir]');
  process.exit(2);
}
mkdirSync(OUT, { recursive: true });
const before = new Set(readdirSync(OUT));

const page = pickPage(await listTargets(PORT), MATCH);
const cdp = await new Cdp(page.webSocketDebuggerUrl).open();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  await cdp.collectContexts(900);
  const main = cdp.findContext('matlab.mathworks.com');
  const ide = cdp.findContext(FRAME);
  if (!ide) throw new Error('IDE frame context not found');

  await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: OUT });

  const iframe = JSON.parse(await cdp.eval(
    `(() => { const f = document.querySelector('iframe'); const r = f.getBoundingClientRect(); return JSON.stringify({ x: r.x, y: r.y }); })()`,
    main.id,
  ));

  const row = JSON.parse(await cdp.eval(
    `(() => {
      const target = ${JSON.stringify(NAME)};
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
  ));
  if (!row.found) throw new Error('文件行未找到（当前文件夹里没有该文件？）: ' + NAME);
  if (!row.inView) throw new Error('滚动后文件行仍不在可视区');

  const rx = iframe.x + row.x, ry = iframe.y + row.y;
  // 先按 Esc 清掉可能残留的菜单：否则右键会被当成"关掉旧菜单"，抓不到新菜单。
  await cdp.press('Escape');
  await sleep(200);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rx, y: ry, button: 'right', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rx, y: ry, button: 'right', clickCount: 1 });
  await sleep(900);

  const item = JSON.parse(await cdp.eval(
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
  ));
  if (!item.found) throw new Error('「下载」菜单项未找到');

  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: iframe.x + item.x, y: iframe.y + item.y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: iframe.x + item.x, y: iframe.y + item.y, button: 'left', clickCount: 1 });

  const deadline = Date.now() + 60000;
  let got = null;
  while (Date.now() < deadline) {
    await sleep(700);
    const fresh = readdirSync(OUT).filter((f) => !before.has(f) && !f.endsWith('.crdownload') && !f.endsWith('.tmp'));
    if (fresh.length) { got = fresh[0]; break; }
  }
  if (!got) throw new Error('下载超时（60s）');
  console.log(JSON.stringify({ file: got, path: `${OUT}\\${got}`, bytes: statSync(`${OUT}\\${got}`).size }));
} finally {
  cdp.close();
}
