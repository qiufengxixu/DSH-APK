/**
 * host-scope.ts - 当前连接的是哪台电脑，以及按电脑分开存的 key。
 *
 * 用户 2026-12-22：App 连多台电脑时，设置和相关信息必须按电脑分开存，
 * 尤其是「下载对话」的设置 —— 这台设了持续下载、那台没设，不能互相串。
 *
 * 这里只放一个模块级变量（由 store 在切电脑时同步设置）和几个纯函数，
 * 不 import React Native / AsyncStorage，node --test 能直接加载。
 *
 * 没有设置过（旧版本迁移前的单机路径、单元测试）时统一落到 `local`，
 * 这样行为仍然是确定的，而不是「不隔离」。
 */

let activeHostKey: string | undefined;
const listeners = new Set<() => void>();

/** 把任意 id 变成能安全放进 AsyncStorage key / 目录名的片段。 */
export function sanitizeHostScope(value: string | undefined | null): string {
  const text = typeof value === 'string' ? value.trim() : '';
  const cleaned = text.replace(/[^A-Za-z0-9._-]/g, '_');
  return cleaned.length > 0 ? cleaned : 'local';
}

/** 当前生效的电脑 key（永远有值；没连过电脑时是 `local`）。 */
export function getActiveHostKey(): string {
  return sanitizeHostScope(activeHostKey);
}

/** 原始值（没设置过时 undefined），给迁移逻辑判断用。 */
export function getActiveHostKeyRaw(): string | undefined {
  return activeHostKey;
}

/** store 在恢复 / 切换 / 断开电脑时调用。变化时通知订阅者（下载历史等）。 */
export function setActiveHostKey(hostKey: string | undefined): void {
  const next = hostKey === undefined ? undefined : sanitizeHostScope(hostKey);
  if (next === activeHostKey) return;
  activeHostKey = next;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // 订阅者自己的错误不能影响切电脑。
    }
  }
}

export function subscribeActiveHostKey(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 按电脑分区的存储 key：`<prefix>:<scope>`。 */
export function hostScopedKey(prefix: string, hostKey?: string): string {
  return prefix + ':' + sanitizeHostScope(hostKey ?? activeHostKey);
}
