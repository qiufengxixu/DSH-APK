/**
 * archive-settings.tsx - 设置页「下载」卡片里的「离线档案」一段。
 *
 * 三件事：用了多少空间、存在哪儿、怎么搬走。
 *
 * 为什么保存位置不能改：离线档案要能被**断网时立刻读**、还要能**持续追加**，
 * 只有 App 私有目录能同时保证这两点（自选文件夹是 SAF 的 content:// 树，追加写
 * 和随机读在部分机型上不可靠，一旦写坏就是「下载了却打不开」）。所以这里如实
 * 说明位置，并给「导出全部」当备份/搬家用。
 */

import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Modal, Platform, Pressable, StyleSheet, TextInput, View } from 'react-native';
import { Alert } from '../../lib/app-alert';
import { Directory } from 'expo-file-system';

import { Text } from '../../primitives/text';
import { AppButton } from '../common/app-button';
import { WallpaperPlate } from '../common/wallpaper-plate';
import { DownloadIcon, FolderIcon } from '../common/icons';
import { exportArchives } from '../../lib/archives';
import { formatArchiveBytes, totalArchiveBytes } from '../../lib/archive-format';
import {
  ARCHIVE_LIMIT_CHOICES_MB,
  ARCHIVE_LIMIT_UNLIMITED,
  archiveLimitFromGbInput,
  archiveLimitGbText,
  archiveTotalLimit,
  formatArchiveLimit,
  loadArchiveTotalLimit,
} from '../../lib/archive-limit';
import {
  Menu,
  MenuCheckRow,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
} from '../menu/menu';
import { describeError } from '../../lib/errors';
import { useRemoteStore } from '../../lib/store';

