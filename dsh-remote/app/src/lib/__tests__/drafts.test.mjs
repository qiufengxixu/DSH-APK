/**
 * Unit tests for the composer drafts (lib/drafts.ts).
 *
 * Run: node --test src/lib/__tests__/drafts.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { sourceLoader } from './load-source.mjs';

function setup(initial = {}) {
  const store = new Map(Object.entries(initial));
  const drafts = sourceLoader({
    '@react-native-async-storage/async-storage': {
      getItem: async (key) => (store.has(key) ? store.get(key) : null),
      setItem: async (key, value) => { store.set(key, value); },
      removeItem: async (key) => { store.delete(key); },
      getAllKeys: async () => [...store.keys()],
    },
  })('drafts');
  return { drafts, store };
}

test('the storage key is namespaced per session', () => {
  const { drafts } = setup();
  assert.equal(drafts.draftStorageKey('session-1'), 'dshremote_draft_v2:local:session-1');
  assert.notEqual(drafts.draftStorageKey('a'), drafts.draftStorageKey('b'));
});

test('an over-long draft is capped, short text is untouched', () => {
  const { drafts } = setup();
  assert.equal(drafts.capDraft('hello', 10), 'hello');
  assert.equal(drafts.capDraft('x'.repeat(12), 10), 'xxxxxxxxxx');
  assert.equal(drafts.capDraft('', 10), '');
  assert.equal(drafts.capDraft('打'.repeat(5), 3), '打打打');
});

test('save/load round-trips, and an empty draft deletes the key', async () => {
  const { drafts, store } = setup();
  await drafts.saveDraft('session-1', '还没发出去的一段话');
  assert.equal(store.get('dshremote_draft_v2:local:session-1'), '还没发出去的一段话');
  assert.equal(await drafts.loadDraft('session-1'), '还没发出去的一段话');

  // Whitespace only is the same as nothing typed.
  await drafts.saveDraft('session-1', '   \n ');
  assert.equal(store.has('dshremote_draft_v2:local:session-1'), false);
  assert.equal(await drafts.loadDraft('session-1'), '');
});

test('clearDraft forgets one session and leaves the others alone', async () => {
  const { drafts, store } = setup();
  await drafts.saveDraft('a', 'one');
  await drafts.saveDraft('b', 'two');
  await drafts.clearDraft('a');
  assert.equal(store.has('dshremote_draft_v2:local:a'), false);
  assert.equal(await drafts.loadDraft('b'), 'two');
});

test('a missing or broken store never throws', async () => {
  const drafts = sourceLoader({
    '@react-native-async-storage/async-storage': {
      getItem: async () => { throw new Error('disk on fire'); },
      setItem: async () => { throw new Error('disk on fire'); },
      removeItem: async () => { throw new Error('disk on fire'); },
    },
  })('drafts');
  assert.equal(await drafts.loadDraft('s'), '');
  await drafts.saveDraft('s', 'x');
  await drafts.clearDraft('s');
  assert.equal(await drafts.loadDraft(undefined), '');
});


test('draft images keep only usable fields and cap the list', () => {
  const { drafts } = setup();
  const rows = drafts.normalizeDraftImages([
    { id: 'a', name: 'a.jpg', mediaType: 'image/jpeg', uri: 'file:///x/a.jpg', data: 'ignored' },
    { uri: 'file:///x/b.png' },
    { id: 'c' },
    null,
    'nonsense',
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].uri, 'file:///x/a.jpg');
  assert.equal(rows[1].mediaType, 'image/jpeg', 'defaults when missing');
  assert.equal(drafts.normalizeDraftImages('nope').length, 0);
  const many = Array.from({ length: 20 }, (_, i) => ({ id: String(i), uri: 'file:///x/' + i + '.jpg', mediaType: 'image/jpeg' }));
  assert.equal(drafts.normalizeDraftImages(many).length, drafts.DRAFT_IMAGE_LIMIT);
});

test('draft images round-trip through storage and clear', async () => {
  const { drafts } = setup();
  await drafts.saveDraftImages('s1', [{ id: 'a', uri: 'file:///x/a.jpg', mediaType: 'image/jpeg' }]);
  const loaded = await drafts.loadDraftImages('s1');
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].uri, 'file:///x/a.jpg');
  await drafts.clearDraftImages('s1');
  assert.deepEqual(await drafts.loadDraftImages('s1'), []);
  // 空列表会删键，而不是存一个空数组
  await drafts.saveDraftImages('s2', []);
  assert.deepEqual(await drafts.loadDraftImages('s2'), [], 'empty stays empty');
});
test('listDraftSessionIds covers text and image drafts without duplicates', async () => {
  const { drafts, store } = setup();
  await drafts.saveDraft('s1', 'hello');
  await drafts.saveDraftImages('s1', [{ id: 'a', uri: 'file:///x/drafts/a.jpg', mediaType: 'image/jpeg' }]);
  await drafts.saveDraftImages('s2', [{ id: 'b', uri: 'file:///x/drafts/b.jpg', mediaType: 'image/jpeg' }]);
  store.set('dshremote_draft_v1:', 'junk-key-without-session');
  const ids = (await drafts.listDraftSessionIds()).sort();
  assert.deepEqual(ids, ['s1', 's2'], 'one entry per session, empty ids dropped');
  await drafts.clearDraft('s1');
  await drafts.clearDraftImages('s1');
  assert.deepEqual(await drafts.listDraftSessionIds(), ['s2']);
});