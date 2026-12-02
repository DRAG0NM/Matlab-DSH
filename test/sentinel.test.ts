import assert from 'node:assert/strict';
import test from 'node:test';

import { buildRawCommand, extractSentinelOutput, sentinelMarks } from '../src/matlab/run.js';

const TOKEN = 'k3x9ab';
const { begin, end } = sentinelMarks(TOKEN);

test('sentinelMarks：开始/结束哨兵格式与 token 绑定', () => {
  assert.equal(begin, '<<<DSH:B:k3x9ab>>>');
  assert.equal(end, '<<<DSH:E:k3x9ab>>>');
});

test('哨兵提取：取开始与结束哨兵之间的正文并 trim', () => {
  const text = `>> clc; dsh_run('s.m','${TOKEN}')\n${begin}\n2\n${end}\n>> `;
  assert.equal(extractSentinelOutput(text, begin, end), '2');
});

test('哨兵提取：还没看到结束哨兵时返回 null（继续轮询）', () => {
  const text = `>> clc; dsh_run('s.m','${TOKEN}')\n${begin}\n2\n`;
  assert.equal(extractSentinelOutput(text, begin, end), null);
});

test('回显污染：命令回显里的 token / 碎片不会被当成哨兵', () => {
  // raw 模式敲入的命令会被命令行窗口回显，但哨兵是运行时拼接的，回显里只有碎片。
  const commandEcho = buildRawCommand(TOKEN, 'disp(1+1)');
  const text = [commandEcho, begin, '2', end].join('\n');
  assert.equal(extractSentinelOutput(text, begin, end), '2');
});

test('回显污染：.commandWindowView 末尾镜像最后一块输出时，仍然取最后一对哨兵', () => {
  const text = [
    `${begin}`, 'first', `${end}`,
    `${begin}`, 'mirrored tail', `${end}`,
  ].join('\n');
  assert.equal(extractSentinelOutput(text, begin, end), 'mirrored tail');
});

test('开始哨兵被滚出窗口：以结束哨兵为界取窗口文本（完整输出在 .log 里）', () => {
  // 命令行窗口只保留约 900 字符滚动区，长输出会把开始哨兵挤出去。
  const text = '...窗口里只剩尾部...\nans =\n 3\n' + end;
  assert.equal(extractSentinelOutput(text, begin, end), '...窗口里只剩尾部...\nans =\n 3');
});

test('开始哨兵出现在结束哨兵之后（异常顺序）时退回窗口前缀', () => {
  const text = `${end}\nnoise\n${begin}\nlater`;
  assert.equal(extractSentinelOutput(text, begin, end), '');
});

test('buildRawCommand：回显里不会出现完整哨兵（运行时由 MATLAB 拼接）', () => {
  const cmd = buildRawCommand(TOKEN, 'disp(1+1)');
  assert.ok(!cmd.includes(begin), '命令里不应出现完整开始哨兵');
  assert.ok(!cmd.includes(end), '命令里不应出现完整结束哨兵');
  assert.ok(cmd.includes("['<<<DSH',':B:'"), '开始哨兵应由碎片拼接');
  assert.ok(cmd.includes("['<<<DSH',':E:'"), '结束哨兵应由碎片拼接');
  assert.ok(cmd.startsWith('clc; '), '命令先 clc，避免读到历史回显');
  assert.ok(cmd.includes('; disp(1+1); '), '用户代码原样嵌入');
  assert.ok(cmd.includes('fprintf'), '用 fprintf 打印哨兵');
});
