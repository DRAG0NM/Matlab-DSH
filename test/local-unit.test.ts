import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { resolveBackend, type BackendConfig } from '../src/matlab/backend.js';
import { MatlabError } from '../src/matlab/errors.js';
import {
  LOCAL_PROBE_CODE,
  captureLocalFigures,
  detectMatlabMcpServer,
  discoverLocalEngine,
  parseLocalProbeOutput,
  parsePngSize,
  probeLocalSession,
  readLocalFile,
  truncateLocalOutput,
  type LocalEngine,
  type LocalRunRecord,
} from '../src/matlab/local.js';
import { parseOmittedChars } from '../src/matlab/run.js';
import { formatStatus } from '../src/matlab/status.js';

const MATLAB: LocalEngine = { kind: 'matlab', executable: 'C:\\tools\\matlab.exe', source: 'explicit' };
const OCTAVE: LocalEngine = { kind: 'octave', executable: '/usr/bin/octave-cli', source: 'path' };

function backend(overrides: Partial<BackendConfig> = {}): BackendConfig {
  return {
    backend: 'auto',
    localEngine: 'auto',
    localExecutable: '',
    cdpPort: 9222,
    frame: 'matlab-1b',
    timeoutSeconds: 180,
    ...overrides,
  };
}

async function tempDir(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-local-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('discoverLocalEngine：显式路径有效时按文件名判断引擎类型', async () => {
  const matlab = await discoverLocalEngine(
    { engine: 'auto', executable: 'C:\\tools\\matlab.exe' },
    { platform: 'win32', env: {}, fileExists: (path) => path === 'C:\\tools\\matlab.exe' },
  );
  assert.deepEqual(matlab, { kind: 'matlab', executable: 'C:\\tools\\matlab.exe', source: 'explicit' });

  const octave = await discoverLocalEngine(
    { engine: 'auto', executable: 'C:\\tools\\octave-cli.exe' },
    { platform: 'win32', env: {}, fileExists: (path) => path === 'C:\\tools\\octave-cli.exe' },
  );
  assert.equal(octave?.kind, 'octave');

  // 文件名判断不了时按 engine 选项（默认 matlab）。
  const unknown = await discoverLocalEngine(
    { engine: 'octave', executable: 'C:\\tools\\engine.exe' },
    { platform: 'win32', env: {}, fileExists: () => true },
  );
  assert.equal(unknown?.kind, 'octave');
});

test('discoverLocalEngine：显式路径无效抛 local-unavailable', async () => {
  await assert.rejects(
    () => discoverLocalEngine({ engine: 'auto', executable: 'C:\\missing\\matlab.exe' }, {
      platform: 'win32',
      env: {},
      fileExists: () => false,
    }),
    (error: unknown) =>
      error instanceof MatlabError &&
      error.code === 'local-unavailable' &&
      /C:\\missing\\matlab\.exe/.test(error.message),
  );
});

test('discoverLocalEngine：POSIX 显式路径还要可执行位', async () => {
  await assert.rejects(
    () =>
      discoverLocalEngine(
        { engine: 'auto', executable: '/usr/local/bin/matlab' },
        { platform: 'linux', env: {}, fileExists: () => true, isExecutable: () => false },
      ),
    (error: unknown) => error instanceof MatlabError && error.code === 'local-unavailable',
  );
});

test('discoverLocalEngine：PATH 命中且 engine 过滤生效', async () => {
  const env = { PATH: '/opt/bin:/usr/bin' };
  const files = new Set(['/opt/bin/matlab', '/usr/bin/octave-cli']);
  const deps = {
    platform: 'linux' as const,
    env,
    fileExists: (path: string) => files.has(path),
    isExecutable: (path: string) => files.has(path),
    readDir: () => [],
  };
  const auto = await discoverLocalEngine({ engine: 'auto', executable: '' }, deps);
  assert.deepEqual(auto, { kind: 'matlab', executable: '/opt/bin/matlab', source: 'path' });

  const octave = await discoverLocalEngine({ engine: 'octave', executable: '' }, deps);
  assert.deepEqual(octave, { kind: 'octave', executable: '/usr/bin/octave-cli', source: 'path' });
});

test('discoverLocalEngine：Windows 常见目录取版本最大的 MATLAB', async () => {
  const found = 'C:\\Program Files\\MATLAB\\R2026b\\bin\\matlab.exe';
  const engine = await discoverLocalEngine(
    { engine: 'matlab', executable: '' },
    {
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files' },
      fileExists: (path) => path === found,
      readDir: (path) => (path === 'C:\\Program Files\\MATLAB' ? ['R2025a', 'R2026b', 'R2024b', 'notes'] : []),
    },
  );
  assert.deepEqual(engine, { kind: 'matlab', executable: found, source: 'common' });
});

test('discoverLocalEngine：Windows 常见目录找 Octave', async () => {
  const found = 'C:\\Program Files\\GNU Octave\\Octave-9.2.0\\mingw64\\bin\\octave-cli.exe';
  const engine = await discoverLocalEngine(
    { engine: 'octave', executable: '' },
    {
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files' },
      fileExists: (path) => path === found,
      readDir: (path) =>
        path === 'C:\\Program Files\\GNU Octave' ? ['Octave-8.4.0', 'Octave-9.2.0'] : [],
    },
  );
  assert.deepEqual(engine, { kind: 'octave', executable: found, source: 'common' });
});

test('discoverLocalEngine：macOS 与 Linux 常见目录同样按版本取最新', async () => {
  const macFound = '/Applications/MATLAB_R2026a.app/bin/matlab';
  const mac = await discoverLocalEngine(
    { engine: 'matlab', executable: '' },
    {
      platform: 'darwin',
      env: { PATH: '' },
      fileExists: (path) => path === macFound,
      isExecutable: () => true,
      readDir: (path) => (path === '/Applications' ? ['MATLAB_R2026a.app', 'MATLAB_R2024b.app'] : []),
    },
  );
  assert.deepEqual(mac, { kind: 'matlab', executable: macFound, source: 'common' });

  const linuxFound = '/usr/local/MATLAB/R2026b/bin/matlab';
  const linux = await discoverLocalEngine(
    { engine: 'matlab', executable: '' },
    {
      platform: 'linux',
      env: { PATH: '' },
      fileExists: (path) => path === linuxFound,
      isExecutable: () => true,
      readDir: (path) => (path === '/usr/local/MATLAB' ? ['R2025a', 'R2026b'] : []),
    },
  );
  assert.deepEqual(linux, { kind: 'matlab', executable: linuxFound, source: 'common' });
});

test('discoverLocalEngine：都没有时返回 null', async () => {
  const engine = await discoverLocalEngine(
    { engine: 'auto', executable: '' },
    { platform: 'linux', env: { PATH: '/none' }, fileExists: () => false, isExecutable: () => false, readDir: () => [] },
  );
  assert.equal(engine, null);
});

test('detectMatlabMcpServer：PATH 命中与未命中', async () => {
  const hit = await detectMatlabMcpServer({
    platform: 'win32',
    env: { PATH: 'C:\\bin' },
    fileExists: (path) => path === 'C:\\bin\\matlab-mcp-server.cmd',
  });
  assert.equal(hit, 'C:\\bin\\matlab-mcp-server.cmd');

  const miss = await detectMatlabMcpServer({
    platform: 'win32',
    env: { PATH: 'C:\\bin' },
    fileExists: () => false,
  });
  assert.equal(miss, null);
});

test('parsePngSize：读 PNG 头的宽高，非法文件返回 0x0', () => {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(640, 16);
  png.writeUInt32BE(480, 20);
  assert.deepEqual(parsePngSize(png), { width: 640, height: 480 });
  assert.deepEqual(parsePngSize(Buffer.from('not a png')), { width: 0, height: 0 });
});

test('truncateLocalOutput：超过 20000 字符时带可识别省略标记', () => {
  const full = 'x'.repeat(20005);
  const output = truncateLocalOutput(full);
  assert.ok(output.startsWith('[dsh_run] 已省略前面 5 字符'));
  assert.equal(parseOmittedChars(output), 5);
  assert.equal(output.length, 20000 + '[dsh_run] 已省略前面 5 字符\n'.length);
  assert.equal(truncateLocalOutput('short'), 'short');
});

test('readLocalFile：绝对路径 / 相对路径 / 不存在 / 超限', async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, 'out.txt');
  await writeFile(file, 'hello 本地', 'utf8');

  const absolute = await readLocalFile(file);
  assert.equal(absolute.data.toString('utf8'), 'hello 本地');
  assert.equal(absolute.attempts, 1);
  assert.equal(absolute.savedPath, file);

  const relative = await readLocalFile('out.txt', { cwd: dir });
  assert.equal(relative.data.toString('utf8'), 'hello 本地');

  await assert.rejects(
    () => readLocalFile(join(dir, 'missing.txt')),
    (error: unknown) => error instanceof MatlabError && error.code === 'read-failed',
  );

  await assert.rejects(
    () => readLocalFile(file, { maxBytes: 3 }),
    (error: unknown) => error instanceof MatlabError && error.code === 'read-failed' && /上限/.test(error.message),
  );
});

