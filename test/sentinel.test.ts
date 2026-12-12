import assert from 'node:assert/strict';
import test from 'node:test';

import {
  UPLOAD_MISS_MARKER,
  buildCodeRunCommand,
  buildInstallRunHelperCommand,
  buildRawCommand,
  buildSearchRunCommand,
  buildUploadAliasCleanupCommand,
  buildUploadRunCommand,
  extractSentinelOutput,
  looksLikeMissingHelper,
  hasMissingRunHelperMarker,
  looksLikeMissingUpload,
  parseOmittedChars,
  parseRunMarker,
  sentinelMarks,
  typeAndVerify,
} from '../src/matlab/run.js';
import type { Cdp } from '../src/cdp/client.js';

const TOKEN = 'k3x9ab';
const { begin, end } = sentinelMarks(TOKEN);

function matlabCodeWithoutStringsAndComments(source: string): string {
  let result = '';
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === '%') {
      while (index < source.length && source[index] !== '\n' && source[index] !== '\r') index += 1;
      result += '\n';
      continue;
    }
    if (source[index] === "'") {
      index += 1;
      while (index < source.length) {
        if (source[index] === "'" && source[index + 1] === "'") {
          index += 2;
          continue;
        }
        if (source[index] === "'") break;
        index += 1;
      }
      result += ' ';
      continue;
    }
    result += source[index];
  }
  return result;
}

function assertNoLeadingUnderscoreIdentifiers(source: string): void {
  assert.doesNotMatch(matlabCodeWithoutStringsAndComments(source), /(?:^|[^A-Za-z0-9_])_[A-Za-z0-9_]*/m);
}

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

test('合并后的尾部落盘提示同时携带完整字符数和省略字符数', () => {
  const marker = '[dsh_run] 完整输出已写入 demo.log（600 字符，已省略前面 41 字符）';
  assert.deepEqual(parseRunMarker(marker), { logName: 'demo.log', fullChars: 600 });
  assert.equal(parseOmittedChars(marker), 41);

  const { begin: beginMark, end: endMark } = sentinelMarks('small-window');
  const windowText = `${'x'.repeat(462 - marker.length - endMark.length)}${marker}${endMark}`;
  const output = extractSentinelOutput(windowText, beginMark, endMark);
  assert.ok(output?.includes(marker));
  assert.equal(parseOmittedChars(output ?? ''), 41);
});

test('parseRunMarker：没有摘要行时返回 null（raw 模式不会产生它）', () => {
  assert.deepEqual(parseRunMarker('ans = 2'), { logName: null, fullChars: null });
});

test('parseRunMarker：保留包含空格、百分号和 Unicode 的日志名', () => {
  assert.deepEqual(parseRunMarker('[dsh_run] 完整输出已写入 实验 100% 😀.log（600 字符，已省略前面 41 字符）'), {
    logName: '实验 100% 😀.log',
    fullChars: 600,
  });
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
  assert.ok(command.includes("dshv_script_prev_path = addpath(dshv_files(1).folder, '-begin')"));
  assert.ok(command.includes("fullfile(dshv_files(1).folder, 'dsh_code_abc.m')"));
  assert.ok(command.includes('clear dshv_files dshv_script_prev_path'));
  assert.ok(
    command.includes("dsh_run(dshv_script_path, 'tok123', dshv_orig_pwd, false, false)"),
    '默认不清理（只有 code 模式显式开启）',
  );
  assert.ok(command.includes('clear dshv_orig_pwd'), '运行后清理 helper 暂存的原目录');
});

test('buildSearchRunCommand：code 模式开启清理时把 true 传给 dsh_run', () => {
  const command = buildSearchRunCommand('dsh_code_abc.m', 'tok123', true);
  assert.ok(command.includes("dsh_run(dshv_script_path, 'tok123', dshv_orig_pwd, true, false)"));
});

