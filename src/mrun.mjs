#!/usr/bin/env node
// MATLAB Online 执行原语（原型阶段）
//
//   node mrun.mjs --code "disp(1+1)"
//   node mrun.mjs --file C:\path\to\script.m [--cwd "/MATLAB Drive/exp1"]
//   node mrun.mjs --code "..." --timeout 300
//
// 工作机制：
//   1. 找到 MATLAB Online 的 IDE iframe 执行上下文；
//   2. 按 aria-label 精确定位命令行窗口的 textarea（IDE 里有两个 keyCapture！）；
//   3. 可选上传 .m 文件；
//   4. 提交 "clc + 开始哨兵 + 代码 + 结束哨兵"；
//   5. 轮询命令行窗口文本，用最后一个哨兵对之间的内容作为结果；
//   6. 打印结果。
//
// 为什么不用 .liveOutputRegion：它只保留最后一块输出，长输出/多次输出时会丢内容。
// .commandWindowView 的 innerText 保留完整滚动区，但末尾会镜像最后一块，
// 所以必须用 lastIndexOf 定位哨兵对。
//
// 退出码：0 成功；1 失败/超时；2 参数错误。

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { listTargets, pickPage, Cdp } from './cdp-lib.mjs';

const PORT = Number(process.env.CDP_PORT || 9222);
const MATCH = process.env.CDP_MATCH || 'matlab.mathworks.com';
const FRAME = process.env.MATLAB_FRAME || 'matlab-1b';

function parseArgs(argv) {
  const out = { mode: null, value: null, timeoutMs: 180000, cwd: null, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--code') out.mode = 'code', out.value = argv[++i];
    else if (a === '--file') out.mode = 'file', out.value = argv[++i];
    else if (a === '--cwd') out.cwd = argv[++i];
    else if (a === '--timeout') out.timeoutMs = Number(argv[++i]) * 1000;
    else if (a === '--quiet') out.quiet = true;
    else if (a === '--help' || a === '-h') out.mode = 'help';
    else throw new Error('unknown argument: ' + a);
  }
  return out;
}

const CMD_WINDOW = `[...document.querySelectorAll('textarea.keyCapture')].find(t => t.getAttribute('aria-label') === 'Command Window')`;

const READ_WINDOW = `(() => {
  const v = [...document.querySelectorAll('.commandWindowView')].find(e => e.getClientRects().length);
  return v ? v.innerText : null;
})()`;

async function waitForSentinels(cdp, ctxId, token, timeoutMs) {
  const begin = `<<<DSH:B:${token}>>>`;
  const end = `<<<DSH:E:${token}>>>`;
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const text = await cdp.eval(READ_WINDOW, ctxId);
    if (typeof text === 'string') last = text;
    if (typeof text === 'string') {
      const bi = text.lastIndexOf(begin);
      const ei = text.lastIndexOf(end);
      if (bi >= 0 && ei > bi) {
        return { status: 'ok', output: text.slice(bi + begin.length, ei).trim() };
      }
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  return { status: 'timeout', output: last.trim().slice(-4000) };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // 看门狗：任何一步卡住（CDP 无响应、页面卡死）都要退出，不能无限挂起。
  const watchdog = setTimeout(() => {
    console.error('[mrun] watchdog: exceeded ' + Math.round(args.timeoutMs / 1000) + 's + grace, aborting');
    process.exit(1);
  }, args.timeoutMs + 15000);
  watchdog.unref();
  if (args.mode === 'help' || !args.mode) {
    console.log('usage: node mrun.mjs (--code "<matlab>" | --file <script.m>) [--cwd <matlab dir>] [--timeout sec]');
    process.exitCode = args.mode === 'help' ? 0 : 2;
    return;
  }

  const page = pickPage(await listTargets(PORT), MATCH);
  const cdp = await new Cdp(page.webSocketDebuggerUrl).open();
  try {
    await cdp.collectContexts(800);
    const ctx = cdp.findContext(FRAME);
    if (!ctx) throw new Error(`no execution context matched frame "${FRAME}" — is MATLAB Online loaded?`);

    // 1) 精确定位命令行窗口输入区并断言焦点
    const focused = await cdp.eval(`(() => {
      const el = ${CMD_WINDOW};
      if (!el) return 'missing';
      el.focus();
      const active = document.activeElement;
      return active === el ? 'ok' : 'focus-failed:' + (active ? active.tagName + '/' + (active.getAttribute('aria-label') || '') : 'none');
    })()`, ctx.id);
    if (focused !== 'ok') throw new Error('command window focus refused: ' + focused);

    // 2) 上传脚本（若给了 --file）
    let code;
    if (args.mode === 'file') {
      const buf = await readFile(args.value);
      if (!buf.length) throw new Error('empty script: ' + args.value);
      const name = basename(args.value);
      await cdp.setFileInput('#fileupload', [args.value], ctx.id);
      await new Promise((r) => setTimeout(r, 2500)); // 等 Drive 落盘
      // 原子执行：文件不在就直接报错，不产生"空输出成功"的假象
      code = `if exist('${name}','file'), run('${name}'); else, fprintf('DSH-ERROR: 上传后找不到 ${name}\\n'); end`;
    } else {
      code = args.value;
    }

    // 3) 定位 + 提交
    if (args.cwd) {
      code = `cd(${JSON.stringify(args.cwd)}); ${code}`;
    }
    // 重新聚焦：上传的文件选择器可能抢走焦点
    await cdp.eval(`(() => { const el = ${CMD_WINDOW}; el.focus(); return document.activeElement === el; })()`, ctx.id);

    const token = Math.random().toString(36).slice(2, 8);
    const begin = `<<<DSH:B:${token}>>>`;
    const end = `<<<DSH:E:${token}>>>`;
    // 关键：哨兵不能在命令行回显里以完整形态出现，否则会从"回显"里截取到假输出。
    // 用运行时字符串拼接，命令文本里只有碎片，拼出来的完整标记只出现在真实输出里。
    const command =
      `clc; b=['<<<DSH',':B:','${token}','>>>']; e=['<<<DSH',':E:','${token}','>>>']; ` +
      `fprintf('%s\\n', b); ${code}; fprintf('\\n%s\\n', e)`;
    await cdp.typeText(command);
    await cdp.press('Enter');

    const result = await waitForSentinels(cdp, ctx.id, token, args.timeoutMs);
    if (result.status === 'ok') {
      if (!args.quiet) console.log(result.output);
    } else {
      console.error('[mrun] timeout after ' + args.timeoutMs + 'ms; last output:\n' + result.output);
      process.exitCode = 1;
    }
  } finally {
    cdp.close();
  }
}

main().catch((e) => {
  console.error('[mrun] ERROR: ' + e.message);
  process.exitCode = 1;
});
