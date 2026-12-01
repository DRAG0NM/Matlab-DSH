#!/usr/bin/env node
// Minimal zero-dependency Chrome DevTools Protocol driver over the running Edge.
// Usage:
//   node cdp.mjs targets
//   node cdp.mjs frames
//   node cdp.mjs eval "<expression>" [--frame <originSubstring>]
//   node cdp.mjs type "<text>" [--frame <originSubstring>]
//   node cdp.mjs key Enter
//   node cdp.mjs shot "<file.png>"
// Env: CDP_PORT (default 9222), CDP_MATCH (default "matlab.mathworks.com")

const PORT = process.env.CDP_PORT || '9222';
const MATCH = process.env.CDP_MATCH || 'matlab.mathworks.com';

async function listTargets() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
  if (!res.ok) throw new Error(`/json/list -> HTTP ${res.status}`);
  return res.json();
}

function pickPage(targets) {
  const pages = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!pages.length) throw new Error('no page targets');
  const matched = pages.filter((t) => (t.url || '').includes(MATCH) || (t.title || '').includes(MATCH));
  return matched[0] || pages[0];
}

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.contexts = [];
  }
  async open() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (e) => reject(new Error('ws error: ' + (e.message || 'unknown'))), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.method === 'Runtime.executionContextCreated') {
        this.contexts.push(msg.params.context);
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      }
    });
    return this;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async collectContexts(ms = 600) {
    await this.send('Runtime.enable');
    await new Promise((r) => setTimeout(r, ms));
    return this.contexts;
  }
  findContext(frameMatch) {
    if (!frameMatch) {
      const main = this.contexts.find((c) => c.auxData && c.auxData.isDefault && c.origin && !c.origin.startsWith('chrome-extension'));
      return main || this.contexts[0];
    }
    const hit = this.contexts.find((c) => (c.origin || '').includes(frameMatch) && c.auxData && c.auxData.isDefault);
    return hit || this.contexts.find((c) => (c.origin || '').includes(frameMatch));
  }
  async eval(expression, contextId) {
    const params = { expression, returnByValue: true, awaitPromise: true, userGesture: true };
    if (contextId) params.contextId = contextId;
    const r = await this.send('Runtime.evaluate', params);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error('eval threw: ' + (d.exception && (d.exception.description || d.exception.value) || d.text));
    }
    return r.result.value;
  }
  async typeText(text) {
    for (const ch of text) {
      const isPrintable = ch !== '\n' && ch !== '\t';
      const base = {
        key: ch === '\n' ? 'Enter' : ch === '\t' ? 'Tab' : ch,
        code: isPrintable ? keyCodeName(ch) : (ch === '\n' ? 'Enter' : 'Tab'),
        windowsVirtualKeyCode: isPrintable ? virtualKeyCode(ch) : (ch === '\n' ? 13 : 9),
        nativeVirtualKeyCode: isPrintable ? virtualKeyCode(ch) : (ch === '\n' ? 13 : 9),
      };
      if (isPrintable) { base.text = ch; base.unmodifiedText = ch; }
      await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base, text: undefined, unmodifiedText: undefined });
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  async press(key) {
    const map = {
      Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
      Tab: { key: 'Tab', code: 'Tab', vk: 9 },
      Escape: { key: 'Escape', code: 'Escape', vk: 27 },
      Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
      Delete: { key: 'Delete', code: 'Delete', vk: 46 },
      ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
      ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
    };
    const k = map[key];
    if (!k) throw new Error('unsupported key: ' + key);
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    if (k.text) await this.send('Input.dispatchKeyEvent', { type: 'char', ...base, text: k.text, unmodifiedText: k.text });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }
  async screenshot(path) {
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path, Buffer.from(r.data, 'base64'));
    return path;
  }
  close() { try { this.ws.close(); } catch {} }
}

function virtualKeyCode(ch) {
  if (/^[0-9]$/.test(ch)) return ch.charCodeAt(0);
  if (/^[a-z]$/i.test(ch)) return ch.toUpperCase().charCodeAt(0);
  const extra = { '(': 57, ')': 48, '[': 219, ']': 221, '{': 219, '}': 221, ';': 186, ':': 186, "'": 222, '"': 222, ',': 188, '<': 188, '.': 190, '>': 190, '/': 191, '?': 191, '\\': 220, '|': 220, '`': 192, '~': 192, '-': 189, '_': 189, '=': 187, '+': 187, ' ': 32, '*': 106, '!': 49, '@': 50, '#': 51, '$': 52, '%': 53, '^': 54, '&': 55 };
  return extra[ch] ?? 0;
}

function keyCodeName(ch) {
  if (/^\d$/.test(ch)) return 'Digit' + ch;
  if (/^[a-z]$/i.test(ch)) return 'Key' + ch.toUpperCase();
  const m = { ' ': 'Space', '(': 'Digit9', ')': 'Digit0', '[': 'BracketLeft', ']': 'BracketRight', ';': 'Semicolon', "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash', '-': 'Minus', '=': 'Equal', '\\': 'Backslash', '`': 'Backquote' };
  return m[ch] ?? '';
}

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
    const t = await listTargets();
    console.log(JSON.stringify(t.filter((x) => x.type === 'page').map((x) => ({ title: x.title, url: x.url })), null, 2));
    return;
  }
  const page = pickPage(await listTargets());
  const cdp = await new Cdp(page.webSocketDebuggerUrl).open();
  try {
    if (cmd === 'frames') {
      const ctxs = await cdp.collectContexts(800);
      console.log(JSON.stringify(ctxs.filter((c) => c.auxData).map((c) => ({ origin: c.origin, name: c.name, frameId: c.auxData.frameId, isDefault: !!c.auxData.isDefault, type: c.auxData.type })), null, 2));
      return;
    }
    const needCtx = ['eval', 'type'].includes(cmd);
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
      if (ctx) {
        const info = await cdp.eval(
          `(function(){const a=document.activeElement; return JSON.stringify({tag:a?a.tagName:null, aria:a?a.getAttribute('aria-label'):null, cls:a?(a.className||'').toString():null});})()`,
          ctx.id,
        );
        const active = JSON.parse(info);
        const isCommandWindow = active.tag === 'TEXTAREA' && active.aria === 'Command Window';
        if (guardOn && !isCommandWindow) {
          throw new Error(
            'refusing to type: focus is on ' +
              JSON.stringify(active) +
              ', not the Command Window textarea. Focus textarea.keyCapture first.',
          );
        }
      }
      await cdp.typeText(rest.join(' '));
      console.log('typed ' + JSON.stringify(rest.join(' ')));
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

main().catch((e) => { console.error('ERROR: ' + e.message); process.exitCode = 1; });
