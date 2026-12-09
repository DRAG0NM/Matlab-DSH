/**
 * 内部通用小工具：可取消等待、随机 token、ASCII 校验。
 *
 * 抽到独立模块避免在 cdp / matlab 各文件里重复实现 sleep 与 randomToken，
 * 同时统一支持 AbortSignal（DSH 宿主取消任务时立刻停止轮询并收尾）。
 */

/** 把 AbortSignal.reason 转成标准 Error 实例。 */
export function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason.length ? reason : 'Operation aborted');
  err.name = 'AbortError';
  return err;
}

/** 若信号已触发取消，立即抛错。 */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

/** 可选带 AbortSignal 的 sleep；取消时立即 reject 并清理定时器。 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 生成 6 位左右短随机 token（用于哨兵与临时文件名）。 */
export function randomToken(): string {
  return Math.random().toString(36).slice(2, 8);
}

/** 是否全部为可打印 ASCII（0x20–0x7E）：命令行逐字符输入仅支持此范围。 */
export function isPlainAscii(text: string): boolean {
  return /^[\x20-\x7e]+$/.test(text);
}

/** Build an ASCII-only MATLAB character expression for a printable path or name. */
export function toMatlabCharExpr(text: string): string {
  if (hasControlCharacters(text)) {
    throw new Error('MATLAB 字符串不能包含 NUL 或控制字符。');
  }
  if (text.length === 0) return "''";
  if (isPlainAscii(text)) return `'${text.replace(/'/g, "''")}'`;
  const codeUnits = Array.from({ length: text.length }, (_, index) => text.charCodeAt(index));
  return `char([${codeUnits.join(' ')}])`;
}

/** Reject NUL and control characters before using user text as a MATLAB path. */
export function hasControlCharacters(text: string): boolean {
  return /[\x00-\x1f\x7f]/.test(text);
}

/** Parse the PNG signature and dimensions, returning 0×0 for an invalid header. */
export function parsePngSize(data: Buffer): { width: number; height: number } {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (data.length < 24 || !data.subarray(0, 8).equals(signature)) return { width: 0, height: 0 };
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}
