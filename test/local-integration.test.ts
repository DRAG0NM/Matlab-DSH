import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { MatlabError } from '../src/matlab/errors.js';
import {
  captureLocalFigures,
  getLastLocalRun,
  readLocalFile,
  runLocal,
  type LocalEngine,
  type LocalRunDeps,
  type LocalRunOptions,
} from '../src/matlab/local.js';

/** 编译产物在 .test-build/test/，仓库根在再上两级。 */
const FAKE_ENGINE = fileURLToPath(new URL('../../test/fixtures/fake-engine.mjs', import.meta.url));
const ENGINE: LocalEngine = { kind: 'matlab', executable: 'fake-engine', source: 'explicit' };

/** 注入假引擎：保留真引擎的参数形状（-batch / --eval）。 */
function deps(fakeEnv: NodeJS.ProcessEnv, extra: Partial<LocalRunDeps> = {}): LocalRunDeps {
  return {
    command: (engine, batchExpr) => ({
      file: process.execPath,
      args: [FAKE_ENGINE, engine.kind === 'octave' ? '--eval' : '-batch', batchExpr],
    }),
    env: { ...process.env, ...fakeEnv },
    ...extra,
  };
}

function codeRun(overrides: Partial<LocalRunOptions> = {}): LocalRunOptions {
  return { mode: 'code', code: "disp('hi')", timeoutMs: 5000, engine: ENGINE, ...overrides };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilGone(pid: number, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !processAlive(pid);
}

async function waitForPidFile(path: string, timeoutMs = 2000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const value = Number(readFileSync(path, 'utf8').trim());
      if (Number.isInteger(value) && value > 0) return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`假引擎没有写出 pid 文件：${path}`);
}

async function tempDir(t: { after: (fn: () => Promise<void> | void) => void }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-local-integration-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('runLocal code 模式：中文 UTF-8 日志、fullChars、图窗宽高', async (t) => {
  t.after(async () => {
    const run = getLastLocalRun();
    if (run) await rm(run.workDir, { recursive: true, force: true });
  });
  const text = '结果：中文 ✓\nans = 42\n';
  const result = await runLocal(
    codeRun(),
    deps({ DSH_FAKE_OUTPUT: text, DSH_FAKE_FIGURES: '2', DSH_FAKE_WIDTH: '120', DSH_FAKE_HEIGHT: '80' }),
  );

  const expected = `${text}MAIN=1\n`;
  assert.equal(result.output, expected);
  assert.equal(result.fullChars, expected.length);
  assert.equal(await readFile(result.logPath, 'utf8'), expected);
  assert.equal(result.figures.length, 2);
  assert.deepEqual(
    result.figures.map((figure) => [figure.label, figure.width, figure.height, figure.file]),
    [
      ['Figure 1', 120, 80, 'fig_1.png'],
      ['Figure 2', 120, 80, 'fig_2.png'],
    ],
  );
  assert.ok(result.figures.every((figure) => figure.bytes > 0));
});

test('runLocal file 模式：main+files 复制进工作目录，脚本能读到相对路径数据', async (t) => {
  const dir = await tempDir(t);
  const main = join(dir, 'demo.m');
  const data = join(dir, 'data.csv');
  await writeFile(main, "disp('demo')", 'utf8');
  await writeFile(data, 'a,b\n1,2\n', 'utf8');

  const result = await runLocal(
    { mode: 'file', main, files: [data], timeoutMs: 5000, engine: ENGINE },
    deps({ DSH_FAKE_OUTPUT: 'SUM=10\n', DSH_FAKE_CHECK_FILE: 'data.csv' }),
  );
  assert.match(result.output, /SUM=10/);
  assert.match(result.output, /CHECK=a,b/);
  assert.match(result.output, /MAIN=1/);
  assert.equal(result.figures.length, 0);
});

test('runLocal 非零退出：有 output.log 仍返回正文并附 note', async (t) => {
  const result = await runLocal(
    codeRun(),
    deps({ DSH_FAKE_OUTPUT: 'partial output\n', DSH_FAKE_EXIT: '3' }),
  );
  assert.match(result.output, /partial output/);
  assert.ok(result.notes.some((note) => /退出码 3/.test(note)));

  await assert.rejects(
    () => runLocal(codeRun(), deps({ DSH_FAKE_NO_LOG: '1', DSH_FAKE_EXIT: '3' })),
    (error: unknown) =>
      error instanceof MatlabError && error.code === 'unknown' && /本地引擎退出码 3/.test(error.message),
  );
  t.diagnostic('非零退出两条路径均已覆盖');
});

test('runLocal 超时：快速抛 busy-timeout 并杀掉子进程', async (t) => {
  const dir = await tempDir(t);
  const pidFile = join(dir, 'pid.txt');
  const started = Date.now();
  await assert.rejects(
    () =>
      runLocal(
        codeRun({ timeoutMs: 400 }),
        deps({ DSH_FAKE_SLEEP: '5000', DSH_FAKE_PIDFILE: pidFile }),
      ),
    (error: unknown) => error instanceof MatlabError && error.code === 'busy-timeout',
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, `超时没有及时返回：${elapsed}ms`);
  const pid = await waitForPidFile(pidFile);
  assert.equal(await waitUntilGone(pid), true, `子进程 ${pid} 仍活着（整棵进程树没有被强杀）`);
});

test('runLocal 取消：AbortSignal 中止并杀掉子进程', async (t) => {
  const dir = await tempDir(t);
  const pidFile = join(dir, 'pid.txt');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 200);
  try {
    await assert.rejects(
      () =>
        runLocal(
          codeRun({ timeoutMs: 10000, signal: controller.signal }),
          deps({ DSH_FAKE_SLEEP: '5000', DSH_FAKE_PIDFILE: pidFile }),
        ),
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    );
  } finally {
    clearTimeout(timer);
  }
  const pid = await waitForPidFile(pidFile);
  assert.equal(await waitUntilGone(pid), true, `子进程 ${pid} 在取消后仍活着`);
});

