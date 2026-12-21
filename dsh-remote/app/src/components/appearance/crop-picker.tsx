/**
 * 取景窗：整张照片 + 手机屏幕比例的白框。
 *
 * 窗口就是照片本身（按 1× 缩放到卡片里，形状和照片一样），所以照片永远铺满窗口，
 * 任何缩放、任何取景都不会露出空档。白框＝手机屏幕，画在照片中间：框里是照片原本的
 * 亮度，框外压暗；框里看到的严格等于手机上看到的（同一份 `coverLayout(屏幕)`）。
 *
 * 拖动：照片比窗口大时照片跟手滑动（框不动）；1× 时照片正好铺满、滑不动，于是白框
 * 跟着手指走，手指底下的画面依旧跟手。双指以中点为锚缩放（1×–3×）。每次移动推到
 * store（`previewWallpaperCrop`，不落盘），松手才提交（`setWallpaperCrop`），顺带
 * 记住这张照片的取景。
 */
import { useRef, useState } from 'react';
import {
  Image,
  PanResponder,
  Pressable,
  View,
  useWindowDimensions,
  type PanResponderInstance,
} from 'react-native';
import { useUniwind } from 'uniwind';

import { Text } from '../../primitives/text';
import {
  MIN_ZOOM,
  blurRadiusFor,
  clampUnit,
  coverLayout,
  cropStageLayout,
  scrimColorFor,
  zoomAround,
  type CropStageLayout,
  type WallpaperCrop,
} from '../../lib/appearance';
import { previewWallpaperCrop, setWallpaperCrop, useAppearance } from '../../lib/appearance-store';

/** Tallest the stage may get in dp; the picture decides the actual height. */
const MAX_STAGE_HEIGHT = 340;

/** 框外压暗：框外那部分照片。 */
const FRAME_DIM = 'rgba(0,0,0,0.45)';

/**
 * 框外的照片还要半透明：压暗之后仍能透出设置页的底色，才不会像一块贴上去的暗板。
 * 框内另有一份不透明的同一张图，所以框里看到的还是手机上的原色。
 */
const OUTSIDE_OPACITY = 0.5;

/** White selection frame. */
const FRAME_BORDER = 2;
const FRAME_RADIUS = 6;

/** The framing on screen right now. */
function currentCrop(): WallpaperCrop {
  const { focusX, focusY, zoom } = useAppearance.getState();
  return { x: focusX, y: focusY, zoom };
}

