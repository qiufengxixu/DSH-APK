import { memo, useMemo, useState } from 'react';
import { Keyboard, Pressable, ScrollView, View } from 'react-native';
import { Text } from '../../primitives/text';
import { useKeyboardState } from 'react-native-keyboard-controller';
import { useResolveClassNames } from 'uniwind';
import { readTodos } from '../../lib/transcript';
import { TaskRows } from './beautiful/task-rows';
import { ExpandCircleDownIcon, ExpandCircleUpIcon } from '../common/icons';

export type TaskPanelProps = {
  /** `todo/write` data (already an array in `state.current.todos`). */
  value: unknown;
  teamTasks?: unknown[];
  /** Height cap; independent of the board's own measured height (see chat-layout). */
  maxHeight?: number;
};

/**
 * The floating 「任务进度」 board above the composer.
 *
 * Only rendered while a turn runs: DSH keeps the todo projection after the turn
 * ends, so an idle board showed the previous turn's unfinished list forever
 * ("任务进度 0/11" over a finished task) and kept a 10-row animated list mounted
 * under a live transcript. Memoised because the chat re-renders on every
 * streaming delta and the board's props do not change with it.
 */
export const TaskPanel = memo(function TaskPanel({ value, teamTasks, maxHeight = 300 }: TaskPanelProps) {
  const items = useMemo(
    () => [
      ...readTodos(value).map((todo) => ({ ...todo, id: 'todo-' + todo.id })),
      ...readTodos(teamTasks).map((todo) => ({ ...todo, id: 'team-' + todo.id })),
    ],
    [value, teamTasks],
  );
  const [expanded, setExpanded] = useState(true);
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const { color: muted } = useResolveClassNames('text-muted');
  const showExpanded = expanded && !keyboardVisible;
  if (!items.length) return null;
  return (
    <View className="shrink-0 pb-1">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={showExpanded ? '收起工作板' : '展开工作板'}
        accessibilityState={{ expanded: showExpanded }}
        onPress={() => {
          if (keyboardVisible) {
            setExpanded(true);
            Keyboard.dismiss();
          } else setExpanded(!expanded);
        }}
        className="min-h-11 flex-row items-center justify-between px-4"
      >
        <Text className="text-xs font-medium text-foreground">
          任务进度 {items.filter((item) => item.status === 'completed').length}/{items.length}
        </Text>
        <View className="flex-row items-center gap-1.5">
          <Text className="text-xs text-muted">{showExpanded ? '收起' : '展开'}</Text>
          {showExpanded ? <ExpandCircleUpIcon size={22} color={muted} /> : <ExpandCircleDownIcon size={22} color={muted} />}
        </View>
      </Pressable>
      {showExpanded ? (
        <ScrollView
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          style={{ maxHeight: Math.max(0, maxHeight - 48), flexGrow: 0 }}
        >
          <TaskRows items={items} showSummary={false} />
        </ScrollView>
      ) : null}
    </View>
  );
});
