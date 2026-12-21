import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  activityOpen,
  activitySummary,
  chatRows,
  displayStreamingRow,
  findRowForItem,
  groupToolRuns,
  groupTurnActivity,
  isThinkingOnly,
} from '../../components/chat/beautiful/transcript-groups.ts';
import type { TranscriptItem } from '../transcript.ts';

const call = (id: string, status: 'running' | 'ok' | 'error' = 'running'): TranscriptItem => ({
  kind: 'tool', id, callId: id, name: 'shell', status, time: 1,
});

const userMessage = (id: string, text = '跑一下'): TranscriptItem => ({ kind: 'user', id, text, time: 1 });

/** A reasoning-only assistant message, the shape a tool step leaves behind. */
const thinking = (id: string, streaming = false): TranscriptItem => ({
  kind: 'assistant', id, text: '', reasoning: '先看一下入口文件', streaming, time: 1,
});

const answer = (id: string, text = '完成了'): TranscriptItem => ({ kind: 'assistant', id, text, time: 2 });

const namedCall = (id: string, name: string, status: 'running' | 'ok' | 'error' = 'ok'): TranscriptItem => ({
  kind: 'tool', id, callId: id, name, status, time: 1,
});

test('groups only adjacent calls and keeps messages, tasks and approvals in order', () => {
  const user: TranscriptItem = { kind: 'user', id: 'user', text: '运行检查', time: 1 };
  const approval: TranscriptItem = { kind: 'approval', id: 'approval', approval: { id: 'approve' } };
  const tasks: TranscriptItem = { kind: 'todo', id: 'tasks', items: [], time: 1 };
  const input = [user, call('a'), call('b'), approval, call('c'), tasks, call('d')];
  const before = JSON.stringify(input);
  const grouped = groupToolRuns(input);
  assert.deepEqual(grouped.map((item) => item.kind), ['user', 'tools', 'approval', 'tools', 'todo', 'tools']);
  assert.equal(grouped[1].kind, 'tools');
  if (grouped[1].kind === 'tools') assert.deepEqual(grouped[1].items.map((item) => item.id), ['a', 'b']);
  assert.equal(JSON.stringify(input), before);
});

test('status updates retain group identity and carry the latest real output', () => {
  const first = groupToolRuns([call('a'), call('b')]);
  const last = groupToolRuns([{ ...call('a', 'error'), result: 'permission denied' } as TranscriptItem, call('b', 'ok')]);
  assert.equal(first[0].id, last[0].id);
  if (last[0].kind === 'tools') {
    assert.equal(last[0].items[0].result, 'permission denied');
    assert.equal(last[0].items[0].status, 'error');
    assert.equal(last[0].items[1].status, 'ok');
  }
});


test('long tool-only turns stay in bounded native rows without dropping calls', () => {  const grouped = groupToolRuns(Array.from({ length: 73 }, (_, i) => call(String(i))));
  assert.equal(grouped.length, 10);
  assert.equal(grouped.reduce((n, group) => n + (group.kind === 'tools' ? group.items.length : 0), 0), 73);
  assert.ok(grouped.every(group => group.kind === 'tools' && group.items.length <= 8));
});

test('finds the list row for a transcript item, including calls inside a group', () => {
  const user: TranscriptItem = { kind: 'user', id: 'user', text: '运行检查', time: 1 };
  // The message list renders the newest row first, so it reverses the groups.
  const rows = groupToolRuns([user, call('a'), call('b')]).reverse();
  assert.deepEqual(rows.map((row) => row.id), ['tools-a', 'user']);
  assert.equal(findRowForItem(rows, 'a')?.index, 0);
  assert.equal(findRowForItem(rows, 'a')?.row.id, 'tools-a');
  assert.equal(findRowForItem(rows, 'b')?.index, 0);
  assert.equal(findRowForItem(rows, 'user')?.index, 1);
  assert.equal(findRowForItem(rows, 'user')?.row.id, 'user');
  assert.equal(findRowForItem(rows, 'missing'), undefined);
  assert.equal(findRowForItem([], 'user'), undefined);
});

