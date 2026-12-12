import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { Cdp } from '../src/cdp/client.js';
import { sleep } from '../src/utils.js';

type Listener = (event: unknown) => void;

interface ListenerEntry {
  fn: Listener;
  once: boolean;
}

/**
 * 假 WebSocket：只实现 Cdp 用到的部分。
 *
 * 用 setTimeout(0) 模拟异步 open/close，测试里可以手动注入 CDP 消息，
 * 也可以模拟浏览器侧断开或发出 error；不触碰真实网络与浏览器。
 */
class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  readonly sent: string[] = [];
  /** Runtime.enable 自动回包；collectContexts 需要它先返回。 */
  autoEnable = true;
  readonly autoRespond = new Set<string>(['Runtime.enable']);
  /** setFileInput 测试：自动回应 Runtime.evaluate 并注入 fileChooserOpened 事件。 */
  respondToEvaluate = false;
  evaluateResult: unknown = { result: { value: 'clicked' } };
  evaluateError: string | null = null;
  emitChooserEvent = true;

  private readonly listeners = new Map<string, ListenerEntry[]>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
    setTimeout(() => {
      if (this.readyState !== FakeWebSocket.CONNECTING) return;
      this.readyState = FakeWebSocket.OPEN;
      this.emit('open', {});
    }, 0);
  }

  addEventListener(type: string, fn: Listener, options?: { once?: boolean }): void {
    const entries = this.listeners.get(type) ?? [];
    entries.push({ fn, once: options?.once === true });
    this.listeners.set(type, entries);
  }

  removeEventListener(type: string, fn: Listener): void {
    const entries = this.listeners.get(type);
    if (!entries) return;
    const index = entries.findIndex((entry) => entry.fn === fn);
    if (index >= 0) entries.splice(index, 1);
  }

  /** 测试辅助：当前某类事件的监听器数量（用于断言等待器已清理）。 */
  listenerCount(type: string): number {
    return this.listeners.get(type)?.length ?? 0;
  }

  send(data: string): void {
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error('not open');
    this.sent.push(data);
    if (!this.autoEnable) return;
    let message: { id?: unknown; method?: unknown };
    try {
      message = JSON.parse(data) as { id?: unknown; method?: unknown };
    } catch {
      return;
    }
    if (typeof message.method === 'string' && this.autoRespond.has(message.method) && typeof message.id === 'number') {
      const id = message.id;
      setTimeout(() => this.receive({ id, result: {} }), 0);
      return;
    }
    if (this.respondToEvaluate && message.method === 'Runtime.evaluate' && typeof message.id === 'number') {
      const id = message.id;
      if (this.evaluateError) {
        setTimeout(() => this.receive({ id, error: { code: -32000, message: this.evaluateError } }), 0);
        return;
      }
      setTimeout(() => this.receive({ id, result: this.evaluateResult }), 0);
      if (this.emitChooserEvent) {
        setTimeout(() => this.emit('message', { data: JSON.stringify({ method: 'Page.fileChooserOpened', params: { backendNodeId: 7 } }) }), 0);
      }
    }
  }

  close(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    setTimeout(() => this.emit('close', {}), 0);
  }

  /** 测试辅助：注入一条 CDP 消息（响应或事件）。 */
  receive(message: unknown): void {
    this.emit('message', { data: JSON.stringify(message) });
  }

  /** 测试辅助：模拟浏览器侧断开。 */
  serverClose(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit('close', {});
  }

  /** 测试辅助：模拟 WebSocket error。 */
  serverError(message: string): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit('error', { message });
  }

  private emit(type: string, event: unknown): void {
    const entries = this.listeners.get(type);
    if (!entries) return;
    for (const entry of [...entries]) {
      if (entry.once) this.removeEventListener(type, entry.fn);
      entry.fn(event);
    }
  }
}

/** 用假 WebSocket 替换全局实现（Cdp 直接引用全局 WebSocket）。 */
function installFakeWebSocket(t: TestContext): void {
  FakeWebSocket.instances = [];
  const original = globalThis.WebSocket;
  (globalThis as { WebSocket: typeof WebSocket }).WebSocket =
    FakeWebSocket as unknown as typeof WebSocket;
  t.after(() => {
    (globalThis as { WebSocket: typeof WebSocket }).WebSocket = original;
  });
}

function lastSocket(): FakeWebSocket {
  const socket = FakeWebSocket.instances.at(-1);
  assert.ok(socket, '应已创建假 WebSocket');
  return socket;
}

async function openCdp(): Promise<Cdp> {
  const cdp = new Cdp('ws://fake/devtools/page/1');
  await cdp.open();
  return cdp;
}

test('close()：在途 send 立即 rejected，后续 send 报未连接', async (t) => {
  installFakeWebSocket(t);
  const cdp = await openCdp();
  const pending = cdp.send('Runtime.evaluate', { expression: '1' });
  cdp.close();
  await assert.rejects(pending, /CDP connection closed/);
  await assert.rejects(cdp.send('Runtime.evaluate', {}), /CDP WebSocket is not open/);
});

