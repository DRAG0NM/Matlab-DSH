import assert from 'node:assert/strict';
import test from 'node:test';

import { apply, Config, inject, name } from '../src/plugin.js';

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
  assert.deepEqual(Config(), { cdpPort: 9222, frame: 'matlab-1b', timeoutSeconds: 180 });
  assert.equal(Config({ cdpPort: 9333 }).cdpPort, 9333);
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
