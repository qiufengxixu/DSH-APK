/**
 * transcript.ts - pure reducer: DSH SessionEvent[] (+ live streaming fragment)
 * to the list of items the chat screen renders.
 *
 * Contract: docs/app-architecture.md section 3.3 and docs/protocol.md 5 / 9.2.
 *
 * Rules encoded here:
 * - Only real user input becomes a user bubble: user/message with
 *   data.source.kind === 'user' (protocol 9.2). Injected messages such as
 *   runtime-context, skill-catalog or user-question-reply are dropped.
 * - assistant/message becomes one assistant item (text + reasoning). Tool-call
 *   blocks inside the message also become tool items.
 * - tool/call and tool/result merge into one item keyed by callId.
 * - approval/asked and approval/decided merge into one item keyed by
 *   requestId; a decision without a prior ask still renders as history.
 * - command/run and command/done merge into one item keyed by commandId: a
 *   slash command is logged outside any turn, so without this rule the phone
 *   showed nothing at all for `/compact` and friends.
 * - todo/write replaces the latest todo item (snapshot semantics).
 * - turn/start and turn/end become turn boundary items (the chat screen folds
 *   them, see components/chat).
 * - Live streaming text is appended as the trailing assistant item with
 *   streaming: true; the final assistant/message event replaces it once the
 *   store clears current.streaming.
 *
 * Everything is synchronous and side-effect free (no clock, no store access),
 * so it is unit tested with node --test (transcript.test.ts).
 *
 * The types below are structural and intentionally permissive: app-core's
 * protocol types in src/lib/types.ts are assignable to them, and missing or
 * unknown fields must never throw (protocol 7: forward compatibility).
 */

/* ------------------------------------------------------------------ types */

import { retryNotice, turnEndNotice, type NoticeTone } from './notice.ts';

/** Minimal shape of a DSH session event. Extra fields are ignored. */
export interface SessionEventLike {
  type: string;
  seq?: number;
  time?: number;
  data?: unknown;
  id?: string;
}

/** Live assistant fragment, mirroring the store's current.streaming. */
export interface TranscriptStreaming {
  attemptId?: string;
  text?: string;
  reasoning?: string;
  active?: boolean;
}

/** An approval, mirroring protocol 3.10 Approval. */
export interface TranscriptApproval {
  id: string;
  sessionId?: string;
  tool?: string;
  callId?: string;
  reason?: string;
  displayReason?: string;
  requestedAt?: number;
  expiresAt?: number | null;
  /** Set by approval/decided: 'allowed' | 'rejected'. */
  outcome?: string;
  /** Set by approval/decided when the raw decision is present. */
  decision?: string;
}

/** An image block inside a user message (protocol 3.8). */
export interface TranscriptImage {
  type?: string;
  mediaType?: string;
  name?: string;
  data?: string;
  url?: string;
  /** Host-side attachment reference (sha256:...) for images sent from the app. */
  attachmentId?: string;
}

export type TranscriptTodoStatus =
  | "pending"
  | "in-progress"
  | "completed"
  | "cancelled";

/** A normalized todo row, ready for beUI's TodoList. */
export interface TranscriptTodo {
  id: string;
  title: string;
  status: TranscriptTodoStatus;
  progress?: number;
}

/** An optimistic user message that has not been confirmed by the host yet. */
export interface TranscriptPendingUser {
  requestId: string;
  text: string;
  time?: number;
  status?: "sending" | "failed";
  images?: TranscriptImage[];
}

export interface BuildTranscriptOptions {
  /** Optimistic messages rendered after the confirmed ones (deduped by requestId). */
  pending?: TranscriptPendingUser[] | null;
  imagePreviews?: Record<string, TranscriptImage[]>;
}

