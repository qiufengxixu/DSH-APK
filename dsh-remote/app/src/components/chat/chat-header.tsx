import { type ComponentRef, type ReactNode, type RefObject, useEffect } from "react";
import { type LayoutChangeEvent, Pressable, useWindowDimensions, View } from "react-native";
import { Text } from '../../primitives/text';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useResolveClassNames } from "uniwind";

import { useReducedMotionPreference } from "../../hooks/use-reduced-motion";
import { ChevronDownGlyph, ListGlyph } from "../../primitives/agent-icons";
import { RunningBar } from "../../primitives/running-bar";
import { BackgroundToggle } from "../common/background-toggle";
import { WallpaperPlate } from "../common/wallpaper-plate";
import { BackIcon, UsersIcon } from "../common/icons";

export type ChatHeaderProps = {
  blurTarget: RefObject<ComponentRef<typeof View> | null>;
  onLayout: (event: LayoutChangeEvent) => void;
  title: string;
  subtitle?: string;
  subagentCount: number;
  subagentsRunning: boolean;
  running: boolean;
  /** False while the SSE connection is down: the dot turns muted. */
  connected: boolean;
  onBack: () => void;
  onPressSubagents: () => void;
  /** Opens the 「节点」 outline. Omit to hide the entry (screens without a transcript). */
  onPressNodes?: () => void;
  /** Extra control on the trailing edge, such as the overflow menu. */
  trailing?: ReactNode;
};

/** A quiet pulse on the brand dot while a turn runs. */
function RunningDot({ running }: { running: boolean }) {
  const reduce = useReducedMotionPreference();
  const pulse = useSharedValue(0);
  useEffect(() => {
    if (!running || reduce) return;
    pulse.value = withRepeat(withTiming(1, { duration: 900 }), -1, true);
    return () => {
      pulse.value = 0;
    };
  }, [pulse, reduce, running]);
  const style = useAnimatedStyle(() => ({
    opacity: reduce ? 1 : 0.4 + pulse.value * 0.6,
    transform: [{ scale: reduce ? 1 : 0.85 + pulse.value * 0.15 }],
  }));
  return (
    <Animated.View
      style={style}
      className={running ? "size-2 rounded-full bg-primary" : "size-2 rounded-full bg-muted/40"}
    />
  );
}

/**
 * The chat screen's own header: back, session title (with the working
 * directory underneath), the subagent entry and a
 * live status dot. The native backdrop fades into the scrolling transcript.
 */
export function ChatHeader({
  blurTarget,
  onLayout,
  title,
  subtitle,
  subagentCount,
  subagentsRunning,
  running,
  connected,
  onBack,
  onPressSubagents,
  onPressNodes,
  trailing,
}: ChatHeaderProps) {
  const insets = useSafeAreaInsets();
  const { width, fontScale } = useWindowDimensions();
  const compact = width / fontScale < 360;
  const reduceMotion = useReducedMotionPreference();
  const { color: foreground } = useResolveClassNames("text-foreground");
  const { color: muted } = useResolveClassNames("text-muted");

  return (
    <View pointerEvents="box-none" style={{ position: "absolute", top: 0, left: 0, right: 0 }}>
      {/* 标题栏是一块磨砂板：它盖在消息列表上面，普通半透明会把底下的字透出来。 */}
      <WallpaperPlate pointerEvents="box-none" onLayout={onLayout} style={{ paddingTop: insets.top }} fixed>
      <View className="min-h-14 flex-row items-center gap-1 px-1 py-1">
        <WallpaperPlate className="size-11 items-center justify-center overflow-hidden rounded-full">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="返回"
            onPress={onBack}
            className="size-11 items-center justify-center rounded-full active:opacity-60"
          >
            <BackIcon size={24} color={foreground} />
          </Pressable>
        </WallpaperPlate>
        <View className="min-w-0 flex-1 gap-0.5 pr-1">
          <Text
            numberOfLines={1}
            accessibilityRole="header"
            className="text-base font-semibold leading-[22px] text-foreground"
          >
            {title}
          </Text>
          {subtitle ? (
            <Text numberOfLines={1} className="text-xs leading-4 text-muted">
              {subtitle}
            </Text>
          ) : null}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={"查看子智能体，共 " + subagentCount + " 个"}
          onPress={onPressSubagents}
          className="min-h-12 justify-center active:opacity-70"
        >
          <WallpaperPlate className="min-h-8 flex-row items-center gap-1.5 overflow-hidden rounded-full border border-border px-2.5 py-1.5">
            <RunningDot running={subagentsRunning && connected} />
            {compact ? <UsersIcon size={16} color={foreground} /> : null}
            <Text
              numberOfLines={1}
              className="text-[13px] font-medium leading-[18px] text-foreground"
            >
              {compact ? subagentCount : '子智能体' + (subagentCount > 0 ? ' ' + subagentCount : '')}
            </Text>
            <ChevronDownGlyph size={12} color={muted} />
          </WallpaperPlate>
        </Pressable>
        {onPressNodes ? (
          <WallpaperPlate className="size-11 items-center justify-center overflow-hidden rounded-full">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="打开节点导航"
              onPress={onPressNodes}
              className="size-11 items-center justify-center rounded-full active:opacity-60"
            >
              <ListGlyph size={20} color={foreground} />
            </Pressable>
          </WallpaperPlate>
        ) : null}
        <WallpaperPlate className="size-12 items-center justify-center overflow-hidden rounded-full">
          {trailing}
        </WallpaperPlate>
        <BackgroundToggle />
      </View>
      {running && connected ? <RunningBar reduce={reduceMotion} /> : null}
      </WallpaperPlate>
    </View>
  );
}
