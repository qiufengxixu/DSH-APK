/**
 * host-chooser-sheet.tsx - 「多台电脑同时在线，选一台」的弹层。
 *
 * 只在没有默认电脑、且两台以上在线时由 store 的 restore() 摆出来
 * （state.hostChooser）。选中一台就切过去；「稍后」只是关掉，不连接。
 */
import { Modal, Pressable, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Text } from '../../primitives/text';
import { hostDisplayName, type HostSummary } from '../../lib/hosts';
import { AppButton } from './app-button';
import { WallpaperPlate } from './wallpaper-plate';

export function HostChooserSheet({
  hosts,
  onPick,
  onClose,
}: {
  /** 在线、可选的电脑；空数组时不挂载。 */
  hosts: HostSummary[];
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  if (hosts.length === 0) return null;
  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={onClose}>
      <View className="flex-1 justify-end bg-black/40">
        <Pressable accessibilityRole="button" accessibilityLabel="关闭" className="flex-1" onPress={onClose} />
        <WallpaperPlate
          className="gap-3 overflow-hidden rounded-t-3xl border-t border-border px-4 pt-4"
          style={{ paddingBottom: Math.max(insets.bottom, 12) + 8 }}
        >
          <Text className="text-base font-semibold text-foreground">选择电脑</Text>
          <View className="gap-2">
            {hosts.map((host) => (
              <Pressable
                key={host.id}
                accessibilityRole="button"
                accessibilityLabel={'连接到 ' + hostDisplayName(host)}
                onPress={() => onPick(host.id)}
                className="rounded-xl border border-border px-3 py-3 active:bg-surface"
              >
                <View className="flex-row items-center gap-2">
                  <View className="h-2 w-2 rounded-full bg-success" />
                  <Text className="flex-1 text-sm font-medium text-foreground" numberOfLines={1}>
                    {hostDisplayName(host)}
                  </Text>
                </View>
                <View className="mt-1 flex-row flex-wrap items-center gap-x-2 gap-y-1">
                  <Text className="text-[11px] leading-4 text-muted" numberOfLines={1}>
                    {host.baseUrl}
                  </Text>
                  {host.isDefault ? (
                    <View className="rounded-full bg-primary/15 px-2 py-0.5">
                      <Text className="text-[10px] font-medium text-primary">默认</Text>
                    </View>
                  ) : null}
                </View>
              </Pressable>
            ))}
          </View>
          <AppButton size="sm" variant="ghost" onPress={onClose}>
            稍后
          </AppButton>
        </WallpaperPlate>
      </View>
    </Modal>
  );
}
