import { memo } from "react";
import { View } from "react-native";
import type { TranscriptItem } from "../../lib/transcript";
import { useQuiet } from "../../hooks/use-quiet";
import { RemoteImage } from "./session-files";
import { ReasoningBlock } from "./reasoning-block";
import { StreamingText } from "./beautiful/streaming-text";
import { MessageActions, QuotableMessage } from './message-actions';

export type AssistantMessageItem = Extract<TranscriptItem, { kind: "assistant" }>;
const StableReasoningBlock = memo(ReasoningBlock);

export function AssistantMessage({ item }: { item: AssistantMessageItem }) {
  const streaming = item.streaming === true;
  const reasoning = (item.reasoning ?? "").trim();
  // 思考一停（1.5s 没有新内容）就收起，不用等整轮结束；正文一到也收起。
  const quiet = useQuiet(reasoning);
  const live = streaming && item.text.length === 0 && !quiet;
  return (
    <View className="w-full px-4">
      {reasoning ? <StableReasoningBlock reasoning={item.reasoning ?? ""} streaming={live} /> : null}
      {item.images?.map((image, index) => <RemoteImage key={index} image={image} />)}
      {item.text.trim().length > 0 ? <QuotableMessage enabled={!streaming}><StreamingText text={item.text} streaming={streaming} /></QuotableMessage> : null}
      <MessageActions item={item} />
    </View>
  );
}