test('run helper：pwd 旧副本遮蔽时仍按根路径校验、从根目录执行并恢复原目录', () => {
  const command = buildCodeRunCommand('dsh_code_a.m', TOKEN, { cleanupScript: true });
  assert.ok(command.includes("dshv_prev_path = addpath('/MATLAB Drive', '-begin')"));
  assert.ok(command.includes('clear dshv_orig_pwd dshv_run_path dshv_run_ok dshv_run_s dshv_run_error dshv_prev_path'));
  assert.ok(command.includes("dshv_run_path = '/MATLAB Drive/dsh_run.m'"));
  assert.ok(command.includes("exist(dshv_run_path, 'file') == 2"));
  assert.ok(command.includes('fileread(dshv_run_path)'));
  assert.ok(command.includes('DSH_RUN_VERSION=wave3-p3'));
  assert.ok(command.includes("cd('/MATLAB Drive')"));
  assert.ok(command.includes(`dsh_run(dshv_script_path, '${TOKEN}', dshv_run_dir, true, false)`));
  assert.ok(command.includes('cd(dshv_orig_pwd)'));
  assert.ok(command.includes("catch dshv_run_error; if exist('dshv_orig_pwd', 'var'), cd(dshv_orig_pwd); end; rethrow(dshv_run_error)"));
  assert.ok(!command.includes("which('dsh_run')"));
  assert.ok(command.includes('<<<DSH:HELPER:MISSING>>>'));

  const install = buildInstallRunHelperCommand(TOKEN);
  assert.ok(install.includes("dshv_prev_path = addpath('/MATLAB Drive', '-begin')"));
  assert.match(install, /clear dshv_root .*dshv_prev_path$/);
  assert.ok(install.includes("dir('/MATLAB Drive/dsh_run.m')"));
  assert.ok(install.includes("dir('dsh_run.m')"));
  assert.ok(install.includes("dshv_r = dir('/MATLAB Drive/**/dsh_run.m')"));
  assert.ok(install.indexOf("dir('/MATLAB Drive/dsh_run.m')") < install.indexOf("dshv_r = dir('/MATLAB Drive/**/dsh_run.m')"));
  assert.ok(install.indexOf('if isempty(dshv_h)') < install.indexOf("dshv_r = dir('/MATLAB Drive/**/dsh_run.m')"));
  assert.equal(install.match(/DSH_RUN_VERSION=wave3-p3/g)?.length, 3, '直达路径、递归兜底和安装后都必须校验 helper 版本');
  assert.ok(install.includes("copyfile(dshv_source, dshv_root, 'f')"));
  assert.ok(install.includes("exist(dshv_root, 'file') == 2"));
  assert.ok(install.includes('fileread(dshv_root)'));
  assert.ok(!install.includes("which('dsh_run')"));
  assert.ok(install.includes('<<<DSH:HELPER:READY>>>'));
  assert.equal(hasMissingRunHelperMarker('<<<DSH:HELPER:MISSING>>>'), true);
});

test('生成的 Online MATLAB 命令不包含以下划线开头的标识符', () => {
  const commands = [
    buildCodeRunCommand('demo.m', TOKEN, { cleanupScript: true }),
    buildSearchRunCommand('demo.m', TOKEN),
    buildUploadRunCommand('demo.m', TOKEN),
    buildInstallRunHelperCommand(TOKEN),
  ];
  for (const command of commands) assertNoLeadingUnderscoreIdentifiers(command);
});

test('Online run builders 将 Unicode 路径编码为纯 ASCII MATLAB 表达式', () => {
  const aliases = [{ alias: 'dsh_alias_test_0.m', originalName: '主脚本.m' }];
  const commands = [
    buildCodeRunCommand('主脚本.m', 'tok123', { cwd: '/MATLAB Drive/实验😀', cleanupScript: true }),
    buildUploadRunCommand('主脚本.m', 'tok123', '/MATLAB Drive/实验😀', true),
    buildSearchRunCommand('主脚本.m', 'tok123', false, true),
    buildUploadRunCommand('dsh_alias_test_0.m', TOKEN, '/MATLAB Drive/实验😀', true, aliases, '主脚本.m', [], false, true),
    buildUploadAliasCleanupCommand(aliases),
  ];
  for (const command of commands) {
    assert.match(command, /^[\x20-\x7e]+$/);
    assertNoLeadingUnderscoreIdentifiers(command);
  }
});