/* -------------------------------------------------- merged activity rows */

test('alternating thinking and tool runs collapse into one activity row per turn', () => {
  const rows = groupTurnActivity([
    userMessage('u1'),
    thinking('a1'),
    namedCall('c1', 'pwsh'),
    namedCall('c2', 'read_file'),
    thinking('a2'),
    namedCall('c3', 'pwsh'),
    namedCall('c4', 'edit'),
    thinking('a3'),
    answer('a4'),
  ]);
  assert.deepEqual(rows.map((row) => row.kind), ['user', 'activity', 'assistant']);
  const activity = rows[1];
  if (activity?.kind !== 'activity') {
    assert.fail('expected one merged activity row');
    return;
  }
  // Order inside the run is untouched: thinking, calls, thinking, calls, thinking.
  assert.deepEqual(activity.items.map((member) => member.kind), [
    'thinking', 'tools', 'thinking', 'tools', 'thinking',
  ]);
  assert.deepEqual(activitySummary(activity), {
    thinking: 3,
    tools: 4,
    names: '运行命令、读取文件、编辑文件',
    failed: 0,
  });
  assert.equal(activity.live, false);
});

test('a mid-turn answer stays after the turn\u2019s single activity block', () => {
  const rows = groupTurnActivity([
    thinking('a1'),
    namedCall('c1', 'pwsh'),
    answer('a2'),
    thinking('a3'),
    namedCall('c2', 'pwsh'),
  ]);
  // 一轮只有一个过程块，块放在第一个过程行的位置，临时回答排在它后面。
  assert.deepEqual(rows.map((row) => row.kind), ['activity', 'assistant']);
  const block = rows[0];
  if (block.kind !== 'activity') return;
  assert.deepEqual(block.items.map((member) => member.kind), ['thinking', 'tools', 'thinking', 'tools']);
});

test('workspace changes ride inside the turn\u2019s activity block', () => {
  const rows = groupTurnActivity([
    userMessage('u1'),
    thinking('t1'),
    { kind: 'changes', id: 'ch1', seq: 5, time: 2 },
    answer('a1'),
    userMessage('u2'),
  ]);
  assert.deepEqual(rows.map((row) => row.kind), ['user', 'activity', 'assistant', 'user']);
  const block = rows[1];
  if (block.kind !== 'activity') return;
  assert.deepEqual(block.items.map((member) => member.kind), ['thinking', 'changes']);
});

