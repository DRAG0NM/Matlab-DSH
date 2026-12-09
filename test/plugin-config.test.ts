import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { apply, Config } from '../src/plugin.js';
import type { PluginDeps } from '../src/plugin.js';
import type { ResolvedBackend } from '../src/matlab/backend.js';
import {
  captureLocalFigures as realCaptureLocalFigures,
  readLocalFile as realReadLocalFile,
  runLocal as realRunLocal,
  type LocalEngine,
  type LocalRunOptions,
  type LocalRunResult,
} from '../src/matlab/local.js';
import type { SessionStatus } from '../src/matlab/status.js';

interface Registered {
  name: string;
  description: string;
  parameters: { properties?: Record<string, unknown> };
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
  output: {
    render: (args: unknown, value: unknown) => Array<{ type: string; text?: string }>;
  };
}

const ENGINE: LocalEngine = { kind: 'matlab', executable: 'C:\\MATLAB\\bin\\matlab.exe', source: 'explicit' };

/** 用假 ctx 调 apply()，收集注册的工具定义（不启动 DSH）。 */
function registerTools(config: Record<string, unknown>, deps: PluginDeps = {}): Map<string, Registered> {
  const tools = new Map<string, Registered>();
  const fakeCtx = {
    tools: {
      register(definition: Registered) {
        tools.set(definition.name, definition);
        return () => {};
      },
    },
    get() {
      return undefined;
    },
  };
  apply(fakeCtx as never, { cdpPort: 9222, frame: 'matlab-1b', timeoutSeconds: 120, ...config } as never, deps);
  return tools;
}

function paramKeys(tool: Registered): string[] {
  return Object.keys(tool.parameters.properties ?? {}).sort();
}

function result(overrides: Partial<LocalRunResult> = {}): LocalRunResult {
  return {
    output: 'ans = 2',
    fullChars: 6,
    logPath: 'C:\\tmp\\dsh-local-x\\artifacts\\output.log',
    workDir: 'C:\\tmp\\dsh-local-x',
    artifactsDir: 'C:\\tmp\\dsh-local-x\\artifacts',
    figures: [],
    notes: [],
    engine: ENGINE,
    ...overrides,
  };
}

test('Config：backends 默认值与可选枚举', () => {
  const config = Config();
  assert.equal(config.backend, 'auto');
  assert.equal(config.localEngine, 'auto');
  assert.equal(config.localExecutable, '');
  assert.equal(config.cleanupTempScripts, true, '一次性脚本清理默认开启');
  assert.equal(config.persistWorkspace, false, 'local 工作区持久化默认关闭');
  assert.equal(Config({ cleanupTempScripts: false }).cleanupTempScripts, false);
  assert.equal(Config({ persistWorkspace: true }).persistWorkspace, true);
  assert.equal(Config({ backend: 'local' }).backend, 'local');
  assert.equal(Config({ backend: 'online' }).backend, 'online');
  assert.equal(Config({ localEngine: 'octave' }).localEngine, 'octave');
  assert.equal(Config({ localExecutable: '/usr/bin/octave-cli' }).localExecutable, '/usr/bin/octave-cli');
});

test('apply()：旧调用只传 cdpPort/frame/timeoutSeconds 仍注册新工具并保持既有参数', () => {
  const tools = registerTools({});
  assert.deepEqual([...tools.keys()].sort(), [
    'matlab_check_code',
    'matlab_read_file',
    'matlab_run',
    'matlab_screenshot',
    'matlab_session_status',
    'matlab_upload_and_run',
    'matlab_workspace',
  ]);
  assert.deepEqual(paramKeys(tools.get('matlab_run')!), ['code', 'persistWorkspace', 'timeoutSeconds']);
  assert.deepEqual(paramKeys(tools.get('matlab_upload_and_run')!), ['cwd', 'files', 'main', 'persistWorkspace', 'timeoutSeconds']);
  assert.deepEqual(paramKeys(tools.get('matlab_screenshot')!), ['dpi', 'figure', 'highRes']);
  assert.deepEqual(paramKeys(tools.get('matlab_read_file')!), ['path', 'timeoutSeconds']);
  assert.deepEqual(paramKeys(tools.get('matlab_check_code')!), ['code', 'path', 'timeoutSeconds']);
  assert.deepEqual(paramKeys(tools.get('matlab_workspace')!), ['timeoutSeconds']);
  assert.deepEqual(paramKeys(tools.get('matlab_session_status')!), ['deep']);
});

test('apply()：旧调用注册的工具可直接执行（离线校验路径）', async () => {
  const tools = registerTools({});
  await assert.rejects(
    () => tools.get('matlab_upload_and_run')!.execute({ main: 'no-such-script.m' }, {}),
    /\[upload-failed\].*本地脚本不存在/,
  );
});

test('matlab_run：local 后端走 runLocal，结果使用本地 logPath 提示', async () => {
  const calls: LocalRunOptions[] = [];
  const fakeRun = (async (options: LocalRunOptions) => {
    calls.push(options);
    return result({
      output: '[dsh_run] 已省略前面 5 字符\n末尾输出',
      fullChars: 20005,
      notes: ['本地引擎退出码 3（仍以 output.log 为正文）。'],
    });
  }) as typeof realRunLocal;
  const tools = registerTools({ backend: 'local' }, {
    resolveBackend: async (): Promise<ResolvedBackend> => ({ kind: 'local', engine: ENGINE }),
    runLocal: fakeRun,
  });
  const text = (await tools.get('matlab_run')!.execute({ code: 'disp(2)' }, {})) as string;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mode, 'code');
  assert.equal(calls[0].engine, ENGINE);
  assert.equal(calls[0].persistWorkspace, false);
  assert.match(text, /已写入本地文件 C:\\tmp\\dsh-local-x\\artifacts\\output\.log/);
  assert.match(text, /完整 20005 字符/);
  assert.match(text, /注意：本地引擎退出码 3/);
  assert.ok(!text.includes('MATLAB Drive'));
});

