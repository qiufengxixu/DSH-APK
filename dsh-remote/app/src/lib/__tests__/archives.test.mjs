/**
 * archives: 落盘层（文件 + 索引）用假的 expo-file-system / AsyncStorage 跑。
 *
 * 验的是四条不变量：
 *  - 快照写文件后索引和文件说得一样（bytes / events / lastSeq）；
 *  - 追加只写 seq > lastSeq 的部分（同一条重复到达不会写两遍）；
 *  - 容量到顶就标 truncated、不再长；
 *  - 删除后文件和索引都干净；写快照失败时旧档案原样保留。
 *
 * Run: node --test src/lib/__tests__/archives.test.mjs
 */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';

import { sourceLoader } from './load-source.mjs';

/* ------------------------------------------------------------- 假文件系统 */

function fakeFileSystem() {
  /** uri -> 文本内容（存在的文件才有条目） */
  const files = new Map();
  /** 让某个 uri 的下一次 write / move 抛错（模拟磁盘满、被系统回收） */
  const failures = new Map();

  const uriOf = (parts) => parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('/');

  class Directory {
    constructor(...parts) {
      this.uri = uriOf(parts);
    }
    create() {}
    list() {
      return [];
    }
    createFile(name, _mime) {
      const file = new File(this, name);
      files.set(file.uri, '');
      return file;
    }
  }

  class File {
    constructor(...parts) {
      this.uri = uriOf(parts);
    }
    get exists() {
      return files.has(this.uri);
    }
    get size() {
      return files.has(this.uri) ? Buffer.byteLength(files.get(this.uri), 'utf8') : 0;
    }
    create() {
      if (!files.has(this.uri)) files.set(this.uri, '');
    }
    async write(content, options) {
      if (failures.get(this.uri) === 'write') {
        failures.delete(this.uri);
        throw new Error('磁盘写入失败');
      }
      const previous = options?.append === true ? files.get(this.uri) ?? '' : '';
      files.set(this.uri, previous + content);
    }
    async text() {
      if (!files.has(this.uri)) throw new Error('文件不存在');
      return files.get(this.uri);
    }
    delete() {
      files.delete(this.uri);
    }
    async move(target, options) {
      if (failures.get(this.uri) === 'move') {
        failures.delete(this.uri);
        throw new Error('移动失败');
      }
      if (files.has(target.uri) && options?.overwrite !== true) throw new Error('目标已存在');
      const content = files.get(this.uri) ?? '';
      files.delete(this.uri);
      files.set(target.uri, content);
    }
  }

  return {
    module: {
      Directory,
      File,
      Paths: { document: new Directory('file:///document') },
      EncodingType: { UTF8: 'utf8', Base64: 'base64' },
    },
    files,
    failNext(uri, kind) {
      failures.set(uri, kind);
    },
  };
}

function fakeStorage() {
  const store = new Map();
  const module = {
    async getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async setItem(key, value) {
      store.set(key, value);
    },
    async removeItem(key) {
      store.delete(key);
    },
  };
  // archives.ts 用 `import AsyncStorage from ...`，转成 CJS 后读 `.default`；
  // 让 default 指向同一个对象，测试里替换 setItem 才会真的生效。
  module.default = module;
  return {
    module,
    store,
    read(key) {
      return store.has(key) ? JSON.parse(store.get(key)) : undefined;
    },
    write(key, value) {
      store.set(key, JSON.stringify(value));
    },
  };
}

const INDEX_KEY = 'dshremote_archives_v2:local';

/** 一条事件（带 seq、带正文）。 */
function event(seq, text = '第 ' + seq + ' 条消息') {
  return {
    type: 'user/message',
    seq,
    time: 1767000000000 + seq,
    data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'rpc-' + seq } },
  };
}

