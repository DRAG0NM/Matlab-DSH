#!/usr/bin/env node
// 恢复脚本：重载 MATLAB Online 页面并等待 IDE 就绪。
// 用于会话卡在"忙碌"态、Ctrl+C 无效时。
//   node scripts/dev-recover.mjs
import { Cdp } from '../lib/cdp/client.js'
import { findContext, listTargets, pickPage } from '../lib/cdp/frames.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const page = pickPage(await listTargets(9222), 'matlab.mathworks.com')
const cdp = await new Cdp(page.webSocketDebuggerUrl).open()

try {
  await cdp.send('Page.enable')
  console.log('重载页面…')
  await cdp.send('Page.reload', { ignoreCache: false }).catch(async () => {
    // 有未保存改动时会弹 beforeunload，接受即可
    await cdp.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {})
  })

  const deadline = Date.now() + 120000
  let ready = false
  while (Date.now() < deadline) {
    await sleep(3000)
    try {
      if (!cdp.contexts.length) await cdp.collectContexts(600)
      else await cdp.send('Runtime.enable')
      const ctx = findContext(cdp.contexts, 'matlab-1b')
      if (!ctx) continue
      const ok = await cdp.eval(
        `(() => {
          const t = [...document.querySelectorAll('textarea.keyCapture')].find(x => x.getAttribute('aria-label') === 'Command Window');
          const v = [...document.querySelectorAll('.commandWindowView')].find(e => e.getClientRects().length);
          return JSON.stringify({ hasInput: !!t, tail: v ? v.innerText.replace(/\\s+/g, ' ').slice(-60) : null });
        })()`,
        ctx.id,
      )
      const state = JSON.parse(ok)
      if (state.hasInput) {
        console.log('IDE 已就绪:', JSON.stringify(state))
        ready = true
        break
      }
    } catch (e) {
      // 页面重载过程中上下文会失效，继续等
    }
  }
  if (!ready) {
    console.error('120s 内 IDE 未就绪')
    process.exit(1)
  }
} finally {
  cdp.close()
}
