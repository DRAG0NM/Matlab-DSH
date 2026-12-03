#!/usr/bin/env node
// 端到端验收：不启动 DSH，直接以假 ctx 调用插件的 apply()，
// 再用 defineTool 产出的 execute 通过真实浏览器跑一次。
//
//   node scripts/e2e.mjs                     # matlab_run: disp(1+1)
//   node scripts/e2e.mjs run "size(magic(4))"
//   node scripts/e2e.mjs status              # 会话自检（不执行 MATLAB）
//   node scripts/e2e.mjs status --deep       # 自检 + 只读探针
//   node scripts/e2e.mjs screenshot          # 导出全部图窗
//   node scripts/e2e.mjs screenshot 2        # 只导出第 2 个图窗
//
// 需要：本机 Edge 已开调试端口；run/screenshot/status --deep 还需要 MATLAB Online 已登录并停在就绪状态。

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
const TOOL_NAMES = { run: 'matlab_run', status: 'matlab_session_status', screenshot: 'matlab_screenshot' }
const tool = tools.get(TOOL_NAMES[toolName])
if (!tool) {
  console.error(`FAIL: 没有注册工具 ${TOOL_NAMES[toolName] ?? toolName}`)
  process.exit(2)
}

const controller = new AbortController()
const exec = { signal: controller.signal }

try {
  let value
  if (toolName === 'run') {
    value = await tool.execute({ code: rest[0] || 'disp(1+1)' }, exec)
  } else if (toolName === 'status') {
    value = await tool.execute({ deep: rest.includes('--deep') }, exec)
  } else if (toolName === 'screenshot') {
    value = await tool.execute(rest[0] ? { figure: Number(rest[0]) } : {}, exec)
  } else {
    console.error(`不支持的验收目标：${toolName}`)
    process.exit(2)
  }
  console.log('--- 输出 ---')
  console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2))
  // 渲染一次，确认 render 不会在真实返回值上抛错
  const rendered = tool.output.render(
    toolName === 'run' ? { code: rest[0] || 'disp(1+1)' } : toolName === 'status' ? { deep: rest.includes('--deep') } : rest[0] ? { figure: Number(rest[0]) } : {},
    value,
  )
  console.log('--- 渲染块 ---')
  console.log(JSON.stringify(rendered.map((block) => block.type)))
  console.log('--- e2e 通过 ---')
} catch (error) {
  console.error('FAIL:', error.message)
  process.exit(1)
}
