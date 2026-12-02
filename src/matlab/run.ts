// MATLAB Online 执行原语（原型阶段）
//
//   node lib/cli/mrun.js --code "disp(1+1)"
//   node lib/cli/mrun.js --file C:\path\to\script.m [--cwd "/MATLAB Drive/实验1"]
//   node lib/cli/mrun.js --code "..." --timeout 300
//
// 工作机制：
//   1. 找到 MATLAB Online 的 IDE iframe 执行上下文；
//   2. 上传 helper `matlab/dsh_run.m`（隔离工作区 + 哨兵包裹 + try/catch）；
//   3. 上传目标 .m 脚本（--code 模式则先写成临时文件再上传）；
//   4. 输入短命令 `clc; dsh_run('<脚本>','<token>')`；
//   5. 轮询命令行窗口文本，取最后一个开始/结束哨兵之间的内容；
//   6. 打印结果。
//
// 为什么用 helper 而不是把代码直接敲进去：
//   - 长代码逐字符输入太慢且易错；
//   - 脚本在函数工作区执行，脚本里的 clear 不会清掉哨兵变量；
//   - try/catch 保证脚本报错时结束哨兵仍会打印（否则只能等超时）。
//
// 为什么不用 .liveOutputRegion：它只保留最后一块输出。
// .commandWindowView 的 innerText 保留完整滚动区，但末尾会镜像最后一块，
// 所以必须用 lastIndexOf 定位哨兵对。
//
// 退出码由 CLI 决定：0 成功；1 失败/超时；2 参数错误。

import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Cdp } from '../cdp/client.js';
import { findContext, listTargets, pickPage } from '../cdp/frames.js';

/** 连接参数（CLI 从 CDP_PORT / CDP_MATCH / MATLAB_FRAME 环境变量读取后传入）。 */
export interface RunConnection {
  port?: number;
  match?: string;
  frame?: string;
}

export type RunMode = 'code' | 'file' | 'run' | 'cd' | 'raw' | 'help' | null;

/** 解析后的 CLI 参数。 */
export interface RunOptions {
  mode: RunMode;
  value: string | null;
  timeoutMs: number;
  cwd: string | null;
  quiet: boolean;
}

/** 执行结果；CLI 负责把它翻译成 stdout / stderr / 退出码。 */
export type RunOutcome =
  | { kind: 'raw-ok'; output: string }
  | { kind: 'raw-timeout'; output: string }
  | { kind: 'ok'; output: string }
  | { kind: 'timeout'; output: string }
  | { kind: 'pwd'; pwd: string };

export interface SentinelWaitOk {
  status: 'ok';
  output: string;
}

export interface SentinelWaitTimeout {
  status: 'timeout';
  output: string;
}

export type SentinelWaitResult = SentinelWaitOk | SentinelWaitTimeout;

const DEFAULT_PORT = 9222;
const DEFAULT_MATCH = 'matlab.mathworks.com';
const DEFAULT_FRAME = 'matlab-1b';

/**
 * helper 的绝对路径：源码在 src/matlab/run.ts、产物在 lib/matlab/run.js，
 * 两者相对仓库根都相差两级目录，所以同一个相对路径在两种布局下都成立。
 */
const HELPER_FILE = new URL('../../matlab/dsh_run.m', import.meta.url);

const UPLOAD_INPUT = '#fileupload';

const CMD_WINDOW = `[...document.querySelectorAll('textarea.keyCapture')].find(t => t.getAttribute('aria-label') === 'Command Window')`;

const READ_WINDOW = `(() => {
  const v = [...document.querySelectorAll('.commandWindowView')].find(e => e.getClientRects().length);
  return v ? v.innerText : null;
})()`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomToken(): string {
  return Math.random().toString(36).slice(2, 8);
}

