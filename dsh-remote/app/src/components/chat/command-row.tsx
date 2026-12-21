import { useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from '../../primitives/text';
import { useResolveClassNames } from "uniwind";

import type { TranscriptItem } from "../../lib/transcript";
import { localizeCommandOutcome } from "../../lib/commands";
import { CheckIcon, CloseIcon } from "../common/icons";
import { DotsGrid } from "./beautiful/loading-state";

export type CommandRowItem = Extract<TranscriptItem, { kind: "command" }>;

/** Outcome lines longer than this fold to four lines until tapped. */
const LONG_TEXT = 140;

/**
 * One slash command and what it returned.
 *
 * DSH logs `/compact` (and every other command) as `command/run` plus
 * `command/done` events outside any turn, so this row is the only place the
 * phone can show the outcome the desktop prints under the composer.
 */
export function CommandRow({ item }: { item: CommandRowItem }) {
  const [expanded, setExpanded] = useState(false);
  const { color: ok } = useResolveClassNames("text-success");
  const { color: failed } = useResolveClassNames("text-destructive");
  const text = localizeCommandOutcome(item.text ?? "");
  const long = text.length > LONG_TEXT || text.split("\n").length > 4;
  const label = `/${item.name}，${item.status === "running" ? "执行中" : item.status === "error" ? "失败" : "完成"}`;
  const body = item.status === "error" ? "text-destructive" : "text-muted";
  return (
    <View className="w-full px-4 py-1">
      <Pressable
        accessibilityRole={long ? "button" : undefined}
        accessibilityLabel={label}
        accessibilityState={long ? { expanded } : undefined}
        disabled={!long}
        onPress={() => setExpanded((open) => !open)}
        className="min-h-11 flex-row items-center gap-2 rounded-lg py-1.5 active:bg-surface"
      >
        <View className="rounded-md border border-border bg-surface px-2 py-1">
          <Text className="text-xs font-medium leading-4 text-foreground" numberOfLines={1}>
            /{item.name}
            {item.args ? <Text className="text-muted"> {item.args}</Text> : null}
          </Text>
        </View>
        <View className="flex-1" />
        {item.status === "running" ? (
          <DotsGrid />
        ) : item.status === "error" ? (
          <CloseIcon size={14} color={failed} />
        ) : (
          <CheckIcon size={14} color={ok} />
        )}
      </Pressable>
      <Text
        selectable
        numberOfLines={long && !expanded ? 4 : undefined}
        className={`ml-2 border-l border-border pl-3 text-xs leading-5 ${body}`}
      >
        {text.length > 0 ? text : item.status === "running" ? "执行中" : "已完成"}
      </Text>
      {long && expanded ? (
        <Pressable accessibilityRole="button" onPress={() => setExpanded(false)} className="ml-2 min-h-9 justify-center">
          <Text className="text-xs text-primary">收起</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
