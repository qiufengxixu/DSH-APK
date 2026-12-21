/**
 * A small on/off switch.
 *
 * `Switch` from React Native cannot take a className under uniwind, and the two
 * toggles in 外观 are the only ones in the app; a Pressable track is both
 * themeable and reachable for TalkBack (role="switch").
 *
 * 轨道不用实心 primary（壁纸开着时那块 48×28 就是一张纯色贴纸，用户 2026-12-10）：
 * 开 = primary 描边 + 15% 染色，关 = 灰描边 + 5% 染色；滑块仍是实心小圆点（控件零件）。
 */
import { Pressable, View } from 'react-native';

export function Toggle({
  value,
  onValueChange,
  label,
  disabled = false,
}: {
  value: boolean;
  onValueChange: (value: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      hitSlop={8}
      onPress={() => onValueChange(!value)}
      className={
        'h-7 w-12 justify-center rounded-full border ' +
        (value ? 'border-primary bg-primary/15' : 'border-border-strong bg-foreground/5')
      }
    >
      <View
        className={'h-5 w-5 rounded-full ' + (value ? 'bg-primary' : 'bg-border-strong')}
        style={{ marginLeft: value ? 26 : 4 }}
      />
    </Pressable>
  );
}
