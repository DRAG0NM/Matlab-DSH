/**
 * 图形窗口截图：直接导出 MATLAB Online IDE 里每个图窗的 `<canvas>` 内容。
 *
 * 为什么不用 exportgraphics + Files 面板下载（原型阶段的方案）：
 *   - exportgraphics 每张图要 10–30s，且要经过「上传 helper → 生成 PNG →
 *     Files 面板右键下载」，链路长；
 *   - 实测 Files 面板的目录与上传目标会跟 MATLAB 的 `pwd` 漂移，下载并不可靠
 *     （详见 docs/FINDINGS.md）。
 *
 * 实测事实（docs/FINDINGS.md §11）：每个图窗是一个 `.figureContentPane`，
 * 内含一个 `<canvas>`；**隐藏标签页的 canvas 也保留着自己的渲染结果**，
 * 因此不需要切换标签页，直接逐个 `toDataURL('image/png')` 即可——
 * 又快（秒级）、又没有“切页后拿到上一张画面”的竞态。
 *
 * 高分辨率模式在 MATLAB 侧导出临时 PNG，使用文件回读通道取得原始字节。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import { parsePngSize, randomToken, sleep, throwIfAborted } from '../utils.js';
import { MatlabError } from './errors.js';
import { runRemote } from './run.js';
import { readRemoteFile } from './transfer.js';
import { ensureIde, openOnlineSession, type OnlineSession, type SessionConnection } from './session.js';

export interface CaptureFigureDeps {
  runRemote?: typeof runRemote;
  readRemoteFile?: typeof readRemoteFile;
  openSession?: typeof openOnlineSession;
}

/** 截图参数。 */
export interface CaptureOptions {
  /** 1-based 图形窗口序号（按图窗标签页顺序）；省略表示全部。 */
  figure?: number | null;
  /** 本地保存目录，默认 `~/.dsh/browser-lab/screenshots`。 */
  outDir?: string;
  connection?: SessionConnection;
  /** 单次最多导出几张，默认 4（与附件回传数量、token 成本平衡）。 */
  maxFigures?: number;
  /** Export a white-background report PNG from MATLAB instead of reading the IDE canvas. */
  highRes?: boolean;
  /** Export resolution, clamped to 72–600 dpi. Defaults to 300. */
  dpi?: number;
  /** 可选取消信号：DSH 宿主取消任务时立即停止连接、轮询与点击。 */
  signal?: AbortSignal;
}

/** 一张已保存到本地的截图。 */
export interface CapturedFigure {
  /** 图窗标签文字，例如 `Figure 1`（仅用于展示）。 */
  label: string;
  file: string;
  path: string;
  bytes: number;
  width: number;
  height: number;
}

/** 一次截图的结果。 */
export interface CaptureResult {
  figures: CapturedFigure[];
  /** 调用时打开的图形窗口总数。 */
  total: number;
  note: string;
}

const DEFAULT_OUT_DIR = join(homedir(), '.dsh', 'browser-lab', 'screenshots');
const MAX_FIGURES_DEFAULT = 4;
const HIGH_RES_HINT = '确认图窗仍打开且 MATLAB Drive 可写后重试，或在脚本内调用 exportgraphics。';

/**
 * 列出图窗面板：`.figureContentPane` 按 DOM 顺序对应标签页顺序；
 * 标签文字从 `[role=tab][aria-controls]` 反查（失败时退回 `Figure N`）。
 */
const LIST_PANES = `(() => {
  const tabs = new Map();
  for (const tab of document.querySelectorAll('[role=tab][aria-controls]')) {
    const id = tab.getAttribute('aria-controls') || '';
    if (!id || tabs.has(id)) continue;
    const rect = tab.getBoundingClientRect();
    tabs.set(id, {
      label: (tab.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60),
      selected: tab.getAttribute('aria-selected') === 'true',
      x: rect.x + rect.width / 2,
      y: rect.y + rect.height / 2,
    });
  }
  const panes = [...document.querySelectorAll('.figureContentPane')];
  return JSON.stringify(panes.map((pane, index) => {
    const tab = tabs.get(pane.id);
    return {
      paneId: pane.id,
      label: (tab && tab.label) || ('Figure ' + (index + 1)),
      visible: getComputedStyle(pane).visibility === 'visible',
      selected: !!(tab && tab.selected),
      hasCanvas: !!pane.querySelector('canvas'),
      tabX: tab ? tab.x : null,
      tabY: tab ? tab.y : null,
    };
  }));
})()`;