/** 解析 CLI 参数；未知参数直接抛错（CLI 会打印 `[mrun] ERROR:`）。 */
export function parseArgs(argv: string[]): RunOptions {
  const out: RunOptions = { mode: null, value: null, timeoutMs: 180000, cwd: null, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--code') out.mode = 'code', out.value = argv[++i] ?? null;
    else if (a === '--file') out.mode = 'file', out.value = argv[++i] ?? null;
    else if (a === '--run') out.mode = 'run', out.value = argv[++i] ?? null;
    else if (a === '--cd') out.mode = 'cd', out.value = argv[++i] ?? null;
    else if (a === '--raw') out.mode = 'raw', out.value = argv[++i] ?? null;
    else if (a === '--cwd') out.cwd = argv[++i] ?? null;
    else if (a === '--timeout') out.timeoutMs = Number(argv[++i]) * 1000;
    else if (a === '--quiet') out.quiet = true;
    else if (a === '--help' || a === '-h') out.mode = 'help';
    else throw new Error('unknown argument: ' + a);
  }
  return out;
}

/** 本次运行的哨兵对（唯一 token 防止读到历史输出）。 */
export function sentinelMarks(token: string): { begin: string; end: string } {
  return { begin: `<<<DSH:B:${token}>>>`, end: `<<<DSH:E:${token}>>>` };
}

/**
 * 构造 `--raw` 模式下逐字符敲入的命令。
 *
 * 哨兵在 MATLAB 运行时才拼接（`['<<<DSH',':B:',...]`），回显里不会出现完整
 * 哨兵，避免把命令回显误当成执行结果。
 */
export function buildRawCommand(token: string, code: string): string {
  return `clc; fprintf('%s\\n', ['<<<DSH',':B:','${token}','>>>']); ${code}; fprintf('\\n%s\\n', ['<<<DSH',':E:','${token}','>>>'])`;
}

/**
 * 从命令行窗口文本里提取开始/结束哨兵之间的内容。
 *
 * 返回 null 表示还没看到结束哨兵（继续轮询）。
 */
export function extractSentinelOutput(windowText: string, begin: string, end: string): string | null {
  const ei = windowText.lastIndexOf(end);
  if (ei < 0) return null;
  // 命令行窗口只保留约 900 字符滚动区，长输出会把开始哨兵挤出窗口，
  // 因此结束哨兵才是可靠的完成信号；完整输出由 dsh_run 写入 .log 文件。
  const bi = windowText.lastIndexOf(begin);
  const body = bi >= 0 && bi < ei ? windowText.slice(bi + begin.length, ei) : windowText.slice(0, ei);
  return body.trim();
}

/** 轮询命令行窗口，等结束哨兵出现（超时返回窗口末尾一段文本）。 */
export async function waitForSentinels(
  cdp: Cdp,
  ctxId: number,
  token: string,
  timeoutMs: number,
): Promise<SentinelWaitResult> {
  const { begin, end } = sentinelMarks(token);
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const text = await cdp.eval(READ_WINDOW, ctxId);
    if (typeof text === 'string') last = text;
    if (typeof text === 'string') {
      const output = extractSentinelOutput(text, begin, end);
      if (output !== null) return { status: 'ok', output };
    }
    await sleep(350);
  }
  return { status: 'timeout', output: last.trim().slice(-4000) };
}

/** 把焦点放到命令行窗口的 textarea 上；不是目标元素就拒绝输入。 */
export async function focusCommandWindow(cdp: Cdp, ctxId: number): Promise<void> {
  const r = await cdp.eval(`(() => {
    const el = ${CMD_WINDOW};
    if (!el) return 'missing';
    el.focus();
    const active = document.activeElement;
    return active === el ? 'ok' : 'focus-failed:' + (active ? active.tagName + '/' + (active.getAttribute('aria-label') || '') : 'none');
  })()`, ctxId);
  if (r !== 'ok') throw new Error('command window focus refused: ' + String(r));
}

/**
 * 执行一次 mrun，返回结果供 CLI 打印。
 *
 * 只负责浏览器侧的动作，不直接 console / process.exit（保持可测试、可复用）。
 */