function setup() {
  const fs = fakeFileSystem();
  const storage = fakeStorage();
  const load = sourceLoader({
    'expo-file-system': fs.module,
    '@react-native-async-storage/async-storage': storage.module,
  });
  const archives = load('archives');
  const format = load('archive-format');
  return { archives, format, fs, storage, load };
}

const SESSION = 'session-abc123';

/* ---------------------------------------------------------------- 快照 */

test('a snapshot writes one JSON line per event and records it in the index', async () => {
  const { archives, format, fs, storage } = setup();
  const items = format.toArchiveLines([event(1), event(2), event(3)]);
  const entry = await archives.writeArchiveSnapshot({
    sessionId: SESSION,
    title: '整理截图',
    projectId: 'ws-1',
    hostId: 'host-1',
    items,
  });

  assert.equal(entry.title, '整理截图');
  assert.equal(entry.projectId, 'ws-1');
  assert.equal(entry.mode, 'snapshot');
  assert.equal(entry.events, 3);
  assert.equal(entry.lastSeq, 3);
  assert.equal(entry.firstSeq, 1);
  assert.equal(entry.truncated, false);
  assert.equal(entry.hostId, 'host-1');
  assert.equal(entry.file, 'archives/local/' + SESSION + '.jsonl');

  const text = fs.files.get('file:///document/archives/local/' + SESSION + '.jsonl');
  assert.ok(typeof text === 'string');
  const lines = text.trimEnd().split('\n');
  assert.equal(lines.length, 3);
  for (const line of lines) assert.equal(typeof JSON.parse(line).seq, 'number');
  // 索引里的字节数就是文件大小（写后读 file.size，不是估的）。
  assert.equal(entry.bytes, Buffer.byteLength(text, 'utf8'));

  const index = storage.read(INDEX_KEY);
  assert.deepEqual(Object.keys(index), [SESSION]);
  assert.equal(index[SESSION].lastSeq, 3);

  // 回读：事件顺序、正文都在。
  const loaded = await archives.readArchive(SESSION);
  assert.equal(loaded.events.length, 3);
  assert.deepEqual(loaded.events.map((item) => item.seq), [1, 2, 3]);
  assert.equal(loaded.events[1].data.content[0].text, '第 2 条消息');
  assert.equal(loaded.entry.title, '整理截图');
});

test('a snapshot replaces the old file instead of appending to it', async () => {
  const { archives, format } = setup();
  await archives.writeArchiveSnapshot({
    sessionId: SESSION,
    title: '旧标题',
    items: format.toArchiveLines([event(1), event(2)]),
  });
  const entry = await archives.writeArchiveSnapshot({
    sessionId: SESSION,
    title: '新标题',
    items: format.toArchiveLines([event(1), event(2), event(3)]),
  });
  assert.equal(entry.events, 3);
  assert.equal(entry.title, '新标题');
  const loaded = await archives.readArchive(SESSION);
  assert.equal(loaded.events.length, 3);
});

test('a follow archive survives a re-snapshot (no silent downgrade)', async () => {
  const { archives, format } = setup();
  await archives.writeArchiveSnapshot({ sessionId: SESSION, title: 't', items: format.toArchiveLines([event(1)]) });
  await archives.patchArchiveEntry(SESSION, { mode: 'follow' });
  const entry = await archives.writeArchiveSnapshot({
    sessionId: SESSION,
    title: 't',
    items: format.toArchiveLines([event(1), event(2)]),
  });
  assert.equal(entry.mode, 'follow');
});

test('reading an archive whose file disappeared prunes the index', async () => {
  const { archives, format, fs, storage } = setup();
  await archives.writeArchiveSnapshot({ sessionId: SESSION, title: 't', items: format.toArchiveLines([event(1)]) });
  fs.files.clear();
  assert.equal(await archives.readArchive(SESSION), null);
  // 清理是排队异步做的，等一拍再断言。
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(storage.read(INDEX_KEY)?.[SESSION], undefined);
  assert.equal(await archives.hasArchive(SESSION), false);
});

