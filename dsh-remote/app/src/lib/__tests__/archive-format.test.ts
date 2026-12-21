/**
 * archive-format: 脱敏、JSONL、seq 去重、容量上限、文件名与索引校验。
 *
 * 这三件事任何一件出错都会让「下载的对话」变成错的档案（存进图片字节、重开后
 * 内容重复、或者悄悄超过手机空间），所以全部写成纯函数单测。
 *
 * Run: node --test src/lib/__tests__/archive-format.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ARCHIVE_SESSION_LIMIT,
  ARCHIVE_TOTAL_LIMIT,
  archiveBadgeLabel,
  archiveFileName,
  archiveFilePath,
  archiveImageIds,
  archiveNeedsIncrement,
  archiveSummary,
  archiveTruncationLifted,
  fitNewestLines,
  formatArchiveBytes,
  isArchiveStale,
  latestEventTime,
  mergeArchiveEvents,
  newArchiveEvents,
  parseArchiveIndex,
  parseArchiveText,
  planAppend,
  scrubEventForArchive,
  toArchiveLines,
  totalArchiveBytes,
  utf8Length,
  type ArchiveLine,
} from '../archive-format.ts';

/** 一条最小的 user/message 事件（形状照协议 9.2）。 */
function userEvent(seq: number, text = '你好') {
  return {
    type: 'user/message',
    seq,
    time: 1767000000000 + seq,
    data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'rpc-' + seq } },
  };
}

/** 一段像真图片的 base64（字符集正确、长度够）。 */
function bigBase64(size = 4096): string {
  return 'A'.repeat(size);
}

/* ------------------------------------------------------------------ 字节 */

test('utf8Length counts bytes, not UTF-16 units', () => {
  assert.equal(utf8Length('abc'), 3);
  assert.equal(utf8Length('你好'), 6);
  assert.equal(utf8Length('é'), 2);
  // 表情是代理对：2 个 UTF-16 单元、4 个字节。
  assert.equal(utf8Length('🙂'), 4);
  assert.equal(utf8Length(''), 0);
});

/* ---------------------------------------------------------------- 脱敏 */

test('image blocks keep their bytes now (用户要求图片也下载)', () => {
  const small = 'A'.repeat(2048);
  const event = {
    type: 'user/message',
    seq: 7,
    data: {
      role: 'user',
      source: { kind: 'user' },
      content: [
        { type: 'text', text: '看看这张图' },
        { type: 'image', mediaType: 'image/png', data: small },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + small } },
      ],
    },
  };
  const scrubbed = scrubEventForArchive(event);
  assert.ok(scrubbed !== null);
  const content = (scrubbed.data as { content: { type: string; text?: string; data?: string }[] }).content;
  assert.equal(content.length, 3);
  assert.equal(content[1]?.type, 'image', '图片块保留类型');
  assert.equal(content[1]?.data, small, '图片数据保留');
  assert.equal(content[0]?.text, '看看这张图');
});

test('a huge image is still kept in full (no per-image cap)', () => {
  const huge = 'A'.repeat(6 * 1024 * 1024);
  const event = {
    type: 'user/message',
    seq: 8,
    data: {
      source: { kind: 'user' },
      content: [{ type: 'image', name: 'big.png', mediaType: 'image/png', data: huge }],
    },
  };
  const content = (scrubEventForArchive(event)?.data as { content: { type: string; data?: string }[] }).content;
  assert.equal(content[0]?.type, 'image', '不再是占位');
  assert.equal(content[0]?.data?.length, huge.length, '整张图都留着');
});

test('file attachments are not downloaded, only named', () => {
  const event = {
    type: 'user/message',
    seq: 9,
    data: {
      source: { kind: 'user' },
      content: [
        { type: 'file', name: 'report.pdf', data: 'A'.repeat(4096) },
        { type: 'document', filename: 'notes.docx', url: 'https://x.test/n.docx' },
        { type: 'text', text: '见附件' },
      ],
    },
  };
  const content = (scrubEventForArchive(event)?.data as { content: { type: string; text?: string }[] }).content;
  assert.equal(content[0]?.type, 'text');
  assert.equal(content[0]?.text, '[文件] report.pdf');
  assert.equal(content[1]?.text, '[文件] notes.docx');
  assert.equal(content[2]?.text, '见附件');
});

