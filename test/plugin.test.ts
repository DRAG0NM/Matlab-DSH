import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { apply, Config, formatRunOutcome, inject, name, sanitizeOutput } from '../src/plugin.js';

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
function registerTools(): Map<string, Registered> {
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
  apply(fakeCtx as never, { cdpPort: 9222, frame: 'matlab-1b', timeoutSeconds: 120 });
  return tools;
}

test('插件元信息：名字与注入的服务', () => {
  assert.equal(name, 'dsh-matlab-online');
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

test('apply()：注册五个工具，名称稳定', () => {
  const tools = registerTools();
  assert.deepEqual([...tools.keys()].sort(), [
    'matlab_read_file',
    'matlab_run',
    'matlab_screenshot',
    'matlab_session_status',
    'matlab_upload_and_run',
  ]);
});

test('matlab_run：参数与文本渲染', () => {
  const tool = registerTools().get('matlab_run');
  assert.ok(tool);
  assert.deepEqual(paramKeys(tool), ['code', 'timeoutSeconds']);
  assert.deepEqual(tool.output.render({ code: 'disp(1)' }, '2'), [{ type: 'text', text: '2' }]);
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
  assert.deepEqual(paramKeys(tool), ['cwd', 'files', 'main', 'timeoutSeconds']);
  assert.deepEqual(tool.output.render({ main: 'demo.m' }, 'SUM=10'), [{ type: 'text', text: 'SUM=10' }]);

  // 本地校验在连浏览器之前完成，因此可以离线测试错误路径。
  await assert.rejects(() => tool.execute({ main: 'no-such-script.m' }, {}), /\[upload-failed\].*本地脚本不存在/);
  await assert.rejects(() => tool.execute({ main: 'README.md' }, {}), /\[upload-failed\].*必须是 \.m 脚本/);
});

test('matlab_upload_and_run：cwd 与文件名非 ASCII 在校验阶段拒绝', async (t) => {
  const tool = registerTools().get('matlab_upload_and_run');
  assert.ok(tool);
  const dir = await mkdtemp(join(tmpdir(), 'dsh-plugin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const nonAsciiScript = join(dir, '实验.m');
  await writeFile(nonAsciiScript, 'disp(1)', 'utf8');
  await assert.rejects(
    () => tool.execute({ main: nonAsciiScript }, {}),
    /\[upload-failed\].*脚本文件名必须纯 ASCII/,
  );

  const nonAsciiData = join(dir, '数据.csv');
  await writeFile(nonAsciiData, 'a,b', 'utf8');
  await assert.rejects(
    () => tool.execute({ main: 'matlab/dsh_run.m', files: [nonAsciiData] }, {}),
    /\[upload-failed\].*要上传的文件名必须纯 ASCII/,
  );

  await assert.rejects(
    () => tool.execute({ main: 'matlab/dsh_run.m', cwd: '/MATLAB Drive/实验1' }, {}),
    /\[upload-failed\].*cwd 含非 ASCII/,
  );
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

test('matlab_screenshot：文本 + 图片块渲染，参数只有 figure', () => {
  const tool = registerTools().get('matlab_screenshot');
  assert.ok(tool);
  assert.deepEqual(paramKeys(tool), ['figure']);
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
