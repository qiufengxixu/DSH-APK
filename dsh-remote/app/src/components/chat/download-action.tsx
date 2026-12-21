import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, Pressable, View } from 'react-native';
import { Alert } from '../../lib/app-alert';
import { Text } from '../../primitives/text';
import { useResolveClassNames } from 'uniwind';

import {
  DownloadError,
  clampProgress,
  describeDownloadError,
  filenameFromUrl,
  formatProgress,
  formatSpeed,
  openSavedDownload,
  saveDownload,
  type SaveDownloadInput,
} from '../../lib/downloads';
import { resolveDownloadRoute, shortRouteLabel, type DownloadRoute, type DownloadRouteResult } from '../../lib/download-route';
import { probeFileSize } from '../../lib/file-size';
import {
  cancelActiveDownload,
  finishDownload,
  getActiveDownload,
  setDownloadStage,
  startDownload,
  subscribeDownload,
  updateDownloadProgress,
  type ActiveDownload,
} from '../../lib/download-progress';
import type { DownloadRecord } from '../../lib/download-history';
import { shouldAutoResume } from '../../lib/download-resume';
import { remoteUrl, workspaceFileUrl } from '../../lib/session-files';
import { getActiveToken, useRemoteStore } from '../../lib/store';
import { useDownloaded } from '../../lib/use-downloads';
import { WallpaperPlate } from '../common/wallpaper-plate';
import { CheckIcon, DownloadIcon } from '../common/icons';

/** What a file card knows about the thing it wants to save. */
export type SaveRequest =
  | { kind: 'path'; path: string; name?: string }
  | { kind: 'url'; url: string; name?: string; mime?: string; headers?: Record<string, string> };

/** The device token only travels to the paired host, never to third-party links. */
function hostHeaders(url: string, baseUrl: string | undefined, token: string | null): Record<string, string> | undefined {
  const root = baseUrl?.replace(/\/+$/, '');
  if (!token || !root || !url.startsWith(root + '/')) return undefined;
  return { Authorization: 'Bearer ' + token };
}

/**
 * Turns a save request into a download input. Only real desktop paths go
 * through the workspace endpoint: `//cdn/…` and `https://…` are remote files,
 * so they are downloaded directly (with the token only for the host origin).
 */
function toInput(
  request: SaveRequest,
  baseUrl: string | undefined,
  sessionId: string | undefined,
  token: string | null,
): SaveDownloadInput {
  if (request.kind === 'url') {
    return {
      url: request.url,
      filename: request.name,
      mime: request.mime,
      headers: request.headers ?? hostHeaders(request.url, baseUrl, token),
    };
  }
  const remote = remoteUrl(request.path);
  if (remote) {
    return {
      url: remote,
      filename: request.name ?? filenameFromUrl(remote),
      headers: hostHeaders(remote, baseUrl, token),
    };
  }
  return {
    url: baseUrl && sessionId ? workspaceFileUrl(baseUrl, sessionId, request.path) : '',
    filename: request.name ?? request.path.split(/[\\/]/).pop(),
    headers: token ? { Authorization: 'Bearer ' + token } : undefined,
  };
}

/* ------------------------------------------------------- progress state */

/**
 * Live progress of the save that is running, or null when nothing is saving.
 * The state itself lives in lib/download-progress.ts so it can be tested.
 */
export function useDownloadProgress(): ActiveDownload | null {
  return useSyncExternalStore(subscribeDownload, getActiveDownload);
}

/**
 * 这条下载实际走的连接方式。卡片里放不下长名字，所以用 `shortRouteLabel`：
 * 局域网 / Tailscale / 樱花 frp / CF 隧道 / ngrok…（设置页仍是全名）。
 * `routeLabel` 由 resolveDownloadRoute 按真实地址给出，这里只是兜底。
 */
function routeLabel(route: DownloadRoute): string {
  return shortRouteLabel(route);
}

/**
 * Small non-blocking progress card for the running save: file name, the route
 * that served it, a determinate bar, the percentage, and a 取消 action. When
 * the save knows its file path and `onOpen` is given, tapping the card opens
 * its preview.
 */