test('base64 under a binary key is dropped, real text is kept', () => {
  const event = {
    type: 'user/message',
    seq: 9,
    data: {
      source: { kind: 'user' },
      content: [{ type: 'text', text: '执行完成' }],
      // 工具回包里内嵌的截图（不在 content 数组里）
      screenshot: { base64: bigBase64(2048), mimeType: 'image/png' },
      // 长文本不是 base64 字符集里的东西，不能误杀
      log: '错误：文件不存在 ' + '很长的中文日志'.repeat(200),
    },
  };
  const json = JSON.stringify(scrubEventForArchive(event));
  assert.ok(!json.includes(bigBase64(64)));
  assert.ok(json.includes('执行完成'));
  assert.ok(json.includes('很长的中文日志'));
});

/* ------------------------------------------------- 消息里实际显示的图片（0.4.81） */

/** `sha256:<hex>` 形状的附件 id（真实 id 是 64 位十六进制）。 */
function attachmentId(char: string): string {
  return 'sha256:' + char.repeat(64);
}

test('archiveImageIds 只挑会进档案的图：正文、去重、已有字节的跳过（2026-12-10）', () => {
  const first = attachmentId('a');
  const second = attachmentId('b');
  const inline = attachmentId('c');
  const toolOnly = attachmentId('d');
  const events = [
    // 用户附图：手机发出去的事件是 attachment.attachmentId 这个形状
    {
      type: 'user/message',
      seq: 1,
      data: {
        source: { kind: 'user' },
        content: [
          { type: 'text', text: '看这两张' },
          { type: 'image', attachment: { attachmentId: first, mediaType: 'image/png', bytes: 1200 } },
          { type: 'image', attachment: { attachmentId: second, mediaType: 'image/jpeg' } },
          { type: 'file', name: '报告.pdf', data: 'A'.repeat(2048) },
        ],
      },
    },
    // 助手正文里的图：块上的 attachmentId；重复的只算一次，已有字节的不再下载
    {
      type: 'assistant/message',
      seq: 2,
      data: {
        message: {
          role: 'assistant',
          content: [
            { type: 'image', attachmentId: first, mediaType: 'image/png' },
            { type: 'image', attachmentId: inline, data: 'AAAA' },
            { type: 'tool-call', callId: 'c1', name: 'screenshot', content: [{ type: 'image', attachmentId: toolOnly }] },
          ],
        },
      },
    },
    // 隐藏部分：工具输出里的截图整条事件都不进档案
    { type: 'tool/result', seq: 3, data: { content: [{ type: 'image', attachmentId: toolOnly }] } },
    // 每轮注入的上下文不是用户说的话
    {
      type: 'user/message',
      seq: 4,
      data: { source: { kind: 'runtime-context' }, content: [{ type: 'image', attachmentId: toolOnly }] },
    },
  ];
  assert.deepEqual(archiveImageIds(events), [first, second]);
  // 坏输入不抛错。
  assert.deepEqual(archiveImageIds(null), []);
  assert.deepEqual(archiveImageIds([]), []);
});

test('图片字节内联进 image 块，文件仍然只有一行占位', () => {
  const id = attachmentId('e');
  const data = 'iVBORw0KGgoAAAANSUhEUgAA' + 'A'.repeat(64);
  const events = [
    {
      type: 'user/message',
      seq: 5,
      data: {
        source: { kind: 'user' },
        content: [
          { type: 'image', attachment: { attachmentId: id, mediaType: 'image/png', bytes: 120 } },
          { type: 'file', name: '日志.log', data: 'A'.repeat(2048) },
        ],
      },
    },
  ];

  // 不给图：只有引用，没有字节（0.4.80 的行为）。
  const [plain] = toArchiveLines(events);
  assert.ok(plain !== undefined);
  const plainContent = (JSON.parse(plain.line) as { data: { content: Record<string, unknown>[] } }).data.content;
  assert.equal(plainContent[0]?.data, undefined, '没有字节');

  // 给了图：裸 base64 落进 data，媒体类型、附件引用都还在。
  const [line] = toArchiveLines(events, { [id]: { data } });
  assert.ok(line !== undefined);
  const block = (JSON.parse(line.line) as { data: { content: Record<string, unknown>[] } }).data.content[0]!;
  assert.equal(block.data, data, '裸 base64（渲染层自己加 data: 前缀）');
  assert.equal(block.mediaType, 'image/png');
  assert.deepEqual(block.attachment, { attachmentId: id, mediaType: 'image/png', bytes: 120 }, '附件引用还留着');
  const content = (JSON.parse(line.line) as { data: { content: { text?: string }[] } }).data.content;
  assert.equal(content[1]?.text, '[文件] 日志.log', '文件正文不下载');
  assert.ok(line.bytes > plain.bytes, '字节数要把图片算进去（planAppend 的账才准）');

  // 取不到的那张就还是只有引用：不能因此丢事件、也不能编字节。
  const [missing] = toArchiveLines(events, { [attachmentId('f')]: { data } });
  assert.ok(missing !== undefined);
  const missingBlock = (JSON.parse(missing.line) as { data: { content: Record<string, unknown>[] } }).data.content[0]!;
  assert.equal(missingBlock.data, undefined);
  assert.equal(missingBlock.attachment !== undefined, true);
});