/** 导出指定面板的 canvas PNG（隐藏标签页也能拿到自己的渲染结果）。 */
function capturePaneExpression(paneId: string): string {
  return `(() => {
    const pane = document.getElementById(${JSON.stringify(paneId)});
    if (!pane) return JSON.stringify({ found: false, reason: 'pane-missing' });
    const canvas = pane.querySelector('canvas');
    if (!canvas) return JSON.stringify({ found: false, reason: 'canvas-missing' });
    let data = null;
    let error = null;
    try {
      data = canvas.toDataURL('image/png');
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    return JSON.stringify({ found: data !== null, data, error, width: canvas.width, height: canvas.height });
  })()`;
}

/** 图窗面板（解析后的结构）。 */
interface FigurePane {
  paneId: string;
  label: string;
  visible: boolean;
  selected: boolean;
  /** 面板里是否有 canvas；false 表示客户端还没为这个图窗初始化渲染表面。 */
  hasCanvas: boolean;
  /** 图窗标签页中心坐标（IDE 内坐标）；没有标签页时为 null。 */
  tabX: number | null;
  tabY: number | null;
}

/** 一张 canvas 导出结果。 */
interface CanvasCapture {
  data: Buffer;
  width: number;
  height: number;
}

/** 截图文件的命名（token 避免覆盖上一次的产物）。 */
export function figureFileName(token: string, index: number): string {
  return `matlab_fig_${token}_${index}.png`;
}

/** 生成「本次只截了 N 张」的提示（纯函数，便于测试）。 */
export function captureLimitNote(total: number, captured: number): string {
  if (total <= captured) return '';
  return `共有 ${total} 个图窗，本次只截取 ${captured} 张；可传 figure 指定序号，或再次调用取得其余图片。`;
}

export function buildHighResExportCommand(token: string, figure?: number | null, dpi = 300, maxFigures = 4): string {
  const safeDpi = Math.max(72, Math.min(600, Math.round(dpi)));
  const limit = Math.max(1, Math.trunc(maxFigures));
  const figures = `dshv_figures_${token}`;
  const targets = `dshv_targets_${token}`;
  const order = `dshv_order_${token}`;
  const index = `dshv_index_${token}`;
  const png = `dshv_png_${token}`;
  const stagePng = `dshv_stage_png_${token}`;
  const failed = `dshv_export_failed_${token}`;
  const selection = figure === undefined || figure === null
    ? `1:min(numel(${figures}), ${limit})`
    : `${figure}`;
  return [
    `${figures} = findobj(0, 'Type', 'figure')`,
    `if numel(${figures}) < ${figure ?? 1}, fprintf('<<<DSH:HIGHRES:NO_FIGURE>>>\\n')`,
    'else',
    `[~, ${order}] = sort([${figures}.Number])`,
    `${figures} = ${figures}(${order})`,
    `${targets} = ${figures}(${selection})`,
    `${failed} = false`,
    `for ${index} = 1:numel(${targets})`,
    `${stagePng} = fullfile('/MATLAB Drive', ['dsh_highres_stage_${token}_' num2str(${index}) '.png'])`,
    `${png} = fullfile('/MATLAB Drive', ['dsh_highres_${token}_' num2str(${index}) '.png'])`,
    'try',
    `exportgraphics(${targets}(${index}), ${stagePng}, 'Resolution', ${safeDpi}, 'BackgroundColor', 'white')`,
    'catch',
    `try, print(${targets}(${index}), ${stagePng}, '-dpng', sprintf('-r%d', ${safeDpi})); catch, ${failed} = true; end`,
    'end',
    // A fresh Drive copy can be read by fopen even when the export itself reads as empty.
    `if ~${failed}, try, ${failed} = ~copyfile(${stagePng}, ${png}, 'f'); catch, ${failed} = true; end; end`,
    `try, if isfile(${stagePng}), delete(${stagePng}); end; catch, end`,
    `if ${failed} || ~isfile(${png}), ${failed} = true; break; end`,
    'end',
    `if ${failed}, fprintf('<<<DSH:HIGHRES:EXPORT_FAILED>>>\\n'); else, fprintf('<<<DSH:HIGHRES:%d:%d>>>\\n', numel(${figures}), numel(${targets})); end`,
    'end',
    `clear ${figures} ${order} ${targets} ${index} ${png} ${stagePng} ${failed}`,
  ].join('; ');
}