test('readLocalFile：允许非 ASCII 本地路径', async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, '数据.csv');
  await writeFile(file, 'a,b\n', 'utf8');
  const result = await readLocalFile(file);
  assert.equal(result.data.toString('utf8'), 'a,b\n');
});

function record(figures: LocalRunRecord['figures']): LocalRunRecord {
  return {
    workDir: '/tmp/run',
    logPath: '/tmp/run/artifacts/output.log',
    artifactsDir: '/tmp/run/artifacts',
    cwd: null,
    figures,
    engine: MATLAB,
  };
}

const FIGURES = [
  { label: 'Figure 1', file: 'fig_1.png', path: '/tmp/run/artifacts/fig_1.png', bytes: 10, width: 100, height: 80 },
  { label: 'Figure 2', file: 'fig_2.png', path: '/tmp/run/artifacts/fig_2.png', bytes: 20, width: 200, height: 160 },
];

test('captureLocalFigures：按序号过滤 / 无匹配 / 没有记录', async () => {
  const onlySecond = await captureLocalFigures({ figure: 2, run: record(FIGURES) });
  assert.equal(onlySecond.total, 2);
  assert.deepEqual(onlySecond.figures.map((figure) => figure.label), ['Figure 2']);
  assert.equal(onlySecond.note, '');

  await assert.rejects(
    () => captureLocalFigures({ figure: 3, run: record(FIGURES) }),
    (error: unknown) => error instanceof MatlabError && error.code === 'no-figures',
  );
  await assert.rejects(
    () => captureLocalFigures({ run: null }),
    (error: unknown) => error instanceof MatlabError && error.code === 'no-figures',
  );
});

