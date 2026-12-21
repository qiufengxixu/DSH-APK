/**
 * archive-project-progress.tsx - 项目级「下载整个项目的对话」的进度卡。
 *
 * 项目级按**会话数**计进度（x/y），单条对话内部只按 seq 估算百分比 —— 前者是
 * 用户在意的「还有几个没下完」，后者只是"这条下到哪儿了"，所以不混在一起。
 *
 * 背景用 `WallpaperPlate`：这张卡浮在项目列表上，透明底会让后面的项目名/对话名
 * 透上来（二级窗口都用这块板子）。
 */

import { ActivityIndicator, Pressable, View } from 'react-native';

import { Text } from '../../primitives/text';
import { WallpaperPlate } from '../common/wallpaper-plate';
import type { ArchiveJob } from '../../lib/types';

export function ArchiveProjectProgress({
  job,
  onCancel,
}: {
  job?: ArchiveJob;
  onCancel: () => void;
}) {
  if (job === undefined || job.kind !== 'project') return null;
  const total = Math.max(1, job.total);
  const percent = Math.max(0, Math.min(1, job.done / total));
  const title = job.currentTitle ? ' · ' + job.currentTitle : '';
  return (
    <WallpaperPlate
      accessibilityRole="progressbar"
      accessibilityLabel={'正在下载项目「' + job.label + '」' + job.done + '/' + job.total}
      className="mx-4 mb-2 gap-2 rounded-2xl border border-border p-3"
    >
      <View className="flex-row items-center gap-2">
        <ActivityIndicator size="small" />
        <Text numberOfLines={1} className="flex-1 text-[12px] text-foreground">
          {'正在下载项目「' + job.label + '」· ' + job.done + '/' + job.total + title}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="取消下载这个项目"
          hitSlop={6}
          disabled={job.cancelling === true}
          onPress={onCancel}
          className="rounded-full bg-primary/15 px-2.5 py-1 active:opacity-70"
        >
          <Text className="text-[12px] font-medium text-primary">{job.cancelling === true ? '取消中…' : '取消'}</Text>
        </Pressable>
      </View>
      <View className="h-1 overflow-hidden rounded-full bg-border">
        <View style={{ width: Math.round(percent * 100) + '%' }} className="h-full rounded-full bg-primary" />
      </View>
      {job.failed > 0 || job.skipped > 0 ? (
        <Text className="text-[11px] text-muted">
          {[job.skipped > 0 ? '跳过 ' + job.skipped : '', job.failed > 0 ? job.failed + ' 个失败' : '']
            .filter((part) => part.length > 0)
            .join(' · ')}
        </Text>
      ) : null}
    </WallpaperPlate>
  );
}
