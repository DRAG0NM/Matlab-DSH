import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MatlabError,
  classifyPage,
  connectionFailure,
  formatError,
  isMatlabError,
  pageStateError,
  structureError,
  timeoutError,
  type PageFacts,
} from '../src/matlab/errors.js';

function facts(overrides: Partial<PageFacts> = {}): PageFacts {
  return {
    title: 'MATLAB',
    href: 'https://matlab.mathworks.com/',
    hasPassword: false,
    hasIdeButton: false,
    ...overrides,
  };
}

test('classifyPage：有密码框就是登录页（不依赖界面文案）', () => {
  assert.equal(
    classifyPage(facts({ title: 'MathWorks Account Sign In', href: 'https://login.mathworks.com/embedded-login', hasPassword: true })),
    'signin',
  );
});

test('classifyPage：URL 是 login.mathworks.com 也判定为登录页', () => {
  assert.equal(classifyPage(facts({ href: 'https://login.mathworks.com/embedded-login/login.html' })), 'signin');
});

test('classifyPage：有「打开 MATLAB Online」按钮 = 已登录但没进 IDE', () => {
  assert.equal(classifyPage(facts({ title: 'MATLAB', hasIdeButton: true })), 'home');
});

test('classifyPage：标题是 MATLAB Home 也判定为未进 IDE（英文/中文界面都成立）', () => {
  assert.equal(classifyPage(facts({ title: 'MATLAB Home' })), 'home');
});

test('classifyPage：标题以 MATLAB 开头但既无 IDE 上下文也无按钮 = 加载中', () => {
  assert.equal(classifyPage(facts({ title: 'MATLAB' })), 'loading');
});

test('classifyPage：无关页面 = 无法识别', () => {
  assert.equal(classifyPage(facts({ title: 'New Tab', href: 'edge://newtab/' })), 'unknown');
});

test('pageStateError：每个页面状态都有可行动的错误码与提示', () => {
  const signin = pageStateError('signin', facts({ title: 'MATLAB 登录 | MATLAB 和 Simulink' }));
  assert.equal(signin.code, 'needs-login');
  assert.match(signin.message, /登录页/);
  assert.match(signin.hint ?? '', /手动登录/);

  const home = pageStateError('home');
  assert.equal(home.code, 'ide-closed');
  assert.match(home.hint ?? '', /打开 MATLAB Online/);

  const loading = pageStateError('loading');
  assert.equal(loading.code, 'ui-changed');

  const unknown = pageStateError('unknown');
  assert.equal(unknown.code, 'unknown');
});

test('structureError：列出缺失结构并给出错误码', () => {
  const error = structureError(['命令行输入区（textarea.keyCapture）']);
  assert.equal(error.code, 'ui-changed');
  assert.match(error.message, /textarea\.keyCapture/);
  assert.match(error.hint ?? '', /matlab_session_status/);
});

test('timeoutError：busy-timeout 带秒数与最后输出', () => {
  const error = timeoutError(180000, 'busy output tail');
  assert.equal(error.code, 'busy-timeout');
  assert.match(error.message, /180s/);
  assert.match(error.message, /busy output tail/);
  assert.match(error.hint ?? '', /timeoutSeconds/);
});

test('connectionFailure：cdp-unavailable 带端口与启动提示', () => {
  const error = connectionFailure(9222, new Error('fetch failed'));
  assert.equal(error.code, 'cdp-unavailable');
  assert.match(error.message, /9222/);
  assert.match(error.message, /fetch failed/);
  assert.match(error.hint ?? '', /remote-debugging-port/);
});

test('formatError：MatlabError 输出错误码 + 原因 + 下一步', () => {
  const text = formatError(new MatlabError('needs-login', '未登录', '手动登录'));
  assert.equal(text.split('\n')[0], '[needs-login] 未登录');
  assert.match(text, /下一步：手动登录/);
});

test('formatError：普通 Error 与字符串也能翻译', () => {
  assert.equal(formatError(new Error('boom')), '[unknown] boom');
  assert.equal(formatError('plain'), '[unknown] plain');
});

test('isMatlabError：只认本项目的错误类型', () => {
  assert.equal(isMatlabError(new MatlabError('unknown', 'x')), true);
  assert.equal(isMatlabError(new Error('x')), false);
  assert.equal(isMatlabError(null), false);
});