async function captureHighResFigures(options: CaptureOptions, deps: CaptureFigureDeps): Promise<CaptureResult> {
  const dpi = Math.max(72, Math.min(600, Math.round(options.dpi ?? 300)));
  const { figure, signal } = options;
  if (figure != null && (!Number.isInteger(figure) || figure < 1)) {
    throw new MatlabError('no-figures', `第 ${figure} 个图窗不存在。`, '传入从 1 开始的图窗序号。');
  }
  const limit = figure == null ? Math.max(1, Math.trunc(options.maxFigures ?? MAX_FIGURES_DEFAULT)) : 1;
  const token = randomToken();
  const run = deps.runRemote ?? runRemote;
  const readFile = deps.readRemoteFile ?? readRemoteFile;
  const remotePaths = Array.from({ length: limit }, (_, index) => `/MATLAB Drive/dsh_highres_${token}_${index + 1}.png`);
  let mayHaveExports = true;
  try {
    const outcome = await run({
      mode: 'raw', value: buildHighResExportCommand(token, figure, dpi, limit),
      timeoutMs: 60_000, cwd: null, quiet: true, signal,
    }, options.connection);
    if (outcome.kind !== 'raw-ok') throw new Error('MATLAB 未在时限内完成 PNG 导出。');
    if (/^<<<DSH:HIGHRES:NO_FIGURE>>>\s*$/m.test(outcome.output)) {
      mayHaveExports = false;
      throw new MatlabError('no-figures', 'MATLAB Online 当前没有所选图窗。', '检查 figure 序号，或先用 matlab_run 画图。');
    }
    if (/^<<<DSH:HIGHRES:EXPORT_FAILED>>>\s*$/m.test(outcome.output)) throw new Error('MATLAB 导出 PNG 或复制到 Drive 回读路径失败。');
    const manifest = /^<<<DSH:HIGHRES:(\d+):(\d+)>>>\s*$/m.exec(outcome.output);
    if (!manifest) throw new Error('MATLAB 没有返回高分辨率 PNG 清单。');
    const total = Number(manifest[1]);
    const count = Number(manifest[2]);
    if (count < 1 || count > limit || count > total) throw new Error('MATLAB 返回的 PNG 数量无效。');
    const figures: CapturedFigure[] = [];
    for (const [index, remotePath] of remotePaths.slice(0, count).entries()) {
      const result = await readFile({
        remotePath, connection: options.connection, outDir: options.outDir ?? DEFAULT_OUT_DIR,
        maxBytes: 8 * 1024 * 1024, timeoutMs: 300_000, signal,
      });
      const { width, height } = parsePngSize(result.data);
      if (!width || !height) throw new Error(`回读结果缺少有效的 PNG 尺寸：${remotePath}`);
      figures.push({ label: `Figure ${figure ?? index + 1}`, file: basename(result.savedPath), path: result.savedPath, bytes: result.data.length, width, height });
    }
    const note = [`已从 MATLAB 导出 ${dpi} dpi PNG。`, figure == null ? captureLimitNote(total, count) : ''];
    return { figures, total, note: note.filter(Boolean).join('\n') };
  } catch (error) {
    throwIfAborted(signal);
    if (error instanceof MatlabError && error.code === 'no-figures') throw error;
    throw new MatlabError('screenshot-failed', `高分辨率截图失败：${error instanceof Error ? error.message : String(error)}`, HIGH_RES_HINT);
  } finally {
    if (mayHaveExports) {
      const cleanupSignal = signal?.aborted ? AbortSignal.timeout(10_000) : signal;
      const stagePaths = Array.from({ length: limit }, (_, index) => `/MATLAB Drive/dsh_highres_stage_${token}_${index + 1}.png`);
      const value = [...remotePaths, ...stagePaths]
        .map((path) => `try, if isfile('${path}'), delete('${path}'); end; catch, end`).join('; ');
      await run({ mode: 'raw', value, timeoutMs: 10_000, cwd: null, quiet: true, signal: cleanupSignal }, options.connection).catch(() => {});
    }
  }
}

/** 读取图窗面板列表。 */
async function readPanes(session: OnlineSession, signal?: AbortSignal): Promise<FigurePane[]> {
  throwIfAborted(signal);
  const ide = session.ide;
  if (!ide) return [];
  const raw = await session.cdp.eval(LIST_PANES, ide.id, { signal }).catch(() => {
    throwIfAborted(signal);
    return null;
  });
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as Partial<FigurePane>[];
    return parsed
      .filter((pane) => typeof pane.paneId === 'string' && pane.paneId.length > 0)
      .map((pane) => ({
        paneId: String(pane.paneId),
        label: typeof pane.label === 'string' ? pane.label : 'Figure',
        visible: pane.visible === true,
        selected: pane.selected === true,
        hasCanvas: pane.hasCanvas === true,
        tabX: typeof pane.tabX === 'number' ? pane.tabX : null,
        tabY: typeof pane.tabY === 'number' ? pane.tabY : null,
      }));
  } catch {
    return [];
  }
}

