import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';

import type { Cdp } from '../src/cdp/client.js';
import type { ExecutionContextDescription, PageTarget } from '../src/cdp/types.js';
import { MatlabError } from '../src/matlab/errors.js';
import { runRemote } from '../src/matlab/run.js';
import { captureFigures } from '../src/matlab/screenshot.js';
import type { OnlineSession } from '../src/matlab/session.js';
import { readChecksum, readRemoteFile } from '../src/matlab/transfer.js';
import { sleep, toMatlabCharExpr } from '../src/utils.js';

class FakeOnlineCdp {
  readonly contexts: ExecutionContextDescription[] = [];
  readonly uploads: string[][] = [];
  readonly commands: string[] = [];
  input = '>> ' + String.fromCharCode(10);
  output = '';
  readPayload: Buffer | null = null;
  corruptReadChecksum = false;
  canvasPayload: Buffer | null = null;
  helperInstalled: boolean;
  failUndefinedOnce: boolean;
  failNextFocus: boolean;
  rawPayload: string;
  readErrorOnce: boolean;
  readDelayMs: number;
  contextRefreshes = 0;

  constructor(options: { helperInstalled?: boolean; failUndefinedOnce?: boolean; failNextFocus?: boolean; rawPayload?: string; readErrorOnce?: boolean; readDelayMs?: number } = {}) {
    this.helperInstalled = options.helperInstalled ?? false;
    this.failUndefinedOnce = options.failUndefinedOnce ?? false;
    this.failNextFocus = options.failNextFocus ?? false;
    this.rawPayload = options.rawPayload ?? '';
    this.readErrorOnce = options.readErrorOnce ?? false;
    this.readDelayMs = options.readDelayMs ?? 0;
  }

