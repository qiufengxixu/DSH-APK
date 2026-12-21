/**
 * 设置 → 其他 → 外观：壁纸、取景、毛玻璃、底板透明、字体增强、主题色。
 *
 * Wallpaper is picked with `expo-image-picker` (already in the app for chat
 * attachments) and copied into the app directory — the gallery original is never
 * touched, and one previous picture is kept so 换一张 is undoable. The frost is
 * the Image's own `blurRadius` plus a scrim, so no native module is involved.
 * Accent, surface alpha and text contrast are written into uniwind's CSS
 * variables, which every existing component already follows.
 */
import * as ImagePicker from 'expo-image-picker';
import { useState } from 'react';
import { Image, Pressable, ScrollView, View } from 'react-native';
import { Alert } from '../../lib/app-alert';
import { Text } from '../../primitives/text';
import { useResolveClassNames } from 'uniwind';

import {
  ACCENT_SWATCHES,
  DEFAULT_PRIMARY_LIGHT,
  normalizeHex,
  onPrimaryFor,
} from '../../lib/appearance';
import {
  previewAppearance,
  deleteWallpaperFromHistory,
  saveWallpaper,
  selectWallpaper,
  updateAppearance,
  useAppearance,
} from '../../lib/appearance-store';
import { AppButton } from '../common/app-button';
import { CheckIcon, ImageIcon } from '../common/icons';
import { SectionCard } from '../common/screen';
import { CropPicker } from './crop-picker';
import { PercentSlider } from './percent-slider';
import { Toggle } from './toggle';

