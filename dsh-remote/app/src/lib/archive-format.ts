/**
 * archive-format.ts - 离线档案的纯逻辑：脱敏、JSONL 序列化/解析、seq 去重、
 * 容量规划、文件名与索引校验。
 *
 * 一份「离线档案」就是一个会话的事件日志，一行一个 JSON（`JSON.stringify(event)`），
 * 存在 `Paths.document/archives/<sessionId>.jsonl`；元数据（标题、模式、lastSeq、
 * 字节数……）只在 AsyncStorage 的索引里。为什么只存事件：手机端的聊天界面本来就是
 * `buildTranscript(events)` 渲染的，所以离线回放不需要第二套数据结构。
 *
 * 三条硬规则写在这里，因为它们必须可测：
 * 1. **图片存字节、文件只留名字**：正文（正文 = 默认看得见的那部分）里的 image 块会把
 *    `/v1/attachments/<id>` 的字节以 base64 内联进 `data` 字段，所以断网也能看图
 *    （取字节在 archive-images.ts，本文件只负责「把取到的字节放进去」）；文件 / 附件
 *    仍然只留一行 `[文件] 名字`，不下载正文。隐藏部分（工具输出里的截图）不取。
 * 2. **按 seq 去重**：追加只写 `seq > lastSeq` 的事件，快照按 seq 升序。
 * 3. **容量上限**：全部档案合计的上限由用户自己设（默认 200 MB，见 archive-limit.ts），
 *    它是**总占用**的硬上限；放不下的行整行丢弃并标 `truncated`，绝不写半行。
 *    `ARCHIVE_SESSION_LIMIT` 只是单条对话一次抓取的默认预算，不是存储上限。
 *
 * 本文件不允许 import 任何 React Native / Expo / AsyncStorage 模块：它由
 * `node --test` 直接加载（见 archive-format.test.ts）。
 */

import type { SessionEvent } from './types.ts';

/**
 * 旧版（按电脑分开之前）的唯一索引 key。现在只用于一次性迁移：
 * 读出来后按 entry.hostId 拆到各自的 `dshremote_archives_v2:<hostKey>`。
 */
export const ARCHIVE_INDEX_KEY = 'dshremote_archives_v1';

/** 按电脑分开的索引 key 前缀：完整 key 是 `<前缀>:<hostKey>`。 */
export const ARCHIVE_INDEX_PREFIX = 'dshremote_archives_v2';

/** `Paths.document` 下的文件夹名（每台电脑再分一个子目录）。 */
export const ARCHIVE_DIR = 'archives';

/** 单会话上限（默认 ~8 MB，设置里可改）。 */
export const ARCHIVE_SESSION_LIMIT = 8 * 1024 * 1024;

/** 全部档案合计上限（默认 ~200 MB，设置里可改）。 */
export const ARCHIVE_TOTAL_LIMIT = 200 * 1024 * 1024;

/** 图片在档案里的占位文案（一行）。 */
export const IMAGE_PLACEHOLDER = '[图片]';

/** 文件 / 附件在档案里的占位文案（内容不下载，只留名字）。 */
export const FILE_PLACEHOLDER = '[文件]';

/**
 * 一张已取到的图片：`data` 是**裸 base64**（不带 `data:` 前缀），和渲染层拼的前缀
 * 一起才是一个 data URI（见 components/chat/user-message-row.tsx）。
 *
 * 档案里存的就是这个形状：image 块的 `data` 字段 = 这段 base64。
 */
export interface ArchiveImageData {
  data: string;
  mediaType?: string;
}

/** attachmentId（`sha256:…`）-> 已取到的字节。一次下载共用一个。 */
export type ArchiveImageMap = Readonly<Record<string, ArchiveImageData>>;

/**
 * 单张图片存进档案的上限：**不限制**（2026-12-05 用户要求“图片下载全收集不限制”）。
 *
 * 现在图片字节来自 `/v1/attachments/:id`（见 archive-images.ts），本常量只剩一个作用：
 * 判断事件里**已经内联好的** `data:image/…` 字符串要不要留。体积真正由总量上限管。
 */
export const ARCHIVE_IMAGE_LIMIT = Number.POSITIVE_INFINITY;

export type ArchiveMode = 'snapshot' | 'follow';

/**
 * 索引里的一条。前七个字段是需求给的形状，后面几个是运行必需（写清原因，
 * 免得以后被当成无用字段删掉）：
 * - `firstSeq` / `updatedAt`：界面显示「最早 seq」「最近更新时间」；
 * - `truncated`：触及容量上限、已自动停止持续，界面要提示「档案已截断」；
 * - `file`：文件名可能被清洗过（见 archiveFileName），读盘只信这个字段；
 * - `hostId`：换了一台电脑后旧档案不该冒充新 host 的数据。
 */
