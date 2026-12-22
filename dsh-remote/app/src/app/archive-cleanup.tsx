/**
 * 清理离线档案：按文件夹列出「已经下载过的对话」，由用户自己勾要删哪些。
 *
 * 用户 2026-12-10：「清理应该也要让用户自己选清理什么对话，而不是软件给用户决定，
 * 对话的分类就按文件夹来，就跟正常看文件夹对话是一样的，勾选的清除即可，也要有个
 * 自动计算，让用户能看见清除勾选了多少内存，清除这些内容剩下的总共有多少内存」。
 *
 * 分组/合计都在 `lib/archive-cleanup.ts`（纯逻辑、可测）；这一页只负责交互和显示：
 * 文件夹可以折叠（和会话列表一样），文件夹那一行的勾选框 = 全选这个文件夹，
 * 底部两行实时算「已选几条·多少字节」和「删完剩多少」。删除仍然要过一次确认。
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
  archiveCleanupGroups,
  cleanupTotals,
  groupFullySelected,
  groupPartiallySelected,
  type CleanupGroup,
} from '../lib/archive-cleanup';
import { formatArchiveBytes } from '../lib/archive-format';
import { archiveTotalLimit, formatArchiveLimit, loadArchiveTotalLimit } from '../lib/archive-limit';
import { describeError } from '../lib/errors';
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
  const { color: mutedColor } = useResolveClassNames('text-muted');
  const [limit, setLimit] = useState(archiveTotalLimit());
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  // 默认全部展开（清理要一眼看见能删什么）；点文件夹标题才收起来。
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState(false);

  // 断网启动时索引可能还没读完；进页面补一次。
  useEffect(() => {
    void actions.refreshArchives();
    void loadArchiveTotalLimit(hostScope).then(setLimit);
  }, [actions, hostScope]);

  const groups = useMemo(() => archiveCleanupGroups({ archives, sessions, workspaces }), [archives, sessions, workspaces]);
  const totals = useMemo(() => cleanupTotals(groups, selected), [groups, selected]);
  const over = Number.isFinite(limit) && totals.remaining > limit;

  const goBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/settings');
  }, []);

  const toggleRow = useCallback((sessionId: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  }, []);

  const toggleGroup = useCallback((group: CleanupGroup) => {
    setSelected((current) => {
      const next = new Set(current);
      const all = groupFullySelected(group, current);
      for (const row of group.rows) {
        if (all) next.delete(row.sessionId);
        else next.add(row.sessionId);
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
    const ids = groups.flatMap((group) =>
      group.rows.filter((row) => selected.has(row.sessionId)).map((row) => row.sessionId),
    );
    Alert.alert(
      '删除 ' + ids.length + ' 个离线档案？',
      '腾出 ' + sizeText(totals.bytes) + '，删完剩 ' + sizeText(totals.remaining) + '。' +
        '\n电脑上的记录不受影响；手机上删掉的无法恢复。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '删除',
          style: 'destructive',
          onPress: () => {
            setBusy(true);
            void actions
              .archiveDeleteMany(ids)
              .then(() => setSelected(new Set()))
              .catch((cause) => Alert.alert('删除失败', describeError(cause)))
              .finally(() => setBusy(false));
          },
        },
      ],
    );
  }, [actions, busy, groups, selected, totals.bytes, totals.count, totals.remaining]);

  const hasArchives = groups.length > 0;

  return (
    <ScreenFrame>
      <ScreenTitle
        title="清理离线档案"
        subtitle={'已用 ' + sizeText(totals.total) + ' · 上限 ' + formatArchiveLimit(limit)}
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
        <ScrollView contentContainerClassName="gap-3 px-5 pb-4" showsVerticalScrollIndicator={false}>
          {groups.map((group) => {
            const all = groupFullySelected(group, selected);
            const partly = groupPartiallySelected(group, selected);
            const open = !folded.has(group.id);
            return (
              <View key={group.id} className="overflow-hidden rounded-2xl border border-border bg-surface">
                <View className="flex-row items-center gap-2.5 px-3 py-2.5">
                  {/* 文件夹那一行的勾选框 = 全选这个文件夹（半选显示横杠）。
                      不加 p-1：要和下面每行左边的方框落在同一条竖线上，热区靠 hitSlop。 */}
                  <Pressable
                    accessibilityRole="checkbox"
                    accessibilityLabel={'全选文件夹 ' + group.name}
                    accessibilityState={{ checked: all }}
                    hitSlop={8}
                    onPress={() => toggleGroup(group)}
                    className="active:opacity-60"
                  >
                    <CheckBox on={all} mixed={partly} />
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={'文件夹 ' + group.name + '，' + group.rows.length + ' 个已下载对话'}
                    accessibilityState={{ expanded: open }}
                    onPress={() => toggleFolded(group.id)}
                    className="min-w-0 flex-1 flex-row items-center gap-2 active:opacity-80"
                  >
                    {open ? <FolderOpenIcon size={18} /> : <FolderIcon size={18} />}
                    <Text className="min-w-0 flex-1 text-[15px] font-semibold text-foreground" numberOfLines={1}>
                      {group.name}
                    </Text>
                    <Text className="text-[11px] text-muted" numberOfLines={1}>
                      {group.rows.length + ' 个 · ' + sizeText(group.bytes)}
                    </Text>
                    {open ? (
                      <ChevronUpIcon size={16} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
                    ) : (
                      <ChevronRightIcon size={16} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
                    )}
                  </Pressable>
                </View>
                {open
                  ? group.rows.map((row) => (
                      <Pressable
                        key={row.sessionId}
                        accessibilityRole="checkbox"
                        accessibilityLabel={row.title}
                        accessibilityState={{ checked: selected.has(row.sessionId) }}
                        onPress={() => toggleRow(row.sessionId)}
                        className="flex-row items-center gap-2.5 border-t border-border px-3 py-2.5 active:bg-background"
                      >
                        <CheckBox on={selected.has(row.sessionId)} />
                        <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
                          {row.title}
                        </Text>
                        <Text className="text-[11px] text-muted" style={{ fontVariant: ['tabular-nums'] }}>
                          {sizeText(row.bytes)}
                        </Text>
                      </Pressable>
                    ))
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

      {/* 底部合计：已选几条多少字节、删完还剩多少（上限超没超一眼看得出）。 */}
      <View className="border-t border-border px-5 pb-3 pt-2.5">
        <View className="flex-row items-baseline justify-between gap-3">
          <Text className="flex-1 text-sm text-foreground" numberOfLines={1}>
            {'已选 ' + totals.count + ' 个 · ' + sizeText(totals.bytes)}
          </Text>
          <Text className={'text-[11px] ' + (over ? 'text-destructive' : 'text-muted')} numberOfLines={1}>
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
