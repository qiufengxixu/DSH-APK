import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildStreamingRow, type TranscriptItem } from '../transcript.ts';

type AssistantRow = Extract<TranscriptItem, { kind: 'assistant' }>;

const history: TranscriptItem[] = [
  { kind: 'user', id: 'u1', text: 'hi', time: 1000 },
  { kind: 'assistant', id: 'a1', text: 'done', time: 2000 },
];

const streaming = (text: string, reasoning?: string, active?: boolean): AssistantRow | undefined =>
  buildStreamingRow(history, { text, ...(reasoning ? { reasoning } : {}), ...(active === undefined ? {} : { active }), attemptId: 'a9' }) as
    | AssistantRow
    | undefined;

test('the live reply becomes its own row without touching the transcript', () => {
  const row = streaming('partial', 'thinking');
  assert.equal(row?.kind, 'assistant');
  assert.equal(row?.text, 'partial');
  assert.equal(row?.reasoning, 'thinking');
  assert.equal(row?.id, 'streaming-a9');
  assert.equal(row?.streaming, true);
  assert.equal(row?.time, 2000, 'stamped with the last known transcript time');
  assert.deepEqual(history.map((item) => item.id), ['u1', 'a1'], 'history is never mutated');
});

test('no text and no reasoning means no row', () => {
  assert.equal(buildStreamingRow(history, { text: '   ' }), undefined);
  assert.equal(buildStreamingRow(history, null), undefined);
  assert.equal(buildStreamingRow(undefined, undefined), undefined);
});

test('a message that already landed is not shown twice', () => {
  const rows: TranscriptItem[] = [{ kind: 'assistant', id: 'a2', text: 'final', time: 5 }];
  assert.equal(buildStreamingRow(rows, { text: 'final' }), undefined);
  assert.equal(buildStreamingRow(rows, { text: 'final', reasoning: 'r' })?.kind, 'assistant');
});

test('an inactive stream keeps the row but stops the caret', () => {
  assert.equal(streaming('x', undefined, false)?.streaming, false);
});
