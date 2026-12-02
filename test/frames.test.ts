import assert from 'node:assert/strict';
import test from 'node:test';

import { findContext, pickPage } from '../src/cdp/frames.js';
import type { ExecutionContextDescription, TargetInfo } from '../src/cdp/types.js';

function target(overrides: Partial<TargetInfo> = {}): TargetInfo {
  return {
    id: 'page-1',
    type: 'page',
    title: 'MATLAB',
    url: 'https://matlab.mathworks.com/',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/page-1',
    ...overrides,
  };
}

test('pickPage：同时开着 IDE 与 MATLAB Home 时选 IDE', () => {
  const home = target({ id: 'home', title: 'MATLAB Home' });
  const ide = target({ id: 'ide', title: 'MATLAB' });
  const picked = pickPage([home, ide]);
  assert.equal(picked.id, 'ide');
  assert.equal(picked.title, 'MATLAB');
});

test('pickPage：MATLAB Online 标题同样被当作 IDE', () => {
  const home = target({ id: 'home', title: 'MATLAB Home' });
  const online = target({ id: 'online', title: 'MATLAB Online R2026b' });
  assert.equal(pickPage([home, online]).id, 'online');
});

test('pickPage：忽略非 page 目标与没有 webSocketDebuggerUrl 的目标', () => {
  const iframe = target({ id: 'iframe', type: 'iframe' });
  const noWs = target({ id: 'no-ws', webSocketDebuggerUrl: undefined });
  const page = target({ id: 'ok' });
  assert.equal(pickPage([iframe, noWs, page]).id, 'ok');
});

test('pickPage：URL 命中 match 的页面加分', () => {
  const other = target({ id: 'other', title: 'MATLAB', url: 'https://example.com/' });
  const matlab = target({ id: 'matlab', title: 'MATLAB', url: 'https://matlab.mathworks.com/' });
  assert.equal(pickPage([other, matlab]).id, 'matlab');
  // match 可以覆盖（默认 matlab.mathworks.com）
  assert.equal(pickPage([other, matlab], 'example.com').id, 'other');
});

test('pickPage：MATLAB Home 会被普通页面压过（-4 分惩罚）', () => {
  const home = target({ id: 'home', title: 'MATLAB Home' });
  const plain = target({ id: 'plain', title: 'New Tab', url: 'https://example.com/' });
  assert.equal(pickPage([home, plain]).id, 'plain');
});

test('pickPage：一个可用 page 都没有时报错', () => {
  assert.throws(() => pickPage([]), /no page targets/);
  assert.throws(() => pickPage([target({ type: 'iframe' })]), /no page targets/);
});

function context(overrides: Partial<ExecutionContextDescription> = {}): ExecutionContextDescription {
  return { id: 1, origin: 'https://matlab.mathworks.com', auxData: { isDefault: true }, ...overrides };
}

test('findContext：不传 frameMatch 时选主框架，跳过扩展的 isolated world', () => {
  const ext = context({ id: 1, origin: 'chrome-extension://abcdef', auxData: { isDefault: true } });
  const main = context({ id: 2 });
  const ide = context({ id: 3, origin: 'https://matlab-1b.mathworks.com', auxData: { isDefault: true } });
  assert.equal(findContext([ext, main, ide])?.id, 2);
});

test('findContext：按 origin 子串匹配跨域 iframe 上下文', () => {
  const main = context({ id: 2 });
  const ide = context({ id: 3, origin: 'https://matlab-1b.mathworks.com', auxData: { isDefault: true, frameId: 'frame-ide' } });
  assert.equal(findContext([main, ide], 'matlab-1b')?.id, 3);
  assert.equal(findContext([main, ide], 'mathworks.com')?.id, 2);
});

test('findContext：isDefault 的上下文优先于同 origin 的非 default 上下文', () => {
  const isolated = context({ id: 4, origin: 'https://matlab-1b.mathworks.com', auxData: { isDefault: false } });
  const mainWorld = context({ id: 5, origin: 'https://matlab-1b.mathworks.com', auxData: { isDefault: true } });
  assert.equal(findContext([isolated, mainWorld], 'matlab-1b')?.id, 5);
});

test('findContext：frameMatch 没命中时返回 undefined', () => {
  assert.equal(findContext([context({ id: 2 })], 'not-there'), undefined);
});

test('findContext：空上下文列表返回 undefined', () => {
  assert.equal(findContext([]), undefined);
});
