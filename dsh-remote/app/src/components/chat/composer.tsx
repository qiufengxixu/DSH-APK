import { type ComponentRef, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { AppState, Image, Pressable, StyleSheet, type TextInputInstance, View, useWindowDimensions } from "react-native";
import { Alert } from "../../lib/app-alert";
import { Text } from '../../primitives/text';
import * as ImagePicker from "expo-image-picker";
import { EncodingType, readAsStringAsync } from "expo-file-system/legacy";

import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useKeyboardState } from "react-native-keyboard-controller";

import { router } from "expo-router";
import { cancelVoice, refreshVoice, startVoice, stopVoice, useVoice, voicePermissionPending } from "../../lib/voice";
import { WallpaperPlate } from "../common/wallpaper-plate";
import { Overlay } from "../../primitives/overlay";
import { ZoomableImage } from "../common/image-viewer";
import { PromptInput } from "../prompt-input";
import { ImageIcon } from "../common/icons";
import { commandCopy, commandDraftFor, suggestCommands } from "../../lib/commands";
import type { CommandDescriptor, PromptImage } from "../../lib/types";
import { discardDraftImage, discardDraftImages, storeDraftImage } from "../../lib/draft-images";

export type ComposerProps = {
  blurTarget: RefObject<ComponentRef<typeof View> | null>;
  value: string;
  onValueChange: (value: string) => void;
  /** 待发送的图片：状态提到会话页，草稿才能和文字一起保存（2026-12-05）。 */
  images: PromptImage[];
  onImagesChange: (next: PromptImage[]) => void;
  onSend: (text: string, images?: PromptImage[]) => void;
  onStop: () => void;
  running: boolean;
  disabled?: boolean;
  placeholder?: string;
  /** Slash commands the host offers, listed while a `/…` name is typed. */
  commands?: CommandDescriptor[];
  /** 打开模型选择（输入框右侧、发送键左边那个按钮）。 */
  onOpenModelPicker?: () => void;
  /** 当前模型名，只用于按钮的无障碍文案。 */
  modelName?: string;
};

const MAX_IMAGES = 12;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 64 * 1024 * 1024;
/** 「≤20MB」这种文案里用，别写死。 */
const MAX_IMAGE_MB = Math.round(MAX_IMAGE_BYTES / 1048576);

function base64Bytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

/** `1.2 MB`, `240 KB` — enough to judge "is this the picture I meant?". */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  return Math.max(1, Math.round(bytes / 1024)) + " KB";
}

/**
 * What to show for an attachment.
 *
 * A picked image carries its local file URI, so the chip and the preview can use
 * it directly — turning it into a data: URI means base64-encoding megabytes on
 * the JS thread, which is what made "add a picture" freeze for seconds.
 */
const previewUri = (image: PromptImage) =>
  image.uri && image.uri.length > 0 ? image.uri : "data:" + image.mediaType + ";base64," + image.data;

/**
 * The chat composer: text plus image attachments that ride above the field as
 * removable chips. Images are sent as protocol 3.8 image content blocks.
 */
