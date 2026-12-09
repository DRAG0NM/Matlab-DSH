import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildReadCommand,
  buildReadHelperCleanupCommand,
  decodeReadResult,
  parseReadWindow,
  prepareReadHelper,
  readChecksum,
  READ_ATTEMPT_PAUSES,
  READ_BLOCK_BYTES,
  safeLocalName,
  type ParsedRead,
} from '../src/matlab/transfer.js';

const TOKEN = 'ab12cd';

test('回读默认参数：480 字节块、失败后逐次放慢间隔', () => {
  assert.equal(READ_BLOCK_BYTES, 480);
  assert.deepEqual(READ_ATTEMPT_PAUSES, [0.08, 0.16, 0.30]);
});

/** 把本地字节按 helper 的协议渲染成命令行窗口文本（用于测试解析/校验）。 */
function renderBlocks(data: Buffer, token = TOKEN, blockBytes = 256): string {
  const lines: string[] = [];
  const blocks = Math.ceil(data.length / blockBytes);
  for (let index = 0; index < blocks; index += 1) {
    const chunk = data.subarray(index * blockBytes, (index + 1) * blockBytes);
    lines.push(`[DSH:RD:${token}:${String(index + 1).padStart(4, '0')}:${chunk.length}]${chunk.toString('base64')}`);
  }
  lines.push(`[DSH:RD:${token}:total]${data.length}:${readChecksum(data)}`);
  lines.push(`[DSH:RD:${token}:end]`);
  return lines.join('\n');
}

test('prepareReadHelper：函数名改成与文件名一致', () => {
  const template = 'function dsh_readfile(fname, tok, blockBytes)\n% docs\nend\n';
  const patched = prepareReadHelper(template, 'dsh_readfile_zz99');
  assert.ok(patched.startsWith('function dsh_readfile_zz99(fname, tok, blockBytes)'));
  assert.ok(patched.includes('dsh_readfile_zz99'));
});

test('prepareReadHelper：模板缺少函数声明时报错', () => {
  assert.throws(() => prepareReadHelper('no function here', 'x'), /模板缺少/);
});

test('buildReadCommand：按最新副本定位 helper，路径里的单引号被转义', () => {
  const command = buildReadCommand("dsh_readfile_x", "it's/a.csv", 'tok1', {
    maxBytes: 1024,
    blockBytes: 256,
    pauseSeconds: 0.18,
  });
  assert.ok(command.startsWith('clc; '));
  assert.ok(command.includes("dir('**/dsh_readfile_x.m')"));
  assert.ok(
    command.includes("if isempty(dshv_rd_r), dshv_rd_r = dir('/MATLAB Drive/**/dsh_readfile_x.m'); end"),
    '当前目录子树找不到 helper 时按 Drive 根兜底检索',
  );
  assert.ok(command.includes('[~, dshv_rd_i] = max([dshv_rd_r.datenum])'));
  assert.ok(command.includes("dshv_rd_oldpath = addpath(dshv_rd_r(dshv_rd_i).folder, '-begin')"));
  assert.ok(command.includes("dsh_readfile_x('it''s/a.csv', 'tok1', 256, 0.18, 1024)"));
  assert.match(command, /catch dshv_rd_error;.*; end; clear dshv_rd_r dshv_rd_i dshv_rd_oldpath dshv_rd_error$/);
});

test('buildReadCommand：Unicode 远程路径编码为纯 ASCII MATLAB 命令', () => {
  const command = buildReadCommand('dsh_readfile_x', '数据/结果😀.csv', 'tok1', {
    maxBytes: 1024,
    blockBytes: 480,
    pauseSeconds: 0.08,
  });
  assert.match(command, /^[\x20-\x7e]+$/);
  assert.doesNotMatch(command.replace(/'(?:[^']|'')*'/g, ''), /(?:^|[^A-Za-z0-9_])_[A-Za-z0-9_]*/);
  assert.ok(command.includes('char(['));
  assert.ok(command.includes('dsh_readfile_x(char(['));
});

test('safeLocalName：保留 Unicode 文件名的可读字符', () => {
  assert.equal(safeLocalName('/MATLAB Drive/结果😀.csv'), '结果😀.csv');
});

