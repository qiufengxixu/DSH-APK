/**
 * archive-banner.tsx - 离线回放时的顶部提示条。
 *
 * 只有一行是必须的：「离线档案 · 保存于 2026-12-04 20:30」。第二行给状态
 * （条数 / 已截断 / 只读），因为用户最常问的两个问题是「这是什么时候的」和
 * 「为什么不能发消息」。
 */

import { Pressable, View } from 'react-native';

import { Text } from '../../primitives/text';
import type { ArchiveEntry } from '../../lib/archive-format';
import { formatDateTime } from '../../lib/format';

export function ArchiveBanner({
  entry,
  onRetry,
  retrying = false,
}: {
  entry: ArchiveEntry;
  /** 「重试连接」：把链接重新拉起来，成功后界面会自动换回实时分支。 */
  onRetry?: () => void;
  retrying?: boolean;
}) {
  const truncated = entry.truncated;
  const meta = [
    entry.events + ' 条',
    entry.mode === 'follow' ? '持续下载' : '快照',
    truncated ? '已截断' : '',
    '只读',
  ]
    .filter((part) => part.length > 0)
    .join(' · ');

  return (
    <View className="mx-3 mt-2 overflow-hidden rounded-xl border border-border bg-surface px-3 py-2">
      <View className="flex-row items-center gap-2">
        <View className={truncated ? 'size-1.5 rounded-full bg-warning' : 'size-1.5 rounded-full bg-primary'} />
        <Text numberOfLines={1} className="flex-1 text-[12px] text-foreground">
          {'离线档案 · 保存于 ' + formatDateTime(entry.savedAt)}
        </Text>
        {onRetry ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重新连接电脑"
            hitSlop={6}
            onPress={onRetry}
            className="rounded-full bg-primary/20 px-2.5 py-1 active:opacity-70"
          >
            <Text className="text-[12px] font-medium text-on-primary">{retrying ? '正在连接…' : '重试连接'}</Text>
          </Pressable>
        ) : null}
      </View>
      <Text numberOfLines={1} className="pt-1 text-[11px] text-muted">
        {meta}
      </Text>
    </View>
  );
}