export interface ArchiveEntry {
  title: string;
  projectId: string | null;
  mode: ArchiveMode;
  /** 最近一次快照的时间（ms）；banner 用它。 */
  savedAt: number;
  /** 已写入的最大 seq；追加的去重锚点。 */
  lastSeq: number;
  bytes: number;
  events: number;
  firstSeq: number;
  updatedAt: number;
  truncated: boolean;
  file: string;
  hostId?: string;
  /**
   * 档案里最新一条事件的宿主时间（ms）。
   *
   * 用来回答「电脑上是不是又有新内容没下」。比的是**宿主时钟**：会话列表的
   * `updatedAt` 也来自宿主，两边同一个时钟才不会因为手机慢了几秒就误报。
   * 0 = 不知道（旧档案），这时宁可不显示「有新内容」。
   */
  hostUpdatedAt?: number;
  /** 绝对 uri（自选文件夹时是 content://），读盘只信它；没有则用默认目录。 */
  uri?: string;
  /**
   * 用户单独把这一条停了「持续下载」（0.4.83）。
   *
   * 没有它的话，总开关开着时每次刷新会话列表都会把「用户特意停掉的那条」又转回
   * 持续（`applyFollowIfWanted`）。和 `mode: 'snapshot'` 的区别：那个也可能只是
   * 一次性下载，不代表用户拒绝跟随。
   */
  followStopped?: boolean;
}

export type ArchiveIndex = Record<string, ArchiveEntry>;

/** 一行档案：已经脱敏、已经量过 UTF-8 字节（含行尾换行）。 */
export interface ArchiveLine {
  seq?: number;
  line: string;
  bytes: number;
  /** 事件自带的宿主时间，用来更新 hostUpdatedAt。 */
  time?: number;
}

/* ------------------------------------------------------------------ bytes */

/** UTF-8 字节数。RN 的 Hermes 上 TextEncoder 不保证存在，所以自己数。 */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code < 0x10000) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

/* ---------------------------------------------------------------- scrubbing */

const IMAGE_BLOCK_TYPES = new Set(['image', 'image_url', 'image-url', 'input_image', 'input-image']);

/** 「文件 / 附件」类内容块：只留名字做占位（用户 2026-12-05：文件不下载）。 */
const FILE_BLOCK_TYPES = new Set(['file', 'document', 'attachment', 'input_file', 'resource', 'resource_link']);

/** 可能承载二进制的键名（只在值确实像 base64 时才丢）。 */
const BINARY_KEYS = new Set(['data', 'base64', 'dataUrl', 'dataURL', 'imageData', 'blob', 'preview']);

const DROP = Symbol('drop');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `isRecord` 的「取不到就 undefined」版本（README：档案要能容忍任意坏形状）。 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

/**
 * 大于 1 KB、前 64 个字符全是 base64 字母表、且没有非 ASCII 字符的字符串，
 * 判定为内联图片数据。
 *
 * 只看前 64 个字符是有意的：一个 8 MB 的 base64 串做全量正则要几十毫秒，
 * 而这个判断只在图片键上发生。纯 ASCII 的长文本（路径、token）不该被误杀，
 * 所以还要求它是 base64 字母表。
 */
function looksLikeInlineBinary(value: string): boolean {
  if (value.startsWith('data:')) return true;
  if (value.length < 1024) return false;
  const head = value.slice(0, 64);
  if (!/^[A-Za-z0-9+/=]+$/.test(head)) return false;
  return !/[^\x00-\x7F]/.test(value.slice(0, 256));
}

function scrubValue(value: unknown, key: string, depth: number): unknown {
  // 深度保护：事件是 JSON，正常不会超过十几层；一个恶意/异常载荷不该把栈打爆。
  if (depth > 32) return undefined;
  if (typeof value === 'string') {
    // data:image/... 直接内联的图片：小就留着，大就只留占位。
    if (value.startsWith('data:image/')) return value.length > ARCHIVE_IMAGE_LIMIT ? IMAGE_PLACEHOLDER : value;
    if (BINARY_KEYS.has(key) && looksLikeInlineBinary(value)) return DROP;
    return value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const next = scrubValue(item, key, depth + 1);
      if (next === DROP || next === undefined) continue;
      out.push(next);
    }
    return out;
  }
  if (!isRecord(value)) return value;
  const type = typeof value.type === 'string' ? value.type : undefined;
  // 图片块：**连图片本体一起存**（2026-12-05 用户要求「图片也下载」）。
  // 单张超过上限（默认 4 MB，base64 之后）才退回占位，免得一张截图吃掉整个档案。
  if (type !== undefined && IMAGE_BLOCK_TYPES.has(type)) return keepImageBlock(value);
  // 文件 / 附件：不下载内容，只留名字（用户明确「发来的文件不下载」）。
  if (type !== undefined && FILE_BLOCK_TYPES.has(type)) return filePlaceholder(value);
  const out: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(value)) {
    const next = scrubValue(item, name, depth + 1);
    if (next === DROP || next === undefined) continue;
    out[name] = next;
  }
  return out;
}

