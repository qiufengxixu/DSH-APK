/**
 * Session list screen (protocol 3.3). Pull to refresh, running indicator,
 * create-session action, and an entry point to settings.
 */

import { router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { FlatList, Pressable, RefreshControl, View } from 'react-native';
import { Alert } from '../lib/app-alert';
import { Text } from '../primitives/text';
import { useResolveClassNames } from 'uniwind';

import { Button } from '../components/button';
import { AppButton } from '../components/common/app-button';
import { ConnectionBadge } from '../components/common/connection-badge';
import { ConnectionBanner } from '../components/chat/connection-banner';
import { ArchiveProjectProgress } from '../components/chat/archive-project-progress';
import { EmptyState } from '../components/common/empty-state';
import { ErrorBanner } from '../components/common/error-banner';
import { ChatIcon, ChevronUpIcon, ChevronRightIcon, FolderIcon, FolderOpenIcon, SettingsIcon, WarningIcon, WhaleIcon } from '../components/common/icons';
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from '../components/menu';
import { ScreenFrame, ScreenTitle } from '../components/common/screen';
import { SkeletonBlock, SkeletonGroup } from '../components/common/skeleton';
import { HostChooserSheet } from '../components/common/host-chooser-sheet';
import { describeError } from '../lib/errors';
import { formatRelativeTime } from '../lib/format';
import { hostDisplayName } from '../lib/hosts';
import { archiveBadgeLabel, formatArchiveBytes, isArchiveStale } from '../lib/archive-format';
import { useRemoteStore } from '../lib/store';
import { groupSessionProjects, projectCanCreate, projectCreateTarget, type SessionProject } from '../lib/projects';
import type { CreateSessionOptions, SessionRow } from '../lib/types';
import type { ArchiveEntry } from '../lib/archive-format';

/**
 * 「草稿」角标：那条对话（或整个项目里）还存着没发出去的文字或图片。
 * 项目层带条数，一眼能看出「这个文件夹里有几条还没发」（2026-12-05）。
 */
function draftPill(count = 0) {
  return (
    <View className="flex-row items-center gap-1 rounded-full border border-border bg-surface px-2 py-0.5">
      <Text className="text-[10px] font-medium text-muted">{count > 0 ? '草稿 ' + count : '草稿'}</Text>
    </View>
  );
}

function runningPill() {
  return (
    <View className="flex-row items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5">
      <View className="h-1.5 w-1.5 rounded-full bg-primary" />
      <Text className="text-[10px] font-medium text-primary">运行中</Text>
    </View>
  );
}

/**
 * A prompt is blocking the turn: say so in the list, before the row is opened.
 *
 * Without this the phone only found out about a pending question by opening the
 * session that owned it — the desktop card could sit there for half an hour while
 * the list showed nothing but 「运行中」.
 */
function pendingPill(label: string) {
  return (
    <View className="flex-row items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5">
      <View className="h-1.5 w-1.5 rounded-full bg-warning" />
      <Text className="text-[10px] font-medium text-warning">{label}</Text>
    </View>
  );
}

const PENDING_LABELS = { question: '待你回答', approval: '待确认' } as const;

/**
 * 「已下载 / 有新内容」角标，带档案大小。
 *
 * 为什么要有第二种状态：快照下载完之后电脑上又聊了几句，那条对话其实不是最新的 ——
 * 这时还写「已下载」会误导。判据用宿主时钟（见 archive-format.isArchiveStale），
 * 数字来自本地档案，所以不需要额外请求。
 */
function archivePill(label: string, stale: boolean) {
  return (
    <View
      className={
        stale
          ? 'flex-row items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5'
          : 'flex-row items-center gap-1 rounded-full border border-border bg-surface px-2 py-0.5'
      }
    >
      <Text className={stale ? 'text-[10px] font-medium text-warning' : 'text-[10px] font-medium text-muted'}>{label}</Text>
    </View>
  );
}

/** 项目卡片右上角的三个点。 */
function MoreDots() {
  return (
    <View className="flex-row items-center gap-[3px]">
      <View className="size-1 rounded-full bg-muted" />
      <View className="size-1 rounded-full bg-muted" />
      <View className="size-1 rounded-full bg-muted" />
    </View>
  );
}

export default function SessionsScreen() {
  const sessions = useRemoteStore((state) => state.sessions);
  const workspaces = useRemoteStore((state) => state.workspaces);
  const sessionsLoading = useRemoteStore((state) => state.sessionsLoading);
  const sessionsError = useRemoteStore((state) => state.sessionsError);
  const connection = useRemoteStore((state) => state.connection);
  const hosts = useRemoteStore((state) => state.hosts);
  const hostChooser = useRemoteStore((state) => state.hostChooser);
  const actions = useRemoteStore((state) => state.actions);
  const host = useRemoteStore((state) => state.host);
  const offlineSince = useRemoteStore((state) => state.offlineSince);
  const questions = useRemoteStore((state) => state.questions);
  const approvals = useRemoteStore((state) => state.approvals);
  const archives = useRemoteStore((state) => state.archives);
  const archiveBehind = useRemoteStore((state) => state.archiveBehind);
const draftIds = useRemoteStore((state) => state.draftIds);
  const archiveJob = useRemoteStore((state) => state.archiveJob);
  const followProjects = useRemoteStore((state) => state.followProjects);

  const { color: mutedColor } = useResolveClassNames('text-muted');
  const { color: primaryColor } = useResolveClassNames('text-primary');
  const { color: destructiveColor } = useResolveClassNames('text-destructive');
  const { backgroundColor: surfaceColor } = useResolveClassNames('bg-surface');

  const [createError, setCreateError] = useState<string | undefined>();
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const projects = useMemo(() => groupSessionProjects(sessions, workspaces), [sessions, workspaces]);
  // 一个真实项目都没有（只剩未分组 / 未指定项目）时，那个伪项目也要留「新建对话」：
  // 宿主会先尝试建 DSH 的默认项目，建不了就落在未分组 —— 这是唯一可去的地方。
  const hasRealProject = useMemo(
    () => projects.some((project) => project.workspaceId !== undefined || project.cwd !== undefined),
    [projects],
  );
  const mainSessionCount = projects.reduce((total, project) => total + project.sessions.length, 0);
  // Which session is blocked on an answer. A question wins over an approval
  // because a pending question stops tool execution entirely.
  const pendingBySession = useMemo(() => {
    const map = new Map<string, keyof typeof PENDING_LABELS>();
    for (const approval of approvals) {
      if (approval.sessionId) map.set(approval.sessionId, 'approval');
    }
    for (const question of questions) {
      if (question.sessionId) map.set(question.sessionId, 'question');
    }
    return map;
  }, [approvals, questions]);

  // Refresh once the link (re)connects so the list is never stale.
  useEffect(() => {
    if (connection.status === 'connected') {
      void actions.refreshSessions();
      // Prompts asked while this screen was closed are only on the host.
      void actions.refreshPrompts();
    }
  }, [actions, connection.status]);

  // 每次回到列表都重读一遍「哪些对话还有草稿」（从对话页退出来时草稿可能刚存/刚清）。
  useFocusEffect(
    useCallback(() => {
      void actions.refreshDrafts();
    }, [actions]),
  );

  // 离线启动时也要知道哪些对话已经下载过（已下载角标 / 项目菜单里的计数）。
  useEffect(() => {
    void actions.refreshArchives();
  }, [actions]);

  // A failed launch leaves no client behind, so the SSE reconnect loop has nothing
  // to reconnect — which is why the app sometimes needed a restart to get back.
  // Retry from this screen with a backoff instead; `resume()` covers the foreground
  // case while a chat is open.
  useEffect(() => {
    if (connection.status !== 'error' || connection.baseUrl === undefined || connection.needsPairing === true) return;
    let cancelled = false;
    let delay = 5000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const once = useRemoteStore.getState().actions;
    const schedule = () => {
      timer = setTimeout(() => {
        if (cancelled) return;
        void once.restore().then((ok) => {
          if (cancelled || ok) return;
          delay = Math.min(Math.round(delay * 1.8), 30_000);
          schedule();
        });
      }, delay);
    };
    schedule();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [connection.status, connection.baseUrl, connection.needsPairing]);

  const openSession = useCallback((row: SessionRow) => {
    router.push({ pathname: '/session/[id]', params: { id: row.sessionId } });
  }, []);

  /**
   * Opens an empty chat instead of creating a session on the host.
   *
   * DSH stores a real conversation the moment POST /v1/sessions lands, so the old
   * flow left a blank 「未命名对话」 behind every time the button was tapped and the
   * screen left without typing. The session is now created on the first sent
   * message (see session/[id].tsx), so backing out costs nothing.
   */
  const createSession = useCallback((options?: CreateSessionOptions) => {
    setCreateError(undefined);
    router.push({
      pathname: '/session/[id]',
      params: {
        id: 'new',
        ...(options?.workspaceId ? { workspaceId: options.workspaceId } : {}),
        ...(options?.cwd ? { cwd: options.cwd } : {}),
      },
    });
  }, []);

  /**
   * Long press hides one conversation, the desktop's own archive.
   *
   * DSH keeps the session files and its archive set can restore them, so this is
   * the safe way to clear the drafts that pile up in 未分组 — the reason the old
   * UI left them there forever was that the phone had no way to remove a row.
   */
  const archiveSession = useCallback((row: SessionRow) => {
    if (host?.capabilities?.archiveSessions !== true) {
      Alert.alert('无法归档', '电脑端插件还没有归档接口（需 0.3.11 起），更新插件后再试。');
      return;
    }
    Alert.alert(
      '归档这个对话？',
      (row.title?.trim() || '未命名对话') + '\n\n归档后手机和电脑都不再显示它，对话记录仍保存在电脑上。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '归档',
          style: 'destructive',
          onPress: () => {
            void actions.archiveSession(row.sessionId).catch((error) => {
              Alert.alert('归档失败', describeError(error));
            });
          },
        },
      ],
    );
  }, [actions, host]);

  const connected = connection.status === 'connected';
  const showEmpty = !sessionsLoading && projects.length === 0;
  const error = createError ?? sessionsError;
  // 主页标题 = 当前这台电脑的名字（本机别名优先，其次电脑名，最后地址）。
  // 还没连上时先拿默认电脑 / 唯一的电脑顶一下，标题不会先闪成地址。
  const activeHost = hosts.find((item) => item.isActive) ??
    hosts.find((item) => item.isDefault) ??
    (hosts.length === 1 ? hosts[0] : undefined);
  const hostName = activeHost !== undefined
    ? hostDisplayName(activeHost)
    : host?.name ?? connection.baseUrl ?? '项目';

  /**
   * 项目级「下载整个项目的对话」。
   *
   * 会话集合直接用这里**已经按 workspaceId 分好组**的 `project.sessions`：
   * 不再按路径二次猜测归属，存档里记的 projectId 也是每一行的 workspaceId。
   */
  const downloadProject = useCallback((project: SessionProject, mode: 'snapshot' | 'follow' = 'snapshot', full = false) => {
    const rows = project.sessions.map((row) => ({
      sessionId: row.sessionId,
      title: row.title ?? null,
      workspaceId: row.workspaceId ?? project.workspaceId ?? null,
      blank: row.blank === true,
    }));
    if (rows.length === 0) return;
    // 项目级「持续下载」同时把这个项目记成"跟随中"：以后该项目新建的对话也自动存
    // （2026-12-07 用户要求，和设置页的「持续下载全部」一致）。
    if (mode === 'follow' && !full) {
      void actions
        .archiveSetProjectFollow(project.id, project.name, rows, true)
        .then(() => {
          Alert.alert(
            '持续下载已开启',
            '这个项目的对话会持续下载；以后在这个项目里新建的对话也会自动开始存。' +
              '\n\n想停就用同一个菜单项「停止持续下载」。',
          );
        })
        .catch((error2) => Alert.alert('操作失败', describeError(error2)));
      return;
    }
    void actions
      .archiveDownloadProject(rows, project.name, mode, { full, projectKey: project.id })
      .then((result) => {
        // 列表页没有「提示条」，所以完成/取消用系统对话框说一声。
        const detail =
          '已完成 ' + result.done + '/' + result.total + ' 个对话' +
          (result.skipped > 0 ? '，跳过 ' + result.skipped : '') +
          (result.failed > 0 ? '，' + result.failed + ' 个失败' : '');
        if (result.cancelled) Alert.alert('已取消下载', detail);
        else if (result.failed > 0) Alert.alert('下载完成（有失败）', detail);
        else Alert.alert(
          full ? '已重新下载整个项目' : mode === 'follow' ? '持续下载已开启' : '下载完成',
          detail + (mode === 'follow' ? '\n之后这些对话有新内容会自动接上。' : ''),
        );
      })
      .catch((error2) => {
        Alert.alert('下载失败', describeError(error2));
      });
  }, [actions]);

  /** 项目级「停止持续下载」：把这个项目里还在跟随的对话都转回快照。 */
  const stopProjectFollow = useCallback((project: SessionProject) => {
    const ids = project.sessions
      .map((row) => row.sessionId)
      .filter((id) => archives[id]?.mode === 'follow');
    // 先取消这个项目的跟进标记，再把已有的跟随停掉（两件事都要做）。
    void actions
      .archiveSetProjectFollow(
        project.id,
        project.name,
        project.sessions.map((row) => ({ sessionId: row.sessionId, title: row.title ?? null, workspaceId: row.workspaceId ?? null, blank: row.blank === true })),
        false,
      )
      .then(() => {
        Alert.alert('已停止持续下载', '已停止 ' + ids.length + ' 个对话；档案保留，不再自动接新内容。');
      })
      .catch((error2) => {
        Alert.alert('操作失败', describeError(error2));
      });
  }, [actions, archives]);

  /** 整个项目整段重下（覆盖已有档案，带确认）。 */
  const redownloadProject = useCallback((project: SessionProject) => {
    Alert.alert(
      '重新下载整个项目？',
      '会把项目里已有档案的对话整段重下并覆盖（' + project.sessions.length + ' 个对话）。只是想补新内容的话用「下载整个项目的对话」就够了。',
      [
        { text: '取消', style: 'cancel' },
        { text: '重新下载', style: 'destructive', onPress: () => downloadProject(project, 'snapshot', true) },
      ],
    );
  }, [downloadProject]);

  const deleteProjectArchives = useCallback((project: SessionProject) => {
    const ids = project.sessions.map((row) => row.sessionId).filter((id) => archives[id] !== undefined);
    if (ids.length === 0) return;
    Alert.alert(
      '删除这个项目的离线档案？',
      '会删掉 ' + ids.length + ' 个对话的离线档案，断网后就看不到它们了（电脑上的记录不受影响）。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '删除',
          style: 'destructive',
          onPress: () => {
            void actions.archiveDeleteMany(ids).catch((error2) => {
              Alert.alert('删除失败', describeError(error2));
            });
          },
        },
      ],
    );
  }, [actions, archives]);

  return (
    <ScreenFrame>
      <ScreenTitle
        title={hostName}
        left={
          // 用户 2026-12-12 选的 B：鲸鱼放在和「设置」返回键同一列的 40dp 槽里，
          // 于是图标中心 = 标题+副标题两行的整体中心，两页左边那一列对齐（文字 68dp）。
          <View className="h-10 w-10 items-center justify-center">
            <WhaleIcon size={34} color={typeof primaryColor === 'string' ? primaryColor : undefined} />
          </View>
        }
        subtitle={projects.length > 0 ? projects.length + ' 个项目，' + mainSessionCount + ' 个对话' : '展开项目，继续对话'}
        right={
          <Button
            size="icon"
            variant="ghost"
            icon={({ color }) => <SettingsIcon size={24} color={color} />}
            style={{ width: 48, height: 48 }}
            hitSlop={0}
            accessibilityLabel="打开设置"
            onPress={() => router.push('/settings')}
          />
        }
      />

      <View className="flex-row items-center px-4 pb-4">
        <ConnectionBadge
          status={connection.status}
          hostName={hostName}
        />
      </View>

      {connection.needsPairing ? (
        <View className="px-4 pb-3">
          <ErrorBanner
            message={connection.error ?? '认证已失效，请重新配对'}
            retryLabel="去配对"
            onRetry={() => router.replace({ pathname: '/', params: { add: '1' } })}
          />
        </View>
      ) : null}

      {/* Opened from the offline cache: the list is last-known, the host is off or
          unreachable. Kept to one short line — a longer sentence was truncated. */}
      {offlineSince !== undefined ? (
        <View className="px-4 pb-3">
          <ConnectionBanner
            status={connection.status === 'connected' ? 'connecting' : connection.status}
            label={'离线 · 上次同步 ' + formatRelativeTime(offlineSince)}
            onRetry={() => void actions.restore()}
          />
        </View>
      ) : null}

      {/* Connected but the stream is down, or a launch that has not settled yet. */}
      {offlineSince === undefined && connection.status !== 'connected' && !connection.needsPairing ? (
        <View className="px-4 pb-3">
          <ConnectionBanner
            status={connection.status}
            onRetry={() => void actions.restore()}
          />
        </View>
      ) : null}

      {/* 列表自身的错误只在「连着的时候」才值得单独说一句：断网时上面的连接横幅
          已经说明了，再摞一个红条只会在每次自动重试时反复闪（用户反馈的问题）。
          「重试」也先清掉旧错误，否则点完还是那条。 */}
      {error !== undefined && connected ? (
        <View className="px-4 pb-3">
          <ErrorBanner
            message={error}
            onRetry={() => {
              setCreateError(undefined);
              actions.clearError();
              void actions.refreshSessions();
            }}
            onDismiss={() => {
              setCreateError(undefined);
              // sessionsError 以前只能被下一次成功刷新清掉，所以点「关」没反应。
              actions.clearError();
            }}
          />
        </View>
      ) : null}

      <FlatList
        data={projects}
        className="flex-1"
        extraData={expanded}
        keyExtractor={(item) => item.id}
        contentContainerClassName="px-4 pb-4"
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={sessionsLoading && projects.length > 0}
            onRefresh={() => void actions.refreshSessions()}
            tintColor={typeof primaryColor === 'string' ? primaryColor : undefined}
            colors={typeof primaryColor === 'string' ? [primaryColor] : undefined}
            progressBackgroundColor={typeof surfaceColor === 'string' ? surfaceColor : undefined}
          />
        }
        ItemSeparatorComponent={() => <View className="h-3" />}
        ListEmptyComponent={
          showEmpty ? (
            connected ? (
              <EmptyState
                icon={<ChatIcon size={24} color={typeof primaryColor === 'string' ? primaryColor : undefined} />}
                title="还没有会话"
                description="在电脑上打开一个项目，或在这里直接新建一个会话。"
                action={<AppButton onPress={() => void createSession()}>新建会话</AppButton>}
              />
            ) : (
              <EmptyState
                icon={
                  <WarningIcon
                    size={24}
                    color={typeof destructiveColor === 'string' ? destructiveColor : undefined}
                  />
                }
                title="尚未连接 Host"
                description="先扫描电脑上的配对二维码，或手动输入地址与配对码。"
                action={
                  <View className="gap-2">
                    {hosts.length > 0 ? (
                      <AppButton onPress={() => void actions.restore()}>选择电脑</AppButton>
                    ) : null}
                    <AppButton variant="outline" onPress={() => router.replace({ pathname: '/', params: { add: '1' } })}>去配对</AppButton>
                  </View>
                }
              />
            )
          ) : sessionsLoading ? (
            <SkeletonGroup className="gap-3">
              {[0, 1, 2, 3].map((key) => (
                <View key={key} className="gap-3 rounded-2xl border border-border p-4">
                  <SkeletonBlock className="h-5 w-1/2" />
                  <SkeletonBlock className="h-3 w-4/5" />
                  <SkeletonBlock className="h-3 w-1/3" />
                </View>
              ))}
            </SkeletonGroup>
          ) : undefined
        }
        renderItem={({ item }) => {
          // 这个项目里已经下载的部分：条数、总大小、以及「有几条电脑上又更新了」。
          const archived = item.sessions
            .map((row) => archives[row.sessionId])
            .filter((entry): entry is ArchiveEntry => entry !== undefined);
          const archivedBytes = archived.reduce((sum, entry) => sum + entry.bytes, 0);
          const staleCount = item.sessions.filter(
            (row) => archiveBehind[row.sessionId] === true || isArchiveStale(archives[row.sessionId], row.updatedAt),
          ).length;
          // 有任一条在「持续下载」中，菜单就把那一项变成「停止持续下载」（和对话里一致）。
          const followingCount = item.sessions.filter((row) => archives[row.sessionId]?.mode === 'follow').length;
          // 项目本身是不是「持续下载中」（新会话也会自动存）。
          const projectFollowing = followProjects[item.id] === true;
          // 项目里还有几条对话留着草稿：折叠状态下也要看得出来。
          const draftCount = item.sessions.filter((row) => draftIds[row.sessionId] === true).length;
          // 真实项目用自己的 workspace/cwd；未分组这类伪项目只在没有真实项目时才给入口。
          const createTarget = projectCreateTarget(item);
          const canCreate = connected && projectCanCreate(item, hasRealProject);
          return (
          <View className="overflow-hidden rounded-2xl border border-border bg-surface">
            <View className="gap-2 p-4">
              <View className="flex-row items-center gap-2">
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={'项目 ' + item.name + '，' + item.sessions.length + ' 个对话'}
                  accessibilityState={{ expanded: expanded.has(item.id) }}
                  onPress={() => setExpanded((current) => {
                    const next = new Set(current);
                    if (next.has(item.id)) next.delete(item.id);
                    else next.add(item.id);
                    return next;
                  })}
                  className="min-w-0 flex-1 flex-row items-center gap-3 active:opacity-80"
                >
                  {expanded.has(item.id) ? <FolderOpenIcon size={20} /> : <FolderIcon size={20} />}
                  <Text className="flex-1 text-base font-semibold text-foreground" numberOfLines={1}>{item.name}</Text>
                  {item.sessions.some((row) => pendingBySession.has(row.sessionId))
                    ? pendingPill('待你回答')
                    : item.sessions.some((row) => row.running) ? runningPill() : null}
                  {draftCount > 0 ? draftPill(draftCount) : null}
                  {expanded.has(item.id)
                    ? <ChevronUpIcon size={18} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
                    : <ChevronRightIcon size={16} color={typeof mutedColor === 'string' ? mutedColor : undefined} />}
                </Pressable>
                <Menu>
                  <MenuTrigger accessibilityLabel={'项目 ' + item.name + ' 的更多操作'}>
                    <View className="size-9 items-center justify-center rounded-full active:bg-background">
                      <MoreDots />
                    </View>
                  </MenuTrigger>
                  <MenuContent align="end" width={280}>
                    <MenuLabel>
                      {'离线档案 · ' + archived.length + '/' + item.sessions.length + ' 个对话' +
                        (archivedBytes > 0 ? ' · ' + formatArchiveBytes(archivedBytes) : '') +
                        (staleCount > 0 ? ' · ' + staleCount + ' 个有新内容' : '')}
                    </MenuLabel>
                    <MenuItem
                      disabled={!connected || (archiveJob !== undefined && archiveJob.kind === 'project')}
                      onSelect={() => downloadProject(item)}
                    >
                      下载整个项目的对话
                    </MenuItem>
                    <MenuItem
                      disabled={!connected || (archiveJob !== undefined && archiveJob.kind === 'project')}
                      onSelect={() => redownloadProject(item)}
                    >
                      重新下载整个项目
                    </MenuItem>
                    {/* 和对话里一样：持续下载 ⇄ 停止持续下载 是同一个位置的两态。 */}
                    {projectFollowing || followingCount > 0 ? (
                      <MenuItem onSelect={() => stopProjectFollow(item)}>停止持续下载</MenuItem>
                    ) : (
                      <MenuItem
                        disabled={!connected || (archiveJob !== undefined && archiveJob.kind === 'project')}
                        onSelect={() => downloadProject(item, 'follow')}
                      >
                        持续下载整个项目
                      </MenuItem>
                    )}
                    <MenuItem
                      disabled={!item.sessions.some((row) => archives[row.sessionId] !== undefined)}
                      onSelect={() => deleteProjectArchives(item)}
                    >
                      删除这个项目的离线档案
                    </MenuItem>
                    {createTarget !== undefined ? (
                      <>
                        <MenuSeparator />
                        <MenuItem disabled={!connected} onSelect={() => void createSession(createTarget)}>
                          在此项目新建对话
                        </MenuItem>
                      </>
                    ) : null}
                  </MenuContent>
                </Menu>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={'展开或收起项目 ' + item.name}
                accessibilityState={{ expanded: expanded.has(item.id) }}
                onPress={() => setExpanded((current) => {
                  const next = new Set(current);
                  if (next.has(item.id)) next.delete(item.id);
                  else next.add(item.id);
                  return next;
                })}
                className="gap-2 active:opacity-80"
              >
                <Text className="text-xs leading-[18px] text-muted" numberOfLines={2}>{item.cwd ?? '未指定工作目录'}</Text>
                <Text className="text-xs leading-4 text-muted">
                  {item.sessions.length + ' 个对话'}
                  {archivedBytes > 0 ? ' · 已下载 ' + formatArchiveBytes(archivedBytes) : ''}
                  {staleCount > 0 ? ' · ' + staleCount + ' 个有新内容' : ''}
                </Text>
              </Pressable>
            </View>
            {expanded.has(item.id) ? (
              // No fill of its own: the card already paints one, and stacking two
              // translucent surfaces over the wallpaper made every conversation
              // look whiter than the folder it belongs to.
              <View className="border-t border-border">
                {/* 新建对话：还在文件夹里面，但提到展开后的最上面 —— 以前在列表最底部，
                    对话一多就得滚到底才看得见。样式和原来一样：整行宽、文字按钮。 */}
                {canCreate ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={'在项目 ' + item.name + ' 中新建对话'}
                    onPress={() => void createSession(createTarget)}
                    className="min-h-12 flex-row items-center justify-center gap-2 border-b border-border px-4 py-3 active:bg-surface"
                  >
                    <Text className="text-sm font-medium text-primary">新建对话</Text>
                  </Pressable>
                ) : null}
                {item.sessions.map((row) => {
                  const pendingKind = pendingBySession.get(row.sessionId);
                  const entry = archives[row.sessionId];
                  const stale = archiveBehind[row.sessionId] === true || isArchiveStale(entry, row.updatedAt);
                  return (
                    <Pressable key={row.sessionId} accessibilityRole="button" accessibilityLabel={'打开对话 ' + (row.title || '未命名对话')}
                      accessibilityHint={pendingKind ? '这个对话正在等你在手机上回答' : '长按可归档'}
                      onPress={() => openSession(row)} onLongPress={() => archiveSession(row)} delayLongPress={400}
                      className="min-h-16 flex-row items-center gap-3 border-b border-border px-4 py-3 active:bg-surface">
                      <ChatIcon size={16} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
                      <View className="flex-1 gap-1">
                        <Text className="text-sm font-medium leading-5 text-foreground" numberOfLines={2}>{row.title?.trim() || '未命名对话'}</Text>
                        {/* 时间 + 角标放在**第二行**、可换行：以前角标和标题挤在同一行，
                            三个角标（待你回答 + 已下载 · 17.1 MB + 运行中）会把标题压成
                            一两个字、时间被压成竖排（用户 2026-12-10：「提示太多的会挤掉
                            前面的对话名，能不能把提示过多的时候改成两行」）。没有角标时
                            这一行就只有时间，和以前一模一样。 */}
                        <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
                          <Text className="text-xs leading-4 text-muted">{formatRelativeTime(row.updatedAt)}</Text>
                          {pendingKind ? pendingPill(PENDING_LABELS[pendingKind]) : null}
                          {draftIds[row.sessionId] ? draftPill() : null}
                          {entry !== undefined ? archivePill(archiveBadgeLabel(entry, stale), stale) : null}
                          {row.running ? runningPill() : null}
                        </View>
                      </View>
                      <ChevronRightIcon size={14} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
          </View>
          );
        }}
      />

      <ArchiveProjectProgress job={archiveJob} onCancel={() => actions.archiveCancel()} />

      <HostChooserSheet
        hosts={hostChooser ?? []}
        onPick={(id) => {
          void actions.switchHost(id).catch((cause) => {
            Alert.alert('连接失败', describeError(cause));
          });
        }}
        onClose={() => actions.dismissHostChooser()}
      />

    </ScreenFrame>
  );
}
