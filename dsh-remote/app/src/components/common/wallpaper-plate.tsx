/**
 * A plate that shows the *wallpaper* where the content behind it was.
 *
 * The header, the input capsule and the 提示条 hang over the scrolling
 * transcript. A plain translucent fill lets the message text show through; a
 * `BlurView` hides it but costs a full-screen GPU buffer per plate. Instead this
 * draws the same wallpaper, at the same place, on top of the content: the plate
 * becomes a window cut through the page.
 *
 * Following is built for latency, because a window that lags reads as broken:
 *
 * - the offset lives in Reanimated shared values, so moving the window never goes
 *   through a React render;
 * - while the plate is **actually moving** it re-measures once per animation
 *   frame, so the window rides the keyboard slide frame by frame;
 * - once nothing has moved for a few frames the loop stops and a slow timer takes
 *   over (one cheap measurement every 400 ms — that is the only cost when idle);
 * - the keyboard events, its own layout and a `remeasure` prop all kick the frame
 *   loop immediately instead of waiting for the timer.
 */
import { useCallback, useEffect, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import { Keyboard, StyleSheet, View, useWindowDimensions, type ViewProps } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue } from 'react-native-reanimated';
import { useUniwind } from 'uniwind';

import { blurRadiusFor, coverLayout, scrimColorFor, surfaceColorFor } from '../../lib/appearance';
import { useAppearance } from '../../lib/appearance-store';

/** Idle watchdog: one measurement, only while nothing is moving. */
const PLATE_IDLE_MS = 400;
/** Frames without movement before the frame loop stops again. */
const PLATE_STILL_FRAMES = 8;

export function WallpaperPlate({
  children,
  style,
  /** Anything that moves the plate without moving its parent (the keyboard). */
  remeasure,
  /** A plate that cannot move (the header) skips the timers. */
  fixed = false,
  ...rest
}: ViewProps & { children?: ReactNode; remeasure?: unknown; fixed?: boolean }) {
  const ref = useRef<ComponentRef<typeof View> | null>(null);
  const [ready, setReady] = useState(false);
  const offsetX = useSharedValue(0);
  const offsetY = useSharedValue(0);
  const frame = useRef<number | undefined>(undefined);
  const still = useRef(0);
  const last = useRef({ x: Number.NaN, y: Number.NaN });

  const wallpaper = useAppearance((state) => state.wallpaper);
  const backgroundEnabled = useAppearance((state) => state.backgroundEnabled);
  const aspect = useAppearance((state) => state.aspect);
  const focusX = useAppearance((state) => state.focusX);
  const focusY = useAppearance((state) => state.focusY);
  const zoom = useAppearance((state) => state.zoom);
  const blur = useAppearance((state) => state.blur);
  const scrim = useAppearance((state) => state.scrim);
  const { theme } = useUniwind();
  const dark = theme === 'dark';
  const { width, height } = useWindowDimensions();

  // `scheduleFrame` and `measureOnce` call each other; the loop goes through a
  // ref so neither has to be declared before the other.
  const measureRef = useRef<() => void>(() => undefined);

  const scheduleFrame = useCallback(() => {
    if (frame.current !== undefined) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined;
      measureRef.current();
    });
  }, []);

  const measureOnce = useCallback(() => {
    ref.current?.measureInWindow((x, y) => {
      const moved = Math.abs(x - last.current.x) > 0.5 || Math.abs(y - last.current.y) > 0.5;
      last.current = { x, y };
      // Shared values: the window slides on the UI thread, no React render.
      offsetX.value = x;
      offsetY.value = y;
      setReady(true);
      if (moved) still.current = 0;
      else still.current += 1;
      if (still.current < PLATE_STILL_FRAMES) scheduleFrame();
    });
  }, [offsetX, offsetY, scheduleFrame]);
  useEffect(() => {
    measureRef.current = measureOnce;
  }, [measureOnce]);

  /** Start (or keep) the frame loop right now. */
  const kick = useCallback(() => {
    still.current = 0;
    scheduleFrame();
  }, [scheduleFrame]);

  useEffect(() => {
    kick();
    if (fixed) return;
    const idle = setInterval(measureOnce, PLATE_IDLE_MS);
    const show = Keyboard.addListener('keyboardDidShow', kick);
    const hide = Keyboard.addListener('keyboardDidHide', kick);
    return () => {
      clearInterval(idle);
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
      frame.current = undefined;
      show.remove();
      hide.remove();
    };
  }, [kick, measureOnce, width, height, remeasure, fixed]);

  const crop = coverLayout({ containerWidth: width, containerHeight: height, aspect, focusX, focusY, zoom });
  // Laid out as if it filled the window, then shifted by the plate's own offset,
  // so it lines up with ScreenBackdrop behind it.
  const imageStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: -offsetX.value }, { translateY: -offsetY.value }],
  }));

  const showWallpaper = backgroundEnabled && wallpaper !== undefined && ready;
  // A plate that is about to show the photo must not paint its solid fallback
  // first: on a card that mounts later (the download box) that read as a white
  // block flashing for a frame. Until the window position is known it stays
  // transparent; only the no-wallpaper case paints right away.
  const wantsWallpaper = backgroundEnabled && wallpaper !== undefined;

  return (
    <View
      ref={ref}
      onLayout={() => {
        measureOnce();
        if (!fixed) kick();
      }}
      {...rest}
      style={style}
    >
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, { overflow: 'hidden' }]}>
        {showWallpaper ? (
          <>
            <Animated.Image
              source={{ uri: wallpaper }}
              style={[
                {
                  position: 'absolute',
                  width: crop.width,
                  height: crop.height,
                  left: crop.left,
                  top: crop.top,
                },
                imageStyle,
              ]}
              resizeMode="cover"
              resizeMethod="resize"
              blurRadius={blurRadiusFor(blur)}
              fadeDuration={0}
              accessibilityIgnoresInvertColors
            />
            {/* Same scrim as the backdrop, so the plate is a real window. */}
            <View style={[StyleSheet.absoluteFill, { backgroundColor: scrimColorFor(scrim, dark) }]} />
          </>
        ) : wantsWallpaper ? null : (
          // No wallpaper, or the switch is off: the plate is still a plate. It
          // renders solid here, because a transparent one would put text on text.
          <View style={[StyleSheet.absoluteFill, { backgroundColor: surfaceColorFor(100, dark) }]} />
        )}
      </View>
      {children}
    </View>
  );
}