test('captureLocalFigures：默认最多 4 张并给出与 online 一致的提示', async () => {
  const figures = Array.from({ length: 6 }, (_, index) => ({
    label: `Figure ${index + 1}`,
    file: `fig_${index + 1}.png`,
    path: `/tmp/run/artifacts/fig_${index + 1}.png`,
    bytes: 1,
    width: 1,
    height: 1,
  }));
  const captured = await captureLocalFigures({ run: record(figures) });
  assert.equal(captured.figures.length, 4);
  assert.equal(captured.total, 6);
  assert.match(captured.note, /共有 6 个图窗/);
});

test('captureLocalFigures：高 DPI 请求如实提示上次批处理实际导出分辨率', async () => {
  const captured = await captureLocalFigures({ highRes: true, dpi: 300, run: { ...record(FIGURES), exportDpi: 150 } });
  assert.match(captured.note, /以 150 dpi 导出/);
  assert.match(captured.note, /exportgraphics/);
});

test('probeLocalSession：deep 解析注入的固定输出（MATLAB）', async () => {
  const status = await probeLocalSession(MATLAB, {
    deep: true,
    deps: {
      detectMcp: async () => null,
      runProbe: async () =>
        ['26.1.0.123', 'DSH_RELEASE=<(R2026b)>', 'DSH_MVERSION=<26.1.0.123>', 'DSH_SIGNAL=<1>'].join('\n'),
    },
  });
  assert.equal(status.state, 'ready');
  assert.equal(status.backend, 'local');
  assert.equal(status.engine?.kind, 'matlab');
  assert.equal(status.engine?.version, '26.1.0.123');
  assert.equal(status.mcpServer, null);
  assert.equal(status.server, null);
  assert.deepEqual(status.structures, { commandWindow: true, commandWindowView: true, liveOutput: true });
  assert.ok(status.notes.some((note) => /R2026b/.test(note)));
  assert.ok(status.notes.some((note) => /Signal Toolbox/.test(note)));
});

test('probeLocalSession：Octave 只取版本字符串（无 license）', async () => {
  const parsed = parseLocalProbeOutput('9.2.0\n');
  assert.deepEqual(parsed, { version: '9.2.0', release: '', signalToolbox: null });
  assert.ok(LOCAL_PROBE_CODE.includes('disp(version)'));
});

test('probeLocalSession：非 deep 不执行探针，深度探针失败只写 note', async () => {
  const plain = await probeLocalSession(OCTAVE, { deps: { detectMcp: async () => '/usr/bin/matlab-mcp-server' } });
  assert.equal(plain.engine?.version, null);
  assert.equal(plain.mcpServer, '/usr/bin/matlab-mcp-server');

  const failed = await probeLocalSession(OCTAVE, {
    deep: true,
    deps: {
      detectMcp: async () => null,
      runProbe: async () => {
        throw new Error('engine exploded');
      },
    },
  });
  assert.ok(failed.notes.some((note) => /深度探针失败/.test(note)));
  assert.ok(failed.notes.some((note) => /engine exploded/.test(note)));
});

test('formatStatus：本地分支不输出空页面字段，展示引擎与 mcp', async () => {
  const status = await probeLocalSession(MATLAB, {
    deps: { detectMcp: async () => '/usr/local/bin/matlab-mcp-server' },
  });
  const text = formatStatus(status);
  assert.match(text, /后端：本地引擎（local）/);
  assert.match(text, /引擎：MATLAB — C:\\tools\\matlab\.exe/);
  assert.match(text, /已检测到官方 matlab-mcp-server/);
  assert.ok(!text.includes('页面：'));
  assert.ok(!text.includes('IDE 构建'));
});

test('resolveBackend：local 无引擎抛 local-unavailable', async () => {
  await assert.rejects(
    () => resolveBackend(backend({ backend: 'local' }), { discover: async () => null }),
    (error: unknown) => error instanceof MatlabError && error.code === 'local-unavailable',
  );
});

test('resolveBackend：auto 有引擎选本地、无引擎回退 online，online 恒 online', async () => {
  const local = await resolveBackend(backend(), { discover: async () => MATLAB });
  assert.equal(local.kind, 'local');

  const online = await resolveBackend(backend(), { discover: async () => null });
  assert.equal(online.kind, 'online');

  const forced = await resolveBackend(backend({ backend: 'online' }), {
    discover: async () => {
      throw new Error('不应被发现流程调用');
    },
  });
  assert.equal(forced.kind, 'online');
});