/* ---------------------------------------------------------------- 追加 */

test('appending only writes events newer than lastSeq', async () => {
  const { archives, format } = setup();
  await archives.writeArchiveSnapshot({ sessionId: SESSION, title: 't', items: format.toArchiveLines([event(1), event(2)]) });

  const first = await archives.appendArchiveEntries({
    sessionId: SESSION,
    items: format.toArchiveLines([event(2), event(3), event(4)]),
  });
  assert.equal(first.added, 2);
  assert.equal(first.entry.lastSeq, 4);
  assert.equal(first.entry.events, 4);
  assert.equal(first.entry.firstSeq, 1);

  // 同一批再来一次（SSE 重放）：一条都不写。
  const again = await archives.appendArchiveEntries({
    sessionId: SESSION,
    items: format.toArchiveLines([event(3), event(4)]),
  });
  assert.equal(again.added, 0);
  assert.equal(again.entry.events, 4);

  const loaded = await archives.readArchive(SESSION);
  assert.deepEqual(loaded.events.map((item) => item.seq), [1, 2, 3, 4]);
});

test('concurrent appends of the same events do not duplicate lines', async () => {
  const { archives, format } = setup();
  await archives.writeArchiveSnapshot({ sessionId: SESSION, title: 't', items: format.toArchiveLines([event(1)]) });
  const items = format.toArchiveLines([event(2), event(3)]);
  await Promise.all([
    archives.appendArchiveEntries({ sessionId: SESSION, items }),
    archives.appendArchiveEntries({ sessionId: SESSION, items }),
  ]);
  const loaded = await archives.readArchive(SESSION);
  assert.deepEqual(loaded.events.map((item) => item.seq), [1, 2, 3]);
});

test('an append to a session with no index entry is reported as missing', async () => {
  const { archives, format } = setup();
  const result = await archives.appendArchiveEntries({
    sessionId: 'session-unknown',
    items: format.toArchiveLines([event(1)]),
  });
  assert.equal(result.missing, true);
  assert.equal(result.added, 0);
});

/* ---------------------------------------------------------------- 上限 */

test('appending past the old 8 MB cap still works (single-session cap is gone)', async () => {
  const { archives, format, storage } = setup();
  await archives.writeArchiveSnapshot({ sessionId: SESSION, title: 't', items: format.toArchiveLines([event(1)]) });
  // 把索引里的体积改成「只差 200 字节就满」，比生成 8 MB 文本快得多，
  // 而且测的是同一个判断（planAppend 用 currentBytes 算剩余空间）。
  const index = storage.read(INDEX_KEY);
  index[SESSION].bytes = 8 * 1024 * 1024 - 200;
  storage.write(INDEX_KEY, index);
  archives.resetArchiveCache();

  const big = format.toArchiveLines([event(2, 'x'.repeat(4096))]);
  const result = await archives.appendArchiveEntries({ sessionId: SESSION, items: big });
  // 单条对话不再单独设上限（2026-12-05）：8 MB 的旧上限不该再截断。
  assert.equal(result.truncated, false);
  assert.equal(result.added, 1);
  assert.equal(result.entry.truncated, false);
  assert.equal(result.entry.events, 2);
});

test('the total cap counts the other archives', async () => {
  const { archives, format, storage } = setup();
  await archives.writeArchiveSnapshot({ sessionId: 'session-other', title: 'o', items: format.toArchiveLines([event(1)]) });
  await archives.writeArchiveSnapshot({ sessionId: SESSION, title: 't', items: format.toArchiveLines([event(1)]) });
  const index = storage.read(INDEX_KEY);
  index['session-other'].bytes = 200 * 1024 * 1024 - 100;
  storage.write(INDEX_KEY, index);
  archives.resetArchiveCache();

  const result = await archives.appendArchiveEntries({
    sessionId: SESSION,
    items: format.toArchiveLines([event(2, 'y'.repeat(1024))]),
  });
  assert.equal(result.truncated, true);
  assert.equal(result.reason, 'total-limit');
});

