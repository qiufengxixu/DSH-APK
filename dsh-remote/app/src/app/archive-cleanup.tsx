/**
 * 清理离线档案：按设备 → 文件夹列出「已经下载过的对话」，由用户自己勾要删哪些。
 *
 * 用户 2026-12-23：离线档案按设备各自存，清理页也要分设备（包括已经移除配对、
 * 但档案还留在 App 里的设备），每台设备各算各的占用。
 */

import { router } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { Alert } from '../lib/app-alert';
import { useResolveClassNames } from 'uniwind';

import { Text } from '../primitives/text';
import { CheckBox } from '../components/common/check-box';
import {
  BackIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  FolderIcon,
  FolderOpenIcon,
} from '../components/common/icons';
import { ScreenFrame, ScreenTitle } from '../components/common/screen';
import {
  archiveCleanupDevices,
  cleanupDeviceTotals,
  cleanupSelectionKey,
  deviceFullySelected,
  devicePartiallySelected,
  groupFullySelected,
  groupPartiallySelected,
  type CleanupDevice,
  type CleanupGroup,
  type CleanupDeviceInput,
} from '../lib/archive-cleanup';
import { loadArchives, listArchiveScopes } from '../lib/archives';
import { formatArchiveBytes } from '../lib/archive-format';
import { describeError } from '../lib/errors';
import { hostDisplayName, loadHosts } from '../lib/hosts';
import { loadOfflineSnapshot } from '../lib/offline-cache';
import { useRemoteStore } from '../lib/store';

/** 「0 KB」/「620 MB」：formatArchiveBytes 对 0 返回空串，合计行不能空着。 */
function sizeText(bytes: number): string {
  return formatArchiveBytes(bytes) || '0 KB';
}

