#!/usr/bin/env node
// Zero-dependency Chrome DevTools Protocol client.
// Extracted from the CLI so MATLAB-specific drivers can import it.

export async function listTargets(port = 9222) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  if (!res.ok) throw new Error(`/json/list -> HTTP ${res.status}`);
  return res.json();
}

export function pickPage(targets, match = 'matlab.mathworks.com') {
  const pages = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!pages.length) throw new Error('no page targets');
  // 同一个站点可能同时开着 IDE 和 "MATLAB Home" 两个标签页，URL 完全一样。
  // 优先选 IDE（标题为 MATLAB / MATLAB Online …），排除 "MATLAB Home"。
  const score = (t) => {
    const title = t.title || '';
    let s = 0;
    if (/^MATLAB\b/.test(title)) s += 2;
    if (/MATLAB\s*Home/i.test(title)) s -= 4;
    if ((t.url || '').includes(match)) s += 1;
    return s;
  };
  return [...pages].sort((a, b) => score(b) - score(a))[0];
}

export class Cdp {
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

  async collectContexts(ms = 700) {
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
      throw new Error('eval threw: ' + ((d.exception && (d.exception.description || d.exception.value)) || d.text));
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
    // 支持 "Ctrl+z" / "Shift+Tab" 这类组合键
    const parts = key.split('+');
    let modifiers = 0;
    if (parts.includes('Alt')) modifiers |= 1;
    if (parts.includes('Ctrl')) modifiers |= 2;
    if (parts.includes('Meta')) modifiers |= 4;
    if (parts.includes('Shift')) modifiers |= 8;
    const name = parts[parts.length - 1];
    if (modifiers && /^[a-zA-Z]$/.test(name)) {
      const ch = name.toLowerCase();
      const vk = ch.toUpperCase().charCodeAt(0);
      const base = { key: ch, code: 'Key' + ch.toUpperCase(), windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
      await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      return;
    }
    const k = KEYS[name];
    if (!k) throw new Error('unsupported key: ' + key);
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers };
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    if (k.text) await this.send('Input.dispatchKeyEvent', { type: 'char', ...base, text: k.text, unmodifiedText: k.text });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  /**
   * Set files on an <input type=file> inside the target execution context.
   * Cross-frame nodes cannot be addressed by objectId, so go through file
   * chooser interception and address the node by backendNodeId.
   */
  async setFileInput(selector, files, contextId) {
    await this.send('DOM.enable');
    await this.send('Page.enable');
    await this.send('Page.setInterceptFileChooserDialog', { enabled: true });
    const openedP = this.waitForEvent('Page.fileChooserOpened', 8000);
    const params = {
      expression: `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return 'missing'; el.click(); return 'clicked'; })()`,
      returnByValue: true,
      userGesture: true,
    };
    if (contextId) params.contextId = contextId;
    const r = await this.send('Runtime.evaluate', params);
    if (!r.result || r.result.value !== 'clicked') throw new Error('file input selector did not resolve: ' + selector);
    const opened = await openedP;
    await this.send('DOM.setFileInputFiles', { files, backendNodeId: opened.backendNodeId });
    return files.length;
  }

  waitForEvent(method, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.ws.removeEventListener('message', handler);
        reject(new Error('timeout waiting for CDP event ' + method));
      }, timeoutMs);
      const handler = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.method === method) {
          clearTimeout(timer);
          this.ws.removeEventListener('message', handler);
          resolve(msg.params);
        }
      };
      this.ws.addEventListener('message', handler);
    });
  }

  async screenshot(path) {
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path, Buffer.from(r.data, 'base64'));
    return path;
  }

  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

export const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
};

const VK_EXTRA = {
  '(': 57, ')': 48, '[': 219, ']': 221, '{': 219, '}': 221, ';': 186, ':': 186, "'": 222, '"': 222,
  ',': 188, '<': 188, '.': 190, '>': 190, '/': 191, '?': 191, '\\': 220, '|': 220, '`': 192, '~': 192,
  '-': 189, '_': 189, '=': 187, '+': 187, ' ': 32, '*': 106, '!': 49, '@': 50, '#': 51, '$': 52,
  '%': 53, '^': 54, '&': 55,
};

const CODE_NAME = {
  ' ': 'Space', '(': 'Digit9', ')': 'Digit0', '[': 'BracketLeft', ']': 'BracketRight', ';': 'Semicolon',
  "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash', '-': 'Minus', '=': 'Equal', '\\': 'Backslash',
  '`': 'Backquote',
};

export function virtualKeyCode(ch) {
  if (/^[0-9]$/.test(ch)) return ch.charCodeAt(0);
  if (/^[a-z]$/i.test(ch)) return ch.toUpperCase().charCodeAt(0);
  return VK_EXTRA[ch] ?? 0;
}

export function keyCodeName(ch) {
  if (/^\d$/.test(ch)) return 'Digit' + ch;
  if (/^[a-z]$/i.test(ch)) return 'Key' + ch.toUpperCase();
  return CODE_NAME[ch] ?? '';
}
