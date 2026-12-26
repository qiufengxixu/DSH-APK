/**
 * Settings screen: host identity, paired devices (protocol 3.11), and the
 * disconnect / re-pair actions required by protocol 6.7.
 */

import { router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, BackHandler, Linking, Platform, Pressable, ScrollView, View } from 'react-native';
import { Alert } from '../lib/app-alert';
import { Text } from '../primitives/text';
import { useResolveClassNames } from 'uniwind';

import { VoiceSettings } from '../components/chat/voice-settings';
import { AppearanceSettings } from '../components/appearance/appearance-settings';
import { DownloadSettingsSection } from '../components/chat/download-settings';
import { DownloadHistorySection } from '../components/chat/download-history';
import { Button } from '../components/button';
import { AppButton } from '../components/common/app-button';
import { ConnectionBadge } from '../components/common/connection-badge';
import { ErrorBanner } from '../components/common/error-banner';
import { BackIcon, ChevronRightIcon, PowerIcon, RefreshIcon, ScanIcon, ShareIcon } from '../components/common/icons';
import { ScreenFrame, ScreenTitle, SectionCard } from '../components/common/screen';
import { HostRenameSheet } from '../components/common/host-rename-sheet';
import { AppUpdateSetting } from '../components/common/app-update-setting';
import { FeedbackSheet } from '../components/common/feedback-sheet';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '../components/menu';
import { appVersion } from '../lib/config';
import { describeError } from '../lib/errors';
import { buildFeedbackDiagnostics } from '../lib/feedback';
import { formatPlatform } from '../lib/format';
import { hostDisplayName, type HostSummary } from '../lib/hosts';
import { accountHint, accountRows } from '../lib/account';
import { panelStatusRows } from '../lib/panel';
import { workbuddyCheckedAtLabel } from '../lib/workbuddy';
import { loadWorkBuddyCheck } from '../lib/workbuddy-cache';
import { LinkAddressList } from '../components/common/link-address-list';
import { LinePrefsSheet } from '../components/common/line-prefs-sheet';
import { isDefaultLinePrefs, linePrefsLabel, originKindForLine } from '../lib/line-prefs';
import { publicLineName } from '../lib/link-label';
import { useRemoteStore } from '../lib/store';
import { PROTOCOL_VERSION, type WorkBuddyCheck } from '../lib/types';

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <View className="flex-row items-start justify-between gap-4 py-1.5">
      <Text className="text-sm text-muted">{label}</Text>
      <Text className="flex-shrink text-right text-sm text-foreground" numberOfLines={2}>
        {value}
      </Text>
    </View>
  );
}

/**
 * Group heading for the settings page.
 *
 * The page used to be nine cards that all shouted with their own header; five
 * quiet group labels plus untitled cards read much faster on a phone.
 */
function GroupLabel({ text }: { text: string }) {
  return (
    <Text className="mt-3 px-1 text-[11px] font-medium tracking-widest text-muted">{text}</Text>
  );
}

/** 电脑行右侧的三个点。 */
function MoreDots() {
  return (
    <View className="flex-row items-center gap-[3px]">
      <View className="size-1 rounded-full bg-muted" />
      <View className="size-1 rounded-full bg-muted" />
      <View className="size-1 rounded-full bg-muted" />
    </View>
  );
}

