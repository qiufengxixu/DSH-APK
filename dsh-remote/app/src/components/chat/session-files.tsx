import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import {Image, Linking, Modal, Pressable, ScrollView, View, StyleSheet } from 'react-native';
import { Alert } from '../../lib/app-alert';
import { Text } from '../../primitives/text';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { getActiveToken, useRemoteStore } from '../../lib/store';
import type { TranscriptImage } from '../../lib/transcript';
import { desktopPath, isImagePath, remoteUrl, workspaceFileUrl } from '../../lib/session-files';
import { describeDownloadError, filenameFromUrl, openSavedDownload } from '../../lib/downloads';
import { formatFileSize } from '../../lib/download-history';
import { useDownloaded } from '../../lib/use-downloads';
import { CodeBlock } from '../code-block';
import { CheckIcon, DownloadIcon } from '../common/icons';
import { DownloadProgressCard, DownloadedButton, useFileSize, useSaveDownload } from './download-action';
import { ImageViewer } from '../common/image-viewer';
import { useSecureImage } from '../../lib/secure-image';
import { toCodeLanguage } from './format';
import { WallpaperPlate } from "../common/wallpaper-plate";

const FilesContext = createContext<{ sessionId?: string; open: (path: string) => void }>({ open: () => undefined });
export function useSessionFiles() { return useContext(FilesContext); }

export function SessionFilesProvider({ sessionId, children }: { sessionId?: string; children: ReactNode }) {
  const actions = useRemoteStore(s => s.actions);
  const [preview, setPreview] = useState<{ path: string; text?: string; error?: string; loading?: boolean }>();
  const request = useRef(0);
  const insets = useSafeAreaInsets();
  const { save, busy: saving, cancel } = useSaveDownload();
  const { find } = useDownloaded();
  const close = () => { request.current++; setPreview(undefined); };
  const open = useCallback(async (value: string) => {
    // Web links (including protocol-relative //host/…) open in the browser,
    // never through the session file endpoint.
    const remote = remoteUrl(value);
    if (remote || /^(mailto:|tel:)/i.test(value)) {
      try { await Linking.openURL(remote ?? value); } catch { Alert.alert('无法打开链接'); }
      return;
    }
    const path = desktopPath(value);
    if (!path || !sessionId) { Alert.alert('无法打开此文件链接'); return; }
    const ticket = ++request.current;
    setPreview({ path, loading: !isImagePath(path) });
    if (isImagePath(path)) return;
    try {
      const file = await actions.readFile(sessionId, path);
      if (ticket === request.current) setPreview({ path, text: file.text + (file.eof === false ? '\n\n…预览仅展示前 3000 行，请下载完整文件。' : '') });
    } catch (error) { if (ticket === request.current) setPreview({ path, error: error instanceof Error ? error.message : String(error) }); }
  }, [actions, sessionId]);
  const filesContext = useMemo(() => ({ sessionId, open: (value: string) => { void open(value); } }), [sessionId, open]);
  const savePreview = () => {
    if (!preview) return;
    void save({ kind: 'path', path: preview.path });
  };
  // The header shows 已下载 instead of 保存 once this file is on the phone.
  const savedPreview = find(preview?.path);
  // 保存前先报出大小：预览打开时问一次（Range: 0-0，只花一个字节）。
  const previewSize = useFileSize({ kind: 'path', path: preview?.path ?? '' });
  return <FilesContext value={filesContext}>
    {children}
    <Modal visible={!!preview} animationType="slide" onRequestClose={close}>
      <View className="flex-1 overflow-hidden" style={{ paddingTop: insets.top, paddingBottom: insets.bottom }}>
          <WallpaperPlate pointerEvents="none" style={StyleSheet.absoluteFill} />
        <View className="min-h-14 flex-row items-center gap-2 border-b border-border px-4">
          <Pressable onPress={close} accessibilityRole="button" className="min-h-12 justify-center px-2"><Text className="text-primary">关闭</Text></Pressable>
          <View className="min-w-0 flex-1">
            <Text numberOfLines={1} className="text-sm text-foreground">{preview?.path.split(/[\\/]/).pop()}</Text>
            {previewSize ? <Text className="text-[11px] text-muted">{'大小 ' + formatFileSize(previewSize)}</Text> : null}
          </View>
          {saving ? (
            <Pressable onPress={cancel} accessibilityRole="button" accessibilityLabel="取消保存" className="min-h-12 justify-center px-2"><Text className="text-primary">取消</Text></Pressable>
          ) : savedPreview ? (
            <DownloadedButton record={savedPreview} onResave={savePreview} />
          ) : (
            <Pressable onPress={savePreview} accessibilityRole="button" accessibilityLabel="保存到手机" className="min-h-12 justify-center px-2"><Text className="text-primary">保存</Text></Pressable>
          )}
        </View>
        <ScrollView contentContainerClassName="p-4 gap-3">
          {preview?.loading ? <Text className="text-muted">正在读取文件…</Text> : preview?.error ? <Text selectable className="text-destructive">{preview.error}</Text> : preview && isImagePath(preview.path) ? <RemoteImage image={{ url: preview.path }} /> : preview?.text !== undefined ? <CodeBlock code={preview.text} language={toCodeLanguage(preview.path.split('.').pop())} filename={preview.path.split(/[\\/]/).pop()} maxHeight={650} /> : null}
        </ScrollView>
        {/* The modal covers the chat, so the save progress shows here too. */}
        <View pointerEvents="box-none" className="absolute bottom-8 left-0 right-0 items-center px-6">
          <DownloadProgressCard />
        </View>
      </View>
    </Modal>
  </FilesContext>;
}

