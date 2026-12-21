import { Pressable, View } from 'react-native';

import { updateAppearance, useAppearance } from '../../lib/appearance-store';

/**
 * The circle in the top-right corner: on = custom background, off = plain.
 *
 * Deliberately bare — no label, no tooltip text on screen. 开着时是**描边 + 中间一个小点**，
 * 不是一块实心圆：壁纸开着时实心 16pt 圆点就是一张纯色贴纸（用户 2026-12-10）。
 * Turning it off suspends the blur / scrim / surface settings without deleting them,
 * so turning it back on restores exactly what was there.
 */
export function BackgroundToggle({ className = '' }: { className?: string }) {
  const enabled = useAppearance((state) => state.backgroundEnabled);
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel="自定义背景"
      accessibilityState={{ checked: enabled }}
      hitSlop={8}
      onPress={() => void updateAppearance({ backgroundEnabled: !enabled })}
      className={'size-9 items-center justify-center rounded-full active:opacity-60 ' + className}
    >
      <View
        className={
          'size-4 items-center justify-center rounded-full border-2 ' +
          (enabled ? 'border-primary' : 'border-muted')
        }
      >
        {enabled ? <View className="size-1.5 rounded-full bg-primary" /> : null}
      </View>
    </Pressable>
  );
}
