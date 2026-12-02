/**
 * 键盘映射：把字符/键名翻译成 `Input.dispatchKeyEvent` 需要的字段。
 *
 * 为什么必须手写这张表：MATLAB Online 的命令行是 Dojo 组件，监听的是
 * `keydown`，只给 `textarea.value` 赋值不会被识别；而 CDP 的
 * `windowsVirtualKeyCode` / `code` 都不是浏览器自动补的，必须逐个字符给出。
 */

/** 一个具名键在 CDP 里的表示。 */
export interface KeySpec {
  key: string;
  code: string;
  vk: number;
  /** 只有会产生字符的键（如 Enter → '\r'）才需要发 `char` 事件。 */
  text?: string;
}

/** `press()` 支持的具名键。 */
export const KEYS: Record<string, KeySpec> = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
};

const VK_EXTRA: Record<string, number> = {
  '(': 57, ')': 48, '[': 219, ']': 221, '{': 219, '}': 221, ';': 186, ':': 186, "'": 222, '"': 222,
  ',': 188, '<': 188, '.': 190, '>': 190, '/': 191, '?': 191, '\\': 220, '|': 220, '`': 192, '~': 192,
  '-': 189, '_': 189, '=': 187, '+': 187, ' ': 32, '*': 106, '!': 49, '@': 50, '#': 51, '$': 52,
  '%': 53, '^': 54, '&': 55,
};

const CODE_NAME: Record<string, string> = {
  ' ': 'Space', '(': 'Digit9', ')': 'Digit0', '[': 'BracketLeft', ']': 'BracketRight', ';': 'Semicolon',
  "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash', '-': 'Minus', '=': 'Equal', '\\': 'Backslash',
  '`': 'Backquote',
};

/** 字符 → `windowsVirtualKeyCode` / `nativeVirtualKeyCode`（未知字符返回 0）。 */
export function virtualKeyCode(ch: string): number {
  if (/^[0-9]$/.test(ch)) return ch.charCodeAt(0);
  if (/^[a-z]$/i.test(ch)) return ch.toUpperCase().charCodeAt(0);
  return VK_EXTRA[ch] ?? 0;
}

/** 字符 → `code`（未知字符返回空串，CDP 允许为空）。 */
export function keyCodeName(ch: string): string {
  if (/^\d$/.test(ch)) return 'Digit' + ch;
  if (/^[a-z]$/i.test(ch)) return 'Key' + ch.toUpperCase();
  return CODE_NAME[ch] ?? '';
}
