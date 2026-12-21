/**
 * line-prefs-sheet.tsx - 「自定义线路顺序」的弹层。
 *
 * 三行（局域网 / Tailscale / 公网）：勾选 = 允许使用，↑↓ 调整顺序。
 * 只勾一条就是「只用它」（连不上时不会自动换线，弹层里会提醒）。
 * 保存有两种：只对这次有效（内存，重启回默认）/ 永久保存（AsyncStorage）。
 */

import { useState } from 'react';
import { Modal, Pressable, View } from 'react-native';
import { Alert } from '../../lib/app-alert';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Text } from '../../primitives/text';
import { AppButton } from './app-button';
import { CheckBox } from './check-box';
import { WallpaperPlate } from './wallpaper-plate';
import {
  DEFAULT_LINE_PREFS,
  LINE_KINDS,
  lineKindLabel,
  normalizeLinePrefs,
  type LineKind,
  type LinePrefs,
} from '../../lib/line-prefs';

interface Row {
  kind: LineKind;
  on: boolean;
}

function buildRows(prefs: LinePrefs): Row[] {
  const order = normalizeLinePrefs(prefs).order;
  return [
    ...order.map((kind) => ({ kind, on: true })),
    ...LINE_KINDS.filter((kind) => !order.includes(kind)).map((kind) => ({ kind, on: false })),
  ];
}

export function LinePrefsSheet({
  visible,
  prefs,
  saved,
  publicName = '公网',
  onClose,
  onApply,
}: {
  visible: boolean;
  prefs: LinePrefs;
  /** 当前是不是「永久保存」的状态。 */
  saved: boolean;
  /** 公网这一类在界面上的具体名字（如「樱花 frp」）。 */
  publicName?: string;
  onClose: () => void;
  onApply: (prefs: LinePrefs, save: boolean) => void;
}) {
  // 不显示时直接不挂载：每次打开都是一份新的草稿，也就不需要在 effect 里同步状态。
  if (!visible) return null;
  return <SheetBody prefs={prefs} saved={saved} publicName={publicName} onClose={onClose} onApply={onApply} />;
}

function SheetBody({
  prefs,
  saved,
  publicName,
  onClose,
  onApply,
}: {
  prefs: LinePrefs;
  saved: boolean;
  publicName: string;
  onClose: () => void;
  onApply: (prefs: LinePrefs, save: boolean) => void;
}) {
  const insets = useSafeAreaInsets();
  const [rows, setRows] = useState<Row[]>(() => buildRows(prefs));
  const enabled = rows.filter((row) => row.on);
  const canApply = enabled.length > 0;

  const toggle = (kind: LineKind) => {
    setRows((current) => current.map((row) => (row.kind === kind ? { ...row, on: !row.on } : row)));
  };

  const move = (index: number, delta: number) => {
    setRows((current) => {
      const next = [...current];
      const target = index + delta;
      if (target < 0 || target >= next.length) return current;
      const item = next[index] as Row;
      next[index] = next[target] as Row;
      next[target] = item;
      return next;
    });
  };

  const apply = (save: boolean) => {
    if (!canApply) return;
    onApply({ order: enabled.map((row) => row.kind) }, save);
  };

  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={onClose}>
      <View className="flex-1 justify-end bg-black/40">
        <Pressable accessibilityRole="button" accessibilityLabel="关闭" className="flex-1" onPress={onClose} />
        <WallpaperPlate
          className="gap-3 overflow-hidden rounded-t-3xl border-t border-border px-4 pt-4"
          style={{ paddingBottom: Math.max(insets.bottom, 12) + 8 }}
        >
          <Text className="text-base font-semibold text-foreground">线路顺序</Text>
          <Text className="text-xs leading-5 text-muted">
            按顺序尝试；勾掉就是不使用它（至少留一条）。只勾一条时，那条连不上也不会自动换线。
          </Text>

          <View className="gap-1">
            {rows.map((row, index) => (
              <View key={row.kind} className="flex-row items-center gap-2 rounded-xl border border-border px-3 py-2">
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: row.on }}
                  accessibilityLabel={lineKindLabel(row.kind, publicName)}
                  hitSlop={8}
                  onPress={() => toggle(row.kind)}
                  className="active:opacity-60"
                >
                  {/* 和菜单 / 清理页同一个方框：描边 + 染色，不留纯色块（0.4.77）。 */}
                  <CheckBox on={row.on} />
                </Pressable>
                <Text className={'flex-1 text-sm ' + (row.on ? 'text-foreground' : 'text-muted')}>
                  {(row.on ? enabled.indexOf(row) + 1 + '. ' : '') + lineKindLabel(row.kind, publicName)}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={'上移 ' + lineKindLabel(row.kind, publicName)}
                  disabled={index === 0}
                  hitSlop={6}
                  onPress={() => move(index, -1)}
                  className="size-8 items-center justify-center rounded-lg active:bg-surface disabled:opacity-30"
                >
                  <Text className="text-sm text-foreground">↑</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={'下移 ' + lineKindLabel(row.kind, publicName)}
                  disabled={index === rows.length - 1}
                  hitSlop={6}
                  onPress={() => move(index, 1)}
                  className="size-8 items-center justify-center rounded-lg active:bg-surface disabled:opacity-30"
                >
                  <Text className="text-sm text-foreground">↓</Text>
                </Pressable>
              </View>
            ))}
          </View>

          {enabled.length === 1 ? (
            <Text className="text-[11px] leading-4 text-warning">
              {'现在只会用「' + lineKindLabel((enabled[0] as Row).kind, publicName) + '」；它连不上时 App 会显示连不上，不会自动换线。'}
            </Text>
          ) : null}

          <View className="flex-row gap-2">
            <View className="flex-1">
              <AppButton size="sm" variant="secondary" disabled={!canApply} onPress={() => apply(false)}>
                只对这次有效
              </AppButton>
            </View>
            <View className="flex-1">
              <AppButton size="sm" variant="primary" disabled={!canApply} onPress={() => apply(true)}>
                永久保存
              </AppButton>
            </View>
          </View>
          <View className="flex-row gap-2">
            <View className="flex-1">
              <AppButton
                size="sm"
                variant="ghost"
                disabled={!canApply}
                // 二次确认：这条会立刻把顺序改回默认并关掉窗口（0.4.72）。
                onPress={() =>
                  Alert.alert('恢复默认线路顺序？', '按 局域网 → 公网 → Tailscale 重新排。', [
                    { text: '取消', style: 'cancel' },
                    {
                      text: '恢复默认',
                      style: 'destructive',
                      onPress: () => {
                        onApply({ order: [...DEFAULT_LINE_PREFS.order] }, false);
                      },
                    },
                  ])
                }
              >
                恢复默认
              </AppButton>
            </View>
            <View className="flex-1">
              <AppButton size="sm" variant="ghost" onPress={onClose}>
                取消
              </AppButton>
            </View>
          </View>
          {saved ? (
            <Text className="pb-1 text-center text-[11px] text-muted">当前设置是永久保存的</Text>
          ) : null}
        </WallpaperPlate>
      </View>
    </Modal>
  );
}
