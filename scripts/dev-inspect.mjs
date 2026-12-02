#!/usr/bin/env node
// 开发用探针：查看命令行输入框与窗口状态，并可选执行一次"清行"动作。
//   node scripts/dev-inspect.mjs            # 只看
//   node scripts/dev-inspect.mjs --escape   # 发 Esc 后再看
//   node scripts/dev-inspect.mjs --ctrlc    # 发 Ctrl+C 后再看
import { Cdp } from '../lib/cdp/client.js'
import { findContext, listTargets, pickPage } from '../lib/cdp/frames.js'

const action = process.argv[2]
const targets = await listTargets(9222)
const page = pickPage(targets, 'matlab.mathworks.com')
const cdp = await new Cdp(page.webSocketDebuggerUrl).open()

const READ = `(() => {
  const t = [...document.querySelectorAll('textarea.keyCapture')].find(x => x.getAttribute('aria-label') === 'Command Window');
  const v = [...document.querySelectorAll('.commandWindowView')].find(e => e.getClientRects().length);
  return JSON.stringify({
    inputValue: t ? t.value : null,
    inputLen: t ? t.value.length : 0,
    focused: t ? document.activeElement === t : false,
    windowTail: v ? v.innerText.replace(/\\s+/g, ' ').slice(-120) : null,
  });
})()`

try {
  await cdp.collectContexts(800)
  const ctx = findContext(cdp.contexts, 'matlab-1b')
  if (!ctx) throw new Error('IDE frame not found')

  const before = JSON.parse(await cdp.eval(READ, ctx.id))
  console.log('处理前:', JSON.stringify(before, null, 1))

  if (action === '--escape') {
    await cdp.press('Escape')
  } else if (action === '--ctrlc') {
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'c', code: 'KeyC', windowsVirtualKeyCode: 67, nativeVirtualKeyCode: 67, modifiers: 2,
    })
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'c', code: 'KeyC', windowsVirtualKeyCode: 67, nativeVirtualKeyCode: 67, modifiers: 2,
    })
  } else {
    process.exit(0)
  }

  await new Promise((r) => setTimeout(r, 800))
  const after = JSON.parse(await cdp.eval(READ, ctx.id))
  console.log('处理后:', JSON.stringify(after, null, 1))
} finally {
  cdp.close()
}
