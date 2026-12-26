/**
 * feedback-sheet.tsx - 设置 → 关于 → 「反馈问题」的底部弹层。
 *
 * 渠道顺序来自 lib/feedback.ts 的 FEEDBACK_CHANNELS（B 站私信 → QQ 邮箱 → GitHub
 * Issues），最后一行把诊断信息复制到剪贴板。弹层底板用 WallpaperPlate，不铺纯色。
 */
import * as Clipboard from 'expo-clipboard';
import { useEffect, useRef, useState } from 'react';
import { Linking, Modal, Pressable, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useResolveClassNames } from 'uniwind';

import { Alert } from '../../lib/app-alert';
import {
  BILIBILI_UID,
  FEEDBACK_CHANNELS,
  QQ_EMAIL,
  feedbackChannelUrl,
  feedbackCopyText,
  type FeedbackChannelId,
} from '../../lib/feedback';
import { Text } from '../../primitives/text';
import { AppButton } from './app-button';
import { CheckIcon, ChevronRightIcon, CopyIcon } from './icons';
import { WallpaperPlate } from './wallpaper-plate';

export function FeedbackSheet({
  visible,
  diagnostics,
  onClose,
}: {
  visible: boolean;
  /** buildFeedbackDiagnostics() 的结果；不含任何凭据。 */
  diagnostics: string;
  onClose: () => void;
}) {
  // 不显示时不挂载：每次打开都是新的一份「已复制」状态。
  if (!visible) return null;
  return <SheetBody diagnostics={diagnostics} onClose={onClose} />;
}

const FAILED_COPY: Record<FeedbackChannelId, string> = {
  bilibili: '请手动打开 B 站搜索 UID ' + BILIBILI_UID + ' 后私信。',
  'qq-email': '可以点「复制诊断信息」，再发到 ' + QQ_EMAIL + '。',
  github: '请在浏览器打开 GitHub Issues 新建页面。',
};

function SheetBody({ diagnostics, onClose }: { diagnostics: string; onClose: () => void }) {
  const insets = useSafeAreaInsets();
  const { color: mutedColor } = useResolveClassNames('text-muted');
  const { color: primaryColor } = useResolveClassNames('text-primary');
  const [copied, setCopied] = useState(false);
  const [copiedChannel, setCopiedChannel] = useState<FeedbackChannelId | undefined>();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const channelTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => {
    if (timer.current !== undefined) clearTimeout(timer.current);
    if (channelTimer.current !== undefined) clearTimeout(channelTimer.current);
  }, []);

  const openChannel = (channel: FeedbackChannelId) => {
    // 点哪个渠道就顺手复制它的关键内容（UID / 邮箱 / 网址），没装对应 App 也能直接粘贴。
    void Clipboard.setStringAsync(feedbackCopyText(channel))
      .then(() => {
        setCopiedChannel(channel);
        if (channelTimer.current !== undefined) clearTimeout(channelTimer.current);
        channelTimer.current = setTimeout(() => setCopiedChannel(undefined), 2000);
      })
      .catch(() => {
        Alert.alert('复制失败', '请稍后再试。');
      });
    void Linking.openURL(feedbackChannelUrl(channel, diagnostics)).catch(() => {
      Alert.alert('打不开链接', FAILED_COPY[channel]);
    });
  };

  const copy = async () => {
    try {
      await Clipboard.setStringAsync(diagnostics);
      setCopied(true);
      if (timer.current !== undefined) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      Alert.alert('复制失败', '请稍后再试。');
    }
  };

  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={onClose}>
      <View className="flex-1 justify-end bg-black/40">
        <Pressable accessibilityRole="button" accessibilityLabel="关闭" className="flex-1" onPress={onClose} />
        <WallpaperPlate
          className="gap-3 overflow-hidden rounded-t-3xl border-t border-border px-4 pt-4"
          style={{ paddingBottom: Math.max(insets.bottom, 12) + 8 }}
        >
          <Text className="text-base font-semibold text-foreground">反馈问题</Text>
          <Text className="text-xs leading-5 text-muted">优先按从上到下选择反馈方式</Text>

          <View className="gap-2">
            {FEEDBACK_CHANNELS.map((channel) => {
              const copiedNow = copiedChannel === channel.id;
              const note =
                channel.id === 'bilibili'
                  ? (copiedNow ? '已复制 UID ' : 'UID ') + BILIBILI_UID
                  : channel.id === 'qq-email'
                    ? (copiedNow ? '已复制 ' : '') + QQ_EMAIL
                    : (copiedNow ? '已复制网址' : '需要 GitHub 账号；Issue 是公开的');
              return (
                <Pressable
                  key={channel.id}
                  accessibilityRole="button"
                  accessibilityLabel={channel.label}
                  onPress={() => openChannel(channel.id)}
                  className="min-h-12 flex-row items-center gap-3 rounded-xl border border-border px-3 py-2 active:opacity-70"
                >
                  <View className="flex-1 gap-0.5">
                    <Text className="text-sm font-medium text-foreground">{channel.label}</Text>
                    <Text className="text-[11px] text-muted">{note}</Text>
                  </View>
                  <ChevronRightIcon size={14} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
                </Pressable>
              );
            })}
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="复制诊断信息"
            onPress={() => void copy()}
            className="min-h-12 flex-row items-center justify-center gap-2 rounded-xl border border-border px-3 py-2 active:opacity-70"
          >
            {copied
              ? <CheckIcon size={16} color={typeof primaryColor === 'string' ? primaryColor : undefined} />
              : <CopyIcon size={16} color={typeof mutedColor === 'string' ? mutedColor : undefined} />}
            <Text className={'text-sm font-medium ' + (copied ? 'text-primary' : 'text-foreground')}>
              {copied ? '已复制' : '复制诊断信息'}
            </Text>
          </Pressable>

          <AppButton size="sm" variant="ghost" onPress={onClose}>
            关闭
          </AppButton>
        </WallpaperPlate>
      </View>
    </Modal>
  );
}