test('看不到的东西不进档案：思考、工具调用、流式副本（2026-12-10）', () => {
  const assistant = {
    type: 'assistant/message',
    seq: 11,
    time: 1767000000011,
    data: {
      turn: 1,
      step: 2,
      usage: { inputTokens: 10, outputTokens: 3 },
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '这是思考过程，不该进档案'.repeat(50) },
          { type: 'text', text: '好了' },
          { type: 'tool-call', id: 'call-1', name: 'pwsh', arguments: '{"command":"dir"}' },
        ],
      },
      stream: [
        { type: 'reasoning-chunks', time0: 1, index: 0, dt: [1, 2, 3], texts: ['思考', '过程'] },
        { type: 'usage', usage: { inputTokens: 10, outputTokens: 3 } },
      ],
    },
  };
  const scrubbed = scrubEventForArchive(assistant);
  assert.ok(scrubbed !== null);
  const data = scrubbed.data as { stream?: unknown; usage?: unknown; message: { content: { type: string; text?: string }[] } };
  assert.equal(data.stream, undefined, '流式副本整块丢掉');
  assert.deepEqual(data.usage, { inputTokens: 10, outputTokens: 3 }, '用量还留着（离线也显示 token）');
  assert.deepEqual(data.message.content.map((block) => block.type), ['text'], '只留正文');
  assert.equal(data.message.content[0]?.text, '好了');

  // 只有工具调用的那一步（没有正文）连事件都不存
  assert.equal(
    scrubEventForArchive({
      type: 'assistant/message',
      seq: 12,
      data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c', name: 'pwsh', arguments: '{}' }] } },
    }),
    null,
  );
  // Whitespace-only text next to reasoning/tool calls is not an answer either.
  // Keeping it produced an archived assistant row with only action icons once
  // reasoning was stripped.
  assert.equal(
    scrubEventForArchive({
      type: 'assistant/message',
      seq: 13,
      data: {
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: '  ' },
            { type: 'reasoning', text: '思考' },
            { type: 'tool-call', id: 'c', name: 'pwsh', arguments: '{}' },
          ],
        },
      },
    }),
    null,
  );
});

test('每轮注入的上下文和工具事件都不进档案，turn 边界的留着', () => {
  const injected = {
    type: 'user/message',
    seq: 3,
    data: { source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: 'system-reminder…' }] },
  };
  assert.equal(scrubEventForArchive(injected), null, '注入的上下文不是用户说的话');
  assert.equal(scrubEventForArchive({ type: 'tool/result', seq: 4, data: { callId: 'c', message: '输出' } }), null);
  assert.equal(scrubEventForArchive({ type: 'command/run', seq: 5, data: {} }), null);
  assert.equal(scrubEventForArchive({ type: 'job/registered', seq: 6, data: { label: 'x' } }), null);
  // turn 边界很小，离线回放要靠它画每轮分隔与耗时
  assert.ok(scrubEventForArchive({ type: 'turn/start', seq: 7, data: { turn: 1 } }) !== null);
  assert.ok(scrubEventForArchive({ type: 'turn/end', seq: 8, data: { turn: 1, reason: { kind: 'completed' } } }) !== null);
});

