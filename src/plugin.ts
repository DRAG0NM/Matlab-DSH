/**
 * DSH 插件入口：把 MATLAB Online 的能力注册成 agent 可调用的工具。
 *
 * 与 CLI/库层的分工：
 *   - cdp/*          浏览器协议层（零依赖）
 *   - matlab/session 会话发现、页面状态、IDE 结构断言
 *   - matlab/run.ts  执行原语（哨兵协议、焦点断言、超时）
 *   - matlab/status  自检（不输入/只读探针）
 *   - matlab/screenshot 图窗 canvas 截图
 *   - 本文件         只做 DSH 适配：配置校验、工具声明、错误翻译、附件回传
 *
 * 刻意不在这里做浏览器生命周期管理：会话必须由用户自己打开并登录，
 * 插件只连接本机已经在跑的调试端口，不接触任何凭据。
 */
import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'

import { isPlainAscii } from './utils.js'
import { MatlabError, formatError, timeoutError } from './matlab/errors.js'
import { looksLikeMissingHelper, parseOmittedChars, runRemote } from './matlab/run.js'
import { captureFigures, type CapturedFigure } from './matlab/screenshot.js'
import { formatStatus, probeSession, type SessionState } from './matlab/status.js'
import { readRemoteFile } from './matlab/transfer.js'

export const name = 'dsh-matlab-online'
export const inject = ['tools']

export const Config = Schema.object({
  cdpPort: Schema.number().default(9222).description('本机 Edge 的 Chrome DevTools Protocol 调试端口'),
  frame: Schema.string().default('matlab-1b').description('MATLAB Online IDE iframe 的 origin 子串，用于定位执行上下文'),
  timeoutSeconds: Schema.number().default(180).description('单次执行的默认超时时间（秒）'),
})

interface ToolConfig {
  cdpPort: number
  frame: string
  timeoutSeconds: number
}

const textOutput = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

/** 已保存到附件服务的一张图（进入工具返回值的部分）。 */
interface AttachedImage {
  attachmentId: string
  mediaType: string
  bytes: number
  width: number
  height: number
}

/**
 * 清理 MATLAB Online 客户端塞进错误文案里的本地化噪音。
 *
 * 实测两种形态：中文界面 `link 文件: x.m 行: 2 ... out of link`，英文界面
 * `link file: x.m line 2 ... out of link`。两者都不是用户代码的输出，去掉
 * 前缀噪声后保留文件名与行号。
 *
 * 同时过滤 `[dsh_run]` 开头的摘要行（省略标记 + 落盘提示）：它们是驱动器
 * 元数据，不是 MATLAB 输出。formatRunOutcome 会**先**解析省略标记再调用本
 * 函数，所以过滤这些行不会丢掉截断提示。
 */
export function sanitizeOutput(output: string): string {
  const lines = output
    .split('\n')
    .filter((line) => !line.startsWith('[dsh_run]'))
    .map((line) =>
      line
        .replace(/link\s+文件:\s*/g, '文件 ')
        .replace(/link\s+file:\s*/gi, 'file ')
        .replace(/\s*out of link\s*/gi, ' ')
        .replace(/出错 link\s+(\S+)\s+out of link\s*/g, '出错 $1 ')
        .replace(/\s{2,}/g, ' ')
        .trimEnd(),
    );
  return lines.join('\n').trim();
}

/** 把 `upload-failed` 包装成工具层错误；保持既有 `[code] 原因\n下一步：…` 结构。 */
function uploadFailed(message: string, hint: string): Error {
  return new Error(formatError(new MatlabError('upload-failed', message, hint)));
}

/**
 * 判断当前模型路由能否接收图片。
 *
 * 与第一方 read_image 的判定一致：路由没有显式声明 image 输入时，
 * 不把 ImageBlock 塞进工具结果，而是降级为文件路径。
 */
async function routeAcceptsImages(ctx: Context, exec?: ToolRunContext): Promise<boolean> {
  const llm = ctx.get('llm')
  const routed = exec?.agent?.session.requestHeader()?.config
  const provider = routed?.provider ?? exec?.agent?.options.provider
  const model = routed?.model ?? exec?.agent?.options.model
  if (!llm || !provider || !model) return false
  try {
    const info = await llm.resolveModelInfo(provider, model, exec?.signal)
    return info.inputModalities?.includes('image') === true
  } catch {
    return false
  }
}

