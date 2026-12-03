import assert from 'node:assert/strict';
import test from 'node:test';

import {
  UPLOAD_MISS_MARKER,
  buildRawCommand,
  buildSearchRunCommand,
  buildUploadRunCommand,
  extractSentinelOutput,
  looksLikeMissingHelper,
  looksLikeMissingUpload,
  parseRunMarker,
  sentinelMarks,
} from '../src/matlab/run.js';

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

test('parseRunMarker：解析 dsh_run 摘要里的日志名与完整输出字符数', () => {
  const text = ['2', '[dsh_run] 完整输出已写入 dsh_code_k3x9ab.log（5321 字符）'].join('\n');
  assert.deepEqual(parseRunMarker(text), { logName: 'dsh_code_k3x9ab.log', fullChars: 5321 });
});

test('parseRunMarker：没有摘要行时返回 null（raw 模式不会产生它）', () => {
  assert.deepEqual(parseRunMarker('ans = 2'), { logName: null, fullChars: null });
});

test('looksLikeMissingUpload：脚本未找到的多语言报错都能识别', () => {
  assert.equal(looksLikeMissingUpload('[mrun] MATLAB 错误: 未找到 dsh_code_abc.m。', 'dsh_code_abc.m'), true);
  assert.equal(looksLikeMissingUpload('Cannot find dsh_code_abc.m', 'dsh_code_abc.m'), true);
  assert.equal(looksLikeMissingUpload("Undefined function 'dsh_run'", 'dsh_code_abc.m'), false, '必须提到脚本名');
  assert.equal(looksLikeMissingUpload('未找到 dsh_code_other.m', 'dsh_code_abc.m'), false, '脚本名不符不重试');
});

test('looksLikeMissingUpload：正常输出与用户代码报错不会触发重试', () => {
  assert.equal(looksLikeMissingUpload('ans = 2', 'dsh_code_abc.m'), false);
  assert.equal(looksLikeMissingUpload('未找到变量 x', 'dsh_code_abc.m'), false);
});

test('buildSearchRunCommand：检索脚本所在文件夹后按名调用 helper', () => {
  const command = buildSearchRunCommand('dsh_code_abc.m', 'tok123');
  assert.ok(command.startsWith('clc; '));
  assert.ok(command.includes("dir('**/dsh_code_abc.m')"), '先按 pwd 递归检索');
  assert.ok(command.includes("dir('/MATLAB Drive/**/dsh_code_abc.m')"), '再按 Drive 根检索兜底');
  assert.ok(command.includes("addpath(f(1).folder, '-begin')"));
  assert.ok(command.includes("dir('**/dsh_run.m')"), 'helper 也要能找回');
  assert.ok(command.includes("addpath(h(1).folder, '-begin')"));
  assert.ok(command.includes("dsh_run('dsh_code_abc.m', 'tok123')"));
});

test('looksLikeMissingHelper：识别 helper 未上传成功的报错', () => {
  assert.equal(looksLikeMissingHelper("函数或变量 'dsh_run' 无法识别。"), true);
  assert.equal(looksLikeMissingHelper("Undefined function 'dsh_run'"), true);
  assert.equal(looksLikeMissingHelper('ans = 2'), false);
  assert.equal(looksLikeMissingHelper("无法识别变量 'x'"), false, '必须提到 helper 名');
});

test('buildUploadRunCommand：检索最新副本 → 临时 cd 到脚本目录运行', () => {
  const command = buildUploadRunCommand('demo.m', 'tok9', null);
  assert.ok(command.startsWith('clc; '));
  assert.ok(command.includes("dir('**/demo.m')"), '递归检索上传后的脚本');
  assert.ok(command.includes('isempty(f)'), '找不到时要走 miss 分支');
  assert.ok(command.includes(`fprintf('${UPLOAD_MISS_MARKER}`), '打印可识别的 miss 标记');
  assert.ok(command.includes("max([f.datenum])"), '按最新 mtime 选副本');
  assert.ok(command.includes("dsh_run(fullfile(f(i).folder, 'demo.m'), 'tok9', f(i).folder)"), '默认以脚本目录为运行目录');
  assert.ok(!command.includes('<<<DSH:E:tok9>>>'), '结束哨兵必须由碎片拼接，回显里不出现完整哨兵');
});

test('buildUploadRunCommand：cwd 覆盖运行目录并转义单引号', () => {
  const command = buildUploadRunCommand('demo.m', 'tok9', "/MATLAB Drive/it's");
  assert.ok(command.includes(`dsh_run(fullfile(f(i).folder, 'demo.m'), 'tok9', '/MATLAB Drive/it''s')`));
});
