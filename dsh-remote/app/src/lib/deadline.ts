/**
 * deadline.ts - bound anything that talks to the network.
 *
 * `restore()` runs before the app paints its list, and its health check has a
 * 30 s timeout with one retry, tried once per stored address. A host that is
 * simply switched off therefore kept the launch screen on "正在恢复连接…" for a
 * minute or two. Every such wait goes through this helper instead.
 *
 * Kept import-free so `node --test` loads it directly.
 */

export class DeadlineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeadlineError';
  }
}

/**
 * Resolves like `promise`, or rejects with DeadlineError after `ms`.
 * The original promise keeps running; its later result is ignored.
 */
export function withDeadline<T>(promise: Promise<T>, ms: number, message = '等太久了'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new DeadlineError(message));
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
