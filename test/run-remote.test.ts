import assert from 'node:assert/strict';
import test from 'node:test';

import type { Cdp } from '../src/cdp/client.js';
import type { ExecutionContextDescription, PageTarget } from '../src/cdp/types.js';
import { runRemote } from '../src/matlab/run.js';
import type { OnlineSession } from '../src/matlab/session.js';

class FakeOnlineCdp {
  readonly contexts: ExecutionContextDescription[] = [];
  readonly uploads: string[][] = [];
  readonly commands: string[] = [];
  input = '>> ' + String.fromCharCode(10);
  output = '';
  helperInstalled: boolean;
  failUndefinedOnce: boolean;
  failNextFocus: boolean;
  rawPayload: string;
  contextRefreshes = 0;

  constructor(options: { helperInstalled?: boolean; failUndefinedOnce?: boolean; failNextFocus?: boolean; rawPayload?: string } = {}) {
    this.helperInstalled = options.helperInstalled ?? false;
    this.failUndefinedOnce = options.failUndefinedOnce ?? false;
    this.failNextFocus = options.failNextFocus ?? false;
    this.rawPayload = options.rawPayload ?? '';
  }

  async eval(expression: string): Promise<unknown> {
    if (expression.includes('JSON.stringify({')) {
      return JSON.stringify({ commandWindow: true, commandWindowView: true, liveOutput: true });
    }
    if (expression.includes('el.focus()')) {
      if (this.failNextFocus) {
        this.failNextFocus = false;
        throw new Error('Cannot find context with specified id');
      }
      return 'ok';
    }
    if (expression.includes("querySelectorAll('button")) return 'none';
    if (expression.includes("querySelector(\"#fileupload\")")) return true;
    if (expression.includes('.commandWindowView')) return this.output;
    if (expression.includes('textarea.keyCapture')) return this.input;
    return null;
  }

  async insertText(text: string): Promise<void> {
    this.input = '>> ' + text + String.fromCharCode(10);
  }

  async typeText(text: string): Promise<void> {
    this.input = '>> ' + text + String.fromCharCode(10);
  }

  async press(key: string): Promise<void> {
    if (key === 'Escape') {
      this.input = '>> ' + String.fromCharCode(10);
      return;
    }
    if (key !== 'Enter') return;
    const command = this.input.split('\n').at(-2) ?? '';
    this.commands.push(command);
    this.input = '>> ' + String.fromCharCode(10);
    const token = /:B:','([a-z0-9]+)'/i.exec(command)?.[1] ?? 'tok';
    const begin = `<<<DSH:B:${token}>>>`;
    const end = `<<<DSH:E:${token}>>>`;
    if (command.includes("dshv_root = '/MATLAB Drive/dsh_run.m'")) {
      this.helperInstalled = true;
      this.output = `${begin}\n<<<DSH:HELPER:READY>>>\n${end}`;
      return;
    }
    if (command.includes('dshv_run_ok')) {
      if (this.failUndefinedOnce) {
        this.failUndefinedOnce = false;
        this.output = "Undefined function 'dsh_run'";
      } else if (!this.helperInstalled) {
        this.output = `${begin}\n<<<DSH:HELPER:MISSING>>>\n${end}`;
      } else {
        this.output = `${begin}\nans = 1\n[dsh_run] 完整输出已写入 demo.log（8 字符）\n${end}`;
      }
      return;
    }
    if (this.rawPayload) {
      this.output = `${begin}\n${this.rawPayload}\n${end}`;
    }
  }

  async setFileInput(_selector: string, files: string[]): Promise<number> {
    this.uploads.push([...files]);
    return files.length;
  }

  async collectContexts(): Promise<ExecutionContextDescription[]> {
    this.contextRefreshes += 1;
    const contexts = [
      { id: 10, origin: 'https://matlab.mathworks.com', auxData: { isDefault: true } },
      { id: 11, origin: 'https://matlab-1b.mathworks.com', auxData: { isDefault: true } },
    ];
    this.contexts.push(...contexts);
    return this.contexts;
  }

  close(): void {}
}