export function ArchiveStorageSection() {
  const archives = useRemoteStore((state) => state.archives);
  const archiveUsage = useRemoteStore((state) => state.archiveUsage);
  const actions = useRemoteStore((state) => state.actions);
  const sessions = useRemoteStore((state) => state.sessions);
  const sessionsLoading = useRemoteStore((state) => state.sessionsLoading);
  const connected = useRemoteStore((state) => state.connection.status === 'connected');
  const archiveJob = useRemoteStore((state) => state.archiveJob);
  const followAll = useRemoteStore((state) => state.archiveFollowAll);
  const autoOrphans = useRemoteStore((state) => state.archiveAutoOrphans);
  // 每台电脑的上限是分开存的：切了电脑就重新读这一台的值。
  const hostScope = useRemoteStore((state) => state.hostScope);
  const [busy, setBusy] = useState(false);
  // 「自定义上限」窗口：输入 GB，保存时才算字节（0.4.70）。
  const [customOpen, setCustomOpen] = useState(false);
  const [customText, setCustomText] = useState('');
  // 总量上限（字节）：用户自己定，默认 200 MB（2026-12-05）。
  const [limit, setLimit] = useState(archiveTotalLimit());
  const customBytes = archiveLimitFromGbInput(customText);
  const isUnlimited = limit === ARCHIVE_LIMIT_UNLIMITED;
  const isChoice = !isUnlimited && ARCHIVE_LIMIT_CHOICES_MB.some((mb) => Math.round(limit / (1024 * 1024)) === mb);

  // 断网启动时索引可能还没读完；进设置页补一次。
  useEffect(() => {
    void actions.refreshArchives();
    void loadArchiveTotalLimit(hostScope).then(setLimit);
  }, [actions, hostScope]);

  const entries = Object.values(archives);
  const bytes = totalArchiveBytes(archives);
  // 离线档案按设备各自存，这里显示所有设备的合计（用户 2026-12-23：
  // 「记录下载了几个设备的几个对话总共多少 mb」）。
  const totalAll = formatArchiveBytes(archiveUsage.bytes).replace(' ', '');
  const usage =
    archiveUsage.sessions === 0
      ? '还没有下载'
      // 一行放得下：设备 / 对话 / 占用之间不再写「台设备」「个对话」。
      : archiveUsage.devices + '台·' + archiveUsage.sessions + '对话·' +
        (totalAll.length > 0 ? totalAll : '0KB');
  const stale = entries.filter((entry) => entry.truncated).length;
  // 占用超过上限（改小上限、或者日积月累）：给一行「超出多少 + 清理」。
  const overBy = !isUnlimited && bytes > limit ? bytes - limit : 0;

  // 「电脑上已经没有」的档案：会话列表里找不到它（对话被归档，或者整个项目被删了）。
  // 只有列表确实加载过、且连接正常时才判断，免得把「还没拉到列表」当成删除。
  const known = new Set(sessions.map((row) => row.sessionId));
  const orphans = connected && !sessionsLoading && sessions.length > 0
    ? Object.keys(archives).filter((id) => !known.has(id))
    : [];
  const running = archiveJob !== undefined;

  const chooseLimit = (mb: number) => {
    chooseBytes(mb * 1024 * 1024);
  };

  /** 「0 KB」/「620 MB」：formatArchiveBytes 对 0 返回空串，行里不能出现空白。 */
  const sizeText = (value: number) => formatArchiveBytes(value) || '0 KB';

  /** 清理去单独的页面：按文件夹列出来，勾哪几个由用户自己决定（0.4.76）。 */
  const openCleanup = () => {
    router.push('/archive-cleanup');
  };

  /**
   * 选上限：**存了就生效，不替你删任何东西**（用户 2026-12-10：「上限满了只是不
   * 下载新的而已」）。调得比现在占用小也照存 —— 超出多少会多出一行提示，
   * 删不删由用户自己点「清理」决定。
   *
   * 走 store 的 action（不是直接写存储）：调大时它会把当时「已截断」的档案放开，
   * 持续下载开着就接着补（0.4.82 —— 以前那个标记是永久的，调大上限也下不动）。
   */
  const chooseBytes = (next: number) => {
    void actions.setArchiveLimit(next).then(setLimit);
  };

  const openCustom = () => {
    setCustomText(archiveLimitGbText(limit));
    setCustomOpen(true);
  };

  const saveCustom = () => {
    if (customBytes === undefined) return;
    setCustomOpen(false);
    chooseBytes(customBytes);
  };

  // 「持续下载全部」是总开关：开 = 现在这些全转持续 + 以后新建的也自动存；
  // 关 = 全部停止持续（档案保留）。判断只看这个开关，不看"有几条在持续"——
  // 一条在持续不代表全部（用户 2026-12-07 纠正）。
  const runAll = (mode: 'snapshot' | 'follow') => {
    if (!connected || running) return;
    const list = sessions.filter((row) => typeof row.sessionId === 'string' && row.sessionId.length > 0);
    if (list.length === 0) {
      Alert.alert('当前离线', '没有可下载的对话。');
      return;
    }
    // 「持续下载全部」是长期行为，先说清楚它会在什么时候补内容。
    if (mode === 'follow') {
      Alert.alert(
        '持续下载全部对话？',
        '共 ' + list.length + ' 个对话，全部转成持续下载；**以后新建的对话也会自动开始存**。' +
          '\n\n想停就在同一个位置再点一次（会变成「停止持续下载全部」）。',
        [
          { text: '取消', style: 'cancel' },
          { text: '开始', onPress: () => void startFollowAll(list.length) },
        ],
      );
      return;
    }
    void startAll();
  };

  const startFollowAll = async (count: number) => {
    try {
      await actions.setArchiveFollowAll(true);
      Alert.alert('已开启持续下载全部', count + ' 个对话已转为持续下载，以后新建的对话也会自动开始存');
    } catch (error) {
      Alert.alert('开启失败', describeError(error));
    }
  };

  const startAll = async () => {
    try {
      const result = await actions.archiveDownloadAll('snapshot');
      if (result.total === 0) return;
      const parts = [
        '已下载 ' + result.done + ' 个对话',
        result.skipped > 0 ? '跳过 ' + result.skipped + ' 个（空对话）' : '',
        result.failed > 0 ? result.failed + ' 个失败' : '',
        result.cancelled ? '已取消（剩下的没下）' : '',
      ].filter((part) => part.length > 0);
      Alert.alert('全部对话', parts.join(' · '));
    } catch (error) {
      Alert.alert('下载全部失败', describeError(error));
    }
  };

  const stopAll = () => {
    setBusy(true);
    void actions
      .setArchiveFollowAll(false)
      .then(() => Alert.alert('已停止持续下载全部', '所有对话转回快照，档案都保留'))
      .catch((cause) => Alert.alert('停止失败', describeError(cause)))
      .finally(() => setBusy(false));
  };

  const cleanOrphans = () => {
    if (orphans.length === 0) return;
    Alert.alert(
      '清理 ' + orphans.length + ' 个档案？',
      '这些对话在电脑上已经找不到了（可能被归档或删除）。删除后手机上的离线副本也会一起删掉，无法恢复。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '清理',
          style: 'destructive',
          onPress: () => {
            setBusy(true);
            void actions
              .archiveDeleteMany(orphans)
              .then((removed) => Alert.alert('已清理', removed + ' 个离线档案'))
              .catch((cause) => Alert.alert('清理失败', describeError(cause)))
              .finally(() => setBusy(false));
          },
        },
      ],
    );
  };

  const exportAll = () => {
    setBusy(true);
    void Directory.pickDirectoryAsync()
      .then(async (directory) => {
        if (!directory?.uri) return;
        const result = await exportArchives(directory);
        Alert.alert(
          '已导出离线档案',
          '成功 ' + result.files + ' 个' +
            (result.bytes > 0 ? '（共 ' + formatArchiveBytes(result.bytes) + '）' : '') +
            (result.failed > 0 ? '\n' + result.failed + ' 个失败（文件可能已被删除）' : '') +
            '\n\n导出的是原始 .jsonl，一个对话一个文件，可当备份。',
        );
      })
      .catch((cause) => {
        // 取消选择文件夹不是错误。
        const message = cause instanceof Error ? cause.message : String(cause);
        if (/cancel/i.test(message)) return;
        Alert.alert('导出失败', describeError(cause));
      })
      .finally(() => setBusy(false));
  };

  const clearAll = () => {
    if (entries.length === 0) return;
    Alert.alert(
      '清空当前设备的离线档案？',
      '会删掉当前设备 ' + entries.length + ' 个已下载的对话；其它设备的档案保留。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '清空',
          style: 'destructive',
          onPress: () => {
            setBusy(true);
            void actions
              .archiveDeleteAll()
              .catch((cause) => Alert.alert('清空失败', describeError(cause)))
              .finally(() => setBusy(false));
          },
        },
      ],
    );
  };

  return (
    <View className="mt-4 border-t border-border pt-3">
      {/* 「离线档案」行：右边一个「全部 ▾」—— 点开才是二级窗口（2026-12-07）。
          值和下面「保存位置」那行一样左对齐（两个标签都是四个字，自动对齐），
          中间空出来的位置全给文字，所以「16 个对话 · 185.4 MB」不再被省略号吃掉。 */}
      <View className="flex-row items-center gap-2 py-1.5">
        <Text className="text-sm text-muted">离线档案</Text>
        <Text
          className="flex-1 text-sm text-foreground"
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.85}
          style={{ fontVariant: ['tabular-nums'] }}
        >
          {usage}
        </Text>
        <Menu>
          <MenuTrigger accessibilityLabel="全部对话的离线档案操作">
            <View className="flex-row items-center gap-1 rounded-full border border-border bg-surface px-2.5 py-1 active:opacity-70">
              <DownloadIcon size={12} />
              <Text className="text-[12px] text-primary">全部</Text>
              <Text className="text-[10px] text-primary">▾</Text>
            </View>
          </MenuTrigger>
          <MenuContent align="end" width={260}>
            <MenuLabel>全部对话</MenuLabel>
            <MenuItem
              disabled={!connected || running || sessions.length === 0}
              onSelect={() => runAll('snapshot')}
            >
              下载全部对话
            </MenuItem>
            {followAll ? (
              <MenuItem disabled={busy} onSelect={stopAll}>
                停止持续下载全部
              </MenuItem>
            ) : (
              <MenuItem
                disabled={!connected || running || sessions.length === 0}
                onSelect={() => runAll('follow')}
              >
                持续下载全部对话
              </MenuItem>
            )}
            {/* 「自动删除无效会话」留在「全部 ▾」这个二级面板里（用户 2026-12-10），
                用左边带方框的勾选项。不加说明行：标签本身已经说清了
                （用户 2026-12-10：「我甚至觉得这里没必要加解释」）。 */}
            <MenuSeparator />
            <MenuCheckRow
              checked={autoOrphans}
              onCheckedChange={(next) => void actions.setArchiveAutoDeleteOrphans(next)}
            >
              自动删除无效会话
            </MenuCheckRow>
            {/* 任何时候都能进清理页自己挑（不只有超上限时才给入口）。 */}
            <MenuItem onSelect={openCleanup}>
              清理离线档案…
            </MenuItem>
          </MenuContent>
        </Menu>
      </View>
      {running && archiveJob?.kind === 'project' ? (
        <View className="mt-2 flex-row items-center gap-2">
          <Text className="flex-1 text-[11px] text-muted" numberOfLines={1}>
            {'正在下载「' + archiveJob.label + '」 ' + archiveJob.done + '/' + archiveJob.total +
              (archiveJob.currentTitle ? ' · ' + archiveJob.currentTitle : '')}
          </Text>
          <Pressable accessibilityRole="button" accessibilityLabel="取消下载全部" hitSlop={6} onPress={() => actions.archiveCancel()}>
            <Text className="text-[11px] text-primary">{archiveJob.cancelling === true ? '取消中…' : '取消'}</Text>
          </Pressable>
        </View>
      ) : null}
      {/* 一行两对：左边「保存位置：App 私有目录」，右边「上限 [2 GB ▾]」——
          省掉原来单独一行。两个标签都是四个字，所以两行的值自然从同一条竖线开始
          （用户 2026-12-10：改左对齐；「总量上限」缩成「上限」给值腾地方）。 */}
      <View className="flex-row items-center gap-2 py-1.5">
        <Text className="text-sm text-muted">保存位置</Text>
        <Text className="flex-1 text-sm text-foreground" numberOfLines={1}>
          App 私有目录
        </Text>
        <View className="flex-row items-center gap-1.5">
          <Text className="text-sm text-muted">本机上限</Text>
          <Menu>
            <MenuTrigger accessibilityLabel={'上限，当前 ' + formatArchiveLimit(limit)}>
              <View className="flex-row items-center gap-1 rounded-full border border-border bg-surface px-2 py-1 active:opacity-70">
                <Text className="text-[12px] text-primary">{formatArchiveLimit(limit)}</Text>
                <Text className="text-[10px] text-primary">▾</Text>
              </View>
            </MenuTrigger>
            <MenuContent align="end" width={170}>
              <MenuLabel>总量上限</MenuLabel>
              {ARCHIVE_LIMIT_CHOICES_MB.map((mb) => (
                <MenuItem key={mb} onSelect={() => chooseLimit(mb)}>
                  {formatArchiveLimit(mb * 1024 * 1024) +
                    (Math.round(limit / (1024 * 1024)) === mb ? '  ✓' : '')}
                </MenuItem>
              ))}
               {/* 顺序按用户的读法：档位 → 无上限 → 自定义（0.4.72）。 */}
              <MenuItem onSelect={() => chooseBytes(ARCHIVE_LIMIT_UNLIMITED)}>
                {'无上限' + (isUnlimited ? '  ✓' : '')}
              </MenuItem>
              <MenuItem onSelect={openCustom}>
                {'自定义…' + (isChoice || isUnlimited ? '' : '  ✓')}
              </MenuItem>
            </MenuContent>
          </Menu>
        </View>
      </View>
      {/* 超了就给一条路：点「清理」才进确认框，确认后才删（0.4.74）。 */}
      {overBy > 0 ? (
        <View className="mt-1 flex-row items-center gap-2">
          <Text className="flex-1 text-[11px] leading-4 text-muted">
            {'超出上限 ' + sizeText(overBy) + '，新的内容不会再存。'}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="打开清理离线档案页，自己选要删哪些"
            hitSlop={6}
            disabled={busy}
            onPress={openCleanup}
          >
            <Text className="text-[11px] font-medium text-primary">清理</Text>
          </Pressable>
        </View>
      ) : null}
      {/* 「自动删除无效会话」的勾选项在「全部 ▾」这个二级面板里（用户 2026-12-10：
          那是它该待的地方），卡片正文不再摆一份。 */}
      <Text className="mt-1 text-xs leading-5 text-muted">
        {'卸载 App 会一起删除；想留一份可以导出。' + (stale > 0 ? '\n其中 ' + stale + ' 个已截断（超出上限，不再追加）。' : '')}
      </Text>
      {orphans.length > 0 && !autoOrphans ? (
        <View className="mt-2 flex-row items-center gap-2">
          <Text className="flex-1 text-[11px] leading-4 text-muted">
            {orphans.length + ' 个档案对应的对话在电脑上已经找不到了（被归档或项目被删）。'}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="清理电脑上已不存在的离线档案"
            hitSlop={6}
            disabled={busy}
            onPress={cleanOrphans}
          >
            <Text className="text-[11px] font-medium text-primary">清理</Text>
          </Pressable>
        </View>
      ) : null}
      {Platform.OS === 'android' ? (
        <View className="mt-3 flex-row gap-2">
          <View className="flex-1">
            <AppButton size="sm" variant="secondary" startIcon={FolderIcon} loading={busy} onPress={exportAll}>
              导出全部
            </AppButton>
          </View>
          <View className="flex-1">
            <AppButton size="sm" variant="ghost" disabled={busy || entries.length === 0} onPress={clearAll}>
              清空本机
            </AppButton>
          </View>
        </View>
      ) : (
        <Text className="mt-3 text-xs leading-5 text-muted">本系统不支持导出到文件夹。</Text>
      )}
      {/* 「自定义上限」：菜单里选不中的值都在这里填。 */}
      <Modal visible={customOpen} transparent animationType="fade" onRequestClose={() => setCustomOpen(false)}>
        <View className="flex-1 items-center justify-center bg-black/50 px-6">
          <View className="w-full overflow-hidden rounded-2xl border border-border p-4">
            <WallpaperPlate pointerEvents="none" style={StyleSheet.absoluteFill} />
            <Text className="text-sm font-medium text-foreground">自定义上限</Text>
            <View className="mt-3 flex-row items-center gap-2">
              <TextInput
                autoFocus
                multiline={false}
                keyboardType="decimal-pad"
                value={customText}
                onChangeText={setCustomText}
                placeholder="2"
                placeholderTextColor="rgba(128,128,128,0.8)"
                // 固定高度 + 垂直居中 + 关掉字体下沉：不然 Android 上这段文字会随
                // 光标上下漂（用户 2026-12-10：「内容貌似可以上下移动」）。
                style={{ height: 44, paddingVertical: 0, textAlignVertical: 'center', includeFontPadding: false }}
                className="flex-1 rounded-xl border border-border bg-background px-3 text-[15px] text-foreground"
              />
              <Text className="text-sm text-foreground">GB</Text>
            </View>
            <View className="mt-3 flex-row justify-end gap-2">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="取消"
                onPress={() => setCustomOpen(false)}
                className="min-h-9 justify-center rounded-full px-3 active:opacity-60"
              >
                <Text className="text-sm text-muted">取消</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="保存上限"
                disabled={customBytes === undefined}
                onPress={saveCustom}
                className="min-h-9 justify-center rounded-full bg-primary/20 px-4 active:opacity-70"
              >
                <Text className="text-sm font-medium text-primary">保存</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}