test('buildReadHelperCleanupCommand：按精确函数名删除本次 helper', () => {
  const command = buildReadHelperCleanupCommand('dsh_readfile_ab12cd');
  assert.ok(command.includes("dshv_rd_p = which('dsh_readfile_ab12cd'); if ~isempty(dshv_rd_p), delete(dshv_rd_p); else"));
  assert.ok(command.includes("dir('/MATLAB Drive/**/dsh_readfile_ab12cd.m')"));
  assert.match(command, /catch; end; clear dshv_rd_p dshv_rd_r dshv_rd_i$/);
  assert.doesNotMatch(command.replace(/'(?:[^']|'')*'/g, ''), /(?:^|[^A-Za-z0-9_])_[A-Za-z0-9_]*/);
  assert.ok(buildReadHelperCleanupCommand("dsh_readfile_a'b").includes("which('dsh_readfile_a''b')"));
});

test('parseReadWindow：解析块、总数、校验和与结束标记', () => {
  const data = Buffer.from('hello world, this is a streaming read test');
  const state = parseReadWindow(renderBlocks(data), TOKEN);
  assert.equal(state.done, true);
  assert.equal(state.total, data.length);
  assert.equal(state.checksum, readChecksum(data));
  assert.equal(state.blocks.size, 1);
});

test('parseReadWindow：跨多次轮询累积块', () => {
  const data = Buffer.alloc(700, 7);
  const text = renderBlocks(data);
  const lines = text.split('\n');
  const first: ParsedRead = parseReadWindow(lines.slice(0, 2).join('\n'), TOKEN);
  assert.equal(first.done, false);
  assert.equal(first.blocks.size, 2);
  const second = parseReadWindow(lines.slice(2).join('\n'), TOKEN, first);
  assert.equal(second.done, true);
  const decoded = decodeReadResult(second);
  assert.ok(decoded && decoded.equals(data));
});

test('parseReadWindow：同一块被重复看到时保留更完整的一份', () => {
  const full = 'A'.repeat(100);
  const first = parseReadWindow(`[DSH:RD:${TOKEN}:0001:75]${full.slice(0, 75)}`, TOKEN);
  const second = parseReadWindow(`[DSH:RD:${TOKEN}:0001:75]${full}`, TOKEN, first);
  assert.equal(second.blocks.get(1)?.payload.length, 100);
});

test('parseReadWindow：错误行会终止并带出原因', () => {
  const state = parseReadWindow('[DSH:RD:ab12cd:error]file too large (300000 bytes > 262144)', TOKEN);
  assert.equal(state.done, true);
  assert.match(state.error ?? '', /file too large/);
});

test('decodeReadResult：完整数据通过校验并还原字节', () => {
  const data = Buffer.from(Array.from({ length: 600 }, (_, i) => i % 251));
  const state = parseReadWindow(renderBlocks(data), TOKEN);
  const decoded = decodeReadResult(state);
  assert.ok(decoded);
  assert.ok(decoded.equals(data));
});

test('decodeReadResult：缺块时返回 null（触发重读）', () => {
  const data = Buffer.alloc(700, 3);
  const text = renderBlocks(data);
  const lines = text.split('\n').filter((line) => !line.includes(`:0002:`));
  const state = parseReadWindow(lines.join('\n'), TOKEN);
  assert.equal(decodeReadResult(state), null);
});

test('decodeReadResult：校验和不符时返回 null', () => {
  const data = Buffer.from('abcd');
  const text = renderBlocks(data).replace(`:${readChecksum(data)}`, ':999999');
  assert.equal(decodeReadResult(parseReadWindow(text, TOKEN)), null);
});

test('decodeReadResult：声明长度与实际不符时返回 null', () => {
  const data = Buffer.from('abcdef');
  const text = renderBlocks(data).replace(':6]', ':5]');
  assert.equal(decodeReadResult(parseReadWindow(text, TOKEN)), null);
});

test('decodeReadResult：空文件合法（0 字节 + 校验和 0）', () => {
  const state = parseReadWindow(renderBlocks(Buffer.alloc(0)), TOKEN);
  const decoded = decodeReadResult(state);
  assert.ok(decoded);
  assert.equal(decoded.length, 0);
});

test('readChecksum：字节和与 MATLAB 侧 mod(2^31-1) 一致', () => {
  assert.equal(readChecksum(Buffer.from([1, 2, 3, 250])), 256);
  assert.equal(readChecksum(Buffer.alloc(0)), 0);
});

test('safeLocalName：去掉目录与非法字符，空名回退 artifact', () => {
  assert.equal(safeLocalName('/MATLAB Drive/out.csv'), 'out.csv');
  assert.equal(safeLocalName('C:\\a\\b.txt'), 'b.txt');
  assert.equal(safeLocalName('a<b>c?.csv'), 'a_b_c_.csv');
  assert.equal(safeLocalName('/'), 'artifact');
});
