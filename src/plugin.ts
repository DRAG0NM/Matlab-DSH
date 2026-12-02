/**
 * DSH 插件入口：把 `matlab_run` 工具注册给 agent。
 *
 * 与 CLI/库层的分工：
 *   - cdp/*        浏览器协议层（零依赖）
 *   - matlab/run.ts 执行原语（哨兵协议、焦点断言、超时）
 *   - 本文件       只做 DSH 适配：配置校验、工具声明、错误翻译
 *
 * 刻意不在这里做浏览器生命周期管理：会话必须由用户自己打开并登录，
 * 插件只连接本机已经在跑的调试端口，不接触任何凭据。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'

import { runRemote } from './matlab/run.js'

export const name = 'dsh-matlab-online'
export const inject = ['tools']

export const Config = Schema.object({
  cdpPort: Schema.number().default(9222).description('本机 Edge 的 Chrome DevTools Protocol 调试端口'),
  frame: Schema.string().default('matlab-1b').description('MATLAB Online IDE iframe 的 origin 子串，用于定位执行上下文'),
  timeoutSeconds: Schema.number().default(180).description('单次执行的默认超时时间（秒）'),
})

const textOutput = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

export function apply(ctx: Context, config: { cdpPort: number; frame: string; timeoutSeconds: number }) {
  ctx.tools.register(
    defineTool({
      name: 'matlab_run',
      description:
        'Run MATLAB code in the user\'s own MATLAB Online session and return its command-window output. ' +
        'The user must have MATLAB Online open and signed in, and their Edge must have been started with ' +
        'remote debugging on the configured port; otherwise the call fails with a connection error. ' +
        'Runs synchronously: the call returns after MATLAB reports the run finished or the timeout expires, ' +
        'and the whole captured output is returned as text.',
      parameters: {
        code: {
          type: 'string' as const,
          required: true as const,
          description: 'MATLAB statements to run. Multi-line code is allowed; it is written to a script and executed in one scope.',
        },
        timeoutSeconds: {
          type: 'number' as const,
          description: 'Overrides the configured timeout for this call. Increase it for scripts that draw many figures.',
        },
      },
      output: textOutput,
      async execute(args) {
        const timeoutMs = Math.max(5, args.timeoutSeconds ?? config.timeoutSeconds) * 1000
        const outcome = await runRemote(
          { mode: 'code', value: args.code, timeoutMs, cwd: null, quiet: true },
          { port: config.cdpPort, frame: config.frame },
        )
        if (outcome.kind === 'timeout' || outcome.kind === 'raw-timeout') {
          const tail = outcome.output.trim().slice(-1500)
          throw new Error(
            `MATLAB Online 在 ${Math.round(timeoutMs / 1000)}s 内没有返回结果。` +
              (tail ? ` 最后输出：\n${tail}` : ' 命令窗口没有输出，请确认 MATLAB Online 处于"就绪"状态。'),
          )
        }
        if (outcome.kind === 'ok' || outcome.kind === 'raw-ok') {
          // 去掉 helper 自己的调试行：它对模型没有信息量，只会污染结果。
          // 另外抹掉 MATLAB Online 客户端在错误文案里插入的本地化噪音
          // （"link 文件: x.m 行: 2 列: 8 out of link" 这种），只留可读信息。
          const lines = outcome.output
            .split('\n')
            .filter((line) => !line.startsWith('[dsh_run]'))
            .map((line) =>
              line
                .replace(/link\s+文件:\s*/g, '文件 ')
                .replace(/\s*out of link\s*/g, ' ')
                .replace(/出错 link\s+(\S+)\s+out of link\s*/g, '出错 $1 ')
                .replace(/\s{2,}/g, ' ')
                .trimEnd(),
            )
          const body = lines.join('\n').trim()
          return body.length ? body : '(MATLAB 执行完成，没有输出)'
        }
        throw new Error('matlab_run 收到无法处理的执行结果')
      },
    }),
  )
}
