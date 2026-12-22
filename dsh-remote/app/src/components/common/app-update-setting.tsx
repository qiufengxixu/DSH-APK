/**
 * app-update-setting.tsx - 设置 → 关于 卡片里的更新入口。
 *
 * 一行显示「更新 + 当前状态 + 检查更新按钮（最右）」；有新版时在下面给出
 * 「去更新 / 暂不更新」。「暂不更新」让这个版本不再自动弹提示（设置里仍可更新）。
 */
import { useEffect, useSyncExternalStore } from 'react';
import { Pressable, View } from 'react-native';

import { appVersion } from '../../lib/config';
import {
  checkAppUpdate,
  dismissAppUpdate,
  getAppUpdateState,
  maybeCheckAppUpdate,
  subscribeAppUpdate,
} from '../../lib/app-update';
import { Text } from '../../primitives/text';
import { openAppUpdate } from './app-update-prompt';

export function AppUpdateSetting() {
  const state = useSyncExternalStore(subscribeAppUpdate, getAppUpdateState, getAppUpdateState);
  const current = appVersion();
  const checking = state.status === 'checking';
  const latest = state.latestVersion;
  const available = state.available && latest !== undefined;
  const ignored = available && state.dismissedVersion === latest;
  // 「暂不更新」后整个更新操作行都收起：只保留状态文字（有新版 …（已忽略））和
  // 右边的「检查更新」。之前只藏了「暂不更新」，「去更新」还留在下面。
  const showUpdate = available && !ignored;

  // 打开设置页时如果已经超过自动检查间隔，顺手查一次（不阻塞界面）。
  useEffect(() => {
    void maybeCheckAppUpdate(current);
  }, [current]);

  const status = checking
    ? '正在检查…'
    : state.status === 'error'
      ? '检查失败'
      : available
        ? '有新版 v' + latest + (ignored ? '（已忽略）' : '')
        : state.status === 'done'
          ? '已是最新'
          : '未检查';

  return (
    <View className="py-1.5">
      <View className="flex-row items-center gap-2">
        <Text className="text-sm text-muted">更新</Text>
        <Text className="flex-1 text-sm text-foreground" numberOfLines={1}>
          {status}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="检查更新"
          accessibilityState={{ disabled: checking, busy: checking }}
          hitSlop={6}
          disabled={checking}
          onPress={() => {
            void checkAppUpdate(current);
          }}
          className="rounded-full border border-border bg-surface px-2.5 py-1 active:opacity-70"
        >
          <Text className="text-[12px] text-primary">{checking ? '检查中…' : '检查更新'}</Text>
        </Pressable>
      </View>
      {state.status === 'error' && state.error ? (
        <Text className="mt-1 text-[11px] leading-4 text-muted">{state.error}</Text>
      ) : null}
      {showUpdate ? (
        <View className="mt-2 flex-row items-center gap-2">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="去更新"
            hitSlop={6}
            onPress={() => openAppUpdate(state)}
            className="rounded-full border border-primary/40 bg-primary/15 px-2.5 py-1 active:opacity-70"
          >
            <Text className="text-[12px] font-medium text-primary">去更新</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="暂不更新"
            hitSlop={6}
            onPress={() => dismissAppUpdate()}
            className="rounded-full px-2 py-1 active:opacity-60"
          >
            <Text className="text-[12px] text-muted">暂不更新</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
