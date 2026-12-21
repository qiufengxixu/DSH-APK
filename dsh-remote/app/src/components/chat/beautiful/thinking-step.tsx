/** One thinking step as the desktop lists it: 「思考 · first line」, tap for the whole text. */
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { Text } from '../../../primitives/text';
import { useResolveClassNames } from 'uniwind';
import Svg, { Path } from 'react-native-svg';
import { useReducedMotionPreference } from '../../../hooks/use-reduced-motion';
import { ChevronDownGlyph } from '../../../primitives/agent-icons';
import { Disclosure } from '../../../primitives/disclosure';
import { ThinkingShimmer } from '../../loading-states';

/** The first meaningful line, trimmed to a one-line preview. */
function preview(reasoning: string): string {
  const line = reasoning
    .split('\n')
    .map((row) => row.trim())
    .find((row) => row.length > 0);
  if (!line) return '';
  return line.length > 72 ? line.slice(0, 72) + '…' : line;
}

export function ThinkingStep({ reasoning, active }: { reasoning: string; active: boolean }) {
  const [manualOpen, setManualOpen] = useState<boolean | undefined>();
  // 默认收起：整块是用户点开才挂载的，这里再点这一条才看全文。
  const open = manualOpen ?? false;
  const reduce = useReducedMotionPreference();
  const { color } = useResolveClassNames('text-muted');
  const first = preview(reasoning);
  return (
    <View className="w-full">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={open ? '收起这段思考' : '展开这段思考'}
        onPress={() => setManualOpen(!open)}
        className="min-h-11 flex-row items-center gap-2 py-1 active:bg-surface"
      >
        <Svg width={13} height={13} viewBox="0 0 24 24" fill={color}>
          <Path d="M12 2l2.4 7.2L22 12l-7.6 2.8L12 22l-2.4-7.2L2 12l7.6-2.8z" />
        </Svg>
        {active ? (
          <ThinkingShimmer className="text-[13px] leading-5 text-muted">思考</ThinkingShimmer>
        ) : (
          <Text className="text-[13px] font-medium leading-5 text-muted">思考</Text>
        )}
        {first && !active ? (
          <Text numberOfLines={1} className="min-w-0 flex-1 text-[13px] leading-5 text-muted">
            · {first}
          </Text>
        ) : <View className="flex-1" />}
        <View style={{ transform: [{ rotate: open ? '180deg' : '0deg' }] }}>
          <ChevronDownGlyph size={12} color={color} />
        </View>
      </Pressable>
      <Disclosure open={open} reduce={reduce}>
        <View className="mb-2 border-l border-border-strong py-1 pl-3 pr-1">
          <Text selectable className="text-[13px] leading-[21px] text-muted">{reasoning}</Text>
        </View>
      </Disclosure>
    </View>
  );
}
