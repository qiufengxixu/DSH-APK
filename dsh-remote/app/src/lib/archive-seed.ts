/**
 * archive-seed.ts - 「进一条已经下载过的对话，先用本地档案把第一屏铺上」的判据。
 *
 * 为什么要做：进对话的第一屏以前要等宿主那一圈请求（会话详情 + 打开订阅 +
 * 快照/历史页，实测一页 1.38 MB / 669 条）。局域网直连时有 100+ ms 的往返，
 * 樱花 frp 几次往返就是好几秒，这段时间屏幕上只有一个骨架屏。而电脑上**没有
 * 新内容**时，手机里那份档案就是完整、正确的历史——直接读文件比走网络快得多。
 *
 * 铺上去以后宿主仍然是权威：快照和历史页按 seq 合并进来（同 seq 以宿主为准），
 * 流式更新、审批、队列一概不受影响（见 store.ts 的 seedArchiveEvents）。
 *
 * 判据刻意保守：任何一条不满足就退回原来的加载流程。宁可慢一点，也不能把另一台
 * 电脑的档案、或者中间缺一段的历史当成本条对话的内容。
 */

import { isArchiveStale, type ArchiveEntry } from './archive-format';

export interface SeedDecisionInput {
  entry?: ArchiveEntry | null;
  /** 会话列表里这条对话的宿主更新时间（宿主时钟）。 */
  rowUpdatedAt?: number | null;
  /** SSE 已经报过「有新内容」的标记（比时间戳更快）。 */
  behind?: boolean;
  /** 档案是从哪台电脑下的（旧档案可能没有）。 */
  archiveHostId?: string | null;
  /** 当前配对的电脑。 */
  currentHostId?: string | null;
}

/**
 * 能不能拿这份档案铺第一屏。
 *
 * 需要**两个时间都已知**才敢用：`hostUpdatedAt`（档案里最新事件的宿主时间）和
 * `rowUpdatedAt`（列表里这条对话的更新时间）。缺一个就没法证明「没有新内容」，
 * 中间可能有一段没下到的消息，铺上去就是缺页的对话——那还不如等一下网络。
 */
export function shouldSeedArchive(input: SeedDecisionInput): boolean {
  const entry = input.entry;
  if (!entry) return false;
  // 空档案铺上去等于没有，白读一次盘。
  if (!(entry.events > 0)) return false;
  if (input.behind === true) return false;
  if (!(entry.hostUpdatedAt !== undefined && entry.hostUpdatedAt > 0)) return false;
  if (!(typeof input.rowUpdatedAt === 'number' && Number.isFinite(input.rowUpdatedAt) && input.rowUpdatedAt > 0)) {
    return false;
  }
  // 电脑上又有新内容、而这份档案还没下：中间那段接不上。
  if (isArchiveStale(entry, input.rowUpdatedAt)) return false;
  // 换过电脑 / 重新配对：旧档案不是这条对话的历史。
  const archiveHost = typeof input.archiveHostId === 'string' && input.archiveHostId.length > 0 ? input.archiveHostId : '';
  const currentHost = typeof input.currentHostId === 'string' && input.currentHostId.length > 0 ? input.currentHostId : '';
  if (archiveHost.length > 0 && currentHost.length > 0 && archiveHost !== currentHost) return false;
  return true;
}
