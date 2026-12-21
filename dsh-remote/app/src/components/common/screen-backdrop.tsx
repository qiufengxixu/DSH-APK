/**
 * The frosted wallpaper layer that sits behind a screen's content.
 *
 * It is one static `<Image>` with the React Native `blurRadius` (Fresco's native
 * blur on Android) plus a translucent scrim of the theme's own background colour.
 * Because the blur happens once on decode, scrolling costs nothing — unlike a
 * live backdrop blur, which would have to re-render the whole frame.
 *
 * The picture is scaled to cover the screen and then shifted by the crop focus
 * from 设置 → 外观（取景）, which is what lets the centre crop be replaced by
 * 「this part of my photo」.
 *
 * Renders nothing when no wallpaper is set, so every screen keeps the exact
 * look it had before.
 */
import { Image, StyleSheet, View, useWindowDimensions } from 'react-native';
import { useUniwind } from 'uniwind';

import { blurRadiusFor, coverLayout, scrimColorFor } from '../../lib/appearance';
import { useAppearance } from '../../lib/appearance-store';

export function ScreenBackdrop() {
  const wallpaper = useAppearance((state) => state.wallpaper);
  const backgroundEnabled = useAppearance((state) => state.backgroundEnabled);
  const aspect = useAppearance((state) => state.aspect);
  const focusX = useAppearance((state) => state.focusX);
  const focusY = useAppearance((state) => state.focusY);
  const zoom = useAppearance((state) => state.zoom);
  const blur = useAppearance((state) => state.blur);
  const scrim = useAppearance((state) => state.scrim);
  const { theme } = useUniwind();
  const { width, height } = useWindowDimensions();

  if (!wallpaper || !backgroundEnabled) return null;

  const crop = coverLayout({ containerWidth: width, containerHeight: height, aspect, focusX, focusY, zoom });

  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, { overflow: 'hidden' }]}>
      <Image
        source={{ uri: wallpaper }}
        style={{ position: 'absolute', width: crop.width, height: crop.height, left: crop.left, top: crop.top }}
        resizeMode="cover"
        // `resize` keeps a 12 MP photo from being decoded at full size: Fresco
        // downsamples it to the view before blurring.
        resizeMethod="resize"
        blurRadius={blurRadiusFor(blur)}
        fadeDuration={0}
        accessibilityIgnoresInvertColors
      />
      <View
        style={[StyleSheet.absoluteFill, { backgroundColor: scrimColorFor(scrim, theme === 'dark') }]}
      />
    </View>
  );
}
