/** Native Capsules variant of BeautifulUI TaskRows; all states come from todo/write. */
import { memo, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, View, type ColorValue } from 'react-native';
import { Text } from '../../../primitives/text';
import Svg, { Circle } from 'react-native-svg';
import { useResolveClassNames } from 'uniwind';
import type { TranscriptTodo } from '../../../lib/transcript';
import { CheckIcon, ChevronDownIcon, ChevronUpIcon, CloseIcon } from '../../common/icons';
import { useReducedMotionPreference } from '../../../hooks/use-reduced-motion';

const LABELS = { pending: '待处理', 'in-progress': '进行中', completed: '已完成', cancelled: '已取消' };

/**
 * Theme colours for the whole board.
 *
 * Resolved once per list instead of four times per capsule: a 10-task board used
 * to register 40 theme subscriptions and re-render every row on each frame the
 * chat streamed.
 */
export interface TaskColors {
  muted: ColorValue | undefined;
  primary: ColorValue | undefined;
  onPrimary: ColorValue | undefined;
  success: ColorValue | undefined;
  border: ColorValue | undefined;
}

function useTaskColors(): TaskColors {
  const { color: muted } = useResolveClassNames('text-muted');
  const { color: primary } = useResolveClassNames('text-primary');
  const { color: onPrimary } = useResolveClassNames('text-on-primary');
  const { color: success } = useResolveClassNames('text-success');
  const { color: border } = useResolveClassNames('text-border-strong');
  return useMemo(() => ({ muted, primary, onPrimary, border, success }), [muted, primary, onPrimary, border, success]);
}

const TaskCapsule = memo(function TaskCapsule({
  item,
  index,
  colors,
}: {
  item: TranscriptTodo;
  index: number;
  colors: TaskColors;
}) {
  const [open, setOpen] = useState(false);
  const reduce = useReducedMotionPreference();
  const running = item.status === 'in-progress';
  const done = item.status === 'completed';
  const cancelled = item.status === 'cancelled';
  const progress =
    typeof item.progress === 'number' && Number.isFinite(item.progress)
      ? Math.min(100, Math.max(0, item.progress))
      : undefined;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={item.title + '，' + LABELS[item.status]}
      onPress={() => setOpen(!open)}
      className={'gap-2 border border-border bg-surface px-3 py-2 active:opacity-80 ' + (open ? 'rounded-2xl' : 'rounded-[28px]')}
    >
      <View className="min-h-8 flex-row items-center gap-2.5">
        {done || cancelled ? (
          // 描边 + 染色，不铺实心圆块（用户 2026-12-10：壁上不允许纯色贴纸）。
          <View
            className={
              'size-6 items-center justify-center rounded-full border-2 ' +
              (done ? 'border-success bg-success/15' : 'border-muted bg-muted/15')
            }
          >
            {done ? (
              <CheckIcon size={14} color={colors.success} />
            ) : (
              <CloseIcon size={13} color={colors.muted} />
            )}
          </View>
        ) : (
          <View className="size-6 items-center justify-center">
            {running && progress === undefined && !reduce ? (
              <ActivityIndicator size={24} color={colors.primary} style={{ position: 'absolute' }} />
            ) : (
              <Svg width={24} height={24} viewBox="0 0 24 24" style={{ position: 'absolute', transform: [{ rotate: '-90deg' }] }}>
                <Circle cx={12} cy={12} r={10} fill="none" stroke={colors.border} strokeWidth={2} />
                {progress === undefined ? null : (
                  <Circle
                    cx={12}
                    cy={12}
                    r={10}
                    fill="none"
                    stroke={colors.primary}
                    strokeWidth={2}
                    strokeDasharray={[62.83 * progress / 100, 62.83]}
                    strokeLinecap="round"
                  />
                )}
              </Svg>
            )}
            <Text className="text-[10px] font-semibold tabular-nums text-foreground">{index + 1}</Text>
          </View>
        )}
        <Text className="min-w-0 flex-1 text-sm font-medium leading-5 text-foreground" numberOfLines={open ? undefined : 2}>
          {item.title}
        </Text>
        <Text className={'shrink-0 rounded-full px-2 py-1 text-xs leading-4 ' + (done ? 'bg-success/10 text-success' : running ? 'bg-primary/10 text-primary' : 'text-muted')}>
          {LABELS[item.status]}
        </Text>
        {open ? <ChevronUpIcon size={18} color={colors.muted} /> : <ChevronDownIcon size={18} color={colors.muted} />}
      </View>
      {open && progress !== undefined && !done ? (
        <View className="ml-8 gap-2 pb-1 pr-2">
          <Text className="text-xs tabular-nums text-muted">进度 {Math.round(progress)}%</Text>
          <View className="h-1 overflow-hidden rounded-full bg-border">
            <View className="h-1 rounded-full bg-primary" style={{ width: `${progress}%` }} />
          </View>
        </View>
      ) : null}
    </Pressable>
  );
});

export const TaskRows = memo(function TaskRows({
  items,
  showSummary = true,
}: {
  items: readonly TranscriptTodo[];
  showSummary?: boolean;
}) {
  const colors = useTaskColors();
  if (items.length === 0) return null;
  return (
    <View className="w-full gap-2 px-4 py-2">
      {showSummary ? (
        <Text className="pb-1 text-xs tabular-nums text-muted">
          任务 {items.filter((item) => item.status === 'completed').length}/{items.length}
        </Text>
      ) : null}
      {items.map((item, index) => (
        <TaskCapsule key={item.id} item={item} index={index} colors={colors} />
      ))}
    </View>
  );
});
