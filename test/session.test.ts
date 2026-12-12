import assert from 'node:assert/strict';
import test from 'node:test';

import {
  blockingStructures,
  buildHashFromUrl,
  isIdeReady,
  missingStructures,
  refreshOnlineIdeContext,
  resolveConnection,
  waitForIdeReady,
} from '../src/matlab/session.js';

const ready = { commandWindow: true, commandWindowView: true, liveOutput: false };

/** 伪造一个只实现 eval 的 cdp，用于测试轮询逻辑。 */
function fakeSession(structureSequence: unknown[]) {
  let index = 0;
  const cdp = {
    eval: async () => {
      const value = structureSequence[Math.min(index, structureSequence.length - 1)];
      index += 1;
      return JSON.stringify(value);
    },
  };
  return { cdp, ide: { id: 1 } } as never;
}

test('buildHashFromUrl：从 IDE iframe URL 里取构建哈希', () => {
  const url =
    'https://matlab-1b.mathworks.com/matlab/ui/R427387d161/ui/webgui/src/index-matlabonlineserver.html?foo=1';
  assert.equal(buildHashFromUrl(url), 'R427387d161');
});

test('buildHashFromUrl：没有哈希 / 空值返回 null', () => {
  assert.equal(buildHashFromUrl('https://matlab.mathworks.com/'), null);
  assert.equal(buildHashFromUrl(null), null);
  assert.equal(buildHashFromUrl(undefined), null);
  assert.equal(buildHashFromUrl(''), null);
});

test('buildHashFromUrl：哈希按惯例保留原始大小写', () => {
  assert.equal(buildHashFromUrl('https://x/ui/Rabcdef123/ui/index.html'), 'Rabcdef123');
});

test('resolveConnection：不传时用原型阶段验证过的默认值', () => {
  assert.deepEqual(resolveConnection(), { port: 9222, match: 'matlab.mathworks.com', frame: 'matlab-1b' });
});

test('resolveConnection：只覆盖传入的字段', () => {
  assert.deepEqual(resolveConnection({ port: 9333 }), {
    port: 9333,
    match: 'matlab.mathworks.com',
    frame: 'matlab-1b',
  });
});

test('missingStructures：列出全部缺失项（含非阻塞的 liveOutput）', () => {
  assert.deepEqual(
    missingStructures({ commandWindow: false, commandWindowView: true, liveOutput: false }),
    ['命令行输入区（textarea.keyCapture）', '实时输出区（.liveOutputRegion）'],
  );
});

test('blockingStructures：执行必需项只含输入区与窗口文本区', () => {
  assert.deepEqual(
    blockingStructures({ commandWindow: true, commandWindowView: false, liveOutput: false }),
    ['命令行窗口文本区（.commandWindowView）'],
  );
  assert.deepEqual(blockingStructures({ commandWindow: true, commandWindowView: true, liveOutput: false }), []);
});

test('isIdeReady：输入区与窗口文本区都在才算就绪', () => {
  assert.equal(isIdeReady(null), false);
  assert.equal(isIdeReady(ready), true);
  assert.equal(isIdeReady({ ...ready, commandWindowView: false }), false);
});

test('waitForIdeReady：结构晚一拍出现时继续等待', async () => {
  const session = fakeSession([
    { commandWindow: false, commandWindowView: false, liveOutput: false },
    { commandWindow: true, commandWindowView: false, liveOutput: false },
    ready,
  ]);
  const structure = await waitForIdeReady(session, 2000);
  assert.deepEqual(structure, ready);
});

test('waitForIdeReady：超时仍不齐时抛带错误码的结构错误', async () => {
  const session = fakeSession([{ commandWindow: false, commandWindowView: false, liveOutput: false }]);
  await assert.rejects(
    () => waitForIdeReady(session, 300),
    (error: unknown) => (error as { code?: string }).code === 'ui-changed' && /页面结构和已验证版本不一致/.test((error as Error).message),
  );
});

test('refreshOnlineIdeContext：先 Runtime.disable 再重新收集上下文', async () => {
  const calls: string[] = [];
  const main = { id: 10, origin: 'https://matlab.mathworks.com', auxData: { isDefault: true } };
  const ide = { id: 11, origin: 'https://matlab-1b.mathworks.com', auxData: { isDefault: true } };
  const session = {
    page: { id: 'p', type: 'page', title: 'MATLAB', url: 'https://matlab.mathworks.com', webSocketDebuggerUrl: 'ws://fake' },
    contexts: [main, ide],
    main,
    ide,
    cdp: {
      contexts: [main, ide],
      send: async (method: string) => {
        calls.push(method);
        return {};
      },
      collectContexts: async () => {
        calls.push('Runtime.enable');
        return [main, ide];
      },
      eval: async () => '{}',
    },
  } as never;
  const refreshed = await refreshOnlineIdeContext(session, 'matlab-1b');
  assert.equal(refreshed.id, ide.id);
  assert.deepEqual(calls, ['Runtime.disable', 'Runtime.enable']);
});