test('交付文件事件保留，离线也能看到文件卡片', () => {
  const presented = {
    type: 'deliverables/presented',
    seq: 9,
    time: 1767000000009,
    data: {
      turn: 1,
      callId: 'call_present',
      files: [
        { path: 'D:\\AI项目\\DSH-APK\\dsh-remote-0.4.90.apk', description: 'DSH Remote 0.4.90' },
        { path: 'D:/AI项目/DSH-APK/dsh-remote-harness-0.3.35.tgz', label: '插件 0.3.35' },
      ],
    },
  };
  const scrubbed = scrubEventForArchive(presented);
  assert.ok(scrubbed !== null);
  assert.equal(scrubbed.type, 'deliverables/presented');
  assert.deepEqual((scrubbed.data as { files: unknown[] }).files, presented.data.files);

  const text = toArchiveLines([presented]).map((item) => item.line).join('\n') + '\n';
  const parsed = parseArchiveText(text);
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.events[0]?.type, 'deliverables/presented');
  assert.deepEqual((parsed.events[0]?.data as { files: unknown[] }).files, presented.data.files);
});

test('non-events are rejected instead of throwing', () => {
  assert.equal(scrubEventForArchive(null), null);
  assert.equal(scrubEventForArchive('hello'), null);
  assert.equal(scrubEventForArchive({ seq: 1 }), null);
  // 不在保留清单里的事件类型（例如未知类型）直接丢弃，不抛错
  assert.equal(scrubEventForArchive({ type: 'x', seq: 1 }), null);
  assert.ok(scrubEventForArchive(userEvent(1)) !== null);
});

/* ------------------------------------------------------------ JSONL 读写 */

test('toArchiveLines/parseArchiveText round-trip in seq order', () => {
  const events = [userEvent(3), userEvent(1), userEvent(2)];
  const lines = toArchiveLines(events);
  const text = lines.map((item) => item.line).join('\n') + '\n';
  const parsed = parseArchiveText(text);
  assert.equal(parsed.badLines, 0);
  assert.equal(parsed.partialTail, false);
  assert.deepEqual(parsed.events.map((event) => event.seq), [1, 2, 3]);
  assert.equal(parsed.events[0]?.type, 'user/message');
  // 每行都有行尾换行，所以字节数要比字符串长度多一条。
  assert.equal(lines.reduce((total, item) => total + item.bytes, 0), utf8Length(text));
});

test('a half-written tail line is skipped and reported, earlier lines still load', () => {
  const first = toArchiveLines([userEvent(1)])[0]!.line;
  const text = first + '\n' + '{"type":"user/message","seq":2,"da';
  const parsed = parseArchiveText(text);
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.badLines, 1);
  assert.equal(parsed.partialTail, true);
});

test('garbage lines in the middle are skipped, not fatal', () => {
  const text = toArchiveLines([userEvent(1), userEvent(2)]).map((item) => item.line).join('\n') + '\nnot json\n';
  const parsed = parseArchiveText(text);
  assert.deepEqual(parsed.events.map((event) => event.seq), [1, 2]);
  assert.equal(parsed.badLines, 1);
  assert.equal(parsed.partialTail, false);
});

test('parseArchiveText tolerates empty input', () => {
  assert.deepEqual(parseArchiveText(''), { events: [], badLines: 0, partialTail: false });
  assert.deepEqual(parseArchiveText(null), { events: [], badLines: 0, partialTail: false });
});

/* --------------------------------------------------------------- seq 去重 */

test('mergeArchiveEvents sorts by seq, drops duplicates and seq-less rows', () => {
  const merged = mergeArchiveEvents([
    userEvent(3),
    userEvent(1),
    { type: 'no/seq' },
    userEvent(3, '重复的那条'),
    null,
    userEvent(2),
  ]);
  assert.deepEqual(merged.map((event) => event.seq), [1, 2, 3]);
  // 第一条 seq=3 胜出（重复的丢弃，不覆盖）。
  assert.equal((merged[2]?.data as { content: { text: string }[] }).content[0]?.text, '你好');
});

test('newArchiveEvents only keeps what is newer than the anchor', () => {
  const incoming = [userEvent(10), userEvent(11), userEvent(12)];
  assert.deepEqual(newArchiveEvents(11, incoming).map((event) => event.seq), [12]);
  assert.deepEqual(newArchiveEvents(0, incoming).map((event) => event.seq), [10, 11, 12]);
  assert.deepEqual(newArchiveEvents(12, incoming), []);
  // 追加时禁止「无 seq」的行进来：它没法去重，重读一次就变两条。
  assert.deepEqual(newArchiveEvents(0, [{ type: 'user/message' }]), []);
});

/* ----------------------------------------------------------------- 上限 */

function line(seq: number, bytes: number): ArchiveLine {
  const padding = 'a'.repeat(Math.max(0, bytes - 40));
  return { seq, line: '{"seq":' + seq + ',"pad":"' + padding + '"}', bytes };
}