test('buildCodeRunCommand：code 模式默认清理，file/run 由调用方传 false', () => {
  const cleanup = buildCodeRunCommand('dsh_code_abc.m', 'tok123', { cleanupScript: true });
  assert.ok(cleanup.includes("dsh_run(dshv_script_path, 'tok123', dshv_run_dir, true, false)"));
  assert.ok(!cleanup.startsWith('clc; cd('), '没有 cwd 时保留用户当前工作目录');

  const keep = buildCodeRunCommand('demo.m', 'tok9', { cleanupScript: false });
  assert.ok(keep.includes("dsh_run(dshv_script_path, 'tok9', dshv_run_dir, false, false)"));

  const withCwd = buildCodeRunCommand('dsh_code_abc.m', 'tok123', {
    cwd: "/MATLAB Drive/it's",
    cleanupScript: true,
  });
  assert.ok(withCwd.startsWith("clc; cd('/MATLAB Drive/it''s'); "));
  assert.ok(withCwd.includes("dsh_run(dshv_script_path, 'tok123', dshv_run_dir, true, false)"));
});

test('buildCodeRunCommand：persistBase 显式传到 dsh_run 第五参数', () => {
  const command = buildCodeRunCommand('dsh_code_abc.m', 'tok123', {
    cleanupScript: true,
    persistBase: true,
  });
  assert.ok(command.includes("dsh_run(dshv_script_path, 'tok123', dshv_run_dir, true, true)"));
  assert.ok(buildSearchRunCommand('script.m', 'tok123', false, true).includes("dsh_run(dshv_script_path, 'tok123', dshv_orig_pwd, false, true)"));
  assert.ok(buildUploadRunCommand('script.m', 'tok123', null, true).includes("dsh_run(fullfile(dshv_upload_dir, 'script.m'), 'tok123', dshv_upload_dir, false, true)"));
});

test('looksLikeMissingHelper：识别 helper 未上传成功的报错', () => {
  assert.equal(looksLikeMissingHelper("函数或变量 'dsh_run' 无法识别。"), true);
  assert.equal(looksLikeMissingHelper("Undefined function 'dsh_run'"), true);
  assert.equal(looksLikeMissingHelper('ans = 2'), false);
  assert.equal(looksLikeMissingHelper("无法识别变量 'x'"), false, '必须提到 helper 名');
});

test('typeAndVerify：insertText 回读命中时跳过逐键输入', async () => {
  let value = '>> ' + String.fromCharCode(10);
  let typeCalls = 0;
  let insertCalls = 0;
  const fake = {
    async insertText(text: string) { insertCalls += 1; value = `>> ${text}\n`; },
    async typeText(text: string) { typeCalls += 1; value = `>> ${text}\n`; },
    async eval() { return value; },
    async press() { value = '>> ' + String.fromCharCode(10); },
  } as unknown as Cdp;
  await typeAndVerify(fake, 3, 'disp(1)', 2);
  assert.equal(insertCalls, 1);
  assert.equal(typeCalls, 0);
});

test('typeAndVerify：部分 insertText 校验失败先清行再回退 typeText', async () => {
  let value = '>> ' + String.fromCharCode(10);
  const order: string[] = [];
  const fake = {
    async insertText() { order.push('insert'); value = '>> disp(\n'; },
    async typeText(text: string) { order.push('type'); value = `>> ${text}\n`; },
    async eval() { return value; },
    async press(key: string) { order.push(key); value = '>> ' + String.fromCharCode(10); },
  } as unknown as Cdp;
  await typeAndVerify(fake, 3, 'disp(1)', 1);
  assert.deepEqual(order, ['insert', 'Escape', 'type']);
  assert.equal(value, '>> disp(1)\n');
});

