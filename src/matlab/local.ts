/**
 * 本地后端：发现本机 MATLAB / GNU Octave，用子进程执行代码并收集产物。
 *
 * 与 online 后端的分工（docs/DESIGN.md「分层」）：
 *   - 不启动浏览器、不连 CDP、不接触任何凭据；
 *   - 直接 `spawn` 本机引擎的批处理/无界面模式；
 *   - 输出以 UTF-8 的 output.log 为权威（Windows 控制台编码可能是 GBK，
 *     stdout 只用于排错）；
 *   - 图窗由 driver 脚本逐个导出 PNG，截图工具读上一次运行的产物清单。
 *
 * 设计约束：
 *   - 只依赖 `node:` 内置模块；
 *   - 发现阶段不启动引擎（不做慢探测），保证 auto 后端切换足够快；
 *   - 所有外部进程调用都可通过 deps 注入，测试不需要真实 MATLAB/Octave。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, openSync } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, posix, resolve, win32 } from 'node:path';

import { abortError, parsePngSize, randomToken, throwIfAborted } from '../utils.js';
import { MatlabError, timeoutError } from './errors.js';
import { captureLimitNote, type CaptureResult } from './screenshot.js';
import type { SessionEngineInfo, SessionStatus } from './status.js';
import type { ReadRemoteResult } from './transfer.js';

/** 本地引擎类型。 */
export type LocalEngineKind = 'matlab' | 'octave';

/** `localEngine` 配置：auto 表示按 MATLAB → Octave 的顺序找。 */
export type LocalEngineOption = 'auto' | LocalEngineKind;

/** 发现到的本地引擎。`source` 只用于状态展示与排错。 */
export interface LocalEngine {
  kind: LocalEngineKind;
  executable: string;
  source: 'explicit' | 'path' | 'common';
}

/** 发现过程的入参（对应插件配置 localEngine / localExecutable）。 */
export interface LocalEngineOptions {
  engine: LocalEngineOption;
  executable: string;
}

/** 发现过程的外部依赖，测试可整体注入（默认走 node:fs / process）。 */
export interface DiscoverDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  fileExists?: (path: string) => boolean | Promise<boolean>;
  isExecutable?: (path: string) => boolean | Promise<boolean>;
  readDir?: (path: string) => string[] | Promise<string[]>;
}

/** 显式配置找不到引擎时的统一提示。 */
export const LOCAL_ENGINE_HINT =
  "安装 GNU Octave（跨平台、免费）或本地 MATLAB / 官方 matlab-mcp-server，或把 backend 设为 'online'。";

/** 构造一个 `local-unavailable` 失败。 */
export function localUnavailable(message: string, hint: string = LOCAL_ENGINE_HINT): MatlabError {
  return new MatlabError('local-unavailable', message, hint);
}