export function DownloadProgressCard({ onOpen }: { onOpen?: (path: string) => void }) {
  const progress = useDownloadProgress();
  const { color: muted } = useResolveClassNames('text-muted');
  if (!progress) return null;
  const label = formatProgress(progress.fraction);
  // The last stretch of a folder save is the local copy, not the network: a
  // transfer rate there would be the disk's speed and read as nonsense.
  const writing = progress.stage === 'write';
  const rate = !writing && progress.bytesPerSecond !== undefined ? formatSpeed(progress.bytesPerSecond) : undefined;
  // 小胶囊用短名；无障碍朗读用同一个，避免念出半截。
  const routeText = progress.route ? shortRouteLabel(progress.route, progress.routeLabel) : '';
  const open = onOpen && progress.path ? () => onOpen(progress.path as string) : undefined;
  const body = (
    <>
      <DownloadIcon size={15} color={muted} />
      <Text numberOfLines={1} className="min-w-0 flex-1 text-xs text-foreground">
        {progress.name}
      </Text>
      {progress.route ? (
        // No solid fill on the wallpaper plate: a border keeps the label
        // legible without painting a pure-colour patch over the background.
        <Text className="rounded-full border border-border px-1.5 py-0.5 text-[10px] text-muted">
          {routeText}
        </Text>
      ) : null}
      <View className="h-1 w-12 overflow-hidden rounded-full bg-border">
        <View className="h-1 rounded-full bg-primary" style={{ width: label }} />
      </View>
      <View className="items-end">
        <Text className="text-[11px] tabular-nums text-muted">{label}</Text>
        {writing ? (
          <Text className="text-[10px] text-muted">写入中</Text>
        ) : rate ? (
          <Text className="text-[10px] tabular-nums text-muted">{rate}</Text>
        ) : null}
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="取消下载"
        hitSlop={8}
        onPress={cancelActiveDownload}
        className="min-h-8 justify-center rounded-full px-1.5 active:opacity-60"
      >
        <Text className="text-[11px] font-medium text-primary">取消</Text>
      </Pressable>
    </>
  );
  return (
    <WallpaperPlate
      accessibilityRole="progressbar"
      accessibilityLabel={
        '正在保存 ' + progress.name + '，' + label +
        (writing ? '，正在写入' : rate ? '，' + rate : '') +
        (progress.route ? '，' + (routeText || routeLabel(progress.route)) : '')
      }
      accessibilityValue={{ min: 0, max: 100, now: Math.round(clampProgress(progress.fraction) * 100) }}
      className="w-80 max-w-full flex-row items-center gap-2 rounded-2xl border border-border px-3 py-2.5"
    >
      {open ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={'正在保存 ' + progress.name + '，点按查看文件'}
          onPress={open}
          className="min-w-0 flex-1 flex-row items-center gap-2 active:opacity-70"
        >
          {body}
        </Pressable>
      ) : (
        <View className="min-w-0 flex-1 flex-row items-center gap-2">{body}</View>
      )}
    </WallpaperPlate>
  );
}

/* ------------------------------------------------------------- the hook */

/**
 * Saves one file to the phone with the rules from lib/downloads.ts, reports
 * progress through <DownloadProgressCard /> and the outcome with an alert.
 * `cancel()` aborts the transfer (the card shows the same action).
 *
 * Host files get the LAN fast path: the paired origin builds the headers, then
 * the alternate origin is probed and — when it answers — the URL is rewritten
 * onto it, so a phone on the same Wi-Fi never crawls through the relay. A
 * failed probe keeps the original URL, so this can only make a save faster.
 */