export function AppearanceSettings() {
  const wallpaper = useAppearance((state) => state.wallpaper);
  const backgroundEnabled = useAppearance((state) => state.backgroundEnabled);
  const history = useAppearance((state) => state.history);
  // Which history thumbnail has its delete badge showing (long-press).
  const [armed, setArmed] = useState<string | undefined>(undefined);
  const blur = useAppearance((state) => state.blur);
  const scrim = useAppearance((state) => state.scrim);
  const surfaceOpacity = useAppearance((state) => state.surfaceOpacity);
  const strongText = useAppearance((state) => state.strongText);
  const primary = useAppearance((state) => state.primary);

  const { color: foregroundColor } = useResolveClassNames('text-foreground');
  const foreground = typeof foregroundColor === 'string' ? foregroundColor : undefined;

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const chooseWallpaper = () => {
    setBusy(true);
    setError(undefined);
    void (async () => {
      try {
        const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (!permission.granted) {
          setError('没有相册权限，请在系统设置里允许。');
          return;
        }
        const result = await ImagePicker.launchImageLibraryAsync({
          mediaTypes: ['images'],
          allowsMultipleSelection: false,
          quality: 0.85,
        });
        if (result.canceled) return;
        const asset = result.assets[0];
        if (!asset?.uri) {
          setError('没读到这张图片，换一张试试。');
          return;
        }
        await saveWallpaper(asset.uri, asset.width, asset.height);
      } catch (cause) {
        setError(cause instanceof Error && cause.message ? cause.message : '设置背景图失败，请重试。');
      } finally {
        setBusy(false);
      }
    })();
  };

  const pickAccent = (color: string) => {
    const next = normalizeHex(color);
    // The brand colour is stored as "no override", so 恢复默认 has a real meaning.
    void updateAppearance({ primary: next === DEFAULT_PRIMARY_LIGHT ? undefined : next });
  };

  return (
    <SectionCard title="外观" surfaceClassName="bg-surface/55">
      {/* While a delete badge is up, a touch anywhere else is "cancel" and does
          nothing else — the badge used to stay on screen until it was used. */}
      <View
        onStartShouldSetResponder={() => armed !== undefined}
        onResponderRelease={() => setArmed(undefined)}
        onResponderTerminate={() => setArmed(undefined)}
      >
      <View className="flex-row items-start justify-between gap-3">
        <View className="min-w-0 flex-1">
          <Text className="text-sm font-medium text-foreground">自定义背景</Text>
          <Text className="mt-1 text-[11px] leading-4 text-muted">
            关掉回到纯色界面，设置都保留。
          </Text>
        </View>
        <Toggle
          value={backgroundEnabled}
          label="自定义背景"
          onValueChange={(value) => void updateAppearance({ backgroundEnabled: value })}
        />
      </View>

      <View className="mt-3">
        <AppButton
          size="sm"
          variant={wallpaper && backgroundEnabled ? 'secondary' : 'tonal'}
          startIcon={ImageIcon}
          loading={busy}
          onPress={chooseWallpaper}
        >
          添加背景
        </AppButton>
      </View>

      {backgroundEnabled ? <CropPicker /> : null}

      {history.length > 0 ? (
        <View className="mt-3 border-t border-border pt-3">
          <Text className="text-sm text-muted">用过的背景</Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerClassName="mt-2 gap-2 pr-2"
          >
            {history.map((uri) => {
              const ready = armed === uri;
              return (
                <Pressable
                  key={uri}
                  accessibilityRole="button"
                  accessibilityLabel={ready ? '点右上角删除这张背景' : '换成这张背景'}
                  accessibilityHint="点按切换，长按显示删除"
                  onPress={() => {
                    // While a delete badge is showing, a tap is "cancel", never
                    // "switch": otherwise the badge stayed up and the picture
                    // changed under it.
                    if (armed !== undefined) {
                      setArmed(undefined);
                      return;
                    }
                    void selectWallpaper(uri);
                  }}
                  onLongPress={() => setArmed(uri)}
                  delayLongPress={350}
                  className="overflow-hidden rounded-xl border border-border"
                >
                  <Image
                    source={{ uri }}
                    style={{ width: 64, height: 64 }}
                    resizeMode="cover"
                    resizeMethod="resize"
                    fadeDuration={0}
                  />
                  {ready ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="删除这张背景"
                      hitSlop={8}
                      onPress={() => {
                        setArmed(undefined);
                        void deleteWallpaperFromHistory(uri);
                      }}
                      className="absolute right-0 top-0 h-6 w-6 items-center justify-center rounded-bl-lg bg-destructive"
                    >
                      <Text className="text-[13px] font-semibold text-white">×</Text>
                    </Pressable>
                  ) : null}
                </Pressable>
              );
            })}
          </ScrollView>
          <Text className="mt-1 text-[11px] leading-4 text-muted">点一下换成这张，长按可删除。</Text>
        </View>
      ) : null}

      {backgroundEnabled ? (
        <>
          <View className="mt-3 gap-1 border-t border-border pt-3">
            <PercentSlider
              label="背景模糊"
              value={blur}
              disabled={!wallpaper}
              onChange={(next) => previewAppearance({ blur: next })}
              onSlidingComplete={(next) => void updateAppearance({ blur: next })}
              hint="越高越糊。"
            />
            <PercentSlider
              label="背景遮罩"
              value={scrim}
              disabled={!wallpaper}
              onChange={(next) => previewAppearance({ scrim: next })}
              onSlidingComplete={(next) => void updateAppearance({ scrim: next })}
              hint="只压暗照片。"
            />
          </View>

          <View className="mt-3 gap-1 border-t border-border pt-3">
            <PercentSlider
              label="底板不透明"
              value={surfaceOpacity}
              onChange={(next) => previewAppearance({ surfaceOpacity: next })}
              onSlidingComplete={(next) => void updateAppearance({ surfaceOpacity: next })}
              hint="只影响卡片和输入框，往左更透。"
            />
            <View className="mt-2 flex-row items-center justify-between gap-3">
              <View className="min-w-0 flex-1">
                <Text className="text-sm font-medium text-foreground">字体增强</Text>
                <Text className="text-[11px] leading-4 text-muted">底板很透时打开，文字更清楚。</Text>
              </View>
              <Toggle
                value={strongText}
                label="字体增强"
                onValueChange={(value) => void updateAppearance({ strongText: value })}
              />
            </View>
          </View>
        </>
      ) : null}

      <View className="mt-3 border-t border-border pt-3">
        <Text className="text-sm font-medium text-foreground">主题色</Text>
        <Text className="mt-1 text-[11px] leading-4 text-muted">按钮、高亮和链接都用它。</Text>
        {/* Two even rows whatever the screen width: the palette is defined in hue
            order (red → violet) and split 7 + 7, each row spread edge to edge. */}
        {[ACCENT_SWATCHES.slice(0, 7), ACCENT_SWATCHES.slice(7)].map((row, rowIndex) => (
          <View key={rowIndex} className={(rowIndex === 0 ? 'mt-3' : 'mt-2.5') + ' flex-row justify-between'}>
            {row.map((swatch) => {
            // No stored accent means the brand blue is in use, which is the first
            // swatch — it has to look selected even though nothing is saved.
            const selected = (normalizeHex(primary) ?? DEFAULT_PRIMARY_LIGHT) === normalizeHex(swatch.color);
            return (
              <Pressable
                key={swatch.color}
                accessibilityRole="button"
                accessibilityLabel={'主题色 ' + swatch.label}
                accessibilityState={{ selected }}
                hitSlop={6}
                onPress={() => pickAccent(swatch.color)}
                className="items-center justify-center rounded-full"
                style={{
                  width: 34,
                  height: 34,
                  backgroundColor: swatch.color,
                  borderWidth: selected ? 2 : 0,
                  borderColor: foreground,
                }}
              >
                {selected ? <CheckIcon size={16} color={onPrimaryFor(swatch.color)} /> : null}
              </Pressable>
            );
            })}
          </View>
        ))}
        <View className="mt-3">
          <AppButton
            size="sm"
            variant="ghost"
            disabled={!primary}
            // 二次确认：主题色是调好的，误触一下回到默认很烦（0.4.72）。
            onPress={() =>
              Alert.alert('恢复默认颜色？', '主题色回到默认。', [
                { text: '取消', style: 'cancel' },
                {
                  text: '恢复默认',
                  style: 'destructive',
                  onPress: () => void updateAppearance({ primary: undefined }),
                },
              ])
            }
          >
            恢复默认颜色
          </AppButton>
        </View>
      </View>

      {error ? (
        <Text selectable className="mt-3 text-xs leading-5 text-destructive">
          {error}
        </Text>
      ) : null}
      </View>
    </SectionCard>
  );
}
