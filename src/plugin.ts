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
import { access, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'

import { hasControlCharacters, randomToken } from './utils.js'
import { MatlabError, formatError, timeoutError } from './matlab/errors.js'
import { looksLikeMissingHelper, parseOmittedChars, runRemote, type RunOutcome } from './matlab/run.js'
import { captureFigures, type CaptureOptions, type CaptureResult, type CapturedFigure } from './matlab/screenshot.js'
import { formatStatus, probeSession, type SessionState, type SessionStatus } from './matlab/status.js'
import { readRemoteFile, type ReadRemoteResult } from './matlab/transfer.js'
import { resolveBackend, type BackendConfig, type ResolvedBackend } from './matlab/backend.js'
import {
  buildMatlabCheckScript,
  buildMatlabCheckFileScript,
  buildOctaveCheckScript,
  buildOnlineCheckCommand,
  buildOnlineUploadedCheckCommand,
  buildOnlineWorkspaceCommand,
  buildWorkspaceScript,
  CHECK_FILE_MARKER,
  WORKSPACE_FILE_MARKER,
  parsePayloadFileName,
  workspacePayloadPath,
  parseCodeCheckResult,
  parseWorkspaceResult,
  type CodeCheckResult,
  type WorkspaceResult,
} from './matlab/check.js'
import {
  captureLocalFigures,
  probeLocalSession,
  readLocalFile,
  runLocal,
  workspaceSnapshotPath,
  type LocalEngineOption,
  type LocalRunResult,
} from './matlab/local.js'

export const name = '@drag0nm/matlab-dsh'
export const inject = ['tools']

/** `backend` 配置。 */
export type BackendKind = 'auto' | 'online' | 'local'

export const Config = Schema.object({
  backend: Schema.union(['auto', 'online', 'local'] as const)
    .default('auto')
    .description("后端：auto（优先本地）| online（浏览器会话）| local（本机 MATLAB/Octave）"),
  localEngine: Schema.union(['auto', 'matlab', 'octave'] as const)
    .default('auto')
    .description('local 后端优先查找的引擎：auto（MATLAB → Octave）| matlab | octave'),
  localExecutable: Schema.string()
    .default('')
    .description('local 后端显式指定的 matlab / octave-cli 路径；非空时优先使用'),
  cleanupTempScripts: Schema.boolean()
    .default(true)
    .description('运行结束后清理插件生成的一次性脚本（dsh_code_*.m / dsh_readfile_*.m）；不删 .log，也绝不碰用户自己的 .m'),
  persistWorkspace: Schema.boolean()
    .default(false)
    .description('local 后端保存 MATLAB / Octave 快照，或 online 后端保留 base 工作区变量'),
  cdpPort: Schema.number().default(9222).description('本机 Edge 的 Chrome DevTools Protocol 调试端口'),
  frame: Schema.string().default('matlab-1b').description('MATLAB Online IDE iframe 的 origin 子串，用于定位执行上下文'),
  timeoutSeconds: Schema.number().default(180).description('单次执行的默认超时时间（秒）'),
})

interface ToolConfig {
  /** 新字段全部可选：旧调用只传 cdpPort/frame/timeoutSeconds 也能工作。 */
  backend?: BackendKind
  localEngine?: LocalEngineOption
  localExecutable?: string
  cleanupTempScripts?: boolean
  persistWorkspace?: boolean
  cdpPort?: number
  frame?: string
  timeoutSeconds?: number
}

/** 测试注入点：默认全部指向真实实现，行为不变。 */
export interface PluginDeps {
  resolveBackend?: typeof resolveBackend
  runLocal?: typeof runLocal
  captureLocalFigures?: typeof captureLocalFigures
  readLocalFile?: typeof readLocalFile
  probeLocalSession?: typeof probeLocalSession
  runRemote?: typeof runRemote
  workspaceSnapshotPath?: typeof workspaceSnapshotPath
  readRemoteFile?: typeof readRemoteFile
  captureFigures?: (options: CaptureOptions) => Promise<CaptureResult>
}

const textOutput = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

const checkCodeOutput = {
  schema: {
    type: 'object' as const,
    additionalProperties: false,
    properties: {
      issues: {
        type: 'array' as const,
        required: true as const,
        items: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            line: { type: 'number' as const, required: true as const },
            column: { type: 'number' as const },
            id: { type: 'string' as const },
            severity: { type: 'string' as const, required: true as const },
            message: { type: 'string' as const, required: true as const },
          },
        },
      },
      count: { type: 'number' as const, required: true as const },
      summary: { type: 'string' as const, required: true as const },
      backend: { type: 'string' as const, required: true as const },
      notes: { type: 'array' as const, required: true as const, items: { type: 'string' as const } },
    },
  },
  render: (_args: unknown, value: CodeCheckResult) => {
    const lines = [value.count === 0 ? '没有静态诊断告警。' : `发现 ${value.count} 条静态诊断（${value.backend}）：`];
    for (const issue of value.issues) {
      const location = issue.column === undefined ? `第 ${issue.line} 行` : `第 ${issue.line} 行，第 ${issue.column} 列`;
      lines.push(`${issue.severity} ${location}${issue.id ? ` [${issue.id}]` : ''} ${issue.message}`);
    }
    lines.push(...value.notes.map((note) => `注意：${note}`));
    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
}

