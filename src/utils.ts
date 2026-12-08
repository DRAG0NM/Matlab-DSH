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