  async eval(expression: string): Promise<unknown> {
    if (expression.includes('commandWindow: !!input')) {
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
    if (this.canvasPayload && expression.includes("querySelectorAll('.figureContentPane')")) {
      return JSON.stringify([{ paneId: 'figure-4', label: 'Figure 4', visible: true, selected: true, hasCanvas: true }]);
    }
    if (this.canvasPayload && expression.includes("canvas.toDataURL('image/png')")) {
      return JSON.stringify({ found: true, data: `data:image/png;base64,${this.canvasPayload.toString('base64')}`, width: 400, height: 300 });
    }
    if (expression.includes('.commandWindowView')) {
      if (this.readDelayMs) await sleep(this.readDelayMs);
      if (this.readErrorOnce) {
        this.readErrorOnce = false;
        throw new Error('CDP WebSocket closed');
      }
      return this.output;
    }
    if (expression.includes('textarea.keyCapture')) return this.input;
    throw new Error('Unexpected JS eval in FakeOnlineCdp: ' + expression);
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
    const pwdToken = /:PWD:',\s*'([a-z0-9]+)'/.exec(command)?.[1];
    if (pwdToken) {
      // Deliberately keep an old PWD line in the window to prove the new unique
      // marker parser ignores stale terminal text.
      this.output = `${command}\nPWD=</stale/old/path>\n<<<DSH:PWD:${pwdToken}>>>/MATLAB Drive/new<<<DSH:PWDEND:${pwdToken}>>>`;
      return;
    }
    const token = /:B:','([a-z0-9]+)'/i.exec(command)?.[1] ?? 'tok';
    const begin = `<<<DSH:B:${token}>>>`;
    const end = `<<<DSH:E:${token}>>>`;
    const readToken = /dsh_readfile_\w+\(.*?, '([a-z0-9]+)', 480, 0\.\d+, \d+\)/.exec(command)?.[1];
    if (readToken && this.readPayload) {
      const prefix = `[DSH:RD:${readToken}`;
      const data = this.readPayload;
      this.output = [
        `${prefix}:0001:${data.length}]${data.toString('base64')}`,
        `${prefix}:total]${data.length}:${readChecksum(data) + Number(this.corruptReadChecksum)}`,
        `${prefix}:end]`,
      ].join('\n');
      return;
    }
    if (command.includes('exportgraphics(')) {
      this.output = `${begin}\n<<<DSH:HIGHRES:2:1>>>\n${end}`;
      return;
    }
    if (command.includes("delete('/MATLAB Drive/dsh_highres_")) {
      this.output = `${begin}\n${end}`;
      return;
    }
    if (command.includes('dshv_alias_found_')) {
      this.output = `${begin}\n${end}`;
      return;
    }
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

  async send(_method: string, _params?: object): Promise<unknown> {
    return {};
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

test('runRemote：Unicode 上传使用 ASCII 别名，恢复原名，并按配置清理 Drive 别名', async (t) => {
  const sourceDir = await mkdtemp(join(tmpdir(), 'dsh-unicode-input-'));
  t.after(() => rm(sourceDir, { recursive: true, force: true }));
  const scriptPath = join(sourceDir, '主脚本.m');
  const dataPath = join(sourceDir, '结果😀.csv');
  await writeFile(scriptPath, 'disp(1)', 'utf8');
  await writeFile(dataPath, 'a,b', 'utf8');
  for (const cleanupTempScripts of [undefined, false]) {
    const cdp = new FakeOnlineCdp({ helperInstalled: true });
    const result = await runRemote({
      mode: 'file', value: scriptPath, uploadFiles: [dataPath], timeoutMs: 1000,
      cwd: '/MATLAB Drive/实验', quiet: true, cleanupTempScripts,
    }, { port: 9222, frame: 'matlab-1b' }, {
      openSession: async () => makeSession(cdp),
      readIdeUrl: async () => 'https://matlab-1b.mathworks.com/unicode-alias-test',
    });
    assert.equal(result.kind, 'ok');
    assert.equal(cdp.uploads.length, 1);
    const aliases = cdp.uploads[0];
    assert.deepEqual(aliases.map((path) => basename(path).replace(/dsh_alias_[a-z0-9]+_/, '')), ['0.csv', '1.m']);
    const runCommand = cdp.commands.find((command) => command.includes('dshv_run_ok'));
    assert.ok(runCommand);
    assert.match(runCommand, /^[\x20-\x7e]+$/);
    assert.ok(runCommand.includes('copyfile(fullfile(dshv_upload_dir'), '从上传目录复制原始字节');
    assert.ok(runCommand.includes('fullfile(dshv_alias_run_dir, char(['), '在运行目录恢复 Unicode 文件名');
    const cleanupPaths = aliases.flatMap((path) => [
      `fullfile(dshv_upload_dir, '${basename(path)}')`,
      `fullfile(dshv_alias_run_dir, '${basename(path)}')`,
    ]);
    assert.ok(runCommand.includes(`{${cleanupTempScripts === false ? '' : cleanupPaths.join(', ')}}, dshv_orig_pwd)`));
    await Promise.all(aliases.map((path) => assert.rejects(() => access(path))));
  }
  assert.equal(await readFile(scriptPath, 'utf8'), 'disp(1)');
});

test('readRemoteFile：fake CDP 回读 Unicode 路径、保留本地文件名并校验字节', async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), 'dsh-unicode-read-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const cdp = new FakeOnlineCdp();
  cdp.readPayload = Buffer.from('a,b\n1,2\n');
  const remotePath = '/MATLAB Drive/实验/结果😀.csv';
  const result = await readRemoteFile({ remotePath, outDir }, {
    openSession: async () => makeSession(cdp),
    helperTemplate: 'matlab/dsh_readfile.m',
  });
  assert.equal(basename(result.savedPath), '结果😀.csv');
  assert.deepEqual(await readFile(result.savedPath), cdp.readPayload);
  assert.ok(cdp.commands[0].includes(toMatlabCharExpr(remotePath)));
  assert.match(cdp.commands[0], /^[\x20-\x7e]+$/);
  assert.match(cdp.commands[1], /delete\(dshv_rd_p\)/);
  await assert.rejects(() => access(cdp.uploads[0][0]));
});

test('readRemoteFile：三次校验失败后，在关闭 CDP 前清理一次性 helper', async () => {
  let commandsBeforeClose = 0;
  const cdp = new class extends FakeOnlineCdp {
    override close(): void {
      commandsBeforeClose = this.commands.length;
    }
  }();
  cdp.readPayload = Buffer.from('corrupt checksum');
  cdp.corruptReadChecksum = true;
  await assert.rejects(() => readRemoteFile({ remotePath: 'report.csv' }, {
    openSession: async () => makeSession(cdp),
    helperTemplate: 'matlab/dsh_readfile.m',
  }), (error: unknown) => error instanceof MatlabError && error.code === 'read-failed');
  const helperName = basename(cdp.uploads[0][0], '.m');
  assert.equal(cdp.uploads.length, 1);
  assert.equal(commandsBeforeClose, 4);
  assert.ok(cdp.commands.slice(0, 3).every((command) => command.includes(`${helperName}('report.csv',`)));
  assert.ok(cdp.commands[3].includes(`dshv_rd_p = which('${helperName}')`));
  assert.match(cdp.commands[3], /delete\(dshv_rd_p\)/);
});

test('captureFigures：fake CDP 覆盖默认 canvas 与 dpi 单独开启高分导出', async (t) => {
  const outDir = await mkdtemp(join(tmpdir(), 'dsh-screenshot-test-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const cdp = new FakeOnlineCdp();
  const openSession = async () => makeSession(cdp);
  cdp.canvasPayload = Buffer.alloc(400, 1);
  const canvas = await captureFigures({ outDir }, { openSession });
  assert.deepEqual(await readFile(canvas.figures[0].path), cdp.canvasPayload);
  assert.equal(canvas.figures[0].label, 'Figure 4');
  assert.equal(cdp.commands.length, 0);
  const png = Buffer.alloc(24);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(png);
  png.writeUInt32BE(1600, 16);
  png.writeUInt32BE(1200, 20);
  cdp.readPayload = png;
  const highRes = await captureFigures({ dpi: 450, figure: 2, outDir }, {
    runRemote: (options, connection) => runRemote(options, connection, { openSession }),
    readRemoteFile: (options) => readRemoteFile(options, { openSession, helperTemplate: 'matlab/dsh_readfile.m' }),
  });
  const { file, path, width, height } = highRes.figures[0];
  assert.deepEqual([width, height, highRes.total], [1600, 1200, 2]);
  assert.deepEqual(await readFile(path), png);
  assert.match(cdp.commands[0], /'Resolution', 450/);
  assert.ok(cdp.commands[1].includes(`'/MATLAB Drive/${file}'`));
  assert.ok(cdp.commands.at(-1)?.includes(`delete('/MATLAB Drive/${file}')`));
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

test('runRemote cd：唯一标记解析，忽略残留的旧 PWD 文本', async () => {
  const cdp = new FakeOnlineCdp({ helperInstalled: true });
  cdp.output = 'PWD=</stale/path>\nPWD=</another/stale/path>';
  const result = await runRemote(
    { mode: 'cd', value: '/MATLAB Drive/work', timeoutMs: 1000, cwd: null, quiet: true },
    { port: 9222, frame: 'matlab-1b' },
    { openSession: async () => makeSession(cdp) },
  );
  assert.deepEqual(result, { kind: 'pwd', pwd: '/MATLAB Drive/new' });
  assert.ok(!cdp.commands[0].includes('<<<DSH:PWD:'), '键入的命令里不能出现完整开始标记');
  assert.ok(!cdp.commands[0].includes('<<<DSH:PWDEND:'), '键入的命令里不能出现完整结束标记');
});

test('readRemoteFile：collectRead 遇到非上下文异常向上抛出', async () => {
  const cdp = new FakeOnlineCdp({ readErrorOnce: true });
  cdp.readPayload = Buffer.from('x');
  await assert.rejects(
    () => readRemoteFile({ remotePath: 'report.csv' }, {
      openSession: async () => makeSession(cdp),
      helperTemplate: 'matlab/dsh_readfile.m',
    }),
    /CDP WebSocket closed/,
  );
});

test('readRemoteFile：collectRead 超时预算不突破总 timeoutMs', async () => {
  const cdp = new FakeOnlineCdp();
  cdp.readPayload = Buffer.from('corrupt checksum');
  cdp.corruptReadChecksum = true;
  cdp.readDelayMs = 10;
  const started = Date.now();
  await assert.rejects(
    () => readRemoteFile({ remotePath: 'report.csv', timeoutMs: 200 }, {
      openSession: async () => makeSession(cdp),
      helperTemplate: 'matlab/dsh_readfile.m',
    }),
    (error: unknown) => error instanceof MatlabError && error.code === 'read-failed',
  );
  assert.ok(Date.now() - started < 3000, `超时预算被突破：${Date.now() - started}ms`);
});
