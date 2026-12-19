import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';

import type { Cdp } from '../src/cdp/client.js';
import { pickPage } from '../src/cdp/frames.js';
import type { ExecutionContextDescription, PageTarget, TargetInfo } from '../src/cdp/types.js';
import * as api from '../src/index.js';
import { apply } from '../src/plugin.js';
import type { PluginDeps } from '../src/plugin.js';
import type { OnlineSession } from '../src/matlab/session.js';
import { parseArgs } from '../src/matlab/run.js';
import {
  readChecksum,
  readRemoteFile,
  type ReadRemoteOptions,
} from '../src/matlab/transfer.js';

function target(overrides: Partial<TargetInfo> = {}): TargetInfo {
  return {
    id: 'page-1',
    type: 'page',
    title: 'MATLAB',
    url: 'https://matlab.mathworks.com/',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/page-1',
    ...overrides,
  };
}

test('pickPage：URL 命中 match 的非 Home 页面优先于仅标题以 MATLAB 开头的页面', () => {
  const titleOnly = target({ id: 'title-only', title: 'MATLAB R2026b', url: 'https://example.com/' });
  const urlMatch = target({ id: 'url-match', title: 'Loading...', url: 'https://matlab.mathworks.com/session' });
  // 按评分 urlMatch 只有 1 分、titleOnly 有 2 分；命中过滤必须优先选 urlMatch。
  assert.equal(pickPage([titleOnly, urlMatch]).id, 'url-match');
});

test('pickPage：所有匹配 URL 都是 MATLAB Home 时退回全量评分', () => {
  const home = target({ id: 'home', title: 'MATLAB Home', url: 'https://matlab.mathworks.com/' });
  const ide = target({ id: 'ide', title: 'MATLAB', url: 'https://example.com/' });
  assert.equal(pickPage([home, ide]).id, 'ide');
});

test('parseArgs：--timeout 合法正数换算毫秒，缺值/非正/非有限值抛错', () => {
  const parsed = parseArgs(['--code', 'disp(1)', '--timeout', '12.5']);
  assert.equal(parsed.mode, 'code');
  assert.equal(parsed.value, 'disp(1)');
  assert.equal(parsed.timeoutMs, 12500);
  assert.equal(parseArgs(['--timeout', '0.5']).timeoutMs, 500);

  for (const argv of [
    ['--timeout'],
    ['--timeout', '0'],
    ['--timeout', '-5'],
    ['--timeout', 'NaN'],
    ['--timeout', 'Infinity'],
    ['--timeout', 'abc'],
  ]) {
    assert.throws(() => parseArgs(argv), /invalid --timeout value/, `应拒绝 ${JSON.stringify(argv)}`);
  }
});

interface RegisteredTool {
  name: string;
  execute: (args: unknown, exec?: unknown) => Promise<unknown>;
}

function registerTools(config: Record<string, unknown>, deps: PluginDeps = {}): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>();
  const fakeCtx = {
    tools: {
      register(definition: RegisteredTool) {
        tools.set(definition.name, definition);
        return () => {};
      },
    },
    get() {
      return undefined;
    },
  };
  apply(fakeCtx as never, { cdpPort: 9222, frame: 'matlab-1b', ...config } as never, deps);
  return tools;
}

test('plugin timeoutSeconds：matlab_run / matlab_read_file 拒绝 0、负数、NaN、Infinity', async () => {
  const tools = registerTools({ backend: 'online' }, {
    resolveBackend: async () => ({ kind: 'online' }),
    runRemote: (async () => ({ kind: 'ok', output: 'ok', logName: null, fullChars: 2 })) as NonNullable<PluginDeps['runRemote']>,
    readRemoteFile: (async () => ({ data: Buffer.from('ok'), attempts: 1, savedPath: 'ok.txt' })) as NonNullable<PluginDeps['readRemoteFile']>,
  });
  for (const timeoutSeconds of [0, -1]) {
    await assert.rejects(
      () => tools.get('matlab_run')!.execute({ code: 'disp(1)', timeoutSeconds }, {}),
      /\[input-failed\].*timeoutSeconds 必须是大于 0 的有限数值/,
    );
    await assert.rejects(
      () => tools.get('matlab_read_file')!.execute({ path: '/MATLAB Drive/out.csv', timeoutSeconds }, {}),
      /\[input-failed\].*timeoutSeconds 必须是大于 0 的有限数值/,
    );
  }
  // defineTool 的参数 schema 会在进入 plugin.execute 前拒绝非有限 number，
  // 因而 NaN / Infinity 实际报 ToolArgsError；若未来 schema 放行，plugin 的校验会报 input-failed。
  for (const timeoutSeconds of [Number.NaN, Number.POSITIVE_INFINITY]) {
    for (const [toolName, args] of [
      ['matlab_run', { code: 'disp(1)', timeoutSeconds }],
      ['matlab_read_file', { path: '/MATLAB Drive/out.csv', timeoutSeconds }],
    ] as const) {
      await assert.rejects(
        () => tools.get(toolName)!.execute(args, {}),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          return (
            /\[input-failed\].*timeoutSeconds 必须是大于 0 的有限数值/.test(message) ||
            /invalid arguments: "timeoutSeconds" must be a finite JSON number/.test(message)
          );
        },
      );
    }
  }
});