export function useSaveDownload() {
  const baseUrl = useRemoteStore((state) => state.connection.baseUrl);
  const altBaseUrl = useRemoteStore((state) => state.connection.altBaseUrl);
  const sessionId = useRemoteStore((state) => state.current.sessionId);
  const { refresh } = useDownloaded();
  const [busy, setBusy] = useState(false);
  /**
   * 切后台被打断的那次保存（用户 2026-12-13：「下载文件后切到后台会直接中断」）。
   *
   * Android（尤其 MIUI 一类 ROM）会在 App 切后台时冻结进程/降速 socket，正在传的
   * 文件被掐断，界面直接报「保存失败」。字节其实留在 cache 的 `.part` 里，`Range`
   * 续传也现成 —— 所以失败时先不报错，记在这儿，回到前台自动接着下（最多两次）。
   */
  const pendingResume = useRef<{ request: SaveRequest; attempts: number } | null>(null);
  const running = useRef(false);
  const saveRef = useRef<((request: SaveRequest) => Promise<unknown>) | undefined>(undefined);
  const save = useCallback(async (request: SaveRequest) => {
    setBusy(true);
    running.current = true;
    // 这次保存期间有没有切到过后台：决定失败时是「报错」还是「等回前台自动续」。
    let wentBackground = AppState.currentState !== 'active';
    const appStateSubscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') wentBackground = true;
    });
    const direct = toInput(request, baseUrl, sessionId, getActiveToken());
    let route: DownloadRouteResult = { url: direct.url };
    try {
      route = await resolveDownloadRoute(direct.url, baseUrl, altBaseUrl);
    } catch {
      // A probe never throws; if one ever does, the slow path is still correct.
      route = { url: direct.url };
    }
    // Only the origin changes: path, query and the bearer headers stay as built.
    const input: SaveDownloadInput = route.url === direct.url ? direct : { ...direct, url: route.url };
    const name = input.filename || filenameFromUrl(input.url);
    const previewPath = request.kind === 'path' && !remoteUrl(request.path) ? request.path : undefined;
    const abort = new AbortController();
    const id = startDownload({
      name,
      path: previewPath,
      ...(route.route ? { route: route.route } : {}),
      ...(route.label ? { routeLabel: route.label } : {}),
      onCancel: () => abort.abort(),
    });
    try {
      if (!input.url) throw new Error('尚未连接 Host，无法下载');
      const saved = await saveDownload(input, {
        signal: abort.signal,
        onProgress: (fraction, bytes) => updateDownloadProgress(id, fraction, bytes),
        onStage: (stage) => setDownloadStage(id, stage),
      });
      // The save appended a record: reload it so this card flips to 已下载 now.
      await refresh();
      const hint = saved.location === 'share' ? '，可在系统分享中另存到其他位置' : '';
      Alert.alert('已保存', '已保存到 ' + saved.savedPath + hint);
      pendingResume.current = null;
      return saved;
    } catch (error) {
      const code = error instanceof DownloadError ? error.code : undefined;
      const attempts = pendingResume.current?.attempts ?? 0;
      // 切后台被系统掐断：不弹失败，等回到前台从断点续上（最多 AUTO_RESUME_LIMIT 次）。
      if (shouldAutoResume({ code, wentBackground, attempts, cancelledByUser: code === 'cancelled' })) {
        pendingResume.current = { request, attempts: attempts + 1 };
        return undefined;
      }
      if (error instanceof DownloadError && error.code === 'cancelled') {
        // Cancelling is not a failure.
        Alert.alert('已取消', '已取消保存');
        return undefined;
      }
      Alert.alert('保存失败', describeDownloadError(error));
      pendingResume.current = null;
      return undefined;
    } finally {
      appStateSubscription.remove();
      running.current = false;
      setBusy(false);
      // Never leave the card on screen, whatever happened above.
      finishDownload(id);
    }
  }, [altBaseUrl, baseUrl, refresh, sessionId]);

  useEffect(() => {
    saveRef.current = save;
  }, [save]);

  // 回到前台（或这个组件刚挂上、而上次的保存还没续上）时，把被打断的保存接着下完。
  useEffect(() => {
    const revive = () => {
      const pending = pendingResume.current;
      if (pending === null || running.current) return;
      void saveRef.current?.(pending.request);
    };
    if (AppState.currentState === 'active') revive();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') revive();
    });
    return () => subscription.remove();
  }, []);

  return { save, busy, cancel: cancelActiveDownload };
}

/**
 * The size of the file a card is about to save, so it can be shown **before** the
 * download. The host's own endpoint answers a one-byte range request, so this
 * costs a round trip and one byte — not the file. A link from somewhere else only
 * ever gets a HEAD. Unknown stays `undefined`: the card then shows no size rather
 * than a wrong one.
 */
