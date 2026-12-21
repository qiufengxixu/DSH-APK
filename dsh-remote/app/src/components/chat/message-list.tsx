import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { FlatList, Pressable, View } from "react-native";
import { WallpaperPlate } from "../common/wallpaper-plate";
import { Text } from '../../primitives/text';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withSequence,
  withTiming,
} from "react-native-reanimated";

import type { MessageScrollerHandle } from "../message-scroller";
import type { TranscriptItem } from "../../lib/transcript";
import { followAfterScroll, shouldSnapBack } from "../../lib/scroll-follow";
import { useReducedMotionPreference } from "../../hooks/use-reduced-motion";
import { useForegroundEpoch } from "../../hooks/use-foreground-epoch";
import { ApprovalHistoryCard } from "./approval-history";
import { AssistantMessage } from "./assistant-message";
import { CommandRow } from "./command-row";
import { WorkspaceChanges } from "./workspace-changes";
import { Deliverables } from "./deliverables";
import { TodoBlock } from "./todo-block";
import { NoticeRow } from "./notice-row";
import { ToolCallCard } from "./tool-call-card";
import { TurnDivider } from "./turn-divider";
import { UserMessageRow } from "./user-message-row";
import { LoadingState } from "./beautiful/loading-state";
import { ToolChips } from "./beautiful/tool-chips";
import { ActivityGroup } from "./beautiful/activity-group";
import { chatRows, displayStreamingRow, findRowForItem, type ActivityMember, type DisplayItem } from "./beautiful/transcript-groups";

export type MessageListHandle = MessageScrollerHandle & {
  /**
   * Scrolls the transcript to the row carrying `itemId` (a transcript item id)
   * and pulses it once. Unknown ids fall back to the newest message.
   */
  focusItem: (itemId: string) => void;
};

export type MessageListProps = {
  topInset?: number;
  bottomInset?: number;
  items: readonly TranscriptItem[];
  running: boolean;
  /**
   * Live assistant text as its own row (see `buildStreamingRow`). It is rendered
   * above the transcript instead of inside `items`, so a streaming delta never
   * rebuilds the list's display pipeline or re-renders mounted rows.
   */
  streamingItem?: TranscriptItem;
  /** Turn separators are an opt-in reading aid. */
  showTurns?: boolean;
  /**
   * Show the process rows that the desktop keeps in its detailed view: the
   * folded 「思考 N 次 · 工具 N 次」 activity line and workspace-change cards.
   * Defaults to false, so the phone shows the conversation itself.
   */
  showProcess?: boolean;
  /** True while the host says earlier history exists (protocol 3.6). */
  hasMore?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: () => void;
  /** Reports whether the list is pinned to the newest message. */
  onFollowChange?: (following: boolean) => void;
  onRetryPending?: (text: string) => void;
  ref?: Ref<MessageListHandle>;
};

/** How long a jumped-to row stays tinted, in ms. */
const PULSE_MS = 1600;

function sameItem(a: DisplayItem, b: DisplayItem): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind || a.id !== b.id) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  switch (a.kind) {
    case "assistant":
      return (
        left.text === right.text &&
        left.reasoning === right.reasoning &&
        left.streaming === right.streaming && left.images === right.images && left.seq === right.seq && left.time === right.time && JSON.stringify(left.usage) === JSON.stringify(right.usage)
      );
    case "user":
      return (
        left.text === right.text &&
        left.pending === right.pending &&
        left.failed === right.failed &&
        left.time === right.time &&
        left.images === right.images
      );
    case "tool":
      return (
        left.name === right.name &&
        left.status === right.status &&
        left.result === right.result &&
        left.input === right.input && left.images === right.images && left.meta === right.meta
      );
    case "deliverables":
      return JSON.stringify(left.files) === JSON.stringify(right.files);
    case "command":
      // The run row is replaced in place by its outcome; both fields move.
      return (
        left.name === right.name &&
        left.args === right.args &&
        left.status === right.status &&
        left.text === right.text
      );
    case "todo":
      return JSON.stringify(left.items) === JSON.stringify(right.items);
    case "notice":
      // 同一行会被后来的重试改写（第 1 次 → 第 3 次），文字变了必须重渲染。
      return (
        left.title === right.title &&
        left.reason === right.reason &&
        left.detail === right.detail &&
        left.code === right.code &&
        left.tone === right.tone
      );
    case "tools": {
      if (b.kind !== 'tools') return false;
      return a.items.length === b.items.length && a.items.every((item, index) => sameItem(item, b.items[index]));
    }
    case "activity": {
      if (b.kind !== 'activity') return false;
      if (a.live !== b.live || a.items.length !== b.items.length) return false;
      return a.items.every((member, index) => sameMember(member, b.items[index]));
    }
    case "approval":
      return (
        (left.approval as { outcome?: unknown })?.outcome ===
          (right.approval as { outcome?: unknown })?.outcome &&
        (left.approval as { decision?: unknown })?.decision ===
          (right.approval as { decision?: unknown })?.decision
      );
    default:
      return left.time === right.time;
  }
}

