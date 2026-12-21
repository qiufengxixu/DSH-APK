import { useMemo } from 'react';
import { Pressable, View } from 'react-native';
import { Text } from '../../primitives/text';
import Svg, { Circle } from 'react-native-svg';
import { useResolveClassNames } from 'uniwind';

import { deriveRunStats, formatRunStats } from '../../lib/run-stats';
import type { TranscriptItem } from '../../lib/transcript';

/** Slim strip between the transcript and the composer (desktop status line). */
export const RUN_STATS_HEIGHT = 26;

const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/** The desktop ContextMeter: a 14dp ring plus percentage, seated at the right. */
function ContextMeter({ percent }: { percent: number }) {
  const { color: muted } = useResolveClassNames('text-muted');
  const { color: track } = useResolveClassNames('text-border-strong');
  return (
    <View className="shrink-0 flex-row items-center gap-1.5">
      <Svg
        width={14}
        height={14}
        viewBox="0 0 14 14"
        style={{ transform: [{ rotate: '-90deg' }] }}
        accessible={false}
      >
        <Circle cx={7} cy={7} r={RING_RADIUS} fill="none" stroke={track} strokeWidth={2} />
        {percent > 0 ? (
          <Circle
            cx={7}
            cy={7}
            r={RING_RADIUS}
            fill="none"
            stroke={muted}
            strokeWidth={2}
            strokeDasharray={[RING_CIRCUMFERENCE * percent / 100, RING_CIRCUMFERENCE]}
            strokeLinecap="round"
          />
        ) : null}
      </Svg>
      <Text className="text-[11px] tabular-nums leading-4 text-muted">{percent}%</Text>
    </View>
  );
}

/**
 * 《12.3 tok/s · 缓存 99.8% · 本轮 105 tok · 会话 490M tok · 任务 3/7》
 *
 * Derives everything from the rendered transcript, so it only ever shows the
 * last completed step and cannot flicker while a new one streams. Renders
 * nothing until the host has sent usage, a session total or a todo list.
 *
 * `onUsagePress` turns the line into a tap target that opens the breakdown; the
 * strip itself stays one line so the composer layout never shifts.
 */
export function RunStatsBar({
  items,
  sessionTokens,
  contextPercent,
  onUsagePress,
}: {
  items: readonly TranscriptItem[];
  /** Preformatted whole-session total, e.g. `490M tok`. */
  sessionTokens?: string;
  /** Context-window occupancy from contextPressure, e.g. `66` for 66%. */
  contextPercent?: number;
  onUsagePress?: () => void;
}) {
  const text = useMemo(() => formatRunStats(deriveRunStats(items), sessionTokens), [items, sessionTokens]);
  if (!text && contextPercent === undefined) return null;
  const line = (
    <View className="w-full flex-row items-center gap-2">
      {text ? (
        <Text numberOfLines={1} ellipsizeMode="tail" className="min-w-0 flex-1 text-[11px] leading-4 text-muted">
          {text}
        </Text>
      ) : (
        <View className="flex-1" />
      )}
      {contextPercent !== undefined ? <ContextMeter percent={contextPercent} /> : null}
    </View>
  );
  return (
    <View pointerEvents={onUsagePress ? 'auto' : 'none'} className="justify-center px-4" style={{ height: RUN_STATS_HEIGHT }}>
      {onUsagePress === undefined ? (
        line
      ) : (
        <Pressable
          onPress={onUsagePress}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel={contextPercent === undefined
            ? '查看会话用量'
            : '查看会话用量，上下文已用 ' + contextPercent + '%'}
          accessibilityHint="显示这个会话的 token 明细"
        >
          {line}
        </Pressable>
      )}
    </View>
  );
}