export function Composer({
  blurTarget,
  value,
  onValueChange,
  images,
  onImagesChange,
  onSend,
  onStop,
  running,
  disabled = false,
  placeholder = "发消息…",
  commands = [],
  onOpenModelPicker,
  modelName,
}: ComposerProps) {
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const voice = useVoice();
  const valueRef = useRef(value);
  const voiceTicket = useRef(0);
  const voiceStarting = useRef(false);
  useEffect(() => { valueRef.current = value; }, [value]);
  const recording = voice.phase === 'recording';
  const recognizing = voice.phase === 'recognizing';
  useEffect(() => {
    void refreshVoice().catch(() => undefined);
    const sub = AppState.addEventListener('change', state => { if (state !== 'active' && !voicePermissionPending()) { voiceTicket.current++; cancelVoice(); } });
    const invalidateVoice = () => { voiceTicket.current++; cancelVoice(); };
    return () => { sub.remove(); invalidateVoice(); };
  }, []);
  const beginVoice = async () => {
    if (disabled || voiceStarting.current || recognizing || recording) return;
    if (!voice.ready) { Alert.alert('本地语音输入', '请先在设置页下载并校验语音模型…', [{ text: '取消', style: 'cancel' }, { text: '去设置', onPress: () => router.push('/settings') }]); return; }
    voiceStarting.current = true;
    const ticket = ++voiceTicket.current;
    try { await startVoice(); if (ticket !== voiceTicket.current) cancelVoice(); }
    catch (error) { Alert.alert('无法开始录音', error instanceof Error ? error.message : String(error)); }
    finally { voiceStarting.current = false; }
  };
  const finishVoice = async () => {
    const ticket = ++voiceTicket.current;
    try {
      const text = await stopVoice();
      if (ticket !== voiceTicket.current) return;
      if (text.trim()) onValueChange([valueRef.current.trimEnd(), text.trim()].filter(Boolean).join(' '));
      else Alert.alert('没有识别到语音', '请靠近麦克风后重试。');
    } catch (error) { if (ticket === voiceTicket.current) Alert.alert('识别失败', error instanceof Error ? error.message : String(error)); }
  };
  // True while an attachment is being encoded on the way out.
  const [preparing, setPreparing] = useState(false);
  /** Image being inspected full-screen before sending. */
  const [preview, setPreview] = useState<PromptImage | null>(null);
  const [previewSize, setPreviewSize] = useState<{ width: number; height: number } | null>(null);
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  const fieldRef = useRef<TextInputInstance>(null);
  // Suggestions only while the command *name* is being typed: the first space
  // starts its arguments, and the list would cover the transcript from then on.
  const suggestions = useMemo(() => suggestCommands(value, commands), [value, commands]);
  const pickCommand = (entry: CommandDescriptor) => {
    onValueChange(commandDraftFor(entry));
    fieldRef.current?.focus();
  };

  const pickImages = async () => {
    if (disabled) return;
    try {
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted) {
        Alert.alert("需要相册权限", "允许访问相册后才能选择图片附件。");
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images"],
        allowsMultipleSelection: true,
        selectionLimit: MAX_IMAGES,
        quality: 0.6,
        // No base64 here: encoding a photo on the JS thread blocked the UI for
        // seconds. The file is read once, at send time, in resolveImages().
        base64: false,
        exif: false,
      });
      if (result.canceled) return;
      const picked: PromptImage[] = [];
      for (const asset of result.assets) {
        if (typeof asset.fileSize === "number" && asset.fileSize > MAX_IMAGE_BYTES) {
          Alert.alert("图片太大", "单张图片需小于 " + MAX_IMAGE_MB + "MB，请选择更小的图片。");
          continue;
        }
        picked.push(
          // 复制到文档目录：草稿跨重启还能用（选择器给的 uri 在缓存里）。
          await storeDraftImage({
            id: Date.now() + "-" + picked.length,
            name: asset.fileName ?? "image.jpg",
            mediaType: asset.mimeType ?? "image/jpeg",
            data: "",
            uri: asset.uri,
          }),
        );
      }
      if (picked.length > 0) onImagesChange([...images, ...picked].slice(0, MAX_IMAGES));
    } catch (error) {
      Alert.alert("选择图片失败", error instanceof Error ? error.message : String(error));
    }
  };

  /** Read any attachment that was picked but never encoded. */
  const resolveImages = async (list: PromptImage[]): Promise<PromptImage[]> => {
    const resolved: PromptImage[] = [];
    let total = 0;
    for (const image of list) {
      if (image.data.length > 0 || !image.uri) {
        resolved.push(image);
        total += base64Bytes(image.data);
        continue;
      }
      try {
        const data = await readAsStringAsync(image.uri, { encoding: EncodingType.Base64 });
        const bytes = base64Bytes(data);
        if (bytes > MAX_IMAGE_BYTES) {
          Alert.alert("图片太大", "单张图片需小于 " + MAX_IMAGE_MB + "MB，请选择更小的图片。");
          continue;
        }
        if (total + bytes > MAX_TOTAL_IMAGE_BYTES) {
          Alert.alert("图片太多", "一次最多发送 " + Math.round(MAX_TOTAL_IMAGE_BYTES / 1048576) + "MB 图片，已跳过后面几张。");
          break;
        }
        total += bytes;
        resolved.push({ ...image, data });
      } catch (error) {
        Alert.alert("读不到这张图片", error instanceof Error ? error.message : String(error));
      }
    }
    return resolved;
  };

  const send = (text: string) => {
    const trimmed = text.trim();
    if ((!trimmed && images.length === 0) || disabled || preparing) return;
    const attached = images;
    if (attached.length === 0) {
      onSend(trimmed, undefined);
      return;
    }
    // Encoding happens on the way out, not on the way in, so picking a photo is
    // instant; the button shows "处理中" for the one read that is still needed.
    setPreparing(true);
    void resolveImages(attached)
      .then((resolved) => {
        if (resolved.length === 0) return;
        onSend(trimmed, resolved);
        onImagesChange([]);
        // 发出去的图片不再属于草稿：连文件一起清掉。
        discardDraftImages(attached);
      })
      .finally(() => setPreparing(false));
  };

  // Multiline text and dictated text stay editable; only the send button submits.
  const handleChange = onValueChange;

  // A picked image is only worth anything if it can be checked before sending:
  // the chip carries a real thumbnail, and tapping it opens the picture.
  const attachments = images.map((image) => ({
    id: image.id,
    label: image.name ?? "图片",
    icon: (
      <Image
        source={{ uri: previewUri(image) }}
        style={{ width: 44, height: 44, borderRadius: 8 }}
      />
    ),
  }));

  const openPreview = (id: string) => {
    const image = images.find((entry) => entry.id === id);
    if (!image) return;
    setPreviewSize(null);
    setPreview(image);
  };

  useEffect(() => {
    const image = preview;
    if (!image) return;
    let active = true;
    Image.getSize(previewUri(image), (width, height) => {
      if (active) setPreviewSize({ width, height });
    }, () => undefined);
    return () => { active = false; };
  }, [preview]);

  return (
    // One plate for the whole footer: the queue strip, the stats line and the
    // voice banner all live here, and on a wallpaper they used to sit straight on
    // top of the transcript.
    <WallpaperPlate className="shrink-0" remeasure={keyboardVisible}>
    <View
      pointerEvents="box-none"
      className="px-4 pt-3"
      style={{ paddingBottom: (keyboardVisible ? 0 : insets.bottom) + 12 }}
    >
      {recording || recognizing ? <View className="mb-2 flex-row items-center gap-2 rounded-2xl border border-primary/30 bg-primary/5 px-3 py-2">
        <View className="flex-1"><Text className="text-sm text-foreground">{recognizing ? '正在本地识别…' : '正在聆听 ' + (voice.seconds ?? 0) + ' 秒'}</Text><Text className="mt-1 text-xs text-muted">{recognizing ? '结果将填入输入框' : '最多 90 秒，完成后可编辑'}</Text></View>
        <Pressable accessibilityRole="button" onPress={() => { voiceTicket.current++; cancelVoice(); }} className="min-h-12 justify-center px-2"><Text className="text-muted">取消</Text></Pressable>
        {recording ? <Pressable accessibilityRole="button" onPress={() => void finishVoice()} className="min-h-12 justify-center px-2"><Text className="font-medium text-primary">完成</Text></Pressable> : null}
      </View> : null}
      {suggestions.length > 0 ? (
        <WallpaperPlate className="mb-2 overflow-hidden rounded-2xl border border-border-strong" remeasure={keyboardVisible}>
          {suggestions.map((entry, index) => {
            const copy = commandCopy(entry);
            return (
              <Pressable
                key={entry.name}
                accessibilityRole="button"
                accessibilityLabel={`/${entry.name} ${copy.label}`}
                onPress={() => pickCommand(entry)}
                className={`min-h-11 flex-row items-center gap-2 px-3 py-2 active:bg-background${index > 0 ? " border-t border-border" : ""}`}
              >
                <Text className="text-sm font-medium text-foreground">/{entry.name}</Text>
                <Text className="flex-1 text-xs leading-4 text-muted" numberOfLines={1}>
                  {copy.label}
                </Text>
                {copy.hint ? (
                  <Text className="shrink-0 text-[11px] text-muted" numberOfLines={1}>
                    {copy.hint}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}
        </WallpaperPlate>
      ) : null}
      <PromptInput
        ref={fieldRef}
        value={value}
        onValueChange={handleChange}
        onSubmit={(text) => send(text)}
        loading={running}
        onStop={onStop}
        disabled={disabled || recording || recognizing || preparing}
        onVoice={voice.supported ? () => void beginVoice() : undefined}
        placeholder={placeholder}
        maxRows={5}
        layout="capsule"
        backdrop={<WallpaperPlate style={StyleSheet.absoluteFill} remeasure={keyboardVisible} />}
        restoreOnStop
        className="border border-border-strong"
        actions={[
          {
            value: "image",
            label: "添加图片",
            description: "最多 " + MAX_IMAGES + " 张，单张 ≤ " + MAX_IMAGE_MB + "MB",
            icon: ImageIcon,
          },
        ]}
        onAction={(action) => {
          if (action === "image") void pickImages();
        }}
        onOpenModel={onOpenModelPicker}
        modelName={modelName}
        attachments={attachments}
        onPressAttachment={openPreview}
        onRemoveAttachment={(id) => {
          // 从草稿里移除的图片，文件也删掉。
          discardDraftImage(images.find((image) => image.id === id)?.uri);
          onImagesChange(images.filter((image) => image.id !== id));
        }}
      />
      <Overlay visible={preview !== null} onRequestClose={() => setPreview(null)}>
        <View className="flex-1 bg-black/95" style={{ paddingTop: insets.top }}>
          <View className="min-h-14 flex-row items-center gap-2 px-4">
            <Text numberOfLines={1} className="min-w-0 flex-1 text-sm text-white">{preview?.name ?? "图片"}</Text>
            <Pressable accessibilityRole="button" accessibilityLabel="关闭预览" onPress={() => setPreview(null)} className="min-h-12 justify-center px-2">
              <Text className="text-white">关闭</Text>
            </Pressable>
          </View>
          {/* 几乎整屏都是可缩放区域：双指放在图的留白里也能捏合（1×–4×）。 */}
          {preview ? (
            <ZoomableImage
              key={previewUri(preview)}
              uri={previewUri(preview)}
              width={screenWidth}
              height={Math.max(260, screenHeight - insets.top - 170)}
            />
          ) : null}
          <View className="items-center gap-2 px-4 pb-6 pt-2">
            <Text className="text-xs text-white/70">
              {(previewSize ? previewSize.width + "×" + previewSize.height + " · " : "") + formatBytes(base64Bytes(preview?.data ?? "")) + " · " + (preview?.mediaType ?? "")}
            </Text>
            <Text className="text-[11px] text-white/50">双指捏合或双击放大（1×–4×），放大后单指拖动</Text>
            <View className="flex-row items-center gap-3">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="从输入框移除这张图片"
                onPress={() => {
                  if (!preview) return;
                  const id = preview.id;
                  discardDraftImage(preview.uri);
                  onImagesChange(images.filter((image) => image.id !== id));
                  setPreview(null);
                }}
                className="min-h-11 justify-center rounded-full bg-white/15 px-5"
              >
                <Text className="text-sm text-white">移除</Text>
              </Pressable>
              <Pressable accessibilityRole="button" accessibilityLabel="关闭预览" onPress={() => setPreview(null)} className="min-h-11 justify-center rounded-full bg-white px-6">
                <Text className="text-sm font-medium text-black">关闭</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Overlay>
    </View>
    </WallpaperPlate>
  );
}
