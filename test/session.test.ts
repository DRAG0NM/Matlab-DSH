import assert from 'node:assert/strict';
import test from 'node:test';

import {
  blockingStructures,
  buildHashFromUrl,
  missingStructures,
  resolveConnection,
} from '../src/matlab/session.js';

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