/** 把本地 PNG 交给附件服务，返回可写进工具结果的图片引用。 */
async function attachImages(
  ctx: Context,
  figures: readonly CapturedFigure[],
): Promise<{ images: AttachedImage[]; note: string }> {
  const attachments = ctx.get('attachments')
  if (!attachments) return { images: [], note: '附件服务不可用：图片只以本地文件路径返回。' }
  const images: AttachedImage[] = []
  const failures: string[] = [];
  for (const figure of figures) {
    try {
      const data = new Uint8Array(await readFile(figure.path));
      const ref = await attachments.saveImage({ data, mediaType: 'image/png', name: figure.file });
      images.push({
        attachmentId: ref.attachmentId,
        mediaType: ref.mediaType,
        bytes: ref.bytes,
        width: ref.width,
        height: ref.height,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      failures.push(`${figure.file}: ${detail}`);
    }
  }
  return { images, note: failures.length ? `有图片没能附加到结果：${failures.join('；')}` : '' };
}

/** 把工具结果里的图片引用渲染成 ImageBlock。 */
function imageBlocks(images: readonly AttachedImage[]): ContentBlock[] {
  return images.map((image) => ({
    type: 'image' as const,
    attachment: {
      attachmentId: image.attachmentId as ImageAttachmentRef['attachmentId'],
      mediaType: image.mediaType as ImageMediaType,
      bytes: image.bytes,
      width: image.width,
      height: image.height,
    },
  }));
}

/** 把一次执行结果翻译成模型可读文本（超时/缺 helper/截断都在这里统一处理）。 */
export function formatRunOutcome(outcome: Awaited<ReturnType<typeof runRemote>>, timeoutMs: number): string {
  if (outcome.kind === 'timeout' || outcome.kind === 'raw-timeout') {
    // helper 没上传成功时命令行不会打印结束哨兵，只能等到超时；
    // 这时「刷新页面」才是真正能解决问题的建议。
    if (outcome.kind === 'timeout' && looksLikeMissingHelper(outcome.output)) {
      throw new MatlabError(
        'upload-failed',
        '上传的 helper 没有被 MATLAB 找到（报 dsh_run 无法识别）。',
        '刷新 MATLAB Online 页面并重新进入 IDE 后重试：上传目标目录可能已经失效。',
      )
    }
    throw timeoutError(timeoutMs, outcome.output)
  }
  if (outcome.kind === 'ok' || outcome.kind === 'raw-ok') {
    // 必须先解析省略标记再 sanitize：sanitizeOutput 会过滤掉 [dsh_run] 元数据行。
    // 只有 helper 真的截取时才打标记，短输出不会再被 fullChars 启发式误报。
    const omitted = outcome.kind === 'ok' ? parseOmittedChars(outcome.output) : null;
    const body = sanitizeOutput(outcome.output);
    let text = body.length ? body : '(MATLAB 执行完成，没有输出)';
    if (outcome.kind === 'ok' && omitted !== null) {
      const total = outcome.fullChars !== null ? `完整 ${outcome.fullChars} 字符` : '完整输出';
      const where = outcome.logName
        ? `已写入 MATLAB Drive 的 ${outcome.logName}`
        : '已写入 MATLAB Drive 的同名 .log 文件';
      text += `\n\n（输出已省略前面 ${omitted} 字符；${total}${where}，可用 matlab_read_file 回读。）`;
    }
    return text;
  }
  throw new MatlabError('unknown', '收到无法处理的执行结果', '重试一次；仍失败请报告。')
}

export function apply(ctx: Context, config: ToolConfig) {
  const connection = { port: config.cdpPort, frame: config.frame };

  ctx.tools.register(
    defineTool({
      name: 'matlab_run',
      description:
        'Run MATLAB code in the user\'s own MATLAB Online session and return its command-window output. ' +
        'The user must have MATLAB Online open and signed in, and their Edge must have been started with ' +
        'remote debugging on the configured port; otherwise the call fails with an error that says what to do next. ' +
        'Runs synchronously: the call returns after MATLAB reports the run finished or the timeout expires. ' +
        'Long output may be truncated to the end of the command window; the full text is written to a .log file in MATLAB Drive.',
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
      async execute(args, exec?: ToolRunContext) {
        const timeoutMs = Math.max(5, args.timeoutSeconds ?? config.timeoutSeconds) * 1000
        let outcome: Awaited<ReturnType<typeof runRemote>>;
        try {
          outcome = await runRemote(
            { mode: 'code', value: args.code, timeoutMs, cwd: null, quiet: true, signal: exec?.signal },
            connection,
          );
        } catch (error) {
          throw new Error(formatError(error));
        }
        return formatRunOutcome(outcome, timeoutMs);
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'matlab_upload_and_run',
      description:
        'Upload local files to the user\'s MATLAB Online session and run one of them as a MATLAB script. Use this when ' +
        'the code already lives in .m files on the local machine, or when a script needs companion data files: all ' +
        'listed files are uploaded together and the script runs with its own folder as the working directory, so ' +
        'relative paths in the script find the uploaded data. Returns the command-window output like matlab_run.',
      parameters: {
        main: {
          type: 'string' as const,
          required: true as const,
          description: 'Absolute local path of the .m script to upload and run. The file name must be plain ASCII (it is typed into the command window).',
        },
        files: {
          type: 'array' as const,
          description: 'Additional local files to upload alongside the script (data files, helper functions).',
          items: { type: 'string' as const },
        },
        cwd: {
          type: 'string' as const,
          description: 'MATLAB folder to run in instead of the uploaded folder (ASCII path).',
        },
        timeoutSeconds: {
          type: 'number' as const,
          description: 'Overrides the configured timeout for this call.',
        },
      },
      output: textOutput,
      async execute(args, exec?: ToolRunContext) {
        const mainPath = args.main
        const mainName = basename(mainPath)
        try {
          await stat(mainPath)
        } catch {
          throw uploadFailed(`本地脚本不存在或不可读：${mainPath}`, '检查路径后重试。')
        }
        if (!mainName.toLowerCase().endsWith('.m')) {
          throw uploadFailed(`main 必须是 .m 脚本：${mainName}`, '传一个本地 .m 文件路径。')
        }
        if (!isPlainAscii(mainName)) {
          throw uploadFailed(
            `脚本文件名必须纯 ASCII（命令行走键盘逐字符输入）：${mainName}`,
            '把本地脚本改成 ASCII 文件名后重试。',
          )
        }
        // cwd 会被逐字符敲进命令行（与 run.ts 的规则一致），非 ASCII 会变成非法字符。
        if (args.cwd && !isPlainAscii(args.cwd)) {
          throw uploadFailed(
            `cwd 含非 ASCII 字符，无法逐字符敲进 MATLAB 命令行：${args.cwd}`,
            '传纯 ASCII 的 MATLAB 文件夹路径（例如 /MATLAB Drive/work），或省略 cwd 让脚本在上传目录里运行。',
          )
        }
        for (const file of args.files ?? []) {
          const name = basename(file)
          // 先校验文件名再 stat：非 ASCII 文件名即使存在也无法在命令行里引用。
          if (!isPlainAscii(name)) {
            throw uploadFailed(
              `要上传的文件名必须纯 ASCII（命令行走键盘逐字符输入）：${name}`,
              '把文件改成 ASCII 文件名后重试。',
            )
          }
          try {
            await stat(file)
          } catch {
            throw uploadFailed(`要上传的文件不存在：${file}`, '检查路径后重试。')
          }
        }
        const timeoutMs = Math.max(5, args.timeoutSeconds ?? config.timeoutSeconds) * 1000
        let outcome: Awaited<ReturnType<typeof runRemote>>;
        try {
          outcome = await runRemote(
            {
              mode: 'file',
              value: mainPath,
              uploadFiles: args.files ?? [],
              timeoutMs,
              cwd: args.cwd ?? null,
              quiet: true,
              signal: exec?.signal,
            },
            connection,
          );
        } catch (error) {
          throw new Error(formatError(error));
        }
        return formatRunOutcome(outcome, timeoutMs);
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'matlab_session_status',
      description:
        'Check whether the user\'s MATLAB Online session is usable, without running MATLAB code: reports whether the ' +
        'browser is signed in, whether the IDE is open, the IDE build hash, and whether the command-window structures ' +
        'this plugin depends on are present. Set deep=true to also run one read-only probe that reports the working ' +
        'folder, MATLAB release, and Signal/Control toolbox availability. Use this first when matlab_run fails.',
      parameters: {
        deep: {
          type: 'boolean' as const,
          description: 'Also run a read-only MATLAB probe (working folder, release, toolbox licenses). Clears the command window.',
        },
      },
      output: {
        schema: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            state: { type: 'string' as const, required: true as const, description: 'ready | needs-login | ide-closed | loading | ui-changed | unknown' },
            pageTitle: { type: 'string' as const, required: true as const },
            pageUrl: { type: 'string' as const, required: true as const },
            frame: { type: 'string' as const, required: true as const },
            build: { type: 'string' as const, required: true as const, description: 'IDE build hash, empty when unknown' },
            buildKnown: { type: 'boolean' as const, required: true as const },
            structures: {
              type: 'object' as const,
              required: true as const,
              additionalProperties: false,
              properties: {
                commandWindow: { type: 'boolean' as const, required: true as const },
                commandWindowView: { type: 'boolean' as const, required: true as const },
                liveOutput: { type: 'boolean' as const, required: true as const },
              },
            },
            server: {
              type: 'object' as const,
              additionalProperties: false,
              properties: {
                pwd: { type: 'string' as const, required: true as const },
                release: { type: 'string' as const, required: true as const },
                version: { type: 'string' as const, required: true as const },
                signalToolbox: { type: 'boolean' as const, required: true as const },
                controlToolbox: { type: 'boolean' as const, required: true as const },
                error: { type: 'string' as const, required: true as const },
              },
            },
            notes: {
              type: 'array' as const,
              required: true as const,
              items: { type: 'string' as const },
            },
          },
        },
        render: (_args, value) => [
          {
            type: 'text' as const,
            text: formatStatus({
              state: value.state as SessionState,
              pageTitle: value.pageTitle,
              pageUrl: value.pageUrl,
              frame: value.frame,
              build: value.build,
              buildKnown: value.buildKnown,
              structures: value.structures,
              server: value.server ?? null,
              notes: value.notes,
            }),
          },
        ],
      },
      async execute(args, exec?: ToolRunContext) {
        try {
          const status = await probeSession(connection, { deep: args.deep === true, signal: exec?.signal });
          return {
            state: status.state,
            pageTitle: status.pageTitle,
            pageUrl: status.pageUrl,
            frame: status.frame,
            build: status.build,
            buildKnown: status.buildKnown,
            structures: status.structures,
            ...(status.server ? { server: status.server } : {}),
            notes: status.notes,
          };
        } catch (error) {
          throw new Error(formatError(error));
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'matlab_screenshot',      description:
        'Capture the figure windows open in the user\'s MATLAB Online session as PNG images and return them with the ' +
        'result, so plots and waveforms can be inspected directly. Each figure\'s on-screen rendering is exported at ' +
        'device-pixel resolution exactly as the user sees it; this is much faster than exporting from MATLAB. Call this ' +
        'after code that draws figures. The .png files are also written to the user\'s local screenshot folder and ' +
        'listed in the result.',
      parameters: {
        figure: {
          type: 'integer' as const,
          description: '1-based index of a single figure window (in tab order). Omit to capture all open figures (up to 4).',
        },
      },
      output: {
        schema: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            count: { type: 'number' as const, required: true as const },
            total: { type: 'number' as const, required: true as const, description: 'figure windows open when the call started' },
            files: {
              type: 'array' as const,
              required: true as const,
              items: {
                type: 'object' as const,
                additionalProperties: false,
                properties: {
                  label: { type: 'string' as const, required: true as const },
                  path: { type: 'string' as const, required: true as const },
                  name: { type: 'string' as const, required: true as const },
                  bytes: { type: 'number' as const, required: true as const },
                  width: { type: 'number' as const, required: true as const },
                  height: { type: 'number' as const, required: true as const },
                },
              },
            },
            images: {
              type: 'array' as const,
              required: true as const,
              items: {
                type: 'object' as const,
                additionalProperties: false,
                properties: {
                  attachmentId: { type: 'string' as const, required: true as const },
                  mediaType: { type: 'string' as const, required: true as const },
                  bytes: { type: 'number' as const, required: true as const },
                  width: { type: 'number' as const, required: true as const },
                  height: { type: 'number' as const, required: true as const },
                },
              },
            },
            note: { type: 'string' as const, required: true as const },
          },
        },
        render: (_args, value) => {
          const lines = [`已截取 ${value.count} 张图（调用时共 ${value.total} 个图形窗口）：`];
          for (const file of value.files) {
            lines.push(`- ${file.label}：${file.path}（${file.width}x${file.height}，${file.bytes} 字节）`);
          }
          if (value.images.length) lines.push(`其中 ${value.images.length} 张已随结果附上。`);
          if (value.note) lines.push(value.note);
          return [{ type: 'text' as const, text: lines.join('\n') }, ...imageBlocks(value.images)];
        },
      },
      async execute(args, exec?: ToolRunContext) {
        let captured;
        try {
          captured = await captureFigures({
            figure: args.figure ?? null,
            connection,
            signal: exec?.signal,
          });
        } catch (error) {
          throw new Error(formatError(error));
        }
        const notes: string[] = [];
        if (captured.note) notes.push(captured.note);
        let images: AttachedImage[] = [];
        if (await routeAcceptsImages(ctx, exec)) {
          const attached = await attachImages(ctx, captured.figures);
          images = attached.images;
          if (attached.note) notes.push(attached.note);
        } else {
          notes.push('当前模型路由不支持图像输入，图片只以文件路径返回。');
        }
        return {
          count: captured.figures.length,
          total: captured.total,
          files: captured.figures.map((figure) => ({
            label: figure.label,
            path: figure.path,
            name: figure.file,
            bytes: figure.bytes,
            width: figure.width,
            height: figure.height,
          })),
          images,
          note: notes.join('\n'),
        };
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'matlab_read_file',
      description:
        'Read one file from the user\'s MATLAB Drive back to the local machine. Use it to retrieve data a run produced ' +
        '(CSV/JSON/text/LOG). UTF-8 text is returned inline (long text truncated with a note); non-text bytes are saved ' +
        'locally and only the path is returned. Small files come back in seconds; it is meant for artifacts up to a few ' +
        'hundred KB, not for large binaries. The remote path must be plain ASCII.',
      parameters: {
        path: {
          type: 'string' as const,
          required: true as const,
          description: 'Path in MATLAB Drive, absolute (e.g. /MATLAB Drive/out.csv) or relative to the current folder. Must be ASCII.',
        },
        timeoutSeconds: {
          type: 'number' as const,
          description: 'Overrides the read timeout (default 180). Larger files take longer because data is streamed through the command window.',
        },
      },
      output: {
        schema: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            savedPath: { type: 'string' as const, required: true as const, description: 'Local copy on the user\'s machine.' },
            remotePath: { type: 'string' as const, required: true as const },
            bytes: { type: 'number' as const, required: true as const },
            text: { type: 'string' as const, required: true as const, description: 'UTF-8 content when it is text; empty otherwise.' },
            note: { type: 'string' as const, required: true as const },
          },
        },
        render: (_args, value) => {
          const lines = [`已回读 ${value.remotePath}（${value.bytes} 字节）→ ${value.savedPath}`];
          if (value.note) lines.push(value.note);
          if (value.text) lines.push('--- 文件内容 ---', value.text);
          return [{ type: 'text' as const, text: lines.join('\n') }];
        },
      },
      async execute(args, exec?: ToolRunContext) {
        const timeoutMs = Math.max(30, args.timeoutSeconds ?? 180) * 1000;
        let result;
        try {
          result = await readRemoteFile({
            remotePath: args.path,
            connection,
            timeoutMs,
            signal: exec?.signal,
          });
        } catch (error) {
          throw new Error(formatError(error));
        }
        const notes: string[] = [];
        if (result.attempts > 1) notes.push(`完整性校验重试了 ${result.attempts - 1} 次。`);
        let text = '';
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(result.data);
        } catch {
          notes.push(`文件不是 UTF-8 文本（${result.data.length} 字节），只返回本地保存路径。`);
        }
        const TEXT_LIMIT = 60000;
        if (text.length > TEXT_LIMIT) {
          text = text.slice(0, TEXT_LIMIT);
          notes.push(`文本较长，只回传前 ${TEXT_LIMIT} 字符；完整文件已保存到 ${result.savedPath}。`);
        }
        return {
          savedPath: result.savedPath,
          remotePath: args.path,
          bytes: result.data.length,
          text,
          note: notes.join('\n'),
        };
      },
    }),
  )
}