/* ---------------------------------------------------------------- 删除 */

test('deleting an archive removes the file, the index entry and any leftovers', async () => {
  const { archives, format, fs, storage } = setup();
  await archives.writeArchiveSnapshot({ sessionId: SESSION, title: 't', items: format.toArchiveLines([event(1)]) });
  // 模拟一次被中断的快照留下的临时文件。
  fs.files.set('file:///document/archives/local/.' + SESSION + '.jsonl.part', '{"half":');

  assert.equal(await archives.deleteArchive(SESSION), true);
  assert.equal(fs.files.size, 0);
  assert.equal(storage.read(INDEX_KEY)?.[SESSION], undefined);
  assert.equal(await archives.readArchive(SESSION), null);
  // 再删一次不算错，只是没删到东西。
  assert.equal(await archives.deleteArchive(SESSION), false);
});

test('deleting many archives reports how many were really removed', async () => {
  const { archives, format, fs } = setup();
  await archives.writeArchiveSnapshot({ sessionId: 's1', title: '1', items: format.toArchiveLines([event(1)]) });
  await archives.writeArchiveSnapshot({ sessionId: 's2', title: '2', items: format.toArchiveLines([event(1)]) });
  assert.equal(await archives.deleteArchives(['s1', 's2', 'never-downloaded']), 2);
  assert.equal(fs.files.size, 0);
  assert.equal((await archives.loadArchives())['s1'], undefined);
});

/* ------------------------------------------------------- 写失败回退 */

test('a failed snapshot leaves the previous archive and index untouched', async () => {
  const { archives, format, fs, storage } = setup();
  await archives.writeArchiveSnapshot({ sessionId: SESSION, title: '旧', items: format.toArchiveLines([event(1), event(2)]) });

  // .part 的 move 失败 = 快照没完成。
  fs.failNext('file:///document/archives/local/.' + SESSION + '.jsonl.part', 'move');
  await assert.rejects(
    archives.writeArchiveSnapshot({ sessionId: SESSION, title: '新', items: format.toArchiveLines([event(1), event(2), event(3)]) }),
    /移动失败/,
  );

  const after = storage.read(INDEX_KEY)[SESSION];
  assert.equal(after.title, '旧');
  assert.equal(after.events, 2);
  const loaded = await archives.readArchive(SESSION);
  assert.equal(loaded.events.length, 2);
  // 半截的临时文件被清掉了。
  assert.equal(fs.files.has('file:///document/archives/local/.' + SESSION + '.jsonl.part'), false);
});

test('a failed index write surfaces as an error (the caller must know)', async () => {
  const { archives, format, storage } = setup();
  const original = storage.module.setItem;
  storage.module.setItem = async () => {
    throw new Error('AsyncStorage 写入失败');
  };
  await assert.rejects(
    archives.writeArchiveSnapshot({ sessionId: SESSION, title: 't', items: format.toArchiveLines([event(1)]) }),
    /AsyncStorage/,
  );
  storage.module.setItem = original;
  assert.equal(storage.read(INDEX_KEY), undefined);
});

/* ----------------------------------------------------------- 停止持续 */

test('stopArchiveFollow keeps the archive and flips the mode', async () => {
  const { archives, format } = setup();
  await archives.writeArchiveSnapshot({ sessionId: SESSION, title: 't', items: format.toArchiveLines([event(1)]) });
  await archives.patchArchiveEntry(SESSION, { mode: 'follow' });
  const stopped = await archives.stopArchiveFollow(SESSION);
  assert.equal(stopped.mode, 'snapshot');
  const loaded = await archives.readArchive(SESSION);
  assert.equal(loaded.entry.mode, 'snapshot');
  assert.equal(loaded.events.length, 1);
});