export async function runRemote(options: RunOptions, connection: RunConnection = {}): Promise<RunOutcome> {
  const mode = options.mode;
  if (!mode || mode === 'help') throw new Error('runRemote: missing execution mode');
  const value = options.value;
  if (value === null) throw new Error('missing value for --' + mode);
  const port = connection.port ?? DEFAULT_PORT;
  const match = connection.match ?? DEFAULT_MATCH;
  const frame = connection.frame ?? DEFAULT_FRAME;

  const page = pickPage(await listTargets(port), match);
  const cdp = await new Cdp(page.webSocketDebuggerUrl).open();
  try {
    // 后台标签页会被浏览器节流，命令行窗口的文本更新可能滞后，
    // 导致轮询读到的始终是旧快照。激活标签页再操作（失败不影响主流程）。
    try {
      await cdp.send('Page.bringToFront');
    } catch {
      /* 该命令在某些目标上不可用，忽略 */
    }
    const contexts = await cdp.collectContexts(800);
    const ctx = findContext(contexts, frame);
    if (!ctx) throw new Error(`no execution context matched frame "${frame}" — is MATLAB Online loaded?`);

    await focusCommandWindow(cdp, ctx.id);

    // --raw：直接敲一段 ASCII 命令，不上传任何文件。
    // 用于复位状态（cd / 清理 / 诊断），因为上传目标依赖当前文件夹。
    if (mode === 'raw') {
      const token = randomToken();
      const cmd = buildRawCommand(token, value);
      await cdp.typeText(cmd);
      await cdp.press('Enter');
      const res = await waitForSentinels(cdp, ctx.id, token, options.timeoutMs);
      if (res.status !== 'ok') return { kind: 'raw-timeout', output: res.output };
      return { kind: 'raw-ok', output: res.output };
    }

    // 单独成一个模式的原因：上传目标跟随当前文件夹，如果在同一条命令里先 cd
    // 再 run，脚本就被传到了旧文件夹，run 必然找不到。
    if (mode === 'cd') {
      const target = value.replace(/'/g, "''");
      await cdp.typeText(`clc; cd('${target}'); fprintf('PWD=<%s>\\n', pwd)`);
      await cdp.press('Enter');
      await sleep(2500);
      const text = await cdp.eval(READ_WINDOW, ctx.id);
      const m = /PWD=<([^>]*)>/.exec(String(text || ''));
      if (!m) throw new Error('cd 失败，命令行输出：' + String(text || '').slice(-300));
      return { kind: 'pwd', pwd: m[1] };
    }

    // 1) 准备要运行的脚本
    let scriptPath: string | null = null;
    let scriptName: string;
    if (mode === 'run') {
      // 脚本已在 Drive 里，只补传 helper
      scriptName = value;
    } else if (mode === 'file') {
      const buf = await readFile(value);
      if (!buf.length) throw new Error('empty script: ' + value);
      scriptPath = value;
      scriptName = basename(value);
    } else {
      scriptPath = join(tmpdir(), 'dsh_code_' + randomToken() + '.m');
      await writeFile(scriptPath, value, 'utf8');
      scriptName = basename(scriptPath);
    }

    // 2) 上传 helper（--run 模式只传 helper，目标脚本已在 Drive 里）
    const helperPath = fileURLToPath(HELPER_FILE);
    const files = [helperPath];
    if (scriptPath && scriptName !== 'dsh_run.m') files.push(scriptPath);
    await cdp.setFileInput(UPLOAD_INPUT, files, ctx.id);
    await sleep(2200); // 等 Drive 落盘

    // 同名文件会让 MATLAB Online 弹「替换文件」确认框，把后续输入全部卡住。
    const replaced = await cdp.eval(`(() => {
      const btns = [...document.querySelectorAll('button,[role=button],.dijitButtonNode')]
        .filter(e => e.getClientRects().length);
      const hit = btns.find(e => /全部替换|Replace All/.test(e.innerText || ''));
      if (!hit) return 'none';
      hit.click();
      return 'clicked';
    })()`, ctx.id);
    if (replaced === 'clicked') await sleep(1200);

    // 3) 重新聚焦（文件选择器可能抢焦点）
    await focusCommandWindow(cdp, ctx.id);

    // 4) 提交短命令
    const token = randomToken();
    const prefix = options.cwd ? `cd(${JSON.stringify(options.cwd)}); ` : '';
    const command = `clc; ${prefix}dsh_run('${scriptName}', '${token}')`;
    await cdp.typeText(command);
    await cdp.press('Enter');

    // 5) 等哨兵
    const result = await waitForSentinels(cdp, ctx.id, token, options.timeoutMs);
    if (result.status === 'ok') return { kind: 'ok', output: result.output };
    return { kind: 'timeout', output: result.output };
  } finally {
    cdp.close();
  }
}
