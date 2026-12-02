#!/usr/bin/env node
// 进入 MATLAB Online：点"打开 MATLAB Online"并等待 IDE 就绪。
import { Cdp } from '../lib/cdp/client.js'
import { findContext, listTargets, pickPage } from '../lib/cdp/frames.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const page = pickPage(await listTargets(9222), 'matlab.mathworks.com')
const cdp = await new Cdp(page.webSocketDebuggerUrl).open()

const CLICK = `(() => {
  const b = [...document.querySelectorAll('button')].find(e => /MATLAB\\s*Online/i.test(e.innerText || ''));
  if (!b) return 'no-button';
  b.click();
  return 'clicked';
})()`

const READY = `(() => {
  const t = [...document.querySelectorAll('textarea.keyCapture')].find(x => x.getAttribute('aria-label') === 'Command Window');
  const v = [...document.querySelectorAll('.commandWindowView')].find(e => e.getClientRects().length);
  return JSON.stringify({ ready: !!t, tail: v ? v.innerText.replace(/\\s+/g, ' ').slice(-50) : null });
})()`

try {
  await cdp.collectContexts(1000)
  const main = findContext(cdp.contexts, 'matlab.mathworks.com')
  if (!main) throw new Error('找不到主页执行上下文')

  const clicked = await cdp.eval(CLICK, main.id)
  console.log('click:', clicked)

  const deadline = Date.now() + 120000
  while (Date.now() < deadline) {
    await sleep(3000)
    try {
      await cdp.collectContexts(400)
      const ctx = findContext(cdp.contexts, 'matlab-1b')
      if (!ctx) continue
      const state = JSON.parse(await cdp.eval(READY, ctx.id))
      if (state.ready) {
        console.log('IDE 就绪:', JSON.stringify(state))
        process.exit(0)
      }
    } catch {
      // 页面加载过程中上下文会失效
    }
  }
  console.error('超时：IDE 未就绪')
  process.exit(1)
} finally {
  cdp.close()
}
