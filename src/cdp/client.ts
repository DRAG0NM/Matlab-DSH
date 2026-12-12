/**
 * 零依赖 Chrome DevTools Protocol 客户端（Node ≥ 22 自带 WebSocket）。
 *
 * 只做本项目需要的最小子集：命令/响应配对、执行上下文收集、求值、
 * 真实键盘输入、文件选择器拦截、事件等待、截图。
 */

import { abortError, sleep, throwIfAborted } from '../utils.js';
import { KEYS, keyCodeName, virtualKeyCode, type KeySpec } from './keys.js';
import type {
  CaptureScreenshotResult,
  CdpEventParams,
  CdpMessage,
  ExecutionContextCreatedEvent,
  ExecutionContextDescription,
  ExecutionContextDestroyedEvent,
  RuntimeEvaluateParams,
  RuntimeEvaluateResult,
} from './types.js';

/** 一个等待回应的 CDP 命令。 */
interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  cleanup: () => void;
}

/** CDP 命令调用选项。 */
export interface CdpCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** `collectContexts` 选项：支持在期望的上下文已就绪时提前返回。 */
export interface CollectContextsOptions {
  /** 返回 true 时立即结束等待，不必等满超时。 */
  ready?: (contexts: readonly ExecutionContextDescription[]) => boolean;
  signal?: AbortSignal;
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

const DEFAULT_OPEN_TIMEOUT_MS = 10_000;
const DEFAULT_SEND_TIMEOUT_MS = 30_000;

export class Cdp {
  readonly wsUrl: string;
  private id = 0;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly closeWaiters = new Set<(reason: Error) => void>();
  private readonly contextListeners = new Set<() => void>();
  readonly contexts: ExecutionContextDescription[] = [];
  private ws!: WebSocket;
  private closed = false;

  constructor(wsUrl: string) {
    this.wsUrl = wsUrl;
  }

  /** 统一清理并拒绝所有在途命令与事件等待。 */
  private failInFlight(reason: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      entry.cleanup();
      entry.reject(reason);
    }
    for (const waiter of this.closeWaiters) waiter(reason);
    this.closeWaiters.clear();
  }

