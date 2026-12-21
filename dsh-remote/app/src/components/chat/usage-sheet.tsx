import { Modal, Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from 'react-native';

import { Text } from '../../primitives/text';
import { WallpaperPlate } from '../common/wallpaper-plate';

/** The session-usage breakdown in a centered, wallpaper-backed dialog. */
export function UsageSheet({
  visible,
  rows,
  onClose,
}: {
  visible: boolean;
  rows: readonly { label: string; value: string }[];
  onClose: () => void;
}) {
  const { width, height } = useWindowDimensions();
  return (
    <Modal visible={visible} transparent animationType="fade" statusBarTranslucent onRequestClose={onClose}>
      <View className="flex-1 items-center justify-center px-6">
        <Pressable
          className="absolute inset-0 bg-black/45"
          accessibilityRole="button"
          accessibilityLabel="关闭会话用量"
          onPress={onClose}
        />
        <View
          className="w-full overflow-hidden rounded-3xl"
          style={{ width: Math.min(width - 48, 360) }}
        >
          <WallpaperPlate pointerEvents="none" style={StyleSheet.absoluteFill} />
          <View className="px-5 pt-5">
            <Text accessibilityRole="header" className="text-base font-semibold leading-6 text-foreground">
              会话用量
            </Text>
            <View className="mt-3 h-px bg-border" />
          </View>
          <ScrollView
            style={{ maxHeight: Math.max(160, height * 0.5) }}
            contentContainerClassName="px-5 py-1"
            keyboardShouldPersistTaps="handled"
          >
            {rows.map((row, index) => (
              <View
                key={row.label}
                className={
                  'flex-row items-center justify-between gap-4 py-3' +
                  (index < rows.length - 1 ? ' border-b border-border' : '')
                }
              >
                <Text className="min-w-0 flex-1 text-sm text-muted">{row.label}</Text>
                <Text className="shrink-0 text-right text-sm tabular-nums text-foreground">{row.value}</Text>
              </View>
            ))}
          </ScrollView>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="好"
            onPress={onClose}
            className="mx-5 mb-4 min-h-12 items-center justify-center rounded-full border border-border-strong active:bg-surface"
          >
            <Text className="text-sm font-medium text-primary">好</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}