/** One renderable row. */
export type TranscriptItem =
  | {
      kind: "user";
      id: string;
      text: string;
      images?: TranscriptImage[];
      time: number;
      pending?: boolean;
      failed?: boolean;
    }
  | {
      kind: "assistant";
      id: string;
      seq?: number;
      usage?: Record<string, number>;
      text: string;
      reasoning?: string;
      images?: TranscriptImage[];
      time: number;
      streaming?: boolean;
      /** Step start: `step/start`, else the first recorded stream frame. */
      startedAt?: number;
      /** Step completion: `step/end`, when the host sent one. */
      endedAt?: number;
    }
  | {
      kind: "tool";
      id: string;
      callId: string;
      name: string;
      input?: unknown;
      status: "running" | "ok" | "error";
      result?: string;
      meta?: unknown;
      images?: TranscriptImage[];
      time: number;
    }
  | { kind: "approval"; id: string; approval: TranscriptApproval }
  | {
      /**
       * A slash command the user ran. DSH logs `command/run` when the handler
       * starts and `command/done` when it settles; both fold into one row, so a
       * `/compact` reads as `⌘ /compact → Compacted 454 history items…` instead
       * of being invisible (the phone used to drop these two event types).
       */
      kind: "command";
      id: string;
      commandId: string;
      /** Command name without the leading slash. */
      name: string;
      /** Raw text after the name, when the command recorded one. */
      args?: string;
      status: "running" | "ok" | "error";
      /** The host's outcome line, when it sent one. */
      text?: string;
      time: number;
    }
  | { kind: "turn"; id: string; label: "start" | "end"; time: number }
  | {
      /**
       * 电脑端的报错/状态提示（0.4.66）：一轮失败、模型限流正在重试…
       * 文案与拆解规则在 lib/notice.ts，这里只带着它给的字段。
       */
      kind: "notice";
      id: string;
      tone: NoticeTone;
      title: string;
      /** 归类出来的原因（「限流，约 10 小时后恢复」），见 lib/notice.ts。 */
      reason?: string;
      detail?: string;
      code?: string;
      time: number;
    }
  | { kind: "changes"; id: string; seq: number; time: number }
  | { kind: "deliverables"; id: string; files: { path: string; label?: string }[]; title?: string; time: number }
  | { kind: "todo"; id: string; items: TranscriptTodo[]; time: number };

/* --------------------------------------------------------------- utilities */

type Rec = Record<string, unknown>;