test('a turn without thinking or tool calls produces no activity row', () => {
  const rows = groupTurnActivity([userMessage('u1'), answer('a1'), userMessage('u2'), answer('a2')]);
  assert.deepEqual(rows.map((row) => row.kind), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(rows.some((row) => row.kind === 'activity'), false);
});

test('long tool runs keep their bounded nested groups inside one activity block', () => {
  const rows = groupTurnActivity([
    thinking('a1'),
    ...Array.from({ length: 10 }, (_, index) => namedCall('c' + index, 'pwsh')),
  ]);
  assert.equal(rows.length, 1);
  const activity = rows[0];
  if (activity?.kind !== 'activity') {
    assert.fail('expected one merged activity row');
    return;
  }
  assert.deepEqual(activity.items.map((member) => member.kind), ['thinking', 'tools', 'tools']);
  assert.deepEqual(
    activity.items.map((member) => (member.kind === 'tools' ? member.items.length : 0)),
    [0, 8, 2],
  );
});

test('an activity block still reports live while a child thinks or runs', () => {
  const streaming = groupTurnActivity([thinking('a1', true), namedCall('c1', 'pwsh', 'ok')]);
  const running = groupTurnActivity([thinking('a1'), namedCall('c1', 'pwsh', 'running')]);
  const settled = groupTurnActivity([thinking('a1'), namedCall('c1', 'pwsh', 'ok')]);
  assert.equal(streaming[0]?.kind === 'activity' && streaming[0].live, true);
  assert.equal(running[0]?.kind === 'activity' && running[0].live, true);
  assert.equal(settled[0]?.kind === 'activity' && settled[0].live, false);
});

test('a live activity block stays folded until it is tapped or jumped to', () => {
  const rows = groupTurnActivity([thinking('a1', true), namedCall('c1', 'pwsh', 'running')]);
  const row = rows[0];
  if (row?.kind !== 'activity') {
    assert.fail('expected one merged activity row');
    return;
  }
  // Live is still reported, but it never opens the block by itself.
  assert.equal(row.live, true);
  assert.equal(activityOpen(undefined, false), false, 'live alone does not expand the block');
  assert.equal(activityOpen(false, false), false, 'an explicit collapse stays collapsed');
  assert.equal(activityOpen(true, false), true, 'a tap opens it');
  assert.equal(activityOpen(undefined, true), true, 'a 节点 jump opens it');
  assert.equal(activityOpen(false, true), false, 'an explicit collapse wins over a jump');
});

test('activitySummary dedupes names and reports failures', () => {
  const rows = groupTurnActivity([
    thinking('a1'),
    namedCall('c1', 'pwsh', 'ok'),
    namedCall('c2', 'pwsh', 'error'),
    namedCall('c3', 'read_file', 'ok'),
  ]);
  const activity = rows[0];
  if (activity?.kind !== 'activity') {
    assert.fail('expected one merged activity row');
    return;
  }
  assert.deepEqual(activitySummary(activity), {
    thinking: 1,
    tools: 3,
    names: '运行命令、读取文件',
    failed: 1,
  });
});

test('only reasoning-only assistant messages become thinking rows', () => {
  assert.equal(isThinkingOnly({ kind: 'assistant', id: 'a', text: '', reasoning: '想一想', time: 1 }), true);
  assert.equal(isThinkingOnly({ kind: 'assistant', id: 'a', text: '答案', reasoning: '想一想', time: 1 }), false);
  assert.equal(isThinkingOnly({ kind: 'assistant', id: 'a', text: '', reasoning: '', time: 1 }), false);
  assert.equal(isThinkingOnly({ kind: 'user', id: 'u', text: 'hi', time: 1 }), false);
});

test('findRowForItem resolves a call inside activity > tools to the activity row', () => {
  const rows = groupTurnActivity([
    userMessage('u1'),
    thinking('a1'),
    namedCall('c1', 'pwsh'),
    namedCall('c2', 'pwsh'),
  ]).reverse();
  assert.deepEqual(rows.map((row) => row.id), ['activity-a1', 'u1']);
  const found = findRowForItem(rows, 'c2');
  assert.equal(found?.index, 0);
  assert.equal(found?.row.kind, 'activity');
  // The thinking block itself is the same row, and the message stays its own.
  assert.equal(findRowForItem(rows, 'a1')?.index, 0);
  assert.equal(findRowForItem(rows, 'u1')?.index, 1);
  assert.equal(findRowForItem(rows, 'nope'), undefined);
});

test('chatRows hides the process rows the desktop keeps in its detailed view', () => {
  const input: TranscriptItem[] = [
    userMessage('u1'),
    thinking('t1'),
    call('c1'),
    answer('a1'),
    { kind: 'changes', id: 'ch1', seq: 5, time: 3 },
    userMessage('u2'),
    answer('a2'),
  ];

  // Default: messages only, newest first (the list is inverted).
  assert.deepEqual(chatRows(input).map((row) => row.kind), ['assistant', 'user', 'assistant', 'user']);
  // Opted in: one folded activity line per turn (thinking + calls + changes).
  assert.deepEqual(chatRows(input, { showProcess: true }).map((row) => row.kind), [
    'assistant',
    'user',
    'assistant',
    'activity',
    'user',
  ]);

  const withTurn: TranscriptItem[] = [
    { kind: 'turn', id: 'turn-1', label: 'start', time: 0 },
    userMessage('u1'),
    { kind: 'todo', id: 'tasks', items: [], time: 1 },
  ];
  assert.deepEqual(chatRows(withTurn).map((row) => row.kind), ['user'], 'tasks and separators stay out');
  assert.deepEqual(chatRows(withTurn, { showTurns: true }).map((row) => row.kind), ['user', 'turn']);
});

test('hidden process details also hide an answer reasoning disclosure', () => {
  // The disclosure opens itself while the model thinks and closes when the
  // answer lands; hiding it must not leave the collapsed header behind.
  const mixed: TranscriptItem = { kind: 'assistant', id: 'a1', text: '答案', reasoning: '想一想', time: 2 };
  const hidden = chatRows([mixed]);
  assert.equal(hidden.length, 1);
  assert.equal(hidden[0].kind, 'assistant');
  assert.equal((hidden[0] as { reasoning?: string }).reasoning, undefined, 'no 思考过程 header');
  assert.equal((hidden[0] as { text: string }).text, '答案', 'the answer itself stays');

  // Opted in, the disclosure comes back untouched.
  const shown = chatRows([mixed], { showProcess: true });
  assert.equal((shown[0] as { reasoning?: string }).reasoning, '想一想');
  // An answer that is only an image keeps its images and loses the disclosure.
  const imageOnly: TranscriptItem = {
    kind: 'assistant', id: 'a2', text: '', reasoning: '想', images: [{ type: 'image', url: 'u' }], time: 3,
  };
  assert.deepEqual(chatRows([imageOnly])[0]?.kind, 'assistant');
});

test('a reasoning-only step disappears with the process rows', () => {
  const input: TranscriptItem[] = [userMessage('u1'), thinking('t1'), answer('a1')];
  assert.deepEqual(chatRows(input).map((row) => row.kind), ['assistant', 'user']);
  assert.deepEqual(chatRows(input, { showProcess: true }).map((row) => row.kind), [
    'assistant',
    'activity',
    'user',
  ]);
});

test('a whitespace-only assistant row never leaves a bare action bar', () => {
  const blank: TranscriptItem = {
    kind: 'assistant', id: 'blank', text: '  \n ', reasoning: '', time: 1,
    usage: { totalTokens: 100 },
  };
  // Live and archived events both produce rows like this when the model only
  // emitted a whitespace text block next to a tool call / reasoning block.
  assert.deepEqual(chatRows([blank]), []);
  assert.deepEqual(chatRows([blank], { showProcess: true }), []);

  const reasoningOnly: TranscriptItem = { ...blank, id: 'thought', reasoning: '先想一下' };
  assert.deepEqual(chatRows([reasoningOnly]), []);
  assert.deepEqual(chatRows([reasoningOnly], { showProcess: true }).map((row) => row.kind), ['activity']);
});

test('the live row never renders reasoning while it streams', () => {
  const thinkingOnly: TranscriptItem = {
    kind: 'assistant', id: 'streaming-x', text: '', reasoning: '想一想', streaming: true, time: 1,
  };
  // Nothing but a thought: fall back to the typing dots (either mode).
  assert.equal(displayStreamingRow(thinkingOnly, false), undefined);
  assert.equal(displayStreamingRow(thinkingOnly, true), undefined);

  const withText: TranscriptItem = { ...thinkingOnly, text: '答案' } as TranscriptItem;
  const stripped = displayStreamingRow(withText, false);
  assert.equal((stripped as { reasoning?: string }).reasoning, undefined);
  assert.equal((stripped as { text: string }).text, '答案');
  const strippedLive = displayStreamingRow(withText, true);
  assert.equal((strippedLive as { reasoning?: string }).reasoning, undefined);
  assert.equal((strippedLive as { text: string }).text, '答案');

  // Whitespace is not an answer either, and a non-assistant row passes through.
  const blank: TranscriptItem = { ...thinkingOnly, text: '  \n ' } as TranscriptItem;
  assert.equal(displayStreamingRow(blank, false), undefined);
  const user: TranscriptItem = { kind: 'user', id: 'u1', text: '', time: 1 };
  assert.equal(displayStreamingRow(user, false), user);
  assert.equal(displayStreamingRow(undefined, false), undefined);
});
