#!/usr/bin/env node
// Thin CLI over cdp-lib.mjs for manual poking.
//
//   node cdp.mjs targets
//   node cdp.mjs frames
//   node cdp.mjs eval  "<js>"            [--frame matlab-1b]
//   node cdp.mjs type  "<text>"          [--frame matlab-1b] [--guard]
//   node cdp.mjs key   Enter
//   node cdp.mjs upload "#fileupload" <file...> [--frame matlab-1b]
//   node cdp.mjs shot  out.png

import { listTargets, pickPage, Cdp } from './cdp-lib.mjs';

const PORT = Number(process.env.CDP_PORT || 9222);
const MATCH = process.env.CDP_MATCH || 'matlab.mathworks.com';

const argv = process.argv.slice(2);
// Split flags from positional arguments so flag text can never leak into typed content.
const positional = [];
let frameMatch = null;
let guardOn = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--frame') { frameMatch = argv[++i] ?? null; continue; }
  if (a === '--guard') { guardOn = true; continue; }
  positional.push(a);
}
const cmd = positional[0];
const rest = positional.slice(1);

async function main() {
  if (cmd === 'targets') {
    const t = await listTargets(PORT);
    console.log(JSON.stringify(t.filter((x) => x.type === 'page').map((x) => ({ title: x.title, url: x.url })), null, 2));
    return;
  }

  const page = pickPage(await listTargets(PORT), MATCH);
  const cdp = await new Cdp(page.webSocketDebuggerUrl).open();
  try {
    if (cmd === 'frames') {
      const ctxs = await cdp.collectContexts(800);
      console.log(JSON.stringify(ctxs.filter((c) => c.auxData).map((c) => ({
        origin: c.origin, name: c.name, frameId: c.auxData.frameId, isDefault: !!c.auxData.isDefault, type: c.auxData.type,
      })), null, 2));
      return;
    }

    const needCtx = ['eval', 'type', 'upload'].includes(cmd);
    let ctx = null;
    if (needCtx) {
      await cdp.collectContexts(700);
      ctx = cdp.findContext(frameMatch);
      if (!ctx) throw new Error('no execution context matched frame: ' + (frameMatch || '(main)'));
    }

    if (cmd === 'eval') {
      const v = await cdp.eval(rest.join(' '), ctx && ctx.id);
      console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
    } else if (cmd === 'type') {
      if (guardOn && ctx) {
        const info = await cdp.eval(
          `(function(){const a=document.activeElement; return JSON.stringify({tag:a?a.tagName:null, aria:a?a.getAttribute('aria-label'):null});})()`,
          ctx.id,
        );
        const active = JSON.parse(info);
        if (!(active.tag === 'TEXTAREA' && active.aria === 'Command Window')) {
          throw new Error('refusing to type: focus is on ' + JSON.stringify(active) + ', not the Command Window textarea.');
        }
      }
      await cdp.typeText(rest.join(' '));
      console.log('typed ' + JSON.stringify(rest.join(' ')));
    } else if (cmd === 'upload') {
      const [selector, ...fileArgs] = rest;
      if (!selector || !fileArgs.length) throw new Error('usage: upload <selector> <absolute file path>...');
      console.log(`set ${await cdp.setFileInput(selector, fileArgs, ctx && ctx.id)} file(s) on ${selector}`);
    } else if (cmd === 'click') {
      // click <x> <y> [left|right] [count]
      const x = Number(rest[0]), y = Number(rest[1]);
      const button = rest[2] || 'left';
      const count = Number(rest[3] || 1);
      for (let c = 1; c <= count; c++) {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: c });
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: c });
        await new Promise((r) => setTimeout(r, 90));
      }
      console.log(`clicked ${button} x${count} at ${x},${y}`);
    } else if (cmd === 'key') {
      await cdp.press(rest[0]);
      console.log('pressed ' + rest[0]);
    } else if (cmd === 'shot') {
      console.log('saved ' + (await cdp.screenshot(rest[0] || 'shot.png')));
    } else {
      console.error('unknown command: ' + cmd);
      process.exitCode = 2;
    }
  } finally {
    cdp.close();
  }
}

main().catch((e) => {
  console.error('ERROR: ' + e.message);
  process.exitCode = 1;
});
