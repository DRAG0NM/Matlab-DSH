#!/usr/bin/env node
// MATLAB Online 执行原语 CLI。
// 核心逻辑在 ../matlab/run.ts；本文件只负责参数、stdout/stderr 与退出码。

import { parseArgs, runRemote } from '../matlab/run.js';

const args = parseArgs(process.argv.slice(2));

if (args.mode === 'help' || !args.mode) {
  console.log('usage: node mrun.js (--code "<matlab>" | --file <script.m>) [--cwd <matlab dir>] [--timeout sec]');
  process.exitCode = args.mode === 'help' ? 0 : 2;
} else {
  // 看门狗：任何一步卡住（CDP 无响应、页面卡死）都要退出，不能无限挂起。
  const watchdog = setTimeout(() => {
    console.error('[mrun] watchdog: exceeded timeout + grace, aborting');
    process.exit(1);
  }, args.timeoutMs + 15000);
  watchdog.unref();

  runRemote(args, {
    port: Number(process.env.CDP_PORT || 9222),
    match: process.env.CDP_MATCH || 'matlab.mathworks.com',
    frame: process.env.MATLAB_FRAME || 'matlab-1b',
  })
    .then((outcome) => {
      switch (outcome.kind) {
        case 'pwd':
          console.log(outcome.pwd);
          break;
        case 'raw-ok':
          console.log(outcome.output);
          break;
        case 'ok':
          if (!args.quiet) console.log(outcome.output);
          break;
        case 'raw-timeout':
          console.error('[mrun] raw 超时；最后输出:\n' + outcome.output);
          process.exitCode = 1;
          break;
        case 'timeout':
          console.error('[mrun] timeout after ' + args.timeoutMs + 'ms; last output:\n' + outcome.output);
          process.exitCode = 1;
          break;
      }
    })
    .catch((e: unknown) => {
      console.error('[mrun] ERROR: ' + (e instanceof Error ? e.message : String(e)));
      process.exitCode = 1;
    })
    .finally(() => {
      clearTimeout(watchdog);
    });
}