test('planAppend stops at the per-session cap and says why', () => {
  const items = [line(1, 40), line(2, 40), line(3, 40)];
  const plan = planAppend({ currentBytes: 0, totalBytes: 0, items, sessionLimit: 100, totalLimit: 10_000 });
  assert.equal(plan.items.length, 2);
  assert.equal(plan.bytes, 80);
  assert.equal(plan.truncated, true);
  assert.equal(plan.reason, 'session-limit');
});

test('planAppend stops at the total cap, counting the other archives', () => {
  const items = [line(1, 150), line(2, 150)];
  // 本会话已有 100 字节；全部档案 1900 字节 -> 其它会话占 1800，只剩 200。
  const plan = planAppend({ currentBytes: 100, totalBytes: 1900, items, sessionLimit: 10_000, totalLimit: 2000 });
  assert.equal(plan.items.length, 1);
  assert.equal(plan.reason, 'total-limit');
  assert.equal(plan.truncated, true);
});

test('planAppend accepts everything that fits and reports no truncation', () => {
  const items = [line(1, 10), line(2, 10)];
  const plan = planAppend({ currentBytes: 50, totalBytes: 50, items });
  assert.equal(plan.items.length, 2);
  assert.equal(plan.truncated, false);
  assert.equal(plan.reason, undefined);
});

test('「无上限」 (Infinity) really lets every line through, however big', () => {
  // 0.4.71：设置里可以选「无上限」，这里的闸门必须真的失效，而不是先被夹回某个数。
  const items = [line(1, 500_000), line(2, 500_000), line(3, 500_000)];
  const plan = planAppend({
    currentBytes: 8 * 1024 * 1024 * 1024,
    totalBytes: 40 * 1024 * 1024 * 1024,
    items,
    totalLimit: Number.POSITIVE_INFINITY,
  });
  assert.equal(plan.items.length, 3);
  assert.equal(plan.bytes, 1_500_000);
  assert.equal(plan.truncated, false);
  assert.equal(plan.reason, undefined);
});

test('fitNewestLines with an unlimited budget keeps the whole history', () => {
  const items = [line(1, 5000), line(2, 5000), line(3, 5000)];
  assert.equal(fitNewestLines(items, Number.POSITIVE_INFINITY).length, 3);
});

test('planAppend with a full archive accepts nothing and still explains itself', () => {
  // 单条上限已放开：现在只有总量能拦住（2026-12-05）。
  const plan = planAppend({
    currentBytes: 0,
    totalBytes: ARCHIVE_TOTAL_LIMIT,
    items: [line(1, 10)],
  });
  assert.deepEqual(plan.items, []);
  assert.equal(plan.truncated, true);
  assert.equal(plan.reason, 'total-limit');
});

test('fitNewestLines keeps the newest rows that fit (snapshot over budget)', () => {
  const items = [line(1, 60), line(2, 60), line(3, 60)];
  assert.deepEqual(fitNewestLines(items, 130).map((item) => item.seq), [2, 3]);
  assert.deepEqual(fitNewestLines(items, 60).map((item) => item.seq), [3]);
  assert.deepEqual(fitNewestLines(items, 10), []);
  assert.deepEqual(fitNewestLines(items, ARCHIVE_SESSION_LIMIT).map((item) => item.seq), [1, 2, 3]);
});

test('totalArchiveBytes adds every entry and ignores junk', () => {
  const index = {
    a: { bytes: 100 } as never,
    b: { bytes: 250 } as never,
    c: { bytes: -3 } as never,
    d: {} as never,
  };
  assert.equal(totalArchiveBytes(index), 350);
  assert.equal(totalArchiveBytes({}), 0);
  assert.equal(totalArchiveBytes(null), 0);
});

/* -------------------------------------------------------------- 文件名 */

test('archiveFileName keeps real session ids and sanitizes the rest', () => {
  assert.equal(archiveFileName('session-e8f1c833abc'), 'session-e8f1c833abc.jsonl');
  const nasty = archiveFileName('a/b');
  assert.equal(nasty.startsWith('a_b-'), true);
  assert.equal(nasty.endsWith('.jsonl'), true);
  // 同样的输入永远给同样的名字（否则读不回自己写的文件）。
  assert.equal(archiveFileName('a/b'), nasty);
  // 不同危险输入不能撞名。
  assert.notEqual(archiveFileName('a/b'), archiveFileName('a\\b'));
  assert.equal(archiveFileName(''), 'session.jsonl');
  assert.equal(archiveFilePath('s1'), 'archives/s1.jsonl');
});

