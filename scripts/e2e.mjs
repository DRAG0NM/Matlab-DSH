#!/usr/bin/env node
// 端到端验收：不启动 DSH，直接以假 ctx 调用插件的 apply()，
// 再用 defineTool 产出的 execute 通过真实浏览器跑一次 MATLAB。
//
//   node scripts/e2e.mjs                 # 跑默认用例 disp(1+1)
//   node scripts/e2e.mjs "size(magic(4))"
//
// 需要：本机 Edge 已开调试端口、MATLAB Online 已登录并停在就绪状态。

import { apply } from '../lib/plugin.js'

const code = process.argv[2] || 'disp(1+1)'

let registered = null
const fakeCtx = {
  tools: {
    register(definition) {
      registered = definition
      return () => {}
    },
  },
}

apply(fakeCtx, { cdpPort: 9222, frame: 'matlab-1b', timeoutSeconds: 120 })

if (!registered) {
  console.error('FAIL: 插件没有注册任何工具')
  process.exit(1)
}
console.log(`registered tool: ${registered.name}`)
console.log(`参数: ${Object.keys(registered.parameters).join(', ')}`)

const controller = new AbortController()
try {
  const value = await registered.execute({ code }, { signal: controller.signal })
  console.log('--- 输出 ---')
  console.log(value)
  console.log('--- e2e 通过 ---')
} catch (error) {
  console.error('FAIL:', error.message)
  process.exit(1)
}