/* ------------------------------------------------ 回放能渲染出内容 */

test('a downloaded conversation still renders through buildTranscript', async () => {  const { archives, format, load } = setup();
  // 一次真实形状的往返：用户提问 -> 助手思考+工具调用 -> 工具结果 -> 助手回答。
  // 2026-12-10 起档案里只留「看得见」的东西：思考块、工具调用、工具结果都不进档案，
  // 所以这里同时验证「砍掉之后还能正常回放成聊天记录」。
  const events = [
    {
      type: 'user/message',
      seq: 1,
      time: 1767000000000,
      data: { role: 'user', content: [{ type: 'text', text: '帮我看看构建脚本' }], source: { kind: 'user', rpcId: 'r1' } },
    },
    {
      type: 'assistant/message',
      seq: 2,
      time: 1767000001000,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '先读一下文件' },
            { type: 'text', text: '我看下这个脚本。' },
            { type: 'tool-call', callId: 'c1', name: 'read_file', input: { path: 'build.ps1' } },
          ],
        },
      },
    },
    {
      type: 'tool/result',
      seq: 3,
      time: 1767000002000,
      data: { callId: 'c1', isError: false, content: [{ type: 'text', text: 'param($x)' }] },
    },
    {
      type: 'assistant/message',
      seq: 4,
      time: 1767000003000,
      data: { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '这个脚本没问题。' }] } },
    },
  ];
  await archives.writeArchiveSnapshot({ sessionId: SESSION, title: '构建脚本', items: format.toArchiveLines(events) });
  const loaded = await archives.readArchive(SESSION);
  assert.equal(loaded.events.length, 3, '工具结果那条不进档案');
  assert.deepEqual(loaded.events.map((item) => item.seq), [1, 2, 4]);

  const { buildTranscript } = load('transcript');
  const items = buildTranscript(loaded.events);
  const kinds = items.map((item) => item.kind);
  assert.ok(kinds.includes('user'), 'user row missing: ' + JSON.stringify(kinds));
  assert.ok(kinds.includes('assistant'), 'assistant row missing: ' + JSON.stringify(kinds));
  assert.equal(kinds.includes('tool'), false, '工具行不再进档案（默认也看不见）');
  const userRow = items.find((item) => item.kind === 'user');
  assert.equal(userRow.text, '帮我看看构建脚本');
  const firstAssistant = items.find((item) => item.kind === 'assistant');
  assert.equal(firstAssistant.reasoning, undefined, '思考过程不存');
  assert.equal(firstAssistant.text.trim(), '我看下这个脚本。');
  const lastAssistant = [...items].reverse().find((item) => item.kind === 'assistant');
  assert.equal(lastAssistant.text.trim(), '这个脚本没问题。');
});

/* ------------------------------------- 回放里的图片（0.4.81 断网也能看图） */

test('a replayed archive shows the picture: bytes live in the file, transcript reads them', async () => {
  const { archives, format, fs, load } = setup();
  const attachmentId = 'sha256:' + 'a'.repeat(64);
  const base64 = 'iVBORw0KGgo' + 'A'.repeat(2000);
  const events = [
    {
      type: 'user/message',
      seq: 1,
      time: 1767000000000,
      data: {
        role: 'user',
        source: { kind: 'user', rpcId: 'r1' },
        content: [
          { type: 'text', text: '这张截图有问题' },
          { type: 'image', attachment: { attachmentId, mediaType: 'image/png', bytes: 1500, name: 'shot.png' } },
          { type: 'file', name: '日志.log', data: 'A'.repeat(2048) },
        ],
      },
    },
  ];
  const items = format.toArchiveLines(events, { [attachmentId]: { data: base64, mediaType: 'image/png' } });
  const entry = await archives.writeArchiveSnapshot({ sessionId: SESSION, title: '看图', items });

  // 图片字节真的写进了文件；文件的正文没有被下载（只有一行占位）。
  const text = fs.files.get('file:///document/archives/local/' + SESSION + '.jsonl');
  assert.ok(text.includes(base64));
  const content = JSON.parse(text.trimEnd()).data.content;
  assert.equal(content[1].data, base64, '图片块的 data 就是裸 base64');
  assert.equal(content[2].type, 'text', '文件块被换成一行文字');
  assert.equal(content[2].text, '[文件] 日志.log');
  assert.ok(entry.bytes > base64.length);

  const loaded = await archives.readArchive(SESSION);
  const { buildTranscript } = load('transcript');
  const rows = buildTranscript(loaded.events);
  const user = rows.find((row) => row.kind === 'user');
  assert.equal(user.text.includes('这张截图有问题'), true);
  assert.equal(user.text.includes('[文件] 日志.log'), true);
  assert.equal(user.images.length, 1);
  assert.equal(user.images[0].data, base64, '断网时渲染层拿到的就是这段 base64');
  assert.equal(user.images[0].attachmentId, attachmentId);
  assert.equal(user.images[0].mediaType, 'image/png');
});