/** Compares one member of an activity run; nested tool runs reuse sameItem. */
function sameMember(a: ActivityMember | undefined, b: ActivityMember | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'thinking') {
    return (
      b.kind === 'thinking' &&
      a.id === b.id &&
      a.item.reasoning === b.item.reasoning &&
      a.item.streaming === b.item.streaming &&
      a.item.text === b.item.text
    );
  }
  return sameItem(a as DisplayItem, b as DisplayItem);
}

/**
 * A one-shot tint behind the row a 「节点」 tap jumped to. It sits under the row
 * (absolute, no touches), so the row keeps its own pressed styling.
 */
function RowHighlight({
  active,
  pulse,
  reduce,
  children,
}: {
  active: boolean;
  pulse: number;
  reduce: boolean;
  children: ReactNode;
}) {
  const value = useSharedValue(0);
  useEffect(() => {
    if (!active) {
      value.value = 0;
      return;
    }
    // Reduced motion keeps the tint steady for as long as it stays set.
    value.value = reduce
      ? 1
      : withSequence(
          withTiming(1, { duration: 140 }),
          withDelay(700, withTiming(0, { duration: 420 })),
        );
  }, [active, pulse, reduce, value]);
  const style = useAnimatedStyle(() => ({ opacity: value.value }));
  return (
    <View>
      <Animated.View
        pointerEvents="none"
        className="absolute inset-0 rounded-xl bg-primary/10"
        style={style}
      />
      {children}
    </View>
  );
}

const TranscriptRow = memo(
  function TranscriptRow({
    item,
    highlighted,
    pulse,
    reduce,
    revealId,
    onRetryPending,
    epoch,
  }: {
    item: DisplayItem;
    highlighted: boolean;
    pulse: number;
    reduce: boolean;
    revealId: string | null;
    onRetryPending?: (text: string) => void;
    /** 回到前台的次数：变了就把这一行重建一次（见下方 RowHighlight 的 key）。 */
    epoch: number;
  }) {
    return (
      // The user row's key below (item.id + ":" + epoch) rebuilds only the
      // selectable bubble row; other rows keep their state.
      <RowHighlight active={highlighted} pulse={pulse} reduce={reduce}>
        {renderItem(item, onRetryPending, revealId, epoch)}
      </RowHighlight>
    );
  },
  (prev, next) =>
    prev.onRetryPending === next.onRetryPending &&
    prev.highlighted === next.highlighted &&
    prev.pulse === next.pulse &&
    prev.reduce === next.reduce &&
    prev.revealId === next.revealId &&
    prev.epoch === next.epoch &&
    sameItem(prev.item, next.item),
);

