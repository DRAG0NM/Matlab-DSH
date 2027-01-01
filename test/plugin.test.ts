import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Context } from '@deepseek-ai/cordis';
import type { ToolCallId } from '@deepseek-ai/dsh-llm';
import { TOOL_ABORTED, ToolsService, type ToolRegistry } from '@deepseek-ai/dsh-tools';

import { apply, Config, formatRunOutcome, inject, name, sanitizeOutput } from '../src/plugin.js';
import type { PluginDeps } from '../src/plugin.js';
import { CHECK_FILE_MARKER, WORKSPACE_FILE_MARKER } from '../src/matlab/check.js';
import type { RunOptions } from '../src/matlab/run.js';
import type { LocalRunOptions } from '../src/matlab/local.js';

interface Registered {
  name: string;
  description: string;
  parameters: { properties?: Record<string, unknown> };
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
  output: {
    render: (args: unknown, value: unknown) => Array<{ type: string; text?: string }>;
  };
}

/** 参数名（defineTool 会把参数规格编译成 JSON Schema）。 */
function paramKeys(tool: Registered): string[] {
  return Object.keys(tool.parameters.properties ?? {}).sort();
}

/** 用假 ctx 调 apply()，收集注册的工具定义（与 scripts/e2e.mjs 同一套路，不启动 DSH）。 */
function registerTools(config: Record<string, unknown> = {}, deps: PluginDeps = {}): Map<string, Registered> {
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

test('插件元信息：名字与注入的服务', () => {
  assert.equal(name, '@drag0nm/matlab-dsh');
  assert.deepEqual(inject, ['tools']);
});

test('Config：默认值与文档一致', () => {
  assert.deepEqual(Config(), {
    backend: 'auto',
    localEngine: 'auto',
    localExecutable: '',
    cleanupTempScripts: true,
    persistWorkspace: false,
    cdpPort: 9222,
    frame: 'matlab-1b',
    timeoutSeconds: 180,
  });
  assert.equal(Config({ cdpPort: 9333 }).cdpPort, 9333);
  assert.equal(Config({ backend: 'local' }).backend, 'local');
});

test('apply()：注册七个工具，名称稳定', () => {
  const tools = registerTools();
  assert.deepEqual([...tools.keys()].sort(), [
    'matlab_check_code',
    'matlab_read_file',
    'matlab_run',
    'matlab_screenshot',
    'matlab_session_status',
    'matlab_upload_and_run',
    'matlab_workspace',
  ]);
});

test('matlab_run：参数与文本渲染', () => {
  const tool = registerTools().get('matlab_run');
  assert.ok(tool);
  assert.deepEqual(paramKeys(tool), ['code', 'persistWorkspace', 'timeoutSeconds']);
  assert.deepEqual(tool.output.render({ code: 'disp(1)' }, '2'), [{ type: 'text', text: '2' }]);
});

test('matlab_check_code：要求 code/path 恰好一个，并渲染静态诊断', async () => {
  const tools = registerTools();
  const tool = tools.get('matlab_check_code')!;
  await assert.rejects(() => tool.execute({}, {}), /code 与 path 必须且只能传一个/);
  await assert.rejects(() => tool.execute({ code: 'x', path: 'x.m' }, {}), /code 与 path 必须且只能传一个/);
  const blocks = tool.output.render({}, {
    count: 1,
    issues: [{ line: 4, column: 2, id: 'INUSD', severity: 'warning', message: '变量未使用' }],
    summary: '1 条静态诊断',
    backend: 'local',
    notes: [],
  });
  assert.match(blocks[0].text!, /第 4 行，第 2 列 \[INUSD\] 变量未使用/);
});

test('matlab_workspace：只渲染元数据行', () => {
  const tool = registerTools().get('matlab_workspace')!;
  const blocks = tool.output.render({}, {
    count: 1,
    totalBytes: 64,
    backend: 'online',
    variables: [{ name: 'x', size: [4, 2], class: 'double', bytes: 64 }],
    notes: [],
  });
  assert.match(blocks[0].text!, /x \| 4x2 \| double \| 64/);
  assert.ok(!blocks[0].text!.includes('1 2 3'));
});

test('matlab_check_code：Online code 上传临时脚本后只调用 checkcode 并清理本地临时文件', async () => {
  let uploadedPath = '';
  let receivedScript = '';
  const payload = `{"ok":true,"issues":[],"count":0,"summary":"没有静态诊断告警。","backend":"online","notes":[]}`;
  const fakeRemote = (async (options: RunOptions) => {
    assert.equal(options.mode, 'raw');
    if (options.uploadFiles?.length) uploadedPath = options.uploadFiles[0];
    if (options.uploadFiles?.length) receivedScript = options.value!;
    return { kind: 'raw-ok' as const, output: `<<<DSH:CHECK:BEGIN>>>${CHECK_FILE_MARKER}dsh_check_result_ab123.json<<<DSH:CHECK:END>>>` };
  }) as NonNullable<PluginDeps['runRemote']>;
  const tools = registerTools({ backend: 'online' }, {
    resolveBackend: async () => ({ kind: 'online' }),
    runRemote: fakeRemote,
    readRemoteFile: (async () => ({ data: Buffer.from(payload), savedPath: '', remotePath: '', attempts: 1 })) as NonNullable<PluginDeps['readRemoteFile']>,
  });
  const value = await tools.get('matlab_check_code')!.execute({ code: 'disp(1)' }, {}) as { count: number; issues: unknown[] };
  assert.equal(value.count, 0);
  assert.deepEqual(value.issues, []);
    assert.ok(receivedScript.includes('checkcode(dshv_target'));
  assert.ok(!receivedScript.includes('run(dshv_target'));
  await assert.rejects(() => import('node:fs/promises').then(({ access }) => access(uploadedPath)));
});

test('matlab_workspace：local 默认无状态，持久化开启时解析 MAT 清单', async () => {
  const defaultTool = registerTools({ backend: 'local' }, {
    resolveBackend: async () => ({ kind: 'local', engine: { kind: 'matlab', executable: 'matlab', source: 'explicit' } }),
  }).get('matlab_workspace')!;
  const empty = await defaultTool.execute({}, {}) as { count: number; notes: string[] };
  assert.equal(empty.count, 0);
  assert.match(empty.notes[0], /persistWorkspace: true/);

  const dir = await mkdtemp(join(tmpdir(), 'dsh-workspace-tool-'));
  const snapshot = join(dir, 'workspace.mat');
  const runDir = join(dir, 'run');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(runDir, { recursive: true }));
  await writeFile(snapshot, 'fake snapshot', 'utf8');
  try {
    let receivedScript = '';
    const payload = `{"count":1,"totalBytes":64,"variables":[{"name":"x","size":[4,2],"class":"double","bytes":64}],"backend":"local","notes":[]}`;
    const fakeRun = (async (options: LocalRunOptions) => {
      receivedScript = options.code ?? '';
      await writeFile(join(runDir, 'dsh_workspace_result.json'), payload, 'utf8');
      return {
        output: payload,
        fullChars: payload.length,
        logPath: '',
        workDir: runDir,
        artifactsDir: '',
        figures: [],
        notes: [],
        engine: { kind: 'matlab', executable: 'matlab', source: 'explicit' },
      };
    }) as NonNullable<PluginDeps['runLocal']>;
    const tool = registerTools({ backend: 'local', persistWorkspace: true }, {
      resolveBackend: async () => ({ kind: 'local', engine: { kind: 'matlab', executable: 'matlab', source: 'explicit' } }),
      workspaceSnapshotPath: () => snapshot,
      runLocal: fakeRun,
    }).get('matlab_workspace')!;
    const result = await tool.execute({}, {}) as { count: number; variables: Array<{ name: string; bytes: number }> };
    assert.equal(result.count, 1);
    assert.deepEqual(result.variables.map(({ name, bytes }) => [name, bytes]), [['x', 64]]);
    assert.ok(receivedScript.includes("whos('-file'"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('matlab_session_status：渲染不依赖界面的结构描述', () => {
  const tool = registerTools().get('matlab_session_status');
  assert.ok(tool);
  assert.deepEqual(paramKeys(tool), ['deep']);
  const blocks = tool.output.render(
    {},
    {
      state: 'ready',
      pageTitle: 'MATLAB',
      pageUrl: 'https://matlab.mathworks.com/',
      frame: 'matlab-1b',
      build: 'R427387d161',
      buildKnown: true,
      structures: { commandWindow: true, commandWindowView: true, liveOutput: true },
      notes: [],
    },
  );
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, 'text');
  assert.match(blocks[0].text ?? '', /状态：就绪/);
  assert.match(blocks[0].text ?? '', /R427387d161（已验证）/);
});

test('matlab_upload_and_run：参数、渲染与本地校验错误', async () => {
  const tool = registerTools().get('matlab_upload_and_run');
  assert.ok(tool);
  assert.deepEqual(paramKeys(tool), ['cwd', 'files', 'main', 'persistWorkspace', 'timeoutSeconds']);
  assert.deepEqual(tool.output.render({ main: 'demo.m' }, 'SUM=10'), [{ type: 'text', text: 'SUM=10' }]);

  // 本地校验在连浏览器之前完成，因此可以离线测试错误路径。
  await assert.rejects(() => tool.execute({ main: 'no-such-script.m' }, {}), /\[upload-failed\].*本地脚本不存在/);
  await assert.rejects(() => tool.execute({ main: 'README.md' }, {}), /\[upload-failed\].*必须是 \.m 脚本/);
});

test('matlab_upload_and_run：Online Unicode file names and cwd are accepted', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-plugin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const nonAsciiScript = join(dir, '实验.m');
  await writeFile(nonAsciiScript, 'disp(1)', 'utf8');
  const nonAsciiData = join(dir, '数据.csv');
  await writeFile(nonAsciiData, 'a,b', 'utf8');
  const received: RunOptions[] = [];
  const tools = registerTools({ backend: 'online' }, {
    resolveBackend: async () => ({ kind: 'online' }),
    runRemote: (async (options: RunOptions) => {
      received.push(options);
      return { kind: 'ok', output: 'done', logName: null, fullChars: 4 };
    }) as NonNullable<PluginDeps['runRemote']>,
  });
  const tool = tools.get('matlab_upload_and_run')!;
  assert.equal(await tool.execute({ main: nonAsciiScript, files: [nonAsciiData], cwd: '/MATLAB Drive/实验1' }, {}), 'done');
  assert.deepEqual(received[0].uploadFiles, [nonAsciiData]);
  assert.equal(received[0].cwd, '/MATLAB Drive/实验1');
});

test('sanitizeOutput：过滤 [dsh_run] 元数据并清理中英文 link 噪声', () => {
  const raw = [
    '[dsh_run] 已省略前面 12 字符',
    '[dsh_run] 完整输出已写入 demo.log（5321 字符）',
    'Error: link file: demo.m line 2 out of link',
    '出错 link 文件: demo.m 行: 2 out of link',
    '正常输出',
  ].join('\n');
  const text = sanitizeOutput(raw);
  assert.ok(!text.includes('[dsh_run]'), '元数据行不应混进正文');
  assert.match(text, /Error: file demo\.m line 2/);
  assert.ok(!/link file:/i.test(text), '英文 link 噪声应被清掉');
  assert.ok(!/out of link/i.test(text), 'out of link 噪声应被清掉');
  assert.match(text, /出错 文件 demo\.m 行: 2/);
  assert.match(text, /正常输出/);
});

test('formatRunOutcome：有省略标记时提示已省略字符与完整输出回读方式', () => {
  const output = [
    'ans =',
    ' 3',
    '[dsh_run] 完整输出已写入 demo.log（5321 字符，已省略前面 1234 字符）',
  ].join('\n');
  const text = formatRunOutcome({ kind: 'ok', output, logName: 'demo.log', fullChars: 5321 }, 1000);
  assert.match(text, /ans =\n 3/);
  assert.match(text, /已省略前面 1234 字符/);
  assert.match(text, /完整 5321 字符已写入 MATLAB Drive 的 demo\.log/);
  assert.match(text, /matlab_read_file/);
  assert.ok(!text.includes('[dsh_run]'), '元数据行由 sanitizeOutput 过滤');
});

test('formatRunOutcome：没有省略标记的短输出不再按 fullChars 启发式误报截断', () => {
  // 旧实现用 fullChars > text.length + 120 判断，短输出 + 大 .log 会误报。
  const text = formatRunOutcome({ kind: 'ok', output: 'ans = 2', logName: 'demo.log', fullChars: 5321 }, 1000);
  assert.equal(text, 'ans = 2');
  assert.ok(!text.includes('已截断') && !text.includes('已省略'));
});

test('formatRunOutcome：raw 模式没有省略标记时原样返回正文', () => {
  const text = formatRunOutcome({ kind: 'raw-ok', output: 'PWD=</MATLAB Drive>' }, 1000);
  assert.equal(text, 'PWD=</MATLAB Drive>');
});

test('matlab_read_file：参数与「路径 + 内容」渲染', () => {
  const tool = registerTools().get('matlab_read_file');
  assert.ok(tool);
  assert.deepEqual(paramKeys(tool), ['path', 'timeoutSeconds']);
  const blocks = tool.output.render(
    { path: '/MATLAB Drive/out.csv' },
    {
      savedPath: 'C:\\artifacts\\out.csv',
      remotePath: '/MATLAB Drive/out.csv',
      bytes: 12,
      text: 'a,b\n1,2\n',
      note: '',
    },
  );
  assert.equal(blocks[0].type, 'text');
  assert.match(blocks[0].text ?? '', /已回读 \/MATLAB Drive\/out\.csv/);
  assert.match(blocks[0].text ?? '', /--- 文件内容 ---/);
  assert.match(blocks[0].text ?? '', /a,b/);
});

test('matlab_read_file：Online Unicode 路径保留原始本地文件名', async () => {
  let requestedPath = '';
  const tools = registerTools({ backend: 'online' }, {
    resolveBackend: async () => ({ kind: 'online' }),
    readRemoteFile: (async (options) => {
      requestedPath = options.remotePath;
      return { data: Buffer.from('a,b\n1,2\n'), attempts: 1, savedPath: 'C:/shots/结果.csv' };
    }) as NonNullable<PluginDeps['readRemoteFile']>,
  });
  const value = await tools.get('matlab_read_file')!.execute({ path: '/MATLAB Drive/实验/结果.csv' }, {}) as { remotePath: string; savedPath: string; text: string };
  assert.equal(requestedPath, '/MATLAB Drive/实验/结果.csv');
  assert.equal(value.remotePath, '/MATLAB Drive/实验/结果.csv');
  assert.equal(value.savedPath, 'C:/shots/结果.csv');
  assert.equal(value.text, 'a,b\n1,2\n');
});

test('matlab_screenshot：文本 + 图片块渲染，保留 figure 并增加分辨率参数', () => {
  const tool = registerTools().get('matlab_screenshot');
  assert.ok(tool);
  assert.deepEqual(paramKeys(tool), ['dpi', 'figure', 'highRes']);
  const blocks = tool.output.render(
    {},
    {
      count: 1,
      total: 1,
      files: [
        { label: 'Figure 1', path: 'C:\\shots\\a.png', name: 'a.png', bytes: 100, width: 770, height: 800 },
      ],
      images: [],
      note: '',
    },
  );
  assert.equal(blocks[0].type, 'text');
  assert.match(blocks[0].text ?? '', /Figure 1/);
  assert.equal(blocks.length, 1, '没有附件时只有文本块');
});

test('matlab_screenshot：dpi 范围校验在连接后端前完成', async () => {
  const tool = registerTools().get('matlab_screenshot')!;
  await assert.rejects(() => tool.execute({ dpi: 700 }, {}), /dpi 必须在 72 到 600 之间/);
});

test('formatRunOutcome：timeout / raw-timeout 抛 busy-timeout，缺 helper 的 timeout 抛 upload-failed', () => {
  for (const kind of ['timeout', 'raw-timeout'] as const) {
    assert.throws(
      () => formatRunOutcome({ kind, output: '普通超时输出' }, 1500),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: string }).code === 'busy-timeout' &&
        /没有返回结果/.test(error.message),
    );
  }
  assert.throws(
    () => formatRunOutcome({ kind: 'timeout', output: "函数或变量 'dsh_run' 无法识别。" }, 1500),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === 'upload-failed' &&
      /dsh_run/.test(error.message),
  );
  assert.throws(
    () => formatRunOutcome({ kind: 'timeout', output: '<<<DSH:HELPER:MISSING>>>' }, 1500),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'upload-failed',
  );
  // 只有 kind=timeout 会检查 looksLikeMissingHelper；raw-timeout 仍按普通超时处理。
  assert.throws(
    () => formatRunOutcome({ kind: 'raw-timeout', output: "函数或变量 'dsh_run' 无法识别。" }, 1500),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'busy-timeout',
  );
});

function registerToolsWithServices(
  config: Record<string, unknown>,
  deps: PluginDeps,
  services: Record<string, unknown>,
): Map<string, Registered> {
  const tools = new Map<string, Registered>();
  const fakeCtx = {
    tools: {
      register(definition: Registered) {
        tools.set(definition.name, definition);
        return () => {};
      },
    },
    get(key: string) {
      return services[key];
    },
  };
  apply(fakeCtx as never, { cdpPort: 9222, frame: 'matlab-1b', timeoutSeconds: 120, ...config } as never, deps);
  return tools;
}

test('matlab_screenshot：支持图像的路由附加多图，saveImage 单图失败降级为 note', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-screenshot-attach-'));
  try {
    const pngA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const pngB = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
    const pathA = join(dir, 'fig_1.png');
    const pathB = join(dir, 'fig_2.png');
    await writeFile(pathA, pngA);
    await writeFile(pathB, pngB);
    const figures = [
      { label: 'Figure 1', file: 'fig_1.png', path: pathA, bytes: pngA.length, width: 80, height: 60 },
      { label: 'Figure 2', file: 'fig_2.png', path: pathB, bytes: pngB.length, width: 100, height: 120 },
    ];
    const saved: Array<{ data: Uint8Array; mediaType: string; name: string }> = [];
    let failSecond = false;
    const controller = new AbortController();
    let cancelAfterSave = false;
    const attachments = {
      async saveImage(input: { data: Uint8Array; mediaType: string; name: string }) {
        saved.push(input);
        if (cancelAfterSave) controller.abort(new Error('turn cancelled'));
        if (failSecond && input.name === 'fig_2.png') throw new Error('附件存储空间不足');
        return {
          attachmentId: `att-${input.name}`,
          mediaType: 'image/png',
          bytes: input.data.length,
          width: input.name === 'fig_1.png' ? 80 : 100,
          height: input.name === 'fig_1.png' ? 60 : 120,
        };
      },
    };
    const modelRequests: Array<[string, string]> = [];
    const llm = {
      async resolveModelInfo(provider: string, model: string) {
        modelRequests.push([provider, model]);
        return { inputModalities: ['text', 'image'] };
      },
    };
    const tool = registerToolsWithServices(
      { backend: 'online' },
      {
        resolveBackend: async () => ({ kind: 'online' }),
        captureFigures: (async () => ({ figures, total: 2, note: '' })) as NonNullable<PluginDeps['captureFigures']>,
      },
      { llm, attachments },
    ).get('matlab_screenshot')!;
    const exec = {
      agent: {
        session: { requestHeader: () => ({ config: { provider: 'test-provider', model: 'test-model' } }) },
        options: { provider: 'fallback-provider', model: 'fallback-model' },
      },
    };

    const ok = (await tool.execute({}, exec)) as {
      count: number;
      total: number;
      images: Array<{ attachmentId: string; mediaType: string; bytes: number; width: number; height: number }>;
      note: string;
    };
    assert.equal(ok.count, 2);
    assert.equal(ok.total, 2);
    assert.equal(ok.note, '');
    assert.deepEqual(modelRequests, [['test-provider', 'test-model']]);
    assert.deepEqual(ok.images.map((image) => image.attachmentId), ['att-fig_1.png', 'att-fig_2.png']);
    assert.deepEqual(ok.images[0], {
      attachmentId: 'att-fig_1.png',
      mediaType: 'image/png',
      bytes: pngA.length,
      width: 80,
      height: 60,
    });
    assert.deepEqual(saved.map(({ name, mediaType }) => [name, mediaType]), [
      ['fig_1.png', 'image/png'],
      ['fig_2.png', 'image/png'],
    ]);
    assert.deepEqual(Buffer.from(saved[0].data), pngA);
    assert.deepEqual(Buffer.from(saved[1].data), pngB);
    const blocks = tool.output.render({}, ok);
    assert.equal(blocks.length, 3, '文本块 + 2 个 ImageBlock');
    assert.equal(blocks[1].type, 'image');
    assert.equal(blocks[2].type, 'image');

    saved.length = 0;
    failSecond = true;
    const partial = (await tool.execute({}, exec)) as {
      images: Array<{ attachmentId: string }>;
      note: string;
    };
    assert.deepEqual(partial.images.map((image) => image.attachmentId), ['att-fig_1.png']);
    assert.match(partial.note, /有图片没能附加到结果/);
    assert.match(partial.note, /fig_2\.png/);
    assert.match(partial.note, /附件存储空间不足/);

    saved.length = 0;
    failSecond = false;
    cancelAfterSave = true;
    await assert.rejects(tool.execute({}, { ...exec, signal: controller.signal }), /turn cancelled/);
    assert.deepEqual(saved.map((input) => input.name), ['fig_1.png']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Cordis 4.3 + DSH 0.4.0-rc.2 ToolsService：插件激活、工具注册与取消分类', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-live-smoke-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pngA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const pngB = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
  const pathA = join(dir, 'fig_1.png');
  const pathB = join(dir, 'fig_2.png');
  await writeFile(pathA, pngA);
  await writeFile(pathB, pngB);

  const ctx = new Context();
  ctx.provide('systemPrompt', { tools: () => () => {} });
  ctx.provide('llm', {
    async resolveModelInfo() {
      return { inputModalities: ['text', 'image'] };
    },
  });
  let cancelOnSave = false;
  const savedNames: string[] = [];
  const screenshotController = new AbortController();
  ctx.provide('attachments', {
    async saveImage(input: { data: Uint8Array; mediaType: string; name: string }) {
      savedNames.push(input.name);
      if (cancelOnSave) screenshotController.abort(new Error('turn cancelled'));
      return {
        attachmentId: `att-${input.name}`,
        mediaType: 'image/png',
        bytes: input.data.length,
        width: 80,
        height: 60,
      };
    },
  });

  await ctx.plugin(ToolsService);
  const included: Array<Pick<ToolRegistry, 'get' | 'getAll'>> = [];
  const rootRegistry: ToolRegistry = {
    register: () => () => {},
    include: (reg) => {
      included.push(reg);
      return () => {};
    },
    get: (toolName, scope) => included.map((r) => r.get(toolName, scope)).find(Boolean),
    getAll: (scope) => included.flatMap((r) => r.getAll(scope)),
  };
  ctx.effect(() => ctx.tools.setRoot(rootRegistry));

  const runController = new AbortController();
  let abortDuringRun = false;
  const deps: PluginDeps = {
    resolveBackend: async () => ({
      kind: 'local',
      engine: { kind: 'matlab', executable: 'matlab', source: 'explicit' },
    }),
    runLocal: (async (options: LocalRunOptions) => {
      if (abortDuringRun) {
        runController.abort(new Error('user aborted run'));
        options.signal?.throwIfAborted();
      }
      return {
        output: 'ans = 42',
        fullChars: 8,
        logPath: join(dir, 'output.log'),
        workDir: dir,
        artifactsDir: dir,
        figures: [],
        notes: [],
        engine: { kind: 'matlab', executable: 'matlab', source: 'explicit' },
      };
    }) as NonNullable<PluginDeps['runLocal']>,
    captureLocalFigures: (async () => ({
      figures: [
        { label: 'Figure 1', file: 'fig_1.png', path: pathA, bytes: pngA.length, width: 80, height: 60 },
        { label: 'Figure 2', file: 'fig_2.png', path: pathB, bytes: pngB.length, width: 80, height: 60 },
      ],
      total: 2,
      note: '',
    })) as NonNullable<PluginDeps['captureLocalFigures']>,
  };

  await ctx.plugin(
    {
      name,
      inject,
      Config,
      apply: (pluginCtx: Context, pluginConfig: Record<string, unknown>) => apply(pluginCtx, pluginConfig as never, deps),
    },
    { backend: 'local' },
  );

  try {
    const names = ctx.tools.getAll().map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      'matlab_check_code',
      'matlab_read_file',
      'matlab_run',
      'matlab_screenshot',
      'matlab_session_status',
      'matlab_upload_and_run',
      'matlab_workspace',
    ]);

    const okBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: 'call-1' as ToolCallId, name: 'matlab_run', arguments: JSON.stringify({ code: 'disp(42)' }) }],
      signal: new AbortController().signal,
    });
    assert.equal(okBatch.results[0].result.isError, false);
    assert.equal(okBatch.results[0].result.value, 'ans = 42');

    abortDuringRun = true;
    const abortedRunBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: 'call-2' as ToolCallId, name: 'matlab_run', arguments: JSON.stringify({ code: 'pause(10)' }) }],
      signal: runController.signal,
    });
    assert.equal(abortedRunBatch.results[0].result.isError, true);
    assert.equal(abortedRunBatch.results[0].result.error?.info?.code, TOOL_ABORTED);

    cancelOnSave = true;
    const abortedShotBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: 'call-3' as ToolCallId, name: 'matlab_screenshot', arguments: '{}' }],
      signal: screenshotController.signal,
      agent: {
        session: { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) },
        options: { provider: 'p', model: 'm' },
      } as never,
    });
    assert.equal(abortedShotBatch.results[0].result.isError, true);
    assert.equal(abortedShotBatch.results[0].result.error?.info?.code, TOOL_ABORTED);
    assert.deepEqual(savedNames, ['fig_1.png']);
  } finally {
    await ctx.fiber.dispose();
  }
});