  async open(options: CdpCallOptions = {}): Promise<this> {
    throwIfAborted(options.signal);
    this.closed = false;
    const timeoutMs = options.timeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
    this.ws = new WebSocket(this.wsUrl);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        this.ws.removeEventListener('open', onOpen);
        this.ws.removeEventListener('error', onError);
        this.ws.removeEventListener('close', onEarlyClose);
        fn();
      };
      const timer = setTimeout(() => {
        this.close();
        done(() => reject(new Error(`ws open timeout after ${timeoutMs}ms`)));
      }, timeoutMs);
      const onAbort = (): void => {
        this.close();
        done(() => reject(abortError(options.signal)));
      };
      const onOpen = (): void => done(resolve);
      const onError = (e: Event): void =>
        done(() => reject(new Error('ws error: ' + ((e as WsErrorEvent).message || 'unknown'))));
      const onEarlyClose = (): void => done(() => reject(new Error('ws closed before open')));
      options.signal?.addEventListener('abort', onAbort, { once: true });
      this.ws.addEventListener('open', onOpen, { once: true });
      this.ws.addEventListener('error', onError, { once: true });
      this.ws.addEventListener('close', onEarlyClose, { once: true });
    });

    this.ws.addEventListener('message', (ev: WsMessageEvent) => {
      let msg: CdpMessage;
      try { msg = JSON.parse(ev.data as string) as CdpMessage; } catch { return; }
      if ('method' in msg && msg.method === 'Runtime.executionContextCreated') {
        const params = msg.params as ExecutionContextCreatedEvent;
        this.contexts.push(params.context);
        for (const listener of this.contextListeners) listener();
        return;
      }
      if ('method' in msg && msg.method === 'Runtime.executionContextDestroyed') {
        const params = msg.params as ExecutionContextDestroyedEvent;
        const index = this.contexts.findIndex((context) => context.id === params.executionContextId);
        if (index >= 0) this.contexts.splice(index, 1);
        for (const listener of this.contextListeners) listener();
        return;
      }
      if ('method' in msg && msg.method === 'Runtime.executionContextsCleared') {
        this.contexts.length = 0;
        for (const listener of this.contextListeners) listener();
        return;
      }
      if ('id' in msg && this.pending.has(msg.id)) {
        const pending = this.pending.get(msg.id);
        if (!pending) return;
        this.pending.delete(msg.id);
        pending.cleanup();
        msg.error ? pending.reject(new Error(JSON.stringify(msg.error))) : pending.resolve(msg.result);
      }
    });
    this.ws.addEventListener('close', () => {
      this.closed = true;
      this.failInFlight(new Error('CDP WebSocket closed'));
    });
    this.ws.addEventListener('error', (e) => {
      this.closed = true;
      this.failInFlight(new Error('CDP WebSocket error: ' + ((e as WsErrorEvent).message || 'unknown')));
    });
    return this;
  }

  send<T = unknown>(method: string, params: object = {}, options: CdpCallOptions = {}): Promise<T> {
    if (options.signal?.aborted) return Promise.reject(abortError(options.signal));
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP WebSocket is not open'));
    }
    const id = ++this.id;
    const timeoutMs = options.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    return new Promise<T>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        cleanup();
        reject(new Error(`CDP timeout waiting for ${method} (${timeoutMs}ms)`));
      }, timeoutMs);
      const onAbort = (): void => {
        if (!this.pending.delete(id)) return;
        cleanup();
        reject(abortError(options.signal));
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, cleanup });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async collectContexts(ms = 700, options: CollectContextsOptions = {}): Promise<ExecutionContextDescription[]> {
    await this.send('Runtime.enable', {}, { signal: options.signal });
    if (options.ready?.(this.contexts)) return this.contexts;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        this.contextListeners.delete(onContext);
        this.closeWaiters.delete(onClose);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const onContext = (): void => {
        if (options.ready?.(this.contexts)) done(resolve);
      };
      const onClose = (reason: Error): void => done(() => reject(reason));
      const onAbort = (): void => done(() => reject(abortError(options.signal)));
      const timer = setTimeout(() => done(resolve), ms);
      this.contextListeners.add(onContext);
      this.closeWaiters.add(onClose);
      options.signal?.addEventListener('abort', onAbort, { once: true });
      if (options.ready?.(this.contexts)) done(resolve);
    });
    return this.contexts;
  }

  async eval(expression: string, contextId?: number, options: CdpCallOptions = {}): Promise<unknown> {
    const params: RuntimeEvaluateParams = { expression, returnByValue: true, awaitPromise: true, userGesture: true };
    if (contextId) params.contextId = contextId;
    const r = await this.send<RuntimeEvaluateResult>('Runtime.evaluate', params, options);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      const detail = (d.exception && (d.exception.description || d.exception.value)) || d.text;
      throw new Error('eval threw: ' + String(detail));
    }
    return r.result?.value;
  }

  async typeText(text: string, signal?: AbortSignal): Promise<void> {
    for (const ch of text) {
      throwIfAborted(signal);
      const isPrintable = ch !== '\n' && ch !== '\t';
      const base: KeyEventBase = {
        key: ch === '\n' ? 'Enter' : ch === '\t' ? 'Tab' : ch,
        code: isPrintable ? keyCodeName(ch) : (ch === '\n' ? 'Enter' : 'Tab'),
        windowsVirtualKeyCode: isPrintable ? virtualKeyCode(ch) : (ch === '\n' ? 13 : 9),
        nativeVirtualKeyCode: isPrintable ? virtualKeyCode(ch) : (ch === '\n' ? 13 : 9),
      };
      if (isPrintable) { base.text = ch; base.unmodifiedText = ch; }
      await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base }, { signal });
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base, text: undefined, unmodifiedText: undefined }, { signal });
      await sleep(10, signal);
    }
  }

  /** Insert text into the currently focused element in one CDP operation. */
  async insertText(text: string, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    await this.send('Input.insertText', { text }, { signal });
  }

  async press(key: string, signal?: AbortSignal): Promise<void> {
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
      await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base }, { signal });
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, { signal });
      return;
    }
    const k: KeySpec | undefined = KEYS[name];
    if (!k) throw new Error('unsupported key: ' + key);
    const base: KeyEventBase = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers };
    await this.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base }, { signal });
    if (k.text) await this.send('Input.dispatchKeyEvent', { type: 'char', ...base, text: k.text, unmodifiedText: k.text }, { signal });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, { signal });
  }

  /**
   * Set files on an <input type=file> inside the target execution context.
   * Cross-frame nodes cannot be addressed by objectId, so go through file
   * chooser interception and address the node by backendNodeId.
   */
  async setFileInput(selector: string, files: string[], contextId?: number, signal?: AbortSignal): Promise<number> {
    await this.send('DOM.enable', {}, { signal });
    await this.send('Page.enable', {}, { signal });
    await this.send('Page.setInterceptFileChooserDialog', { enabled: true }, { signal });
    // Local controller: cancelling it in finally tears down the 8s chooser wait
    // (timer + ws message listener) even when the selector never resolves.
    const waitController = new AbortController();
    const forwardAbort = (): void => waitController.abort(signal?.reason);
    if (signal?.aborted) waitController.abort(signal.reason);
    else signal?.addEventListener('abort', forwardAbort, { once: true });
    const openedP = this.waitForEvent('Page.fileChooserOpened', 8000, waitController.signal);
    // The chooser promise is awaited only on the success path; consume a rejection
    // here so selector errors and cancellation never become unhandled rejections.
    openedP.catch(() => {});
    try {
      const params: RuntimeEvaluateParams = {
        expression: `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return 'missing'; el.click(); return 'clicked'; })()`,
        returnByValue: true,
        userGesture: true,
      };
      if (contextId) params.contextId = contextId;
      const r = await this.send<RuntimeEvaluateResult>('Runtime.evaluate', params, { signal });
      if (!r.result || r.result.value !== 'clicked') {
        throw new Error('file input selector did not resolve: ' + selector);
      }
      const opened = await openedP;
      await this.send('DOM.setFileInputFiles', { files, backendNodeId: opened.backendNodeId }, { signal });
      return files.length;
    } finally {
      waitController.abort();
      signal?.removeEventListener('abort', forwardAbort);
      // Always stop interception, even on selector errors, timeouts or cancellation;
      // a failure here must not mask the primary error, and a half-open connection
      // must not hang for the default 30s send timeout.
      await this.send('Page.setInterceptFileChooserDialog', { enabled: false }, { timeoutMs: 2000 }).catch(() => {});
    }
  }

  waitForEvent<K extends keyof CdpEventParams>(
    method: K,
    timeoutMs = 5000,
    signal?: AbortSignal,
  ): Promise<CdpEventParams[K]> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP WebSocket is not open'));
    }
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        this.ws.removeEventListener('message', handler);
        this.closeWaiters.delete(onClose);
        signal?.removeEventListener('abort', onAbort);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('timeout waiting for CDP event ' + method));
      }, timeoutMs);
      const onClose = (reason: Error): void => {
        cleanup();
        reject(reason);
      };
      const onAbort = (): void => {
        cleanup();
        reject(abortError(signal));
      };
      const handler = (ev: WsMessageEvent): void => {
        let msg: CdpMessage;
        try { msg = JSON.parse(ev.data as string) as CdpMessage; } catch { return; }
        if ('method' in msg && msg.method === method) {
          cleanup();
          resolve(msg.params as CdpEventParams[K]);
        }
      };
      this.closeWaiters.add(onClose);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.ws.addEventListener('message', handler);
    });
  }

  async screenshot(path: string, signal?: AbortSignal): Promise<string> {
    const r = await this.send<CaptureScreenshotResult>(
      'Page.captureScreenshot',
      { format: 'png', captureBeyondViewport: false },
      { signal },
    );
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path, Buffer.from(r.data, 'base64'));
    return path;
  }

  close(): void {
    this.closed = true;
    this.failInFlight(new Error('CDP connection closed'));
    try { this.ws?.close(); } catch { /* ignore */ }
  }
}
