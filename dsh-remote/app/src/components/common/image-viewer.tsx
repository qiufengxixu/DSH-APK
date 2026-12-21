/**
 * 图片大图预览：全屏、双指捏合缩放（1×–4×）、放大后单指拖动。
 *
 * 用 react-native-gesture-handler 的 Pinch/Pan + Reanimated 共享值实现 —— PanResponder
 * 在 Modal 里对多点触控不可靠（0.4.11/0.4.12 两次都捏不动），而这个 App 里
 * message-bubble / approval-card / menu 已经全用 RNGH，手势和线程都是一套。
 *
 * Modal 里必须自己包一层 GestureHandlerRootView，否则手势收不到 —— 这里用
 * `Overlay` 原语，它在 Android/iOS 上都会把内容放进独立的 gesture root。
 */
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { Pressable, View, useWindowDimensions } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';

import { Text } from '../../primitives/text';
import { Overlay } from '../../primitives/overlay';

const MAX_SCALE = 4;
const MIN_SCALE = 1;

export function ZoomableImage({
  uri,
  headers,
  width,
  height,
}: {
  uri: string;
  headers?: Record<string, string>;
  width: number;
  height: number;
}) {
  const scale = useSharedValue(1);
  const fromScale = useSharedValue(1);
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const fromX = useSharedValue(0);
  const fromY = useSharedValue(0);

  const pinch = Gesture.Pinch()
    .onBegin(() => {
      fromScale.value = scale.value;
    })
    .onUpdate((event) => {
      scale.value = Math.min(MAX_SCALE, Math.max(MIN_SCALE, fromScale.value * event.scale));
    })
    .onEnd(() => {
      // 捏回到 1× 附近时顺手把位移也归零，别留半截偏移。
      if (scale.value < 1.05) {
        scale.value = withTiming(1);
        x.value = withTiming(0);
        y.value = withTiming(0);
      }
    });

  // 单指只负责平移：捏合时让 Pinch 独占，避免两个手势互相抢。
  const pan = Gesture.Pan()
    .maxPointers(1)
    .onBegin(() => {
      fromX.value = x.value;
      fromY.value = y.value;
    })
    .onUpdate((event) => {
      if (scale.value <= 1) return;
      const limitX = Math.max(0, (width * (scale.value - 1)) / 2);
      const limitY = Math.max(0, (height * (scale.value - 1)) / 2);
      x.value = Math.min(limitX, Math.max(-limitX, fromX.value + event.translationX));
      y.value = Math.min(limitY, Math.max(-limitY, fromY.value + event.translationY));
    });

  // 双击也能放大/还原：捏合之外再给一种明显的放大方式。
  const doubleTap = Gesture.Tap()
    .numberOfTaps(2)
    .onEnd(() => {
      if (scale.value > 1.1) {
        scale.value = withTiming(1);
        x.value = withTiming(0);
        y.value = withTiming(0);
      } else {
        scale.value = withTiming(2.5);
      }
    });

  const gesture = Gesture.Simultaneous(pinch, pan, doubleTap);
  const zoomStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: x.value }, { translateY: y.value }, { scale: scale.value }],
  }));

  return (
    <GestureDetector gesture={gesture}>
      <View style={{ width, height }} className="items-center justify-center">
        <Animated.Image
          source={{ uri, ...(headers ? { headers } : {}) }}
          resizeMode="contain"
          style={[{ width, height }, zoomStyle]}
        />
      </View>
    </GestureDetector>
  );
}

export function ImageViewer({
  visible,
  uri,
  headers,
  name,
  onClose,
}: {
  visible: boolean;
  uri?: string;
  headers?: Record<string, string>;
  name?: string;
  onClose: () => void;
}) {
  const { width, height } = useWindowDimensions();
  return (
    <Overlay visible={visible} onRequestClose={onClose}>
      <View className="flex-1 bg-black/95">
        <View className="min-h-14 flex-row items-center gap-2 px-4">
          <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel="关闭大图" className="min-h-12 justify-center px-2">
            <Text className="text-white">关闭</Text>
          </Pressable>
          <Text numberOfLines={1} className="min-w-0 flex-1 text-sm text-white">
            {name ?? ''}
          </Text>
          <Text className="text-[11px] text-white/60">双击/双指缩放</Text>
        </View>
        {/* Mounted only while open, so every picture starts at 1× with no offset. */}
        {visible && uri ? (
          <ZoomableImage key={uri} uri={uri} headers={headers} width={width} height={height - 72} />
        ) : null}
        <View pointerEvents="none" className="absolute bottom-6 left-0 right-0 items-center">
          <Text className="text-[11px] text-white/60">双指捏合或双击放大，放大后单指拖动</Text>
        </View>
      </View>
    </Overlay>
  );
}