/**
 * 保留图片块：type / mediaType / 名字 / base64 全部原样留下（**不按大小筛选**，
 * 用户 2026-12-05：“图片下载全收集不限制”）。体积只由总量上限管。
 */
function keepImageBlock(block: Record<string, unknown>): unknown {
  const out: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(block)) {
    if (typeof item === 'string') {
      out[name] = item;
      continue;
    }
    if (Array.isArray(item)) {
      out[name] = item.map((entry) => (isRecord(entry) ? scrubValue(entry, name, 1) : entry));
      continue;
    }
    if (isRecord(item)) {
      out[name] = scrubValue(item, name, 1);
      continue;
    }
    out[name] = item;
  }
  return out;
}

/** 文件块 -> 一行带文件名的占位文字（不带内容）。 */
function filePlaceholder(block: Record<string, unknown>): unknown {
  const name = typeof block.name === 'string' ? block.name
    : typeof block.filename === 'string' ? block.filename
      : typeof block.title === 'string' ? block.title
        : '';
  return { type: 'text', text: name.length > 0 ? FILE_PLACEHOLDER + ' ' + name : FILE_PLACEHOLDER };
}

/* ------------------------------------------------------- 只留下看得见的东西 */

/**
 * 档案里保留哪些事件（2026-12-10 用户要求：「不下载隐藏的部分」）。
 *
 * 实测一个 22 MB 的会话里，真正被显示的文字只有 0.1 MB：思考 4.8 MB、工具调用/输出
 * 11 MB、剩下是流式副本和事件外壳。这些**默认都看不见**（要开「显示思考与工具细节」
 * 才出现），所以不再写进档案：
 * - `user/message`：只留用户自己打的字（`source.kind === 'user'`），每轮注入的
 *   runtime-context / time-context 不进档案；
 * - `assistant/message`：只留最终正文和图片（reasoning / tool-call 块整段丢掉），
 *   `data.stream`（同一段字的流式副本 + 每个字的毫秒间隔）也丢掉；
 * - `turn/start`、`turn/end`：很小，但离线回放要靠它们画每轮的分隔和耗时；
 * - `deliverables/presented`：交付文件卡片（只有路径和说明，很小）；文件内容仍不存，
 *   但离线回放要能看到「交付文件」和文件名，不能把整张卡片丢掉；
 * - 其它（tool/*、command/*、job/*、step/*、request/header、approval、todo…）全部不存。
 *
 * 读旧档案不受影响：这些事件的形状和以前一样，只是新档案里不再有它们。
 */
const KEPT_EVENT_TYPES = new Set([
  'user/message',
  'assistant/message',
  'turn/start',
  'turn/end',
  'deliverables/presented',
]);

/** 正文里能显示出来的块：文字和图片（文件会被换成一行占位，见 filePlaceholder）。 */
const KEPT_BLOCK_TYPES = new Set([
  'text',
  'output_text',
  'image',
  'image_url',
  'image-url',
  'input_image',
  'input-image',
  'file',
  'document',
  'attachment',
  'input_file',
  'resource',
  'resource_link',
]);

/**
 * 图片块里的附件引用。协议 3.8 两种形状都出现过：块上的 `attachmentId`，以及
 * `attachment.attachmentId`（手机的附图事件一直是后者）。`attachment.id` 是老形状。
 */
function imageAttachmentId(block: Record<string, unknown>): string | undefined {
  const direct = typeof block.attachmentId === 'string' ? block.attachmentId.trim() : '';
  if (direct.length > 0) return direct;
  const attachment = asRecord(block.attachment);
  if (attachment === undefined) return undefined;
  const nested = typeof attachment.attachmentId === 'string'
    ? attachment.attachmentId.trim()
    : typeof attachment.id === 'string' ? attachment.id.trim() : '';
  return nested.length > 0 ? nested : undefined;
}