test('typeAndVerify：插入后上下文失效时刷新并回读，不重复输入', async () => {
  let value = '>> ' + String.fromCharCode(10);
  let typeCalls = 0;
  let readCalls = 0;
  const fake = {
    async insertText(text: string) { value = `>> ${text}\n`; },
    async typeText() { typeCalls += 1; },
    async eval() {
      readCalls += 1;
      if (readCalls === 2) throw new Error('Cannot find context with specified id');
      return value;
    },
    async press() {},
  } as unknown as Cdp;
  let refreshes = 0;
  await typeAndVerify(fake, 3, 'disp(1)', 1, undefined, async () => { refreshes += 1; return 4; });
  assert.equal(refreshes, 1);
  assert.equal(typeCalls, 0);
});

test('typeAndVerify：取消的 insertText 不会触发 typeText 回退', async () => {
  const controller = new AbortController();
  let typeCalls = 0;
  const fake = {
    async insertText() { controller.abort(); throw new Error('aborted'); },
    async typeText() { typeCalls += 1; },
    async eval() { return '>> ' + String.fromCharCode(10); },
    async press() {},
  } as unknown as Cdp;
  await assert.rejects(typeAndVerify(fake, 3, 'disp(1)', 1, controller.signal), (error: unknown) => (error as Error).name === 'AbortError');
  assert.equal(typeCalls, 0);
});

test('buildUploadRunCommand：检索最新副本 → 临时 cd 到脚本目录运行', () => {
  const command = buildUploadRunCommand('demo.m', 'tok9', null);
  assert.ok(command.startsWith('clc; '));
  assert.ok(command.includes("dir('**/demo.m')"), '递归检索上传后的脚本');
  assert.ok(
    command.includes("if isempty(dshv_files), dshv_files = dir('/MATLAB Drive/**/demo.m'); end"),
    '当前目录子树找不到时按 Drive 根兜底检索（上传落点会漂移）',
  );
  assert.ok(command.includes('isempty(dshv_files)'), '找不到时要走 miss 分支');
  assert.ok(command.includes(`fprintf('${UPLOAD_MISS_MARKER}`), '打印可识别的 miss 标记');
  assert.ok(command.includes("[~, dshv_file_index] = max([dshv_files.datenum])"), '按最新 mtime 选副本');
  assert.ok(command.includes("dshv_script_prev_path = addpath(dshv_upload_dir, '-begin')"));
  assert.ok(command.includes('clear dshv_files dshv_file_index dshv_script_prev_path'));
  assert.ok(command.includes("dsh_run(fullfile(dshv_upload_dir, 'demo.m'), 'tok9', dshv_upload_dir, false, false)"), '默认以脚本目录为运行目录');
  assert.match(command, /clear dshv_files dshv_upload_dir$/);
  assert.ok(!command.includes('<<<DSH:E:tok9>>>'), '结束哨兵必须由碎片拼接，回显里不出现完整哨兵');
});

test('buildUploadRunCommand：cwd 覆盖运行目录并转义单引号', () => {
  const command = buildUploadRunCommand('demo.m', 'tok9', "/MATLAB Drive/it's");
  assert.ok(command.includes(`dsh_run(fullfile(dshv_upload_dir, 'demo.m'), 'tok9', '/MATLAB Drive/it''s', false, false)`));
});

test('buildUploadRunCommand：cwd + ASCII 伴随文件时复制脚本与数据到运行目录', () => {
  const command = buildUploadRunCommand('demo.m', 'tok9', '/MATLAB Drive/work', false, [], 'demo.m', ['data.csv']);
  assert.ok(
    command.includes("copyfile(fullfile(dshv_upload_dir, 'demo.m'), fullfile(dshv_alias_run_dir, 'demo.m'), 'f')"),
    '脚本也要随伴随文件一起复制到 cwd',
  );
  assert.ok(
    command.includes("copyfile(fullfile(dshv_upload_dir, 'data.csv'), fullfile(dshv_alias_run_dir, 'data.csv'), 'f')"),
    '伴随文件复制到 cwd',
  );
  assert.ok(command.includes('if ~strcmp(dshv_upload_dir, dshv_alias_run_dir)'), '上传目录与运行目录不同才复制');
  assert.ok(
    command.includes("dsh_run(fullfile(dshv_alias_run_dir, 'demo.m'), 'tok9', dshv_alias_run_dir, false, false"),
    '从复制后的目录运行脚本',
  );
});
