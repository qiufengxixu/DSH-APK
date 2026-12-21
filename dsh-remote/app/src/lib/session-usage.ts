/**
 * session-usage.ts — whole-session token totals for one conversation.
 *
 * The host folds provider usage over the entire session log into the
 * `tokenUsage` projection, and ships it with every snapshot. That value is a
 * point-in-time baseline (`asOfSeq`): assistant messages that arrive later carry
 * their own per-message usage, so the total stays live without re-reading the
 * log or asking the model anything.
 *
 * Nothing here talks to the network — the numbers are already on the device.
 */

import { formatTokenCount } from './message-metadata.ts';
import type { TranscriptItem } from './transcript';
import type { TokenUsage } from './types';

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

/** Validated `contextPressure` projection fields used by the occupancy display. */
export interface ContextUsage {
  pressureTokens?: number;
  projectedTokens?: number;
  contextWindow?: number;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Validate the `tokenUsage` projection (or anything shaped like it). */
export function readTokenUsage(value: unknown): TokenUsage | undefined {
  const source = record(value);
  if (source === undefined) return undefined;
  const usage: TokenUsage = {
    uncachedInputTokens: count(source.uncachedInputTokens) ?? 0,
    outputTokens: count(source.outputTokens) ?? 0,
    cacheReadTokens: count(source.cacheReadTokens) ?? 0,
    cacheWriteTokens: count(source.cacheWriteTokens) ?? 0,
  };
  if (usage.uncachedInputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens === 0) {
    return undefined;
  }
  return usage;
}

/** Validate the `contextPressure` projection. */
export function readContextUsage(value: unknown): ContextUsage | undefined {
  const source = record(value);
  if (source === undefined) return undefined;
  const pressureTokens = count(source.pressureTokens);
  const projectedTokens = count(source.projectedTokens);
  const contextWindow = count(source.contextWindow);
  if (pressureTokens === undefined && projectedTokens === undefined && contextWindow === undefined) return undefined;
  return {
    ...(pressureTokens === undefined ? {} : { pressureTokens }),
    ...(projectedTokens === undefined ? {} : { projectedTokens }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
  };
}

/**
 * The same reading as the desktop ContextMeter: `projectedTokens` (what the
 * next request would cost) wins over the last provider sample, rounded to a
 * whole percentage and capped at 100. Both a numerator and a capacity must be
 * known; otherwise the meter is hidden rather than showing a guess.
 */
export function contextOccupancy(usage: ContextUsage | undefined): {
  percent: number;
  usedTokens: number;
  contextWindow: number;
} | undefined {
  const usedTokens = usage?.projectedTokens ?? usage?.pressureTokens;
  const contextWindow = usage?.contextWindow;
  if (usedTokens === undefined || contextWindow === undefined || contextWindow <= 0) return undefined;
  return {
    percent: Math.min(100, Math.round((usedTokens / contextWindow) * 100)),
    usedTokens,
    contextWindow,
  };
}

/** The short percentage shown in the bottom strip, e.g. `64%`. */
export function formatContextPercent(usage: ContextUsage | undefined): string | undefined {
  const occupancy = contextOccupancy(usage);
  return occupancy === undefined ? undefined : String(occupancy.percent) + '%';
}

/**
 * One message's usage. DSH reports the non-cached part as `inputTokens`, which
 * mirrors `uncachedInputTokens` in the projection.
 */
export function messageTokenUsage(usage: Record<string, number> | undefined): TokenUsage | undefined {
  if (usage === undefined) return undefined;
  const uncached = count(usage.inputTokens) ?? count(usage.uncachedInputTokens) ?? 0;
  const output = count(usage.outputTokens) ?? 0;
  const cacheRead = count(usage.cacheReadTokens) ?? 0;
  const cacheWrite = count(usage.cacheWriteTokens) ?? 0;
  if (uncached + output + cacheRead + cacheWrite === 0) return undefined;
  return {
    uncachedInputTokens: uncached,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
  };
}

function add(left: TokenUsage, right: TokenUsage): TokenUsage {
  return {
    uncachedInputTokens: left.uncachedInputTokens + right.uncachedInputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
  };
}

/** Prompt tokens the provider actually charged for (cache reads and writes included). */
export function billedInputTokens(usage: TokenUsage): number {
  return usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}

/** Everything the session sent and received, prompt and completion. */
export function totalTokens(usage: TokenUsage): number {
  return billedInputTokens(usage) + usage.outputTokens;
}

/** Share of prompt tokens served from cache, 0-100. */
export function cacheHitPercent(usage: TokenUsage): number | undefined {
  const billed = billedInputTokens(usage);
  if (billed <= 0) return undefined;
  return Math.round((usage.cacheReadTokens / billed) * 1000) / 10;
}

/**
 * Session total: the snapshot baseline plus every assistant message that
 * arrived after it. Without a baseline (older host) the loaded transcript is
 * summed instead, which is a lower bound rather than a wrong number.
 */
export function deriveSessionUsage(
  base: { asOfSeq?: number; totals: TokenUsage } | undefined,
  items: readonly TranscriptItem[] | null | undefined,
): TokenUsage | undefined {
  if (base !== undefined && base.asOfSeq === undefined) return base.totals;
  const boundary = base?.asOfSeq;
  let totals = base === undefined
    ? { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
    : { ...base.totals };
  let summed = base === undefined ? 0 : 1;
  for (const item of items ?? []) {
    if (item.kind !== 'assistant') continue;
    if (boundary !== undefined && typeof item.seq === 'number' && item.seq <= boundary) continue;
    const usage = messageTokenUsage(item.usage);
    if (usage === undefined) continue;
    totals = add(totals, usage);
    summed += 1;
  }
  if (summed === 0) return undefined;
  return totals;
}

/** One number for the status strip, e.g. `490M tok`. */
export function formatSessionTotal(usage: TokenUsage | undefined): string | undefined {
  if (usage === undefined) return undefined;
  return formatTokenCount(totalTokens(usage)) + ' tok';
}

/** Breakdown rows for the tap-through details. */
export function sessionUsageRows(
  usage: TokenUsage,
  context?: ContextUsage,
): { label: string; value: string }[] {
  const rows = [
    { label: '输入（未缓存）', value: formatTokenCount(usage.uncachedInputTokens) },
    { label: '缓存读', value: formatTokenCount(usage.cacheReadTokens) },
  ];
  if (usage.cacheWriteTokens > 0) rows.push({ label: '缓存写', value: formatTokenCount(usage.cacheWriteTokens) });
  rows.push({ label: '输出', value: formatTokenCount(usage.outputTokens) });
  rows.push({ label: '合计', value: formatTokenCount(totalTokens(usage)) });
  const cacheHit = cacheHitPercent(usage);
  if (cacheHit !== undefined) rows.push({ label: '缓存命中', value: String(cacheHit) + '%' });
  const occupancy = contextOccupancy(context);
  if (occupancy !== undefined) {
    rows.push({
      label: '上下文占用',
      value:
        formatTokenCount(occupancy.usedTokens) +
        ' / ' +
        formatTokenCount(occupancy.contextWindow) +
        '（' +
        String(occupancy.percent) +
        '%）',
    });
  }
  return rows;
}
