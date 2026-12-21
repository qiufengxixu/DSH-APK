import type { TranscriptItem } from '../../../lib/transcript.ts';
// Explicit extension: this module is loaded directly by node --test.
import { toolLabel, truncate } from '../format.ts';

export type ToolItem = Extract<TranscriptItem, { kind: 'tool' }>;
export type AssistantItem = Extract<TranscriptItem, { kind: 'assistant' }>;

/** A run of adjacent tool calls, bounded so one native row never gets huge. */
export type ToolRun = { kind: 'tools'; id: string; items: ToolItem[] };

/**
 * A reasoning-only assistant message: it renders as a thinking block instead of
 * a bubble, so it belongs to its turn's activity rather than to the answer.
 */
export type ThinkingRow = { kind: 'thinking'; id: string; item: AssistantItem };

/** A workspace-changes card: it belongs to the turn's process, not the answer. */
export type ChangeRow = Extract<TranscriptItem, { kind: 'changes' }>;

/** One activity unit of a turn: a thinking block, a call, a run of calls, changes. */
export type ActivityMember = ThinkingRow | ToolRun | ToolItem | ChangeRow;

/**
 * Everything a turn did between two messages, merged into one collapsible
 * block. `live` is true while a member still streams or runs.
 */
export type ActivityRun = { kind: 'activity'; id: string; items: ActivityMember[]; live: boolean };

export type DisplayItem = TranscriptItem | ToolRun | ActivityRun;

/** Longest tool-name list the collapsed activity line shows. */
export const ACTIVITY_NAMES_MAX = 40;

function hasAssistantBody(item: AssistantItem): boolean {
  return item.text.trim().length > 0 || (item.images?.length ?? 0) > 0;
}

/** An assistant row with nothing at all to read: not even hidden reasoning. */
function isEmptyAssistant(item: TranscriptItem): item is AssistantItem {
  return item.kind === 'assistant' && !hasAssistantBody(item) && (item.reasoning ?? '').trim().length === 0;
}

/** Only adjacent calls share a group; messages and approvals keep their order. */
export function groupToolRuns(items: readonly TranscriptItem[]): (TranscriptItem | ToolRun)[] {
  const result: (TranscriptItem | ToolRun)[] = [];
  for (const item of items) {
    if (item.kind !== 'tool') {
      result.push(item);
      continue;
    }
    const last = result[result.length - 1];
    if (last?.kind === 'tools' && last.items.length < 8) last.items.push(item);
    else result.push({ kind: 'tools', id: 'tools-' + item.id, items: [item] });
  }
  return result;
}

/**
 * True for an assistant message that only carries reasoning: no answer text and
 * no images, so the chat shows a thinking block rather than a bubble.
 */
export function isThinkingOnly(item: TranscriptItem): item is AssistantItem {
  return (
    item.kind === 'assistant' &&
    (item.reasoning ?? '').trim().length > 0 &&
    !hasAssistantBody(item)
  );
}

function isActivityMember(row: TranscriptItem | ToolRun | ThinkingRow): row is ActivityMember {
  return row.kind === 'thinking' || row.kind === 'tools' || row.kind === 'tool' || row.kind === 'changes';
}

/**
 * Drops an answer's reasoning disclosure, or the whole row when the step only
 * carried reasoning.
 *
 * `ThinkingState` opens itself while the model thinks and closes when the answer
 * lands. With process details hidden that read as a block appearing and then
 * swallowing itself on every turn, so the disclosure goes with the rest of the
 * process rows instead of staying as a collapsed header.
 */
function withoutReasoning(item: TranscriptItem): TranscriptItem[] {
  if (item.kind !== 'assistant') return [item];
  // No visible body (even with no reasoning to strip) means there is no row
  // to draw. Without this, archived whitespace-only text blocks left an action
  // bar with no message above it.
  if (!hasAssistantBody(item)) return [];
  if ((item.reasoning ?? '').trim().length === 0) return [item];
  return [{ ...item, reasoning: undefined }];
}

/** True while a member still streams (thinking) or runs (tool call). */
export function memberLive(member: ActivityMember): boolean {
  if (member.kind === 'thinking') return member.item.streaming === true;
  if (member.kind === 'tools') return member.items.some((call) => call.status === 'running');
  if (member.kind === 'changes') return false;
  return member.status === 'running';
}

/**
 * The chat's display pipeline: transcript items to rendered rows.
 *
 * Reasoning-only assistant messages become thinking rows, adjacent calls share
 * a `tools` group, and every contiguous run of those activity rows collapses
 * into ONE `activity` row, so a turn that alternated thinking and tool calls
 * reads as a single block between the user prompt and the answer. Any other row
 * (message, approval, question, divider, …) ends the run; order is preserved.
 */
