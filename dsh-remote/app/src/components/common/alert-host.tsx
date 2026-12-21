import { useSyncExternalStore } from 'react';
import { Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from 'react-native';
import { useResolveClassNames } from 'uniwind';

import { Text } from '../../primitives/text';
import { Overlay } from '../../primitives/overlay';
import {
  dismissAlert,
  getCurrentAlert,
  subscribeAlert,
  type AlertButton,
} from '../../lib/app-alert';
import { WallpaperPlate } from './wallpaper-plate';

function buttonTone(style: AlertButton['style']): string {
  if (style === 'destructive') return 'text-destructive';
  if (style === 'cancel') return 'text-muted';
  return 'text-primary';
}

/** Draws the queued `Alert` entries on the wallpaper instead of a native dialog. */
export function AlertHost() {
  const entry = useSyncExternalStore(subscribeAlert, getCurrentAlert, getCurrentAlert);
  const { width, height } = useWindowDimensions();
  const { color: foreground } = useResolveClassNames('text-foreground');
  if (entry === undefined) return null;
  const close = () => {
    if (entry.options?.cancelable === false) return;
    dismissAlert(entry.id);
  };
  const buttons = entry.buttons;
  const row = buttons.length > 1 && buttons.length <= 2;
  return (
    <Overlay visible onRequestClose={close}>
      <View className="flex-1 items-center justify-center px-6">
        <Pressable
          className="absolute inset-0 bg-black/45"
          accessibilityRole="button"
          accessibilityLabel="关闭提示"
          onPress={close}
        />
        <View
          className="w-full overflow-hidden rounded-3xl"
          style={{ width: Math.min(width - 48, 360) }}
        >
          <WallpaperPlate pointerEvents="none" style={StyleSheet.absoluteFill} />
          <View className="px-5 pb-4 pt-5">
            <Text accessibilityRole="header" className="text-base font-semibold leading-6 text-foreground">
              {entry.title ?? '提示'}
            </Text>
            {entry.message !== undefined && entry.message.length > 0 ? (
              <ScrollView
                style={{ maxHeight: Math.max(120, height * 0.42) }}
                contentContainerStyle={{ paddingTop: 8 }}
              >
                <Text selectable className="text-sm leading-5 text-foreground" style={{ color: foreground }}>
                  {entry.message}
                </Text>
              </ScrollView>
            ) : null}
            <View className={(row ? 'flex-row' : 'flex-col') + ' mt-5 gap-2'}>
              {buttons.map((button, index) => (
                <Pressable
                  key={index}
                  accessibilityRole="button"
                  accessibilityLabel={button.text ?? '好'}
                  onPress={() => dismissAlert(entry.id, button)}
                  className={
                    'min-h-11 items-center justify-center rounded-full border border-border-strong px-3 active:opacity-60' +
                    (row ? ' flex-1' : '')
                  }
                >
                  <Text className={'text-sm font-medium ' + buttonTone(button.style)}>
                    {button.text ?? '好'}
                  </Text>
                </Pressable>
              ))}
            </View>
          </View>
        </View>
      </View>
    </Overlay>
  );
}
