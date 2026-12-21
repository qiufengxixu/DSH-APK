/**
 * transcript-nodes.ts - pure mapping from transcript items to the TURN rows of
 * the 「节点」 panel.
 *
 * One row per user turn: a turn starts at every `user` item and owns every
 * item until the next one. A row carries the first line of the prompt, a
 * compact activity summary (思考/工具 counts, 进行中 while it runs) and the user
 * item the panel jumps to, so tapping it lands on the question that started
 * the turn.
 *
 * Pending approvals/questions never get rows of their own: when their tool call
 * belongs to a turn, that turn is flagged `attention`.
 *
 * Side-effect free (no clock, no store), so it is unit tested with node --test
 * (transcript-nodes.test.ts). Times stay raw milliseconds; the panel formats
 * them as HH:MM.
 */

import type { TranscriptItem } from './transcript';
// Explicit extensions: this module (and its helpers) load under node --test.
import { activitySummary, groupTurnActivity } from '../components/chat/beautiful/transcript-groups.ts';
import { truncate } from '../components/chat/format.ts';

/** Longest title a row shows before it is cut (the panel keeps two lines). */
export const NODE_SUMMARY_MAX = 40;

/** One row of the panel: a whole user turn. */
export interface TurnNode {
  /** Stable list key: `turn-<user item id>`. */
  key: string;
  /** Transcript item the row jumps to: the user message that opened the turn. */
  targetId: string;
  /** Wall-clock time of the user message (ms; 0 when the host sent none). */
  time: number;
  /** First line of the prompt, markdown stripped, ≤ NODE_SUMMARY_MAX chars. */
  title: string;
  /** 「思考 2 · 工具 3」 and 「· 进行中」 while the turn runs; absent when empty. */
  meta?: string;
  /** True while a member of the turn still streams or runs. */
  live: boolean;
  /** A pending approval or question belongs to this turn. */
  attention?: boolean;
}

/** A pending approval or question; only the tool call it belongs to matters. */
export interface TurnAttentionSource {
  /** Tool call the decision is waiting on (`Question.callId` / `Approval.callId`). */
  callId?: string;
  [key: string]: unknown;
}

export interface BuildTurnNodesOptions {
  /** Pending ask_user_question batches (protocol 3.12). */
  questions?: readonly TurnAttentionSource[] | null;
  /** Pending approvals (protocol 3.10). */
  approvals?: readonly TurnAttentionSource[] | null;
}

const MARKDOWN_PREFIX = /^(?:#{1,6}\s+|>\s+|[-*+]\s+)/;

/**
 * First meaningful line of a text block, collapsed to a single line and cut at
 * NODE_SUMMARY_MAX characters. Empty input gives an empty string.
 */
export function nodeSummary(text: string | null | undefined): string {
  if (!text) return '';
  for (const raw of text.split('\n')) {
    let line = raw.replace(/\s+/g, ' ').trim();
    while (MARKDOWN_PREFIX.test(line)) line = line.replace(MARKDOWN_PREFIX, '').trim();
    if (line) return truncate(line, NODE_SUMMARY_MAX);
  }
  return '';
}

type UserItem = Extract<TranscriptItem, { kind: 'user' }>;

interface Turn {
  user: UserItem;
  /** Everything that happened after the prompt, until the next turn. */
  members: TranscriptItem[];
}

/** Splits the transcript into turns; items before the first prompt are dropped. */
function splitTurns(rows: readonly TranscriptItem[]): Turn[] {
  const turns: Turn[] = [];
  for (const item of rows) {
    if (item.kind === 'user') {
      turns.push({ user: item, members: [] });
      continue;
    }
    const current = turns[turns.length - 1];
    if (current) current.members.push(item);
  }
  return turns;
}

/** Compact counts for one turn, using the same rules as the activity block. */
function summarizeTurn(turn: Turn): { thinking: number; tools: number; live: boolean; callIds: Set<string> } {
  let thinking = 0;
  let tools = 0;
  let live = false;
  const callIds = new Set<string>();
  for (const row of groupTurnActivity(turn.members)) {
    if (row.kind !== 'activity') continue;
    const summary = activitySummary(row);
    thinking += summary.thinking;
    tools += summary.tools;
    if (row.live) live = true;
  }
  for (const member of turn.members) {
    if (member.kind === 'tool') callIds.add(member.callId);
    // A streaming answer is not an activity row, but it still means the turn runs.
    else if (member.kind === 'assistant' && member.streaming === true) live = true;
  }
  return { thinking, tools, live, callIds };
}

/** Prompt-less sessions: one row per assistant message (title from the text). */
function assistantFallbackNodes(rows: readonly TranscriptItem[]): TurnNode[] {
  const nodes: TurnNode[] = [];
  for (const item of rows) {
    if (item.kind !== 'assistant') continue;
    const title = nodeSummary(item.text);
    if (!title) continue;
    nodes.push({
      key: 'node-' + item.id,
      targetId: item.id,
      time: item.time,
      title,
      live: item.streaming === true,
    });
  }
  return nodes;
}

/**
 * Builds one row per user turn, in transcript order. Turns whose prompt has no
 * text and no image still get a row (they are real turns), just without meta.
 *
 * Sessions whose prompts never arrive as `user/message` — child/subagent
 * sessions, agent-injected work, a history window whose user events are all
 * injected — have no user items at all. Rather than an empty outline, those
 * fall back to one row per assistant message.
 */
export function buildTurnNodes(
  items: readonly TranscriptItem[] | null | undefined,
  options?: BuildTurnNodesOptions | null,
): TurnNode[] {
  const rows = Array.isArray(items) ? items : [];
  const turns = splitTurns(rows);
  if (turns.length === 0) return assistantFallbackNodes(rows);

  const pending = [...(options?.questions ?? []), ...(options?.approvals ?? [])];
  /** callId → at least one pending decision is waiting on it. */
  const waiting = new Set<string>();
  let waitingUnattributed = false;
  for (const entry of pending) {
    if (!entry) continue;
    if (entry.callId) waiting.add(entry.callId);
    else waitingUnattributed = true;
  }

  return turns.map((turn, index) => {
    const { thinking, tools, live, callIds } = summarizeTurn(turn);
    const parts: string[] = [];
    if (thinking > 0) parts.push('思考 ' + thinking);
    if (tools > 0) parts.push('工具 ' + tools);
    if (live) parts.push('进行中');
    const meta = parts.join(' · ');
    const attention = (waitingUnattributed && index === turns.length - 1) ||
      [...waiting].some((callId) => callIds.has(callId));
    const title = nodeSummary(turn.user.text) ||
      (turn.user.images?.length ? '图片 ×' + turn.user.images.length : '（空消息）');
    return {
      key: 'turn-' + turn.user.id,
      targetId: turn.user.id,
      time: turn.user.time,
      title,
      ...(meta ? { meta } : {}),
      live,
      ...(attention ? { attention: true } : {}),
    };
  });
}
