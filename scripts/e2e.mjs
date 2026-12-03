#!/usr/bin/env node
// 端到端验收：不启动 DSH，直接以假 ctx 调用插件的 apply()，
// 再用 defineTool 产出的 execute 通过真实浏览器跑一次。
//
//   node scripts/e2e.mjs                     # matlab_run: disp(1+1)
//   node scripts/e2e.mjs run "size(magic(4))"
//   node scripts/e2e.mjs upload <main.m> [data.csv ...]   # 上传本地脚本与数据后运行
//   node scripts/e2e.mjs status              # 会话自检（不执行 MATLAB）
//   node scripts/e2e.mjs status --deep       # 自检 + 只读探针
//   node scripts/e2e.mjs screenshot          # 导出全部图窗
//   node scripts/e2e.mjs screenshot 2        # 只导出第 2 个图窗
//   node scripts/e2e.mjs read out.csv        # 回读 MATLAB Drive 文件
//
// 需要：本机 Edge 已开调试端口；除 status 外的目标还需要 MATLAB Online 已登录并停在就绪状态。

import { apply } from '../lib/plugin.js'

const tools = new Map()
const fakeCtx = {
  tools: {
    register(definition) {
      tools.set(definition.name, definition)
      return () => {}
    },
  },
  // 插件在 execute 里只对可选服务做降级处理（附件/LLM），验收环境直接视为不可用。
  get() {
    return undefined
  },
}

apply(fakeCtx, { cdpPort: 9222, frame: 'matlab-1b', timeoutSeconds: 120 })

if (!tools.size) {
  console.error('FAIL: 插件没有注册任何工具')
  process.exit(1)
}
console.log(`registered tools: ${[...tools.keys()].join(', ')}`)

const [toolName = 'run', ...rest] = process.argv.slice(2)
const TOOL_NAMES = {
  run: 'matlab_run',
  upload: 'matlab_upload_and_run',
  status: 'matlab_session_status',
  screenshot: 'matlab_screenshot',
  read: 'matlab_read_file',
}
const tool = tools.get(TOOL_NAMES[toolName])
if (!tool) {
  console.error(`FAIL: 没有注册工具 ${TOOL_NAMES[toolName] ?? toolName}`)
  process.exit(2)
}

const controller = new AbortController()
const exec = { signal: controller.signal }

try {
  let args
  if (toolName === 'run') args = { code: rest[0] || 'disp(1+1)' }
  else if (toolName === 'status') args = { deep: rest.includes('--deep') }
  else if (toolName === 'screenshot') args = rest[0] ? { figure: Number(rest[0]) } : {}
  else if (toolName === 'read') args = rest[1] ? { path: rest[0], timeoutSeconds: Number(rest[1]) } : { path: rest[0] }
  else if (toolName === 'upload') {
    args = rest.length > 1 ? { main: rest[0], files: rest.slice(1) } : { main: rest[0] }
  } else {
    console.error(`不支持的验收目标：${toolName}`)
    process.exit(2)
  }
  const value = await tool.execute(args, exec)
  console.log('--- 输出 ---')
  console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2))
  // 渲染一次，确认 render 不会在真实返回值上抛错
  const rendered = tool.output.render(args, value)
  console.log('--- 渲染块 ---')
  console.log(JSON.stringify(rendered.map((block) => block.type)))
  console.log('--- e2e 通过 ---')
} catch (error) {
  console.error('FAIL:', error.message)
  process.exit(1)
}
