/**
 * archive-live: 「助手还在输出 / 已经显示出来」的文字怎么变成可离线阅读的内容。
 *
 * 这组测试锁的是三件用户能感觉到的事：
 *  - 输出的字要随着 chunk 立刻累积（而不是只等最终 assistant/message）；
 *  - 思考内容不进档案；
 *  - 最终 durable 事件或回合结束后，旁路文字必须判定过期、不再重复显示。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  applyLiveFrame,
  archiveLiveEvent,
  liveArchiveIsStale,
  liveFromSnapshot,
  parseArchiveLive,
  toArchiveLiveFile,
  type ArchiveLiveState,
} from '../archive-live.ts';
import { buildTranscript } from '../transcript.ts';

type Frame = Parameters<typeof applyLiveFrame>[1];

const start = (attemptId = 'att-1', startedAfterSeq = 10): Frame => ({
  type: 'start',
  attemptId,
  revision: 1,
  turn: 1,
  step: 1,
  startedAfterSeq,
} as Frame);

const chunk = (text: string, attemptId = 'att-1', type = 'text-delta'): Frame => ({
  type: 'chunk',
  attemptId,
  revision: 2,
  index: 0,
  chunk: { type, text },
} as Frame);

const end = (attemptId = 'att-1'): Frame => ({ type: 'end', attemptId, revision: 3 } as Frame);

test('visible chunks accumulate immediately and reasoning stays out of the archive', () => {
  let state: ArchiveLiveState | null = null;
  state = applyLiveFrame(state, start());
  state = applyLiveFrame(state, chunk('你'));
  state = applyLiveFrame(state, chunk('先想', 'att-1', 'reasoning-delta'));
  state = applyLiveFrame(state, chunk('好'));
  assert.equal(state?.text, '你好');
  assert.equal(state?.startedAfterSeq, 10);
  assert.equal(state?.active, true);
});

test('end keeps the text until the durable assistant event replaces it', () => {
  let state = applyLiveFrame(null, start());
  state = applyLiveFrame(state, chunk('快好了'));
  state = applyLiveFrame(state, end());
  assert.equal(state?.text, '快好了');
  assert.equal(state?.active, false);
});

test('a new start resets the text and records the new durable watermark', () => {
  let state = applyLiveFrame(null, start('old', 10));
  state = applyLiveFrame(state, chunk('旧文字', 'old'));
  state = applyLiveFrame(state, start('new', 20));
  assert.equal(state?.attemptId, 'new');
  assert.equal(state?.text, '');
  assert.equal(state?.startedAfterSeq, 20);
});

test('a chunk without a start can still recover an in-flight attempt', () => {
  const state = applyLiveFrame(null, chunk('半句话'));
  assert.equal(state?.attemptId, 'att-1');
  assert.equal(state?.text, '半句话');
  assert.equal(state?.startedAfterSeq, -1);
  assert.equal(applyLiveFrame(null, end()), null);
});

test('a snapshot baseline restores the text already emitted before the phone subscribed', () => {
  const state = liveFromSnapshot({
    revision: 12,
    activeAttempt: {
      attemptId: 'att-live',
      startedAfterSeq: 42,
      nextIndex: 2,
      stream: [{ type: 'text-chunks', texts: ['已经', '输出'] }],
    },
  });
  assert.equal(state?.attemptId, 'att-live');
  assert.equal(state?.startedAfterSeq, 42);
  assert.equal(state?.text, '已经输出');
  assert.equal(state?.active, true);
  // 没有 activeAttempt（只有 revision）就表示现在没有在输出。
  assert.equal(liveFromSnapshot({ revision: 12 }), null);
});

test('the live sidecar round-trips valid JSON and rejects malformed data', () => {
  const file = toArchiveLiveFile({ attemptId: 'att', startedAfterSeq: 7, text: '输出中', active: true }, 12345);
  assert.ok(file !== null);
  const parsed = parseArchiveLive(JSON.stringify(file));
  assert.deepEqual(parsed, file);
  assert.equal(parseArchiveLive('{'), null);
  assert.equal(parseArchiveLive(JSON.stringify({ version: 1, attemptId: 'x' })), null);
  // 空正文不写旁路：否则会留下一个永远读不出来的空文件。
  assert.equal(toArchiveLiveFile({ attemptId: 'att', startedAfterSeq: 7, text: '   ', active: true }, 12345), null);
});

test('a durable assistant message or turn end makes the live sidecar stale', () => {
  const state: ArchiveLiveState = { attemptId: 'att', startedAfterSeq: 10, text: '输出', active: true };
  assert.equal(liveArchiveIsStale(state, [{ type: 'assistant/message', seq: 11 }]), true);
  assert.equal(liveArchiveIsStale(state, [{ type: 'turn/end', seq: 12 }]), true);
  assert.equal(liveArchiveIsStale(state, [{ type: 'turn/start', seq: 12 }]), true);
  assert.equal(liveArchiveIsStale(state, [{ type: 'assistant/attempt', seq: 11 }]), true);
  // 比水位更早的事件属于上一轮；或者只是 user/tool 事件，都不能把当前输出删掉。
  assert.equal(liveArchiveIsStale(state, [{ type: 'assistant/message', seq: 10 }]), false);
  assert.equal(liveArchiveIsStale(state, [{ type: 'assistant/message', seq: 9 }]), false);
  assert.equal(liveArchiveIsStale(state, [{ type: 'user/message', seq: 11 }, { type: 'tool/result', seq: 12 }]), false);
  assert.equal(liveArchiveIsStale(null, []), true);
});

test('the synthetic live event renders as the next assistant message', () => {
  const live = archiveLiveEvent(
    { attemptId: 'att', startedAfterSeq: 10, text: '正在输出', active: true, updatedAt: 1234 },
    10,
  );
  assert.ok(live !== null);
  assert.equal(live.type, 'assistant/message');
  assert.equal(live.seq, 10.5);
  const data = live.data as { message?: { content?: { text?: string }[] } };
  assert.equal(data.message?.content?.[0]?.text, '正在输出');

  const rows = buildTranscript([
    {
      type: 'user/message',
      seq: 10,
      time: 1000,
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '问一下' }] },
    },
    live,
  ]);
  assert.ok(rows.some((row) => row.kind === 'assistant' && row.text === '正在输出'));
  assert.equal(archiveLiveEvent({ attemptId: 'att', startedAfterSeq: 10, text: '  ', active: true }, 10), null);
});
