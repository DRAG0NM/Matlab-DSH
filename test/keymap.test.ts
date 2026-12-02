import assert from 'node:assert/strict';
import test from 'node:test';

import { KEYS, keyCodeName, virtualKeyCode } from '../src/cdp/keys.js';

test('virtualKeyCode：数字用 ASCII 码，字母用大写字母的 ASCII 码', () => {
  assert.equal(virtualKeyCode('0'), 48);
  assert.equal(virtualKeyCode('9'), 57);
  assert.equal(virtualKeyCode('a'), 65);
  assert.equal(virtualKeyCode('m'), 77);
  assert.equal(virtualKeyCode('Z'), 90);
});

test('virtualKeyCode：符号按 Windows 虚拟键码映射', () => {
  const cases: Array<[string, number]> = [
    [' ', 32], ['!', 49], ['@', 50], ['*', 106], ['(', 57], [')', 48],
    ['[', 219], [']', 221], ['{', 219], ['}', 221], [';', 186], [':', 186],
    ["'", 222], ['"', 222], [',', 188], ['<', 188], ['.', 190], ['>', 190],
    ['/', 191], ['?', 191], ['\\', 220], ['|', 220], ['`', 192], ['~', 192],
    ['-', 189], ['_', 189], ['=', 187], ['+', 187],
  ];
  for (const [ch, vk] of cases) assert.equal(virtualKeyCode(ch), vk, `字符 ${JSON.stringify(ch)}`);
});

test('virtualKeyCode：全部可打印 ASCII 都有映射，未知字符返回 0', () => {
  for (let code = 32; code <= 126; code++) {
    const ch = String.fromCharCode(code);
    assert.notEqual(virtualKeyCode(ch), 0, `可打印 ASCII ${code} (${JSON.stringify(ch)}) 缺少映射`);
  }
  assert.equal(virtualKeyCode('中'), 0);
  assert.equal(virtualKeyCode('👋'), 0);
});

test('keyCodeName：字母/数字/常用符号的 code', () => {
  assert.equal(keyCodeName('0'), 'Digit0');
  assert.equal(keyCodeName('7'), 'Digit7');
  assert.equal(keyCodeName('a'), 'KeyA');
  assert.equal(keyCodeName('Z'), 'KeyZ');
  assert.equal(keyCodeName(' '), 'Space');
  assert.equal(keyCodeName('('), 'Digit9');
  assert.equal(keyCodeName(')'), 'Digit0');
  assert.equal(keyCodeName('['), 'BracketLeft');
  assert.equal(keyCodeName(']'), 'BracketRight');
  assert.equal(keyCodeName(';'), 'Semicolon');
  assert.equal(keyCodeName("'"), 'Quote');
  assert.equal(keyCodeName(','), 'Comma');
  assert.equal(keyCodeName('.'), 'Period');
  assert.equal(keyCodeName('/'), 'Slash');
  assert.equal(keyCodeName('-'), 'Minus');
  assert.equal(keyCodeName('='), 'Equal');
  assert.equal(keyCodeName('\\'), 'Backslash');
  assert.equal(keyCodeName('`'), 'Backquote');
});

test('keyCodeName：未映射字符返回空串（CDP 允许 code 为空）', () => {
  for (const ch of ['!', '@', '#', '$', '%', '^', '&', '*', '?', '{', '}', '|', '中']) {
    assert.equal(keyCodeName(ch), '', `字符 ${JSON.stringify(ch)} 不应有 code`);
  }
});

test('KEYS：具名键的 CDP 字段与原型阶段完全一致', () => {
  assert.deepEqual(KEYS, {
    Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
    Tab: { key: 'Tab', code: 'Tab', vk: 9 },
    Escape: { key: 'Escape', code: 'Escape', vk: 27 },
    Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
    Delete: { key: 'Delete', code: 'Delete', vk: 46 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  });
});
