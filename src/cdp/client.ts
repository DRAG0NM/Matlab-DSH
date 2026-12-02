/**
 * 零依赖 Chrome DevTools Protocol 客户端（Node ≥ 22 自带 WebSocket）。
 *
 * 只做本项目需要的最小子集：命令/响应配对、执行上下文收集、求值、
 * 真实键盘输入、文件选择器拦截、事件等待、截图。
 */

import { KEYS, keyCodeName, virtualKeyCode, type KeySpec } from './keys.js';
import type {
  CaptureScreenshotResult,
  CdpEventParams,
  CdpMessage,
  ExecutionContextCreatedEvent,
  ExecutionContextDescription,
  RuntimeEvaluateParams,
  RuntimeEvaluateResult,
} from './types.js';

/** 一个等待回应的 CDP 命令。 */
interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

/** WebSocket 消息事件的最小形状（避免依赖 DOM lib）。 */
interface WsMessageEvent {
  data: unknown;
}

/** WebSocket error 事件的最小形状。 */
interface WsErrorEvent {
  message?: string;
}

/** 一次 `Input.dispatchKeyEvent` 的公共字段。 */
interface KeyEventBase {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  nativeVirtualKeyCode: number;
  text?: string;
  unmodifiedText?: string;
  modifiers?: number;
}

export class Cdp {
  readonly wsUrl: string;
  private id = 0;
  private readonly pending = new Map<number, PendingCommand>();
  readonly contexts: ExecutionContextDescription[] = [];
  private ws!: WebSocket;

  constructor(wsUrl: string) {
    this.wsUrl = wsUrl;
  }

  async open(): Promise<this> {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise<void>((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', (e) => reject(new Error('ws error: ' + ((e as WsErrorEvent).message || 'unknown'))), { once: true });
    });
    this.ws.addEventListener('message', (ev: WsMessageEvent) => {
      let msg: CdpMessage;
      try { msg = JSON.parse(ev.data as string) as CdpMessage; } catch { return; }
      if ('method' in msg && msg.method === 'Runtime.executionContextCreated') {
        const params = msg.params as ExecutionContextCreatedEvent;
        this.contexts.push(params.context);
        return;
      }
      if ('id' in msg && this.pending.has(msg.id)) {
        const pending = this.pending.get(msg.id);
        if (!pending) return;
        this.pending.delete(msg.id);
        msg.error ? pending.reject(new Error(JSON.stringify(msg.error))) : pending.resolve(msg.result);
      }
    });
    return this;
  }

  send<T = unknown>(method: string, params: object = {}): Promise<T> {
    const id = ++this.id;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async collectContexts(ms = 700): Promise<ExecutionContextDescription[]> {
    await this.send('Runtime.enable');
    await new Promise<void>((r) => setTimeout(r, ms));
    return this.contexts;
  }

  async eval(expression: string, contextId?: number): Promise<unknown> {
    const params: RuntimeEvaluateParams = { expression, returnByValue: true, awaitPromise: true, userGesture: true };
    if (contextId) params.contextId = contextId;
    const r = await this.send<RuntimeEvaluateResult>('Runtime.evaluate', params);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      const detail = (d.exception && (d.exception.description || d.exception.value)) || d.text;
      throw new Error('eval threw: ' + String(detail));
    }
    return r.result?.value;
  }

  async typeText(text: string): Promise<void> {
    for (const ch of text) {
      const isPrintable = ch !== '\n' && ch !== '\t';
      const base: KeyEventBase = {
        key: ch === '\n' ? 'Enter' : ch === '\t' ? 'Tab' : ch,
        code: isPrintable ? keyCodeName(ch) : (ch === '\n' ? 'Enter' : 'Tab'),
        windowsVirtualKeyCode: isPrintable ? virtualKeyCode(ch) : (ch === '\n' ? 13 : 9),
        nativeVirtualKeyCode: isPrintable ? virtualKeyCode(ch) : (ch === '\n' ? 13 : 9),
      };
      if (isPrintable) { base.text = ch; base.unmodifiedText = ch; }
      await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base, text: undefined, unmodifiedText: undefined });
      await new Promise<void>((r) => setTimeout(r, 10));
    }
  }

  async press(key: string): Promise<void> {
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
      const base: KeyEventBase = { key: ch, code: 'Key' + ch.toUpperCase(), windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
      await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      return;
    }
    const k: KeySpec | undefined = KEYS[name];
    if (!k) throw new Error('unsupported key: ' + key);
    const base: KeyEventBase = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers };
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    if (k.text) await this.send('Input.dispatchKeyEvent', { type: 'char', ...base, text: k.text, unmodifiedText: k.text });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  /**
   * Set files on an <input type=file> inside the target execution context.
   * Cross-frame nodes cannot be addressed by objectId, so go through file
   * chooser interception and address the node by backendNodeId.
   */
  async setFileInput(selector: string, files: string[], contextId?: number): Promise<number> {
    await this.send('DOM.enable');
    await this.send('Page.enable');
    await this.send('Page.setInterceptFileChooserDialog', { enabled: true });
    const openedP = this.waitForEvent('Page.fileChooserOpened', 8000);
    const params: RuntimeEvaluateParams = {
      expression: `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return 'missing'; el.click(); return 'clicked'; })()`,
      returnByValue: true,
      userGesture: true,
    };
    if (contextId) params.contextId = contextId;
    const r = await this.send<RuntimeEvaluateResult>('Runtime.evaluate', params);
    if (!r.result || r.result.value !== 'clicked') throw new Error('file input selector did not resolve: ' + selector);
    const opened = await openedP;
    await this.send('DOM.setFileInputFiles', { files, backendNodeId: opened.backendNodeId });
    return files.length;
  }

  waitForEvent<K extends keyof CdpEventParams>(method: K, timeoutMs = 5000): Promise<CdpEventParams[K]> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.ws.removeEventListener('message', handler);
        reject(new Error('timeout waiting for CDP event ' + method));
      }, timeoutMs);
      const handler = (ev: WsMessageEvent): void => {
        let msg: CdpMessage;
        try { msg = JSON.parse(ev.data as string) as CdpMessage; } catch { return; }
        if ('method' in msg && msg.method === method) {
          clearTimeout(timer);
          this.ws.removeEventListener('message', handler);
          resolve(msg.params as CdpEventParams[K]);
        }
      };
      this.ws.addEventListener('message', handler);
    });
  }

  async screenshot(path: string): Promise<string> {
    const r = await this.send<CaptureScreenshotResult>('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path, Buffer.from(r.data, 'base64'));
    return path;
  }

  close(): void {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}
