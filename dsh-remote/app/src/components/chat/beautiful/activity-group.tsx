/**
 * One turn's process, the way the desktop shows it: a single line —
 * 「已完成，用时 5 分 5 秒」 (or 「进行中」 while it runs) — that unfolds into the
 * step list (思考 · …, 运行命令 · …, 写入 · …, 编辑 · …). Folded until you tap it;
 * a jump from the 「节点」 panel opens the block it lands in.
 */
import { useMemo, useState } from 'react';
import { Pressable, View } from 'react-native';
import { Text } from '../../../primitives/text';
import { useResolveClassNames } from 'uniwind';

import { useReducedMotionPreference } from '../../../hooks/use-reduced-motion';
import { ChevronDownGlyph } from '../../../primitives/agent-icons';
import { Disclosure } from '../../../primitives/disclosure';
import {
  activityContains,
  activitySummary,
  type ActivityMember,
  type ActivityRun,
} from './transcript-groups';
import { ThinkingStep } from './thinking-step';
import { ToolChips } from './tool-chips';
import { WorkspaceChanges } from '../workspace-changes';

/** Wall-clock time the turn spent, from its steps' own timestamps. */
function runDuration(run: ActivityRun): number | undefined {
  const times: number[] = [];
  for (const member of run.items) {
    if (member.kind === 'thinking') {
      if (typeof member.item.time === 'number') times.push(member.item.time);
      continue;
    }
    const calls = member.kind === 'tools' ? member.items : [member];
    for (const call of calls) if (typeof call.time === 'number') times.push(call.time);
  }
  if (times.length === 0) return undefined;
  return Math.max(...times) - Math.min(...times);
}

/** 「5 分 5 秒」/「12 秒」, empty when the run was too quick to time. */
function durationText(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 1000) return '';
  const total = Math.round(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes <= 0) return seconds + ' 秒';
  return seconds === 0 ? minutes + ' 分' : minutes + ' 分 ' + seconds + ' 秒';
}

export function ActivityGroup({ row, revealId }: { row: ActivityRun; revealId?: string }) {
  const [manualOpen, setManualOpen] = useState<boolean | undefined>();
  const reduce = useReducedMotionPreference();
  const { color } = useResolveClassNames('text-muted');
  const summary = useMemo(() => activitySummary(row), [row]);
  const duration = useMemo(() => durationText(runDuration(row)), [row]);
  const revealed = revealId !== undefined && activityContains(row, revealId);
  // 只在用户点开、或从「节点」跳过来时展开；生成过程中不自动张着。
  const open = manualOpen ?? revealed;
  const status = row.live ? '进行中' : '已完成';
  const meta = [status, duration ? '用时 ' + duration : ''].filter(Boolean).join('，');
  const label = [meta, summary.names, summary.failed > 0 ? summary.failed + ' 个失败' : '']
    .filter(Boolean)
    .join('，');

  return (
    <View className="w-full px-4 py-1">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={label}
        onPress={() => setManualOpen(!open)}
        className="min-h-12 flex-row items-center gap-2 rounded-lg pr-1 active:bg-surface"
      >
        <Text numberOfLines={1} className="min-w-0 flex-1 text-xs leading-4 text-muted">
          {meta}
        </Text>
        {summary.failed > 0 ? (
          <Text className="text-xs tabular-nums text-destructive">{summary.failed} 失败</Text>
        ) : null}
        <View style={{ transform: [{ rotate: open ? '0deg' : '-90deg' }] }}>
          <ChevronDownGlyph size={13} color={color} />
        </View>
      </Pressable>
      {open ? (
        <Disclosure open reduce={reduce}>
          <View className="ml-1 border-l border-border pl-2">
            {orderedMembers(row.items).map((member) => renderMember(member, revealId))}
          </View>
        </Disclosure>
      ) : null}
    </View>
  );
}

/** 思考排在前面，其余（工具、文件改动）按原顺序跟在后面。 */
function orderedMembers(members: readonly ActivityMember[]): ActivityMember[] {
  return [...members].sort(
    (left, right) => Number(right.kind === 'thinking') - Number(left.kind === 'thinking'),
  );
}

/** One step row: a thinking line, the tool chips, or the turn's file changes. */
function renderMember(member: ActivityMember, revealId?: string) {
  if (member.kind === 'thinking') {
    return (
      <ThinkingStep
        key={member.id}
        reasoning={member.item.reasoning ?? ''}
        active={member.item.streaming === true}
      />
    );
  }
  if (member.kind === 'changes') {
    return <WorkspaceChanges key={member.id} seq={member.seq} />;
  }
  const items = member.kind === 'tools' ? member.items : [member];
  return <ToolChips key={member.id} items={items} revealId={revealId} />;
}