/* ----------------------------------------------------------------- 索引 */

test('parseArchiveIndex survives junk and normalizes missing fields', () => {
  assert.deepEqual(parseArchiveIndex(null), {});
  assert.deepEqual(parseArchiveIndex('not json'), {});
  assert.deepEqual(parseArchiveIndex('[]'), {});

  const raw = JSON.stringify({
    'session-1': {
      title: '整理截图',
      projectId: 'ws-1',
      mode: 'follow',
      savedAt: 100,
      lastSeq: 42,
      bytes: 2048,
      events: 17,
      truncated: true,
    },
    'session-2': { mode: 'nonsense' },
    'session-3': { mode: 'snapshot', title: 5, lastSeq: 'x' },
  });
  const index = parseArchiveIndex(raw);
  assert.deepEqual(Object.keys(index).sort(), ['session-1', 'session-3']);
  const first = index['session-1']!;
  assert.equal(first.mode, 'follow');
  assert.equal(first.lastSeq, 42);
  assert.equal(first.file, 'archives/session-1.jsonl');
  assert.equal(first.firstSeq, 0);
  assert.equal(first.updatedAt, 100);
  assert.equal(first.truncated, true);
  const third = index['session-3']!;
  assert.equal(third.title, '');
  assert.equal(third.lastSeq, 0);
  assert.equal(third.truncated, false);
});

test('archiveSummary / formatArchiveBytes keep the UI honest', () => {
  assert.equal(formatArchiveBytes(0), '');
  assert.equal(formatArchiveBytes(2048), '2 KB');
  assert.equal(formatArchiveBytes(3 * 1024 * 1024), '3.0 MB');
  assert.equal(
    archiveSummary({
      title: 't', projectId: null, mode: 'snapshot', savedAt: 1, lastSeq: 9,
      bytes: 2048, events: 17, firstSeq: 1, updatedAt: 1, truncated: true,
      file: 'archives/t.jsonl',
    }),
    '17 条 · 2 KB · 已截断',
  );
  assert.equal(archiveSummary(null), '');
});

test('the shipped caps are the ones the UI promises', () => {
  assert.equal(ARCHIVE_SESSION_LIMIT, 8 * 1024 * 1024);
  assert.equal(ARCHIVE_TOTAL_LIMIT, 200 * 1024 * 1024);
});

/* ------------------------------------------------ 「有没有新内容没下」 */

function entryWith(overrides: Record<string, unknown> = {}) {
  return {
    title: 't',
    projectId: null,
    mode: 'snapshot' as const,
    savedAt: 1000,
    lastSeq: 10,
    bytes: 2048,
    events: 5,
    firstSeq: 1,
    updatedAt: 1000,
    truncated: false,
    file: 'archives/t.jsonl',
    ...overrides,
  };
}

test('isArchiveStale compares host clocks, with a 2 s tolerance', () => {
  const entry = entryWith({ hostUpdatedAt: 1_000_000 });
  // 档案里的最后一条比会话列表还新（或同时）：没有未下载的内容。
  assert.equal(isArchiveStale(entry, 1_000_000), false);
  assert.equal(isArchiveStale(entry, 999_000), false);
  // 2 秒内算同一次写入。
  assert.equal(isArchiveStale(entry, 1_001_500), false);
  // 明显更新了：提示有新内容。
  assert.equal(isArchiveStale(entry, 1_003_000), true);
  // 不知道宿主时间（旧档案）时宁可不提示。
  assert.equal(isArchiveStale(entryWith(), 9_999_999), false);
  // 列表没给时间 / 没档案：不提示。
  assert.equal(isArchiveStale(entry, undefined), false);
  assert.equal(isArchiveStale(entry, 0), false);
  assert.equal(isArchiveStale(undefined, 1_003_000), false);
});