export default function SettingsScreen() {
  const connection = useRemoteStore((state) => state.connection);
  const hosts = useRemoteStore((state) => state.hosts);
  const hostScope = useRemoteStore((state) => state.hostScope);
  const host = useRemoteStore((state) => state.host);
  const panel = useRemoteStore((state) => state.panel);
  const link = useRemoteStore((state) => state.link);
  const account = useRemoteStore((state) => state.account);
  const actions = useRemoteStore((state) => state.actions);
  const linePrefs = useRemoteStore((state) => state.linePrefs);
  const linePrefsSaved = useRemoteStore((state) => state.linePrefsSaved);
  // 公网这一类的具体名字（樱花 frp / Cloudflare 隧道 / …），认不出来才是「公网」。
  const publicName = publicLineName(host?.publicUrl);
  // 反馈用的环境信息：只有版本号、手机系统/机型和连接方式（不含 token / 配对码 / 地址）。
  const androidConstants = Platform.OS === 'android'
    ? (Platform.constants as { Brand?: string; Model?: string })
    : undefined;
  const feedbackDiagnostics = buildFeedbackDiagnostics({
    appVersion: appVersion(),
    pluginVersion: host?.pluginVersion,
    dshVersion: host?.dshVersion,
    androidVersion: Platform.OS === 'android' ? Platform.Version : undefined,
    deviceBrand: androidConstants?.Brand,
    deviceModel: androidConstants?.Model,
    linkVia: link?.via,
    publicLine: publicName,
  });

  const { color: mutedColor } = useResolveClassNames('text-muted');

  /** The stack header is hidden app-wide, so this screen draws its own back. */
  const goBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/sessions');
  }, []);

  /**
   * Two-step confirmation for anything destructive.
   *
   * A settings list is easy to hit by accident while scrolling, and one of these
   * buttons deletes the only copy of the device token (re-pairing is the only way
   * back). The first dialog names the consequence, the second one is the actual
   * go/no-go, so a stray tap cannot reach the action.
   */
  const confirmDanger = useCallback((options: {
    title: string;
    message: string;
    confirmLabel: string;
    finalTitle: string;
    finalMessage: string;
    onConfirm: () => void;
  }) => {
    Alert.alert(options.title, options.message, [
      { text: '取消', style: 'cancel' },
      {
        text: options.confirmLabel,
        style: 'destructive',
        onPress: () => {
          Alert.alert(options.finalTitle, options.finalMessage, [
            { text: '取消', style: 'cancel' },
            { text: '确定', style: 'destructive', onPress: options.onConfirm },
          ]);
        },
      },
    ]);
  }, []);

  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [linesOpen, setLinesOpen] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [shuttingDown, setShuttingDown] = useState(false);
  const [rebooting, setRebooting] = useState(false);
  const [renameTarget, setRenameTarget] = useState<HostSummary | undefined>();
  const restartDropSeen = useRef(false);
  const restartTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // 上次检测的结果存在本机（只存结果，不存密码）；卡片上只用来显示检测时间。
  const [lastCheck, setLastCheck] = useState<WorkBuddyCheck | undefined>();

  useFocusEffect(useCallback(() => {
    let refreshing = false;
    const refreshMetadata = async () => {
      if (refreshing || AppState.currentState !== 'active' ||
          useRemoteStore.getState().connection.status !== 'connected') return;
      refreshing = true;
      try {
        await Promise.all([
          actions.refreshHost(),
          actions.refreshPanel(),
          actions.refreshLink(),
          actions.refreshAccount(),
        ]);
      } finally {
        refreshing = false;
      }
    };
    void refreshMetadata();
    // 每台电脑是否在线（点进来时探一次；不用每 15 秒都探）。
    void actions.refreshHosts();
    void loadWorkBuddyCheck(hostScope).then(setLastCheck);
    const timer = setInterval(() => void refreshMetadata(), 15000);
    return () => clearInterval(timer);
  }, [actions, hostScope]));

  /**
   * Android "quit": kills the app process, unlike 断开连接 (which keeps the app
   * running and only forgets the token). Asked first because a running turn keeps
   * going on the host either way, but the phone stops hearing about it.
   */
  const quitApp = useCallback(() => {
    confirmDanger({
      title: '退出应用',
      message: '后台连接会断开，电脑上的会话不受影响。',
      confirmLabel: '退出',
      finalTitle: '再确认一次',
      finalMessage: '现在退出 DSH Remote 吗？',
      onConfirm: () => BackHandler.exitApp(),
    });
  }, [confirmDanger]);

  const disconnect = useCallback(() => {
    confirmDanger({
      title: '断开连接',
      message: '会移除当前这台电脑（清掉它的设备 token），其他电脑保留。',
      confirmLabel: '断开连接',
      finalTitle: '再确认一次',
      finalMessage: '断开后这台电脑必须重新扫二维码才能连回来，确定吗？',
      onConfirm: () => {
        void (async () => {
          await actions.disconnect();
          // 还有别的电脑就直接回到主页（store 已经切过去了）。
          router.replace(useRemoteStore.getState().hosts.length > 0 ? '/sessions' : '/');
        })();
      },
    });
  }, [actions, confirmDanger]);

  const rePair = useCallback(() => {
    confirmDanger({
      title: '重新配对',
      message: '会把这台手机的配对清掉，回到扫二维码的页面。',
      confirmLabel: '重新配对',
      finalTitle: '再确认一次',
      finalMessage: '清掉后必须重新扫电脑上的二维码才能用，确定吗？',
      onConfirm: () => {
        void (async () => {
          await actions.disconnect();
          // 清掉当前这台后直接进配对表单，不用再走一次自动恢复。
          router.replace({ pathname: '/', params: { add: '1' } });
        })();
      },
    });
  }, [actions, confirmDanger]);

  const refresh = useCallback(async () => {
    setBusy(true);
    setError(undefined);
    try {
      await actions.refreshHost();
      await actions.refreshHosts();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  }, [actions]);

  const switchToHost = useCallback(async (target: HostSummary) => {
    if (target.isActive && connection.status === 'connected') return;
    setBusy(true);
    setError(undefined);
    try {
      await actions.switchHost(target.id);
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  }, [actions, connection.status]);

  const toggleDefaultHost = useCallback(async (target: HostSummary) => {
    setError(undefined);
    try {
      await actions.setDefaultHost(target.isDefault ? null : target.id);
    } catch (cause) {
      setError(describeError(cause));
    }
  }, [actions]);

  const removeHost = useCallback((target: HostSummary) => {
    const name = hostDisplayName(target);
    Alert.alert(
      '移除电脑',
      '确定从这台手机移除「' + name + '」吗？' +
        (target.isActive ? '\n当前连接会断开。' : '') +
        '\n只删掉这台手机上的配对，电脑端不受影响。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '移除',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              setBusy(true);
              setError(undefined);
              try {
                await actions.removeHost(target.id);
                if (useRemoteStore.getState().hosts.length === 0) router.replace('/');
              } catch (cause) {
                setError(describeError(cause));
              } finally {
                setBusy(false);
              }
            })();
          },
        },
      ],
    );
  }, [actions]);

  const applyRename = (alias: string) => {
    const target = renameTarget;
    if (target === undefined) return;
    setRenameTarget(undefined);
    setError(undefined);
    void actions.renameHost(target.id, alias.trim().length > 0 ? alias.trim() : null).catch((cause) => {
      setError(describeError(cause));
    });
  };

  // Host-local dashboard proxied by the plugin as /v1/panel/<token>. It opens in
  // the system browser: the page needs a real browser engine (and its own panel
  // login), and the app has no WebView module.
  const openPanel = useCallback(async () => {
    const url = actions.panelUrl();
    if (!url) {
      setError('还没有连接到电脑，无法打开看板。');
      return;
    }
    try {
      await Linking.openURL(url);
    } catch {
      setError('没有可用的浏览器能打开这个地址。');
    }
  }, [actions]);

  const protocol = host?.protocol;
  const protocolMismatch = typeof protocol === 'number' && protocol !== PROTOCOL_VERSION;
  const canAct = connection.status === 'connected';
  const restartSupported = host?.capabilities?.restart === true;
  const shutdownSupported = host?.capabilities?.shutdown === true;
  const rebootSupported = host?.capabilities?.reboot === true;
  const panelSupported = host?.capabilities?.panels === true;
  // A plugin older than 0.3.16 has no /v1/account; showing an empty card would
  // read as "still loading" forever, so it appears only once the host offers it.
  const accountSupported = host?.capabilities?.account === true;
  const panelRows = panelStatusRows(panel);
  // A new plugin advertises this even while wb-proxy is down, so the card can
  // stay put and offer the entry point instead of vanishing.
  const workbuddySupported = host?.capabilities?.workbuddy === true;

  useEffect(() => {
    if (!restarting) return;
    if (connection.status !== 'connected') restartDropSeen.current = true;
    if (restartDropSeen.current && connection.status === 'connected') {
      restartDropSeen.current = false;
      if (restartTimer.current) {
        clearTimeout(restartTimer.current);
        restartTimer.current = undefined;
      }
      setRestarting(false);
    }
  }, [connection.status, restarting]);

  useEffect(() => () => {
    if (restartTimer.current) clearTimeout(restartTimer.current);
  }, []);

  const restartHost = useCallback(() => {
    if (restarting || !canAct) return;
    Alert.alert('重启 DSH', '电脑端的 DSH 会立刻关闭并重新启动，正在运行的任务会中断。', [
      { text: '取消', style: 'cancel' },
      {
        text: '重启',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            setRestarting(true);
            restartDropSeen.current = false;
            try {
              await actions.restartHost();
              if (restartTimer.current) clearTimeout(restartTimer.current);
              restartTimer.current = setTimeout(() => {
                restartTimer.current = undefined;
                setRestarting(false);
              }, 30000);
            } catch (cause) {
              setRestarting(false);
              setError(describeError(cause));
            }
          })();
        },
      },
    ]);
  }, [actions, canAct, restarting]);

  const shutdownComputer = useCallback(() => {
    if (shuttingDown || !canAct) return;
    Alert.alert('关闭电脑', '电脑会立刻关机，正在运行的任务会中断。', [
      { text: '取消', style: 'cancel' },
      {
        text: '关机',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            setShuttingDown(true);
            try {
              await actions.shutdownHost();
            } catch (cause) {
              setShuttingDown(false);
              setError(describeError(cause));
            }
          })();
        },
      },
    ]);
  }, [actions, canAct, shuttingDown]);

  const rebootComputer = useCallback(() => {
    if (rebooting || !canAct) return;
    Alert.alert('重启电脑', '电脑会立刻重启，正在运行的任务会中断。', [
      { text: '取消', style: 'cancel' },
      {
        text: '重启',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            setRebooting(true);
            try {
              await actions.rebootHost();
            } catch (cause) {
              setRebooting(false);
              setError(describeError(cause));
            }
          })();
        },
      },
    ]);
  }, [actions, canAct, rebooting]);

  return (
    <ScreenFrame>
      <ScreenTitle
        title="设置"
        subtitle="连接、设备与版本信息"
        left={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="返回上一级"
            hitSlop={8}
            onPress={goBack}
            className="h-10 w-10 items-center justify-center rounded-full active:opacity-60"
          >
            <BackIcon size={24} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
          </Pressable>
        }
      />

      <ScrollView contentContainerClassName="gap-3 px-5 pb-10" showsVerticalScrollIndicator={false}>
        {connection.needsPairing ? (
          <ErrorBanner
            message={connection.error ?? '认证已失效，请重新配对'}
            retryLabel="去配对"
            onRetry={() => router.replace({ pathname: '/', params: { add: '1' } })}
            onDismiss={() => actions.clearError()}
          />
        ) : null}

        {error ? <ErrorBanner message={error} onDismiss={() => setError(undefined)} /> : null}

        <View className="flex-row items-center justify-between">
          <ConnectionBadge status={connection.status} hostName={host?.name ?? connection.baseUrl} />
          <Button
            size="sm"
            variant="ghost"
            startIcon={RefreshIcon}
            disabled={busy || !canAct}
            onPress={() => void refresh()}
          >
            刷新
          </Button>
        </View>

        <GroupLabel text="连接" />
        <SectionCard
          footer={
            <View className="w-full flex-row items-center justify-between gap-3">
              <Text className="flex-1 text-[11px] leading-4 text-muted">
                {'按顺序自动选：' + linePrefsLabel(linePrefs, publicName) +
                  (linePrefsSaved ? '（已保存）' : isDefaultLinePrefs(linePrefs) ? '' : '（仅本次）')}
              </Text>
              {/* 用无内边距的 Pressable（而不是 Button）：Button 自带 px-3，
                  文字会比右边的「（113 ms）」「重新探测」向内缩 12pt，看起来不齐。 */}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="自定义线路顺序"
                hitSlop={8}
                onPress={() => setLinesOpen(true)}
                className="active:opacity-60"
              >
                <Text className="text-[11px] text-muted">自定义</Text>
              </Pressable>
            </View>
          }
        >
          {/* 线路 + 每个地址：探测结果（括号）直接跟在地址后面，右边对齐。
              （用户 2026-12-05：不要单独的「地址探测」块。） */}
          <LinkAddressList
            input={{
              baseUrl: connection.baseUrl,
              altBaseUrl: connection.altBaseUrl,
              // 断网时也要把电脑**上次上报**的地址列出来（含 Tailscale）：
              // 否则电脑一关，Tailscale 那行就从卡片上消失了（2026-12-05 反馈）。
              origins: [
                ...(connection.origins ?? []),
                ...(host?.lanUrls ?? []),
                ...(host?.tailscaleUrl ? [host.tailscaleUrl] : []),
                ...(host?.publicUrl ? [host.publicUrl] : []),
              ],
              originMs: connection.originMs,
              link,
              status: connection.status,
              error: connection.error,
            }}
            kindOrder={linePrefs.order.map(originKindForLine)}
          />
        </SectionCard>

        {/* 多电脑：每台电脑一行，点一下切过去；菜单里设默认 / 改名 / 移除。 */}
        <SectionCard
          title={'已配对设备（' + hosts.length + '）'}
          footer={
            <View className="flex-row gap-2">
              <AppButton
                size="sm"
                variant="secondary"
                startIcon={ScanIcon}
                disabled={busy}
                onPress={() => router.push({ pathname: '/', params: { add: '1' } })}
                className="flex-1"
              >
                添加电脑
              </AppButton>
              <AppButton
                size="sm"
                variant="secondary"
                startIcon={RefreshIcon}
                disabled={busy}
                onPress={() => void actions.refreshHosts()}
                className="flex-1"
              >
                刷新在线
              </AppButton>
            </View>
          }
        >
          {hosts.length === 0 ? (
            <Text className="py-2 text-sm text-muted">还没有配对的电脑</Text>
          ) : (
            <View>
              {hosts.map((item) => (
                <View
                  key={item.id}
                  className="flex-row items-center gap-3 border-b border-border py-2 last:border-b-0"
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={'连接到 ' + hostDisplayName(item)}
                    accessibilityState={{ selected: item.isActive }}
                    disabled={busy}
                    onPress={() => void switchToHost(item)}
                    className="min-w-0 flex-1 gap-1 active:opacity-70"
                  >
                    <View className="flex-row items-center gap-2">
                      <View className={'h-2 w-2 rounded-full ' + (item.online ? 'bg-success' : 'bg-muted')} />
                      <Text className="flex-1 text-sm font-medium text-foreground" numberOfLines={1}>
                        {hostDisplayName(item)}
                      </Text>
                    </View>
                    <View className="flex-row flex-wrap items-center gap-x-2 gap-y-1">
                      <Text className="text-[11px] leading-4 text-muted" numberOfLines={1}>
                        {item.baseUrl}
                      </Text>
                      {item.isActive ? (
                        <View className="rounded-full bg-primary/15 px-2 py-0.5">
                          <Text className="text-[10px] font-medium text-primary">当前</Text>
                        </View>
                      ) : null}
                      {item.isDefault ? (
                        <View className="rounded-full border border-border px-2 py-0.5">
                          <Text className="text-[10px] font-medium text-muted">默认</Text>
                        </View>
                      ) : null}
                    </View>
                  </Pressable>
                  <Menu>
                    <MenuTrigger accessibilityLabel={hostDisplayName(item) + ' 的更多操作'}>
                      <View className="size-9 items-center justify-center rounded-full active:bg-background">
                        <MoreDots />
                      </View>
                    </MenuTrigger>
                    <MenuContent align="end" width={220}>
                      <MenuItem
                        disabled={busy || (item.isActive && connection.status === 'connected')}
                        onSelect={() => void switchToHost(item)}
                      >
                        连接
                      </MenuItem>
                      <MenuItem disabled={busy} onSelect={() => void toggleDefaultHost(item)}>
                        {item.isDefault ? '取消默认' : '设为默认'}
                      </MenuItem>
                      <MenuItem disabled={busy} onSelect={() => setRenameTarget(item)}>
                        重命名
                      </MenuItem>
                      <MenuItem disabled={busy} onSelect={() => removeHost(item)}>
                        移除这台电脑
                      </MenuItem>
                    </MenuContent>
                  </Menu>
                </View>
              ))}
            </View>
          )}
        </SectionCard>

        {/* The host block: four rows instead of seven, so the page reads as five
            groups instead of nine equally loud cards. */}
        <SectionCard title="这台电脑">
          <InfoRow
            label="名称 · 平台"
            value={(host?.name ?? '—') + ' · ' + formatPlatform(host?.platform)}
          />
          <InfoRow
            label="DSH · 插件"
            value={(host?.dshVersion ?? '—') + ' · ' + (host?.pluginVersion ?? '—')}
          />
          <InfoRow
            label="协议 · App"
            value={'v' + (typeof protocol === 'number' ? protocol : PROTOCOL_VERSION) + (protocolMismatch ? '（不兼容）' : '') + ' · ' + appVersion()}
          />
          <InfoRow label="默认目录" value={host?.defaultCwd ?? '—'} />
        </SectionCard>

        {protocolMismatch ? (
          <ErrorBanner message={'Host 协议版本为 v' + protocol + '，App 只支持 v' + PROTOCOL_VERSION + '，请升级其中一端。'} />
        ) : null}

        <GroupLabel text="账户" />
        {/* Two account sources side by side: the DeepSeek account this DSH is
            signed in with, and (if the host runs one) its local dashboard. */}
        {accountSupported ? (
        <SectionCard
          footer={<Text className="text-[11px] leading-4 text-muted">{accountHint(account)}</Text>}
        >
          {accountRows(account).map((row) => (
            <InfoRow key={row.label} label={row.label} value={row.value} />
          ))}
        </SectionCard>
        ) : null}

        {/* The panel proxy advertises `panels` when the dashboard answers; the
            check capability stays advertised even while it is down, so the card
            can explain the failure instead of disappearing. */}
        {panelSupported || workbuddySupported ? (
        <SectionCard
          title="WorkBuddy 看板"
          titleClassName=""
          footer={
            <Text className="text-[11px] text-muted">
              {workbuddySupported
                ? lastCheck
                  ? '上次检测 ' + workbuddyCheckedAtLabel(lastCheck)
                  : '电脑端看板与网关检测。'
                : '电脑端看板，用浏览器打开。'}
            </Text>
          }
        >
          {panelRows.length > 0 ? (
            <View>
              {panelRows.map((row) => (
                <InfoRow key={row.label} label={row.label} value={row.value} />
              ))}
            </View>
          ) : (
            <Text className="text-[11px] text-muted">
              {panelSupported ? '账号额度、用量统计与请求日志' : '看板暂时没有响应。'}
            </Text>
          )}
          {workbuddySupported ? (
            <View className="mt-3 flex-row gap-2">
              <View className="flex-1">
                <AppButton
                  size="sm"
                  variant="secondary"
                  startIcon={ShareIcon}
                  disabled={!canAct || !panelSupported}
                  onPress={() => void openPanel()}
                >
                  打开看板
                </AppButton>
              </View>
              <View className="flex-1">
                <AppButton
                  size="sm"
                  variant="secondary"
                  endIcon={ChevronRightIcon}
                  onPress={() => router.push('/workbuddy-check')}
                >
                  网关检测
                </AppButton>
              </View>
            </View>
          ) : (
            <View className="mt-3">
              <AppButton
                size="sm"
                variant="secondary"
                startIcon={ShareIcon}
                disabled={!canAct || !panelSupported}
                onPress={() => void openPanel()}
              >
                打开看板
              </AppButton>
            </View>
          )}
        </SectionCard>
        ) : null}

        {/* 樱花 frp 用它的免费档跑公网入口时，每天签到能领到额外流量。
            放在「WorkBuddy 看板」下面：两个都是"账号/额度"类的小卡片，挨着更好找。
            这里只开浏览器、不代管账号：签到页要登录，参数在官网上。 */}
        <SectionCard
          title="樱花 frp"
          footer={
            <Text className="text-[11px] leading-4 text-muted">
              签到领流量。免费档 5 GiB/月、10 Mibps。
            </Text>
          }
        >
          <Text className="text-sm font-medium text-foreground">每日签到领流量</Text>
          <Text className="mt-0.5 text-[11px] text-muted">浏览器打开，需登录樱花账号。</Text>
          <View className="mt-3">
            <AppButton
              size="sm"
              variant="secondary"
              startIcon={ShareIcon}
              onPress={() => void Linking.openURL('https://www.natfrp.com/user/')}
            >
              打开签到页
            </AppButton>
          </View>
        </SectionCard>

        <GroupLabel text="文件" />
        <DownloadSettingsSection />
        <DownloadHistorySection />

        <GroupLabel text="其他" />
        <VoiceSettings />
        <AppearanceSettings />

        <SectionCard title="连接操作">
          <View className="gap-2 py-1">
            <View className="flex-row gap-2">
              <View className="flex-1">
                <AppButton
                  size="md"
                  variant="secondary"
                  startIcon={ScanIcon}
                  disabled={busy}
                  onPress={rePair}
                >
                  重新配对
                </AppButton>
              </View>
              <View className="flex-1">
                <AppButton size="md" variant="ghost" disabled={busy} onPress={disconnect}>
                  断开连接
                </AppButton>
              </View>
            </View>
            {restartSupported || Platform.OS === 'android' ? (
              <View className="flex-row gap-2">
                {restartSupported ? (
                  <View className="flex-1">
                    <AppButton
                      size="md"
                      variant="secondary"
                      startIcon={RefreshIcon}
                      disabled={busy || !canAct || restarting}
                      onPress={restartHost}
                    >
                      {restarting ? '重启中…' : '重启 DSH'}
                    </AppButton>
                  </View>
                ) : null}
                {/* Android only: there is no supported "quit" on iOS, and the
                    platform discourages it there. */}
                {Platform.OS === 'android' ? (
                  <View className="flex-1">
                    <AppButton size="md" variant="ghost" disabled={busy} onPress={quitApp}>
                      退出应用
                    </AppButton>
                  </View>
                ) : null}
              </View>
            ) : null}
            {rebootSupported || shutdownSupported ? (
              <View className="flex-row gap-2">
                {rebootSupported ? (
                  <View className="flex-1">
                    <AppButton
                      size="md"
                      variant="ghost"
                      startIcon={RefreshIcon}
                      disabled={busy || !canAct || rebooting}
                      onPress={rebootComputer}
                    >
                      {rebooting ? '重启中…' : '重启电脑'}
                    </AppButton>
                  </View>
                ) : null}
                {shutdownSupported ? (
                  <View className="flex-1">
                    <AppButton
                      size="md"
                      variant="ghost"
                      startIcon={PowerIcon}
                      disabled={busy || !canAct || shuttingDown}
                      onPress={shutdownComputer}
                    >
                      {shuttingDown ? '关机中…' : '关闭电脑'}
                    </AppButton>
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>
        </SectionCard>

        <SectionCard title="关于">
          <InfoRow label="App" value={'DSH Remote ' + appVersion()} />
          <AppUpdateSetting />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="反馈问题"
            onPress={() => setFeedbackOpen(true)}
            className="flex-row items-center justify-between gap-2 py-1.5 active:opacity-70"
          >
            <Text className="text-sm text-muted">反馈问题</Text>
            <View className="rounded-full border border-border bg-surface px-2.5 py-1">
              <Text className="text-[12px] text-primary">去反馈</Text>
            </View>
          </Pressable>
          <InfoRow label="协议" value={'移动协议 v' + PROTOCOL_VERSION} />
          <InfoRow label="局域网直连" value="同一 WiFi，明文 HTTP" />
          <InfoRow label="Tailscale" value="自己的 tailnet，直连或中继" />
          <InfoRow label="樱花 frp" value="跨网备用，HTTPS 隧道" />
          <InfoRow label="本机" value="电脑上 127.0.0.1（调试用）" />
          <View className="mt-2 flex-row items-center gap-2">
            <PowerIcon size={14} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
            <Text className="text-[11px] text-muted">
              按上面顺序自动选，连上就停；都在同一网络时不会出网。
            </Text>
          </View>
        </SectionCard>
      </ScrollView>
      <LinePrefsSheet
        visible={linesOpen}
        prefs={linePrefs}
        saved={linePrefsSaved}
        publicName={publicName}
        onClose={() => setLinesOpen(false)}
        onApply={(next, save) => {
          actions.setLinePrefs(next, save);
          setLinesOpen(false);
        }}
      />
      <HostRenameSheet
        visible={renameTarget !== undefined}
        initial={renameTarget?.alias ?? ''}
        placeholder={renameTarget?.name || renameTarget?.baseUrl || ''}
        onClose={() => setRenameTarget(undefined)}
        onSubmit={applyRename}
      />
      <FeedbackSheet
        visible={feedbackOpen}
        diagnostics={feedbackDiagnostics}
        onClose={() => setFeedbackOpen(false)}
      />
    </ScreenFrame>
  );
}