export function CropPicker() {
  const wallpaper = useAppearance((state) => state.wallpaper);
  const aspect = useAppearance((state) => state.aspect);
  const focusX = useAppearance((state) => state.focusX);
  const focusY = useAppearance((state) => state.focusY);
  const zoom = useAppearance((state) => state.zoom);
  const blur = useAppearance((state) => state.blur);
  const scrim = useAppearance((state) => state.scrim);
  const { theme } = useUniwind();
  const dark = theme === 'dark';
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();

  const [availableWidth, setAvailableWidth] = useState(0);
  const aspectRef = useRef(aspect);
  aspectRef.current = aspect;
  // The phone the crop is computed for, and the stage layout of the last render.
  const screenRef = useRef({ width: screenWidth, height: screenHeight });
  screenRef.current = { width: screenWidth, height: screenHeight };
  const layoutRef = useRef<CropStageLayout | undefined>(undefined);
  // Framing when the finger(s) went down. Gestures report distance since then, so
  // everything is measured from that point instead of accumulating per frame.
  const startRef = useRef<WallpaperCrop>({ x: focusX, y: focusY, zoom });
  const pinchRef = useRef<{ distance: number; crop: WallpaperCrop } | undefined>(undefined);
  const originRef = useRef({ x: 0, y: 0 });
  // Zero of the pan gesture; moved when a pinch hands over to a drag.
  const panBase = useRef({ dx: 0, dy: 0 });
  // Only a finger that lands inside the white frame may move anything: touching the
  // dimmed photo around it must not change the framing.
  const dragAllowed = useRef(false);

  const responder = useRef<PanResponderInstance | undefined>(undefined);
  if (!responder.current) {
    /** Two fingers: zoom around the point between them, live. */
    const pinch = (touches: { pageX: number; pageY: number }[]) => {
      const [a, b] = touches;
      const layout = layoutRef.current;
      if (!a || !b || !layout || !(layout.scale > 0)) return;
      const distance = Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY);
      if (pinchRef.current === undefined) {
        pinchRef.current = { distance, crop: currentCrop() };
        return;
      }
      const started = pinchRef.current;
      if (started.distance <= 0) return;
      // The midpoint as a *phone* pixel: the picture is `coverLayout(屏幕)` scaled
      // by `scale`, so undo the picture's own offset and that scale first.
      const focalX = ((a.pageX + b.pageX) / 2 - originRef.current.x - layout.image.left) / layout.scale;
      const focalY = ((a.pageY + b.pageY) / 2 - originRef.current.y - layout.image.top) / layout.scale;
      const screen = screenRef.current;
      previewWallpaperCrop(
        zoomAround({
          containerWidth: screen.width,
          containerHeight: screen.height,
          aspect: aspectRef.current,
          crop: started.crop,
          focalX,
          focalY,
          zoom: started.crop.zoom * (distance / started.distance),
        }),
      );
    };
    /** One finger: move the picture behind the fixed frame, 1:1 with the drag. */
    const move = (dx: number, dy: number) => {
      const layout = layoutRef.current;
      if (!layout || !(layout.scale > 0)) return;
      const screen = screenRef.current;
      // The drag happened in stage pixels; the crop lives in phone pixels.
      const dxPhone = dx / layout.scale;
      const dyPhone = dy / layout.scale;
      const box = coverLayout({
        containerWidth: screen.width,
        containerHeight: screen.height,
        aspect: aspectRef.current,
        focusX: 0.5,
        focusY: 0.5,
        zoom: startRef.current.zoom,
      });
      // Only an axis with picture to spare can be dragged.
      const overX = box.width - screen.width;
      const overY = box.height - screen.height;
      previewWallpaperCrop({
        // `coverLayout`'s left/top get more negative as the focus grows, so the
        // picture follows the finger only when the drag is subtracted.
        x: overX > 1 ? clampUnit(startRef.current.x - dxPhone / overX) : startRef.current.x,
        y: overY > 1 ? clampUnit(startRef.current.y - dyPhone / overY) : startRef.current.y,
        zoom: startRef.current.zoom,
      });
    };
    const finish = () => {
      const crop = currentCrop();
      pinchRef.current = undefined;
      void setWallpaperCrop(crop);
    };
    responder.current = PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (event) => {
        const { pageX, pageY, locationX, locationY } = event.nativeEvent;
        originRef.current = { x: pageX - locationX, y: pageY - locationY };
        // 只有按在白框里面才能拖：按在框外的暗色照片上什么都不该动。
        const layout = layoutRef.current;
        dragAllowed.current = !!layout
          && locationX >= layout.frame.left
          && locationX <= layout.frame.left + layout.frame.width
          && locationY >= layout.frame.top
          && locationY <= layout.frame.top + layout.frame.height;
        startRef.current = currentCrop();
        pinchRef.current = undefined;
        panBase.current = { dx: 0, dy: 0 };
      },
      onPanResponderMove: (event, gesture) => {
        if (!dragAllowed.current) return;
        const touches = event.nativeEvent.touches;
        if (touches !== undefined && touches.length >= 2) {
          pinch(touches as unknown as { pageX: number; pageY: number }[]);
          return;
        }
        if (pinchRef.current !== undefined) {
          // A pinch that lost a finger hands over to a pan: the hand-over point
          // becomes the new zero, otherwise the picture jumps by the whole pinch.
          pinchRef.current = undefined;
          startRef.current = currentCrop();
          panBase.current = { dx: gesture.dx, dy: gesture.dy };
        }
        move(gesture.dx - panBase.current.dx, gesture.dy - panBase.current.dy);
      },
      onPanResponderRelease: finish,
      onPanResponderTerminate: finish,
    });
  }

  if (!wallpaper) return null;

  // The wrapper is measured; before the first layout, guess the card's width so
  // the frame is already in the right place instead of jumping on mount.
  const layout = cropStageLayout({
    availableWidth: availableWidth || Math.max(160, screenWidth - 64),
    maxHeight: MAX_STAGE_HEIGHT,
    screenWidth,
    screenHeight,
    aspect,
    crop: { x: focusX, y: focusY, zoom },
  });
  layoutRef.current = layout;
  const { frame, image, stage } = layout;
  const inside = {
    left: frame.left + FRAME_BORDER,
    top: frame.top + FRAME_BORDER,
    width: Math.max(0, frame.width - FRAME_BORDER * 2),
    height: Math.max(0, frame.height - FRAME_BORDER * 2),
  };
  // 压暗只盖在照片上：照片被拖到边上露出来的那部分，直接让设置页的底色透出来，
  // 而不是压出一块黑。
  const photoLeft = Math.max(0, image.left);
  const photoTop = Math.max(0, image.top);
  const photoRight = Math.min(stage.width, image.left + image.width);
  const photoBottom = Math.min(stage.height, image.top + image.height);
  const frameRight = frame.left + frame.width;
  const frameBottom = frame.top + frame.height;
  const band = (left: number, top: number, right: number, bottom: number) => ({
    position: 'absolute' as const,
    left,
    top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
    backgroundColor: FRAME_DIM,
  });
  const bands = [
    band(photoLeft, photoTop, photoRight, Math.min(photoBottom, frame.top)),
    band(photoLeft, Math.max(photoTop, frameBottom), photoRight, photoBottom),
    band(photoLeft, Math.max(photoTop, frame.top), Math.min(photoRight, frame.left), Math.min(photoBottom, frameBottom)),
    band(Math.max(photoLeft, frameRight), Math.max(photoTop, frame.top), photoRight, Math.min(photoBottom, frameBottom)),
  ];

  return (
    <View className="mt-3">
      <View className="flex-row items-center justify-between">
        <Text className="text-sm text-muted">取景</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="取景居中"
          hitSlop={8}
          onPress={() => {
            const keep = currentCrop().zoom;
            void setWallpaperCrop({ x: 0.5, y: 0.5, zoom: keep });
          }}
          className="min-h-8 justify-center rounded-full px-2 active:opacity-60"
        >
          <Text className="text-xs text-primary">居中</Text>
        </Pressable>
      </View>
      <View
        className="mt-1 items-center"
        onLayout={(event) => {
          setAvailableWidth(event.nativeEvent.layout.width);
        }}
      >
        <View
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={'背景取景，当前放大 ' + zoom.toFixed(1) + ' 倍。白框内是手机上的效果，拖动可移，双指可缩放'}
          accessibilityValue={{ min: Math.round(MIN_ZOOM * 10), max: 30, now: Math.round(zoom * 10) }}
          accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
          onAccessibilityAction={(event) => {
            const step = event.nativeEvent.actionName === 'increment' ? 0.5 : -0.5;
            const here = currentCrop();
            void setWallpaperCrop({ ...here, zoom: here.zoom + step });
          }}
          style={{ width: stage.width, height: stage.height }}
          className="overflow-hidden"
          {...responder.current.panHandlers}
        >
          {/* 1. The picture behind the frame, semi-transparent: outside the frame it
                 is dimmed *and* lets the settings page through, so it never reads as
                 a solid dark panel. */}
          <Image
            source={{ uri: wallpaper }}
            style={{
              position: 'absolute',
              width: image.width,
              height: image.height,
              left: image.left,
              top: image.top,
              opacity: OUTSIDE_OPACITY,
            }}
            resizeMode="cover"
            resizeMethod="resize"
            blurRadius={blurRadiusFor(blur)}
            fadeDuration={0}
          />
          {/* 2. Four dim bands: everything outside the white frame is the same
                 picture, just darker — QQ's avatar crop. They stop at the photo's
                 own edge, so no dark box is painted over the page. */}
          {bands.map((style, index) => (
            <View key={index} pointerEvents="none" style={style} />
          ))}
          {/* 3. 框内再画一份不透明的同一张照片：压暗和半透明都只作用在框外，
                 框里仍是手机上看到的原色。 */}
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              left: frame.left,
              top: frame.top,
              width: frame.width,
              height: frame.height,
              borderRadius: FRAME_RADIUS,
              overflow: 'hidden',
            }}
          >
            <Image
              source={{ uri: wallpaper }}
              style={{
                position: 'absolute',
                left: image.left - frame.left,
                top: image.top - frame.top,
                width: image.width,
                height: image.height,
              }}
              resizeMode="cover"
              resizeMethod="resize"
              blurRadius={blurRadiusFor(blur)}
              fadeDuration={0}
            />
          </View>
          {/* 4. 背景遮罩 previewed inside the frame, exactly like the phone lays it. */}
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              left: inside.left,
              top: inside.top,
              width: inside.width,
              height: inside.height,
              borderRadius: FRAME_RADIUS - FRAME_BORDER,
              backgroundColor: scrimColorFor(scrim, dark),
            }}
          />
          {/* 5. The frame itself: 手机可见范围. */}
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              left: frame.left,
              top: frame.top,
              width: frame.width,
              height: frame.height,
              borderWidth: FRAME_BORDER,
              borderColor: '#ffffff',
              borderRadius: FRAME_RADIUS,
            }}
          />
        </View>
      </View>
      <Text className="mt-1 text-[11px] leading-4 text-muted">
        白框里就是手机显示的样子，框外压暗的是照片多出来的部分。拖动移位，双指捏合放大（1×–3×）。
      </Text>
    </View>
  );
}