test('archiveNeedsIncrement：补档案时不放宽时间差，已补齐的档案不再重拉', () => {
  const entry = entryWith({ hostUpdatedAt: 1_000_000 });
  // 会话行不晚于档案里的宿主时间：没有可补的内容，不必重下最新一页。
  assert.equal(archiveNeedsIncrement(entry, 1_000_000, false), false);
  assert.equal(archiveNeedsIncrement(entry, 999_000, false), false);
  // 哪怕只晚 1 秒也要确认，不能把新消息永久漏掉。
  assert.equal(archiveNeedsIncrement(entry, 1_001_000, false), true);
  // SSE 已经明确说过「有新内容」：永远补。
  assert.equal(archiveNeedsIncrement(entry, 1_000_000, true), true);
  // 旧档案 / 列表还没给时间：无法证明已补齐，照旧去补。
  assert.equal(archiveNeedsIncrement(entryWith(), 9_999_999, false), true);
  assert.equal(archiveNeedsIncrement(entry, undefined, false), true);
  assert.equal(archiveNeedsIncrement(entry, 0, false), true);
  assert.equal(archiveNeedsIncrement(undefined, 1_003_000, false), true);
});

test('archiveTruncationLifted：上限调大以后「当时满了」就不算数了（0.4.82）', () => {
  const MB = 1024 * 1024;
  const stuck = entryWith({ truncated: true });
  // 没被截断：不关它的事。
  assert.equal(archiveTruncationLifted(entryWith(), 196.8 * MB, 4 * 1024 * MB), false);
  // 用户的场景：196.8 MB 卡在 200 MB 上限下，调到 4 GB 之后还能继续。
  assert.equal(archiveTruncationLifted(stuck, 196.8 * MB, 4096 * MB), true);
  // 上限没变（或还是一样的满）：保持截断。
  assert.equal(archiveTruncationLifted(stuck, 200 * MB, 200 * MB), false);
  assert.equal(archiveTruncationLifted(stuck, 260 * MB, 200 * MB), false);
  // 「无上限」一定放开。
  assert.equal(archiveTruncationLifted(stuck, 999 * MB, Number.POSITIVE_INFINITY), true);
  // 坏输入不抛错、也不乱放开。
  assert.equal(archiveTruncationLifted(stuck, NaN, 4096 * MB), true, '总量算不出来时按 0 算，别把档案钉死');
  assert.equal(archiveTruncationLifted(stuck, 10 * MB, NaN), false);
  assert.equal(archiveTruncationLifted(stuck, 10 * MB, 0), false);
  assert.equal(archiveTruncationLifted(null, 10 * MB, 4096 * MB), false);
  assert.equal(archiveTruncationLifted(undefined, 10 * MB, 4096 * MB), false);
});

test('archiveBadgeLabel carries the size and the state', () => {
  const entry = entryWith({ bytes: 2048 });
  assert.equal(archiveBadgeLabel(entry, false), '已下载 · 2 KB');
  assert.equal(archiveBadgeLabel(entry, true), '有新内容 · 2 KB');
  assert.equal(archiveBadgeLabel(entryWith({ bytes: 0 }), false), '已下载');
  assert.equal(archiveBadgeLabel(undefined, true), '');
});

test('toArchiveLines keeps the host timestamp for hostUpdatedAt', () => {
  const items = toArchiveLines([userEvent(1), userEvent(2)]);
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((item) => item.time), [1767000000001, 1767000000002]);
  assert.equal(latestEventTime(items), 1767000000002);
  assert.equal(latestEventTime([]), 0);
  // 没有 time 的事件不会把 hostUpdatedAt 拉成 NaN。
  const bare = toArchiveLines([{ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '喂' }] } }]);
  assert.equal(bare[0]?.time, undefined);
  assert.equal(latestEventTime(bare), 0);
});

test('the index keeps hostUpdatedAt and an absolute uri when present', () => {
  const index = parseArchiveIndex(JSON.stringify({
    'session-1': entryWith({ hostUpdatedAt: 1767000000002, uri: 'content://tree/x/y.jsonl' }),
    'session-2': entryWith({ uri: 'file:///document/archives/session-2.jsonl' }),
  }));
  assert.equal(index['session-1']?.hostUpdatedAt, 1767000000002);
  assert.equal(index['session-1']?.uri, 'content://tree/x/y.jsonl');
  assert.equal(index['session-2']?.uri, 'file:///document/archives/session-2.jsonl');
  assert.equal(index['session-2']?.hostUpdatedAt, undefined);
  // 非法的 uri 一律丢掉（防止索引被手改成奇怪的东西）。
  const bad = parseArchiveIndex(JSON.stringify({ 'session-3': entryWith({ uri: 'javascript:alert(1)' }) }));
  assert.equal(bad['session-3']?.uri, undefined);
});
