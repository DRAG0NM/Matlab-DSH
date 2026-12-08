import assert from 'node:assert/strict';
import test from 'node:test';

import {
  UPLOAD_MISS_MARKER,
  buildCodeRunCommand,
  buildRawCommand,
  buildSearchRunCommand,
  buildUploadRunCommand,
  extractSentinelOutput,
  looksLikeMissingHelper,
  looksLikeMissingUpload,
  parseOmittedChars,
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

test('镜像不变量：窗口文本 = 模板块 + 末尾重复同一块，只返回一份正文', () => {
  // 实测 .commandWindowView 的末尾会镜像最后一块输出；两组哨兵完全相同。
  const block = [`${begin}`, 'SUM=10', '[dsh_run] 完整输出已写入 demo.log（20 字符）', `${end}`].join('\n');
  const mirrored = `${block}\n${block}`;
  const output = extractSentinelOutput(mirrored, begin, end);
  assert.ok(output !== null);
  assert.equal(output, 'SUM=10\n[dsh_run] 完整输出已写入 demo.log（20 字符）');
  assert.equal(output.split('SUM=10').length - 1, 1, '正文不能因为窗口镜像而重复出现');
  assert.ok(!output.includes(begin) && !output.includes(end), '返回正文不应包含哨兵');
});

test('开始哨兵被滚出窗口：以结束哨兵为界取窗口尾部，不抛错（现有降级行为）', () => {
  // 命令行窗口只保留约 900 字符滚动区，长输出会把开始哨兵挤出去；
  // 没有开始哨兵时按现有降级行为取结束哨兵之前的窗口文本（完整输出在 .log 里）。
  const tail = 'ans =\n 3';
  const text = `${tail}\n${end}\n>> `;
  assert.doesNotThrow(() => extractSentinelOutput(text, begin, end));
  assert.equal(extractSentinelOutput(text, begin, end), tail);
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

test('parseOmittedChars：解析摘要第一行的显式省略标记', () => {
  const text = [
    '[dsh_run] 已省略前面 1234 字符',
    'ans =',
    ' 3',
    '[dsh_run] 完整输出已写入 demo.log（5321 字符）',
  ].join('\n');
  assert.equal(parseOmittedChars(text), 1234);
  // 落盘提示行不是省略标记，不能被误认。
  assert.equal(parseOmittedChars('[dsh_run] 完整输出已写入 demo.log（5321 字符）'), null);
  assert.equal(parseOmittedChars('ans = 2'), null);
  assert.equal(parseOmittedChars(''), null);
});

test('parseOmittedChars：数字边界（0 / 1 / 大整数）', () => {
  assert.equal(parseOmittedChars('[dsh_run] 已省略前面 0 字符'), 0);
  assert.equal(parseOmittedChars('[dsh_run] 已省略前面 1 字符'), 1);
  assert.equal(parseOmittedChars('[dsh_run] 已省略前面 9007199254740991 字符'), 9007199254740991);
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
  assert.ok(
    command.includes("dsh_run('dsh_code_abc.m', 'tok123', '', false)"),
    '默认不清理（只有 code 模式显式开启）',
  );
});

test('buildSearchRunCommand：code 模式开启清理时把 true 传给 dsh_run', () => {
  const command = buildSearchRunCommand('dsh_code_abc.m', 'tok123', true);
  assert.ok(command.includes("dsh_run('dsh_code_abc.m', 'tok123', '', true)"));
});

test('buildCodeRunCommand：code 模式默认清理，file/run 由调用方传 false', () => {
  const cleanup = buildCodeRunCommand('dsh_code_abc.m', 'tok123', { cleanupScript: true });
  assert.ok(cleanup.includes("dsh_run('dsh_code_abc.m', 'tok123', '', true)"));
  assert.ok(!cleanup.includes('cd('), '没有 cwd 时不要插入 cd');

  const keep = buildCodeRunCommand('demo.m', 'tok9', { cleanupScript: false });
  assert.ok(keep.includes("dsh_run('demo.m', 'tok9', '', false)"));

  const withCwd = buildCodeRunCommand('dsh_code_abc.m', 'tok123', {
    cwd: "/MATLAB Drive/it's",
    cleanupScript: true,
  });
  assert.ok(withCwd.startsWith("clc; cd(\"/MATLAB Drive/it's\"); "));
  assert.ok(withCwd.includes("dsh_run('dsh_code_abc.m', 'tok123', '', true)"));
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
  assert.ok(
    command.includes("if isempty(f), f = dir('/MATLAB Drive/**/demo.m'); end"),
    '当前目录子树找不到时按 Drive 根兜底检索（上传落点会漂移）',
  );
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
