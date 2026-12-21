/**
 * archive-orphans.ts - 「电脑上已经没有了」的离线档案。
 *
 * 设置 → 下载 → 离线档案 里可以开「自动删除无效会话」：对话在电脑上被归档、
 * 或者整个项目被删掉之后，手机上的档案就没有来源了。开着就自动删，关着只提示 +
 * 手动「清理」（用户 2026-12-09：勾选后自动删除，不需要用户来删）。
 *
 * 判断为什么要三重闸门：列表没拉到 / 正在拉 / 没连上时，「找不到」并不代表
 * 「删了」——那只是本地还没有数据。只有**连接正常 + 列表已加载 + 列表非空**
 * 才认定某条档案真的失效，否则一次冷启动就会把用户的离线内容清空。
 */

/** 一条档案要判断失效所需的最小信息。 */
export interface ArchiveOrphanInput {
  /** 手机上有档案的 sessionId。 */
  archiveIds: readonly string[];
  /** 电脑这次返回的会话列表。 */
  sessions: readonly { sessionId: string }[];
  connected: boolean;
  loading: boolean;
}

/** 失效档案的 id（顺序按 archives 的顺序，便于测试）。 */
export function orphanArchiveIds(input: ArchiveOrphanInput): string[] {
  if (!input.connected) return [];
  if (input.loading) return [];
  if (input.sessions.length === 0) return [];
  const known = new Set(input.sessions.map((row) => row.sessionId));
  return input.archiveIds.filter((id) => typeof id === 'string' && id.length > 0 && !known.has(id));
}