/** 页面坐标 = iframe 偏移 + IDE 内坐标。 */
async function readIframeOffset(session: OnlineSession, signal?: AbortSignal): Promise<{ x: number; y: number }> {
  throwIfAborted(signal);
  if (!session.main) return { x: 0, y: 0 };
  const raw = await session.cdp
    .eval(
      `(() => {
        const frame = document.querySelector('iframe');
        if (!frame) return JSON.stringify({ x: 0, y: 0 });
        const rect = frame.getBoundingClientRect();
        return JSON.stringify({ x: rect.x, y: rect.y });
      })()`,
      session.main.id,
      { signal },
    )
    .catch(() => {
      throwIfAborted(signal);
      return null;
    });
  if (typeof raw !== 'string') return { x: 0, y: 0 };
  try {
    const parsed = JSON.parse(raw) as { x?: number; y?: number };
    return { x: typeof parsed.x === 'number' ? parsed.x : 0, y: typeof parsed.y === 'number' ? parsed.y : 0 };
  } catch {
    return { x: 0, y: 0 };
  }
}

/** 点击一个 IDE 内的点（页面级坐标）。 */
async function clickAt(
  session: OnlineSession,
  offset: { x: number; y: number },
  x: number,
  y: number,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const pageX = offset.x + x;
  const pageY = offset.y + y;
  const cdp = session.cdp;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pageX, y: pageY, button: 'none', buttons: 0 }, { signal });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pageX, y: pageY, button: 'left', buttons: 1, clickCount: 1 }, { signal });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pageX, y: pageY, button: 'left', buttons: 0, clickCount: 1 }, { signal });
}

/** 读一次指定面板的 canvas；空帧返回 null。 */
async function capturePaneOnce(
  session: OnlineSession,
  paneId: string,
  signal?: AbortSignal,
): Promise<CanvasCapture | null> {
  throwIfAborted(signal);
  const ide = session.ide;
  if (!ide) return null;
  const raw = await session.cdp.eval(capturePaneExpression(paneId), ide.id, { signal }).catch(() => {
    throwIfAborted(signal);
    return null;
  });
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as {
      found?: boolean;
      data?: string | null;
      width?: number;
      height?: number;
    };
    if (!parsed.found || typeof parsed.data !== 'string' || parsed.data.length <= 512) return null;
    const base64 = parsed.data.includes(',') ? parsed.data.slice(parsed.data.indexOf(',') + 1) : parsed.data;
    return {
      data: Buffer.from(base64, 'base64'),
      width: typeof parsed.width === 'number' ? parsed.width : 0,
      height: typeof parsed.height === 'number' ? parsed.height : 0,
    };
  } catch {
    return null;
  }
}

/**
 * 导出指定面板的 canvas。
 *
 * 通常隐藏标签页也有自己的渲染结果，直接读即可。但如果图窗是在页面被后台节流时
 * 创建的，客户端可能还没渲染过（canvas 为空）：这时点一下它的标签页激活重绘，
 * 再轮询读取。读取始终按 paneId，不会像"读最前可见面板"那样拿错图。
 */
async function capturePane(
  session: OnlineSession,
  pane: FigurePane,
  getOffset: () => Promise<{ x: number; y: number }>,
  signal?: AbortSignal,
): Promise<CanvasCapture | null> {
  const direct = await capturePaneOnce(session, pane.paneId, signal);
  if (direct) return direct;
  if (pane.tabX === null || pane.tabY === null) return null;
  const offset = await getOffset();
  for (let round = 0; round < 2; round += 1) {
    throwIfAborted(signal);
    await clickAt(session, offset, pane.tabX, pane.tabY, signal);
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await sleep(160, signal);
      const capture = await capturePaneOnce(session, pane.paneId, signal);
      if (capture) return capture;
    }
  }
  return null;
}

/** 保存一次 canvas 导出。 */
async function saveCapture(
  capture: CanvasCapture,
  outDir: string | undefined,
  label: string,
  token: string,
  index: number,
): Promise<CapturedFigure> {
  const dir = outDir ?? DEFAULT_OUT_DIR;
  await mkdir(dir, { recursive: true });
  const file = figureFileName(token, index);
  const path = join(dir, file);
  await writeFile(path, capture.data);
  return {
    label,
    file,
    path,
    bytes: capture.data.length,
    width: capture.width,
    height: capture.height,
  };
}