/** 图片在聊天里最多显示这么高，再高就点开大图看；宽度永远占满。 */
const IMAGE_MAX_HEIGHT = 460;
const IMAGE_MIN_HEIGHT = 140;
const IMAGE_FALLBACK_HEIGHT = 220;

export function RemoteImage({ image }: { image: TranscriptImage }) {
  const { sessionId } = useSessionFiles();
  const base = useRemoteStore(s => s.connection.baseUrl);
  const { save, busy } = useSaveDownload();
  const { find } = useDownloaded();
  const [failed, setFailed] = useState(false);
  // The picture's own shape decides the height: a tall picture used to be squeezed
  // into 220 dp and read as a thumbnail, which is what 0.4.10 fixes.
  const [box, setBox] = useState(0);
  const [natural, setNatural] = useState<{ width: number; height: number }>();
  const [viewer, setViewer] = useState(false);
  // `//cdn/…` is a remote URL (upgraded to https), never a workspace path.
  const remote = remoteUrl(image.url);
  const path = remote ? undefined : image.url ? desktopPath(image.url) : undefined;
  const uri = image.data ? (image.data.startsWith('data:') ? image.data : 'data:' + (image.mediaType ?? 'image/jpeg') + ';base64,' + image.data) :
    image.attachmentId && base ? base.replace(/\/+$/, '') + '/v1/attachments/' + encodeURIComponent(image.attachmentId) :
    remote ?? (path && base && sessionId ? workspaceFileUrl(base, sessionId, path) : /^data:/i.test(image.url ?? '') ? image.url : undefined);
  const shown = useSecureImage(uri);
  const authenticated = !!uri && shown === uri && !!base && (uri.startsWith(base.replace(/\/+$/, '') + '/v1/'));
  const headers = authenticated ? { Authorization: 'Bearer ' + getActiveToken() } : undefined;
  // Only real downloads can be saved; inline data: previews have no source URL.
  const savable = !!uri && /^https?:/i.test(uri);
  const saveName = image.name ?? (path ? path.split(/[\\/]/).pop() : remote ? filenameFromUrl(remote) : undefined);
  // Attachments and URLs are keyed by their file name, workspace images by path.
  const saved = find(saveName ?? (uri ? filenameFromUrl(uri) : undefined));
  const ratio = natural && natural.width > 0 && natural.height > 0 ? natural.width / natural.height : 0;
  const height = ratio > 0 && box > 0
    ? Math.min(IMAGE_MAX_HEIGHT, Math.max(IMAGE_MIN_HEIGHT, box / ratio))
    : IMAGE_FALLBACK_HEIGHT;
  const openable = !!uri && !failed;
  return <View className="my-1 overflow-hidden rounded-xl bg-surface" onLayout={(event) => setBox(event.nativeEvent.layout.width)}>
    <Pressable
      onPress={openable ? () => setViewer(true) : undefined}
      accessibilityRole={openable ? 'button' : 'image'}
      accessibilityLabel={(image.name ?? '图片') + (openable ? '，点按查看大图' : '')}
      className="overflow-hidden rounded-xl"
    >
      {!uri || !shown || failed ? <Text className="p-4 text-xs text-muted">图片暂不可用</Text> : <Image
        source={{ uri: shown, ...(headers ? { headers } : {}) }}
        resizeMode="contain"
        style={{ width: '100%', height }}
        onLoad={(event) => {
          const source = event.nativeEvent.source;
          if (source?.width && source?.height) setNatural({ width: source.width, height: source.height });
        }}
        onError={() => setFailed(true)}
      />}
    </Pressable>
    {savable ? (saved ? (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={saved.name + ' 已下载，点按打开'}
        hitSlop={8}
        onPress={() => void openSavedDownload(saved.path).catch((error) => Alert.alert('无法打开文件', describeDownloadError(error)))}
        className="absolute bottom-2 right-2 size-9 items-center justify-center rounded-full bg-black/45 active:opacity-70"
      >
        <CheckIcon size={16} color="#ffffff" />
      </Pressable>
    ) : (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="保存图片"
        accessibilityState={{ busy, disabled: busy }}
        disabled={busy}
        hitSlop={8}
        onPress={() => void save({ kind: 'url', url: uri, name: saveName, mime: image.mediaType })}
        className="absolute bottom-2 right-2 size-9 items-center justify-center rounded-full bg-black/45 active:opacity-70"
      >
        <DownloadIcon size={16} color="#ffffff" />
      </Pressable>
    )) : null}
    {/* 点图片进大图：全屏、双指缩放，见 components/common/image-viewer.tsx */}
    <ImageViewer
      visible={viewer}
      uri={shown ?? uri}
      headers={headers}
      name={saveName ?? image.name}
      onClose={() => setViewer(false)}
    />
  </View>;
}

/**
 * The chat's floating save card. It lives inside the file provider so tapping
 * the card opens the same preview modal the save came from.
 */
export function DownloadProgressOverlay() {
  const { open } = useSessionFiles();
  return <DownloadProgressCard onOpen={open} />;
}