export function useFileSize(target: SaveRequest): number | undefined {
  const baseUrl = useRemoteStore((state) => state.connection.baseUrl);
  const sessionId = useRemoteStore((state) => state.current.sessionId);
  // Callers rebuild their request object on every render, so the effect keys off
  // these strings instead of the object identity.
  const path = target.kind === 'path' ? target.path.trim() : '';
  const url = target.kind === 'url' ? target.url.trim() : '';
  const key = path ? 'path:' + path : url ? 'url:' + url : '';
  // The answer is remembered together with the key it belongs to, so a card that
  // switches files never shows the previous file's size for a frame.
  const [probed, setProbed] = useState<{ key: string; bytes: number | undefined }>();
  useEffect(() => {
    if (!key) return;
    const input = toInput(path ? { kind: 'path', path } : { kind: 'url', url }, baseUrl, sessionId, getActiveToken());
    if (!input.url) return;
    const controller = new AbortController();
    let active = true;
    const onHost = !!baseUrl && input.url.startsWith(baseUrl.replace(/\/+$/, '') + '/');
    void probeFileSize({
      url: input.url,
      headers: input.headers,
      mode: onHost ? 'range' : 'head',
      signal: controller.signal,
    }).then((bytes) => {
      if (active) setProbed({ key, bytes });
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [key, path, url, baseUrl, sessionId]);
  return probed?.key === key ? probed.bytes : undefined;
}

/**
 * 「✓ 已下载」: the file is already on this phone. Tapping opens the saved copy
 * through the system sheet (never a second download); long-pressing offers
 * 重新保存 without changing what a normal tap does.
 */
export function DownloadedButton({
  record,
  onResave,
  compact = false,
}: {
  record: DownloadRecord;
  /** Re-save the same file; the long-press confirmation calls it. */
  onResave?: () => void;
  compact?: boolean;
}) {
  const { color: muted } = useResolveClassNames('text-muted');
  const open = () => {
    void openSavedDownload(record.path).catch((error) => {
      Alert.alert('无法打开文件', describeDownloadError(error));
    });
  };
  const resave = onResave
    ? () => {
        Alert.alert('重新保存', '「' + record.name + '」已经保存在手机上，仍要再保存一份吗？', [
          { text: '取消', style: 'cancel' },
          { text: '重新保存', onPress: onResave },
        ]);
      }
    : undefined;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={record.name + ' 已下载，点按打开'}
      hitSlop={6}
      onPress={open}
      onLongPress={resave}
      delayLongPress={400}
      className={
        'min-h-11 flex-row items-center justify-center gap-1.5 rounded-full active:bg-surface ' +
        (compact ? 'w-11' : 'px-2.5')
      }
    >
      <CheckIcon size={16} color={muted} />
      {compact ? null : <Text className="text-xs text-muted">已下载</Text>}
    </Pressable>
  );
}

/** Small 「保存」 action that fits beside an existing open/tap affordance. */
export function SaveButton({
  onPress,
  busy = false,
  label = '保存',
  compact = false,
  downloadKey,
  downloadName,
}: {
  onPress: () => void;
  busy?: boolean;
  label?: string;
  compact?: boolean;
  /** History key: the workspace path (or the file name for attachments). */
  downloadKey?: string;
  /** The name the file is saved as, when a card shows a different label. */
  downloadName?: string;
}) {
  const { color: muted } = useResolveClassNames('text-muted');
  const { find } = useDownloaded();
  const saved = find(downloadKey) ?? find(downloadName);
  if (saved) return <DownloadedButton record={saved} onResave={onPress} compact={compact} />;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={busy ? label + '中' : label}
      accessibilityState={{ busy, disabled: busy }}
      disabled={busy}
      hitSlop={6}
      onPress={onPress}
      className={
        'min-h-11 flex-row items-center justify-center gap-1.5 rounded-full active:bg-surface ' +
        (compact ? 'w-11' : 'px-2.5')
      }
    >
      <DownloadIcon size={16} color={muted} />
      {compact ? null : <Text className="text-xs text-primary">{busy ? '保存中…' : label}</Text>}
    </Pressable>
  );
}
