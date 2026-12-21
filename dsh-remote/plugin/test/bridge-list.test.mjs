import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DshBridge } from '../src/dsh/bridge.mjs';

test('bridge pagination includes main sessions beyond the first 100 child tasks', async () => {
  const bridge = new DshBridge({ get: () => undefined }, {});
  bridge.controller = { list: async () => ({ items: Array.from({ length: 105 }, (_, i) => ({
    sessionId: String(i), parentSessionId: i < 100 ? '104' : null,
    origin: i < 100 ? 'subagent' : null,
  })) }) };
  const first = await bridge.listSessions({ limit: 100 });
  assert.equal(first.items.length, 100);
  assert.equal(first.items[0].origin, 'subagent');
  assert.equal(first.items[0].parentSessionId, '104');
  assert.equal(first.nextCursor, '100');
  const second = await bridge.listSessions({ limit: 100, cursor: first.nextCursor });
  assert.deepEqual(second.items.map((row) => row.sessionId), ['100', '101', '102', '103', '104']);
  assert.equal(second.nextCursor, null);
  await assert.rejects(() => bridge.listSessions({ cursor: '-1' }), { code: 'invalid-argument' });
});

test('empty drafts never reach the phone list, fresh or old', async () => {
  // "新建会话" creates a real DSH session before anything is typed; a blank one
  // must not show up as 未命名对话 in 未分组 — not even in the first minutes.
  const bridge = new DshBridge({ get: () => undefined }, {});
  const now = Date.now();
  bridge.controller = { list: async () => ({ items: [
    { sessionId: 'fresh-blank', blank: true, updatedAt: now - 60_000, title: null },
    { sessionId: 'old-blank', blank: true, updatedAt: now - 30 * 24 * 60 * 60 * 1000 },
    { sessionId: 'real', blank: false, updatedAt: now - 5_000, title: '词工' },
    { sessionId: 'legacy', updatedAt: now - 5_000, title: '没有 blank 字段的老会话' },
  ] }) };
  const page = await bridge.listSessions({ limit: 50 });
  assert.deepEqual(page.items.map((row) => row.sessionId), ['real', 'legacy']);
});
