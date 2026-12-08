/**
 * 统一错误模型：每个失败都带一个稳定错误码和一句"下一步该做什么"。
 *
 * 错误码给程序判断（测试、未来可能的自动重试），hint 给 agent 决定下一步，
 * 两者都不依赖界面语言。设计约束见 docs/DESIGN.md「错误模型」。
 *
 * 为什么不直接用 Error：调用方需要区分"用户没登录（停手）"和"执行超时（可重试）"，
 * 这正是本项目原型阶段最大的体验问题——所有失败看起来都像"命令没进去"。
 */

/** 失败类别。新增值必须同步 docs/DESIGN.md 的错误码表。 */
export type MatlabErrorCode =
  /** 连不上本机调试端口：浏览器没起、没开调试端口，或端口不对。 */
  | 'cdp-unavailable'
  /** 调试端口上没有任何可用页面。 */
  | 'page-not-found'
  /** 未登录，或登录态失效。 */
  | 'needs-login'
  /** 已登录但还没打开 MATLAB Online IDE（停在 MATLAB Home）。 */
  | 'ide-closed'
  /** 页面结构跟已验证版本不一致（选择器/构建哈希变化）。 */
  | 'ui-changed'
  /** 超过超时时间仍在忙碌。 */
  | 'busy-timeout'
  /** 焦点不在命令行窗口，拒绝输入（防止污染用户文件）。 */
  | 'focus-refused'
  /** 命令行输入没有完整落键。 */
  | 'input-failed'
  /** 图形窗口导出失败（例如 exportgraphics 不可用）。 */
  | 'screenshot-failed'
  /** 没有打开的图形窗口可截图。 */
  | 'no-figures'
  /** 从 Files 面板下载产物失败。 */
  | 'download-failed'
  /** 上传的脚本/helper 没到 MATLAB 能找到的位置。 */
  | 'upload-failed'
  /** 从 MATLAB Drive 回读文件失败（不存在/过大/内容不完整）。 */
  | 'read-failed'
  /** 本机找不到可用的 matlab / octave-cli，或显式路径不可执行。 */
  | 'local-unavailable'
  /** 连接建立后收集执行上下文等环节失败。 */
  | 'connect-failed'
  /** 未归类的失败。 */
  | 'unknown';

/** 带错误码与行动建议的失败。 */
export class MatlabError extends Error {
  readonly code: MatlabErrorCode;
  /** 一句话说明下一步该做什么；没有建议时为 undefined。 */
  readonly hint: string | undefined;

  constructor(code: MatlabErrorCode, message: string, hint?: string) {
    super(message);
    this.name = 'MatlabError';
    this.code = code;
    this.hint = hint;
  }
}

/** 判断一个值是不是本项目的错误模型。 */
export function isMatlabError(value: unknown): value is MatlabError {
  return value instanceof MatlabError;
}

/** 把任意 catch 到的值翻译成模型可读的失败文本（错误码 + 原因 + 下一步）。 */
export function formatError(error: unknown): string {
  if (isMatlabError(error)) {
    const lines = [`[${error.code}] ${error.message}`];
    if (error.hint) lines.push(`下一步：${error.hint}`);
    return lines.join('\n');
  }
  const message = error instanceof Error ? error.message : String(error);
  return `[unknown] ${message}`;
}

/** 连不上调试端口。 */
export function connectionFailure(port: number, cause: unknown): MatlabError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new MatlabError(
    'cdp-unavailable',
    `连不上本机 ${port} 端口的浏览器调试接口（${detail}）。`,
    '用独立 profile 启动带 --remote-debugging-port 的 Edge 并打开 MATLAB Online，再重试；插件不会替你启动浏览器。',
  );
}

/** 调试端口上没有页面。 */
export function pageMissing(port: number): MatlabError {
  return new MatlabError(
    'page-not-found',
    `调试端口 ${port} 上没有可用的页面。`,
    '在该 Edge 窗口里打开 https://matlab.mathworks.com 后重试。',
  );
}

