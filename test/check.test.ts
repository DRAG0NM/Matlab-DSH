import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
  CHECK_RESULT_BEGIN,
  CHECK_RESULT_END,
  WORKSPACE_RESULT_BEGIN,
  WORKSPACE_RESULT_END,
  buildMatlabCheckScript,
  parsePayloadFileName,
  buildOctaveCheckScript,
  buildOnlineCheckCommand,
  buildOnlineUploadedCheckCommand,
  buildOnlineWorkspaceCommand,
  buildWorkspaceScript,
  parseCodeCheckResult,
  parseWorkspaceResult,
} from '../src/matlab/check.js';
import { RUN_HELPER_VERSION } from '../src/matlab/run.js';

function stripStringsAndComments(source: string): string {
  let output = '';
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === '%') {
      while (index < source.length && source[index] !== '\n' && source[index] !== '\r') index += 1;
      output += '\n';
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
      output += ' ';
      continue;
    }
    output += source[index];
  }
  return output;
}

function assertNoLeadingUnderscoreIdentifier(source: string): void {
  assert.doesNotMatch(stripStringsAndComments(source), /(?:^|[^A-Za-z0-9_])_[A-Za-z0-9_]*/m);
}

test('checkcode payload：解析结构化问题、可选字段和后端标识', () => {
  const text = `${CHECK_RESULT_BEGIN}\n${JSON.stringify({
    ok: true,
    issues: [
      { line: 7, column: 3, id: 'INUSD', severity: 'warning', message: '变量未使用' },
      { line: 9, severity: 'error', message: '语法错误' },
    ],
    count: 2,
    summary: '2 条静态诊断',
    backend: 'online',
    notes: [],
  })}\n${CHECK_RESULT_END}`;
  assert.deepEqual(parseCodeCheckResult(text), {
    issues: [
      { line: 7, column: 3, id: 'INUSD', severity: 'warning', message: '变量未使用' },
      { line: 9, severity: 'error', message: '语法错误' },
    ],
    count: 2,
    summary: '2 条静态诊断',
    backend: 'online',
    notes: [],
  });
});

test('checkcode payload：零问题明确表示无告警，诊断错误保持结构化，截断 payload 拒绝', () => {
  const text = `${CHECK_RESULT_BEGIN}{"ok":true,"issues":[],"count":0,"backend":"local","notes":[]}${CHECK_RESULT_END}`;
  assert.equal(parseCodeCheckResult(text).summary, '没有静态诊断告警。');
  const failed = parseCodeCheckResult(`${CHECK_RESULT_BEGIN}{"ok":false,"issues":[{"line":0,"id":"CHECKCODE_ERROR","severity":"error","message":"语法损坏"}],"count":1,"notes":["语法损坏"]}${CHECK_RESULT_END}`);
  assert.equal(failed.issues[0].severity, 'error');
  assert.equal(failed.issues[0].message, '语法损坏');
  assert.throws(() => parseCodeCheckResult(`${CHECK_RESULT_BEGIN}{"issues":[]}`), /格式不完整/);
});

