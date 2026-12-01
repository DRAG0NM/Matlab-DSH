#!/usr/bin/env node
// MATLAB Online 执行原语（原型阶段）
//
//   node mrun.mjs --code "disp(1+1)"
//   node mrun.mjs --file C:\path\to\script.m [--cwd "/MATLAB Drive/实验1"]
//   node mrun.mjs --code "..." --timeout 300
//
// 工作机制：
//   1. 找到 MATLAB Online 的 IDE iframe 执行上下文；
//   2. 上传 helper `dsh_run.m`（隔离工作区 + 哨兵包裹 + try/catch）；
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
// 退出码：0 成功；1 失败/超时；2 参数错误。

import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { listTargets, pickPage, Cdp } from './cdp-lib.mjs';

const PORT = Number(process.env.CDP_PORT || 9222);
const MATCH = process.env.CDP_MATCH || 'matlab.mathworks.com';
const FRAME = process.env.MATLAB_FRAME || 'matlab-1b';
const HELPER = new URL('./matlab/dsh_run.m', import.meta.url);

const UPLOAD_INPUT = '#fileupload';

const CMD_WINDOW = `[...document.querySelectorAll('textarea.keyCapture')].find(t => t.getAttribute('aria-label') === 'Command Window')`;

const READ_WINDOW = `(() => {
  const v = [...document.querySelectorAll('.commandWindowView')].find(e => e.getClientRects().length);
  return v ? v.innerText : null;
})()`;

function parseArgs(argv) {
  const out = { mode: null, value: null, timeoutMs: 180000, cwd: null, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--code') out.mode = 'code', out.value = argv[++i];
    else if (a === '--file') out.mode = 'file', out.value = argv[++i];
    else if (a === '--run') out.mode = 'run', out.value = argv[++i];
    else if (a === '--cd') out.mode = 'cd', out.value = argv[++i];
    else if (a === '--raw') out.mode = 'raw', out.value = argv[++i];
    else if (a === '--cwd') out.cwd = argv[++i];
    else if (a === '--timeout') out.timeoutMs = Number(argv[++i]) * 1000;
    else if (a === '--quiet') out.quiet = true;
    else if (a === '--help' || a === '-h') out.mode = 'help';
    else throw new Error('unknown argument: ' + a);
  }
  return out;
}

async function focusCommandWindow(cdp, ctxId) {
  const r = await cdp.eval(`(() => {
    const el = ${CMD_WINDOW};
    if (!el) return 'missing';
    el.focus();
    const active = document.activeElement;
    return active === el ? 'ok' : 'focus-failed:' + (active ? active.tagName + '/' + (active.getAttribute('aria-label') || '') : 'none');
  })()`, ctxId);
  if (r !== 'ok') throw new Error('command window focus refused: ' + r);
}

