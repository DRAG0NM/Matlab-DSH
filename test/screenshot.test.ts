import assert from 'node:assert/strict';
import test from 'node:test';

import { captureLimitNote, figureFileName } from '../src/matlab/screenshot.js';

test('figureFileName：token 与序号进入文件名，避免覆盖', () => {
  assert.equal(figureFileName('ab12cd', 1), 'matlab_fig_ab12cd_1.png');
  assert.equal(figureFileName('ab12cd', 2), 'matlab_fig_ab12cd_2.png');
});

test('captureLimitNote：全部截到时不产生提示', () => {
  assert.equal(captureLimitNote(2, 2), '');
  assert.equal(captureLimitNote(1, 1), '');
});

test('captureLimitNote：只截一部分时说明总数与建议', () => {
  const note = captureLimitNote(6, 4);
  assert.match(note, /共有 6 个图窗/);
  assert.match(note, /只截取 4 张/);
  assert.match(note, /figure/);
});
