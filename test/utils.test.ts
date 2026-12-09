import assert from 'node:assert/strict';
import test from 'node:test';

import { abortError, isPlainAscii, sleep, throwIfAborted, toMatlabCharExpr } from '../src/utils.js';

test('isPlainAscii：只接受可打印 ASCII（命令行逐字符输入的范围）', () => {
  assert.equal(isPlainAscii('/MATLAB Drive/work'), true);
  assert.equal(isPlainAscii("it's/out.csv"), true);
  assert.equal(isPlainAscii('   '), true);
  // 空串不是可用路径/文件名；换行、中文都不在 0x20–0x7E 内。
  assert.equal(isPlainAscii(''), false);
  assert.equal(isPlainAscii('/MATLAB Drive/实验1'), false);
  assert.equal(isPlainAscii('a\nb'), false);
  assert.equal(isPlainAscii('a\tb'), false);
});

test('toMatlabCharExpr：ASCII 字符串使用转义字面量', () => {
  assert.equal(toMatlabCharExpr("it's/a.csv"), "'it''s/a.csv'");
  assert.equal(toMatlabCharExpr(''), "''");
});

test('toMatlabCharExpr：Unicode 与 emoji 转成纯 ASCII UTF-16 char 表达式', () => {
  assert.equal(toMatlabCharExpr('结果😀.csv'), 'char([32467 26524 55357 56832 46 99 115 118])');
  assert.equal(toMatlabCharExpr("中文's"), 'char([20013 25991 39 115])');
  assert.match(toMatlabCharExpr('结果.csv'), /^[\x20-\x7e]+$/);
});

test('toMatlabCharExpr：拒绝空字符与控制字符', () => {
  for (const value of ['a\0b', 'a\nb', 'a\tb', 'x\u007f']) {
    assert.throws(() => toMatlabCharExpr(value), /控制字符/);
  }
});

test('sleep：取消时立即 reject 并清理定时器', async () => {
  const controller = new AbortController();
  const started = Date.now();
  const pending = sleep(5000, controller.signal);
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(pending, (error: unknown) => (error as Error).name === 'AbortError');
  assert.ok(Date.now() - started < 1000, '取消后不应等满 5s');
});

test('sleep：已取消的信号直接 reject，不启动定时器', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(sleep(1000, controller.signal), (error: unknown) => (error as Error).name === 'AbortError');
});

test('throwIfAborted / abortError：取消原因原样带出', () => {
  const controller = new AbortController();
  const reason = new Error('stop now');
  controller.abort(reason);
  assert.throws(() => throwIfAborted(controller.signal), /stop now/);
  assert.equal(abortError(controller.signal), reason);
  assert.doesNotThrow(() => throwIfAborted(undefined));
});