function renderItem(
  item: DisplayItem,
  onRetryPending?: (text: string) => void,
  revealId?: string | null,
  epoch = 0,
) {
  switch (item.kind) {
    case "user":
      return (
        <UserMessageRow
          // 自己发的消息是唯一出过「空气泡」的一类，所以只重建它；重建时关掉入场
          // 动画，免得整屏消息闪一下。
          key={item.id + ":" + epoch}
          item={item}
          onRetry={onRetryPending}
          disableAnimation={epoch > 0}
        />
      );
    case "assistant":
      return <AssistantMessage key={item.id} item={item} />;
    case "tool":
      return <ToolCallCard key={item.id} item={item} />;
    case "tools":
      return <ToolChips key={item.id} items={item.items} revealId={revealId ?? undefined} />;
    case "activity":
      return <ActivityGroup key={item.id} row={item} revealId={revealId ?? undefined} />;
    case "changes":
      return <WorkspaceChanges key={item.id} seq={item.seq} />;
    case "command":
      return <CommandRow key={item.id} item={item} />;
    case "deliverables":
      return <Deliverables key={item.id} files={item.files} title={item.title} />;
    case "todo":
      return <TodoBlock key={item.id} item={item} />;
    case "approval":
      return <ApprovalHistoryCard key={item.id} item={item} />;
    case "turn":
      return <TurnDivider key={item.id} item={item} />;
    case "notice":
      return <NoticeRow key={item.id} item={item} />;
    default:
      return null;
  }
}

/**
 * The conversation: it follows new output to the bottom, lets go the moment
 * you drag up, and offers a pill back to the newest message. The 「节点」 panel
 * scrolls it to a single row through focusItem().
 */