export default function ArchiveCleanupScreen() {
  const archives = useRemoteStore((state) => state.archives);
  const sessions = useRemoteStore((state) => state.sessions);
  const workspaces = useRemoteStore((state) => state.workspaces);
  const actions = useRemoteStore((state) => state.actions);
  const hostScope = useRemoteStore((state) => state.hostScope);
  const hosts = useRemoteStore((state) => state.hosts);
  const archiveUsage = useRemoteStore((state) => state.archiveUsage);
  const { color: mutedColor } = useResolveClassNames('text-muted');
  const [devices, setDevices] = useState<CleanupDevice[]>([]);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  // 默认全部展开（清理要一眼看见能删什么）；点设备/文件夹标题才收起来。
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState(false);

  // 断网启动时索引可能还没读完；进页面补一次。
  useEffect(() => {
    void actions.refreshArchives();
    void actions.refreshArchiveUsage();
  }, [actions]);

  // 每台设备各自读自己的档案索引和离线会话列表（当前设备用内存里的最新数据）。
  useEffect(() => {
    let alive = true;
    void (async () => {
      const records = await loadHosts();
      const scopes = new Set<string>();
      for (const record of records) scopes.add(record.id);
      for (const scope of await listArchiveScopes()) scopes.add(scope);
      if (hostScope !== undefined) scopes.add(hostScope);
      const inputs: CleanupDeviceInput[] = [];
      for (const scope of scopes) {
        const record = records.find((item) => item.id === scope);
        const summary = hosts.find((item) => item.id === scope);
        const isCurrent = scope === hostScope;
        const index = isCurrent ? archives : await loadArchives(scope);
        let deviceSessions = isCurrent ? sessions : [];
        let deviceWorkspaces = isCurrent ? workspaces : undefined;
        if (!isCurrent || deviceSessions.length === 0) {
          const snapshot = await loadOfflineSnapshot(scope);
          if (deviceSessions.length === 0) deviceSessions = snapshot?.sessions ?? [];
          if (deviceWorkspaces === undefined) deviceWorkspaces = snapshot?.workspaces;
        }
        inputs.push({
          hostId: scope,
          name: record !== undefined
            ? hostDisplayName(record)
            : '已移除的设备（' + scope.slice(0, 8) + '）',
          ...(summary === undefined ? {} : { online: summary.online }),
          orphan: record === undefined,
          archives: index,
          sessions: deviceSessions,
          workspaces: deviceWorkspaces,
        });
      }
      if (!alive) return;
      setDevices(archiveCleanupDevices(inputs));
    })();
    return () => {
      alive = false;
    };
  }, [archives, hostScope, hosts, sessions, workspaces, archiveUsage]);

  const totals = useMemo(() => cleanupDeviceTotals(devices, selected), [devices, selected]);

  const goBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/settings');
  }, []);

  const toggleRow = useCallback((hostId: string, sessionId: string) => {
    setSelected((current) => {
      const key = cleanupSelectionKey(hostId, sessionId);
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleGroup = useCallback((hostId: string, group: CleanupGroup) => {
    setSelected((current) => {
      const next = new Set(current);
      const all = groupFullySelected(group, current, hostId);
      for (const row of group.rows) {
        const key = cleanupSelectionKey(hostId, row.sessionId);
        if (all) next.delete(key);
        else next.add(key);
      }
      return next;
    });
  }, []);

  const toggleDevice = useCallback((device: CleanupDevice) => {
    setSelected((current) => {
      const next = new Set(current);
      const all = deviceFullySelected(device, current);
      for (const group of device.groups) {
        for (const row of group.rows) {
          const key = cleanupSelectionKey(device.hostId, row.sessionId);
          if (all) next.delete(key);
          else next.add(key);
        }
      }
      return next;
    });
  }, []);

  const toggleFolded = useCallback((id: string) => {
    setFolded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const remove = useCallback(() => {
    if (busy || totals.count === 0) return;
    const byHost = new Map<string, string[]>();
    for (const device of devices) {
      for (const group of device.groups) {
        for (const row of group.rows) {
          if (!selected.has(cleanupSelectionKey(device.hostId, row.sessionId))) continue;
          const list = byHost.get(device.hostId) ?? [];
          list.push(row.sessionId);
          byHost.set(device.hostId, list);
        }
      }
    }
    Alert.alert(
      '删除 ' + totals.count + ' 个离线档案？',
      '腾出 ' + sizeText(totals.bytes) + '，删完剩 ' + sizeText(totals.remaining) + '。' +
        '\n电脑上的记录不受影响；手机上删掉的无法恢复。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '删除',
          style: 'destructive',
          onPress: () => {
            setBusy(true);
            void (async () => {
              try {
                for (const [hostId, ids] of byHost) {
                  await actions.archiveDeleteManyInHost(hostId, ids);
                }
                setSelected(new Set());
                await actions.refreshArchiveUsage();
              } catch (cause) {
                Alert.alert('删除失败', describeError(cause));
              } finally {
                setBusy(false);
              }
            })();
          },
        },
      ],
    );
  }, [actions, busy, devices, selected, totals.bytes, totals.count, totals.remaining]);

  const hasArchives = devices.length > 0;

  return (
    <ScreenFrame>
      <ScreenTitle
        title="清理离线档案"
        subtitle={'已用 ' + sizeText(archiveUsage.bytes) + ' · ' + archiveUsage.devices + ' 台设备'}
        left={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="返回设置"
            hitSlop={8}
            onPress={goBack}
            className="h-10 w-10 items-center justify-center rounded-full active:opacity-60"
          >
            <BackIcon size={24} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
          </Pressable>
        }
      />

      {hasArchives ? (
        <ScrollView contentContainerClassName="gap-4 px-5 pb-4" showsVerticalScrollIndicator={false}>
          {devices.map((device) => {
            const all = deviceFullySelected(device, selected);
            const partly = devicePartiallySelected(device, selected);
            const open = !folded.has(device.hostId);
            return (
              <View key={device.hostId} className="gap-2">
                <View className="flex-row items-center gap-2.5 rounded-2xl border border-border bg-surface px-3 py-2.5">
                  <Pressable
                    accessibilityRole="checkbox"
                    accessibilityLabel={'全选设备 ' + device.name}
                    accessibilityState={{ checked: all }}
                    hitSlop={8}
                    onPress={() => toggleDevice(device)}
                    className="active:opacity-60"
                  >
                    <CheckBox on={all} mixed={partly} />
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={'设备 ' + device.name + '，' + device.count + ' 个已下载对话'}
                    accessibilityState={{ expanded: open }}
                    onPress={() => toggleFolded(device.hostId)}
                    className="min-w-0 flex-1 flex-row items-center gap-2 active:opacity-80"
                  >
                    <View
                      className={
                        'h-2 w-2 rounded-full ' + (device.orphan ? 'bg-muted' : device.online ? 'bg-success' : 'bg-muted')
                      }
                    />
                    <Text className="min-w-0 flex-1 text-[15px] font-semibold text-foreground" numberOfLines={1}>
                      {device.name}
                    </Text>
                    <Text className="text-[11px] text-muted" numberOfLines={1}>
                      {device.count + ' 个 · ' + sizeText(device.bytes)}
                    </Text>
                    {open ? (
                      <ChevronUpIcon size={16} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
                    ) : (
                      <ChevronRightIcon size={16} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
                    )}
                  </Pressable>
                </View>
                {open
                  ? device.groups.map((group) => {
                      const groupAll = groupFullySelected(group, selected, device.hostId);
                      const groupPartly = groupPartiallySelected(group, selected, device.hostId);
                      const groupOpen = !folded.has(device.hostId + ':' + group.id);
                      return (
                        <View key={device.hostId + ':' + group.id} className="overflow-hidden rounded-2xl border border-border bg-surface">
                          <View className="flex-row items-center gap-2.5 px-3 py-2.5">
                            <Pressable
                              accessibilityRole="checkbox"
                              accessibilityLabel={'全选文件夹 ' + group.name}
                              accessibilityState={{ checked: groupAll }}
                              hitSlop={8}
                              onPress={() => toggleGroup(device.hostId, group)}
                              className="active:opacity-60"
                            >
                              <CheckBox on={groupAll} mixed={groupPartly} />
                            </Pressable>
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={'文件夹 ' + group.name + '，' + group.rows.length + ' 个已下载对话'}
                              accessibilityState={{ expanded: groupOpen }}
                              onPress={() => toggleFolded(device.hostId + ':' + group.id)}
                              className="min-w-0 flex-1 flex-row items-center gap-2 active:opacity-80"
                            >
                              {groupOpen ? <FolderOpenIcon size={18} /> : <FolderIcon size={18} />}
                              <Text className="min-w-0 flex-1 text-[15px] font-semibold text-foreground" numberOfLines={1}>
                                {group.name}
                              </Text>
                              <Text className="text-[11px] text-muted" numberOfLines={1}>
                                {group.rows.length + ' 个 · ' + sizeText(group.bytes)}
                              </Text>
                              {groupOpen ? (
                                <ChevronUpIcon size={16} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
                              ) : (
                                <ChevronRightIcon size={16} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
                              )}
                            </Pressable>
                          </View>
                          {groupOpen
                            ? group.rows.map((row) => {
                                const key = cleanupSelectionKey(device.hostId, row.sessionId);
                                return (
                                  <Pressable
                                    key={key}
                                    accessibilityRole="checkbox"
                                    accessibilityLabel={row.title}
                                    accessibilityState={{ checked: selected.has(key) }}
                                    onPress={() => toggleRow(device.hostId, row.sessionId)}
                                    className="flex-row items-center gap-2.5 border-t border-border px-3 py-2.5 active:bg-background"
                                  >
                                    <CheckBox on={selected.has(key)} />
                                    <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
                                      {row.title}
                                    </Text>
                                    <Text className="text-[11px] text-muted" style={{ fontVariant: ['tabular-nums'] }}>
                                      {sizeText(row.bytes)}
                                    </Text>
                                  </Pressable>
                                );
                              })
                            : null}
                        </View>
                      );
                    })
                  : null}
              </View>
            );
          })}
        </ScrollView>
      ) : (
        <View className="px-5">
          <Text className="text-sm text-muted">还没有下载任何对话。</Text>
        </View>
      )}

      {/* 底部合计：已选几条多少字节、删完还剩多少。 */}
      <View className="border-t border-border px-5 pb-3 pt-2.5">
        <View className="flex-row items-baseline justify-between gap-3">
          <Text className="flex-1 text-sm text-foreground" numberOfLines={1}>
            {'已选 ' + totals.count + ' 个 · ' + sizeText(totals.bytes)}
          </Text>
          <Text className="text-[11px] text-muted" numberOfLines={1}>
            {'删完剩 ' + sizeText(totals.remaining)}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={'删除选中的 ' + totals.count + ' 个离线档案'}
          disabled={busy || totals.count === 0}
          onPress={remove}
          className={
            'mt-2 min-h-11 items-center justify-center rounded-full ' +
            (totals.count > 0 ? 'bg-destructive/15 active:opacity-70' : 'bg-surface')
          }
        >
          <Text className={'text-[15px] font-medium ' + (totals.count > 0 ? 'text-destructive' : 'text-muted')}>
            {totals.count > 0 ? '删除 ' + totals.count + ' 个' : '勾选要删的对话'}
          </Text>
        </Pressable>
      </View>
    </ScreenFrame>
  );
}