test('captureLocalFigures / readLocalFile：读取上一次运行的 PNG 与 output.log', async (t) => {
  t.after(async () => {
    const run = getLastLocalRun();
    if (run) await rm(run.workDir, { recursive: true, force: true });
  });
  const text = 'capture me\n';
  const result = await runLocal(
    codeRun(),
    deps({ DSH_FAKE_OUTPUT: text, DSH_FAKE_FIGURES: '2', DSH_FAKE_WIDTH: '40', DSH_FAKE_HEIGHT: '20' }),
  );

  const captured = await captureLocalFigures();
  assert.equal(captured.total, 2);
  assert.equal(captured.figures.length, 2);
  assert.equal(captured.note, '');

  const second = await captureLocalFigures({ figure: 2 });
  assert.deepEqual(second.figures.map((figure) => figure.label), ['Figure 2']);

  const read = await readLocalFile(result.logPath);
  assert.equal(read.attempts, 1);
  assert.equal(read.savedPath, result.logPath);
  assert.equal(read.data.toString('utf8'), `${text}MAIN=1\n`);
});

test('readLocalFile：不传 cwd 时相对路径回退到上一次运行的临时工作目录', async (t) => {
  t.after(async () => {
    const run = getLastLocalRun();
    if (run) await rm(run.workDir, { recursive: true, force: true });
  });
  const content = 'a,b\n1,2\n';
  const result = await runLocal(
    codeRun(),
    deps({ DSH_FAKE_WRITE_FILE: `out.csv:${content}` }),
  );

  const expectedPath = join(result.workDir, 'out.csv');
  assert.equal(existsSync(expectedPath), true);
  const read = await readLocalFile('out.csv');
  assert.equal(read.attempts, 1);
  assert.equal(read.data.toString('utf8'), content);
  assert.equal(read.savedPath, expectedPath);
});

test('runLocal：下一次运行开始时清理上一次的工作目录', async (t) => {
  t.after(async () => {
    const run = getLastLocalRun();
    if (run) await rm(run.workDir, { recursive: true, force: true });
  });
  const first = await runLocal(codeRun(), deps({ DSH_FAKE_OUTPUT: 'first\n' }));
  assert.equal(existsSync(first.workDir), true);

  const second = await runLocal(codeRun(), deps({ DSH_FAKE_OUTPUT: 'second\n' }));
  assert.notEqual(first.workDir, second.workDir);
  assert.equal(existsSync(first.workDir), false);
  assert.equal(existsSync(second.workDir), true);
});

test('runLocal spawn ENOENT：抛 local-unavailable', async () => {
  const missing = join(tmpdir(), `dsh-fake-engine-missing-${Date.now()}`);
  await assert.rejects(
    () =>
      runLocal(
        codeRun(),
        deps({}, { command: () => ({ file: missing, args: [] }) }),
      ),
    (error: unknown) => error instanceof MatlabError && error.code === 'local-unavailable',
  );
});