function asRecord(value: unknown): Rec | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Rec)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Preserve only recorded token counts; absent telemetry stays absent. */
function readMessageUsage(data: Rec): Record<string, number> | undefined {
  const stream = asArray(data.stream);
  const lastUsage = stream.map(raw => { const frame = asRecord(raw); return asRecord(frame?.usage) ?? asRecord(asRecord(frame?.chunk)?.usage); }).filter(Boolean).at(-1);
  const source = asRecord(data.usage) ?? lastUsage;
  if (!source) return undefined;
  const usage = Object.fromEntries(Object.entries(source).filter(([, value]) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) as Record<string, number>;
  return Object.keys(usage).length ? usage : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Wall-clock time of the first recorded stream frame (the step's first token). */
function firstStreamTime(data: Rec): number | undefined {
  for (const raw of asArray(data.stream)) {
    const time = asNumber(asRecord(raw)?.time);
    if (time !== undefined && time > 0) return time;
  }
  return undefined;
}

/** Normalizes any text-ish value; objects fall back to compact JSON. */
function stringify(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value === null || value === undefined) return undefined;
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/**
 * True only for genuine user input: protocol 9.2 requires
 * source.kind === 'user'. Some hosts (and the reference mock host) send the
 * shortcut form source: 'user'; both are accepted. Everything else -
 * runtime-context, skill-catalog, system replies - is hidden.
 */
export function isUserSource(source: unknown): boolean {
  if (source === "user") return true;
  const record = asRecord(source);
  return record?.kind === "user";
}

function joinText(parts: string[]): string {
  return parts.filter((part) => part.length > 0).join("\n");
}

type ToolCallBlock = { callId: string; name: string; input?: unknown };
type ToolResultBlock = { callId: string; text: string; isError: boolean };

type ReadParts = {
  text: string;
  reasoning: string;
  images: TranscriptImage[];
  toolCalls: ToolCallBlock[];
  toolResults: ToolResultBlock[];
};

/** Reads a message content array (text / reasoning / image / tool blocks). */
function readParts(content: unknown): ReadParts {
  const result: ReadParts = {
    text: "",
    reasoning: "",
    images: [],
    toolCalls: [],
    toolResults: [],
  };
  if (typeof content === "string") {
    result.text = content;
    return result;
  }
  const texts: string[] = [];
  const reasonings: string[] = [];
  for (const raw of asArray(content)) {
    const block = asRecord(raw);
    if (!block) {
      const plain = asString(raw);
      if (plain) texts.push(plain);
      continue;
    }
    const type = asString(block.type) ?? "";
    switch (type) {
      case "text":
      case "output_text": {
        const text = asString(block.text) ?? asString(block.value);
        if (text) texts.push(text);
        break;
      }
      case "reasoning":
      case "thinking":
      case "reasoning_text": {
        const text = asString(block.text) ?? asString(block.reasoning);
        if (text) reasonings.push(text);
        break;
      }
      case "image":
      case "image_url": {
        const attachment = asRecord(block.attachment);
        const source = asRecord(block.source);
        const imageUrl = asRecord(block.image_url);
        result.images.push({
          type: "image",
          mediaType: asString(block.mediaType) ?? asString(block.mimeType) ?? asString(attachment?.mediaType) ?? asString(source?.media_type) ?? asString(source?.mediaType),
          name: asString(block.name) ?? asString(attachment?.name),
          data: asString(block.data) ?? asString(source?.data),
          url: asString(block.url) ?? asString(block.imageUrl) ?? asString(block.image_url) ?? asString(imageUrl?.url) ?? asString(source?.url),
          attachmentId: asString(block.attachmentId) ?? asString(attachment?.attachmentId) ?? asString(attachment?.id),
        });
        break;
      }
      case "tool-call":
      case "tool_call":
      case "tool-use":
      case "tool_use": {
        const callId =
          asString(block.callId) ??
          asString(block.toolCallId) ??
          asString(block.id);
        const name =
          asString(block.name) ??
          asString(block.toolName) ??
          asString(block.tool);
        if (callId) {
          result.toolCalls.push({
            callId,
            name: name ?? "tool",
            input: parseToolInput(block.input ?? block.args ?? block.arguments),
          });
        }
        break;
      }
      case "tool-result":
      case "tool_result": {
        const callId =
          asString(block.callId) ??
          asString(block.toolCallId) ??
          asString(block.id);
        if (callId) {
          result.toolResults.push({
            callId,
            text: resultText(block.output ?? block.content ?? block.result) ?? "",
            isError: block.isError === true || block.error != null,
          });
        }
        break;
      }
      default: {
        // Unknown block: keep its text when it carries any.
        const text = asString(block.text);
        if (type === "" && text) texts.push(text);
      }
    }
  }
  result.text = joinText(texts);
  result.reasoning = joinText(reasonings);
  return result;
}

/** Flattens a tool result payload into displayable text. */
function resultText(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  const direct = stringify(value);
  if (typeof value === "string") return value;
  if (typeof value !== "object") return direct;
  const record = asRecord(value);
  if (!record) {
    const list = asArray(value)
      .map((entry) => resultText(entry))
      .filter((entry): entry is string => Boolean(entry));
    return list.length > 0 ? list.join("\n") : "";
  }
  if (record.type === "image" || record.type === "image_url") return undefined;
  const candidate =
    record.text ??
    record.content ??
    record.output ??
    record.stdout ??
    record.result ??
    record.message;
  if (candidate !== undefined && candidate !== value) {
    const nested = resultText(candidate);
    if (nested !== undefined) return nested;
  }
  const list = asArray(record.content)
    .map((entry) => resultText(entry))
    .filter((entry): entry is string => Boolean(entry));
  if (list.length > 0) return list.join("\n");
  return direct;
}

function todoStatus(value: unknown): TranscriptTodoStatus {
  const status = (asString(value) ?? "").toLowerCase().replace(/[_\s]/g, "-");
  if (status === "completed" || status === "complete" || status === "done") {
    return "completed";
  }
  if (
    status === "in-progress" ||
    status === "inprogress" ||
    status === "active" ||
    status === "running"
  ) {
    return "in-progress";
  }
  if (status === "cancelled" || status === "canceled") return "cancelled";
  return "pending";
}

/** Normalizes a todo/write payload into rows beUI's TodoList accepts. */
export function readTodos(data: unknown): TranscriptTodo[] {
  const record = asRecord(data);
  const rawList = Array.isArray(data)
    ? data
    : asArray(record?.todos ?? record?.items ?? record?.tasks);
  const todos: TranscriptTodo[] = [];
  rawList.forEach((raw, index) => {
    const entry = asRecord(raw);
    if (!entry) {
      const text = asString(raw);
      if (text) {
        todos.push({ id: "todo-" + index, title: text, status: "pending" });
      }
      return;
    }
    const title =
      asString(entry.title) ??
      asString(entry.content) ??
      asString(entry.subject) ??
      asString(entry.text) ??
      asString(entry.label) ??
      asString(entry.task);
    if (!title) return;
    const progress = asNumber(entry.progress);
    todos.push({
      id: asString(entry.id) ?? "todo-" + index,
      title,
      status: todoStatus(entry.status),
      ...(progress === undefined ? {} : { progress }),
    });
  });
  return todos;
}

function parseToolInput(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

function eventTime(event: SessionEventLike): number {
  return asNumber(event.time) ?? asNumber(asRecord(event.data)?.time) ?? 0;
}

/**
 * Validates, orders (by seq) and de-duplicates raw events.
 * A repeated seq is a protocol-level replay: keep the first one.
 */
export function normalizeEvents(
  events: readonly SessionEventLike[] | null | undefined,
): SessionEventLike[] {
  if (!Array.isArray(events)) return [];
  const seen = new Set<number>();
  const rows: { event: SessionEventLike; order: number }[] = [];
  events.forEach((event, order) => {
    if (!event || typeof event !== "object") return;
    const type = asString((event as { type?: unknown }).type);
    if (!type) return;
    const seq = asNumber((event as { seq?: unknown }).seq);
    if (seq !== undefined) {
      if (seen.has(seq)) return;
      seen.add(seq);
    }
    rows.push({ event, order });
  });
  const allSequenced = rows.every(
    (row) => asNumber(row.event.seq) !== undefined,
  );
  if (allSequenced) {
    rows.sort(
      (a, b) => (asNumber(a.event.seq) ?? 0) - (asNumber(b.event.seq) ?? 0),
    );
  }
  return rows.map((row) => row.event);
}

type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;

/* ------------------------------------------------------------- the reducer */

/**
 * Turns session events (plus the live streaming fragment) into render items.
 *
 * Pure: same inputs give the same output. Malformed events are skipped instead
 * of throwing, so one bad frame can never blank the conversation.
 */
export function buildTranscript(
  events: readonly SessionEventLike[] | null | undefined,
  streaming?: TranscriptStreaming | null,
  options?: BuildTranscriptOptions | null,
): TranscriptItem[] {
  const history = prepareTranscript(events, options);
  return finishTranscript(history.items, history.lastTime, history.confirmedRequests, streaming, options);
}

/** One projector per mounted chat. Each call folds only what it has not seen. */
export function createTranscriptProjector() {
  let previousEvents: readonly SessionEventLike[] | null | undefined;
  let previousImages: BuildTranscriptOptions['imagePreviews'];
  let history: TranscriptFold | undefined;
  let folded = 0;
  return (events: readonly SessionEventLike[] | null | undefined, streaming?: TranscriptStreaming | null, options?: BuildTranscriptOptions | null) => {
    if (history === undefined || options?.imagePreviews !== previousImages || !appendsOnly(previousEvents, events)) {
      history = prepareTranscript(events, options);
      folded = Array.isArray(events) ? events.length : 0;
    } else if (Array.isArray(events) && events.length > folded) {
      const tail = events.slice(folded);
      if (hasStaleSeq(tail, history.lastSeq)) {
        // An out-of-order re-delivery would make the fold diverge from a fresh
        // read, so pay for the full pass instead of guessing.
        history = prepareTranscript(events, options);
      } else {
        // Appending one event used to re-read the whole log; on a 4000-event
        // session that was 3.8 ms of JS per event (every tool call, every frame
        // boundary). Fold just the tail instead.
        history = prepareTranscript(tail, options, history);
      }
      folded = events.length;
    }
    previousEvents = events;
    previousImages = options?.imagePreviews;
    return finishTranscript(history.items, history.lastTime, history.confirmedRequests, streaming, options);
  };
}

/** True when any tail event was already folded (an out-of-order re-delivery). */
function hasStaleSeq(events: readonly SessionEventLike[], lastSeq: number): boolean {
  if (!Number.isFinite(lastSeq)) return false;
  for (const item of events) {
    const seq = asNumber((item as { seq?: unknown }).seq);
    if (seq !== undefined && seq <= lastSeq) return true;
  }
  return false;
}

/** True when `next` is `previous` plus appended events (same element identities). */
function appendsOnly(
  previous: readonly SessionEventLike[] | null | undefined,
  next: readonly SessionEventLike[] | null | undefined,
): boolean {
  if (!Array.isArray(previous) || !Array.isArray(next)) return false;
  if (next.length < previous.length) return false;
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index] !== next[index]) return false;
  }
  return true;
}

/**
 * The reducer's mutable state. Kept across calls so appending events can continue
 * where the last fold stopped instead of re-reading the whole log (that re-read
 * cost 0.7 ms at 400 events and 3.8 ms at 4000 — per event, on the JS thread).
 */
interface TranscriptFold {
  items: TranscriptItem[];
  /** callId to index in items, for tool/call + tool/result merging. */
  toolIndex: Map<string, number>;
  /** requestId to index in items, for approval/asked + approval/decided. */
  approvalIndex: Map<string, number>;
  /** commandId to index in items, for command/run + command/done. */
  commandIndex: Map<string, number>;
  /** retryId to index in items: 同一次重试的 5 个尝试共用一行。 */
  retryIndex: Map<string, number>;
  /** A todo list is a snapshot: the latest write replaces the previous item. */
  todoIndex: number;
  /** rpcIds of confirmed user messages, to drop their optimistic twin. */
  confirmedRequests: Set<string>;
  lastTime: number;
  /** Wall-clock start of the current step (protocol `step/start`). */
  stepStartedAt?: number;
  /** Index of the newest assistant item, so `step/end` can stamp it. */
  lastAssistantIndex: number;
  /** Highest seq folded so far; a resumed fold skips anything at or below it. */
  lastSeq: number;
}

function prepareTranscript(
  events: readonly SessionEventLike[] | null | undefined,
  options?: BuildTranscriptOptions | null,
  resume?: TranscriptFold,
): TranscriptFold {
  const items: TranscriptItem[] = resume?.items ?? [];
  const toolIndex = resume?.toolIndex ?? new Map<string, number>();
  const approvalIndex = resume?.approvalIndex ?? new Map<string, number>();
  const commandIndex = resume?.commandIndex ?? new Map<string, number>();
  const retryIndex = resume?.retryIndex ?? new Map<string, number>();
  let todoIndex = resume?.todoIndex ?? -1;
  const confirmedRequests = resume?.confirmedRequests ?? new Set<string>();
  let lastTime = resume?.lastTime ?? 0;
  let stepStartedAt = resume?.stepStartedAt;
  let lastAssistantIndex = resume?.lastAssistantIndex ?? -1;
  let lastSeq = resume?.lastSeq ?? Number.NEGATIVE_INFINITY;

  const putTool = (tool: ToolItem): void => {
    const existing = toolIndex.get(tool.callId);
    if (existing === undefined) {
      toolIndex.set(tool.callId, items.length);
      items.push(tool);
      return;
    }
    items[existing] = tool;
  };

  const upsertTool = (
    callId: string,
    name: string,
    input: unknown,
    time: number,
    patch?: Partial<Pick<ToolItem, "status" | "result" | "images" | "meta">>,
  ): void => {
    const index = toolIndex.get(callId);
    if (index === undefined) {
      putTool({
        kind: "tool",
        id: "tool-" + callId,
        callId,
        name,
        input,
        status: patch?.status ?? "running",
        result: patch?.result,
        images: patch?.images,
        meta: patch?.meta,
        time,
      });
      return;
    }
    const current = items[index];
    if (!current || current.kind !== "tool") return;
    items[index] = {
      ...current,
      name: name !== "" && name !== "tool" ? name : current.name,
      input: input === undefined ? current.input : input,
      status: patch?.status ?? current.status,
      result: patch?.result ?? current.result,
      images: patch?.images ?? current.images,
      meta: patch?.meta ?? current.meta,
      time: current.time || time,
    };
  };

  const lastRunningTool = (): ToolItem | undefined => {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (!item) continue;
      if (item.kind === "tool") {
        return item.status === "running" ? item : undefined;
      }
      if (item.kind === "assistant" || item.kind === "turn") return undefined;
    }
    return undefined;
  };

  for (const event of normalizeEvents(events)) {
    try {
      const seq = asNumber((event as { seq?: unknown }).seq);
      // A resumed fold already covered everything up to lastSeq.
      if (seq !== undefined) {
        if (seq <= lastSeq) continue;
        lastSeq = seq;
      }
      const time = eventTime(event);
      if (time > lastTime) lastTime = time;
      const data = asRecord(event.data) ?? {};
      // A turn that ends without step/end must not leak its start into the next
      // step (the strip would then divide by a huge duration).
      if (event.type === "turn/end") {
        stepStartedAt = undefined;
        lastAssistantIndex = -1;
      }

      switch (event.type) {
        case "user/message": {
          if (!isUserSource(data.source)) break;
          const parts = readParts(data.content);
          if (!parts.text.trim() && parts.images.length === 0) break;
          const source = asRecord(data.source);
          const rpcId = asString(source?.rpcId);
          const previews = rpcId ? options?.imagePreviews?.[rpcId] : undefined;
          if (rpcId) confirmedRequests.add(rpcId);
          items.push({
            kind: "user",
            id:
              asString(data.id) ??
              rpcId ??
              "user-" + (asNumber(event.seq) ?? items.length),
            text: parts.text,
            ...(previews?.length ? { images: previews } : parts.images.length > 0 ? { images: parts.images } : {}),
            time,
          });
          break;
        }

        case "assistant/message": {
          const message = asRecord(data.message) ?? {};
          const parts = readParts(message.content);
          // Whitespace-only text is not a visible answer. DSH routinely puts a
          // two-space text block beside reasoning/tool calls; once an archive or
          // a compact replay drops the reasoning, that block would otherwise
          // keep an empty assistant row (and its action icons) alive.
          const text = parts.text.trim().length > 0 ? parts.text : "";
          const reasoning = parts.reasoning.trim().length > 0 ? parts.reasoning : "";
          if (text || reasoning || parts.images.length) {
            const startedAt = stepStartedAt ?? firstStreamTime(data);
            items.push({
              kind: "assistant",
              id:
                asString(message.id) ??
                "assistant-" + (asNumber(event.seq) ?? items.length),
              text,
              seq: asNumber(event.seq),
              usage: readMessageUsage(data),
              ...(reasoning ? { reasoning } : {}),
              ...(parts.images.length ? { images: parts.images } : {}),
              ...(startedAt !== undefined && startedAt > 0 ? { startedAt } : {}),
              time,
            });
            lastAssistantIndex = items.length - 1;
          }
          for (const call of parts.toolCalls) {
            upsertTool(call.callId, call.name, call.input, time);
          }
          for (const result of parts.toolResults) {
            upsertTool(result.callId, "tool", undefined, time, {
              status: result.isError ? "error" : "ok",
              result: result.text,
            });
          }
          break;
        }

        case "tool/ptc-dispatch-start":
        case "tool/ptc-dispatch": {
          const callId = asString(data.subCallId);
          if (!callId) break;
          const parts = readParts(data.content);
          upsertTool(callId, asString(data.name) ?? 'tool', parseToolInput(data.arguments), time,
            event.type === 'tool/ptc-dispatch' ? { status: data.isError === true ? 'error' : 'ok', result: resultText(data.content), images: parts.images, meta: data.meta } : undefined);
          break;
        }
        case "tool/call": {
          const callId =
            asString(data.callId) ??
            asString(data.toolCallId) ??
            asString(data.id);
          if (!callId) break;
          upsertTool(
            callId,
            asString(data.name) ??
              asString(data.toolName) ??
              asString(data.tool) ??
              "tool",
            parseToolInput(data.input ?? data.args ?? data.arguments),
            time,
          );
          break;
        }

        case "tool/result": {
          const message = asRecord(data.message) ?? {};
          const contentParts = readParts(message.content);
          const callId =
            asString(data.callId) ??
            asString(data.toolCallId) ??
            asString(message.toolCallId) ??
            asString(asRecord(message.source)?.callId) ??
            asString(data.id) ??
            contentParts.toolResults[0]?.callId ??
            lastRunningTool()?.callId;
          const text =
            resultText(message.content) ??
            resultText(data.result) ??
            resultText(data.output) ??
            contentParts.text ??
            "";
          const isError = data.isError === true || message.isError === true || data.error != null;
          const fallbackId =
            "tool-result-" + (asNumber(event.seq) ?? items.length);
          if (!callId) {
            // Unknown call: still show the output rather than losing it.
            putTool({
              kind: "tool",
              id: fallbackId,
              callId: fallbackId,
              name: asString(data.name) ?? "tool",
              status: isError ? "error" : "ok",
              result: text,
              images: contentParts.images,
              time,
            });
            break;
          }
          upsertTool(callId, "tool", undefined, time, {
            status: isError ? "error" : "ok",
            result: text,
            images: contentParts.images,
            meta: data.meta,
          });
          break;
        }

        case "approval/asked": {
          const requestId =
            asString(data.requestId) ??
            asString(data.id) ??
            "approval-" + (asNumber(event.seq) ?? items.length);
          const approval: TranscriptApproval = {
            id: requestId,
            sessionId: asString(data.sessionId),
            tool: asString(data.tool) ?? asString(data.toolName),
            callId: asString(data.callId),
            reason: asString(data.reason),
            displayReason:
              asString(data.displayReason) ?? asString(data.description),
            requestedAt: asNumber(data.requestedAt) ?? time,
            expiresAt: typeof data.expiresAt === "number" ? data.expiresAt : null,
          };
          const existing = approvalIndex.get(requestId);
          if (existing === undefined) {
            approvalIndex.set(requestId, items.length);
            items.push({ kind: "approval", id: "approval-" + requestId, approval });
          } else {
            items[existing] = {
              kind: "approval",
              id: "approval-" + requestId,
              approval,
            };
          }
          break;
        }

        case "approval/decided": {
          const requestId = asString(data.requestId) ?? asString(data.id);
          if (!requestId) break;
          const outcome =
            asString(data.outcome) ??
            (data.decision === "allow"
              ? "allowed"
              : data.decision === "reject"
                ? "rejected"
                : undefined);
          const existing = approvalIndex.get(requestId);
          if (existing === undefined) {
            approvalIndex.set(requestId, items.length);
            items.push({
              kind: "approval",
              id: "approval-" + requestId,
              approval: {
                id: requestId,
                tool: asString(data.tool),
                displayReason: asString(data.displayReason),
                requestedAt: time,
                outcome,
                decision: asString(data.decision),
              },
            });
            break;
          }
          const current = items[existing];
          if (!current || current.kind !== "approval") break;
          items[existing] = {
            kind: "approval",
            id: current.id,
            approval: {
              ...current.approval,
              outcome,
              decision: asString(data.decision) ?? current.approval.decision,
            },
          };
          break;
        }

        case "command/run": {
          const commandId = asString(data.commandId);
          if (!commandId) break;
          // A resumed log may replay the run; keep the first row.
          if (commandIndex.has(commandId)) break;
          const args = asString(data.args);
          commandIndex.set(commandId, items.length);
          items.push({
            kind: "command",
            id: "command-" + commandId,
            commandId,
            name: asString(data.name) ?? "command",
            ...(args !== undefined && args.trim().length > 0 ? { args } : {}),
            status: "running",
            time,
          });
          break;
        }

        case "command/done": {
          const commandId = asString(data.commandId);
          if (!commandId) break;
          const kind = asString(data.kind) ?? "success";
          const status = kind === "success" ? "ok" : "error";
          const text = asString(data.text);
          const existing = commandIndex.get(commandId);
          if (existing === undefined) {
            // The page boundary cut the run away: keep the outcome rather than
            // dropping it, so an old `/compact` still reads as done.
            commandIndex.set(commandId, items.length);
            items.push({
              kind: "command",
              id: "command-" + commandId,
              commandId,
              name: asString(data.name) ?? "command",
              status,
              ...(text !== undefined && text.length > 0 ? { text } : {}),
              time,
            });
            break;
          }
          const current = items[existing];
          if (!current || current.kind !== "command") break;
          items[existing] = {
            ...current,
            status,
            ...(text !== undefined && text.length > 0 ? { text } : {}),
          };
          break;
        }

        case "workspace/changes": {
          if (typeof event.seq === 'number') items.push({ kind: 'changes', id: 'changes-' + event.seq, seq: event.seq, time });
          break;
        }
        case "deliverables/presented": {
          const files = asArray(data.files).flatMap((raw) => {
            const file = asRecord(raw); const path = asString(file?.path);
            return path ? [{ path, label: asString(file?.label) ?? asString(file?.description) }] : [];
          });
          if (files.length) items.push({ kind: 'deliverables', id: 'deliverables-' + (event.seq ?? items.length), files, time });
          break;
        }
        case "todo/write": {
          const todos = readTodos(event.data);
          if (todos.length === 0) break;
          const todo: TranscriptItem & { kind: "todo" } = {
            kind: "todo",
            id: "todo-" + (asNumber(event.seq) ?? items.length),
            items: todos,
            time,
          };
          if (todoIndex >= 0) items[todoIndex] = todo;
          else {
            todoIndex = items.length;
            items.push(todo);
          }
          break;
        }

        case "turn/start": {
          items.push({
            kind: "turn",
            id: "turn-" + event.type + "-" + (asNumber(event.seq) ?? items.length),
            label: "start",
            time,
          });
          break;
        }

        case "turn/end": {
          const seq = asNumber(event.seq);
          items.push({
            kind: "turn",
            id: "turn-" + event.type + "-" + (seq ?? items.length),
            label: "end",
            time,
          });
          // 这一轮是怎么结束的：失败 / 被拦下 / 被中断都要看得见（0.4.66）。
          const notice = turnEndNotice(event.data, time, "turn-notice-" + (seq ?? items.length));
          if (notice !== null) items.push({ kind: "notice", ...notice });
          break;
        }

        case "llm/retry": {
          // 模型那边报错、正在重试。同一个 retryId 的所有尝试只占一行。
          const notice = retryNotice(event.data, time);
          if (notice !== null) {
            const item: TranscriptItem = { kind: "notice", ...notice };
            const existing = retryIndex.get(notice.id);
            if (existing === undefined) {
              retryIndex.set(notice.id, items.length);
              items.push(item);
            } else {
              items[existing] = item;
            }
          }
          break;
        }

        case "step/start": {
          stepStartedAt = time > 0 ? time : undefined;
          // Only this step's assistant message may be stamped by its step/end.
          lastAssistantIndex = -1;
          break;
        }

        case "step/end": {
          // The assistant message of this step is already in the list; stamp its
          // completion so the run-statistics strip can time the step.
          if (lastAssistantIndex >= 0) {
            const assistant = items[lastAssistantIndex];
            if (assistant?.kind === "assistant" && assistant.endedAt === undefined) {
              items[lastAssistantIndex] = { ...assistant, endedAt: time };
            }
          }
          stepStartedAt = undefined;
          break;
        }

        default:
          break;
      }
    } catch {
      // A malformed frame must never break the transcript (protocol 7).
    }
  }

  return {
    items,
    toolIndex,
    approvalIndex,
    commandIndex,
    retryIndex,
    todoIndex,
    confirmedRequests,
    lastTime,
    stepStartedAt,
    lastAssistantIndex,
    lastSeq,
  };
}

