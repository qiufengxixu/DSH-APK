import type { ReactNode } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { Text } from '../../primitives/text';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useResolveClassNames } from 'uniwind';

import { BackgroundToggle } from './background-toggle';
import { ScreenBackdrop } from './screen-backdrop';

/**
 * Full-screen themed frame with safe-area padding. Screens own their scrolling
 * so pull-to-refresh and keyboard handling stay explicit.
 *
 * The optional wallpaper (设置 → 外观) is drawn here, once per screen, so every
 * page follows the same setting without touching the individual layouts.
 */
export function ScreenFrame({ children, className = '' }: { children: ReactNode; className?: string }) {
  const insets = useSafeAreaInsets();
  return (
    <View className={'flex-1 bg-background ' + className}>
      <ScreenBackdrop />
      <View className="flex-1" style={{ paddingTop: insets.top, paddingBottom: insets.bottom }}>
        {children}
      </View>
    </View>
  );
}

/** Big screen title used by the list and settings screens. */
export function ScreenTitle({
  title,
  subtitle,
  right,
  left,
}: {
  title: string;
  subtitle?: string;
  right?: ReactNode;
  /**
   * 标题左边那一列（返回键 / 主页的鲸鱼，2026-12-12）。
   *
   * 它和标题、副标题在同一个 `items-center` 行里 —— 所以这一列的图标**垂直居中于
   * 「标题+副标题」两行的整体**，而不是只对齐标题那一行。设置页的返回键、项目页的鲸鱼
   * 都放在这里，两页左边那一列才会一模一样。
   */
  left?: ReactNode;
}) {
  return (
    <View className="flex-row items-center gap-3 px-4 pb-4 pt-4">
      {left}
      <View className="flex-1">
        <Text className="text-[26px] font-semibold leading-8 text-foreground" numberOfLines={1}>{title}</Text>
        {subtitle ? <Text className="mt-1 text-sm text-muted">{subtitle}</Text> : null}
      </View>
      <View className="flex-row items-center gap-2">
        {right}
        <BackgroundToggle />
      </View>
    </View>
  );
}

/** Section wrapper with an optional heading and footer. */
export function SectionCard({
  title,
  right,
  children,
  footer,
  className = '',
  surfaceClassName = 'bg-surface',
  titleClassName = 'uppercase',
}: {
  title?: string;
  /** Optional right-aligned control in the heading row. */
  right?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
  /** Override the fill, e.g. `bg-surface/55` to see the wallpaper while editing it. */
  surfaceClassName?: string;
  /** Text transform for the title; pass "" to keep the caller's casing (WorkBuddy). */
  titleClassName?: string;
}) {
  // How see-through `bg-surface` is comes from 设置 → 外观（底板不透明）, which
  // rewrites --color-surface itself, so every card follows one setting.
  return (
    <View className={surfaceClassName + ' rounded-2xl border border-border ' + className}>
      {title ? (
        <View className="flex-row items-center justify-between gap-3 border-b border-border px-4 py-3">
          <Text className={'min-w-0 flex-1 text-xs font-medium tracking-wide text-muted ' + titleClassName}>{title}</Text>
          {right}
        </View>
      ) : null}
      <View className="px-4 py-3">{children}</View>
      {footer ? <View className="border-t border-border px-4 py-3">{footer}</View> : null}
    </View>
  );
}

/** Centered spinner with a label, used while restoring a connection. */
export function LoadingView({ label, fill = true }: { label: string; fill?: boolean }) {
  const { color } = useResolveClassNames('text-primary');
  return (
    <View className={(fill ? 'flex-1 ' : '') + 'items-center justify-center gap-3 px-8'}>
      <ActivityIndicator color={typeof color === 'string' ? color : undefined} />
      <Text className="text-sm text-muted">{label}</Text>
    </View>
  );
}
