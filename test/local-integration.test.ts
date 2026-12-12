import assert from 'node:assert/strict';
import { spawn, type SpawnOptions } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { MatlabError } from '../src/matlab/errors.js';
import { buildMatlabCheckFileScript, buildWorkspaceScript } from '../src/matlab/check.js';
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

test('fake-engine：本地静态诊断 driver 写出结构化 checkcode 结果且不执行目标脚本', async (t) => {
  const dir = await tempDir(t);
  const resultPath = join(dir, 'dsh_check_result_test.json');
  const payload = '{"ok":true,"issues":[],"count":0,"summary":"没有静态诊断告警。","backend":"local","notes":[]}';
  const result = await runLocal(
    codeRun({ code: buildMatlabCheckFileScript(join(dir, 'target.m'), resultPath), transient: true }),
    deps({ DSH_FAKE_CHECK_PAYLOAD: payload }),
  );
  assert.equal(await readFile(resultPath, 'utf8'), payload);
  const driverName = (await readdir(result.workDir)).find((name) => /^dsh_local_driver_.*\.m$/.test(name));
  assert.ok(driverName);
  const driver = await readFile(join(result.workDir, 'main.m'), 'utf8');
  assert.ok(driver.includes('checkcode(dshv_target'));
  assert.ok(!driver.includes('run(dshv_target'));
  await rm(result.workDir, { recursive: true, force: true });
});

