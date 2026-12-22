import { useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import { Alert } from '../../lib/app-alert';
import { Text } from '../../primitives/text';

import {
  clearDownloadHistory,
  deleteDownloadRecord,
  formatFileSize,
  loadPrunedDownloadHistory,
  openSavedDownload,
  type DownloadRecord,
} from '../../lib/downloads';
import { formatRelativeTime } from '../../lib/format';
import { setDownloadedRecords } from '../../lib/use-downloads';
import { useRemoteStore } from '../../lib/store';
import { AppButton } from '../common/app-button';
import { SectionCard } from '../common/screen';

/**
 * 「已下载」: the persisted list of saved files. Missing files are dropped
 * silently when the section opens; deleting removes the file and its row.
 * Every change is pushed into the shared download state so the save cards in
 * the chat flip back to 「保存」 at the same time.
 */
export function DownloadHistorySection() {
  const [records, setRecords] = useState<DownloadRecord[]>();
  const [busy, setBusy] = useState(false);
  // 已下载列表按电脑分开：切了电脑要重新读当前这台的历史。
  const hostScope = useRemoteStore((state) => state.hostScope);

  useEffect(() => {
    let active = true;
    void loadPrunedDownloadHistory()
      .then((list) => {
        if (!active) return;
        setRecords(list);
        setDownloadedRecords(list);
      })
      .catch(() => {
        if (active) setRecords([]);
      });
    return () => {
      active = false;
    };
  }, [hostScope]);

  const apply = (list: DownloadRecord[]) => {
    setRecords(list);
    setDownloadedRecords(list);
  };

  const remove = (entry: DownloadRecord) => {
    Alert.alert('删除文件', '将删除「' + entry.name + '」并移出列表；文件已不在时只移出记录。', [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: () => {
          setBusy(true);
          void deleteDownloadRecord(entry.id)
            .then(apply)
            .catch(() => undefined)
            .finally(() => setBusy(false));
        },
      },
    ]);
  };

  const clear = () => {
    Alert.alert('清空记录', '只清列表，已保存的文件不删。', [
      { text: '取消', style: 'cancel' },
      {
        text: '清空',
        style: 'destructive',
        onPress: () => {
          setBusy(true);
          void clearDownloadHistory()
            .then(() => apply([]))
            .catch(() => undefined)
            .finally(() => setBusy(false));
        },
      },
    ]);
  };

  const open = async (entry: DownloadRecord) => {
    try {
      await openSavedDownload(entry.path);
    } catch (error) {
      Alert.alert('无法打开文件', error instanceof Error ? error.message : String(error));
    }
  };

  const rows = records ?? [];

  return (
    <SectionCard title={'已下载' + (rows.length > 0 ? '（' + rows.length + '）' : '')}>
      {records === undefined ? (
        <Text className="py-2 text-sm text-muted">正在读取…</Text>
      ) : rows.length === 0 ? (
        <Text className="py-2 text-sm text-muted">还没有下载过文件</Text>
      ) : (
        rows.map((entry) => (
          <View key={entry.id} className="flex-row items-center gap-2 border-t border-border py-2">
            <View className="min-w-0 flex-1">
              <Text numberOfLines={1} className="text-sm text-foreground">
                {entry.name}
              </Text>
              <Text className="mt-0.5 text-[11px] text-muted">
                {[formatFileSize(entry.size), formatRelativeTime(entry.at)].filter(Boolean).join(' · ')}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={'打开 ' + entry.name}
              hitSlop={6}
              onPress={() => void open(entry)}
              className="min-h-10 justify-center rounded-full px-2 active:bg-surface"
            >
              <Text className="text-xs text-primary">打开</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={'删除 ' + entry.name}
              hitSlop={6}
              disabled={busy}
              onPress={() => remove(entry)}
              className="min-h-10 justify-center rounded-full px-2 active:bg-surface"
            >
              <Text className="text-xs text-destructive">删除</Text>
            </Pressable>
          </View>
        ))
      )}
      {rows.length > 0 ? (
        <View className="mt-3">
          <AppButton size="sm" variant="ghost" disabled={busy} onPress={clear}>
            清空记录
          </AppButton>
        </View>
      ) : null}
    </SectionCard>
  );
}
