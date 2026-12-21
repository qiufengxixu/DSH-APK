import { useEffect, useRef } from "react";
import { FlatList, Modal, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { Text } from '../../primitives/text';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useResolveClassNames } from "uniwind";

import { useReducedMotionPreference } from "../../hooks/use-reduced-motion";
import type { TurnNode } from "../../lib/transcript-nodes";
import { CrossGlyph, ListGlyph } from "../../primitives/agent-icons";
import { WallpaperPlate } from "../common/wallpaper-plate";
import { DotsGrid } from "./beautiful/loading-state";
import { formatClock } from "./format";

const SLIDE_MS = 220;

/**
 * 「节点」: a right-side drawer listing one row per user turn, so a long
 * conversation can be jumped between prompts. It is ~78% wide (capped for
 * tablets), full height and dimmed behind, so the rows stay in thumb reach.
 *
 * Tapping a row closes the drawer and scrolls the transcript to that turn's
 * prompt (the screen handles the jump). The drawer renders over the chat in a
 * Modal, which keeps the message list mounted: closing it returns to exactly
 * the scroll position it left.
 */
export function NodePanel({
  visible,
  nodes,
  loadingAll = false,
  onClose,
  onSelect,
}: {
  visible: boolean;
  nodes: readonly TurnNode[];
  /** True while the drawer is pulling in the rest of the session. */
  loadingAll?: boolean;
  onClose: () => void;
  onSelect: (node: TurnNode) => void;
}) {
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const reduce = useReducedMotionPreference();
  const { color: muted } = useResolveClassNames("text-muted");
  const { color: foreground } = useResolveClassNames("text-foreground");
  // 0 = fully off-screen right, 1 = docked against the right edge.
  const progress = useSharedValue(0);
  const panelWidth = Math.min(Math.round(width * 0.78), 420);
  const list = useRef<FlatList<TurnNode>>(null);
  /** The drawer opens on the newest turn; later updates must not fight the reader. */
  const scrolledOnOpen = useRef(false);

  useEffect(() => {
    progress.value = withTiming(visible ? 1 : 0, { duration: reduce ? 0 : SLIDE_MS });
    if (!visible) scrolledOnOpen.current = false;
  }, [progress, reduce, visible]);

  const sheetStyle = useAnimatedStyle(
    () => ({ transform: [{ translateX: (1 - progress.value) * panelWidth }] }),
    [panelWidth],
  );

  return (
    <Modal visible={visible} transparent animationType="fade" statusBarTranslucent onRequestClose={onClose}>
      <View className="flex-1 flex-row justify-end">
        <Pressable
          className="absolute inset-0 bg-black/15"
          accessibilityRole="button"
          accessibilityLabel="关闭节点面板"
          onPress={onClose}
        />
        <Animated.View
          accessibilityViewIsModal
          className="h-full overflow-hidden"
          style={[{ width: panelWidth, paddingTop: insets.top, paddingBottom: insets.bottom }, sheetStyle]}
        >
          <WallpaperPlate pointerEvents="none" style={StyleSheet.absoluteFill} />
          {loadingAll ? (
            <View className="flex-row items-center gap-2 px-3 pb-1 pt-2">
              <DotsGrid />
              <Text className="text-[11px] leading-4 text-muted">正在补全更早的节点…</Text>
            </View>
          ) : null}
          <View className="flex-row items-center gap-2 border-b border-border px-2 pb-2 pt-1">
            <View className="size-10 items-center justify-center">
              <ListGlyph size={18} color={foreground} />
            </View>
            <Text accessibilityRole="header" className="flex-1 text-base font-semibold leading-6 text-foreground">
              节点
            </Text>
            {nodes.length > 0 ? (
              <Text className="text-xs tabular-nums text-muted">{nodes.length}</Text>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭"
              onPress={onClose}
              className="size-12 items-center justify-center rounded-full active:bg-surface"
            >
              <CrossGlyph size={18} color={muted} />
            </Pressable>
          </View>
          {nodes.length === 0 ? (
            <View className="flex-1 items-center justify-center px-6">
              <Text className="text-sm leading-5 text-muted">还没有内容</Text>
            </View>
          ) : (
            <FlatList
              ref={list}
              data={nodes}
              keyExtractor={(node) => node.key}
              initialNumToRender={20}
              windowSize={9}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ paddingBottom: 16 }}
              // Newest turn at the bottom: open the drawer there.
              onContentSizeChange={() => {
                if (scrolledOnOpen.current) return;
                scrolledOnOpen.current = true;
                list.current?.scrollToEnd({ animated: false });
              }}
              renderItem={({ item: node }) => <TurnRow node={node} onPress={() => onSelect(node)} />}
            />
          )}
        </Animated.View>
      </View>
    </Modal>
  );
}

function TurnRow({ node, onPress }: { node: TurnNode; onPress: () => void }) {
  const time = node.time > 0 ? formatClock(node.time) : "";
  const label = ["回合", time, node.title, node.meta, node.attention ? "需要处理" : ""]
    .filter(Boolean)
    .join("，");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      className="min-h-12 flex-row items-start gap-3 border-b border-border px-3 py-2.5 active:bg-surface"
    >
      <Text className="w-10 pt-0.5 text-[11px] tabular-nums leading-4 text-muted">{time}</Text>
      <View className="min-w-0 flex-1 gap-0.5">
        <Text numberOfLines={2} className="text-sm leading-5 text-foreground">
          {node.title}
        </Text>
        {node.meta ? (
          <View className="flex-row items-center gap-1.5">
            <Text numberOfLines={1} className="text-[11px] leading-4 text-muted">{node.meta}</Text>
            {node.live ? <DotsGrid /> : null}
          </View>
        ) : null}
      </View>
      {node.attention ? <View className="mt-2 size-2 rounded-full bg-primary" /> : null}
    </Pressable>
  );
}