/* --------------------------------------------- 宿主时间（有没有新内容） */

test('a snapshot records the host timestamp of its newest event', async () => {
  const { archives, format } = setup();
  const entry = await archives.writeArchiveSnapshot({
    sessionId: SESSION,
    title: 't',
    items: format.toArchiveLines([event(1), event(2), event(3)]),
  });
  // event(seq) 的 time = 1767000000000 + seq
  assert.equal(entry.hostUpdatedAt, 1767000000003);
});

test('appending advances hostUpdatedAt (so the badge can stop saying 已下载)', async () => {
  const { archives, format } = setup();
  await archives.writeArchiveSnapshot({ sessionId: SESSION, title: 't', items: format.toArchiveLines([event(1)]) });
  const appended = await archives.appendArchiveEntries({
    sessionId: SESSION,
    items: format.toArchiveLines([event(2), event(3)]),
  });
  assert.equal(appended.entry.hostUpdatedAt, 1767000000003);
  // 再追加更早的事件（乱序重放）不会把时间往回拨。
  const again = await archives.appendArchiveEntries({
    sessionId: SESSION,
    items: format.toArchiveLines([event(4, 'x')].map((item) => item)),
  });
  assert.ok(again.entry.hostUpdatedAt >= 1767000000003);
});

/* ------------------------------------- 还在输出的助手文字（0.4.99） */

test('a follow archive includes the assistant text already emitted before the final event', async () => {
  const { archives, format, fs } = setup();
  await archives.writeArchiveSnapshot({ sessionId: SESSION, title: 't', items: format.toArchiveLines([event(1)]) });
  await archives.patchArchiveEntry(SESSION, { mode: 'follow' });

  await archives.writeArchiveLive(SESSION, {
    attemptId: 'att-1',
    startedAfterSeq: 1,
    text: '已经输出的半句话',
    active: true,
  });
  const livePath = 'file:///document/archives/local/' + SESSION + '.jsonl.live.json';
  assert.ok(fs.files.has(livePath));

  const loaded = await archives.readArchive(SESSION);
  assert.equal(loaded.events.length, 2);
  assert.equal(loaded.events[1].type, 'assistant/message');
  assert.equal(loaded.events[1].seq, 1.5);
  assert.equal(loaded.events[1].data.message.content[0].text, '已经输出的半句话');
  // 索引里的条数/字节仍只算真实事件，合成内容不会骗过容量账本。
  assert.equal(loaded.entry.events, 1);

  // 在线快路径（seedArchiveEvents）不加合成事件，避免和实时流重复。
  const online = await archives.readArchive(SESSION, { includeLive: false });
  assert.equal(online.events.length, 1);

  await archives.clearArchiveLive(SESSION);
  assert.equal((await archives.readArchive(SESSION)).events.length, 1);

  // 删除档案时旁路文件也要一起走，不能留下孤儿。
  await archives.writeArchiveLive(SESSION, {
    attemptId: 'att-2',
    startedAfterSeq: 1,
    text: '又一段',
    active: true,
  });
  assert.ok(fs.files.has(livePath));
  await archives.deleteArchive(SESSION);
  assert.equal(fs.files.has(livePath), false);
});

