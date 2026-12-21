import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { Platform, Pressable, View, type ViewProps } from 'react-native';
import { Alert } from '../../lib/app-alert';
import { Text } from '../../primitives/text';
import { requireNativeView } from 'expo';
import * as Clipboard from 'expo-clipboard';
import { router } from 'expo-router';
import { useResolveClassNames } from 'uniwind';
import { useRemoteStore } from '../../lib/store';
import type { MessageFeedback } from '../../lib/types';
import { messageTimeLabel, messageUsageLabel } from '../../lib/message-metadata';
import type { AssistantMessageItem } from './assistant-message';
import { BranchIcon, CheckIcon, CopyIcon, QuoteIcon, ThumbDownIcon, ThumbUpIcon, UsageIcon, type CommonIconProps } from '../common/icons';

type Rating = 'positive' | 'negative';
type ActionsContext = { onQuote: (text: string) => void; feedback: Record<string, MessageFeedback>; rate: (id: string, rating: Rating) => Promise<void>; ready: boolean; showUsage: boolean };
const Context = createContext<ActionsContext | undefined>(undefined);

export function MessageActionsProvider({ sessionId, onQuote, showUsage = false, children }: { sessionId: string; onQuote: (text: string) => void; /** Desktop hides per-message usage unless the reader asks for it. */ showUsage?: boolean; children: ReactNode }) {
  const actions = useRemoteStore(s => s.actions);
  const supported = useRemoteStore(s => s.host?.capabilities?.messageFeedback === true);
  const [feedback, setFeedback] = useState<Record<string, MessageFeedback>>({});
  const [ready, setReady] = useState(!supported);
  const refresh = useCallback(async () => {
    const items = await actions.loadMessageFeedback(sessionId);
    setFeedback(Object.fromEntries(items.map(item => [item.messageId, item])));
  }, [actions, sessionId]);
  useEffect(() => {
    let active = true;
    if (!supported) return;
    void actions.loadMessageFeedback(sessionId).then(items => {
      if (active) setFeedback(Object.fromEntries(items.map(item => [item.messageId, item])));
    }).catch(() => undefined).finally(() => { if (active) setReady(true); });
    return () => { active = false; };
  }, [actions, sessionId, supported]);
  const rate = useCallback(async (id: string, rating: Rating) => {
    if (!supported) throw new Error('请更新电脑端 DSH Remote 插件，并启用 DSH 消息反馈服务。');
    const current = feedback[id];
    const next = current?.rating === rating ? null : rating;
    try {
      const result = await actions.rateMessage(sessionId, id, next, current?.version ?? null);
      setFeedback(all => {
        const copy = { ...all };
        if (next === null) delete copy[id];
        else if (result.version && result.rating) copy[id] = result as MessageFeedback;
        return copy;
      });
    } catch (error) { await refresh().catch(() => undefined); throw error; }
  }, [actions, sessionId, supported, refresh, feedback]);
  const value = useMemo(() => ({ onQuote, feedback, rate, ready, showUsage }), [onQuote, feedback, rate, ready, showUsage]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

type SelectionProps = ViewProps & {
  /** 原生视图接受的开关名。打包进 APK 的那份 Kotlin 用的是 `quoteEnabled`，
   *  仓库里后来改成了 `enabled`；两个都传，哪一份 APK 都能打开「引用」。 */
  enabled: boolean;
  quoteEnabled: boolean;
  onQuote: (event: { nativeEvent: { text: string } }) => void;
};
const NativeSelection: ComponentType<SelectionProps> | undefined = Platform.OS === 'android' ? requireNativeView('DshVoice') : undefined;

export function QuotableMessage({
  enabled,
  style,
  children,
}: {
  enabled: boolean;
  style?: ViewProps['style'];
  children: ReactNode;
}) {
  const context = useContext(Context);
  if (!NativeSelection) return <View style={style}>{children}</View>;
  const active = enabled && !!context;
  return (
    <NativeSelection
      // 不要写 `width: '100%'`：气泡是「按内容撑开 + max-w-86%」，百分比宽度在这种
      // 内容驱动的父容器里会绕回自身（0 宽），原生视图把 TextView 裁掉 —— 于是气泡
      // 高度正常、里面一个字都看不见，重进一次会话（重新测量一次）才好（用户
      // 2026-12-10：「对话框没显示内容…重新进一次会话就正常了」）。宽度交给内容决定就行。
      //
      // 切后台再回来时那层原生视图会留下坏的尺寸/绘制状态（用户 2026-12-13 第二次
      // 报同一症状）。0.4.87 只重建这一层没用，0.4.88 干脆把它去掉了（但那样自己发的
      // 消息就不能长按选中了，用户不同意）。现在的做法在**行**这一级：回到前台时由
      // `message-list.tsx` 把「自己发的消息行」整行重建一次（等价于「重进会话」，
      // 但只重建这几行），这一层随之重新测量 —— 见 `hooks/use-foreground-epoch.ts`。
      // 自己发的消息另外把这层放到整行外面（见 user-message-row.tsx）：气泡是
      // 按内容撑开的，这层如果直接包着文字，后台回来时会再次把 TextView 量成 0 宽；
      // 包在整行外面时宽度由列表行决定，不再依赖内容宽度。
      style={style}
      enabled={active}
      quoteEnabled={active}
      onQuote={event => context?.onQuote(event.nativeEvent.text)}
    >
      {children}
    </NativeSelection>
  );
}

function ActionButton({ label, Icon, onPress, color, selectedColor, selected, disabled }: {
  label: string;
  Icon: ComponentType<CommonIconProps>;
  onPress: () => void;
  color: CommonIconProps['color'];
  selectedColor: CommonIconProps['color'];
  selected?: boolean;
  disabled?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected, disabled }} disabled={disabled} onPress={onPress} hitSlop={4} className={'h-11 w-9 items-center justify-center rounded-lg active:bg-surface ' + (disabled ? 'opacity-40' : '')}><Icon size={18} color={selected ? selectedColor : color} /></Pressable>;
}

export function MessageActions({ item }: { item: AssistantMessageItem }) {
  const context = useContext(Context);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // 每行只解析一次颜色，不把 useResolveClassNames 放进每个按钮里：一行原来
  // 会额外挂 5 个主题订阅，进长会话时前十几行一起挂载，提交耗时到 40-60ms。
  const { color: muted } = useResolveClassNames('text-muted');
  const { color: primary } = useResolveClassNames('text-primary');
  useEffect(() => () => clearTimeout(timer.current), []);
  if (!context || item.streaming || item.text.trim().length === 0) return null;
  const { feedback, rate, ready } = context;
  const usageLabel = messageUsageLabel(item.usage);
  const timeLabel = messageTimeLabel(item.time);
  const run = async (task: () => Promise<unknown>) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true);
    try { await task(); } catch (error) { Alert.alert('操作未完成', error instanceof Error ? error.message : String(error)); }
    finally { busyRef.current = false; setBusy(false); }
  };
  const fork = async () => {
    // 只在点分支时才读 store，不在每一行都订阅 sessionId / actions。
    const { current, actions } = useRemoteStore.getState();
    const sessionId = current.sessionId;
    if (!sessionId || item.seq === undefined) throw new Error('此消息缺少历史序号，暂不能创建分支。');
    const result = await actions.forkSession(sessionId, item.seq);
    router.push({ pathname: '/session/[id]', params: { id: result.sessionId } });
  };
  return <View className="flex-row flex-wrap items-center py-1">
    <ActionButton label={copied ? '已复制消息' : '复制消息'} Icon={copied ? CheckIcon : CopyIcon} color={muted} selectedColor={primary} onPress={() => void run(async () => { await Clipboard.setStringAsync(item.text); setCopied(true); clearTimeout(timer.current); timer.current = setTimeout(() => setCopied(false), 1600); })} />
    {/* 选中文本 -> 引用 走系统选择菜单（见 QuotableMessage）；这条按钮保证选不中文本时也能引用整条。 */}
    <ActionButton label="引用这条消息" Icon={QuoteIcon} color={muted} selectedColor={primary} onPress={() => context.onQuote(item.text)} />
    <ActionButton label="好的回答" Icon={ThumbUpIcon} color={muted} selectedColor={primary} selected={feedback[item.id]?.rating === 'positive'} disabled={busy || !ready} onPress={() => void run(() => rate(item.id, 'positive'))} />
    <ActionButton label="坏的回答" Icon={ThumbDownIcon} color={muted} selectedColor={primary} selected={feedback[item.id]?.rating === 'negative'} disabled={busy || !ready} onPress={() => void run(() => rate(item.id, 'negative'))} />
    <ActionButton label="在新对话中分支" Icon={BranchIcon} color={muted} selectedColor={primary} disabled={busy || item.seq === undefined} onPress={() => void run(fork)} />
    {context.showUsage ? <View className="min-h-11 flex-row items-center gap-1 px-1"><UsageIcon size={18} color={muted} /><Text className="text-[10px] tabular-nums text-muted">{usageLabel}</Text></View> : null}
    {timeLabel ? <View className="min-h-11 justify-center px-1"><Text className="text-[10px] tabular-nums text-muted">{timeLabel}</Text></View> : null}
  </View>;
}
