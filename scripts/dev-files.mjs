#!/usr/bin/env node
// 开发用探针：查看侧边「当前文件夹」面板的行列表（v0.5 产物收集依赖它，见 FINDINGS §12）。
// 实测用途：确认面板目录与 MATLAB `pwd` 是否漂移、新文件是否出现在面板里。
//   node scripts/dev-files.mjs            # 紧凑摘要
//   node scripts/dev-files.mjs --rows     # 只列出面板里的文件行
//   node scripts/dev-files.mjs [文件名]   # 摘要 + 该文件名是否在面板里
import { Cdp } from '../lib/cdp/client.js'
import { findContext, listTargets, pickPage } from '../lib/cdp/frames.js'

const args = process.argv.slice(2)
const ROWS = args.includes('--rows')
const NAME = args.find((a) => !a.startsWith('--')) || null

const page = pickPage(await listTargets(9222), 'matlab.mathworks.com')
const cdp = await new Cdp(page.webSocketDebuggerUrl).open()

const EXPR = `(() => {
  const rows = [...document.querySelectorAll('.treeNodeData')].map((e) => (e.innerText || '').trim());
  const body = document.body.innerText || '';
  const browser = document.querySelector('.CurrentFolderBrowser');
  const banner = document.querySelector('.bannerWidget.top.filePathBanner');
  return JSON.stringify({
    rows,
    nameInPanel: ${JSON.stringify(NAME)} ? rows.includes(${JSON.stringify(NAME)}) : null,
    nameInBody: ${JSON.stringify(NAME)} ? body.includes(${JSON.stringify(NAME)}) : null,
    pwdLine: (body.match(/\\/MATLAB Drive[^\\n]*/) || [''])[0].slice(0, 80),
    banner: banner ? banner.innerText.trim().slice(0, 80) : null,
    browserHtmlHead: browser ? browser.outerHTML.slice(0, 300) : null,
  });
})()`

try {
  await cdp.collectContexts(800)
  const ide = findContext(cdp.contexts, 'matlab-1b')
  if (!ide) throw new Error('IDE frame not found')
  const facts = JSON.parse(await cdp.eval(EXPR, ide.id))
  if (ROWS) {
    console.log(facts.rows.join('\n'))
  } else {
    console.log(JSON.stringify(facts, null, 2))
  }
} finally {
  cdp.close()
}
