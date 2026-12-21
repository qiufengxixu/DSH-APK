import { Pressable, View } from "react-native";
import { Text } from '../../primitives/text';

import { useReducedMotionPreference } from "../../hooks/use-reduced-motion";
import { RunningBar } from "../../primitives/running-bar";

export type ConnectionStatus = "idle" | "connecting" | "connected" | "error";

/**
 * A slim strip that says why live updates are missing.
 *
 * The copy is deliberately short: this sits on the project list of a phone, and a
 * long sentence ("连接已断开，正在自动重连…（电脑端没开或连不上…）") was cut off
 * mid-way. Callers with something more specific to say pass `label`.
 */
export function ConnectionBanner({
  status,
  error,
  needsPairing = false,
  onRepair,
  onRetry,
  label,
}: {
  status: ConnectionStatus;
  error?: string;
  /** True when the host revoked this device's token: reconnecting will not help. */
  needsPairing?: boolean;
  onRepair?: () => void;
  /** Tap anywhere on the strip to try again right now. */
  onRetry?: () => void;
  /** Overrides the built-in wording (kept short by the caller). */
  label?: string;
}) {
  const reduceMotion = useReducedMotionPreference();
  if (status === "connected" && !needsPairing && label === undefined) return null;
  const reconnecting = !needsPairing && (status === "connecting" || status === "error");
  const text = label ?? (needsPairing
    ? "认证已失效，需要重新配对"
    : status === "connecting"
      ? "正在连接…"
      : status === "error"
        ? "已断开，自动重连中"
        : "尚未连接");
  // The error detail only rides along when the caller had no short label of its own.
  const detail = label === undefined && error !== undefined && !needsPairing ? error : undefined;

  const body = (
    <View className="mx-3 mt-2 overflow-hidden rounded-xl border border-border bg-surface px-3 py-2">
      <View className="flex-row items-center gap-2">
        <View
          className={
            status === "error"
              ? "size-1.5 rounded-full bg-warning"
              : "size-1.5 rounded-full bg-primary"
          }
        />
        <Text numberOfLines={1} className="flex-1 text-[12px] text-muted">
          {detail === undefined ? text : text + "（" + detail + "）"}
        </Text>
        {needsPairing && onRepair ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重新配对"
            hitSlop={6}
            onPress={onRepair}
            className="rounded-full bg-primary/20 px-2.5 py-1 active:opacity-70"
          >
            <Text className="text-[12px] font-medium text-on-primary">重新配对</Text>
          </Pressable>
        ) : null}
        {reconnecting && onRetry ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="立即重试"
            hitSlop={6}
            onPress={onRetry}
            className="rounded-full bg-primary/20 px-2.5 py-1 active:opacity-70"
          >
            <Text className="text-[12px] font-medium text-on-primary">重试</Text>
          </Pressable>
        ) : null}
      </View>
      {reconnecting ? <RunningBar reduce={reduceMotion} /> : null}
    </View>
  );
  return body;
}
