/**
 * host-rename-sheet.tsx - 给电脑起本机别名的弹层。
 *
 * 别名只存在这台手机上（hosts 注册表），不会发给电脑；留空就恢复电脑自己的名字。
 */
import { useState } from 'react';
import { Modal, Pressable, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Text } from '../../primitives/text';
import { Input } from '../input';
import { KeyboardAvoider } from '../chat/keyboard-avoider';
import { AppButton } from './app-button';
import { WallpaperPlate } from './wallpaper-plate';

export function HostRenameSheet({
  visible,
  initial,
  placeholder,
  onClose,
  onSubmit,
}: {
  visible: boolean;
  /** 当前的别名（没有别名就传空串）。 */
  initial: string;
  /** 电脑自己的名字，输入框空着时显示。 */
  placeholder: string;
  onClose: () => void;
  onSubmit: (alias: string) => void;
}) {
  // 不显示时不挂载：每次打开都是一份新草稿，不需要 effect 同步。
  if (!visible) return null;
  return <SheetBody initial={initial} placeholder={placeholder} onClose={onClose} onSubmit={onSubmit} />;
}

function SheetBody({
  initial,
  placeholder,
  onClose,
  onSubmit,
}: {
  initial: string;
  placeholder: string;
  onClose: () => void;
  onSubmit: (alias: string) => void;
}) {
  const insets = useSafeAreaInsets();
  const [name, setName] = useState(initial);
  const submit = () => onSubmit(name.trim());
  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={onClose}>
      {/* 弹层在底部，键盘一起来就会把输入框盖住（Android 上 Modal 窗口不跟着
          键盘缩放）。用和对话页同一个 KeyboardAvoider 顶起整块内容。 */}
      <KeyboardAvoider className="flex-1">
        <View className="flex-1 justify-end bg-black/40">
          <Pressable accessibilityRole="button" accessibilityLabel="关闭" className="flex-1" onPress={onClose} />
          <WallpaperPlate
            className="gap-3 overflow-hidden rounded-t-3xl border-t border-border px-4 pt-4"
            style={{ paddingBottom: Math.max(insets.bottom, 12) + 8 }}
          >
            <Text className="text-base font-semibold text-foreground">重命名电脑</Text>
            <Text className="text-xs leading-5 text-muted">只存在这台手机上，不发给电脑。</Text>
            <Input
              label="名称"
              value={name}
              onChangeText={setName}
              placeholder={placeholder}
              maxLength={60}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="done"
              onSubmitEditing={submit}
            />
            <View className="flex-row gap-2">
              <View className="flex-1">
                <AppButton size="sm" variant="ghost" onPress={onClose}>
                  取消
                </AppButton>
              </View>
              <View className="flex-1">
                <AppButton size="sm" variant="primary" onPress={submit}>
                  保存
                </AppButton>
              </View>
            </View>
          </WallpaperPlate>
        </View>
      </KeyboardAvoider>
    </Modal>
  );
}
