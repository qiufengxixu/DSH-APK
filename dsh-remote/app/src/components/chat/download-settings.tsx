import { useEffect, useState } from 'react';
import { Platform, View } from 'react-native';
import { Alert } from '../../lib/app-alert';
import { Text } from '../../primitives/text';

import {
  clearDownloadDirectory,
  describeDownloadError,
  getDownloadSettings,
  pickDownloadDirectory,
  type DownloadSettings,
} from '../../lib/downloads';
import { AppButton } from '../common/app-button';
import { FolderIcon } from '../common/icons';
import { SectionCard } from '../common/screen';
import { ArchiveStorageSection } from './archive-settings';
import { useRemoteStore } from '../../lib/store';

const DEFAULT_LOCATION = '系统分享 / 应用目录';

/**
 * 「下载」 settings: where saved files go. Picking a folder uses the Android
 * SAF tree picker (`Directory.pickDirectoryAsync`); without one, saves land in
 * the app directory and open the system share sheet.
 */
export function DownloadSettingsSection() {
  const [settings, setSettings] = useState<DownloadSettings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // 每台电脑各自一份下载位置：切电脑后重新读当前这台的值。
  const hostScope = useRemoteStore((state) => state.hostScope);

  useEffect(() => {
    let active = true;
    void getDownloadSettings().then((value) => {
      if (active) setSettings(value);
    }).catch(() => {
      if (active) setSettings({});
    });
    return () => {
      active = false;
    };
  }, [hostScope]);

  const chooseFolder = () => {
    setBusy(true);
    setError(undefined);
    void pickDownloadDirectory()
      .then(async (directory) => {
        if (directory) setSettings(await getDownloadSettings());
      })
      .catch((cause) => setError(describeDownloadError(cause)))
      .finally(() => setBusy(false));
  };

  const restoreDefault = () => {
    // 「恢复默认」会忘掉选好的文件夹：二次确认，别让一次误触把设置改回去（0.4.72）。
    Alert.alert('恢复默认下载位置？', '之后保存的文件改回经系统分享保存；已经存好的文件不受影响。', [
      { text: '取消', style: 'cancel' },
      {
        text: '恢复默认',
        style: 'destructive',
        onPress: () => {
          setBusy(true);
          setError(undefined);
          void clearDownloadDirectory()
            .then(() => setSettings({}))
            .catch((cause) => setError(describeDownloadError(cause)))
            .finally(() => setBusy(false));
        },
      },
    ]);
  };

  const directory = settings?.directory;

  return (
    <SectionCard title="下载">
      <View className="flex-row items-start justify-between gap-4 py-1.5">
        <Text className="text-sm text-muted">下载位置</Text>
        <Text className="flex-shrink text-right text-sm text-foreground" numberOfLines={2}>
          {directory?.name ?? DEFAULT_LOCATION}
        </Text>
      </View>
      <Text className="mt-2 text-xs leading-5 text-muted">
        选好文件夹直接存入；未选时经系统分享保存。
      </Text>
      {Platform.OS === 'android' ? (
        <View className="mt-4 flex-row gap-2">
          <View className="flex-1">
            <AppButton size="sm" variant="secondary" startIcon={FolderIcon} loading={busy} onPress={chooseFolder}>
              选择文件夹
            </AppButton>
          </View>
          <View className="flex-1">
            <AppButton size="sm" variant="ghost" disabled={busy || !directory} onPress={restoreDefault}>
              恢复默认
            </AppButton>
          </View>
        </View>
      ) : (
        <Text className="mt-3 text-xs leading-5 text-muted">本系统只支持经系统分享保存。</Text>
      )}
      {error ? (
        <Text selectable className="mt-2 text-xs leading-5 text-destructive">
          {error}
        </Text>
      ) : null}
      {/* 离线档案：用量 / 保存位置 / 导出与清空（同一个「下载」卡片里）。 */}
      {/* 切设备就重建：上限、自定义输入等状态不能沿用上一台。 */}
      <ArchiveStorageSection key={hostScope ?? 'none'} />
    </SectionCard>
  );
}
