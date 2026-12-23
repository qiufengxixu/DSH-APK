/**
 * 「清理离线档案」的分组与合计：按文件夹分组、组内按体积排、勾选后算剩余。
 *
 * Run: node --test src/lib/__tests__/archive-cleanup.test.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sourceLoader } from './load-source.mjs';

const {
  archiveCleanupGroups,
  archiveCleanupDevices,
  cleanupTotals,
  cleanupDeviceTotals,
  cleanupSelectionKey,
  deviceFullySelected,
  devicePartiallySelected,
  groupFullySelected,
  groupPartiallySelected,
  CLEANUP_MISSING_GROUP,
} = sourceLoader()('archive-cleanup');

const MB = 1024 * 1024;

function entry(title, mb, updatedAt = 1) {
  return { title, projectId: null, mode: 'snapshot', savedAt: 1, lastSeq: 10, bytes: mb * MB, events: 3, firstSeq: 1, updatedAt, truncated: false, file: 'archives/x.jsonl' };
}

const WORKSPACES = [
  { id: 'w1', title: 'DSH-APK', path: 'D:\\AI项目\\DSH-APK' },
  { id: 'w2', title: 'notes', path: 'D:\\notes' },
];

const SESSIONS = [
  { sessionId: 's1', title: '大对话', workspaceId: 'w1', updatedAt: 5 },
  { sessionId: 's2', title: '小对话', workspaceId: 'w1', updatedAt: 6 },
  { sessionId: 's3', title: '没下载的', workspaceId: 'w1', updatedAt: 7 },
  { sessionId: 's4', title: '笔记对话', workspaceId: 'w2', updatedAt: 8 },
];

const ARCHIVES = {
  s1: entry('大对话', 200),
  s2: entry('小对话', 20),
  s4: entry('笔记对话', 50),
  gone: entry('电脑上删掉的对话', 80),
};

test('folders come from the session list, empty ones are skipped, rows sort big first', () => {
  const groups = archiveCleanupGroups({ archives: ARCHIVES, sessions: SESSIONS, workspaces: WORKSPACES });
  assert.deepEqual(groups.map((group) => group.name), ['DSH-APK', 'notes', '电脑上已找不到']);
  assert.equal(groups[0].rows.length, 2, '没下载过的对话不出现在清理页');
  assert.deepEqual(groups[0].rows.map((row) => row.title), ['大对话', '小对话']);
  assert.equal(groups[0].bytes, 220 * MB);
  assert.equal(groups[2].id, CLEANUP_MISSING_GROUP);
  assert.equal(groups[2].rows[0].title, '电脑上删掉的对话', '失效档案用档案里记的标题');
});

test('an archive whose session is gone never mixes into a real folder', () => {
  const groups = archiveCleanupGroups({ archives: ARCHIVES, sessions: SESSIONS, workspaces: WORKSPACES });
  const ids = groups.flatMap((group) => group.rows.map((row) => row.sessionId));
  assert.equal(ids.filter((id) => id === 'gone').length, 1);
  assert.equal(groups[0].rows.some((row) => row.sessionId === 'gone'), false);
});

test('no archives means nothing to list', () => {
  assert.deepEqual(archiveCleanupGroups({ archives: {}, sessions: SESSIONS, workspaces: WORKSPACES }), []);
  assert.deepEqual(archiveCleanupGroups({ archives: null, sessions: [], workspaces: undefined }), []);
});

test('the footer adds up what is ticked and what is left', () => {
  const groups = archiveCleanupGroups({ archives: ARCHIVES, sessions: SESSIONS, workspaces: WORKSPACES });
  const totals = cleanupTotals(groups, new Set(['s1', 'gone']));
  assert.equal(totals.count, 2);
  assert.equal(totals.bytes, 280 * MB);
  assert.equal(totals.total, 350 * MB);
  assert.equal(totals.remaining, 70 * MB);
});

test('nothing ticked leaves everything in place', () => {
  const groups = archiveCleanupGroups({ archives: ARCHIVES, sessions: SESSIONS, workspaces: WORKSPACES });
  const totals = cleanupTotals(groups, new Set());
  assert.deepEqual(totals, { count: 0, bytes: 0, total: 350 * MB, remaining: 350 * MB });
});

test('a folder row knows full, partial and empty selection', () => {
  const groups = archiveCleanupGroups({ archives: ARCHIVES, sessions: SESSIONS, workspaces: WORKSPACES });
  const folder = groups[0];
  assert.equal(groupFullySelected(folder, new Set()), false);
  assert.equal(groupPartiallySelected(folder, new Set()), false);
  assert.equal(groupPartiallySelected(folder, new Set(['s1'])), true);
  assert.equal(groupFullySelected(folder, new Set(['s1'])), false);
  assert.equal(groupFullySelected(folder, new Set(['s1', 's2'])), true);
  assert.equal(groupPartiallySelected(folder, new Set(['s1', 's2'])), false, '全选时不该再显示半选');
});

test('junk archive entries are ignored instead of drawing empty rows', () => {
  const groups = archiveCleanupGroups({
    archives: { s1: entry('', 0), bad: null, '': entry('空 id', 5) },
    sessions: SESSIONS,
    workspaces: WORKSPACES,
  });
  assert.deepEqual(groups.map((group) => group.id), ['workspace:w1']);
  assert.deepEqual(groups[0].rows.map((row) => row.sessionId), ['s1']);
  assert.equal(groups[0].rows[0].title, '大对话', '档案没标题时退回会话列表里的标题');
  assert.equal(groups[0].rows[0].bytes, 0);
});

test('cleanup lists every device separately, even when two devices share a session id', () => {
  const devices = archiveCleanupDevices([
    {
      hostId: 'h1',
      name: '电脑 A',
      online: true,
      archives: { s1: entry('A 的对话', 100) },
      sessions: SESSIONS,
      workspaces: WORKSPACES,
    },
    {
      hostId: 'h2',
      name: '电脑 B',
      orphan: true,
      archives: { s1: entry('B 的对话', 50) },
      sessions: [{ sessionId: 's1', title: 'B 的对话', workspaceId: 'w2' }],
      workspaces: WORKSPACES,
    },
    {
      hostId: 'h3',
      name: '没有档案的设备',
      archives: {},
      sessions: [],
    },
  ]);
  assert.deepEqual(devices.map((device) => device.hostId), ['h1', 'h2'], '没有档案的设备不列出来');
  assert.equal(devices[1].orphan, true);
  assert.equal(devices[0].count, 1);
  assert.equal(devices[1].count, 1);
  assert.equal(devices[0].bytes, 100 * MB);
  assert.equal(devices[1].bytes, 50 * MB);

  const keyA = cleanupSelectionKey('h1', 's1');
  const keyB = cleanupSelectionKey('h2', 's1');
  assert.notEqual(keyA, keyB, '同一个 sessionId 在两台设备上必须是两个勾选项');

  const totals = cleanupDeviceTotals(devices, new Set([keyA]));
  assert.equal(totals.count, 1);
  assert.equal(totals.bytes, 100 * MB);
  assert.equal(totals.total, 150 * MB);
  assert.equal(totals.remaining, 50 * MB);
  assert.equal(deviceFullySelected(devices[0], new Set([keyA])), true);
  assert.equal(deviceFullySelected(devices[1], new Set([keyA])), false);
  assert.equal(devicePartiallySelected(devices[1], new Set([keyA])), false);
});

test('folder selection and totals use the device prefix when one is given', () => {
  const devices = archiveCleanupDevices([
    {
      hostId: 'h1',
      name: '电脑 A',
      archives: ARCHIVES,
      sessions: SESSIONS,
      workspaces: WORKSPACES,
    },
  ]);
  const folder = devices[0].groups[0];
  assert.equal(groupFullySelected(folder, new Set(['s1', 's2'])), true, '不带设备前缀仍按旧规则');
  assert.equal(groupFullySelected(folder, new Set(['s1', 's2']), 'h1'), false);
  const prefixed = new Set([cleanupSelectionKey('h1', 's1'), cleanupSelectionKey('h1', 's2')]);
  assert.equal(groupFullySelected(folder, prefixed, 'h1'), true);
  assert.equal(groupPartiallySelected(folder, prefixed, 'h1'), false);
  assert.equal(groupPartiallySelected(folder, new Set([cleanupSelectionKey('h1', 's1')]), 'h1'), true);
});
