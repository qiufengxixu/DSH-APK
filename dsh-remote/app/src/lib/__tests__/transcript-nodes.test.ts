/**
 * Unit tests for the turn-level 「节点」 rows (lib/transcript-nodes.ts).
 *
 * Run: node --test src/lib/__tests__/transcript-nodes.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { NODE_SUMMARY_MAX, buildTurnNodes, nodeSummary } from '../transcript-nodes.ts';
import type { TranscriptItem } from '../transcript.ts';

const user = (id: string, text: string, time = 100): TranscriptItem => ({ kind: 'user', id, text, time });

const reply = (id: string, text: string): TranscriptItem => ({ kind: 'assistant', id, text, time: 200 });

/** A reasoning-only assistant message: one thinking block in the activity rules. */
const thinking = (id: string, streaming = false): TranscriptItem => ({
  kind: 'assistant', id, text: '', reasoning: '先想一想', streaming, time: 150,
});

const tool = (id: string, status: 'running' | 'ok' | 'error' = 'ok'): TranscriptItem => ({
  kind: 'tool', id, callId: id, name: 'pwsh', status, time: 160,
});

test('one row per user turn, in transcript order', () => {
  const rows = buildTurnNodes([
    { kind: 'turn', id: 'turn-start-1', label: 'start', time: 10 },
    user('u1', '第一轮', 1000),
    reply('a1', '好的'),
    user('u2', '第二轮', 5000),
    reply('a2', '嗯'),
  ]);
  assert.deepEqual(rows.map((row) => row.key), ['turn-u1', 'turn-u2']);
  assert.deepEqual(rows.map((row) => row.targetId), ['u1', 'u2']);
  assert.deepEqual(rows.map((row) => row.time), [1000, 5000]);
  assert.deepEqual(rows.map((row) => row.title), ['第一轮', '第二轮']);
});

test('each row counts only the members of its own turn', () => {
  const rows = buildTurnNodes([
    user('u1', '跑一下'),
    thinking('t1'),
    tool('c1'),
    tool('c2'),
    thinking('t2'),
    tool('c3'),
    reply('a1', '完成'),
    user('u2', '再来'),
    thinking('t3'),
  ]);
  assert.equal(rows[0]?.meta, '思考 2 · 工具 3');
  assert.equal(rows[1]?.meta, '思考 1');
});

test('the title is the first line, markdown stripped and cut at 40 characters', () => {
  const rows = buildTurnNodes([
    user('u1', '### 请帮我检查这个仓库的结构\n第二行是很长的补充说明'),
    user('u2', '\n\n真正的第一行\n第二行'),
    user('u3', 'x'.repeat(120)),
  ]);
  assert.equal(rows[0]?.title, '请帮我检查这个仓库的结构');
  assert.equal(rows[1]?.title, '真正的第一行');
  assert.equal(rows[2]?.title.length, NODE_SUMMARY_MAX);
  assert.ok(rows[2]?.title.endsWith('…'));
});

test('a prompt without text still gets a row with a readable title', () => {
  const imageOnly: TranscriptItem = { kind: 'user', id: 'u-img', text: '', images: [{ type: 'image' }], time: 5 };
  const empty: TranscriptItem = { kind: 'user', id: 'u-empty', text: '', time: 6 };
  const rows = buildTurnNodes([imageOnly, empty]);
  assert.equal(rows[0]?.title, '图片 ×1');
  assert.equal(rows[1]?.title, '（空消息）');
  assert.equal(rows[0]?.meta, undefined, 'a turn without activity has no meta line');
});

test('a pending question or approval flags the turn that owns its call', () => {
  const items = [
    user('u1', '一'),
    tool('c1'),
    reply('a1', 'x'),
    user('u2', '二'),
    tool('c2'),
  ];
  const asking = buildTurnNodes(items, { questions: [{ callId: 'c1' }] });
  assert.equal(asking[0]?.attention, true);
  assert.equal(asking[1]?.attention, undefined);

  const approving = buildTurnNodes(items, { approvals: [{ callId: 'c2' }] });
  assert.equal(approving[0]?.attention, undefined);
  assert.equal(approving[1]?.attention, true);
});

test('a pending item without a call belongs to the newest turn', () => {
  const rows = buildTurnNodes([user('u1', '一'), user('u2', '二')], { questions: [{ id: 'q1' }] });
  assert.equal(rows[0]?.attention, undefined);
  assert.equal(rows[1]?.attention, true);
});

test('an empty transcript yields no rows', () => {
  assert.deepEqual(buildTurnNodes([]), []);
  assert.deepEqual(buildTurnNodes(undefined), []);
  assert.deepEqual(buildTurnNodes(null), []);
});

test('a prompt-less session falls back to assistant rows instead of going empty', () => {
  const rows = buildTurnNodes([
    reply('a1', '第一段回答'),
    tool('c1'),
    { kind: 'assistant', id: 'a2', text: '', reasoning: '只有思考', time: 300 },
    { kind: 'assistant', id: 'a3', text: '正在写', streaming: true, time: 400 },
  ]);
  assert.deepEqual(rows.map((row) => row.key), ['node-a1', 'node-a3']);
  assert.deepEqual(rows.map((row) => row.targetId), ['a1', 'a3']);
  assert.deepEqual(rows.map((row) => row.title), ['第一段回答', '正在写']);
  assert.equal(rows[0]?.meta, undefined, 'fallback rows carry no counts');
  assert.equal(rows[1]?.live, true);
  // A transcript with neither prompts nor assistant text stays empty.
  assert.deepEqual(buildTurnNodes([tool('c9')]), []);
});

test('a turn is live while a member streams or runs, and settled afterwards', () => {
  const live = buildTurnNodes([
    user('u1', '一'),
    thinking('t1', true),
    tool('c1', 'running'),
  ]);
  assert.equal(live[0]?.live, true);
  assert.equal(live[0]?.meta, '思考 1 · 工具 1 · 进行中');

  const streamingAnswer = buildTurnNodes([
    user('u2', '二'),
    { kind: 'assistant', id: 'a2', text: '写到一半', streaming: true, time: 300 },
  ]);
  assert.equal(streamingAnswer[0]?.live, true);
  assert.equal(streamingAnswer[0]?.meta, '进行中');

  const settled = buildTurnNodes([
    user('u3', '三'),
    thinking('t3'),
    tool('c3', 'ok'),
    reply('a3', '完成'),
  ]);
  assert.equal(settled[0]?.live, false);
  assert.equal(settled[0]?.meta, '思考 1 · 工具 1');
});

test('nodeSummary keeps one decorated line and cuts long text', () => {
  assert.equal(nodeSummary('\n\n### 标题\n第二行'), '标题');
  assert.equal(nodeSummary('> 引用'), '引用');
  assert.equal(nodeSummary('- 列表项'), '列表项');
  assert.equal(nodeSummary('   '), '');
  assert.equal(nodeSummary(undefined), '');
  const long = nodeSummary('y'.repeat(120));
  assert.equal(long.length, NODE_SUMMARY_MAX);
  assert.ok(long.endsWith('…'));
});