test('WebSocket close 事件：在途 send 被拒绝（断连清理）', async (t) => {
  installFakeWebSocket(t);
  const cdp = await openCdp();
  const ws = lastSocket();
  const pending = cdp.send('Runtime.evaluate', {});
  ws.serverClose();
  await assert.rejects(pending, /CDP WebSocket closed/);
  cdp.close();
});

test('WebSocket error 事件：在途 send 被拒绝并带原因', async (t) => {
  installFakeWebSocket(t);
  const cdp = await openCdp();
  const ws = lastSocket();
  const pending = cdp.send('Runtime.evaluate', {});
  ws.serverError('boom');
  await assert.rejects(pending, /CDP WebSocket error: boom/);
  cdp.close();
});

test('AbortSignal：send 取消后立即 rejected', async (t) => {
  installFakeWebSocket(t);
  const cdp = await openCdp();
  const controller = new AbortController();
  const pending = cdp.send('Runtime.evaluate', {}, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, (error: unknown) => (error as Error).name === 'AbortError');
  cdp.close();
});

test('insertText：单次发送 Input.insertText 并透传 AbortSignal', async (t) => {
  installFakeWebSocket(t);
  const cdp = await openCdp();
  const ws = lastSocket();
  ws.autoRespond.add('Input.insertText');
  const controller = new AbortController();
  await cdp.insertText('disp(1)', controller.signal);
  const input = ws.sent.map((line) => JSON.parse(line) as { method: string; params: { text?: string } })
    .find((message) => message.method === 'Input.insertText');
  assert.deepEqual(input?.params, { text: 'disp(1)' });
  cdp.close();
});

test('AbortSignal：waitForEvent 取消后 rejected 并移除 message 监听', async (t) => {
  installFakeWebSocket(t);
  const cdp = await openCdp();
  const ws = lastSocket();
  const controller = new AbortController();
  const pending = cdp.waitForEvent('Page.fileChooserOpened', 5000, controller.signal);
  controller.abort();
  await assert.rejects(pending, (error: unknown) => (error as Error).name === 'AbortError');
  // 取消后不应再监听 message：注入事件不会产生未处理错误。
  ws.receive({ method: 'Page.fileChooserOpened', params: { backendNodeId: 1 } });
  cdp.close();
});

test('AbortSignal：collectContexts 取消时 rejected 并清理 abort 监听', async (t) => {
  installFakeWebSocket(t);
  const cdp = await openCdp();
  const controller = new AbortController();
  const signal = controller.signal;

  // 统计 abort 监听器的注册/清理，验证取消路径不会泄漏。
  let added = 0;
  let removed = 0;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (type === 'abort') added += 1;
    add(type, fn, options);
  }) as typeof signal.addEventListener;
  signal.removeEventListener = ((type: string, fn: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
    if (type === 'abort') removed += 1;
    remove(type, fn, options);
  }) as typeof signal.removeEventListener;

  const pending = cdp.collectContexts(800, { signal });
  await sleep(10); // 等 Runtime.enable 回包，进入事件等待
  controller.abort(new Error('cancel collect'));
  await assert.rejects(pending, /cancel collect/);
  assert.ok(added > 0, '应注册过 abort 监听');
  assert.equal(removed, added, '取消后 abort 监听应全部移除');
  cdp.close();
});

test('collectContexts：ready() 命中后提前返回，不等满 ms', async (t) => {
  installFakeWebSocket(t);
  const cdp = await openCdp();
  const ws = lastSocket();
  const started = Date.now();
  const pending = cdp.collectContexts(5000, {
    ready: (contexts) => contexts.some((context) => context.origin === 'https://matlab-1b.mathworks.com'),
  });
  // Runtime.enable 在 0ms 回包后进入等待；10ms 时推入目标上下文。
  await sleep(10);
  ws.receive({
    method: 'Runtime.executionContextCreated',
    params: { context: { id: 7, origin: 'https://matlab-1b.mathworks.com', auxData: { isDefault: true } } },
  });
  const contexts = await pending;
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].id, 7);
  assert.ok(Date.now() - started < 500, 'ready 命中后不应等满 5s');
  cdp.close();
});

test('collectContexts：已收集到目标上下文时立即返回', async (t) => {
  installFakeWebSocket(t);
  const cdp = await openCdp();
  cdp.contexts.push({ id: 3, origin: 'https://matlab.mathworks.com', auxData: { isDefault: true } });
  const started = Date.now();
  const contexts = await cdp.collectContexts(5000, { ready: () => true });
  assert.equal(contexts.length, 1);
  assert.ok(Date.now() - started < 500, '已有上下文时不应等满 5s');
  cdp.close();
});