const workspaceOutput = {
  schema: {
    type: 'object' as const,
    additionalProperties: false,
    properties: {
      count: { type: 'number' as const, required: true as const },
      totalBytes: { type: 'number' as const, required: true as const },
      variables: {
        type: 'array' as const,
        required: true as const,
        items: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            name: { type: 'string' as const, required: true as const },
            size: { type: 'array' as const, required: true as const, items: { type: 'number' as const } },
            class: { type: 'string' as const, required: true as const },
            bytes: { type: 'number' as const, required: true as const },
            global: { type: 'boolean' as const },
            sparse: { type: 'boolean' as const },
            complex: { type: 'boolean' as const },
          },
        },
      },
      backend: { type: 'string' as const, required: true as const },
      notes: { type: 'array' as const, required: true as const, items: { type: 'string' as const } },
    },
  },
  render: (_args: unknown, value: WorkspaceResult) => {
    const lines = [`工作区变量 ${value.count} 个，占用 ${value.totalBytes} 字节（${value.backend}）：`];
    if (value.variables.length) {
      lines.push('名称 | 大小 | 类型 | 字节 | 属性');
      for (const variable of value.variables) {
        const flags = [variable.global && 'global', variable.sparse && 'sparse', variable.complex && 'complex'].filter(Boolean).join(', ');
        lines.push(`${variable.name} | ${variable.size.join('x')} | ${variable.class} | ${variable.bytes} | ${flags}`);
      }
    }
    lines.push(...value.notes.map((note) => `注意：${note}`));
    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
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

/** 取消信号触发时原样透传 AbortError / signal.reason，避免被包装成普通 Error 破坏 dsh-tools 的 ABORTED 分类。 */
function rethrowToolError(error: unknown, signal?: AbortSignal): never {
  if (signal?.aborted && (error === signal.reason || (error instanceof Error && error.name === 'AbortError'))) {
    throw error;
  }
  throw new Error(formatError(error));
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
  signal?: AbortSignal,
): Promise<{ images: AttachedImage[]; note: string }> {
  const attachments = ctx.get('attachments')
  if (!attachments) return { images: [], note: '附件服务不可用：图片只以本地文件路径返回。' }
  const images: AttachedImage[] = []
  const failures: string[] = [];
  for (const figure of figures) {
    signal?.throwIfAborted();
    try {
      const data = new Uint8Array(await readFile(figure.path, { signal }));
      signal?.throwIfAborted();
      const ref = await attachments.saveImage({ data, mediaType: 'image/png', name: figure.file });
      signal?.throwIfAborted();
      images.push({
        attachmentId: ref.attachmentId,
        mediaType: ref.mediaType,
        bytes: ref.bytes,
        width: ref.width,
        height: ref.height,
      });
    } catch (error) {
      signal?.throwIfAborted();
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
      // local 后端的完整输出在本地临时目录；online 在 MATLAB Drive。
      const where = outcome.logPath
        ? `已写入本地文件 ${outcome.logPath}`
        : outcome.logName
          ? `已写入 MATLAB Drive 的 ${outcome.logName}`
          : '已写入 MATLAB Drive 的同名 .log 文件';
      text += `\n\n（输出已省略前面 ${omitted} 字符；${total}${where}，可用 matlab_read_file 回读。）`;
    }
    return text;
  }
  throw new MatlabError('unknown', '收到无法处理的执行结果', '重试一次；仍失败请报告。')
}

/** 把本地运行结果转成 online RunOutcome 的 ok 形状，供 formatRunOutcome 统一渲染。 */
function localRunOutcome(result: LocalRunResult): RunOutcome {
  return {
    kind: 'ok',
    output: result.output,
    logName: basename(result.logPath),
    fullChars: result.fullChars,
    logPath: result.logPath,
    backend: 'local',
  };
}

/** 把本地运行的非致命 note 附在正文末尾（超时/错误不会走到这里）。 */
function withRunNotes(text: string, notes: readonly string[]): string {
  if (!notes.length) return text;
  return `${text}\n\n${notes.map((note) => `注意：${note}`).join('\n')}`;
}

export function apply(ctx: Context, config: ToolConfig, deps: PluginDeps = {}) {
  const resolveTimeoutMs = (raw: number | undefined, fallbackSeconds: number, minSeconds: number): number => {
    if (raw !== undefined && (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0)) {
      throw new Error(formatError(new MatlabError('input-failed', 'timeoutSeconds 必须是大于 0 的有限数值。', '传入正数秒值或省略 timeoutSeconds。')));
    }
    const fallback = typeof fallbackSeconds === 'number' && Number.isFinite(fallbackSeconds) && fallbackSeconds > 0 ? fallbackSeconds : 180;
    return Math.max(minSeconds, raw ?? fallback) * 1000;
  };
  const configuredTimeout = (() => {
    try {
      return resolveTimeoutMs(config.timeoutSeconds, 180, 1) / 1000;
    } catch {
      return 180;
    }
  })();
  // 兼容旧调用：只传 {cdpPort, frame, timeoutSeconds} 时新字段走默认值。
  const cfg: BackendConfig = {
    backend: config.backend ?? 'auto',
    localEngine: config.localEngine ?? 'auto',
    localExecutable: config.localExecutable ?? '',
    cleanupTempScripts: config.cleanupTempScripts ?? true,
    persistWorkspace: config.persistWorkspace ?? false,
    cdpPort: config.cdpPort ?? 9222,
    frame: config.frame ?? 'matlab-1b',
    timeoutSeconds: configuredTimeout,
  };
  const connection = { port: cfg.cdpPort, frame: cfg.frame };
  const resolveBackendForCall = (): Promise<ResolvedBackend> => (deps.resolveBackend ?? resolveBackend)(cfg);
  const runLocalTool = deps.runLocal ?? runLocal;
  const runRemoteTool = deps.runRemote ?? runRemote;
  const readRemoteTool = deps.readRemoteFile ?? readRemoteFile;
  const captureFiguresTool = deps.captureFigures ?? captureFigures;
  const getWorkspaceSnapshotPath = deps.workspaceSnapshotPath ?? workspaceSnapshotPath;
  const captureLocalTool = deps.captureLocalFigures ?? captureLocalFigures;
  const readLocalTool = deps.readLocalFile ?? readLocalFile;
  const probeLocalTool = deps.probeLocalSession ?? probeLocalSession;

  ctx.tools.register(
    defineTool({
      name: 'matlab_run',
      description:
        'Run MATLAB code in the configured backend and return its command-window output. With backend=online the code ' +
        'runs in the user\'s own MATLAB Online session: the user must have MATLAB Online open and signed in, and their ' +
        'Edge must have been started with remote debugging on the configured port. With backend=local (or auto when a ' +
        'local engine is found) the code runs in the machine\'s own MATLAB / GNU Octave process. Runs synchronously: the ' +
        'call returns after MATLAB reports the run finished or the timeout expires. Long output may be truncated; the ' +
        'full text is written to a .log file (MATLAB Drive for online, a local temp path for local).',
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
        persistWorkspace: {
          type: 'boolean' as const,
          description: 'Keep variables in the workspace for later calls. Defaults to the plugin persistWorkspace setting.',
        },
      },
      output: textOutput,
      async execute(args, exec?: ToolRunContext) {
        const timeoutMs = resolveTimeoutMs(args.timeoutSeconds, cfg.timeoutSeconds, 5)
        let outcome: RunOutcome;
        let notes: string[] = [];
        try {
          const resolved = await resolveBackendForCall();
          if (resolved.kind === 'local') {
            const result = await runLocalTool({
              mode: 'code',
              code: args.code,
              cwd: null,
              timeoutMs,
              signal: exec?.signal,
              engine: resolved.engine,
              persistWorkspace: args.persistWorkspace ?? cfg.persistWorkspace,
            });
            outcome = localRunOutcome(result);
            notes = result.notes;
          } else {
            outcome = await runRemoteTool(
              {
                mode: 'code',
                value: args.code,
                timeoutMs,
                cwd: null,
                quiet: true,
                cleanupTempScripts: cfg.cleanupTempScripts,
                persistWorkspace: args.persistWorkspace ?? cfg.persistWorkspace,
                signal: exec?.signal,
              },
              connection,
            );
          }
        } catch (error) {
          rethrowToolError(error, exec?.signal);
        }
        return withRunNotes(formatRunOutcome(outcome, timeoutMs), notes);
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'matlab_upload_and_run',
      description:
        'Run one local .m script together with companion data files. With backend=online the files are uploaded to the ' +
        'user\'s MATLAB Online session. Unicode file names and cwd are supported through temporary ASCII upload aliases. ' +
        'With backend=local the files are copied into a temporary run directory and executed ' +
        'by the local MATLAB/Octave engine, so non-ASCII names are allowed. In both cases the script runs with the ' +
        'uploaded/copied folder (or cwd) as the working directory, so relative paths find the data. Returns output like matlab_run.',
      parameters: {
        main: {
          type: 'string' as const,
          required: true as const,
          description: 'Absolute local path of the .m script to run. Unicode names are supported by both backends.',
        },
        files: {
          type: 'array' as const,
          description: 'Additional local files to copy/upload alongside the script (data files, helper functions).',
          items: { type: 'string' as const },
        },
        cwd: {
          type: 'string' as const,
          description: 'Folder to run in instead of the script folder. Online accepts Unicode MATLAB Drive paths; local accepts local paths.',
        },
        timeoutSeconds: {
          type: 'number' as const,
          description: 'Overrides the configured timeout for this call.',
        },
        persistWorkspace: {
          type: 'boolean' as const,
          description: 'Keep variables in the workspace for later calls. Defaults to the plugin persistWorkspace setting.',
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
        let resolved: ResolvedBackend
        try {
          resolved = await resolveBackendForCall()
        } catch (error) {
          throw new Error(formatError(error))
        }
        if (hasControlCharacters(mainPath) || hasControlCharacters(mainName) || (args.cwd && hasControlCharacters(args.cwd))) {
          throw uploadFailed('脚本名或 cwd 包含控制字符。', '移除路径中的换行或控制字符后重试。')
        }
        for (const file of args.files ?? []) {
          const name = basename(file)
          if (hasControlCharacters(name) || hasControlCharacters(file)) {
            throw uploadFailed(`要上传的文件路径包含控制字符：${file}`, '移除文件路径中的换行或控制字符后重试。')
          }
          try {
            await stat(file)
          } catch {
            throw uploadFailed(`要上传的文件不存在：${file}`, '检查路径后重试。')
          }
        }
        const timeoutMs = resolveTimeoutMs(args.timeoutSeconds, cfg.timeoutSeconds, 5)
        let outcome: RunOutcome
        let notes: string[] = []
        try {
          if (resolved.kind === 'local') {
            // local：直接复制到临时目录执行，不做上传/检索那套浏览器协议。
            const result = await runLocalTool({
              mode: 'file',
              main: mainPath,
              files: args.files ?? [],
              cwd: args.cwd ?? null,
              timeoutMs,
              signal: exec?.signal,
              engine: resolved.engine,
              persistWorkspace: args.persistWorkspace ?? cfg.persistWorkspace,
            });
            outcome = localRunOutcome(result);
            notes = result.notes;
          } else {
            outcome = await runRemoteTool(
              {
                mode: 'file',
                value: mainPath,
                uploadFiles: args.files ?? [],
                timeoutMs,
                cwd: args.cwd ?? null,
                quiet: true,
                cleanupTempScripts: cfg.cleanupTempScripts,
                persistWorkspace: args.persistWorkspace ?? cfg.persistWorkspace,
                signal: exec?.signal,
              },
              connection,
            );
          }
        } catch (error) {
          rethrowToolError(error, exec?.signal);
        }
        return withRunNotes(formatRunOutcome(outcome, timeoutMs), notes);
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'matlab_check_code',
      description:
        'Statically inspect MATLAB code or an .m file without executing its statements. MATLAB uses checkcode. GNU Octave uses a parser-only syntax check when available and does not provide MATLAB performance lint.',
      parameters: {
        code: {
          type: 'string' as const,
          description: 'MATLAB source text to check. Pass exactly one of code or path.',
        },
        path: {
          type: 'string' as const,
          description: 'Path to an existing .m file. Local accepts local paths. Online accepts MATLAB Drive paths, including Unicode.',
        },
        timeoutSeconds: {
          type: 'number' as const,
          description: 'Overrides the configured timeout for this check.',
        },
      },
      output: checkCodeOutput,
      async execute(args, exec?: ToolRunContext) {
        const sourceCode = typeof args.code === 'string' ? args.code : undefined;
        const inputPath = typeof args.path === 'string' ? args.path : undefined;
        const hasCode = sourceCode !== undefined;
        const hasPath = inputPath !== undefined;
        if (hasCode === hasPath) {
          throw new Error(formatError(new MatlabError('input-failed', 'code 与 path 必须且只能传一个。', '传入 source code 或一个 .m 文件路径。')));
        }
        if (sourceCode !== undefined && sourceCode.length === 0) {
          throw new Error(formatError(new MatlabError('input-failed', 'code 不能为空。', '传入要检查的 MATLAB 源代码。')));
        }
        const timeoutMs = resolveTimeoutMs(args.timeoutSeconds, cfg.timeoutSeconds, 5);
        let tempPath: string | null = null;
        try {
          if (hasCode) {
            tempPath = join(tmpdir(), `dsh_check_${randomToken()}.m`);
            await writeFile(tempPath, sourceCode as string, 'utf8');
          }
          const resolved = await resolveBackendForCall();
          const targetPath = tempPath ?? inputPath;
          if (!targetPath) throw new MatlabError('input-failed', '缺少待检查的文件路径。', '传入 code 或 path。');
          if (!targetPath.toLowerCase().endsWith('.m')) {
            throw new MatlabError('input-failed', '静态检查目标必须是 .m 文件。', '传入 MATLAB .m 源文件。');
          }

          let checked: CodeCheckResult;
          if (resolved.kind === 'local') {
            if (!tempPath) {
              try {
                await access(targetPath, fsConstants.R_OK);
                if (!(await stat(targetPath)).isFile()) throw new Error('path is not a file');
              } catch {
                throw new MatlabError('input-failed', `本地检查文件不存在或不可读：${targetPath}`, '确认路径指向可读的 .m 文件。');
              }
            }
            const resultPath = join(tmpdir(), `dsh_check_result_${randomToken()}.json`);
            const source = resolved.engine.kind === 'octave'
              ? buildOctaveCheckScript(targetPath, resultPath)
              : buildMatlabCheckFileScript(targetPath, resultPath);
            let workDir: string | null = null;
            try {
              const result = await runLocalTool({
                mode: 'code',
                code: source,
                timeoutMs,
                engine: resolved.engine,
                signal: exec?.signal,
                transient: true,
              });
              workDir = result.workDir;
              checked = parseCodeCheckResult(await readFile(resultPath, 'utf8'));
              checked.notes.push(...result.notes);
            } finally {
              if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
              await rm(resultPath, { force: true }).catch(() => {});
            }
          } else {
            if (hasControlCharacters(targetPath)) {
              throw new MatlabError('input-failed', 'Online 检查路径不能包含控制字符。', '移除路径中的换行或控制字符后重试。');
            }
            const token = randomToken();
            const command = tempPath
              ? buildOnlineUploadedCheckCommand(basename(tempPath), token)
              : buildOnlineCheckCommand(targetPath, token);
            const outcome = await runRemoteTool({
              mode: 'raw',
              value: command,
              uploadFiles: tempPath ? [tempPath] : [],
              timeoutMs,
              cwd: null,
              quiet: true,
              signal: exec?.signal,
            }, connection);
            if (outcome.kind === 'raw-timeout') throw timeoutError(timeoutMs, outcome.output);
            if (outcome.kind !== 'raw-ok') throw new MatlabError('input-failed', 'Online 没有返回静态诊断结果。', '重新执行代码检查。');
            const resultPath = parsePayloadFileName(outcome.output, CHECK_FILE_MARKER);
            let savedPath: string | null = null;
            try {
              const readback = await readRemoteTool({ remotePath: resultPath, connection, timeoutMs, maxBytes: 2 * 1024 * 1024, signal: exec?.signal });
              savedPath = readback.savedPath;
              checked = parseCodeCheckResult(readback.data.toString('utf8'));
            } finally {
              if (savedPath) await rm(savedPath, { force: true }).catch(() => {});
              await runRemoteTool({
                mode: 'raw', value: `delete('${resultPath}')`, timeoutMs, cwd: null, quiet: true,
              }, connection).catch(() => {});
            }
          }
          return checked;
        } catch (error) {
          rethrowToolError(error, exec?.signal);
        } finally {
          if (tempPath) await rm(tempPath, { force: true }).catch(() => {});
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'matlab_workspace',
      description: 'List workspace variable metadata without returning matrix contents. Online inspects MATLAB base. Local reports the saved MAT workspace when persistWorkspace is enabled.',
      parameters: {
        timeoutSeconds: {
          type: 'number' as const,
          description: 'Overrides the configured timeout for this query.',
        },
      },
      output: workspaceOutput,
      async execute(args, exec?: ToolRunContext) {
        const timeoutMs = resolveTimeoutMs(args.timeoutSeconds, cfg.timeoutSeconds, 5);
        try {
          const resolved = await resolveBackendForCall();
          if (resolved.kind === 'local') {
            if (!cfg.persistWorkspace) {
              return {
                count: 0,
                totalBytes: 0,
                variables: [],
                backend: 'local',
                notes: ['本地后端默认无状态隔离；配置 persistWorkspace: true 可开启跨调用工作区持久化。'],
              } satisfies WorkspaceResult;
            }
            const snapshotPath = getWorkspaceSnapshotPath(resolved.engine);
            try {
              if (!(await stat(snapshotPath)).isFile()) throw new Error('snapshot path is not a file');
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return { count: 0, totalBytes: 0, variables: [], backend: 'local', notes: [] } satisfies WorkspaceResult;
              }
              throw error;
            }
            const result = await runLocalTool({
              mode: 'code',
              code: buildWorkspaceScript(snapshotPath),
              timeoutMs,
              engine: resolved.engine,
              signal: exec?.signal,
              transient: true,
            });
            try {
              let payloadText: string;
              try {
                payloadText = await readFile(join(result.workDir, workspacePayloadPath()), 'utf8');
              } catch {
                throw new MatlabError('input-failed', '本地引擎没有生成工作区清单文件。', '检查引擎输出并重试。');
              }
              const workspace = parseWorkspaceResult(payloadText);
              workspace.notes.push(...result.notes);
              return workspace;
            } finally {
              await rm(result.workDir, { recursive: true, force: true }).catch(() => {});
            }
          }
          const token = randomToken();
          const outcome = await runRemoteTool({
            mode: 'raw',
            value: buildOnlineWorkspaceCommand(token),
            timeoutMs,
            cwd: null,
            quiet: true,
            signal: exec?.signal,
          }, connection);
          if (outcome.kind === 'raw-timeout') throw timeoutError(timeoutMs, outcome.output);
          if (outcome.kind !== 'raw-ok') throw new MatlabError('input-failed', 'Online 没有返回工作区清单。', '重新查询工作区。');
          const resultPath = parsePayloadFileName(outcome.output, WORKSPACE_FILE_MARKER);
          let savedPath: string | null = null;
          try {
            const readback = await readRemoteTool({ remotePath: resultPath, connection, timeoutMs, maxBytes: 2 * 1024 * 1024, signal: exec?.signal });
            savedPath = readback.savedPath;
            return parseWorkspaceResult(readback.data.toString('utf8'));
          } finally {
            if (savedPath) await rm(savedPath, { force: true }).catch(() => {});
            await runRemoteTool({
              mode: 'raw', value: `delete('${resultPath}')`, timeoutMs, cwd: null, quiet: true,
            }, connection).catch(() => {});
          }
        } catch (error) {
          rethrowToolError(error, exec?.signal);
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'matlab_session_status',
      description:
        'Check whether the configured backend is usable, without running user code. online: reports whether the browser ' +
        'is signed in, whether the IDE is open, the IDE build hash, and whether the command-window structures exist. ' +
        'local: reports the discovered MATLAB/Octave engine, its path/version, and whether the official matlab-mcp-server ' +
        'was detected. Set deep=true to also run one read-only probe (release / toolbox, or engine version). Use this ' +
        'first when matlab_run fails.',
      parameters: {
        deep: {
          type: 'boolean' as const,
          description: 'Also run a read-only MATLAB probe (online: working folder/release/licenses; local: engine version). Clears/uses one engine run.',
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
            backend: { type: 'string' as const, required: true as const, description: 'online | local' },
            engine: {
              type: 'object' as const,
              additionalProperties: false,
              properties: {
                kind: { type: 'string' as const, required: true as const, description: 'matlab | octave' },
                executable: { type: 'string' as const, required: true as const },
                version: { type: 'string' as const },
              },
            },
            mcpServer: { type: 'string' as const, description: '检测到的官方 matlab-mcp-server 路径（local 才检查）' },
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
              backend: value.backend as 'online' | 'local',
              engine: value.engine
                ? {
                    kind: value.engine.kind as 'matlab' | 'octave',
                    executable: value.engine.executable,
                    version: value.engine.version ?? null,
                  }
                : undefined,
              mcpServer: value.mcpServer ?? null,
            }),
          },
        ],
      },
      async execute(args, exec?: ToolRunContext) {
        try {
          const resolved = await resolveBackendForCall();
          const status =
            resolved.kind === 'local'
              ? await probeLocalTool(resolved.engine, { deep: args.deep === true, signal: exec?.signal })
              : await probeSession(connection, { deep: args.deep === true, signal: exec?.signal });
          // auto 模式要明确告诉模型这次实际选了哪个后端，避免误判失败原因。
          if (cfg.backend === 'auto') status.notes.push(`auto 选择了 ${resolved.kind} 后端。`);
          const engine = status.engine
            ? {
                kind: status.engine.kind,
                executable: status.engine.executable,
                ...(status.engine.version ? { version: status.engine.version } : {}),
              }
            : undefined;
          return {
            state: status.state,
            pageTitle: status.pageTitle,
            pageUrl: status.pageUrl,
            frame: status.frame,
            build: status.build,
            buildKnown: status.buildKnown,
            structures: status.structures,
            ...(status.server ? { server: status.server } : {}),
            backend: status.backend ?? resolved.kind,
            ...(engine ? { engine } : {}),
            ...(status.mcpServer ? { mcpServer: status.mcpServer } : {}),
            notes: status.notes,
          };
        } catch (error) {
          rethrowToolError(error, exec?.signal);
        }
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'matlab_screenshot',
      description:
        'Capture the figure windows produced by the last run as PNG images and return them with the result, so plots and ' +
        'waveforms can be inspected directly. Default mode reads the on-screen canvas at device-pixel resolution; ' +
        'Online highRes mode exports report PNGs from MATLAB at the requested DPI. ' +
        'local reads the PNGs the driver exported from MATLAB/Octave. Call this after code that draws figures. The .png ' +
        'files are also written to disk (screenshot folder for online, the local run directory) and listed in the result.',
      parameters: {
        figure: {
          type: 'integer' as const,
          description: '1-based figure index. Online canvas uses tab order; report export and local use figure number order. Omit to capture up to 4 figures.',
        },
        highRes: {
          type: 'boolean' as const,
          description: 'Request report PNGs. Online exports through MATLAB; local reuses the last batch PNGs. Defaults to true when dpi is provided, otherwise false.',
        },
        dpi: {
          type: 'number' as const,
          description: 'Report image resolution from 72 to 600 dpi, default 300. Ignored for export when highRes is explicitly false.',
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
        const highRes = args.highRes ?? (args.dpi !== undefined);
        if (args.dpi !== undefined && (!Number.isFinite(args.dpi) || args.dpi < 72 || args.dpi > 600)) {
          throw new Error(formatError(new MatlabError('input-failed', 'dpi 必须在 72 到 600 之间。', '传入 72–600 的数值或省略 dpi。')));
        }
        let captured: CaptureResult
        try {
          const resolved = await resolveBackendForCall();
          captured =
            resolved.kind === 'local'
              ? await captureLocalTool({ figure: args.figure ?? null, highRes, dpi: args.dpi, signal: exec?.signal })
              : await captureFiguresTool({
                  figure: args.figure ?? null,
                  highRes,
                  dpi: args.dpi,
                  connection,
                  signal: exec?.signal,
                });
        } catch (error) {
          rethrowToolError(error, exec?.signal);
        }
        const notes: string[] = [];
        if (captured.note) notes.push(captured.note);
        let images: AttachedImage[] = [];
        exec?.signal?.throwIfAborted();
        const acceptsImages = await routeAcceptsImages(ctx, exec);
        exec?.signal?.throwIfAborted();
        if (acceptsImages) {
          const attached = await attachImages(ctx, captured.figures, exec?.signal);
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
        'Read one file back to the local machine. Use it to retrieve data a run produced (CSV/JSON/text/LOG). online ' +
        'reads from MATLAB Drive through the command window (Unicode paths supported, single file up to 256KB); local ' +
        'reads the local file directly (absolute path, or relative to the last run folder), and non-ASCII paths are ' +
        'allowed. UTF-8 text is returned inline (long text truncated with a note); non-text bytes are saved locally and ' +
        'only the path is returned.',
      parameters: {
        path: {
          type: 'string' as const,
          required: true as const,
          description: 'Online: absolute or relative MATLAB Drive path. Local: absolute path or relative to the last run folder. Both accept Unicode.',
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
        const timeoutMs = resolveTimeoutMs(args.timeoutSeconds, cfg.timeoutSeconds, 30);
        let result: ReadRemoteResult;
        try {
          const resolved = await resolveBackendForCall();
          result =
            resolved.kind === 'local'
              ? await readLocalTool(args.path, { signal: exec?.signal })
              : await readRemoteTool({
                  remotePath: args.path,
                  connection,
                  timeoutMs,
                  cleanupTempScripts: cfg.cleanupTempScripts,
                  signal: exec?.signal,
                });
        } catch (error) {
          rethrowToolError(error, exec?.signal);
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
