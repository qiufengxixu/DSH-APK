import { useState } from "react";
import { Image, Pressable, View } from "react-native";
import { Text } from '../../primitives/text';

import { Message, MessageContent } from "../message";
import { MessageBubble, MessageBubbleText } from "../message-bubble";
import { QuotableMessage } from "./message-actions";
import type { TranscriptItem } from "../../lib/transcript";
import { getActiveToken, useRemoteStore } from "../../lib/store";
import { useSecureImage } from "../../lib/secure-image";
import { ImageViewer } from "../common/image-viewer";
import { formatClock } from "./format";

export type UserMessageItem = Extract<TranscriptItem, { kind: "user" }>;

/** A real user turn: a solid brand bubble on the trailing edge. */
export function UserMessageRow({
  item,
  onRetry,
  disableAnimation = false,
}: {
  item: UserMessageItem;
  onRetry?: (text: string) => void;
  /** 回到前台重建这一行时用：重建会重跑入场动画，这里直接关掉，避免整屏消息闪一下。 */
  disableAnimation?: boolean;
}) {
  const failed = item.failed === true;
  const time = formatClock(item.time);
  const baseUrl = useRemoteStore((state) => state.connection.baseUrl);

  return (
    // Keep the native selection wrapper *outside* the content-sized bubble.
    // Inside the bubble it was the direct parent of a selectable TextView; after
    // returning from the background that FrameLayout could measure the text at
    // zero width, leaving the blue bubble empty. Spanning the whole row makes
    // its width independent of the text while keeping long-press 复制/引用/全选.
    <QuotableMessage enabled style={{ alignSelf: "stretch" }}>
      <Message from="user" animateIn={!disableAnimation} disableAnimation={disableAnimation} className="w-full px-4">
        <MessageContent className="items-end">
          <MessageBubble
            variant="solid"
            align="end"
            className="max-w-[86%]"
            contentClassName="gap-2 px-3.5 py-2.5"
          >
            {item.images?.map((image, index) => (
              <UserImage key={index} image={image} baseUrl={baseUrl} />
            ))}
            {item.text ? (
              // 自己发的消息也能选中后引用：和助手消息同一套系统选择菜单。
              <MessageBubbleText selectable>{item.text}</MessageBubbleText>
            ) : null}
          </MessageBubble>
          {failed ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="发送失败，点按重试"
              hitSlop={6}
              onPress={() => onRetry?.(item.text)}
              className="flex-row items-center gap-1 active:opacity-70"
            >
              <Text className="text-[11px] text-destructive">发送失败，点按重试</Text>
            </Pressable>
          ) : item.pending ? <Text className="text-xs text-muted">发送中…</Text> : time ? (
            <Text className="text-[10px] text-muted/70">{time}</Text>
          ) : null}
        </MessageContent>
      </Message>
    </QuotableMessage>
  );
}

/** 消息里最多显示这么高，再高就点开大图看。 */
const USER_IMAGE_MAX_HEIGHT = 340;
const USER_IMAGE_WIDTH = 240;

function UserImage({
  image,
  baseUrl,
}: {
  image: { url?: string; data?: string; mediaType?: string; attachmentId?: string };
  baseUrl?: string;
}) {
  const token = getActiveToken();
  // 宽高比决定高度：竖图不再被 160dp 的固定框压成一小条。
  const [natural, setNatural] = useState<{ width: number; height: number }>();
  const [viewer, setViewer] = useState(false);
  const remote =
    image.attachmentId && baseUrl
      ? baseUrl.replace(/\/+$/, "") + "/v1/attachments/" + encodeURIComponent(image.attachmentId)
      : undefined;
  const uri =
    (image.data ? (image.data.startsWith('data:') ? image.data : "data:" + (image.mediaType ?? "image/jpeg") + ";base64," + image.data) : undefined) ??
    resolveImageUrl(image.url, baseUrl) ??
    remote ??
    undefined;
  const shown = useSecureImage(uri);
  const authenticated = !!(uri && shown === uri && token && baseUrl && uri.startsWith(baseUrl.replace(/\/+$/, "") + "/"));
  const headers = authenticated ? { Authorization: "Bearer " + token } : undefined;
  if (!uri || !shown) {
    return (
      <View className="h-24 w-24 items-center justify-center rounded-xl bg-on-primary/10">
        <Text className="text-[11px] text-on-primary/70">图片暂不可用</Text>
      </View>
    );
  }
  const ratio = natural && natural.width > 0 && natural.height > 0 ? natural.width / natural.height : 0;
  const height = ratio > 0
    ? Math.min(USER_IMAGE_MAX_HEIGHT, Math.max(120, USER_IMAGE_WIDTH / ratio))
    : 160;
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="查看大图"
        onPress={() => setViewer(true)}
        className="overflow-hidden rounded-xl"
      >
        <Image
          source={{ uri: shown, ...(headers ? { headers } : {}) }}
          style={{ width: USER_IMAGE_WIDTH, height }}
          resizeMode="contain"
          onLoad={(event) => {
            const source = event.nativeEvent.source;
            if (source?.width && source?.height) setNatural({ width: source.width, height: source.height });
          }}
        />
      </Pressable>
      <ImageViewer visible={viewer} uri={shown} headers={headers} onClose={() => setViewer(false)} />
    </View>
  );
}

function resolveImageUrl(value?: string, base?: string): string | undefined {
  if (!value) return undefined;
  try { return base ? new URL(value, base).href : value; } catch { return undefined; }
}
