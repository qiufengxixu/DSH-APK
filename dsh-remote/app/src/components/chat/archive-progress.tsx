/**
 * archive-progress.tsx - 「下载对话 / 持续下载」的进度浮层。
 *
 * 位置与会话页原有的 `DownloadProgressOverlay` 相同（输入框上方、浮在列表上），
 * 所以下载文件与下载对话不会互相挤动布局。
 *
 * 背景用 `WallpaperPlate`（和保存文件的卡片、提示条一样）：它是「在内容上面开
 * 一个窗」，铺的是同一张壁纸而不是半透明色 —— 否则浮层后面的对话正文会透上来，
 * 字压字看不清。二级窗口一律这么做。
 *
 * 百分比是**估算**的：宿主不告诉客户端一个会话有多少事件，只能按 seq 反推
 * （见 lib/archive-sync.ts `estimatePercent`）。写盘阶段不给百分比，改为
 * 「已取 N 条 · 正在保存…」，避免进度条走满却还没结束。
 */

import { ActivityIndicator, Pressable, View } from 'react-native';

import { Text } from '../../primitives/text';
import { WallpaperPlate } from '../common/wallpaper-plate';
import { formatArchiveBytes } from '../../lib/archive-format';
import type { ArchiveJob } from '../../lib/types';

export function ArchiveProgressOverlay({
  job,
  onCancel,
}: {
  job?: ArchiveJob;
  onCancel: () => void;
}) {
  if (job === undefined || job.kind !== 'session') return null;
  const percent = Math.max(0, Math.min(1, job.percent));
  const writing = job.phase === 'write';
  const size = formatArchiveBytes(job.bytes);
  const detail = writing
    ? job.events + ' 条' + (size.length > 0 ? ' · ' + size : '')
    : '已取 ' + job.events + ' 条' + (percent >= 0.01 ? ' · 约 ' + Math.round(percent * 100) + '%' : '');

  return (
    <WallpaperPlate
      accessibilityRole="progressbar"
      accessibilityLabel={(writing ? '正在保存离线档案' : '正在下载对话') + '，' + detail}
      className="mx-6 w-[86%] max-w-[420px] gap-1.5 rounded-2xl border border-border px-3 py-2"
    >
      <View className="flex-row items-center gap-2">
        <ActivityIndicator size="small" />
        <Text numberOfLines={1} className="flex-1 text-[12px] text-foreground">
          {(writing ? '正在保存档案' : '正在下载对话') + ' · ' + detail}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="取消下载对话"
          hitSlop={6}
          disabled={job.cancelling === true}
          onPress={onCancel}
          className="rounded-full bg-primary/15 px-2.5 py-1 active:opacity-70"
        >
          <Text className="text-[12px] font-medium text-primary">{job.cancelling === true ? '取消中…' : '取消'}</Text>
        </Pressable>
      </View>
      {writing ? null : (
        <View className="h-1 overflow-hidden rounded-full bg-border">
          <View style={{ width: Math.round(percent * 100) + '%' }} className="h-full rounded-full bg-primary" />
        </View>
      )}
    </WallpaperPlate>
  );
}
