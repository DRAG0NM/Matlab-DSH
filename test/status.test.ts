import assert from 'node:assert/strict';
import test from 'node:test';

import { buildProbeCommand, formatStatus, parseProbeOutput, type SessionStatus } from '../src/matlab/status.js';

test('buildProbeCommand：只读、纯 ASCII、覆盖 pwd/版本/两个工具箱', () => {
  const command = buildProbeCommand();
  for (const marker of ['PWD=<', 'RELEASE=<', 'VERSION=<', 'SIGNAL=<', 'CONTROL=<', 'license(']) {
    assert.ok(command.includes(marker), `缺少 ${marker}`);
  }
  // 命令行只能逐字符敲 ASCII（中文会变成非法字符，见 docs/FINDINGS.md §8）
  assert.match(command, /^[\x20-\x7e]+$/);
  assert.ok(command.includes("fprintf('PWD=<%s>\\n', pwd)"), 'PWD 用可用换行转义');
});

test('parseProbeOutput：解析探针结果', () => {
  const text = [
    'PWD=</MATLAB Drive/实验1>',
    'RELEASE=<(R2026b)>',
    'VERSION=<26.1.0.123456>',
    'SIGNAL=<1>',
    'CONTROL=<0>',
  ].join('\n');
  assert.deepEqual(parseProbeOutput(text), {
    pwd: '/MATLAB Drive/实验1',
    // ver('MATLAB').Release 实测带括号，解析时剥掉
    release: 'R2026b',
    version: '26.1.0.123456',
    signalToolbox: true,
    controlToolbox: false,
    error: '',
  });
});

test('parseProbeOutput：没有 PWD 标记时返回 null（命令没真正执行）', () => {
  assert.equal(parseProbeOutput('>> clc; fprintf...'), null);
});

test('parseProbeOutput：探针自身的错误也会带出来', () => {
  const text = ['PWD=</MATLAB Drive>', 'PROBE_ERROR=<未定义函数或变量>'].join('\n');
  assert.equal(parseProbeOutput(text)?.error, '未定义函数或变量');
});

function status(overrides: Partial<SessionStatus> = {}): SessionStatus {
  return {
    state: 'ready',
    pageTitle: 'MATLAB',
    pageUrl: 'https://matlab.mathworks.com/',
    frame: 'matlab-1b',
    build: 'R427387d161',
    buildKnown: true,
    structures: { commandWindow: true, commandWindowView: true, liveOutput: true },
    server: null,
    notes: [],
    ...overrides,
  };
}

test('formatStatus：就绪态渲染构建哈希与结构检查', () => {
  const text = formatStatus(status());
  assert.match(text, /状态：就绪/);
  assert.match(text, /R427387d161（已验证）/);
  assert.match(text, /命令行输入区 ✓/);
});

test('formatStatus：未验证构建要明确提示', () => {
  const text = formatStatus(status({ build: 'Rdeadbeef', buildKnown: false, notes: ['构建 Rdeadbeef 未列入已验证表'] }));
  assert.match(text, /Rdeadbeef（未验证）/);
  assert.match(text, /注意：构建 Rdeadbeef 未列入已验证表/);
});

test('formatStatus：深度探针结果包含工作目录、版本与工具箱', () => {
  const text = formatStatus(
    status({
      server: {
        pwd: '/MATLAB Drive/实验1',
        release: 'R2026b',
        version: '26.1.0.1',
        signalToolbox: true,
        controlToolbox: false,
        error: '',
      },
    }),
  );
  assert.match(text, /工作目录：\/MATLAB Drive\/实验1/);
  assert.match(text, /MATLAB：R2026b（26\.1\.0\.1）/);
  assert.match(text, /Signal ✓ \/ Control ✗/);
});

test('formatStatus：未登录态不渲染 IDE 构建', () => {
  const text = formatStatus(status({ state: 'needs-login', build: '', buildKnown: false }));
  assert.match(text, /状态：未登录/);
  assert.ok(!text.includes('IDE 构建'));
});
