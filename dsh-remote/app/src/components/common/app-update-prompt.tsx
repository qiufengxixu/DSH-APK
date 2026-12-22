/**
 * app-update-prompt.tsx - 启动 / 回到前台时检查 GitHub 最新 Release，有新版本就弹
 * 提示（「去更新」打开下载页，「暂不更新」这个版本不再自动提示）。
 *
 * 挂在根布局里，所有页面都能弹；设置页里另有常驻的更新入口。
 */
import { useEffect } from 'react';
import { AppState, Linking } from 'react-native';

import { Alert } from '../../lib/app-alert';
import { appVersion } from '../../lib/config';
import {
  appUpdateUrl,
  dismissAppUpdate,
  getAppUpdateState,
  markAppUpdatePrompted,
  maybeCheckAppUpdate,
  type AppUpdateState,
} from '../../lib/app-update';

/** 打开更新链接；打不开时给一条能操作的提示。 */
export function openAppUpdate(state: AppUpdateState = getAppUpdateState()): void {
  const url = appUpdateUrl(state);
  void Linking.openURL(url).catch(() => {
    Alert.alert('无法打开更新链接', '请到 GitHub 仓库的 Releases 页面手动下载最新 APK。');
  });
}

/** 状态满足条件时弹一次提示（同一版本每次运行只弹一次）。 */
function promptIfNeeded(state: AppUpdateState): void {
  if (!state.available || state.latestVersion === undefined) return;
  if (state.dismissedVersion === state.latestVersion) return;
  if (state.promptedVersion === state.latestVersion) return;
  markAppUpdatePrompted(state.latestVersion);
  const notes = state.notes === undefined ? '' : '\n\n' + state.notes;
  Alert.alert(
    '发现新版本 v' + state.latestVersion,
    '当前版本 v' + state.currentVersion + '。' + notes +
      '\n\n更新会打开下载页；安装后原有的电脑配对、离线档案和设置都保留。',
    [
      { text: '暂不更新', style: 'cancel', onPress: () => dismissAppUpdate() },
      { text: '去更新', onPress: () => openAppUpdate(state) },
    ],
    { cancelable: true },
  );
}

export function AppUpdatePrompt() {
  useEffect(() => {
    const current = appVersion();
    // 启动后稍等再查，别和连接电脑抢网络。
    const timer = setTimeout(() => {
      void maybeCheckAppUpdate(current).then(() => promptIfNeeded(getAppUpdateState()));
    }, 1200);
    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active') return;
      void maybeCheckAppUpdate(current).then(() => promptIfNeeded(getAppUpdateState()));
    });
    return () => {
      clearTimeout(timer);
      subscription.remove();
    };
  }, []);

  return null;
}
