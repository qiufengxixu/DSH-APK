/**
 * run-stats.ts - the numbers on the chat's bottom strip (desktop status bar).
 *
 * Pure: takes the rendered transcript items and returns the values the strip
 * shows, then formats them into one line. Every part is optional and simply
 * disappears when the host did not send the data behind it.
 *
 * tok/s uses the last COMPLETED assistant message (the streaming fragment has
 * no usage): output tokens divided by that step's wall-clock duration, which
 * the transcript records as `startedAt` (step/start, else the first streamed
 * frame) and `endedAt` (step/end, else the message arrival time). Without both
 * timestamps the rate is omitted rather than guessed.
 *
 * The cache ratio mirrors the desktop: prompt tokens served from the provider
 * cache relative to all prompt tokens (cacheReadTokens / (input + cacheRead)).
 */

import { formatTokenCount } from './message-metadata.ts';
import type { TranscriptItem } from './transcript';

export interface RunStats {
  /** Output tokens per second of the last completed step. */
  tokensPerSecond?: number;
  /** Share of prompt tokens served from the cache, 0–100 with one decimal. */
  cacheHitRate?: number;
  /** Output tokens of that step. */
  stepTokens?: number;
  /** Total tokens of that step. */
  totalTokens?: number;
  /** Completed tasks of the newest todo list. */
  todoDone?: number;
  /** All tasks of the newest todo list. */
  todoTotal?: number;
}

/** Steps shorter than this produce noise, not a rate. */
const MIN_STEP_MS = 100;

type AssistantItem = Extract<TranscriptItem, { kind: 'assistant' }>;
type TodoItem = Extract<TranscriptItem, { kind: 'todo' }>;

function count(usage: Record<string, number> | undefined, key: string): number | undefined {
  const value = usage?.[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function hasUsage(item: AssistantItem): boolean {
  return (
    count(item.usage, 'outputTokens') !== undefined ||
    count(item.usage, 'inputTokens') !== undefined ||
    count(item.usage, 'totalTokens') !== undefined ||
    count(item.usage, 'cacheReadTokens') !== undefined
  );
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Rates and percentages: one decimal, but no trailing 「.0」. */
function decimal(value: number): string {
  return value.toFixed(1).replace(/\.0$/, '');
}

/**
 * The newest completed step plus the newest todo list, or `{}` when the
 * transcript has neither.
 */
export function deriveRunStats(items: readonly TranscriptItem[] | null | undefined): RunStats {
  if (!Array.isArray(items) || items.length === 0) return {};
  let assistant: AssistantItem | undefined;
  let todo: TodoItem | undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!item) continue;
    if (!assistant && item.kind === 'assistant' && hasUsage(item)) assistant = item;
    if (!todo && item.kind === 'todo' && item.items.length > 0) todo = item;
    // The step numbers and the task list are what the strip needs; stop early.
    if (assistant && todo) break;
  }

  const stats: RunStats = {};
  if (assistant) {
    const output = count(assistant.usage, 'outputTokens');
    const input = count(assistant.usage, 'inputTokens');
    const cacheRead = count(assistant.usage, 'cacheReadTokens');
    const total =
      count(assistant.usage, 'totalTokens') ??
      (input !== undefined && output !== undefined ? input + output : undefined);

    if (output !== undefined) stats.stepTokens = output;
    if (total !== undefined) stats.totalTokens = total;

    if (cacheRead !== undefined && input !== undefined) {
      const prompt = input + cacheRead;
      if (prompt > 0) stats.cacheHitRate = round1(clamp((cacheRead / prompt) * 100, 0, 100));
    }

    const startedAt = assistant.startedAt;
    const endedAt = assistant.endedAt ?? assistant.time;
    if (
      output !== undefined &&
      output > 0 &&
      startedAt !== undefined &&
      startedAt > 0 &&
      endedAt > startedAt &&
      endedAt - startedAt >= MIN_STEP_MS
    ) {
      stats.tokensPerSecond = (output * 1000) / (endedAt - startedAt);
    }
  }

  if (todo) {
    stats.todoTotal = todo.items.length;
    stats.todoDone = todo.items.filter((entry) => entry.status === 'completed').length;
  }

  return stats;
}

/**
 * One line, parts in desktop order, joined with 「 · 」. Missing parts are
 * omitted; when nothing is known the result is an empty string (hide the strip).
 */
export function formatRunStats(stats: RunStats, sessionTokens?: string): string {
  const parts: string[] = [];
  if (stats.tokensPerSecond !== undefined && Number.isFinite(stats.tokensPerSecond)) {
    parts.push(decimal(stats.tokensPerSecond) + ' tok/s');
  }
  if (stats.cacheHitRate !== undefined && Number.isFinite(stats.cacheHitRate)) {
    parts.push('缓存 ' + decimal(stats.cacheHitRate) + '%');
  }
  if (stats.stepTokens !== undefined) parts.push('本轮 ' + String(stats.stepTokens) + ' tok');
  // The whole-session total replaces the per-step one when the host sent it:
  // two totals side by side read as the same thing with different numbers.
  if (sessionTokens !== undefined) parts.push('会话 ' + sessionTokens);
  else if (stats.totalTokens !== undefined) parts.push('累计 ' + formatTokenCount(stats.totalTokens) + ' tok');
  if (stats.todoTotal !== undefined && stats.todoTotal > 0 && stats.todoDone !== undefined) {
    parts.push('任务 ' + stats.todoDone + '/' + stats.todoTotal);
  }
  return parts.join(' · ');
}