const defaultFileExists = async (path: string): Promise<boolean> => {
  try {
    await access(path, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
};

const defaultIsExecutable = async (path: string): Promise<boolean> => {
  try {
    await access(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const defaultReadDir = async (path: string): Promise<string[]> => {
  try {
    return await readdir(path);
  } catch {
    return [];
  }
};

interface ResolvedDiscoverDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  fileExists: (path: string) => boolean | Promise<boolean>;
  isExecutable: (path: string) => boolean | Promise<boolean>;
  readDir: (path: string) => string[] | Promise<string[]>;
}

function resolveDiscoverDeps(deps: DiscoverDeps = {}): ResolvedDiscoverDeps {
  return {
    platform: deps.platform ?? process.platform,
    env: deps.env ?? process.env,
    fileExists: deps.fileExists ?? defaultFileExists,
    isExecutable: deps.isExecutable ?? defaultIsExecutable,
    readDir: deps.readDir ?? defaultReadDir,
  };
}

/** 平台相关的路径拼接：测试会模拟 win32/darwin/linux，不能依赖宿主的 path 实现。 */
function joinFor(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === 'win32' ? win32.join(...parts) : posix.join(...parts);
}

/** PATH 目录列表（Windows 环境变量名可能是 Path，两种都接受）。 */
function pathDirs(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATH ?? env.Path ?? env.path ?? '';
  const separator = platform === 'win32' ? ';' : ':';
  return raw
    .split(separator)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** 请求的候选可执行名：顺序就是 auto 的发现优先级。 */
function requestedNames(engine: LocalEngineOption): string[] {
  if (engine === 'matlab') return ['matlab'];
  if (engine === 'octave') return ['octave-cli', 'octave'];
  return ['matlab', 'octave-cli', 'octave'];
}

/** Windows 上补 .exe（PATH 里也可能带扩展名，两种都试）。 */
function nameVariants(name: string, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return [name];
  return name.toLowerCase().endsWith('.exe') ? [name] : [name, `${name}.exe`];
}

/** 从版本目录名里提取可比较的键：R2026b > R2025b，Octave-9.2.0 > Octave-8.4.0。 */
function versionKey(name: string): string {
  const release = /R(\d{4})([ab])/i.exec(name);
  if (release) return `${release[1]}${release[2].toLowerCase()}`;
  const numbers = name.match(/\d+/g) ?? [];
  return numbers.map((number) => number.padStart(6, '0')).join('.');
}

/** 目录名按版本从新到旧排序。 */
function sortByVersionDesc(names: readonly string[]): string[] {
  return [...names].sort((a, b) => versionKey(b).localeCompare(versionKey(a)));
}

/** 由可执行文件名推断引擎类型；推断不了时退回配置里的 engine（默认 matlab）。 */
function inferKind(executable: string, engine: LocalEngineOption): LocalEngineKind {
  const name = basename(executable).toLowerCase();
  if (name.includes('octave')) return 'octave';
  if (name.includes('matlab')) return 'matlab';
  return engine === 'octave' ? 'octave' : 'matlab';
}

/** 候选是否真的可用：Windows 只看存在，POSIX 还要求可执行位。 */
async function isUsable(
  path: string,
  platform: NodeJS.Platform,
  deps: ResolvedDiscoverDeps,
): Promise<boolean> {
  if (!(await deps.fileExists(path))) return false;
  if (platform === 'win32') return true;
  return (await deps.isExecutable(path)) === true;
}

/** 平台常见安装目录里的候选（已按版本从新到旧排序）。 */
async function commonCandidates(
  name: string,
  platform: NodeJS.Platform,
  deps: ResolvedDiscoverDeps,
): Promise<string[]> {
  const env = deps.env;
  const out: string[] = [];
  if (name === 'matlab') {
    if (platform === 'win32') {
      const programFiles = [
        env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files',
        env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
      ];
      for (const root of programFiles) {
        const matlabRoot = joinFor(platform, root, 'MATLAB');
        const versions = sortByVersionDesc(
          (await deps.readDir(matlabRoot)).filter((entry) => /^R\d{4}[ab]$/i.test(entry)),
        );
        for (const version of versions) {
          out.push(joinFor(platform, matlabRoot, version, 'bin', 'matlab.exe'));
        }
      }
    } else if (platform === 'darwin') {
      const applications = '/Applications';
      const apps = sortByVersionDesc(
        (await deps.readDir(applications)).filter((entry) => /^MATLAB_R.*\.app$/i.test(entry)),
      );
      for (const app of apps) out.push(joinFor(platform, applications, app, 'bin', 'matlab'));
      for (const dir of ['/usr/local/bin', '/opt/homebrew/bin']) {
        out.push(joinFor(platform, dir, name));
      }
    } else {
      const matlabRoot = '/usr/local/MATLAB';
      const versions = sortByVersionDesc(
        (await deps.readDir(matlabRoot)).filter((entry) => /^R\d{4}[ab]$/i.test(entry)),
      );
      for (const version of versions) out.push(joinFor(platform, matlabRoot, version, 'bin', 'matlab'));
      for (const dir of ['/usr/bin', '/usr/local/bin', '/snap/bin']) {
        out.push(joinFor(platform, dir, name));
      }
    }
    return out;
  }

  // octave-cli / octave
  if (platform === 'win32') {
    const octaveRoots = [
      joinFor(platform, env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files', 'GNU Octave'),
      'C:\\Octave',
    ];
    for (const root of octaveRoots) {
      const dirs = sortByVersionDesc(
        (await deps.readDir(root)).filter((entry) => /^Octave-/i.test(entry)),
      );
      for (const dir of dirs) {
        out.push(joinFor(platform, root, dir, 'mingw64', 'bin', name));
        out.push(joinFor(platform, root, dir, 'mingw64', 'bin', `${name}.exe`));
      }
    }
    return out;
  }
  const dirs = platform === 'darwin' ? ['/usr/local/bin', '/opt/homebrew/bin'] : ['/usr/bin', '/usr/local/bin', '/snap/bin'];
  for (const dir of dirs) out.push(joinFor(platform, dir, name));
  return out;
}

/** 找到一组可直接使用、且文件名匹配请求顺序的引擎（PATH 优先，再查常见目录）。 */
export async function discoverLocalEngine(
  options: LocalEngineOptions,
  deps: DiscoverDeps = {},
): Promise<LocalEngine | null> {
  const resolved = resolveDiscoverDeps(deps);
  const platform = resolved.platform;

  // 显式路径最高优先级：非空就必须可用，否则直接报错（不静默回退）。
  const explicit = options.executable.trim();
  if (explicit.length > 0) {
    if (!(await isUsable(explicit, platform, resolved))) {
      throw localUnavailable(
        `localExecutable 指向的引擎不存在或不可执行：${explicit}`,
        `检查 localExecutable 是否写的是 matlab / octave-cli 的完整路径；${LOCAL_ENGINE_HINT}`,
      );
    }
    return { kind: inferKind(explicit, options.engine), executable: explicit, source: 'explicit' };
  }

  for (const name of requestedNames(options.engine)) {
    const kind: LocalEngineKind = name.includes('octave') ? 'octave' : 'matlab';
    for (const dir of pathDirs(platform, resolved.env)) {
      for (const file of nameVariants(name, platform)) {
        const candidate = joinFor(platform, dir, file);
        if (await isUsable(candidate, platform, resolved)) {
          return { kind, executable: candidate, source: 'path' };
        }
      }
    }
    for (const candidate of await commonCandidates(name, platform, resolved)) {
      if (await isUsable(candidate, platform, resolved)) {
        return { kind, executable: candidate, source: 'common' };
      }
    }
  }
  return null;
}

/** 用户 npm 全局安装目录下的 bin 目录候选。 */
function npmBinDirs(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  const prefix = env.npm_config_prefix;
  if (platform === 'win32') {
    if (env.APPDATA) out.push(joinFor(platform, env.APPDATA, 'npm'));
    if (prefix) out.push(prefix);
    return out;
  }
  if (env.HOME) out.push(joinFor(platform, env.HOME, '.npm-global', 'bin'));
  if (prefix) out.push(joinFor(platform, prefix, 'bin'));
  return out;
}

/** 用户 npm 全局安装目录下的包目录候选（matlab-mcp-server 可能只以包形式存在）。 */
function npmPackageDirs(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  const packageName = 'matlab-mcp-server';
  const prefix = env.npm_config_prefix;
  if (platform === 'win32') {
    if (env.APPDATA) out.push(joinFor(platform, env.APPDATA, 'npm', 'node_modules', packageName));
    if (prefix) out.push(joinFor(platform, prefix, 'node_modules', packageName));
    return out;
  }
  if (env.HOME) out.push(joinFor(platform, env.HOME, '.npm-global', 'lib', 'node_modules', packageName));
  if (prefix) out.push(joinFor(platform, prefix, 'lib', 'node_modules', packageName));
  return out;
}

/**
 * 检测官方 matlab-mcp-server 是否已安装：只找路径，不安装、不 vendor。
 *
 * 命中顺序：PATH 上的可执行 → 用户 npm 全局 bin → npm 全局包目录。
 * 返回命中的路径，找不到返回 null。
 */
export async function detectMatlabMcpServer(deps: DiscoverDeps = {}): Promise<string | null> {
  const resolved = resolveDiscoverDeps(deps);
  const platform = resolved.platform;
  const variants = platform === 'win32'
    ? ['matlab-mcp-server.cmd', 'matlab-mcp-server.exe', 'matlab-mcp-server']
    : ['matlab-mcp-server'];
  for (const dir of [...pathDirs(platform, resolved.env), ...npmBinDirs(platform, resolved.env)]) {
    for (const file of variants) {
      const candidate = joinFor(platform, dir, file);
      if (await isUsable(candidate, platform, resolved)) return candidate;
    }
  }
  for (const dir of npmPackageDirs(platform, resolved.env)) {
    if (await resolved.fileExists(dir)) return dir;
  }
  return null;
}

/** 一次本地运行的结果。 */
export interface LocalRunResult {
  /** 返回给模型的正文（超长时已截断并带 `[dsh_run] 已省略前面 N 字符` 标记）。 */
  output: string;
  /** 完整输出的字符数（截断前）。 */
  fullChars: number;
  /** 完整输出文件（未截断）。 */
  logPath: string;
  workDir: string;
  artifactsDir: string;
  figures: LocalFigure[];
  /** 运行过程中值得让模型知道的非致命信息（例如引擎退出码）。 */
  notes: string[];
  engine: LocalEngine;
}

/** 本地运行导出的一个图窗文件（字段与 online 的 CapturedFigure 一致）。 */
export interface LocalFigure {
  label: string;
  file: string;
  path: string;
  bytes: number;
  width: number;
  height: number;
}

/** 上一次成功的本地运行，供 matlab_read_file / matlab_screenshot 复用。 */
export interface LocalRunRecord {
  workDir: string;
  logPath: string;
  artifactsDir: string;
  /** 运行目录；null 表示脚本在临时目录里跑。相对路径回读优先以它为基准，null 时回退到 workDir。 */
  cwd: string | null;
  figures: LocalFigure[];
  engine: LocalEngine;
  /** Resolution used by the one-shot batch driver, if known. */
  exportDpi?: number;
}

/** 运行参数。 */
export interface LocalRunOptions {
  mode: 'code' | 'file';
  code?: string;
  main?: string;
  files?: readonly string[];
  cwd?: string | null;
  timeoutMs: number;
  signal?: AbortSignal;
  engine: LocalEngine;
  /** Persist serializable variables between local runs. Defaults to false. */
  persistWorkspace?: boolean;
  /** Override the stable persistence directory for tests or isolated profiles. */
  workspaceDir?: string;
  /** Run an internal probe without replacing the previous run's artifacts. */
  transient?: boolean;
}

/** 运行过程的外部依赖（测试注入假引擎时使用）。 */
export interface LocalRunDeps {
  /** 把 batchExpr 翻译成实际进程参数；默认 matlab -batch / octave-cli --eval。 */
  command?: (engine: LocalEngine, batchExpr: string) => { file: string; args: string[] };
  env?: NodeJS.ProcessEnv;
  spawnImpl?: typeof spawn;
}

let lastLocalRun: LocalRunRecord | null = null;
const workspaceLocks = new Map<string, Promise<void>>();
const lastRunStateLockKey = '__dsh_last_local_run__';
const lastRunExecutionLockKey = '__dsh_last_local_run_execution__';
let lastRunSequence = 0;
let lastCommittedRunSequence = 0;
const activeWorkDirs = new Map<string, number>();
const pendingCleanupDirs = new Set<string>();

function workDirKey(dir: string): string {
  const resolved = resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithinWorkDir(target: string, dir: string): boolean {
  const targetKey = workDirKey(target);
  const dirKey = workDirKey(dir);
  const separator = process.platform === 'win32' ? '\\' : '/';
  return targetKey === dirKey || targetKey.startsWith(`${dirKey}${separator}`);
}

function acquireWorkDir(dir: string): void {
  const key = workDirKey(dir);
  activeWorkDirs.set(key, (activeWorkDirs.get(key) ?? 0) + 1);
}

async function releaseWorkDir(dir: string): Promise<void> {
  const key = workDirKey(dir);
  const count = (activeWorkDirs.get(key) ?? 1) - 1;
  if (count > 0) {
    activeWorkDirs.set(key, count);
    return;
  }
  activeWorkDirs.delete(key);
  if (pendingCleanupDirs.delete(key)) await rm(dir, { recursive: true, force: true }).catch(() => {});
}

async function withWorkspaceLock<T>(
  key: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal);
  const previous = workspaceLocks.get(key) ?? Promise.resolve();
  let previousSettled = false;
  const previousDone = previous.then(
    () => { previousSettled = true; },
    () => { previousSettled = true; },
  );
  let release!: () => void;
  const current = new Promise<void>((resolvePromise) => {
    release = resolvePromise;
  });
  workspaceLocks.set(key, current);
  let released = false;
  const releaseCurrent = (): void => {
    if (released) return;
    released = true;
    release();
    if (workspaceLocks.get(key) === current) workspaceLocks.delete(key);
  };
  try {
    if (signal) {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        const onAbort = (): void => {
          signal.removeEventListener('abort', onAbort);
          rejectPromise(abortError(signal));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        void previousDone.then(() => {
          signal.removeEventListener('abort', onAbort);
          resolvePromise();
        });
      });
    } else {
      await previousDone;
    }
    throwIfAborted(signal);
    return await operation();
  } finally {
    if (!previousSettled) {
      void previousDone.then(releaseCurrent, releaseCurrent);
    } else {
      releaseCurrent();
    }
  }
}

/** 读取上一次成功的本地运行（没有则为 null）。 */
export function getLastLocalRun(): LocalRunRecord | null {
  return lastLocalRun;
}

/** 单次返回给模型的正文上限，与 online 的 .log 截断提示保持一致。 */
const MAX_RETURN_CHARS = 20000;
const DEFAULT_MAX_READ_BYTES = 256 * 1024;
const LOCAL_EXPORT_DPI = 150;
const PROBE_TIMEOUT_MS = 30_000;

/** MATLAB 单引号字符串转义。 */
function matlabString(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

function defaultWorkspaceDir(engine: LocalEngine): string {
  const executable = process.platform === 'win32' ? engine.executable.toLowerCase() : engine.executable;
  const identity = createHash('sha256').update(executable).digest('hex').slice(0, 20);
  return join(homedir(), '.dsh', 'matlab-online-dsh', 'workspaces', engine.kind, identity);
}

export function workspaceSnapshotPath(engine: LocalEngine, workspaceDir?: string): string {
  return join(resolve(workspaceDir ?? defaultWorkspaceDir(engine)), 'workspace.mat');
}

/**
 * 生成 driver 脚本（MATLAB / Octave 双兼容）。
 *
 * 关键点：
 *   - 用 `evalc('run(''<绝对脚本路径>'')')` 捕获输出，脚本报错也写成正文；
 *   - 用 `fopen(...,'w','n','UTF-8')` 写 output.log，这是权威输出通道；
 *   - 图窗逐个导出，单个失败不影响其它图窗。
 *
 * `clear` 风险：脚本里的 `clear` 会清掉调用它的函数工作区，所以真正执行
 * run 的逻辑放在子函数 dsh_local_capture 里，driver 自己的 fid/路径变量在
 * 另一个函数帧，不会被清掉。
 */
interface WorkspaceSnapshotPaths {
  snapshotPath: string;
  nextSnapshotPath: string;
  notesPath: string;
}

function buildDriverScript(
  functionName: string,
  scriptPath: string,
  snapshotPaths?: WorkspaceSnapshotPaths,
): string {
  // The path is embedded in a MATLAB string passed to evalc, so its quotes
  // cross two MATLAB literal layers and must be doubled twice.
  const script = scriptPath.replace(/'/g, "''''");
  const lines = [
    `function ${functionName}(artifactDir, runDir)`,
    "  outPath = fullfile(artifactDir, 'output.log');",
    '  fid = -1;',
    '  try',
    "    fid = fopen(outPath, 'w', 'n', 'UTF-8');",
    '  catch',
    "    fid = fopen(outPath, 'w');",
    '  end',
    '  if fid < 0',
    "    error('dsh:log', ['无法写入输出文件：' outPath]);",
    '  end',
    "  text = '';",
    '  try',
    '    cd(runDir);',
    '  catch err',
    "    text = [text sprintf('\\n[mrun] MATLAB 错误: %s', err.message)];",
    '  end',
    '  try',
    "    text = [text dsh_local_capture()];",
    '  catch err',
    "    text = [text sprintf('\\n[mrun] MATLAB 错误: %s', err.message)];",
    '  end',
    "  try",
    "    fprintf(fid, '%s', text);",
    '  catch',
    '  end',
    '  fclose(fid);',
    "  figures = [];",
    "  try",
    "    figures = findobj('Type', 'figure');",
    '  catch',
    '  end',
    '  numbers = zeros(1, numel(figures));',
    '  for k = 1:numel(figures)',
    '    numbers(k) = k;',
    '    try',
    "      numbers(k) = get(figures(k), 'Number');",
    '    catch',
    '    end',
    '  end',
    '  if numel(figures) > 0',
    '    [~, order] = sort(numbers);',
    '    figures = figures(order);',
    '  end',
    '  for k = 1:numel(figures)',
    '    fig = figures(k);',
    '    n = k;',
    '    try',
    "      n = get(fig, 'Number');",
    '    catch',
    '    end',
    "    png = fullfile(artifactDir, sprintf('fig_%d.png', n));",
    '    try',
    "      if exist('OCTAVE_VERSION', 'builtin')",
    `        print(fig, png, '-dpng', '-r${LOCAL_EXPORT_DPI}');`,
    '      else',
    '        try',
    `          exportgraphics(fig, png, 'Resolution', ${LOCAL_EXPORT_DPI});`,
    '        catch',
    `          print(fig, png, '-dpng', '-r${LOCAL_EXPORT_DPI}');`,
    '        end',
    '      end',
    '    catch',
    '    end',
    '  end',
    'end',
  ];
  if (snapshotPaths) {
    lines.push(
      '',
      'function text = dsh_local_capture()',
      '  persistent dshl_internal_text',
      "  dshl_internal_text = '';",
      `  dshl_internal_fid = fopen(${matlabString(snapshotPaths.notesPath)}, 'w');`,
      '  if dshl_internal_fid > 0, fclose(dshl_internal_fid); end',
      `  if exist(${matlabString(snapshotPaths.snapshotPath)}, 'file')`,
      `    try, load(${matlabString(snapshotPaths.snapshotPath)}); catch dshl_internal_error, dsh_local_append_note(${matlabString(snapshotPaths.notesPath)}, ['工作区快照恢复失败：' dshl_internal_error.message]); end`,
      '  end',
      '  try',
      `    dshl_internal_text = evalc('run(''${script}'')');`,
      '  catch dshl_internal_error',
      "    dshl_internal_text = [dshl_internal_text sprintf('\\n[mrun] MATLAB 错误: %s', dshl_internal_error.message)];",
      '  end',
      `  dsh_local_save_workspace(${matlabString(snapshotPaths.nextSnapshotPath)}, ${matlabString(snapshotPaths.notesPath)});`,
      '  text = dshl_internal_text;',
      'end',
      '',
      'function dsh_local_save_workspace(path, notePath)',
      "  dshl_internal_vars = evalin('caller', 'whos');",
      '  dshl_internal_saved = false;',
      '  for dshl_internal_i = 1:numel(dshl_internal_vars)',
      '    dshl_internal_name = dshl_internal_vars(dshl_internal_i).name;',
      '    dshl_internal_class = lower(dshl_internal_vars(dshl_internal_i).class);',
      "    if strncmp(dshl_internal_name, 'dshl_internal_', 14), continue; end",
      '    dshl_internal_quote = char(39);',
      '    dshl_internal_escapedPath = strrep(path, dshl_internal_quote, [dshl_internal_quote dshl_internal_quote]);',
      "    dshl_internal_reason = '';",
      "    if strcmp(dshl_internal_class, 'function_handle')",
      "      dshl_internal_reason = '函数句柄';",
      "    elseif ~isempty(strfind(dshl_internal_class, 'graphics')) || ~isempty(strfind(dshl_internal_class, 'java.')) || ~isempty(strfind(dshl_internal_class, 'com.')) || ~isempty(strfind(dshl_internal_class, 'activex'))",
      "      dshl_internal_reason = ['不支持的对象类型 ' dshl_internal_class];",
      '    else',
      "      dshl_internal_plainClass = {'double','single','logical','char','string','sq_string','cell','struct','int8','uint8','int16','uint16','int32','uint32','int64','uint64'};",
      '      if ~any(strcmp(dshl_internal_class, dshl_internal_plainClass))',
      "        try, dshl_internal_isHandle = evalin('caller', ['isa(' dshl_internal_name ', ''handle'')']); catch, dshl_internal_isHandle = false; end",
      "        if dshl_internal_isHandle, dshl_internal_reason = ['句柄对象 ' dshl_internal_class]; end",
      `        try, if evalin('caller', ['any(ishandle(' dshl_internal_name '))']), dshl_internal_reason = '图形句柄'; end, catch, end`,
      '      end',
      '    end',
      '    if ~isempty(dshl_internal_reason)',
      "      dsh_local_append_note(notePath, [dshl_internal_name ' 已跳过：' dshl_internal_reason]);",
      '      continue;',
      '    end',
      '    try',
      "      if exist(path, 'file')",
      "        dshl_internal_command = ['save(' dshl_internal_quote dshl_internal_escapedPath dshl_internal_quote ',' dshl_internal_quote dshl_internal_name dshl_internal_quote ',' dshl_internal_quote '-append' dshl_internal_quote ')'];",
      '      else',
      "        dshl_internal_command = ['save(' dshl_internal_quote dshl_internal_escapedPath dshl_internal_quote ',' dshl_internal_quote dshl_internal_name dshl_internal_quote ',' dshl_internal_quote '-v7' dshl_internal_quote ')'];",
      '      end',
      "      evalin('caller', dshl_internal_command);",
      '      dshl_internal_saved = true;',
      '    catch dshl_internal_error',
      "      if ~dshl_internal_saved && exist(path, 'file'), delete(path); end",
      "      dsh_local_append_note(notePath, [dshl_internal_name ' 已跳过：' dshl_internal_error.message]);",
      '    end',
      '  end',
      '  if ~dshl_internal_saved',
      "    if exist(path, 'file'), delete(path); end",
      '    dsh_local_write_empty_snapshot(path);',
      '  else',
      '  end',
      '  try',
      "    whos('-file', path);",
      '  catch dshl_internal_error',
      "    dsh_local_append_note(notePath, ['快照校验失败：' dshl_internal_error.message]);",
      '    rethrow(dshl_internal_error);',
      '  end',
      "  if dshl_internal_saved, dsh_local_append_note(notePath, 'DSH_WORKSPACE_SAVED'); else, dsh_local_append_note(notePath, 'DSH_WORKSPACE_EMPTY'); end",
      'end',
      '',
      'function dsh_local_write_empty_snapshot(path)',
      '  dshl_internal_empty = struct();',
      "  save(path, '-struct', 'dshl_internal_empty', '-v7');",
      'end',
      '',
      'function dsh_local_append_note(path, note)',
      "  try, fid = fopen(path, 'a', 'n', 'UTF-8'); catch, fid = fopen(path, 'a'); end",
      "  if fid > 0, fprintf(fid, '%s\\n', note); fclose(fid); end",
      'end',
    );
  } else {
    lines.push(
      '',
      'function text = dsh_local_capture()',
      "  text = '';",
      '  try',
      `    text = evalc('run(''${script}'')');`,
      '  catch err',
      "    text = [text sprintf('\\n[mrun] MATLAB 错误: %s', err.message)];",
      '  end',
      'end',
    );
  }
  return lines.join('\n');
}

/** 默认命令：MATLAB 用 -batch，Octave 用 --no-gui --silent --eval。 */
function defaultCommand(engine: LocalEngine, batchExpr: string): { file: string; args: string[] } {
  if (engine.kind === 'octave') {
    return { file: engine.executable, args: ['--no-gui', '--silent', '--eval', batchExpr] };
  }
  return { file: engine.executable, args: ['-batch', batchExpr] };
}

/** 把完整输出转成「省略标记 + 末尾 20000 字符」，保证 parseOmittedChars 能识别。 */
export function truncateLocalOutput(full: string): string {
  if (full.length <= MAX_RETURN_CHARS) return full;
  const omitted = full.length - MAX_RETURN_CHARS;
  return `[dsh_run] 已省略前面 ${omitted} 字符\n${full.slice(-MAX_RETURN_CHARS)}`;
}

export { parsePngSize };

/** 扫描 artifacts 目录里的 fig_*.png，读 PNG 头得到宽高。 */
async function readFigures(artifactsDir: string): Promise<LocalFigure[]> {
  let entries: string[];
  try {
    entries = await readdir(artifactsDir);
  } catch {
    return [];
  }
  const names = entries
    .filter((entry) => /^fig_\d+\.png$/i.test(entry))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const figures: LocalFigure[] = [];
  for (const file of names) {
    const path = join(artifactsDir, file);
    try {
      const data = await readFile(path);
      const size = parsePngSize(data);
      const number = Number(/^fig_(\d+)\.png$/i.exec(file)?.[1] ?? figures.length + 1);
      figures.push({ label: `Figure ${number}`, file, path, bytes: data.length, width: size.width, height: size.height });
    } catch {
      // 单个文件读不到不影响其它图窗。
    }
  }
  return figures;
}

/** 读取文本文件；不存在或不可读时按空串处理（只用于排错路径）。 */
async function readTextOrEmpty(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return '';
  }
}

/** Windows 用 taskkill /T /F 杀整棵进程树；POSIX 用进程组 SIGKILL。 */
async function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || pid === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // 已经退出
    }
    return;
  }
  if (process.platform === 'win32') {
    await new Promise<void>((done) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        done();
      };
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        try {
          killer.kill();
        } catch {
          // 忽略
        }
        finish();
      }, 2000);
      killer.once('close', () => {
        clearTimeout(timer);
        finish();
      });
      killer.once('error', () => {
        clearTimeout(timer);
        try {
          child.kill();
        } catch {
          // 忽略
        }
        finish();
      });
    });
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // 已经退出
      }
    }
  }
  // 等子进程真的退出，避免测试紧接着检查 pid 时仍看到它活着。
  await new Promise<void>((done) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      done();
      return;
    }
    const timer = setTimeout(done, 1500);
    child.once('exit', () => {
      clearTimeout(timer);
      done();
    });
  });
}

/** 进程退出结果。 */
interface ProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/** 准备临时工作目录里的脚本（code 模式写 main.m；file 模式复制 main+files）。 */
async function prepareWorkspace(options: LocalRunOptions, workdir: string, artifactsDir: string): Promise<string> {
  await mkdir(artifactsDir, { recursive: true });
  if (options.mode === 'code') {
    if (typeof options.code !== 'string') {
      throw new MatlabError('upload-failed', 'code 模式缺少要执行的代码。', '传入 code 或改用 file 模式。');
    }
    const scriptPath = join(workdir, 'main.m');
    await writeFile(scriptPath, options.code, 'utf8');
    return scriptPath;
  }

  if (typeof options.main !== 'string' || options.main.length === 0) {
    throw new MatlabError('upload-failed', 'file 模式缺少 main 脚本路径。', '传入本地 .m 文件的绝对路径。');
  }
  const seen = new Set<string>();
  const sources = [options.main, ...(options.files ?? [])];
  let scriptName = '';
  for (const [index, source] of sources.entries()) {
    const name = basename(source);
    if (seen.has(name)) {
      throw new MatlabError(
        'upload-failed',
        `要复制的文件重名，无法放进同一个运行目录：${name}`,
        '把同名文件改名后再上传。',
      );
    }
    seen.add(name);
    try {
      await copyFile(source, join(workdir, name));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new MatlabError(
        'upload-failed',
        `复制本地文件到运行目录失败：${source}（${detail}）`,
        '检查文件是否存在、是否有读权限。',
      );
    }
    if (index === 0) scriptName = name;
  }
  return join(workdir, scriptName);
}

/**
 * 执行一次本地运行。
 *
 * 成功时保留 workDir（output.log 与图窗供后续工具读取），下一次 runLocal 开始
 * 时再删除；失败时立刻清理，避免临时目录堆积。
 */
async function runLocalInternal(
  options: LocalRunOptions,
  deps: LocalRunDeps,
  record: boolean,
): Promise<LocalRunResult> {
  const signal = options.signal;
  throwIfAborted(signal);
  const runSequence = record ? ++lastRunSequence : 0;

  const workdir = await mkdtemp(join(tmpdir(), 'dsh-local-'));
  const artifactsDir = join(workdir, 'artifacts');
  let nextSnapshotPath: string | null = null;
  try {
    const scriptPath = await prepareWorkspace(options, workdir, artifactsDir);

    const token = randomToken();
    const driverName = `dsh_local_driver_${token}`;
    let snapshotPaths: WorkspaceSnapshotPaths | undefined;
    let snapshotPath: string | null = null;
    let snapshotNotesPath: string | null = null;
    if (options.persistWorkspace) {
      const workspaceDir = options.workspaceDir ?? defaultWorkspaceDir(options.engine);
      await mkdir(workspaceDir, { recursive: true });
      snapshotPath = join(workspaceDir, 'workspace.mat');
      nextSnapshotPath = join(workspaceDir, `workspace-${token}.next.mat`);
      snapshotNotesPath = join(artifactsDir, 'workspace-notes.log');
      snapshotPaths = {
        snapshotPath,
        nextSnapshotPath,
        notesPath: snapshotNotesPath,
      };
    }
    await writeFile(
      join(workdir, `${driverName}.m`),
      buildDriverScript(driverName, scriptPath, snapshotPaths),
      'utf8',
    );

    const runDir = options.cwd && options.cwd.length > 0 ? options.cwd : workdir;
    const batchExpr = [
      `cd(${matlabString(workdir)})`,
      `addpath(${matlabString(workdir)})`,
      `${driverName}(${matlabString(artifactsDir)}, ${matlabString(runDir)})`,
    ].join('; ');

    const command = (deps.command ?? defaultCommand)(options.engine, batchExpr);
    const spawnImpl = deps.spawnImpl ?? spawn;
    const env = deps.env ?? process.env;
    const stdoutPath = join(workdir, 'stdout.log');
    const stderrPath = join(workdir, 'stderr.log');
    const logPath = join(artifactsDir, 'output.log');

    let outFd: number | null = null;
    let errFd: number | null = null;
    let child: ChildProcess;
    try {
      outFd = openSync(stdoutPath, 'w');
      errFd = openSync(stderrPath, 'w');
      child = spawnImpl(command.file, command.args, {
        cwd: workdir,
        env,
        // 不用 pipe：Windows 受限环境 / 控制台编码都可能让管道出问题。
        stdio: ['ignore', outFd, errFd],
        windowsHide: true,
        // POSIX 下 setpgid，超时时可以整组 SIGKILL。
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw localUnavailable(`无法启动本地引擎 ${options.engine.kind}（${options.engine.executable}）：${detail}`);
    } finally {
      if (outFd !== null) {
        try {
          closeSync(outFd);
        } catch {
          // 忽略
        }
      }
      if (errFd !== null) {
        try {
          closeSync(errFd);
        } catch {
          // 忽略
        }
      }
    }

    const exit = await new Promise<ProcessExit>((resolvePromise, rejectPromise) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const cleanup = (): void => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        child.removeListener('error', onError);
        child.removeListener('close', onClose);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(error);
      };
      const succeed = (value: ProcessExit): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(value);
      };
      const onError = (error: Error): void => {
        fail(localUnavailable(`无法启动本地引擎 ${options.engine.kind}（${options.engine.executable}）：${error.message}`));
      };
      const onClose = (code: number | null, closeSignal: NodeJS.Signals | null): void => {
        succeed({ code, signal: closeSignal });
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        void killProcessTree(child).then(
          () => rejectPromise(abortError(signal)),
          () => rejectPromise(abortError(signal)),
        );
      };
      child.once('error', onError);
      child.once('close', onClose);
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        void killProcessTree(child).then(
          async () => {
            const tail = (await readTextOrEmpty(stdoutPath)).trim() || (await readTextOrEmpty(stderrPath)).trim();
            rejectPromise(timeoutError(options.timeoutMs, tail));
          },
          async () => {
            const tail = (await readTextOrEmpty(stdoutPath)).trim() || (await readTextOrEmpty(stderrPath)).trim();
            rejectPromise(timeoutError(options.timeoutMs, tail));
          },
        );
      }, options.timeoutMs);
    });

    throwIfAborted(signal);
    const fullOutput = await readTextOrEmpty(logPath);
    const notes: string[] = [];
    if (exit.code !== 0 && exit.code !== null) {
      if (fullOutput.trim().length === 0) {
        const stderr = (await readTextOrEmpty(stderrPath)).trim().slice(-1500);
        throw new MatlabError(
          'unknown',
          `本地引擎退出码 ${exit.code}`,
          `引擎没有写出 output.log。${stderr ? `stderr 末尾：\n${stderr}\n` : 'stderr 为空。'}检查 ${options.engine.kind} 是否安装完整、许可证是否有效。`,
        );
      }
      notes.push(`本地引擎退出码 ${exit.code}（仍以 output.log 为正文）。`);
    } else if (exit.signal) {
      notes.push(`本地引擎被信号 ${exit.signal} 结束。`);
    }

    if (snapshotPath && nextSnapshotPath && snapshotNotesPath) {
      const snapshotNotes = (await readTextOrEmpty(snapshotNotesPath))
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const marker = snapshotNotes.find((line) => line === 'DSH_WORKSPACE_SAVED' || line === 'DSH_WORKSPACE_EMPTY');
      notes.push(...snapshotNotes.filter((line) => line !== 'DSH_WORKSPACE_SAVED' && line !== 'DSH_WORKSPACE_EMPTY'));
      if (exit.code === 0 && exit.signal === null && marker) {
        try {
          await stat(nextSnapshotPath);
          await rename(nextSnapshotPath, snapshotPath);
          nextSnapshotPath = null;
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          notes.push(`本次工作区快照没有替换成功，保留了上一次快照：${detail}`);
        }
      } else if (exit.code !== 0 || exit.signal !== null) {
        notes.push('本次引擎没有正常退出，保留了上一次工作区快照。');
      } else {
        notes.push('本次工作区快照没有生成，保留了上一次快照。');
      }
      if (nextSnapshotPath) {
        await rm(nextSnapshotPath, { force: true }).catch(() => {});
        nextSnapshotPath = null;
      }
    }

    const figures = await readFigures(artifactsDir);
    const output = truncateLocalOutput(fullOutput);
    const result: LocalRunResult = {
      output,
      fullChars: fullOutput.length,
      logPath,
      workDir: workdir,
      artifactsDir,
      figures,
      notes,
      engine: options.engine,
    };

    if (record) {
      const recordedRun: LocalRunRecord = {
        workDir: workdir,
        logPath,
        artifactsDir,
        cwd: options.cwd && options.cwd.length > 0 ? options.cwd : null,
        figures,
        engine: options.engine,
        exportDpi: LOCAL_EXPORT_DPI,
      };
      await withWorkspaceLock(lastRunStateLockKey, async () => {
        if (runSequence < lastCommittedRunSequence) {
          await rm(workdir, { recursive: true, force: true }).catch(() => {});
          return;
        }
        const previous = lastLocalRun;
        lastLocalRun = recordedRun;
        lastCommittedRunSequence = runSequence;
        if (previous && previous.workDir !== workdir) {
          const previousKey = workDirKey(previous.workDir);
          if ((activeWorkDirs.get(previousKey) ?? 0) > 0) {
            pendingCleanupDirs.add(previousKey);
          } else {
            await rm(previous.workDir, { recursive: true, force: true }).catch(() => {});
          }
        }
      });
    } else if (!options.transient) {
      await rm(workdir, { recursive: true, force: true }).catch(() => {});
    }
    return result;
  } catch (error) {
    if (nextSnapshotPath) await rm(nextSnapshotPath, { force: true }).catch(() => {});
    await rm(workdir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/**
 * 本地执行一次代码/脚本。
 *
 * @throws MatlabError `local-unavailable`（引擎起不来）、`busy-timeout`（超时）、
 * `upload-failed`（文件复制/重名）、`unknown`（引擎失败且没有输出）。
 */
export async function runLocal(options: LocalRunOptions, deps: LocalRunDeps = {}): Promise<LocalRunResult> {
  const record = options.transient !== true;
  if (!options.persistWorkspace) {
    if (!record) return runLocalInternal(options, deps, false);
    return withWorkspaceLock(
      lastRunExecutionLockKey,
      () => runLocalInternal(options, deps, true),
      options.signal,
    );
  }
  const workspaceDir = resolve(options.workspaceDir ?? defaultWorkspaceDir(options.engine));
  const snapshotPath = join(workspaceDir, 'workspace.mat');
  const lockKey = process.platform === 'win32' ? snapshotPath.toLowerCase() : snapshotPath;
  const runWithSnapshotLock = (): Promise<LocalRunResult> =>
    withWorkspaceLock(
      lockKey,
      () => runLocalInternal({ ...options, workspaceDir }, deps, record),
      options.signal,
    );
  if (!record) return runWithSnapshotLock();
  return withWorkspaceLock(lastRunExecutionLockKey, runWithSnapshotLock, options.signal);
}

/** 本地截图参数。 */
export interface CaptureLocalOptions {
  figure?: number | null;
  maxFigures?: number;
  highRes?: boolean;
  dpi?: number;
  signal?: AbortSignal;
  /** 测试注入：默认使用上一次运行记录。 */
  run?: LocalRunRecord | null;
}

/**
 * 从上次运行导出的 PNG 里取图窗截图。
 *
 * 返回结构与 online 的 CaptureResult 完全一致（figures/files 字段名相同），
 * 这样插件层不需要区分后端。
 *
 * @throws MatlabError `no-figures`（没有运行记录 / 没有图窗 / 序号越界）
 */
export async function captureLocalFigures(options: CaptureLocalOptions = {}): Promise<CaptureResult> {
  throwIfAborted(options.signal);
  const run = options.run !== undefined ? options.run : lastLocalRun;
  if (!run || run.figures.length === 0) {
    throw new MatlabError(
      'no-figures',
      '本地后端当前没有可用的图窗截图。',
      '先用 matlab_run 画图（例如 figure; plot(1:10)），本地 driver 会把图窗导出成 PNG，再调用 matlab_screenshot。',
    );
  }
  acquireWorkDir(run.workDir);
  try {
    const total = run.figures.length;
    const maxFigures = Math.max(1, options.maxFigures ?? 4);
    const explicitSelection = options.figure !== undefined && options.figure !== null;
    let selected: LocalFigure[];
    if (explicitSelection) {
      const index = options.figure as number;
      if (!Number.isInteger(index) || index < 1 || index > total) {
        throw new MatlabError(
          'no-figures',
          `第 ${options.figure} 个图窗不存在（当前共 ${total} 个图窗）。`,
          '传 1 到当前图窗数之间的序号，或省略 figure 截取全部。',
        );
      }
      selected = [run.figures[index - 1]];
    } else {
      selected = run.figures.slice(0, maxFigures);
    }
    const notes = [explicitSelection ? '' : captureLimitNote(total, selected.length)];
    const highRes = options.highRes ?? (options.dpi !== undefined);
    const requestedDpi = Math.max(72, Math.min(600, Math.round(options.dpi ?? 300)));
    const exportedDpi = run.exportDpi ?? LOCAL_EXPORT_DPI;
    if (highRes && exportedDpi < requestedDpi) {
      notes.push(`本地批处理模式下图形在 matlab_run 结束时以 ${exportedDpi} dpi 导出；若需更高 DPI 请在脚本内调用 exportgraphics(..., 'Resolution', ${requestedDpi})。`);
    }
    const note = notes.filter(Boolean).join('\n');
    return { figures: selected.map((figure) => ({ ...figure })), total, note };
  } finally {
    await releaseWorkDir(run.workDir);
  }
}

/** 本地回读参数。 */
export interface ReadLocalOptions {
  /** 最大读取字节数，默认 256KB（与 online 回读上限一致）。 */
  maxBytes?: number;
  /** 相对路径基准；省略时依次取上一次运行的 cwd、上一次运行的工作目录（临时目录）、process.cwd()。 */
  cwd?: string | null;
  signal?: AbortSignal;
}

/**
 * 本地回读一个文件。
 *
 * 与 online 不同，这里允许非 ASCII 路径：不经过浏览器键盘输入，没有那层限制。
 * 返回结构与 readRemoteFile 兼容（data / attempts / savedPath）。
 *
 * 相对路径依次以显式 cwd → 上次运行声明的 cwd → 上次运行工作目录（临时目录）
 * → 当前进程目录为基准。
 *
 * @throws MatlabError `read-failed`（不存在/不是文件/超过上限/读失败）
 */
export async function readLocalFile(remotePath: string, options: ReadLocalOptions = {}): Promise<ReadRemoteResult> {
  throwIfAborted(options.signal);
  const base = options.cwd ?? lastLocalRun?.cwd ?? lastLocalRun?.workDir ?? process.cwd();
  const target = isAbsolute(remotePath) ? remotePath : resolve(base, remotePath);
  const protectedRun = lastLocalRun;
  const acquired = protectedRun ? isWithinWorkDir(target, protectedRun.workDir) : false;
  if (acquired) acquireWorkDir(protectedRun!.workDir);
  try {
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_READ_BYTES;
    let info;
    try {
      info = await stat(target);
    } catch {
      throw new MatlabError(
        'read-failed',
        `本地文件不存在或不可读：${target}`,
        '检查路径；相对路径依次以显式 cwd、上次运行的 cwd、上次运行的工作目录、当前进程目录为基准，也可以直接传绝对路径。',
      );
    }
    if (!info.isFile()) {
      throw new MatlabError('read-failed', `不是一个普通文件：${target}`, '传文件的完整路径。');
    }
    if (info.size > maxBytes) {
      throw new MatlabError(
        'read-failed',
        `文件超过 ${maxBytes} 字节上限：${target}（${info.size} 字节）。`,
        '本地后端可以直接用本地工具读取大文件；或把文件拆小后再回读。',
      );
    }
    try {
      const data = await readFile(target);
      return { data, attempts: 1, savedPath: target };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new MatlabError('read-failed', `本地文件读取失败：${target}（${detail}）`, '检查文件权限后重试。');
    }
  } finally {
    if (acquired) await releaseWorkDir(protectedRun!.workDir);
  }
}

/** 深度探针的只读代码（MATLAB / Octave 双兼容）。 */
export const LOCAL_PROBE_CODE = [
  'disp(version)',
  "try, v = ver('MATLAB'); fprintf('DSH_RELEASE=<%s>\\n', v.Release); fprintf('DSH_MVERSION=<%s>\\n', v.Version); catch, end",
  "try, fprintf('DSH_SIGNAL=<%d>\\n', license('test', 'Signal_Toolbox')); catch, end",
].join('; ');

/** 深度探针解析结果。 */
export interface LocalProbeResult {
  version: string;
  release: string;
  /** null 表示探针没给出结果（例如 Octave 没有 license）。 */
  signalToolbox: boolean | null;
}

/** 解析本地探针输出（纯函数，便于单测）。 */
export function parseLocalProbeOutput(text: string): LocalProbeResult {
  const grab = (label: string): string => {
    const match = new RegExp(label + '=<([^>\\n]*)>').exec(text);
    return match ? match[1] : '';
  };
  const markerVersion = grab('DSH_MVERSION');
  const release = grab('DSH_RELEASE').replace(/^\((.*)\)$/, '$1');
  const signal = grab('DSH_SIGNAL');
  let version = markerVersion;
  if (!version) {
    version =
      text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => /^\d+\.\d+/.test(line)) ?? '';
  }
  return {
    version,
    release,
    signalToolbox: signal === '1' ? true : signal === '0' ? false : null,
  };
}

/** 深度探针的外部依赖（测试注入固定文本）。 */
export interface LocalProbeDeps {
  runProbe?: (
    engine: LocalEngine,
    code: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<string>;
  detectMcp?: () => Promise<string | null>;
}

/** 默认探针：用一次不记录 lastLocalRun 的临时运行，避免覆盖用户的产物目录。 */
async function defaultProbeRunner(
  engine: LocalEngine,
  code: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const result = await runLocalInternal(
    { mode: 'code', code, cwd: null, timeoutMs, signal, engine },
    {},
    false,
  );
  return result.output;
}

/** 本地自检参数。 */
export interface ProbeLocalOptions {
  deep?: boolean;
  signal?: AbortSignal;
  deps?: LocalProbeDeps;
}

/**
 * 本地会话自检：返回与 online SessionStatus 兼容的对象。
 *
 * 本地后端没有页面/构建哈希，字段用明确的占位值；`deep: true` 时跑一次
 * 只读探针（版本 / release / Signal 授权），失败只写 notes 不抛错。
 */
export async function probeLocalSession(engine: LocalEngine, options: ProbeLocalOptions = {}): Promise<SessionStatus> {
  const signal = options.signal;
  throwIfAborted(signal);
  const notes: string[] = ['本地后端不依赖页面结构：命令行输入区/窗口文本区/实时输出区不适用。'];
  let mcpServer: string | null = null;
  try {
    mcpServer = options.deps?.detectMcp
      ? await options.deps.detectMcp()
      : await detectMatlabMcpServer();
  } catch {
    mcpServer = null;
  }
  if (!mcpServer) notes.push('未检测到官方 matlab-mcp-server（可选；本插件只做检测与衔接，不 vendor）。');

  const status: SessionStatus = {
    state: 'ready',
    pageTitle: '(本地引擎)',
    pageUrl: '(local)',
    frame: '',
    build: '',
    buildKnown: false,
    structures: { commandWindow: true, commandWindowView: true, liveOutput: true },
    server: null,
    notes,
    backend: 'local',
    engine: { kind: engine.kind, executable: engine.executable, version: null },
    mcpServer,
  };

  if (!options.deep) return status;

  try {
    const runProbe = options.deps?.runProbe ?? defaultProbeRunner;
    const output = await runProbe(engine, LOCAL_PROBE_CODE, PROBE_TIMEOUT_MS, signal);
    throwIfAborted(signal);
    const parsed = parseLocalProbeOutput(output);
    if (parsed.version) {
      (status.engine as SessionEngineInfo).version = parsed.version;
      notes.push(`引擎版本：${parsed.version}`);
    }
    if (parsed.release) notes.push(`MATLAB release：${parsed.release}`);
    if (parsed.signalToolbox !== null) {
      notes.push(`Signal Toolbox：${parsed.signalToolbox ? '可用' : '不可用'}。`);
    }
    if (!parsed.version && !parsed.release && !output.trim()) notes.push('深度探针没有输出。');
  } catch (error) {
    throwIfAborted(signal);
    const detail = error instanceof Error ? error.message : String(error);
    notes.push(`深度探针失败：${detail}`);
  }
  return status;
}