test('matlab_run：单次 persistWorkspace 覆盖插件默认值', async () => {
  const calls: LocalRunOptions[] = [];
  const fakeRun = (async (options: LocalRunOptions) => {
    calls.push(options);
    return result();
  }) as typeof realRunLocal;
  const tools = registerTools({ backend: 'local', persistWorkspace: false }, {
    resolveBackend: async (): Promise<ResolvedBackend> => ({ kind: 'local', engine: ENGINE }),
    runLocal: fakeRun,
  });
  await tools.get('matlab_run')!.execute({ code: 'a = 1' }, {});
  await tools.get('matlab_run')!.execute({ code: 'b = 2', persistWorkspace: true }, {});
  assert.equal(calls[0].persistWorkspace, false);
  assert.equal(calls[1].persistWorkspace, true);
});

test('matlab_upload_and_run：local 后端跳过纯 ASCII 校验', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-plugin-local-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, '实验.m');
  const data = join(dir, '数据.csv');
  await writeFile(script, 'disp(1)', 'utf8');
  await writeFile(data, 'a,b\n', 'utf8');

  const calls: LocalRunOptions[] = [];
  const fakeRun = (async (options: LocalRunOptions) => {
    calls.push(options);
    return result({ output: 'SUM=10', fullChars: 6 });
  }) as typeof realRunLocal;
  const tools = registerTools({ backend: 'local', persistWorkspace: true }, {
    resolveBackend: async (): Promise<ResolvedBackend> => ({ kind: 'local', engine: ENGINE }),
    runLocal: fakeRun,
  });
  const text = await tools.get('matlab_upload_and_run')!.execute({ main: script, files: [data] }, {});
  assert.equal(text, 'SUM=10');
  assert.equal(calls[0].mode, 'file');
  assert.equal(calls[0].main, script);
  assert.deepEqual(calls[0].files, [data]);
  assert.equal(calls[0].persistWorkspace, true);
  await tools.get('matlab_upload_and_run')!.execute({ main: script, files: [data], persistWorkspace: false }, {});
  assert.equal(calls[1].persistWorkspace, false, '单次 false 覆盖插件的 true 默认值');
});

test('matlab_screenshot：local 后端读上一次运行的图窗清单', async () => {
  const fakeCapture = (async () => ({
    figures: [
      { label: 'Figure 1', file: 'fig_1.png', path: 'C:\\tmp\\run\\artifacts\\fig_1.png', bytes: 12, width: 80, height: 60 },
    ],
    total: 1,
    note: '',
  })) as typeof realCaptureLocalFigures;
  const tools = registerTools({ backend: 'local' }, {
    resolveBackend: async (): Promise<ResolvedBackend> => ({ kind: 'local', engine: ENGINE }),
    captureLocalFigures: fakeCapture,
  });
  const value = (await tools.get('matlab_screenshot')!.execute({}, {})) as {
    count: number;
    total: number;
    files: Array<{ label: string; name: string; width: number }>;
    images: unknown[];
    note: string;
  };
  assert.equal(value.count, 1);
  assert.equal(value.total, 1);
  assert.equal(value.files[0].name, 'fig_1.png');
  assert.equal(value.files[0].width, 80);
  assert.deepEqual(value.images, []);
  assert.match(value.note, /模型路由不支持图像输入/);
});

test('matlab_read_file：local 后端直接读本地文件并复用文本逻辑', async () => {
  const fakeRead = (async () => ({
    data: Buffer.from('a,b\n1,2\n', 'utf8'),
    attempts: 1,
    savedPath: 'C:\\tmp\\run\\out.csv',
  })) as typeof realReadLocalFile;
  const tools = registerTools({ backend: 'local' }, {
    resolveBackend: async (): Promise<ResolvedBackend> => ({ kind: 'local', engine: ENGINE }),
    readLocalFile: fakeRead,
  });
  const value = (await tools.get('matlab_read_file')!.execute({ path: 'out.csv' }, {})) as {
    savedPath: string;
    bytes: number;
    text: string;
  };
  assert.equal(value.savedPath, 'C:\\tmp\\run\\out.csv');
  assert.equal(value.bytes, 8);
  assert.match(value.text, /a,b/);
});

test('matlab_session_status：local 后端返回 backend/engine，并说明 auto 的选择', async () => {
  const localStatus: SessionStatus = {
    state: 'ready',
    pageTitle: '(本地引擎)',
    pageUrl: '(local)',
    frame: '',
    build: '',
    buildKnown: false,
    structures: { commandWindow: true, commandWindowView: true, liveOutput: true },
    server: null,
    notes: [],
    backend: 'local',
    engine: { kind: 'octave', executable: '/usr/bin/octave-cli', version: '9.2.0' },
    mcpServer: null,
  };
  const tools = registerTools({ backend: 'auto' }, {
    resolveBackend: async (): Promise<ResolvedBackend> => ({
      kind: 'local',
      engine: { kind: 'octave', executable: '/usr/bin/octave-cli', source: 'path' },
    }),
    probeLocalSession: (async () => localStatus) as never,
  });
  const value = (await tools.get('matlab_session_status')!.execute({}, {})) as {
    backend: string;
    engine?: { kind: string; executable: string; version?: string };
    notes: string[];
  };
  assert.equal(value.backend, 'local');
  assert.equal(value.engine?.kind, 'octave');
  assert.equal(value.engine?.version, '9.2.0');
  assert.ok(value.notes.some((note) => /auto 选择了 local/.test(note)));
});