/**
 * 截图当前 MATLAB Online 会话里打开的图窗。
 *
 * @throws MatlabError `no-figures` / `screenshot-failed`
 */
export async function captureFigures(options: CaptureOptions = {}, deps: CaptureFigureDeps = {}): Promise<CaptureResult> {
  const signal = options.signal ?? options.connection?.signal;
  throwIfAborted(signal);
  if (options.highRes ?? (options.dpi !== undefined)) return captureHighResFigures({ ...options, signal }, deps);
  const session = await (deps.openSession ?? openOnlineSession)({ ...(options.connection ?? {}), signal });
  try {
    await ensureIde(session, signal);
    const maxFigures = Math.max(1, options.maxFigures ?? MAX_FIGURES_DEFAULT);

    let panes = await readPanes(session, signal);
    // IDE 刚执行完画图命令时，面板可能晚一拍出现。
    for (let attempt = 0; attempt < 4 && panes.length === 0; attempt += 1) {
      await sleep(250, signal);
      panes = await readPanes(session, signal);
    }
    const total = panes.length;
    if (total === 0) {
      throw new MatlabError(
        'no-figures',
        'MATLAB Online 当前没有打开的图形窗口。',
        '先用 matlab_run 画图（例如 figure; plot(1:10)），再调用 matlab_screenshot。',
      );
    }

    const explicitSelection = options.figure !== undefined && options.figure !== null;
    let targets: FigurePane[];
    if (explicitSelection) {
      if (!Number.isInteger(options.figure) || (options.figure as number) < 1 || (options.figure as number) > total) {
        throw new MatlabError(
          'no-figures',
          `第 ${options.figure} 个图窗不存在（当前共 ${total} 个图窗）。`,
          '传 1 到当前图窗数之间的序号，或省略 figure 截取全部。',
        );
      }
      targets = [panes[(options.figure as number) - 1]];
    } else {
      targets = panes.slice(0, maxFigures);
    }

    const token = randomToken();
    const figures: CapturedFigure[] = [];
    const failed: string[] = [];
    let offsetCache: { x: number; y: number } | null = null;
    const getOffset = async (): Promise<{ x: number; y: number }> => {
      if (!offsetCache) offsetCache = await readIframeOffset(session, signal);
      return offsetCache;
    };
    for (let index = 0; index < targets.length; index += 1) {
      throwIfAborted(signal);
      const pane = targets[index];
      const capture = await capturePane(session, pane, getOffset, signal);
      if (!capture) {
        failed.push(pane.label);
        continue;
      }
      figures.push(await saveCapture(capture, options.outDir, pane.label, token, figures.length + 1));
    }

    // 为了渲染空白图窗可能激活过其它标签页：尽量切回用户原来的活动图窗。
    if (offsetCache) {
      const original = panes.find((pane) => pane.selected);
      if (original && original.tabX !== null && original.tabY !== null) {
        await clickAt(session, offsetCache, original.tabX, original.tabY, signal);
        await sleep(150, signal);
      }
    }

    // 客户端没为图窗初始化 canvas 时，页内点击/重绘都救不回来（实测），
    // 只能让用户刷新页面；MATLAB 会话与图窗会保留在服务端。
    const uninitialized = targets.filter((pane) => !pane.hasCanvas).map((pane) => pane.label);
    const renderHint = uninitialized.length
      ? `检测到 ${uninitialized.join('、')} 的渲染表面没有初始化：这通常发生在浏览器页面长时间不可见时创建图窗。刷新 MATLAB Online 页面（F5）后重试，MATLAB 会话与图窗不会丢失。`
      : '刷新 MATLAB Online 页面后重试；或在 matlab_run 里用 exportgraphics 导出。';

    if (!figures.length) {
      throw new MatlabError(
        'screenshot-failed',
        `图窗画面没有导出成功（${failed.join('、') || '未知图窗'} 的 canvas 为空）。`,
        renderHint,
      );
    }

    const notes: string[] = [];
    if (failed.length) notes.push(`有 ${failed.length} 个图窗没能导出：${failed.join('、')}。${renderHint}`);
    if (!explicitSelection) {
      const limit = captureLimitNote(total, figures.length);
      if (limit) notes.push(limit);
    }
    return { figures, total, note: notes.join('\n') };
  } finally {
    session.cdp.close();
  }
}