export function MessageList({
  topInset = 0,
  bottomInset = 0,
  items,
  running,
  streamingItem,
  showTurns = false,
  showProcess = false,
  hasMore = false,
  loadingOlder = false,
  onLoadOlder,
  onFollowChange,
  onRetryPending,
  ref,
}: MessageListProps) {
  // Native offset zero is always the newest row. This does not depend on
  // timers or measuring every image/code block before a scrollToEnd call.
  // Process rows (activity line, workspace changes) stay behind `showProcess`:
  // the desktop keeps them in its detailed view, and they read as noise here.
  const grouped = useMemo(
    () => chatRows(items, { showTurns, showProcess }),
    [items, showProcess, showTurns],
  );
  // The live row bypasses chatRows (see buildStreamingRow), so it repeats the
  // same reasoning rule: with process details hidden it never renders the
  // self-expanding disclosure. Once this turn has run a tool, the thinking is
  // over for now, so the block folds even though the turn is still running.
  const liveThinkingDone = useMemo(() => {
    const last = items[items.length - 1];
    return last !== undefined && last.kind === 'tool';
  }, [items]);
  const live = useMemo(() => {
    const row = displayStreamingRow(streamingItem, showProcess);
    if (!row || row.kind !== 'assistant') return row;
    if (!liveThinkingDone || row.text.trim().length > 0) return row;
    return { ...row, streaming: false };
  }, [liveThinkingDone, showProcess, streamingItem]);
  const list = useRef<FlatList<DisplayItem>>(null);
  const following = useRef(true);
  /** True while a finger drags the list or its momentum still runs. */
  const dragging = useRef(false);
  /** Offset of the last scroll event, so a release can settle on it. */
  const lastOffset = useRef(0);
  const releaseTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [atLatest, setAtLatest] = useState(true);
  const reduce = useReducedMotionPreference();
  // 回到前台一次 +1：给「自己发的消息行」换 key，重建它们（0.4.89）。
  const foregroundEpoch = useForegroundEpoch();
  const [pulse, setPulse] = useState<{ rowId: string; nonce: number } | null>(null);
  /** Transcript item a 「节点」 tap revealed, so a collapsed tool run opens. */
  const [revealed, setRevealed] = useState<string | null>(null);
  const pulseNonce = useRef(0);
  const pulseTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Retry budget for scrollToIndex on rows the list has not rendered yet. */
  const retry = useRef<{ index: number; attempts: number }>({ index: -1, attempts: 0 });
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const jumpToLatest = useCallback((animated = false) => {
    following.current = true;
    setAtLatest(true);
    onFollowChange?.(true);
    // A jump is not a gesture: drop any pending "gesture ended" evaluation.
    dragging.current = false;
    lastOffset.current = 0;
    if (releaseTimer.current !== undefined) {
      clearTimeout(releaseTimer.current);
      releaseTimer.current = undefined;
    }
    list.current?.scrollToOffset({ offset: 0, animated });
  }, [onFollowChange]);

  /**
   * Recompute "am I at the newest row" for one scroll frame.
   *
   * Only a finger may stop following, and nothing is ever pulled back mid-gesture
   * — snapping while the reader drags makes the list feel stuck. Layout-induced
   * offsets (a new row, `maintainVisibleContentPosition`) are corrected only when
   * nobody is touching the list (see lib/scroll-follow).
   */
  const applyFollow = useCallback((offsetY: number, settle = false) => {
    const state = { following: following.current, interacting: dragging.current, offsetY };
    const next = followAfterScroll(state, { settle });
    if (shouldSnapBack(state)) list.current?.scrollToOffset({ offset: 0, animated: false });
    if (next === following.current) return;
    following.current = next;
    setAtLatest(next);
    onFollowChange?.(next);
  }, [onFollowChange]);

  /** Ends the gesture window; the reader's final position decides. */
  const settle = useCallback(() => {
    if (releaseTimer.current !== undefined) {
      clearTimeout(releaseTimer.current);
      releaseTimer.current = undefined;
    }
    dragging.current = false;
    applyFollow(lastOffset.current, true);
  }, [applyFollow]);

  /**
   * Momentum starts after `onScrollEndDrag`; keep the gesture window open across
   * that gap so a layout correction cannot yank the fling back to the bottom.
   */
  const endDrag = useCallback(() => {
    if (releaseTimer.current !== undefined) clearTimeout(releaseTimer.current);
    releaseTimer.current = setTimeout(settle, 200);
  }, [settle]);

  useEffect(() => () => {
    if (pulseTimer.current !== undefined) clearTimeout(pulseTimer.current);
    if (retryTimer.current !== undefined) clearTimeout(retryTimer.current);
    if (releaseTimer.current !== undefined) clearTimeout(releaseTimer.current);
  }, []);

  const pulseRow = useCallback((rowId: string) => {
    pulseNonce.current += 1;
    setPulse({ rowId, nonce: pulseNonce.current });
    if (pulseTimer.current !== undefined) clearTimeout(pulseTimer.current);
    pulseTimer.current = setTimeout(() => {
      pulseTimer.current = undefined;
      setPulse(null);
    }, PULSE_MS);
  }, []);

  /** Jumps to one transcript item and tints it for a moment. */
  const focusItem = useCallback((itemId: string) => {
    const found = findRowForItem(grouped, itemId);
    if (!found) {
      jumpToLatest(false);
      return;
    }
    // Reading an old node must not be undone by the next streaming frame.
    following.current = false;
    setAtLatest(false);
    onFollowChange?.(false);
    setRevealed(itemId);
    pulseRow(found.row.id);
    list.current?.scrollToIndex({ index: found.index, viewPosition: 0.5, animated: true });
  }, [grouped, jumpToLatest, onFollowChange, pulseRow]);

  const handleScrollToIndexFailed = useCallback(
    (info: { index: number; averageItemLength: number }) => {
      if (retry.current.index !== info.index) {
        retry.current = { index: info.index, attempts: 0 };
      }
      if (retry.current.attempts >= 3) return;
      retry.current.attempts += 1;
      // The row was never measured: approximate its offset from the average row
      // height, then centre it once the window around it has rendered.
      list.current?.scrollToOffset({
        offset: Math.max(0, info.averageItemLength * info.index),
        animated: false,
      });
      if (retryTimer.current !== undefined) clearTimeout(retryTimer.current);
      retryTimer.current = setTimeout(() => {
        retryTimer.current = undefined;
        list.current?.scrollToIndex({ index: info.index, viewPosition: 0.5, animated: true });
      }, 80);
    },
    [],
  );

  useImperativeHandle(ref, () => ({ scrollToEnd: jumpToLatest, focusItem }), [focusItem, jumpToLatest]);
  // The typing dots only stand in until the first token arrives.
  const typing = running && live === undefined;
  const renderRow = useCallback(
    ({ item }: { item: DisplayItem }) => (
      <TranscriptRow
        item={item}
        highlighted={pulse !== null && pulse.rowId === item.id}
        pulse={pulse !== null && pulse.rowId === item.id ? pulse.nonce : 0}
        reduce={reduce}
        revealId={revealed}
        onRetryPending={onRetryPending}
        epoch={foregroundEpoch}
      />
    ),
    [onRetryPending, pulse, reduce, revealed, foregroundEpoch],
  );

  // Stable identities for the props VirtualizedList diffs: a new object here
  // re-renders every mounted cell for nothing.
  const keyOf = useCallback((item: DisplayItem) => item.id, []);
  const contentStyle = useMemo(
    () => ({ paddingTop: bottomInset + 8, paddingBottom: topInset + 8 }),
    [bottomInset, topInset],
  );
  const indicatorInsets = useMemo(() => ({ top: topInset }), [topInset]);
  const maintainVisible = useMemo(() => ({ minIndexForVisible: 0 }), []);

  return (
    <View className="flex-1">
    <FlatList
      ref={list}
      inverted
      data={grouped}
      keyExtractor={keyOf}
      accessibilityLabel="会话"
      keyboardShouldPersistTaps="handled"
      // 真机进入 300+ 行的已下载会话时，一次性挂 10+8 行原生视图会让 JS/UI
      // 线程连续掉帧（实测单次 commit 40-60ms）。先挂 3 行，之后每 100ms 补
      // 2 行，只保留当前屏上下各一屏；滚到哪儿都会继续补，不会丢消息。
      initialNumToRender={3}
      maxToRenderPerBatch={2}
      updateCellsBatchingPeriod={100}
      windowSize={3}
      removeClippedSubviews={false}
      maintainVisibleContentPosition={maintainVisible}
      contentContainerStyle={contentStyle}
      scrollIndicatorInsets={indicatorInsets}
      scrollEventThrottle={32}
      onScrollToIndexFailed={handleScrollToIndexFailed}
      onScroll={(event) => {
        lastOffset.current = event.nativeEvent.contentOffset.y;
        applyFollow(lastOffset.current);
      }}
      onScrollBeginDrag={() => {
        if (releaseTimer.current !== undefined) {
          clearTimeout(releaseTimer.current);
          releaseTimer.current = undefined;
        }
        dragging.current = true;
      }}
      onScrollEndDrag={endDrag}
      onMomentumScrollBegin={() => {
        if (releaseTimer.current !== undefined) {
          clearTimeout(releaseTimer.current);
          releaseTimer.current = undefined;
        }
        dragging.current = true;
      }}
      onMomentumScrollEnd={(event) => {
        lastOffset.current = event.nativeEvent.contentOffset.y;
        settle();
      }}
      onContentSizeChange={() => {
        if (following.current) list.current?.scrollToOffset({ offset: 0, animated: false });
      }}
      renderItem={renderRow}
      ListFooterComponent={hasMore && onLoadOlder ? (
        <View className="items-center pb-2 pt-1">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="加载更早的消息"
            accessibilityState={{ busy: loadingOlder }}
            disabled={loadingOlder}
            onPress={onLoadOlder}
            className="min-h-12 justify-center rounded-full px-3.5 py-2 active:bg-surface"
          >
            <Text className="text-xs leading-4 text-muted">
              {loadingOlder ? "正在加载…" : "加载更早的消息"}
            </Text>
          </Pressable>
        </View>
      ) : undefined}
      ListHeaderComponent={live !== undefined ? (
        <TranscriptRow
          item={live}
          highlighted={false}
          pulse={0}
          reduce={reduce}
          revealId={revealed}
          onRetryPending={onRetryPending}
          // 流式行永远是助手的，不存在「空气泡」那个问题，所以不参与回到前台的重建。
          epoch={0}
        />
      ) : typing ? (
        <View className="px-4 py-2">
          <LoadingState />
        </View>
      ) : undefined}
    />
    {!atLatest ? <View pointerEvents="box-none" className="absolute left-0 right-0 items-center" style={{ bottom: bottomInset + 12 }}>
      <WallpaperPlate className="overflow-hidden rounded-full border border-border">
        <Pressable accessibilityRole="button" accessibilityLabel="回到最新消息" onPress={() => jumpToLatest(false)} className="min-h-11 justify-center px-4">
          <Text className="text-xs font-medium text-foreground">回到最新</Text>
        </Pressable>
      </WallpaperPlate>
    </View> : null}
    </View>
  );
}