/** 块里已经带字节了（同步事件可能自带 `data`）：不必再去下载。 */
function hasInlineImageData(block: Record<string, unknown>): boolean {
  if (typeof block.data === 'string' && block.data.length > 0) return true;
  const source = asRecord(block.source);
  return typeof source?.data === 'string' && source.data.length > 0;
}

/** 块里已有的媒体类型（块上、或 attachment 上）；都没有才用字节嗅出来的。 */
function knownImageMediaType(block: Record<string, unknown>): string | undefined {
  for (const key of ['mediaType', 'mimeType']) {
    const value = block[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  const attachment = asRecord(block.attachment);
  for (const key of ['mediaType', 'mimeType']) {
    const value = attachment?.[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

/** 把已取到的字节塞进图片块（`images` 里没有这张就原样返回）。 */
function withArchiveImage(
  block: Record<string, unknown>,
  images: ArchiveImageMap | null | undefined,
): Record<string, unknown> {
  if (images === null || images === undefined) return block;
  const id = imageAttachmentId(block);
  if (id === undefined) return block;
  const stored = images[id];
  if (stored === undefined || typeof stored.data !== 'string' || stored.data.length === 0) return block;
  const mediaType = knownImageMediaType(block) ?? stored.mediaType;
  return { ...block, data: stored.data, ...(mediaType === undefined ? {} : { mediaType }) };
}

function trimBlocks(content: unknown, images?: ArchiveImageMap | null): unknown {
  if (!Array.isArray(content)) return content;
  const out: unknown[] = [];
  for (const raw of content) {
    if (typeof raw === 'string') {
      if (raw.trim().length > 0) out.push({ type: 'text', text: raw });
      continue;
    }
    const block = asRecord(raw);
    if (block === undefined) continue;
    const type = typeof block.type === 'string' ? block.type : '';
    if (!KEPT_BLOCK_TYPES.has(type)) continue;
    if (type === 'text' || type === 'output_text') {
      const text = typeof block.text === 'string' ? block.text : typeof block.value === 'string' ? block.value : '';
      // 只有空格/换行的 text 块不是内容：模型经常在 reasoning/tool-call 旁边
      // 放一个 "  "；保留它会让离线档案里出现「只剩操作图标」的空消息。
      if (text.trim().length === 0) continue;
      out.push({ type, ...(typeof block.text === 'string' ? { text } : { value: text }) });
      continue;
    }
    // 图片：把这一次下载取到的字节内联进来（没取到就还是只有引用）。
    if (IMAGE_BLOCK_TYPES.has(type)) {
      out.push(withArchiveImage(block, images));
      continue;
    }
    out.push(block);
  }
  return out;
}


function isOwnUserMessage(data: Record<string, unknown>): boolean {
  const source = data.source;
  if (typeof source === 'string') return source === 'user';
  const record = asRecord(source);
  return record?.kind === 'user';
}

/**
 * 事件 -> 可以进档案的副本（先砍掉看不见的部分）；`null` 表示这条根本不存。
 *
 * 纯函数。第二个参数是「这一次下载已经取到的图片字节」：给了就把 image 块内联成
 * base64，不给就保持原样（只有附件引用）—— 所以同一份事件可以先用引用估字节、
 * 再带上字节重算一次。
 */
export function trimEventForArchive(
  event: unknown,
  images?: ArchiveImageMap | null,
): Record<string, unknown> | null {
  if (!isRecord(event) || typeof event.type !== 'string' || event.type.length === 0) return null;
  if (!KEPT_EVENT_TYPES.has(event.type)) return null;

  const data = asRecord(event.data) ?? {};
  if (event.type === 'user/message') {
    if (!isOwnUserMessage(data)) return null;
    const content = trimBlocks(data.content, images);
    if (!Array.isArray(content) || content.length === 0) return null;
    return { ...event, data: { ...data, content } };
  }
  if (event.type === 'assistant/message') {
    const message = asRecord(data.message) ?? {};
    const content = trimBlocks(message.content, images);
    const usage = data.usage;
    const rest: Record<string, unknown> = { ...data };
    delete rest.stream;
    if (!Array.isArray(content) || content.length === 0) {
      // 纯工具调用的一步：没有正文也没有图，默认界面里只有一行「工具调用」 —— 不存。
      return null;
    }
    return {
      ...event,
      data: {
        ...rest,
        message: { ...message, content },
        ...(usage === undefined ? {} : { usage }),
      },
    };
  }
  // turn/start、turn/end 原样留着（很小）。
  return { ...event };
}

/** 进档案的事件里、正文的 content 数组（user 在 data.content，assistant 在 data.message.content）。 */
function archivedContent(event: Record<string, unknown>): unknown[] {
  const data = asRecord(event.data) ?? {};
  const content = event.type === 'assistant/message' ? asRecord(data.message)?.content : data.content;
  return Array.isArray(content) ? content : [];
}

/**
 * 这批事件里**会进档案的**图片附件 id（去重、保持出现顺序）。
 *
 * 只有最终正文里的图片才算：工具输出里的截图、思考块里的图本来就不进档案，所以不会
 * 出现在这里（用户 2026-12-10：「工具输出里的截图不下载」）。已经带字节的块也跳过。
 *
 * 纯函数：只读事件形状，不联网。取字节在 archive-images.ts。
 */
export function archiveImageIds(events: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(events)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    const trimmed = trimEventForArchive(event);
    if (trimmed === null) continue;
    for (const raw of archivedContent(trimmed)) {
      const block = asRecord(raw);
      if (block === undefined) continue;
      const type = typeof block.type === 'string' ? block.type : '';
      if (!IMAGE_BLOCK_TYPES.has(type)) continue;
      if (hasInlineImageData(block)) continue;
      const id = imageAttachmentId(block);
      if (id === undefined || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * 事件 -> 可写盘的副本：先砍掉看不见的部分（见 trimEventForArchive），再做脱敏 ——
 * 图片本体保留、内联 base64 丢掉、文件换成 `[文件] 名字`。
 *
 * 注意：档案里现在**不再有** reasoning / tool-call / stream，所以离线回放不会出现
 * 思考块和工具卡片；要看这些就得上电脑看（或者用 0.4.79 及以前的旧档案）。
 */
export function scrubEventForArchive(event: unknown, images?: ArchiveImageMap | null): SessionEvent | null {
  const trimmed = trimEventForArchive(event, images);
  if (trimmed === null) return null;
  const scrubbed = scrubValue(trimmed, '', 0);
  if (!isRecord(scrubbed)) return null;
  return scrubbed as unknown as SessionEvent;
}

/* ------------------------------------------------------------------- JSONL */

function serialize(event: unknown, images?: ArchiveImageMap | null): ArchiveLine | null {
  const scrubbed = scrubEventForArchive(event, images);
  if (scrubbed === null) return null;
  let line: string;
  try {
    line = JSON.stringify(scrubbed);
  } catch {
    // 循环引用等情况：这一条跳过，别让整次下载失败。
    return null;
  }
  if (typeof line !== 'string' || line.length === 0) return null;
  const seq = typeof scrubbed.seq === 'number' && Number.isFinite(scrubbed.seq) ? scrubbed.seq : undefined;
  const time = typeof scrubbed.time === 'number' && Number.isFinite(scrubbed.time) && scrubbed.time > 0
    ? scrubbed.time
    : undefined;
  // +1 是行尾换行符。
  return {
    ...(seq === undefined ? {} : { seq }),
    ...(time === undefined ? {} : { time }),
    line,
    bytes: utf8Length(line) + 1,
  };
}

/** 一条事件 -> 一行档案（脱敏后）。无法序列化时返回 null。 */
export function archiveLine(event: unknown, images?: ArchiveImageMap | null): string | null {
  return serialize(event, images)?.line ?? null;
}

/**
 * 事件列表 -> 档案行（保持输入顺序，跳过非法事件）。
 *
 * `images` 是这一次下载已经取到的图片字节：给了就把正文里的图内联成 base64，
 * 于是 `bytes` 就是真实要写盘的字节数（planAppend 的账才准）。
 */
export function toArchiveLines(
  events: readonly unknown[] | null | undefined,
  images?: ArchiveImageMap | null,
): ArchiveLine[] {
  if (!Array.isArray(events)) return [];
  const out: ArchiveLine[] = [];
  for (const event of events) {
    const item = serialize(event, images);
    if (item !== null) out.push(item);
  }
  return out;
}

/**
 * 读回一份档案。
 *
 * 容错是刻意的：App 被杀在写盘中途会留下半行，旧版本可能写过别的形状 ——
 * 两种都只跳过、不抛错，剩下的照常显示。
 */
export function parseArchiveText(text: string | null | undefined): {
  events: SessionEvent[];
  badLines: number;
  partialTail: boolean;
} {
  if (typeof text !== 'string' || text.length === 0) return { events: [], badLines: 0, partialTail: false };
  // 只有「最后一行没有换行结尾、而且解析不了」才算写到一半被中断；
  // 中间坏行（含结尾带换行的坏行）只计数。
  const terminated = text.endsWith('\n');
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  let badLines = 0;
  let partialTail = false;
  const events: SessionEvent[] = [];
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (line.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      badLines += 1;
      if (!terminated && index === lines.length - 1) partialTail = true;
      return;
    }
    if (!isRecord(parsed) || typeof parsed.type !== 'string') {
      badLines += 1;
      return;
    }
    events.push(parsed as unknown as SessionEvent);
  });
  return { events: mergeArchiveEvents(events), badLines, partialTail };
}

/* --------------------------------------------------------------- sequencing */

/**
 * 按 seq 升序排序 + 去重。
 *
 * 没有数字 seq 的事件一律丢弃：它们无法参与去重，重读一次就会变成两条，
 * 而 DSH 的每个事件都带 seq（protocol 9.2）。
 */
export function mergeArchiveEvents(events: readonly unknown[] | null | undefined): SessionEvent[] {
  if (!Array.isArray(events)) return [];
  const seen = new Set<number>();
  const out: SessionEvent[] = [];
  for (const event of events) {
    if (!isRecord(event) || typeof event.type !== 'string') continue;
    const seq = typeof event.seq === 'number' && Number.isFinite(event.seq) ? event.seq : undefined;
    if (seq === undefined || seen.has(seq)) continue;
    seen.add(seq);
    out.push(event as unknown as SessionEvent);
  }
  out.sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0));
  return out;
}

/** 只留 `seq > lastSeq` 的事件（追加与增量补齐的唯一去重入口）。 */
export function newArchiveEvents(lastSeq: number, events: readonly unknown[] | null | undefined): SessionEvent[] {
  const anchor = typeof lastSeq === 'number' && Number.isFinite(lastSeq) ? lastSeq : Number.NEGATIVE_INFINITY;
  return mergeArchiveEvents(events).filter((event) => (event.seq ?? 0) > anchor);
}

/* ------------------------------------------------------------------- limits */

export type ArchiveLimitReason = 'session-limit' | 'total-limit';

export interface AppendPlan {
  items: ArchiveLine[];
  bytes: number;
  truncated: boolean;
  reason?: ArchiveLimitReason;
}

export interface AppendPlanInput {
  /** 这个会话档案当前的字节数。 */
  currentBytes: number;
  /** 全部档案的字节数（含 currentBytes）。 */
  totalBytes: number;
  items: readonly ArchiveLine[];
  sessionLimit?: number;
  totalLimit?: number;
}

/**
 * 写入前算一次账：能整行放下多少就写多少，剩下的丢弃并标 truncated。
 *
 * 两个输入的含义写清楚（以前含糊，导致总量能超出上限一整份档案）：
 * - `totalBytes`：现在盘上的总占用，**含**这份档案已有的字节；
 * - `currentBytes`：这一批会**替换掉**的旧字节。追加时是 0（旧内容还在，只是往后
 *   接着写）；整段重下（快照）时是本档案原来的字节数（它会被整体覆盖，不占配额）。
 *
 * 于是可写余量 = `totalLimit - (totalBytes - currentBytes)` = 上限 − 其它占用。
 */
export function planAppend(input: AppendPlanInput): AppendPlan {
  // 单条对话不设上限（2026-12-05 用户要求「直接放开，放到最大」）：
  // 需要时调用方仍可显式传 sessionLimit（测试用），否则只有总量在管。
  const sessionLimit = input.sessionLimit ?? Number.POSITIVE_INFINITY;
  const totalLimit = input.totalLimit ?? ARCHIVE_TOTAL_LIMIT;
  const current = Number.isFinite(input.currentBytes) ? Math.max(0, input.currentBytes) : 0;
  const total = Number.isFinite(input.totalBytes) ? Math.max(0, input.totalBytes) : current;
  const others = Math.max(0, total - current);
  const sessionRoom = Math.max(0, sessionLimit - current);
  const totalRoom = Math.max(0, totalLimit - others);
  const room = Math.min(sessionRoom, totalRoom);
  const accepted: ArchiveLine[] = [];
  let bytes = 0;
  let reason: ArchiveLimitReason | undefined;
  for (const item of input.items) {
    if (bytes + item.bytes > room) {
      reason = sessionRoom <= totalRoom ? 'session-limit' : 'total-limit';
      break;
    }
    accepted.push(item);
    bytes += item.bytes;
  }
  const truncated = accepted.length < input.items.length;
  return {
    items: accepted,
    bytes,
    truncated,
    ...(truncated && reason !== undefined ? { reason } : {}),
  };
}

/**
 * 快照超限时保留**最新**的若干行（用户翻到的是最近的内容，丢掉最早的最划算）。
 * 输入按 seq 升序，输出同样升序。
 */
export function fitNewestLines(items: readonly ArchiveLine[] | null | undefined, budget: number): ArchiveLine[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const limit = Number.isFinite(budget) ? Math.max(0, budget) : Number.POSITIVE_INFINITY;
  const out: ArchiveLine[] = [];
  let bytes = 0;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (bytes + item.bytes > limit) break;
    out.unshift(item);
    bytes += item.bytes;
  }
  return out;
}

/** 索引里所有档案的字节合计。 */
export function totalArchiveBytes(index: ArchiveIndex | null | undefined): number {
  if (!index || typeof index !== 'object') return 0;
  let total = 0;
  for (const entry of Object.values(index)) {
    if (entry && typeof entry.bytes === 'number' && Number.isFinite(entry.bytes) && entry.bytes > 0) total += entry.bytes;
  }
  return total;
}

/* ---------------------------------------------------------------- filenames */

/** 稳定短哈希，只用于文件名冲突消解。 */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0').slice(0, 6);
}

/**
 * `<sessionId>.jsonl`，把路径/编码危险字符换成 `_`；一旦发生替换就补一个短哈希，
 * 免得 `a/b` 和 `a\b` 落到同一个文件。真实的 sessionId（`session-<hex>`）不受影响。
 */
export function archiveFileName(sessionId: string): string {
  const raw = typeof sessionId === 'string' ? sessionId.trim() : '';
  const safe = raw.replace(/[^A-Za-z0-9._-]/g, '_');
  const base = safe.length > 0 ? safe : 'session';
  const suffix = raw.length > 0 && base !== raw ? '-' + fnv1a(raw) : '';
  return base + suffix + '.jsonl';
}

/** 相对 `Paths.document` 的路径，写进索引的 `file` 字段。 */
export function archiveFilePath(sessionId: string): string {
  return ARCHIVE_DIR + '/' + archiveFileName(sessionId);
}

/* ------------------------------------------------------------------- index */

function asCount(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** 校验索引里的一条；形状不对就返回 null（读索引时直接丢掉）。 */
export function normalizeArchiveEntry(raw: unknown, sessionId: string): ArchiveEntry | null {
  if (!isRecord(raw)) return null;
  const mode: ArchiveMode | null = raw.mode === 'follow' ? 'follow' : raw.mode === 'snapshot' ? 'snapshot' : null;
  if (mode === null) return null;
  const file = typeof raw.file === 'string' && raw.file.length > 0 && raw.file.endsWith('.jsonl')
    ? raw.file
    : archiveFilePath(sessionId);
  const projectId = typeof raw.projectId === 'string' && raw.projectId.length > 0 ? raw.projectId : null;
  const uri = typeof raw.uri === 'string' && /^(file|content):\/\//.test(raw.uri) ? raw.uri : undefined;
  return {
    title: typeof raw.title === 'string' ? raw.title : '',
    projectId,
    mode,
    savedAt: asCount(raw.savedAt),
    lastSeq: asCount(raw.lastSeq),
    bytes: asCount(raw.bytes),
    events: asCount(raw.events),
    firstSeq: asCount(raw.firstSeq),
    updatedAt: asCount(raw.updatedAt, asCount(raw.savedAt)),
    truncated: raw.truncated === true,
    file,
    ...(typeof raw.hostId === 'string' && raw.hostId.length > 0 ? { hostId: raw.hostId } : {}),
    ...(asCount(raw.hostUpdatedAt) > 0 ? { hostUpdatedAt: asCount(raw.hostUpdatedAt) } : {}),
    ...(raw.followStopped === true ? { followStopped: true } : {}),
    ...(uri === undefined ? {} : { uri }),
  };
}

/** 读索引字符串；坏数据退回空索引（离线缓存同样的容错风格）。 */
export function parseArchiveIndex(raw: string | null | undefined): ArchiveIndex {
  if (typeof raw !== 'string' || raw.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};
  const index: ArchiveIndex = {};
  for (const [sessionId, value] of Object.entries(parsed)) {
    if (sessionId.length === 0) continue;
    const entry = normalizeArchiveEntry(value, sessionId);
    if (entry !== null) index[sessionId] = entry;
  }
  return index;
}

/** 索引 / 单条的可读摘要，供菜单和 banner 用（纯字符串拼接，方便测）。 */
export function archiveSummary(entry: ArchiveEntry | null | undefined): string {
  if (!entry) return '';
  const parts = [entry.events + ' 条'];
  if (entry.bytes > 0) parts.push(formatArchiveBytes(entry.bytes));
  if (entry.truncated) parts.push('已截断');
  return parts.join(' · ');
}

/** 这批行里最新的宿主时间；没有时间戳就是 0。 */
export function latestEventTime(items: readonly ArchiveLine[] | null | undefined): number {
  if (!Array.isArray(items)) return 0;
  let latest = 0;
  for (const item of items) {
    if (typeof item.time === 'number' && Number.isFinite(item.time) && item.time > latest) latest = item.time;
  }
  return latest;
}

/**
 * 电脑上是否又有新内容、而这份档案还没下。
 *
 * 两边用的都是**宿主时钟**：`entry.hostUpdatedAt` 取自档案里最新事件的 `time`，
 * `rowUpdatedAt` 取自会话列表（同一个宿主给的）。留 2 秒余量，避免同一次写入的
 * 毫秒差把「已下载」误判成「有新内容」。
 * entry 不知道宿主时间（旧档案 / 事件无 time）时返回 false —— 宁可不提示，也不误报。
 */
export function isArchiveStale(
  entry: ArchiveEntry | null | undefined,
  rowUpdatedAt: number | null | undefined,
): boolean {
  if (!entry) return false;
  if (typeof rowUpdatedAt !== 'number' || !Number.isFinite(rowUpdatedAt) || rowUpdatedAt <= 0) return false;
  const archivedAt = entry.hostUpdatedAt ?? 0;
  if (!(archivedAt > 0)) return false;
  return rowUpdatedAt > archivedAt + 2000;
}

/**
 * 这条档案是否值得向电脑再拉一次增量。
 *
 * 与 `isArchiveStale` 不同，这里**不放宽 2 秒**：只要会话行的宿主时间比档案里
 * 最新事件的宿主时间晚，就宁可多确认一次，也不能把刚发生的那条消息当成
 * 「时间差在容忍范围内」而永久漏掉。确认没有新事件后 `confirmArchiveFresh`
 * 会把水位线推进到会话行的时间，所以已经补齐的档案之后不会再触发请求。
 *
 * 缺任一宿主时间、SSE 已经报过「有新内容」时一律需要补齐。
 */
export function archiveNeedsIncrement(
  entry: ArchiveEntry | null | undefined,
  rowUpdatedAt: number | null | undefined,
  behind: boolean,
): boolean {
  if (!entry) return true;
  if (behind === true) return true;
  if (!(entry.hostUpdatedAt !== undefined && entry.hostUpdatedAt > 0)) return true;
  if (!(typeof rowUpdatedAt === 'number' && Number.isFinite(rowUpdatedAt) && rowUpdatedAt > 0)) return true;
  return rowUpdatedAt > entry.hostUpdatedAt;
}

/**
 * 「当时满了」这个判决现在还成不成立（0.4.82）。
 *
 * `truncated` 记的是**当时那一刻**的事：总量到顶了，这份档案就不再追加。用户把上限
 * 调大以后那条判决就该失效 —— 以前它是永久的（写进索引没人清），于是出现「上限设了
 * 4 GB，却下到 196.8 MB 就不动了」。这个纯函数回答「现在还有余量吗」。
 *
 * 口径和 `planAppend` 一致：余量按**总量**算（`totalBytes` 是所有档案的字节合计，
 * 含这一份），不是单看这一份。
 */
export function archiveTruncationLifted(
  entry: ArchiveEntry | null | undefined,
  totalBytes: number,
  limit: number,
): boolean {
  if (!entry || entry.truncated !== true) return false;
  if (limit === Number.POSITIVE_INFINITY) return true;
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return false;
  const total = typeof totalBytes === 'number' && Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : 0;
  return total < limit;
}

/** 「已下载 · 1.2 MB」 / 「有新内容 · 1.2 MB」；没档案时返回空串。 */export function archiveBadgeLabel(
  entry: ArchiveEntry | null | undefined,
  stale: boolean,
): string {
  if (!entry) return '';
  const size = formatArchiveBytes(entry.bytes);
  return (stale ? '有新内容' : '已下载') + (size.length > 0 ? ' · ' + size : '');
}

/** 「72 KB」 / 「1.2 MB」；0 字节时返回空串（宁可不显示，也不撒谎）。 */
export function formatArchiveBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  return Math.max(1, Math.round(bytes / 1024)) + ' KB';
}
