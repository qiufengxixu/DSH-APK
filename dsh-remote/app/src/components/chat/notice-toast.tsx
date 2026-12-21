import { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import { Text } from '../../primitives/text';
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated';

import { useRemoteStore } from '../../lib/store';
import { WallpaperPlate } from "../common/wallpaper-plate";

/** How long a queue confirmation stays on screen. */
export const NOTICE_MS = 1800;

/**
 * The neutral confirmation that follows a queue action («已撤下» /
 * «已插进当前这一轮»): a small pill floating above the composer. It never takes
 * a tap, never moves the layout, and clears itself — deliberately quieter than
 * the red error toast, which reports a failure.
 */
export function NoticeToast() {
  const notice = useRemoteStore((state) => state.current.notice);
  const clearNotice = useRemoteStore((state) => state.actions.clearNotice);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => clearNotice(), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [clearNotice, notice]);

  if (!notice) return null;
  return (
    <Animated.View
      entering={FadeIn.duration(160)}
      exiting={FadeOut.duration(140)}
      pointerEvents="none"
      className="items-center"
    >
      <View className="overflow-hidden rounded-full border border-border-strong px-3 py-1.5">
        <WallpaperPlate pointerEvents="none" style={StyleSheet.absoluteFill} />
        <Text numberOfLines={2} className="text-[12px] leading-4 text-muted">
          {notice}
        </Text>
      </View>
    </Animated.View>
  );
}