/** 页面状态分类所需的、与界面语言无关的事实。 */
export interface PageFacts {
  title: string;
  href: string;
  /** 页面上有密码框：登录页的最强信号，不依赖界面文案。 */
  hasPassword: boolean;
  /** 页面上有「打开 MATLAB Online」按钮：已登录但停在 Home。 */
  hasIdeButton: boolean;
}

/** 页面状态：登录页 / 已登录未进 IDE / IDE 加载中 / 无法识别 / IDE 已就绪（由执行上下文判断）。 */
export type PageState = 'signin' | 'home' | 'loading' | 'unknown';

/**
 * 纯函数：根据页面事实判断状态。
 *
 * 刻意不匹配"就绪/忙碌"这类本地化文案（见 docs/FINDINGS.md §5）：
 * 登录页用密码框判断，Home 页用 IDE 入口按钮判断。
 */
export function classifyPage(facts: PageFacts): PageState {
  if (facts.hasPassword || /login\.mathworks\.com/i.test(facts.href)) return 'signin';
  if (facts.hasIdeButton || /MATLAB\s*Home/i.test(facts.title)) return 'home';
  if (/^MATLAB\b/i.test(facts.title)) return 'loading';
  return 'unknown';
}

/** 把非 IDE 的页面状态翻译成带行动建议的错误。 */
export function pageStateError(state: PageState, facts?: PageFacts): MatlabError {
  const suffix = facts && facts.title ? `（页面标题：${facts.title}）` : '';
  switch (state) {
    case 'signin':
      return new MatlabError(
        'needs-login',
        `浏览器当前停在 MathWorks 登录页，MATLAB Online 尚未登录${suffix}。`,
        '在那个带调试端口的 Edge 窗口里手动登录 MathWorks 账号并进入 MATLAB Online，然后重试；插件不接触任何凭据。',
      );
    case 'home':
      return new MatlabError(
        'ide-closed',
        `已登录 MathWorks，但还没有打开 MATLAB Online IDE${suffix}。`,
        '在 MATLAB Home 页面点「打开 MATLAB Online」，等命令窗口出现后重试。',
      );
    case 'loading':
      return new MatlabError(
        'ui-changed',
        `MATLAB 页面里暂时没有 IDE 的执行上下文，可能仍在加载${suffix}。`,
        '等几秒后重试；若一直如此，刷新 MATLAB Online 页面。',
      );
    default:
      return new MatlabError(
        'unknown',
        `无法识别当前浏览器页面的状态${suffix}。`,
        '确认该标签页是 https://matlab.mathworks.com，并且没有停在其它页面。',
      );
  }
}

/** IDE 存在但关键结构缺失。 */
export function structureError(missing: readonly string[]): MatlabError {
  return new MatlabError(
    'ui-changed',
    `MATLAB Online IDE 的页面结构和已验证版本不一致：缺少 ${missing.join('、')}。`,
    '先用 matlab_session_status 记录页面标题、构建哈希与结构检查结果并报告维护者；不要盲目输入，可能污染用户文件。',
  );
}

/**
 * 执行超时。
 *
 * 文案保持后端中性：online 与 local 共用同一个错误码，调用方（模型）只需要
 * 知道「MATLAB 没有在时限内返回」，具体是页面忙碌还是本机引擎卡住由 hint 区分。
 */
export function timeoutError(timeoutMs: number, tail: string): MatlabError {
  const seconds = Math.round(timeoutMs / 1000);
  const detail = tail.trim().slice(-1500);
  return new MatlabError(
    'busy-timeout',
    `MATLAB 在 ${seconds}s 内没有返回结果。` +
      (detail ? ` 最后一段输出：\n${detail}` : ' 没有输出。'),
    'online 后端确认 MATLAB Online 处于「就绪」状态；local 后端确认本机引擎能正常启动。画图/长脚本可以调大 timeoutSeconds，仍失败就重启会话（online）或结束残留引擎进程（local）再试。',
  );
}