test('fake-engine：持久化工作区清单仅写 JSON 元数据文件', async (t) => {
  const dir = await tempDir(t);
  const payload = '{"count":1,"totalBytes":8,"variables":[{"name":"x","size":[1,1],"class":"double","bytes":8}],"backend":"local","notes":[]}';
  const result = await runLocal(
    codeRun({ code: buildWorkspaceScript(join(dir, 'workspace.mat')), transient: true }),
    deps({ DSH_FAKE_WORKSPACE_PAYLOAD: payload }),
  );
  assert.equal(await readFile(join(result.workDir, 'dsh_workspace_result.json'), 'utf8'), payload);
  const driverName = (await readdir(result.workDir)).find((name) => /^dsh_local_driver_.*\.m$/.test(name));
  assert.ok(driverName);
  const driver = await readFile(join(result.workDir, 'main.m'), 'utf8');
  assert.ok(driver.includes("whos('-file'"));
  await rm(result.workDir, { recursive: true, force: true });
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

test('runLocal：record 调用按 FIFO 排队，取消等待者不会击穿互斥锁', async (t) => {
  const dir = await tempDir(t);
  let active = 0;
  let maximumActive = 0;
  const entered: string[] = [];
  const spawnImpl = ((file: string, args: readonly string[], options: SpawnOptions) => {
    const marker = String(args.at(-1)).includes('dsh_local_driver_') ? String(args.at(-1)).slice(-12) : 'engine';
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    entered.push(marker);
    const child = spawn(file, [...args], options);
    child.once('close', () => { active -= 1; });
    return child;
  }) as LocalRunDeps['spawnImpl'];
  const first = runLocal(codeRun({ cwd: dir }), deps({ DSH_FAKE_SLEEP: '300' }, { spawnImpl }));
  await new Promise((resolve) => setTimeout(resolve, 60));
  const controller = new AbortController();
  const second = runLocal(codeRun({ cwd: dir, signal: controller.signal }), deps({ DSH_FAKE_SLEEP: '20' }, { spawnImpl }));
  const third = runLocal(codeRun({ cwd: dir }), deps({ DSH_FAKE_SLEEP: '20' }, { spawnImpl }));
  const fourth = runLocal(codeRun({ cwd: dir }), deps({ DSH_FAKE_SLEEP: '20' }, { spawnImpl }));
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(second, (error: unknown) => error instanceof Error && error.name === 'AbortError');
  await Promise.all([first, third, fourth]);
  assert.equal(maximumActive, 1);
  assert.equal(entered.length, 3);
});

test('runLocal：pre-aborted 等待者不会释放前序锁并击穿后继调用', async (t) => {
  const dir = await tempDir(t);
  let active = 0;
  let maximumActive = 0;
  const spawnImpl = ((file: string, args: readonly string[], options: SpawnOptions) => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    const child = spawn(file, [...args], options);
    child.once('close', () => { active -= 1; });
    return child;
  }) as LocalRunDeps['spawnImpl'];
  const first = runLocal(
    codeRun({ cwd: dir }),
    deps({ DSH_FAKE_SLEEP: '250' }, { spawnImpl }),
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  const second = runLocal(
    codeRun({ cwd: dir, signal: AbortSignal.abort() }),
    deps({ DSH_FAKE_SLEEP: '20' }, { spawnImpl }),
  );
  const third = runLocal(
    codeRun({ cwd: dir }),
    deps({ DSH_FAKE_SLEEP: '20' }, { spawnImpl }),
  );
  await assert.rejects(second, (error: unknown) => error instanceof Error && error.name === 'AbortError');
  await Promise.all([first, third]);
  assert.equal(maximumActive, 1);
});

test('runLocal file 模式：脚本路径含单引号时 driver 两层字面量均正确转义', async (t) => {
  const dir = await tempDir(t);
  const source = join(dir, "it's.m");
  await writeFile(source, "disp('quoted')", 'utf8');
  for (const persistWorkspace of [false, true]) {
    const result = await runLocal(
      { mode: 'file', main: source, timeoutMs: 5000, engine: ENGINE, persistWorkspace, workspaceDir: join(dir, `workspace-${persistWorkspace}`) },
      deps({ DSH_FAKE_SNAPSHOT_CONTENT: persistWorkspace ? 'snapshot' : undefined }),
    );
    const driver = (await readdir(result.workDir)).find((name) => /^dsh_local_driver_.*\.m$/.test(name));
    assert.ok(driver);
    const text = await readFile(join(result.workDir, driver), 'utf8');
    assert.ok(text.includes("it''''s.m"), 'driver path must double the apostrophe through both MATLAB string layers');
  }
});

test('runLocal persistWorkspace：跨调用装载并原子替换 MAT 快照', async (t) => {
  const dir = await tempDir(t);
  const workspaceDir = join(dir, 'workspace');
  const snapshotPath = join(workspaceDir, 'workspace.mat');
  const first = await runLocal(
    codeRun({ persistWorkspace: true, workspaceDir }),
    deps({ DSH_FAKE_SNAPSHOT_CONTENT: 'first snapshot' }),
  );
  assert.equal(await readFile(snapshotPath, 'utf8'), 'first snapshot');
  const second = await runLocal(
    codeRun({ persistWorkspace: true, workspaceDir }),
    deps({ DSH_FAKE_EXPECT_SNAPSHOT: '1', DSH_FAKE_SNAPSHOT_CONTENT: 'second snapshot' }),
  );
  assert.match(second.output, /SNAPSHOT=first snapshot/);
  assert.equal(await readFile(snapshotPath, 'utf8'), 'second snapshot');
  const driver = (await readdir(second.workDir)).find((name) => /^dsh_local_driver_.*\.m$/.test(name));
  assert.ok(driver);
  const source = await readFile(join(second.workDir, driver), 'utf8');
  assert.ok(source.includes(`load('${snapshotPath}')`));
  assert.match(source, /dsh_local_save_workspace\('.*workspace-[A-Za-z0-9]+\.next\.mat'/);
  assert.ok(source.includes("save(path, '-struct', 'dshl_internal_empty', '-v7')"));
  assert.ok(source.includes("dshl_internal_plainClass = {'double','single','logical','char','string','sq_string','cell','struct','int8','uint8','int16','uint16','int32','uint32','int64','uint64'}"));
  const plainClassGuard = source.indexOf('if ~any(strcmp(dshl_internal_class, dshl_internal_plainClass))');
  const figureHandleCheck = source.indexOf('any(ishandle(');
  assert.ok(plainClassGuard >= 0 && figureHandleCheck > plainClassGuard, 'ishandle 只在排除数值、字符、cell 与 struct 类型后调用');
  assert.ok(source.includes("strncmp(dshl_internal_name, 'dshl_internal_', 14)"));
  assert.doesNotMatch(matlabCodeWithoutStringsAndComments(source), /(?:^|[^A-Za-z0-9_])_[A-Za-z][A-Za-z0-9_]*/m);
  assert.notEqual(first.workDir, second.workDir);
});

test('runLocal persistWorkspace：默认关闭时不创建快照', async (t) => {
  const dir = await tempDir(t);
  const workspaceDir = join(dir, 'workspace');
  const result = await runLocal(codeRun({ workspaceDir }), deps({ DSH_FAKE_SNAPSHOT_CONTENT: 'ignored' }));
  assert.equal(existsSync(workspaceDir), false);
  const driver = (await readdir(result.workDir)).find((name) => /^dsh_local_driver_.*\.m$/.test(name));
  assert.ok(driver);
  const source = await readFile(join(result.workDir, driver), 'utf8');
  assert.ok(!source.includes('dsh_local_save_workspace'));
});

test('runLocal persistWorkspace：快照失败保留旧状态，跳过原因进入 notes', async (t) => {
  const dir = await tempDir(t);
  const workspaceDir = join(dir, 'workspace');
  await mkdir(workspaceDir, { recursive: true });
  const snapshotPath = join(workspaceDir, 'workspace.mat');
  await writeFile(snapshotPath, 'old snapshot');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180);
  try {
    await assert.rejects(
      () => runLocal(
        codeRun({ persistWorkspace: true, workspaceDir, signal: controller.signal }),
        deps({ DSH_FAKE_SLEEP: '5000' }),
      ),
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    );
  } finally {
    clearTimeout(timer);
  }
  assert.equal(await readFile(snapshotPath, 'utf8'), 'old snapshot');

  await assert.rejects(
    () => runLocal(
      codeRun({ persistWorkspace: true, workspaceDir, timeoutMs: 180 }),
      deps({ DSH_FAKE_SLEEP: '5000' }),
    ),
    (error: unknown) => error instanceof MatlabError && error.code === 'busy-timeout',
  );
  assert.equal(await readFile(snapshotPath, 'utf8'), 'old snapshot');

  const failedEngine = await runLocal(
    codeRun({ persistWorkspace: true, workspaceDir }),
    deps({ DSH_FAKE_EXIT: '3', DSH_FAKE_SNAPSHOT_CONTENT: 'must not commit' }),
  );
  assert.ok(failedEngine.notes.some((note) => /保留了上一次工作区快照/.test(note)));
  assert.equal(await readFile(snapshotPath, 'utf8'), 'old snapshot');

  const result = await runLocal(
    codeRun({ persistWorkspace: true, workspaceDir }),
    deps({ DSH_FAKE_SNAPSHOT_NOTE: 'callback 已跳过：函数句柄' }),
  );
  assert.ok(result.notes.some((note) => /callback 已跳过：函数句柄/.test(note)));
  assert.equal(await readFile(snapshotPath, 'utf8'), 'EMPTY MAT SNAPSHOT');
});

test('runLocal persistWorkspace：同一快照路径的并发调用串行执行', async (t) => {
  const dir = await tempDir(t);
  const workspaceDir = join(dir, 'workspace');
  let active = 0;
  let maximumActive = 0;
  const spawnImpl = ((file: string, args: readonly string[], options: SpawnOptions) => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    const child = spawn(file, [...args], options);
    child.once('close', () => { active -= 1; });
    return child;
  }) as LocalRunDeps['spawnImpl'];
  const run = (content: string) => runLocal(
    codeRun({ persistWorkspace: true, workspaceDir }),
    deps({ DSH_FAKE_SLEEP: '100', DSH_FAKE_SNAPSHOT_CONTENT: content }, { spawnImpl }),
  );
  await Promise.all([run('first'), run('second')]);
  assert.equal(maximumActive, 1);
  assert.equal(await readFile(join(workspaceDir, 'workspace.mat'), 'utf8'), 'second');
});

test('runLocal persistWorkspace：transient 调用也与记录调用共享快照锁', async (t) => {
  const dir = await tempDir(t);
  const workspaceDir = join(dir, 'workspace');
  let active = 0;
  let maximumActive = 0;
  const spawnImpl = ((file: string, args: readonly string[], options: SpawnOptions) => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    const child = spawn(file, [...args], options);
    child.once('close', () => { active -= 1; });
    return child;
  }) as LocalRunDeps['spawnImpl'];
  const transient = runLocal(
    codeRun({ persistWorkspace: true, workspaceDir, transient: true }),
    deps({ DSH_FAKE_SLEEP: '120', DSH_FAKE_SNAPSHOT_CONTENT: 'transient' }, { spawnImpl }),
  );
  const recorded = runLocal(
    codeRun({ persistWorkspace: true, workspaceDir }),
    deps({ DSH_FAKE_SLEEP: '20', DSH_FAKE_SNAPSHOT_CONTENT: 'recorded' }, { spawnImpl }),
  );
  await Promise.all([transient, recorded]);
  assert.equal(maximumActive, 1);
  assert.equal(await readFile(join(workspaceDir, 'workspace.mat'), 'utf8'), 'recorded');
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