test('Runtime.executionContextsCleared：清空失效的执行上下文缓存', async (t) => {
  installFakeWebSocket(t);
  const cdp = await openCdp();
  const ws = lastSocket();
  ws.receive({
    method: 'Runtime.executionContextCreated',
    params: { context: { id: 8, origin: 'https://matlab-1b.mathworks.com', auxData: { isDefault: true } } },
  });
  assert.equal(cdp.contexts.length, 1);
  ws.receive({ method: 'Runtime.executionContextsCleared', params: {} });
  assert.equal(cdp.contexts.length, 0);
  cdp.close();
});

test('Runtime.executionContextDestroyed：移除对应上下文缓存', async (t) => {
  installFakeWebSocket(t);
  const cdp = await openCdp();
  const ws = lastSocket();
  ws.receive({ method: 'Runtime.executionContextCreated', params: { context: { id: 8, origin: 'https://matlab-1b.mathworks.com', auxData: { isDefault: true } } } });
  ws.receive({ method: 'Runtime.executionContextCreated', params: { context: { id: 9, origin: 'https://matlab.mathworks.com', auxData: { isDefault: true } } } });
  assert.deepEqual(cdp.contexts.map((context) => context.id), [8, 9]);
  ws.receive({ method: 'Runtime.executionContextDestroyed', params: { executionContextId: 8 } });
  assert.deepEqual(cdp.contexts.map((context) => context.id), [9]);
  cdp.close();
});

function enableSetFileInput(ws: FakeWebSocket): void {
  for (const method of ['DOM.enable', 'Page.enable', 'Page.setInterceptFileChooserDialog', 'DOM.setFileInputFiles']) {
    ws.autoRespond.add(method);
  }
  ws.respondToEvaluate = true;
}

function lastInterceptEnabled(ws: FakeWebSocket): boolean | undefined {
  const messages = ws.sent
    .map((line) => JSON.parse(line) as { method?: string; params?: { enabled?: boolean } })
    .filter((message) => message.method === 'Page.setInterceptFileChooserDialog');
  return messages.at(-1)?.params?.enabled;
}

test('setFileInput：成功后写入文件并在 finally 关闭文件选择器拦截', async (t) => {
  installFakeWebSocket(t);
  const cdp = await openCdp();
  const ws = lastSocket();
  enableSetFileInput(ws);
  const baselineListeners = ws.listenerCount('message');
  const count = await cdp.setFileInput('#fileupload', ['a.m', 'b.csv'], 11);
  assert.equal(count, 2);
  assert.equal(lastInterceptEnabled(ws), false);
  assert.equal(ws.listenerCount('message'), baselineListeners, '成功后应移除 fileChooser 等待器');
  const setFiles = ws.sent
    .map((line) => JSON.parse(line) as { method?: string; params?: unknown })
    .find((message) => message.method === 'DOM.setFileInputFiles');
  assert.deepEqual(setFiles?.params, { files: ['a.m', 'b.csv'], backendNodeId: 7 });
  cdp.close();
});

test('setFileInput：选择器缺失时关闭拦截并抛出可识别错误', async (t) => {
  installFakeWebSocket(t);
  const cdp = await openCdp();
  const ws = lastSocket();
  enableSetFileInput(ws);
  ws.evaluateResult = { result: { value: 'missing' } };
  ws.emitChooserEvent = false;
  const baselineListeners = ws.listenerCount('message');
  await assert.rejects(() => cdp.setFileInput('#fileupload', ['a.m'], 11), /did not resolve/);
  assert.equal(lastInterceptEnabled(ws), false);
  assert.equal(ws.listenerCount('message'), baselineListeners, '选择器缺失时应即时移除 fileChooser 等待器');
  cdp.close();
});

test('setFileInput：Runtime.evaluate 抛错时关闭拦截且不产生未处理拒绝', async (t) => {
  installFakeWebSocket(t);
  const cdp = await openCdp();
  const ws = lastSocket();
  enableSetFileInput(ws);
  ws.evaluateError = 'boom';
  ws.emitChooserEvent = false;
  const baselineListeners = ws.listenerCount('message');
  await assert.rejects(() => cdp.setFileInput('#fileupload', ['a.m'], 11), /boom/);
  assert.equal(lastInterceptEnabled(ws), false);
  assert.equal(ws.listenerCount('message'), baselineListeners, 'evaluate 抛错时应即时移除 fileChooser 等待器');
  await sleep(20);
  cdp.close();
});

test('setFileInput：取消时关闭拦截并拒绝为 AbortError', async (t) => {
  installFakeWebSocket(t);
  const cdp = await openCdp();
  const ws = lastSocket();
  enableSetFileInput(ws);
  ws.emitChooserEvent = false;
  const controller = new AbortController();
  const pending = cdp.setFileInput('#fileupload', ['a.m'], 11, controller.signal);
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, (error: unknown) => (error as Error).name === 'AbortError');
  assert.equal(lastInterceptEnabled(ws), false);
  cdp.close();
});