function finishTranscript(
  history: readonly TranscriptItem[], lastTime: number, confirmedRequests: Set<string>,
  streaming?: TranscriptStreaming | null, options?: BuildTranscriptOptions | null,
): TranscriptItem[] {
  const items = [...history];
  // Live assistant text rides on the trailing assistant item.
  const streamText = asString(streaming?.text) ?? "";
  const streamReasoning = asString(streaming?.reasoning) ?? "";
  if (streamText.length > 0 || streamReasoning.length > 0) {
    const last = items[items.length - 1];
    const alreadyRendered =
      last !== undefined &&
      last.kind === "assistant" &&
      last.text === streamText &&
      (last.reasoning ?? "") === streamReasoning;
    if (!alreadyRendered) {
      items.push({
        kind: "assistant",
        id: "streaming-" + (asString(streaming?.attemptId) ?? "current"),
        text: streamText,
        ...(streamReasoning ? { reasoning: streamReasoning } : {}),
        time: lastTime,
        streaming: streaming?.active !== false,
      });
    }
  }

  // Optimistic user messages that the host has not echoed yet.
  for (const pending of options?.pending ?? []) {
    if (!pending || typeof pending.text !== "string" || !pending.text.trim()) {
      continue;
    }
    if (!pending.requestId) continue;
    if (confirmedRequests.has(pending.requestId)) continue;
    if (items.some((item) => item.kind === "user" && item.id === pending.requestId)) {
      continue;
    }
    items.push({
      kind: "user",
      id: pending.requestId,
      text: pending.text,
      time: asNumber(pending.time) ?? lastTime,
      pending: true,
      failed: pending.status === 'failed',
      ...(pending.images?.length ? { images: pending.images } : {}),
    });
  }

  return items;
}

