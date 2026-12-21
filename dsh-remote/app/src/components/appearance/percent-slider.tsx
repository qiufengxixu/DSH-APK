/**
 * A 0–100 % slider built from core React Native only.
 *
 * The app ships without a slider module and the delivery flow swaps the JS
 * bundle, so a native slider cannot be added; a PanResponder over a 10 dp track
 * plus the accessibility actions TalkBack expects is enough for two settings.
 *
 * The percentage follows the finger, but the value is only handed back on
 * release: the setting it drives re-blurs the wallpaper image, which is far too
 * expensive to repeat on every move event.
 */
import { useRef, useState } from 'react';
import { PanResponder, View, type PanResponderInstance } from 'react-native';
import { Text } from '../../primitives/text';

import { clampPercent } from '../../lib/appearance';

/** How close to the knob a touch has to be to grab it (dp). */
const GRAB_RADIUS = 24;

export function PercentSlider({
  label,
  value,
  onChange,
  onSlidingComplete,
  disabled = false,
  hint,
}: {
  label: string;
  value: number;
  /** Live value while the knob moves; the release still commits. */
  onChange?: (value: number) => void;
  onSlidingComplete: (value: number) => void;
  disabled?: boolean;
  hint?: string;
}) {
  const percent = clampPercent(value);
  const [draft, setDraft] = useState<number | undefined>(undefined);
  const shown = draft ?? percent;

  const widthRef = useRef(0);
  const draftRef = useRef(shown);
  const completeRef = useRef(onSlidingComplete);
  const liveRef = useRef(onChange);
  const disabledRef = useRef(disabled);
  // Page X of the track's left edge, measured on touch-down. Move events only
  // carry an absolute `moveX`, and their `locationX` is unreliable on Android —
  // that is why dragging past the left end used to snap back instead of reaching 0.
  const originRef = useRef(0);
  draftRef.current = shown;
  completeRef.current = onSlidingComplete;
  liveRef.current = onChange;
  disabledRef.current = disabled;

  // Everything below reads through refs, so the responder is created once and
  // never goes stale between renders.
  const responder = useRef<PanResponderInstance | undefined>(undefined);
  if (!responder.current) {
    const pickAt = (x: number) => {
      const width = widthRef.current;
      if (width <= 0 || disabledRef.current) return;
      const next = clampPercent((x / width) * 100);
      if (next === draftRef.current) return;
      draftRef.current = next;
      setDraft(next);
      liveRef.current?.(next);
    };
    const finish = () => {
      setDraft(undefined);
      if (!disabledRef.current) completeRef.current(draftRef.current);
    };
    responder.current = PanResponder.create({
      // Only a touch that lands on the knob starts a drag. Taking the whole track
      // meant a finger passing over it while scrolling the settings page changed
      // the value; with this, the empty track stays a scroll surface.
      onStartShouldSetPanResponder: (event) => {
        if (disabledRef.current) return false;
        const width = widthRef.current;
        if (width <= 0) return false;
        const knobX = (clampPercent(draftRef.current) / 100) * width;
        return Math.abs(event.nativeEvent.locationX - knobX) <= GRAB_RADIUS;
      },
      onMoveShouldSetPanResponder: () => false,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (event) => {
        const { pageX, locationX } = event.nativeEvent;
        originRef.current = pageX - locationX;
        pickAt(locationX);
      },
      onPanResponderMove: (_event, gesture) => pickAt(gesture.moveX - originRef.current),
      onPanResponderRelease: finish,
      onPanResponderTerminate: finish,
    });
  }

  const step = (delta: number) => {
    if (disabledRef.current) return;
    completeRef.current(clampPercent(draftRef.current + delta));
  };

  return (
    <View className={disabled ? 'opacity-40' : ''}>
      <View className="flex-row items-baseline justify-between gap-3">
        <Text className="text-sm text-muted">{label}</Text>
        <Text className="text-xs text-muted" accessibilityLiveRegion="polite">
          {shown}%
        </Text>
      </View>
      <View className="h-10 justify-center px-2">
        <View
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={label}
          accessibilityValue={{ min: 0, max: 100, now: shown }}
          accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
          onAccessibilityAction={(event) => step(event.nativeEvent.actionName === 'increment' ? 5 : -5)}
          onLayout={(event) => {
            widthRef.current = event.nativeEvent.layout.width;
          }}
          className="relative h-10 justify-center"
          {...responder.current.panHandlers}
        >
          <View pointerEvents="none" className="h-1.5 overflow-hidden rounded-full bg-border">
            <View className="h-1.5 rounded-full bg-primary" style={{ width: shown + '%' }} />
          </View>
          <View
            pointerEvents="none"
            className="absolute h-4 w-4 rounded-full bg-primary"
            style={{ left: shown + '%', marginLeft: -8 }}
          />
        </View>
      </View>
      {hint ? <Text className="text-[11px] leading-4 text-muted">{hint}</Text> : null}
    </View>
  );
}