async function waitForSentinels(cdp, ctxId, token, timeoutMs) {
  const begin = `<<<DSH:B:${token}>>>`;
  const end = `<<<DSH:E:${token}>>>`;
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const text = await cdp.eval(READ_WINDOW, ctxId);
    if (typeof text === 'string') last = text;
    if (typeof text === 'string') {
      const ei = text.lastIndexOf(end);
      if (ei >= 0) {
        // 命令行窗口只保留约 900 字符滚动区，长输出会把开始哨兵挤出窗口，
        // 因此结束哨兵才是可靠的完成信号；完整输出由 dsh_run 写入 .log 文件。
        const bi = text.lastIndexOf(begin);
        const body = bi >= 0 && bi < ei ? text.slice(bi + begin.length, ei) : text.slice(0, ei);
        return { status: 'ok', output: body.trim() };
      }
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  return { status: 'timeout', output: last.trim().slice(-4000) };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.mode === 'help' || !args.mode) {
    console.log('usage: node mrun.mjs (--code "<matlab>" | --file <script.m>) [--cwd <matlab dir>] [--timeout sec]');
    process.exitCode = args.mode === 'help' ? 0 : 2;
    return;
  }

  // 看门狗：任何一步卡住（CDP 无响应、页面卡死）都要退出，不能无限挂起。
  const watchdog = setTimeout(() => {
    console.error('[mrun] watchdog: exceeded timeout + grace, aborting');
    process.exit(1);
  }, args.timeoutMs + 15000);
  watchdog.unref();

  const page = pickPage(await listTargets(PORT), MATCH);
  const cdp = await new Cdp(page.webSocketDebuggerUrl).open();
  try {
    await cdp.collectContexts(800);
    const ctx = cdp.findContext(FRAME);
    if (!ctx) throw new Error(`no execution context matched frame "${FRAME}" — is MATLAB Online loaded?`);

    await focusCommandWindow(cdp, ctx.id);

    // --raw：直接敲一段 ASCII 命令，不上传任何文件。
    // 用于复位状态（cd / 清理 / 诊断），因为上传目标依赖当前文件夹。
    if (args.mode === 'raw') {
      const token = Math.random().toString(36).slice(2, 8);
      const begin = `<<<DSH:B:${token}>>>`;
      const end = `<<<DSH:E:${token}>>>`;
      // 回显里不会出现完整哨兵（拆成片段拼接）
      const cmd = `clc; fprintf('%s\\n', ['<<<DSH',':B:','${token}','>>>']); ${args.value}; fprintf('\\n%s\\n', ['<<<DSH',':E:','${token}','>>>'])`;
      await cdp.typeText(cmd);
      await cdp.press('Enter');
      const res = await waitForSentinels(cdp, ctx.id, token, args.timeoutMs);
      if (res.status !== 'ok') {
        console.error('[mrun] raw 超时；最后输出:\n' + res.output);
        process.exitCode = 1;
        return;
      }
      console.log(res.output);
      return;
    }


    // 单独成一个模式的原因：上传目标跟随当前文件夹，如果在同一条命令里先 cd
    // 再 run，脚本就被传到了旧文件夹，run 必然找不到。
    if (args.mode === 'cd') {
      const target = String(args.value).replace(/'/g, "''");
      await cdp.typeText(`clc; cd('${target}'); fprintf('PWD=<%s>\\n', pwd)`);
      await cdp.press('Enter');
      await new Promise((r) => setTimeout(r, 2500));
      const text = await cdp.eval(READ_WINDOW, ctx.id);
      const m = /PWD=<([^>]*)>/.exec(String(text || ''));
      if (!m) throw new Error('cd 失败，命令行输出：' + String(text || '').slice(-300));
      console.log(m[1]);
      return;
    }

    // 1) 准备要运行的脚本
    let scriptPath;
    if (args.mode === 'run') {
      // 脚本已在 Drive 里，只补传 helper
      scriptPath = null;
    } else if (args.mode === 'file') {
      const buf = await readFile(args.value);
      if (!buf.length) throw new Error('empty script: ' + args.value);
      scriptPath = args.value;
    } else {
      scriptPath = join(tmpdir(), 'dsh_code_' + Math.random().toString(36).slice(2, 8) + '.m');
      await writeFile(scriptPath, args.value, 'utf8');
    }
    const scriptName = args.mode === 'run' ? args.value : basename(scriptPath);

    // 2) 上传 helper（--run 模式只传 helper，目标脚本已在 Drive 里）
    const helperPath = decodeURIComponent(HELPER.pathname).replace(/^\//, '').replace(/\//g, '\\');
    const files = [helperPath];
    if (scriptPath && scriptName !== 'dsh_run.m') files.push(scriptPath);
    await cdp.setFileInput(UPLOAD_INPUT, files, ctx.id);
    await new Promise((r) => setTimeout(r, 2200)); // 等 Drive 落盘

    // 同名文件会让 MATLAB Online 弹「替换文件」确认框，把后续输入全部卡住。
    const replaced = await cdp.eval(`(() => {
      const btns = [...document.querySelectorAll('button,[role=button],.dijitButtonNode')]
        .filter(e => e.getClientRects().length);
      const hit = btns.find(e => /全部替换|Replace All/.test(e.innerText || ''));
      if (!hit) return 'none';
      hit.click();
      return 'clicked';
    })()`, ctx.id);
    if (replaced === 'clicked') await new Promise((r) => setTimeout(r, 1200));

    // 3) 重新聚焦（文件选择器可能抢焦点）
    await focusCommandWindow(cdp, ctx.id);

    // 4) 提交短命令
    const token = Math.random().toString(36).slice(2, 8);
    const prefix = args.cwd ? `cd(${JSON.stringify(args.cwd)}); ` : '';
    const command = `clc; ${prefix}dsh_run('${scriptName}', '${token}')`;
    await cdp.typeText(command);
    await cdp.press('Enter');

    // 5) 等哨兵
    const result = await waitForSentinels(cdp, ctx.id, token, args.timeoutMs);
    if (result.status === 'ok') {
      if (!args.quiet) console.log(result.output);
    } else {
      console.error('[mrun] timeout after ' + args.timeoutMs + 'ms; last output:\n' + result.output);
      process.exitCode = 1;
    }
  } finally {
    cdp.close();
    clearTimeout(watchdog);
  }
}

main().catch((e) => {
  console.error('[mrun] ERROR: ' + e.message);
  process.exitCode = 1;
});
