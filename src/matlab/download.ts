// 从 MATLAB Online 的 Files 面板下载一个文件到本地（右键 → 下载）。
//
//   node lib/cli/mdownload.js <远端文件名> [本地目录]
//
// 实现要点：
//   1. Page.setDownloadBehavior 指定下载目录；
//   2. 文件行先 scrollIntoView，确认落在可视区（被裁掉时右键会落空）；
//   3. 右键 → 在 `.mwContextMenu` 里按多语言标签找「下载」项（匹配不到退回末项）→ 左键点击；
//   4. 轮询下载目录，等文件落盘（跳过 .crdownload 等临时文件）。
//
// 已知局限：Files 面板的目录与右键菜单在面板漂移时不可靠（docs/FINDINGS.md §12）；
// 失败时提示改用 matlab_read_file 从 MATLAB Drive 回读。

import { mkdirSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

import { sleep, throwIfAborted } from '../utils.js';
import { MatlabError } from './errors.js';
import { ensureIde, openOnlineSession, type OnlineSession } from './session.js';

/** 下载参数；port / match / frame 不传时用原型阶段的默认值。 */
export interface DownloadOptions {
  /** 远端文件名（Files 面板里显示的名字）。 */
  name: string;
  /** 本地下载目录（不存在会自动创建）。 */
  outDir: string;
  port?: number;
  match?: string;
  frame?: string;
  /** 可选取消信号：宿主取消任务时立即停止连接、求值、点击与轮询。 */
  signal?: AbortSignal;
}

export interface DownloadResult {
  file: string;
  path: string;
  bytes: number;
}

interface Point {
  x: number;
  y: number;
}

type FileRow = { found: false } | { found: true; inView: boolean; x: number; y: number };
/** 右键菜单里的一个可点击项（IDE 内坐标）。 */
interface MenuItem {
  text: string;
  x: number;
  y: number;
}

/** 「下载」菜单项的多语言标签；匹配时大小写与首尾空白不敏感。 */
export const DOWNLOAD_MENU_LABELS: readonly string[] = [
  '下载',
  'Download',
  '下載',
  'ダウンロード',
  'Herunterladen',
  'Télécharger',
  'Descargar',
  'Скачать',
  '다운로드',
];

/** 判断菜单项文字是否是「下载」标签（纯函数，便于单测）。 */
export function isDownloadMenuLabel(
  text: string,
  labels: readonly string[] = DOWNLOAD_MENU_LABELS,
): boolean {
  const normalized = text.trim().toLowerCase();
  return labels.some((label) => label.trim().toLowerCase() === normalized);
}

/**
 * 选择要点击的菜单项（纯函数）：
 * 命中多语言标签优先；否则退回「最后一个菜单项」的结构兜底；空菜单返回 -1。
 */
export function pickDownloadMenuItem(items: readonly { text: string }[]): number {
  if (!items.length) return -1;
  const hit = items.findIndex((item) => isDownloadMenuLabel(item.text));
  return hit >= 0 ? hit : items.length - 1;
}

/** 是否是已完成的下载文件（排除 Chrome 的 .crdownload 与 .tmp 临时文件）。 */
export function isCompletedDownload(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return !lower.endsWith('.crdownload') && !lower.endsWith('.tmp');
}

/** 本地下载路径：用 path.join 拼接，跨平台（含中文目录）且不硬编码分隔符。 */
export function downloadPath(outDir: string, fileName: string): string {
  return join(outDir, fileName);
}

/** 菜单里找不到「下载」项时的可行动错误（单独导出便于单测）。 */
export function buildDownloadMenuError(name: string): MatlabError {
  return new MatlabError(
    'download-failed',
    `右键菜单里没有找到「下载」项（文件：${name}）。`,
    'Files 面板的目录与右键菜单在面板漂移时不可靠（见 docs/FINDINGS.md §12）；可改用 matlab_read_file 从 MATLAB Drive 回读该文件。',
  );
}

/** 执行一段返回 JSON 字符串的表达式并解析。 */
async function evalJson<T>(
  session: OnlineSession,
  expression: string,
  contextId: number,
  signal?: AbortSignal,
): Promise<T> {
  return JSON.parse(String(await session.cdp.eval(expression, contextId, { signal }))) as T;
}

/** 取主页面里 IDE iframe 的左上角偏移（页面坐标 = iframe 偏移 + IDE 内坐标）。 */
async function readIframeOffset(session: OnlineSession, signal?: AbortSignal): Promise<Point> {
  if (!session.main) {
    throw new MatlabError(
      'connect-failed',
      '连上了浏览器，但没有拿到 MATLAB Online 主页面的执行上下文。',
      '刷新 MATLAB Online 页面后重试。',
    );
  }
  return evalJson<Point>(
    session,
    `(() => { const f = document.querySelector('iframe'); const r = f.getBoundingClientRect(); return JSON.stringify({ x: r.x, y: r.y }); })()`,
    session.main.id,
    signal,
  );
}

/** 右键 Files 面板里的一个文件并保存到 `outDir`，等文件真正落盘后返回信息。 */
export async function downloadRemoteFile(options: DownloadOptions): Promise<DownloadResult> {
  const name = options.name;
  const outDir = options.outDir;
  const signal = options.signal;
  throwIfAborted(signal);

  mkdirSync(outDir, { recursive: true });
  const before = new Set(readdirSync(outDir));

  const session = await openOnlineSession({
    port: options.port,
    match: options.match,
    frame: options.frame,
    signal,
  });
  try {
    // IDE 上下文缺失时 ensureIde 会按页面状态抛 needs-login / ide-closed / ui-changed。
    const ide = await ensureIde(session, signal);

    await session.cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: outDir }, { signal });

    const iframe = await readIframeOffset(session, signal);

    const row = await evalJson<FileRow>(
      session,
      `(() => {
      const target = ${JSON.stringify(name)};
      const hits = [...document.querySelectorAll('span,div,td')]
        .filter(e => e.children.length === 0 && e.textContent.trim() === target && e.getClientRects().length)
        .map(e => ({ e, r: e.getBoundingClientRect() }))
        .filter(o => o.r.height > 5 && o.r.width > 5);
      if (!hits.length) return JSON.stringify({ found: false });
      const best = hits.sort((a, b) => a.r.x - b.r.x || b.r.width - a.r.width)[0];
      best.e.scrollIntoView({ block: 'center' });
      const r = best.e.getBoundingClientRect();
      const inView = r.top > 0 && r.bottom < window.innerHeight && r.left > 0 && r.right < window.innerWidth;
      return JSON.stringify({ found: true, inView, x: r.x + 20, y: r.y + r.height / 2 });
    })()`,
      ide.id,
      signal,
    );
    if (!row.found) {
      throw new MatlabError(
        'download-failed',
        `文件行未找到（当前文件夹里没有该文件？）：${name}。`,
        '刷新 Files 面板并确认面板当前目录，然后重试；面板目录可能与 pwd 漂移（见 docs/FINDINGS.md §12），也可改用 matlab_read_file 回读。',
      );
    }
    if (!row.inView) {
      throw new MatlabError(
        'download-failed',
        `滚动后文件行仍不在可视区：${name}。`,
        '刷新 Files 面板后重试；右键下载在面板漂移时不可靠（见 docs/FINDINGS.md §12），也可改用 matlab_read_file 回读。',
      );
    }

    const rx = iframe.x + row.x,
      ry = iframe.y + row.y;
    // 先按 Esc 清掉可能残留的菜单：否则右键会被当成"关掉旧菜单"，抓不到新菜单。
    await session.cdp.press('Escape', signal);
    await sleep(200, signal);
    await session.cdp.send(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', x: rx, y: ry, button: 'right', clickCount: 1 },
      { signal },
    );
    await session.cdp.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: rx, y: ry, button: 'right', clickCount: 1 },
      { signal },
    );
    await sleep(900, signal);

    // 实测菜单容器是 .mwContextMenu，项文字在 .mwTextLine 或包裹它的叶子元素里（FINDINGS §12）。
    const items = await evalJson<MenuItem[]>(
      session,
      `(() => {
      const menus = [...document.querySelectorAll('.mwContextMenu')].filter(m => m.getClientRects().length);
      if (!menus.length) return JSON.stringify([]);
      const menu = menus[menus.length - 1];
      const items = [...menu.querySelectorAll('span,div,td')]
        .filter(e => e.children.length === 0 && e.getClientRects().length)
        .filter(e => (e.textContent || '').trim() && e.getAttribute('aria-disabled') !== 'true')
        .map(e => ({ e, r: e.getBoundingClientRect() }))
        .filter(o => o.r.width > 4 && o.r.height > 4)
        .map(o => ({ text: (o.e.textContent || '').trim(), x: o.r.x + o.r.width / 2, y: o.r.y + o.r.height / 2 }));
      return JSON.stringify(items);
    })()`,
      ide.id,
      signal,
    );
    const index = pickDownloadMenuItem(items);
    if (index < 0) throw buildDownloadMenuError(name);
    const item = items[index];

    await session.cdp.send(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', x: iframe.x + item.x, y: iframe.y + item.y, button: 'left', clickCount: 1 },
      { signal },
    );
    await session.cdp.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: iframe.x + item.x, y: iframe.y + item.y, button: 'left', clickCount: 1 },
      { signal },
    );

    const deadline = Date.now() + 60000;
    let got: string | null = null;
    const previousSizes = new Map<string, number>();
    const targetBase = basename(name);
    while (Date.now() < deadline) {
      throwIfAborted(signal);
      await sleep(700, signal);
      const fresh = readdirSync(outDir).filter((file) => !before.has(file) && isCompletedDownload(file));
      const stable: string[] = [];
      for (const file of fresh) {
        try {
          const size = statSync(join(outDir, file)).size;
          const prevSize = previousSizes.get(file);
          previousSizes.set(file, size);
          if (prevSize !== undefined && size === prevSize && size >= 0) stable.push(file);
        } catch {
          // 文件可能在本轮轮询间被浏览器移动/清理，下一轮再看。
        }
      }
      if (stable.length) {
        got =
          stable.find((file) => file === name || file.startsWith(targetBase)) ??
          stable[0];
        break;
      }
    }
    if (!got) {
      throw new MatlabError(
        'download-failed',
        `下载超时（60s）：没有等到 ${name} 落盘。`,
        '确认浏览器允许下载后重试；右键下载在面板漂移时不可靠（见 docs/FINDINGS.md §12），可改用 matlab_read_file 回读。',
      );
    }
    const downloadedPath = downloadPath(outDir, got);
    return { file: got, path: downloadedPath, bytes: statSync(downloadedPath).size };
  } finally {
    session.cdp.close();
  }
}