test('plugin timeoutSeconds：matlab_read_file 继承插件配置并受 30s 下限钳制', async () => {
  const timeouts: Array<number | undefined> = [];
  const deps: PluginDeps = {
    resolveBackend: async () => ({ kind: 'online' }),
    readRemoteFile: (async (options: ReadRemoteOptions) => {
      timeouts.push(options.timeoutMs);
      return { data: Buffer.from('a,b\n'), attempts: 1, savedPath: 'C:/tmp/out.csv' };
    }) as NonNullable<PluginDeps['readRemoteFile']>,
  };

  await registerTools({ backend: 'online', timeoutSeconds: 75 }, deps)
    .get('matlab_read_file')!.execute({ path: '/MATLAB Drive/out.csv' }, {});
  await registerTools({ backend: 'online', timeoutSeconds: 10 }, deps)
    .get('matlab_read_file')!.execute({ path: '/MATLAB Drive/out.csv' }, {});
  await registerTools({ backend: 'online' }, deps)
    .get('matlab_read_file')!.execute({ path: '/MATLAB Drive/out.csv' }, {});
  assert.deepEqual(timeouts, [75000, 30000, 180000]);

  await registerTools({ backend: 'online', timeoutSeconds: 75 }, deps)
    .get('matlab_read_file')!.execute({ path: '/MATLAB Drive/out.csv', timeoutSeconds: 5 }, {});
  assert.equal(timeouts.at(-1), 30000, '显式小值仍受 30s 下限钳制');
});

class ReadFakeCdp {
  readonly contexts: ExecutionContextDescription[] = [];
  readonly uploads: string[][] = [];
  readonly commands: string[] = [];
  input = '>> \n';
  output = '';

  constructor(private readonly readPayload: Buffer) {}

  async eval(expression: string): Promise<unknown> {
    if (expression.includes('commandWindow: !!input')) {
      return JSON.stringify({ commandWindow: true, commandWindowView: true, liveOutput: true });
    }
    if (expression.includes('el.focus()')) return 'ok';
    if (expression.includes('querySelector("#fileupload")')) return true;
    if (expression.includes('.commandWindowView')) return this.output;
    if (expression.includes('textarea.keyCapture')) return this.input;
    throw new Error('Unexpected JS eval in ReadFakeCdp: ' + expression);
  }

  async insertText(text: string): Promise<void> {
    this.input = '>> ' + text + '\n';
  }

  async typeText(text: string): Promise<void> {
    this.input = '>> ' + text + '\n';
  }

  async press(key: string): Promise<void> {
    if (key === 'Escape') {
      this.input = '>> \n';
      return;
    }
    if (key !== 'Enter') return;
    const command = this.input.split('\n').at(-2) ?? '';
    this.commands.push(command);
    this.input = '>> \n';
    const readToken = /dsh_readfile_\w+\(.*?, '([a-z0-9]+)', 480, 0\.\d+, \d+\)/.exec(command)?.[1];
    if (readToken) {
      const data = this.readPayload;
      const prefix = `[DSH:RD:${readToken}`;
      this.output = [
        `${prefix}:0001:${data.length}]${data.toString('base64')}`,
        `${prefix}:total]${data.length}:${readChecksum(data)}`,
        `${prefix}:end]`,
      ].join('\n');
    }
  }

  async setFileInput(_selector: string, files: string[]): Promise<number> {
    this.uploads.push([...files]);
    return files.length;
  }

  async send(): Promise<unknown> {
    return {};
  }

  close(): void {}
}

function makeReadSession(cdp: ReadFakeCdp): OnlineSession {
  const page: PageTarget = {
    id: 'read-page',
    type: 'page',
    title: 'MATLAB',
    url: 'https://matlab.mathworks.com/',
    webSocketDebuggerUrl: 'ws://fake/read',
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

test('readRemoteFile：同 basename 已存在时生成新 savedPath，旧文件不变、新文件内容正确', async () => {
  const outDir = await mkdtemp(join(tmpdir(), 'dsh-v110-collision-'));
  try {
    const first = Buffer.from('first-content\n', 'utf8');
    const second = Buffer.from('second-content\n', 'utf8');
    const remotePath = '/MATLAB Drive/results/report.csv';
    const read = (payload: Buffer) => {
      const cdp = new ReadFakeCdp(payload);
      return readRemoteFile({ remotePath, outDir, timeoutMs: 5000 }, {
        openSession: async () => makeReadSession(cdp),
        helperTemplate: 'matlab/dsh_readfile.m',
      });
    };

    const one = await read(first);
    assert.equal(one.savedPath, join(outDir, 'report.csv'));
    assert.deepEqual(one.data, first);
    assert.equal(await readFile(one.savedPath, 'utf8'), first.toString('utf8'));

    const two = await read(second);
    assert.notEqual(two.savedPath, one.savedPath);
    assert.match(basename(two.savedPath), /^report-[a-z0-9]+\.csv$/);
    assert.equal(await readFile(one.savedPath, 'utf8'), first.toString('utf8'), '旧文件内容不应被覆盖');
    assert.deepEqual(two.data, second);
    assert.equal(await readFile(two.savedPath, 'utf8'), second.toString('utf8'), '新文件应写入正确内容');
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test('src/index.ts 导出关键 API 均为 function', () => {
  const names = [
    'Cdp',
    'pickPage',
    'runRemote',
    'readRemoteFile',
    'runLocal',
    'resolveBackend',
    'captureFigures',
    'downloadRemoteFile',
    'enterFolder',
    'parseMrunArgs',
    'MatlabError',
  ];
  for (const name of names) {
    assert.equal(typeof (api as Record<string, unknown>)[name], 'function', `${name} 应为 function 导出`);
  }
});