test('a final assistant event or turn end makes the live sidecar disappear from playback', async () => {
  const { archives, format } = setup();
  await archives.writeArchiveSnapshot({ sessionId: SESSION, title: 't', items: format.toArchiveLines([event(1)]) });
  await archives.patchArchiveEntry(SESSION, { mode: 'follow' });
  await archives.writeArchiveLive(SESSION, {
    attemptId: 'att-1',
    startedAfterSeq: 1,
    text: '马上就会被真事件替换',
    active: true,
  });
  await archives.appendArchiveEntries({
    sessionId: SESSION,
    items: format.toArchiveLines([{
      type: 'turn/end',
      seq: 2,
      time: 1767000000001,
      data: { turn: 1, reason: { kind: 'completed' } },
    }]),
  });
  const loaded = await archives.readArchive(SESSION);
  assert.deepEqual(loaded.events.map((item) => item.seq), [1, 2]);
  // 旁路文件还在，但读回时已经判定过期，不再冒充当前输出。
  assert.equal(loaded.events.some((item) => item.seq === 1.5), false);
});

test('a snapshot-only archive does not write a live sidecar', async () => {
  const { archives, format, fs } = setup();
  await archives.writeArchiveSnapshot({ sessionId: SESSION, title: 't', items: format.toArchiveLines([event(1)]) });
  await archives.writeArchiveLive(SESSION, {
    attemptId: 'att-1',
    startedAfterSeq: 1,
    text: '不该出现',
    active: true,
  });
  assert.equal(fs.files.has('file:///document/archives/local/' + SESSION + '.jsonl.live.json'), false);
  assert.equal((await archives.readArchive(SESSION)).events.length, 1);
});

/* ------------------------------------------------------------ 导出/清空 */

test('exportArchives copies every archive into the picked folder', async () => {
  const { archives, format, fs } = setup();
  await archives.writeArchiveSnapshot({ sessionId: 's1', title: '1', items: format.toArchiveLines([event(1)]) });
  await archives.writeArchiveSnapshot({ sessionId: 's2', title: '2', items: format.toArchiveLines([event(1), event(2)]) });

  const target = new fs.module.Directory('content://tree/backup');
  const result = await archives.exportArchives(target);
  assert.equal(result.files, 2);
  assert.equal(result.failed, 0);
  assert.ok(result.bytes > 0);
  // 每个会话一个 .jsonl，内容和原档案一致（一条一行）。
  const s1 = fs.files.get('content://tree/backup/s1.jsonl');
  assert.ok(typeof s1 === 'string' && s1.trimEnd().split('\n').length === 1);
  const s2 = fs.files.get('content://tree/backup/s2.jsonl');
  assert.ok(typeof s2 === 'string' && s2.trimEnd().split('\n').length === 2);
  // 原档案还在（导出是复制，不是移动）。
  assert.ok(fs.files.has('file:///document/archives/local/s1.jsonl'));
});

test('deleteAllArchives clears every file and the whole index', async () => {
  const { archives, format, fs, storage } = setup();
  await archives.writeArchiveSnapshot({ sessionId: 's1', title: '1', items: format.toArchiveLines([event(1)]) });
  await archives.writeArchiveSnapshot({ sessionId: 's2', title: '2', items: format.toArchiveLines([event(1)]) });
  assert.equal(await archives.deleteAllArchives(), 2);
  assert.equal(fs.files.size, 0);
  assert.deepEqual(storage.read(INDEX_KEY), {});
  assert.equal(await archives.hasArchive('s1'), false);
});
