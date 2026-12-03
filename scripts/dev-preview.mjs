#!/usr/bin/env node
// 开发用：把 docs/preview.svg 用 Edge 渲染成 PNG，供人工核对（详情页预览图）。
//   node scripts/dev-preview.mjs   # 需要本机 Edge 已开 9222 调试端口
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { Cdp } from '../lib/cdp/client.js'
import { listTargets } from '../lib/cdp/frames.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const version = await (await fetch('http://127.0.0.1:9222/json/version')).json()
const browser = await new Cdp(version.webSocketDebuggerUrl).open()
let targetId = null
try {
  const fileUrl = pathToFileURL(join(ROOT, 'docs', 'preview.svg')).href
  const created = await browser.send('Target.createTarget', { url: fileUrl })
  targetId = created.targetId
  await sleep(1200)
  const page = (await listTargets(9222)).find((t) => t.id === targetId)
  if (!page) throw new Error('preview target not found')
  const cdp = await new Cdp(page.webSocketDebuggerUrl).open()
  try {
    await cdp.send('Page.enable')
    const shot = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      clip: { x: 0, y: 0, width: 660, height: 320, scale: 1 },
    })
    writeFileSync('D:/Stranger_things/dsh-matlab-online/.tmp-preview.png', Buffer.from(shot.data, 'base64'))
    console.log('preview rendered -> .tmp-preview.png')
  } finally {
    cdp.close()
  }
} finally {
  if (targetId) await browser.send('Target.closeTarget', { targetId }).catch(() => {})
  browser.close()
}