test('Octave fallback：只调用解析器入口，不执行 run 或 source', () => {
  const source = buildOctaveCheckScript("C:\\tmp\\test's.m");
  assert.ok(source.includes("feval('__parse_file__', dshv_target)"));
  assert.ok(source.includes('不提供 MATLAB checkcode 风格性能 lint'));
  const code = stripStringsAndComments(source);
  assert.doesNotMatch(code, /\b(run|source)\s*\(/);
  assertNoLeadingUnderscoreIdentifier(source);
});

test('Online 与 Local 生成的 Wave 2 MATLAB 代码没有非法标识符', () => {
  const snippets = [
    buildMatlabCheckScript("C:\\tmp\\test's.m"),
    buildOctaveCheckScript('script.m'),
    buildOnlineCheckCommand('/MATLAB Drive/script.m', 'tok123'),
    buildOnlineUploadedCheckCommand('dsh_check_ab123.m', 'tok123'),
    buildOnlineWorkspaceCommand('ab123'),
    buildWorkspaceScript("C:\\tmp\\workspace's.mat"),
  ];
  for (const snippet of snippets) assertNoLeadingUnderscoreIdentifier(snippet);
});

test('Online 检查与工作区命令保持单行', () => {
  const commands = [
    buildOnlineCheckCommand('/MATLAB Drive/script.m', 'tok123'),
    buildOnlineUploadedCheckCommand('dsh_check_ab123.m', 'tok123'),
    buildOnlineWorkspaceCommand('ab123'),
  ];
  for (const command of commands) assert.doesNotMatch(command, /[\r\n]/);
  assert.match(buildOnlineUploadedCheckCommand('dsh_check_ab123.m', 'tok123'), /dshv_ok = false/);
});

test('Online 检查与工作区命令写入结果文件时保留 base 中的 ans', () => {
  const cases = [
    [buildOnlineCheckCommand('/MATLAB Drive/script.m', 'tok123'), 'dshv'],
    [buildOnlineUploadedCheckCommand('dsh_check_ab123.m', 'tok123'), 'dshv'],
    [buildOnlineWorkspaceCommand('tok123'), 'dshv_workspace_tok123'],
  ] as const;
  for (const [command, prefix] of cases) {
    const code = stripStringsAndComments(command);
    const calls = [...code.matchAll(/(?:\b([A-Za-z]\w*)\s*=\s*)?\b(fwrite|fclose)\s*\(/g)];
    assert.deepEqual(calls.map(([, variable, fn]) => [variable, fn]), [
      [`${prefix}_written`, 'fwrite'],
      [`${prefix}_closed`, 'fclose'],
    ]);
    const cleared = [...code.matchAll(/\bclear\s+([^;]+)/g)].flatMap(([, names]) => names.trim().split(/\s+/));
    assert.ok(cleared.includes(`${prefix}_written`));
    assert.ok(cleared.includes(`${prefix}_closed`));
    assert.ok(!cleared.includes('ans'));
  }
});

test('Online check_code Unicode 路径表达式保持纯 ASCII 单行且标识符合法', () => {
  const command = buildOnlineCheckCommand('/MATLAB Drive/实验😀/检查.m', 'tok123');
  assert.match(command, /^[\x20-\x7e]+$/);
  assert.doesNotMatch(command, /[\r\n]/);
  assertNoLeadingUnderscoreIdentifier(command);
  assert.ok(command.includes('char(['));
});

test('workspace payload：只解析变量元数据', () => {
  const text = `${WORKSPACE_RESULT_BEGIN}${JSON.stringify({
    count: 1,
    totalBytes: 64,
    variables: [{ name: 'x', size: [4, 2], class: 'double', bytes: 64, global: false, sparse: false, complex: false }],
    backend: 'local',
    notes: [],
  })}${WORKSPACE_RESULT_END}`;
  assert.deepEqual(parseWorkspaceResult(text), {
    count: 1,
    totalBytes: 64,
    variables: [{ name: 'x', size: [4, 2], class: 'double', bytes: 64, global: false, sparse: false, complex: false }],
    backend: 'local',
    notes: [],
  });
});

test('MATLAB 单元素 JSON 对象与字符串会恢复成单元素列表', () => {
  const checkText = `${CHECK_RESULT_BEGIN}${JSON.stringify({
    ok: true,
    count: 1,
    issues: { line: 12, column: 4, id: 'INUSD', severity: 'warning', message: '变量未使用' },
    notes: 'checkcode 返回单条说明',
    backend: 'online',
  })}${CHECK_RESULT_END}`;
  const check = parseCodeCheckResult(checkText);
  assert.equal(check.issues.length, 1);
  assert.equal(check.issues[0].line, 12);
  assert.deepEqual(check.notes, ['checkcode 返回单条说明']);

  const workspaceText = `${WORKSPACE_RESULT_BEGIN}${JSON.stringify({
    count: 1,
    totalBytes: 8,
    variables: { name: 'x', size: [1, 1], class: 'double', bytes: 8, global: false, sparse: false, complex: false },
    notes: '一个工作区说明',
    backend: 'local',
  })}${WORKSPACE_RESULT_END}`;
  const workspace = parseWorkspaceResult(workspaceText);
  assert.equal(workspace.variables.length, 1);
  assert.equal(workspace.variables[0].name, 'x');
  assert.deepEqual(workspace.notes, ['一个工作区说明']);
});

test('结果文件哨兵：只接受安全的 MATLAB Drive 文件名', () => {
  assert.equal(parsePayloadFileName('<<<DSH:CHECK:FILE>>>dsh_check_result_ab12.json', '<<<DSH:CHECK:FILE>>>'), 'dsh_check_result_ab12.json');
  assert.throws(() => parsePayloadFileName('<<<DSH:CHECK:FILE>>>../../private.json', '<<<DSH:CHECK:FILE>>>'));
});

test('run helper 升级到 wave3-p3', () => {
  assert.equal(RUN_HELPER_VERSION, 'wave3-p3');
});

test('dsh_run：persistBase 在 base 中运行脚本，默认分支仍使用隔离函数帧', async () => {
  const helper = await readFile(new URL('../../matlab/dsh_run.m', import.meta.url), 'utf8');
  assert.match(helper, /^function dsh_run\(fname, tok, runDir, cleanupScript, persistBase,/);
  assert.ok(helper.includes("out = evalc('evalin(''base'', dshv_eval_command)')"));
  assert.ok(helper.includes("out = evalc('dsh_runIsolated(fname)')"));
  assert.ok(helper.includes('% DSH_RUN_VERSION=wave3-p3'));
  assert.ok(helper.includes('fileparts(logSourceName)'));
  assert.ok(helper.includes('onCleanup(@() cd(restoreTo))'));
  assertNoLeadingUnderscoreIdentifier(helper);
});