export function groupTurnActivity(items: readonly TranscriptItem[]): DisplayItem[] {
  const rows: (TranscriptItem | ToolRun | ThinkingRow)[] = groupToolRuns(items).map((row) =>
    row.kind === 'assistant' && isThinkingOnly(row)
      ? { kind: 'thinking' as const, id: row.id, item: row }
      : row,
  );
  const result: DisplayItem[] = [];
  let members: ActivityMember[] = [];
  // Where the single block goes: the position of this turn's first process row,
  // so it stays above the answer while mid-turn messages keep their order.
  let insertAt = -1;
  const flush = () => {
    const first = members[0];
    if (!first) return;
    const block: DisplayItem = {
      kind: 'activity',
      id: 'activity-' + first.id,
      items: members,
      live: members.some(memberLive),
    };
    if (insertAt >= 0 && insertAt <= result.length) result.splice(insertAt, 0, block);
    else result.push(block);
    members = [];
    insertAt = -1;
  };
  for (const row of rows) {
    if (isActivityMember(row)) {
      if (insertAt < 0) insertAt = result.length;
      members.push(row);
      continue;
    }
    // 一轮只留一个过程块：只有新的用户输入、回合分隔或指令回执才收尾。
    if (row.kind === 'user' || row.kind === 'turn' || row.kind === 'command') flush();
    result.push(row);
  }
  flush();
  return result;
}

/**
 * A turn's activity block opens only on an explicit tap or a 「节点」 jump.
 * Being live (a streaming thought or a running call) never expands it: the
 * summary line updates in place, so a running turn reads as densely as a
 * finished one.
 */
export function activityOpen(manualOpen: boolean | undefined, revealed: boolean): boolean {
  return manualOpen ?? revealed;
}

/** Everything the collapsed activity line reports. */
export interface ActivitySummary {  /** Number of thinking blocks in the run. */
  thinking: number;
  /** Number of tool calls in the run, nested groups included. */
  tools: number;
  /** Deduped tool labels, 「、」-joined and truncated for a single line. */
  names: string;
  /** Calls that ended in an error. */
  failed: number;
}

/** Counts and the deduped tool names of an activity run. */
export function activitySummary(run: ActivityRun): ActivitySummary {
  let thinking = 0;
  let tools = 0;
  let failed = 0;
  const names: string[] = [];
  const seen = new Set<string>();
  for (const member of run.items) {
    if (member.kind === 'thinking') {
      thinking += 1;
      continue;
    }
    if (member.kind === 'changes') continue;
    const calls = member.kind === 'tools' ? member.items : [member];
    for (const call of calls) {
      tools += 1;
      if (call.status === 'error') failed += 1;
      const label = toolLabel(call.name);
      if (label && !seen.has(label)) {
        seen.add(label);
        names.push(label);
      }
    }
  }
  return {
    thinking,
    tools,
    names: truncate(names.join('、'), ACTIVITY_NAMES_MAX),
    failed,
  };
}

/** True when a row of the run (or a call inside a nested group) is `itemId`. */
export function activityContains(run: ActivityRun, itemId: string): boolean {
  return run.items.some((member) => {
    if (member.id === itemId) return true;
    if (member.kind === 'thinking') return member.item.id === itemId;
    if (member.kind === 'changes') return false;
    const calls = member.kind === 'tools' ? member.items : [member];
    return calls.some((call) => call.id === itemId || call.callId === itemId);
  });
}

/**
 * The rows the chat actually renders, newest first (the list is inverted).
 *
 * Process rows — the folded 「已完成，用时 …」 activity block, the
 * workspace-changes card and an answer's reasoning disclosure — are opt-in: the
 * desktop keeps them behind its detailed view, and on a phone they crowd out the
 * conversation itself. Turn separators stay opt-in too; undecided approvals are
 * answered in the blocking sheet above the composer, so they never appear
 * inline.
 */
export function chatRows(
  items: readonly TranscriptItem[],
  options?: { showTurns?: boolean; showProcess?: boolean },
): DisplayItem[] {
  const showTurns = options?.showTurns === true;
  const showProcess = options?.showProcess === true;
  const visible = items.flatMap((item) => {
    if (isEmptyAssistant(item)) return [];
    if (item.kind === 'turn') return showTurns ? [item] : [];
    if (item.kind === 'todo') return [];
    if (item.kind === 'approval') return item.approval.outcome !== undefined ? [item] : [];
    return showProcess ? [item] : withoutReasoning(item);
  });
  const rows = groupTurnActivity(visible).reverse();
  if (options?.showProcess === true) return rows;
  return rows.filter((row) => row.kind !== 'activity' && row.kind !== 'changes');
}

/**
 * The live row the chat renders above the transcript, or undefined when the
 * typing indicator should stand in for it.
 *
 * Reasoning never shows while it streams: the phone reads a lone 「正在思考」
 * block as noise that sits there for the whole turn. The thinking appears once
 * the turn lands, inside its 「已完成，用时 …」 block, and only after a tap
 * (see ActivityGroup, which mounts nothing until it is open). So this drops the
 * reasoning from the live row — with no answer text yet, the dots stand in.
 */
export function displayStreamingRow(
  row: TranscriptItem | undefined,
  _showProcess: boolean,
): TranscriptItem | undefined {
  if (row === undefined || row.kind !== 'assistant') return row;
  const hasBody = row.text.trim().length > 0 || (row.images?.length ?? 0) > 0;
  if (!hasBody) return undefined;
  return row.reasoning === undefined ? row : { ...row, reasoning: undefined };
}

/** Where one transcript item currently lives in the rendered list. */
export function findRowForItem(
  rows: readonly DisplayItem[],
  itemId: string,
): { index: number; row: DisplayItem } | undefined {
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row.kind === 'activity') {
      if (activityContains(row, itemId)) return { index, row };
      continue;
    }
    if (row.kind === 'tools') {
      if (row.items.some((call) => call.id === itemId || call.callId === itemId)) return { index, row };
      continue;
    }
    if (row.id === itemId) return { index, row };
  }
  return undefined;
}