/**
 * The row for text that is still streaming, or undefined when there is nothing
 * left to show.
 *
 * The chat renders this OUTSIDE the transcript array on purpose. Keeping it in
 * would replace the array on every delta, which re-runs the whole display
 * pipeline (filter + activity grouping over every loaded row) and re-renders the
 * list at 20-30 fps — the reason a long conversation got laggy after paging in
 * earlier history.
 */
export function buildStreamingRow(
  history: readonly TranscriptItem[] | null | undefined,
  streaming?: TranscriptStreaming | null,
): TranscriptItem | undefined {
  const text = asString(streaming?.text) ?? "";
  const reasoning = asString(streaming?.reasoning) ?? "";
  if (text.trim().length === 0 && reasoning.trim().length === 0) return undefined;
  const rows = history ?? [];
  const last = rows[rows.length - 1];
  // The finished message can land before the stream clears; never show it twice.
  if (last !== undefined && last.kind === "assistant" && last.text === text && (last.reasoning ?? "") === reasoning) {
    return undefined;
  }
  const lastTime = last !== undefined && "time" in last && typeof last.time === "number" ? last.time : 0;
  return {
    kind: "assistant",
    id: "streaming-" + (asString(streaming?.attemptId) ?? "current"),
    text,
    ...(reasoning ? { reasoning } : {}),
    time: lastTime,
    streaming: streaming?.active !== false,
  };
}

/** Convenience for headers: how many completed turns the transcript holds. */
export function countTurns(items: readonly TranscriptItem[]): number {
  let turns = 0;
  for (const item of items) {
    if (item.kind === "turn" && item.label === "end") turns += 1;
  }
  return turns;
}
