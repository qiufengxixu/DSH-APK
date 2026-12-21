import { View } from 'react-native';
import { Text } from '../../primitives/text';
import { useResolveClassNames } from 'uniwind';

import type { TranscriptItem } from '../../lib/transcript';
import { ClockIcon, WarningIcon } from '../common/icons';

export type NoticeRowItem = Extract<TranscriptItem, { kind: 'notice' }>;

/**
 * 电脑端的那条报错，在手机上也占一行（0.4.66）。
 *
 * 以前 `turn/end`（kind 不是 completed）和 `llm/retry` 走到 transcript 的
 * `default: break` 里被丢掉了：手机上要么一直转「运行中」，要么一轮突然结束、
 * 什么都没有。这里把它们渲染成一条低调但看得见的行 —— 标题写清是什么事，
 * 右边带 DSH 的错误码，下面一行是拆过 HTTP 前缀 / 外层 JSON 的人话（lib/notice.ts）。
 *
 * 细节文字可选中复制：报错常常要贴到别处去查。
 */
export function NoticeRow({ item }: { item: NoticeRowItem }) {
  const { color: danger } = useResolveClassNames('text-destructive');
  const { color: warn } = useResolveClassNames('text-warning');
  const { color: muted } = useResolveClassNames('text-muted');
  const tone = item.tone === 'error' ? danger : item.tone === 'warn' ? warn : muted;
  const titleClass =
    item.tone === 'error' ? 'text-destructive' : item.tone === 'warn' ? 'text-warning' : 'text-muted';
  const Icon = item.tone === 'info' ? ClockIcon : WarningIcon;
  const label =
    item.title + (item.reason ? ' · ' + item.reason : '') + (item.code ? ' · ' + item.code : '') +
    (item.detail ? '：' + item.detail : '');
  return (
    <View className="w-full px-4 py-1">
      <View
        accessible
        accessibilityLabel={label}
        className="flex-row items-start gap-2 rounded-lg border border-border bg-surface px-3 py-2"
      >
        <View className="mt-0.5">
          <Icon size={14} color={tone} />
        </View>
        <View className="flex-1">
          {/* 原因跟在标题后面、同一个颜色：一眼就能知道是「限流」还是「Key 无效」，
              不必读下面那段上游原文。 */}
          <Text className={'text-xs font-medium leading-4 ' + titleClass}>
            {item.title}
            {item.reason ? <Text className={titleClass}>{' · ' + item.reason}</Text> : null}
            {item.code ? <Text className="text-muted">{' · ' + item.code}</Text> : null}
          </Text>
          {item.detail ? (
            <Text selectable className="mt-0.5 text-[11px] leading-4 text-muted">
              {item.detail}
            </Text>
          ) : null}
        </View>
      </View>
    </View>
  );
}
