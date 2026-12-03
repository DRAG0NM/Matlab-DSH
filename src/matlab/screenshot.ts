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
 * 设计取舍：截图是「所见即所得」，不做白底重排；需要报告级白底图时，
 * 让用户在 matlab_run 里用 exportgraphics 自己导出。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { MatlabError } from './errors.js';
import { ensureIde, openOnlineSession, type OnlineSession, type SessionConnection } from './session.js';

/** 截图参数。 */
export interface CaptureOptions {
  /** 1-based 图形窗口序号（按图窗标签页顺序）；省略表示全部。 */
  figure?: number | null;
  /** 本地保存目录，默认 `~/.dsh/browser-lab/screenshots`。 */
  outDir?: string;
  connection?: SessionConnection;
  /** 单次最多导出几张，默认 4（与附件回传数量、token 成本平衡）。 */
  maxFigures?: number;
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

/**
 * 列出图窗面板：`.figureContentPane` 按 DOM 顺序对应标签页顺序；
 * 标签文字从 `[role=tab][aria-controls]` 反查（失败时退回 `Figure N`）。
 */
const LIST_PANES = `(() => {
  const labels = new Map();
  for (const tab of document.querySelectorAll('[role=tab][aria-controls]')) {
    const id = tab.getAttribute('aria-controls') || '';
    if (id && !labels.has(id)) {
      labels.set(id, (tab.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60));
    }
  }
  const panes = [...document.querySelectorAll('.figureContentPane')];
  return JSON.stringify(panes.map((pane, index) => ({
    paneId: pane.id,
    label: labels.get(pane.id) || ('Figure ' + (index + 1)),
    visible: getComputedStyle(pane).visibility === 'visible',
  })));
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
}

/** 一张 canvas 导出结果。 */
interface CanvasCapture {
  data: Buffer;
  width: number;
  height: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomToken(): string {
  return Math.random().toString(36).slice(2, 8);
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

/** 读取图窗面板列表。 */
async function readPanes(session: OnlineSession): Promise<FigurePane[]> {
  const ide = session.ide;
  if (!ide) return [];
  const raw = await session.cdp.eval(LIST_PANES, ide.id).catch(() => null);
  if (typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw) as Partial<FigurePane>[];
    return parsed
      .filter((pane) => typeof pane.paneId === 'string' && pane.paneId.length > 0)
      .map((pane) => ({
        paneId: String(pane.paneId),
        label: typeof pane.label === 'string' ? pane.label : 'Figure',
        visible: pane.visible === true,
      }));
  } catch {
    return [];
  }
}

/** 导出指定面板的 canvas；空帧时短暂重试（刚重绘时 WebGL 可能尚未提交）。 */
async function capturePane(
  session: OnlineSession,
  paneId: string,
  attempts = 3,
): Promise<CanvasCapture | null> {
  const ide = session.ide;
  if (!ide) return null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const raw = await session.cdp.eval(capturePaneExpression(paneId), ide.id).catch(() => null);
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw) as {
          found?: boolean;
          data?: string | null;
          width?: number;
          height?: number;
        };
        if (parsed.found && typeof parsed.data === 'string' && parsed.data.length > 512) {
          const base64 = parsed.data.includes(',') ? parsed.data.slice(parsed.data.indexOf(',') + 1) : parsed.data;
          return {
            data: Buffer.from(base64, 'base64'),
            width: typeof parsed.width === 'number' ? parsed.width : 0,
            height: typeof parsed.height === 'number' ? parsed.height : 0,
          };
        }
      } catch {
        /* 解析失败按一次空帧处理 */
      }
    }
    await sleep(220);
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
export async function captureFigures(options: CaptureOptions = {}): Promise<CaptureResult> {
  const session = await openOnlineSession(options.connection ?? {});
  try {
    await ensureIde(session);
    const maxFigures = Math.max(1, options.maxFigures ?? MAX_FIGURES_DEFAULT);

    let panes = await readPanes(session);
    // IDE 刚执行完画图命令时，面板可能晚一拍出现。
    for (let attempt = 0; attempt < 4 && panes.length === 0; attempt += 1) {
      await sleep(250);
      panes = await readPanes(session);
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
    for (let index = 0; index < targets.length; index += 1) {
      const pane = targets[index];
      const capture = await capturePane(session, pane.paneId);
      if (!capture) {
        failed.push(pane.label);
        continue;
      }
      figures.push(await saveCapture(capture, options.outDir, pane.label, token, figures.length + 1));
    }

    if (!figures.length) {
      throw new MatlabError(
        'screenshot-failed',
        `图窗画面没有导出成功（${failed.join('、') || '未知图窗'} 的 canvas 为空）。`,
        '可以改用 exportgraphics 落盘再取回；或刷新 MATLAB Online 页面后重试。',
      );
    }

    const notes: string[] = [];
    if (failed.length) notes.push(`有 ${failed.length} 个图窗没能导出：${failed.join('、')}。`);
    if (!explicitSelection) {
      const limit = captureLimitNote(total, figures.length);
      if (limit) notes.push(limit);
    }
    return { figures, total, note: notes.join('\n') };
  } finally {
    session.cdp.close();
  }
}