function makeSession(cdp: FakeOnlineCdp): OnlineSession {
  const page: PageTarget = {
    id: 'run-remote-cache-page',
    type: 'page',
    title: 'MATLAB',
    url: 'https://matlab.mathworks.com',
    webSocketDebuggerUrl: 'ws://fake/page',
  };
  const main: ExecutionContextDescription = {
    id: 10,
    origin: 'https://matlab.mathworks.com',
    auxData: { isDefault: true },
  };
  const ide: ExecutionContextDescription = {
    id: 11,
    origin: 'https://matlab-1b.mathworks.com',
    auxData: { isDefault: true },
  };
  return { cdp: cdp as unknown as Cdp, page, contexts: [main, ide], main, ide };
}

function options(persistWorkspace = false) {
  return { mode: 'run' as const, value: 'demo.m', timeoutMs: 10, cwd: null, quiet: true, persistWorkspace };
}

test('runRemote helper 缓存：冷缺失时补传，缓存命中不补传，运行缺定义时修复一次', async () => {
  const sessions: FakeOnlineCdp[] = [];
  const deps = {
    openSession: async () => {
      const next = sessions.shift();
      assert.ok(next);
      return makeSession(next);
    },
    readIdeUrl: async () => 'https://matlab-1b.mathworks.com/R427387d161',
    helperPath: 'fixture/dsh_run.m',
  };
  const cold = new FakeOnlineCdp();
  sessions.push(cold);
  const first = await runRemote(options(), { port: 9222, frame: 'matlab-1b' }, deps);
  assert.equal(first.kind, 'ok');
  assert.equal(cold.uploads.length, 1);
  assert.deepEqual(cold.uploads[0], ['fixture/dsh_run.m']);

  const cached = new FakeOnlineCdp({ helperInstalled: true });
  sessions.push(cached);
  const second = await runRemote(options(), { port: 9222, frame: 'matlab-1b' }, deps);
  assert.equal(second.kind, 'ok');
  assert.equal(cached.uploads.length, 0);

  const undefinedHelper = new FakeOnlineCdp({ helperInstalled: true, failUndefinedOnce: true });
  sessions.push(undefinedHelper);
  const third = await runRemote(options(), { port: 9222, frame: 'matlab-1b' }, deps);
  assert.equal(third.kind, 'ok');
  assert.equal(undefinedHelper.uploads.length, 1);
  assert.deepEqual(undefinedHelper.uploads[0], ['fixture/dsh_run.m']);
});

test('runRemote：执行上下文失效时重采集 IDE 上下文后继续输入', async () => {
  const cdp = new FakeOnlineCdp({ helperInstalled: true, failNextFocus: true });
  const result = await runRemote(options(), { port: 9222, frame: 'matlab-1b' }, {
    openSession: async () => makeSession(cdp),
    readIdeUrl: async () => 'https://matlab-1b.mathworks.com/R427387d161',
  });
  assert.equal(result.kind, 'ok');
  assert.equal(cdp.contextRefreshes, 1);
});

test('runRemote：默认隔离，persistWorkspace 单次开启传递到 helper', async () => {
  for (const [persistWorkspace, expected] of [[false, 'false'], [true, 'true']] as const) {
    const cdp = new FakeOnlineCdp({ helperInstalled: true });
    const result = await runRemote(options(persistWorkspace), { port: 9222, frame: 'matlab-1b' }, {
      openSession: async () => makeSession(cdp),
      readIdeUrl: async () => `https://matlab-1b.mathworks.com/R${persistWorkspace ? 'persist' : 'isolated'}`,
    });
    assert.equal(result.kind, 'ok');
    const runCommand = cdp.commands.find((command) => command.includes('dshv_run_ok'));
    assert.ok(runCommand);
    assert.match(runCommand, new RegExp(`, false, ${expected}\\)`));
  }
});

test('runRemote raw：上传诊断脚本后执行静态检查命令', async () => {
  const cdp = new FakeOnlineCdp({ rawPayload: '<<<DSH:CHECK:BEGIN>>>{}<<<DSH:CHECK:END>>>' });
  const result = await runRemote(
    {
      mode: 'raw',
      value: "dshv_target = 'dsh_check_a1.m'; checkcode(dshv_target, '-id')",
      uploadFiles: ['C:/temp/dsh_check_a1.m'],
      timeoutMs: 1000,
      cwd: null,
      quiet: true,
    },
    { port: 9222, frame: 'matlab-1b' },
    { openSession: async () => makeSession(cdp) },
  );
  assert.equal(result.kind, 'raw-ok');
  assert.deepEqual(cdp.uploads, [['C:/temp/dsh_check_a1.m']]);
  assert.match(result.output, /DSH:CHECK:BEGIN/);
});
