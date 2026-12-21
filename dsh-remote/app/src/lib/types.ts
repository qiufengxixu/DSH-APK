/**
 * DSH Remote protocol v1 types (docs/protocol.md, including the real-host
 * capture notes in section 9). Every shape here is intentionally tolerant:
 * unknown JSON fields pass through and optional fields may be missing, because
 * the app must keep working against older/newer hosts.
 */

/** Protocol version this app speaks. Hosts must report the same value. */
export const PROTOCOL_VERSION = 1;

/** Error codes defined by protocol section 2. */
export type ProtocolErrorCode =
  | 'invalid-argument'
  | 'unauthorized'
  | 'pairing-invalid'
  | 'pairing-locked'
  | 'protocol-unsupported'
  | 'session-not-found'
  | 'session-unavailable'
  | 'stream-unavailable'
  | 'approval-gone'
  | 'question-gone'
  | 'rate-limited'
  | 'encrypted-request-rejected'
  | 'internal';

/** Wire shape of an error response body. */
export interface ErrorResponse {
  error: {
    code: ProtocolErrorCode | string;
    message?: string;
    details?: unknown;
  };
}

/** GET /v1/health (unauthenticated). */
export interface Health {
  ok?: boolean;
  name?: string;
  protocol: number;
  pluginVersion?: string;
  dshVersion?: string;
  hostId?: string;
  pairingRequired?: boolean;
  tailscaleUrl?: string | null;
  /** Public entry the host advertises, when it runs a tunnel. */
  publicUrl?: string | null;
  time?: number;
}

/** Host capabilities advertised by GET /v1/host. */
export interface Capabilities {
  assistantStream?: boolean;
  approvals?: boolean;
  models?: boolean;
  problemQuestions?: boolean;
  attachments?: boolean;
  images?: boolean;
  workspaceFiles?: boolean;
  workspaceChanges?: boolean;
  messageFork?: boolean;
  messageFeedback?: boolean;
  /** Host can list and execute slash commands for a session. */
  commands?: boolean;
  /** Host can archive (hide) a conversation from every grouping surface. */
  archiveSessions?: boolean;
  /** Host proxies a local web panel (WorkBuddy dashboard) under /v1/panel. */
  panels?: boolean;
  /** Host can report whether this request came over the LAN or Tailscale (0.3.14+). */
  link?: boolean;
  /** Host can report the DeepSeek account signed in on it (0.3.16+). */
  account?: boolean;
  /** Host can run the WorkBuddy gateway check on the desktop (plugin 0.3.32+). */
  workbuddy?: boolean;
  /** Host can restart the DSH process on the computer (plugin 0.3.38+). */
  restart?: boolean;
  /** Host can shut the computer down (plugin 0.3.39+). */
  shutdown?: boolean;
  /** Host can restart the computer (plugin 0.3.40+). */
  reboot?: boolean;
  /** 端到端加密通道（/v1/handshake + /v1/e2e），插件 0.3.42+。 */
  e2e?: boolean;
  /** 配对需要电脑端二次确认，插件 0.3.42+。 */
  pairingConfirm?: boolean;
}

/** POST /v1/host/restart response. `pending` means a restart is already running. */
export interface HostRestartResult {
  ok: boolean;
  pending?: boolean;
  error?: string;
}

/** POST /v1/host/shutdown response (same shape as restart). */
export type HostShutdownResult = HostRestartResult;

/** POST /v1/host/reboot response (same shape as restart). */
export type HostRebootResult = HostRestartResult;

/**
 * GET /v1/account (plugin 0.3.16+): the DeepSeek account signed in on the host.
 *
 * Separate from the panel summary: the panel is somebody's own dashboard behind
 * an HTTP port, this is DSH's own account. Signed out is answered with
 * `signedIn: false`, never an error.
 */
export interface AccountInfo {
  available: boolean;
  signedIn: boolean;
  profile: { name: string | null; contact: string | null; avatarUrl: string | null } | null;
  balances: { currency: string; balance: string }[] | null;
  bonusWallets: { currency: string; balance: string }[] | null;
  links: { usageUrl?: string; topUpUrl?: string } | null;
  /** profile-failed | balance-failed | *-timeout | state-failed */
  error?: string;
  checkedAt: number;
}

/**
 * GET /v1/link (plugin 0.3.14+): how this phone's request reached the host.
 *
 * `direct` is only meaningful for a Tailscale address: true means the two
 * devices punched a UDP path between them, false means a DERP relay carried it.
 * `null` means "unknown" - no CLI, an offline peer, or a newer status shape.
 */
export interface LinkInfo {
  address: string;
  via: 'lan' | 'tailscale' | 'loopback' | 'public';
  direct: boolean | null;
  /** Direct UDP endpoint, e.g. "192.168.10.57:41641". */
  endpoint: string | null;
  /** DERP region code, e.g. "tok". */
  relay: string | null;
  /** Human name for the region, e.g. "东京". */
  relayName: string | null;
  peer: {
    name: string | null;
    os: string | null;
    online: boolean | null;
    lastSeen: string | null;
  } | null;
  tailscaleAvailable: boolean;
  error?: string;
  checkedAt: number;
}

/**
 * Public status of the proxied panel, read through /v1/panel/<token>/health and
 * /panel/status. Nothing here needs the panel password.
 */
export interface PanelSummary {
  /** False when neither status endpoint answered (wb-proxy down, or too old). */
  reachable: boolean;
  accounts?: number;
  accountsReady?: number;
  realm?: string;
  /** Credential expiry in ms since epoch. */
  expiresAt?: number;
  passwordRequired?: boolean;
  passwordIsDefault?: boolean;
  apiKeySet?: boolean;
}

/**
 * One row of the host-side WorkBuddy check (POST /v1/workbuddy/check,
 * plugin 0.3.32+). `ok: null` means the row was skipped (for example the app
 * did not send a panel password), not that it failed.
 */
export interface WorkBuddyCheckItem {
  id: string;
  name: string;
  ok: boolean | null;
  /** Round-trip time of the probe, in milliseconds. */
  ms?: number;
  detail: string;
}

/** Aggregate counts behind the check rows. Never contains account identities. */
export interface WorkBuddySummary {
  models?: number;
  modelsReady?: number;
  modelsCn?: number;
  modelsIntl?: number;
  /** Realms whose model catalogue failed while the other realm succeeded. */
  modelRealmErrors?: string[];
  accounts?: number;
  accountsReady?: number;
  realm?: string | null;
  cooling?: number;
  nextRecovery?: string | null;
}

/** One account that cannot serve a model, with the reason and recovery time. */
export interface WorkBuddyAccountDetail {
  name: string;
  status: string;
  /** Epoch seconds; null for a hard block (disabled / expired credential). */
  until: number | null;
  /** Seconds until recovery; 0 when there is no recovery time. */
  remaining: number;
}

/** One model row plus the accounts that cannot serve it. */
export interface WorkBuddyModelDetail {
  model: string;
  /** cn / intl (plugin 0.3.37+); older rows do not carry it. */
  realm?: string;
  ready: boolean;
  usable: number;
  total: number;
  status: string;
  until: number | null;
  remaining: number;
  detail: WorkBuddyAccountDetail[];
}

/** One active credit package, already reduced to what the phone needs. */
export interface WorkBuddyCreditPackage {
  name: string;
  remain: number;
  /** Epoch seconds; null means this package has no expiry. */
  expiresAt: number | null;
}

/** One account's credit snapshot (plugin 0.3.36+). */
export interface WorkBuddyCreditDetail {
  name: string;
  /** cn / intl; used by the credit sort. */
  realm?: string;
  remain: number;
  size: number;
  used: number;
  /** Epoch seconds of the gateway snapshot, or null when unknown. */
  updatedAt: number | null;
  /** Active packages only, sorted by expiry; no-expiry packages come last. */
  packages: WorkBuddyCreditPackage[];
  /** Present when this account's refresh failed; the numeric fields are then zero. */
  error?: string;
}

/** POST /v1/workbuddy/check response. */
export interface WorkBuddyCheck {
  ok: boolean;
  checkedAt: number;
  mode: 'panel' | 'public';
  items: WorkBuddyCheckItem[];
  summary?: WorkBuddySummary;
  /** Model-level detail; empty in public mode or when accounts were not read. */
  models?: WorkBuddyModelDetail[];
  /** Per-account credit detail; absent in public mode or when accounts were not read. */
  credits?: WorkBuddyCreditDetail[];
}

/** A paired device row (GET /v1/devices, GET /v1/host). */
export interface Device {
  deviceId: string;
  name?: string;
  platform?: string;
  createdAt?: number;
  lastSeenAt?: number;
  /** True for the device that made the request. */
  current?: boolean;
}

/** GET /v1/host. */
export interface HostInfo {
  hostId: string;
  name: string;
  platform?: string;
  dshVersion?: string;
  pluginVersion?: string;
  protocol: number;
  capabilities?: Capabilities;
  tailscaleUrl?: string | null;
  /** Public entry the host advertises (Cloudflare quick tunnel, frp, own domain). */
  publicUrl?: string | null;
  /**
   * LAN addresses the host answers on, read from its own interfaces. Only sent
   * to authenticated devices, so a phone that paired over Tailscale can learn
   * the home address without scanning a QR again.
   */
  lanUrls?: string[];
  defaultCwd?: string;
  devices?: Device[];
}

/** A selectable model / provider pair. */
export interface ModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

/** One model inside a catalog group. Field set follows the host catalog. */
export interface ModelInfo {
  id: string;
  name?: string;
  provider?: string;
  [key: string]: unknown;
}

/** A provider group in GET /v1/models. */
export interface ModelGroup {
  id: string;
  name?: string;
  models: ModelInfo[];
  [key: string]: unknown;
}

/** GET /v1/models — the host's modelCatalog passed through. */
export interface ModelCatalog {
  default?: ModelSelection | null;
  routableProviders?: string[];
  groups?: ModelGroup[];
  failures?: unknown[];
  [key: string]: unknown;
}

/** Best-effort last message summary on a session row (may be null). */
export interface SessionLastMessage {
  role?: string;
  text?: string;
  time?: number;
}

/** A row from GET /v1/sessions (protocol 3.3). */
export interface SessionRow {
  sessionId: string;
  /** Missing on older plugins; null explicitly means desktop Ungrouped. */
  workspaceId?: string | null;
  workspaceTitle?: string | null;
  workspacePath?: string | null;
  title?: string | null;
  createdAt?: number;
  updatedAt?: number;
  cwd?: string;
  running?: boolean;
  active?: boolean;
  blank?: boolean;
  agentAvailable?: boolean;
  model?: ModelSelection | null;
  lastMessage?: SessionLastMessage | null;
  parentSessionId?: string | null;
  origin?: unknown;
  agentPreset?: string;
  [key: string]: unknown;
}

/** GET /v1/sessions response. */
export interface WorkspaceRow {
  id: string;
  title?: string;
  path: string;
}

export interface SessionListResponse {
  items: SessionRow[];
  nextCursor?: string | null;
  /** Complete desktop project catalog, including projects without conversations. */
  workspaces?: WorkspaceRow[];
}

/** Session header inside snapshots / details (protocol 3.5, 9.4). */
export interface SessionHeader {
  id: string;
  createdAt?: number;
  cwd?: string;
  agentPreset?: string;
  version?: number;
  isSeeded?: boolean;
  [key: string]: unknown;
}

/** One message waiting in the session queue (plugin 0.3.6). */
export interface QueueItem {
  itemId: string;
  /** Where DSH will inject it: the running turn or the next one. */
  target: 'next-turn' | 'next-step';
  text: string;
  /** Number of attached images (0 when none). */
  images: number;
  /** Host timestamp in ms, or null when the host sent none. */
  time: number | null;
}

/** GET/POST /v1/sessions/:id/queue payload. */
export interface QueuePayload {
  queue: QueueItem[];
}

/**
 * One slash command the host advertises (GET /v1/sessions/:id/commands).
 * `name` has no leading slash; `hint` is the placeholder DSH shows for its
 * free-form input, absent for commands that take none.
 */
export interface CommandDescriptor {
  name: string;
  description: string;
  hint?: string | null;
  acceptsAttachments?: boolean;
}

/**
 * POST /v1/sessions/:id/command. DSH logs `command/run`/`command/done` on the
 * session, so the transcript row arrives through the event stream; this reply
 * only says whether the line was admitted (`matched: false` = unknown syntax or
 * name, nothing was logged).
 */
export interface CommandRunResult {
  matched: boolean;
  executed: boolean;
  commandId?: string | null;
  result?: { kind: string; text?: string };
}

/** Live session state (protocol 3.5 / SSE session.state). */
export interface SessionState {
  active: boolean;
  running: boolean;
  /** Messages queued in this session, newest last. */
  queue?: QueueItem[];
  pendingInput?: unknown[];
  [key: string]: unknown;
}

/**
 * Provider-reported token usage for a whole session (DSH `tokenUsage`
 * projection). Cache reads are cheap-ish but huge, so they stay separate from
 * the billed input instead of being folded into one number.
 */
export interface TokenUsage {
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** Projection block returned by snapshots (protocol 9.4). */
export interface SessionProjections {
  asOfSeq?: number;
  values?: {
    title?: string | null;
    workingDirectory?: string | null;
    modelSelection?: {
      next?: ModelSelection | null;
      lastUsed?: ModelSelection | null;
    } | null;
    /** Provider-reported usage accumulated over the whole log. */
    tokenUsage?: TokenUsage;
    /** How full the context window is. */
    contextPressure?: {
      pressureTokens?: number;
      projectedTokens?: number;
      contextWindow?: number;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  /** Older/reference hosts put modelSelection at the top level. */
  modelSelection?: {
    next?: ModelSelection | null;
    lastUsed?: ModelSelection | null;
  } | null;
  [key: string]: unknown;
}

/** GET /v1/sessions/:id (one-shot detail). */
export interface SessionDetail {
  sessionId: string;
  title?: string | null;
  header?: SessionHeader;
  state?: SessionState;
  projections?: SessionProjections;
  [key: string]: unknown;
}

/** A content part inside a DSH message. */
export interface ContentPart {
  type: string;
  text?: string;
  mediaType?: string;
  data?: string;
  name?: string;
  [key: string]: unknown;
}

/** Source of a user/message event; only kind === 'user' is a real user turn. */
export interface SessionEventSource {
  kind?: string;
  rpcId?: string;
  clientTimeZone?: string;
  provider?: string;
  model?: string;
  [key: string]: unknown;
}

/** Raw DSH SessionEvent as transported by the protocol. */
export interface SessionEvent {
  type: string;
  seq: number;
  time?: number;
  data?: unknown;
  surfaceOp?: unknown;
  sourceEventSeqs?: number[];
  ignorable?: boolean;
  [key: string]: unknown;
}

/** user/message event data (protocol 9.3). */
export interface UserMessageData {
  role?: string;
  id?: string;
  content?: ContentPart[];
  source?: SessionEventSource | string | null;
  [key: string]: unknown;
}

/** assistant/message event data (protocol 9.3). */
export interface AssistantMessageData {
  turn?: number;
  step?: number;
  message?: {
    role?: string;
    id?: string;
    content?: ContentPart[];
    source?: SessionEventSource;
    [key: string]: unknown;
  } | null;
  usage?: { inputTokens?: number; outputTokens?: number; [key: string]: unknown };
  stream?: unknown[];
  [key: string]: unknown;
}

export interface MessageFeedback {
  messageId: string;
  rating: 'positive' | 'negative';
  version: string;
  createdAt: number;
  updatedAt: number;
}

/** One entry in a history/snapshot record list. */
export interface HistoryRecord {
  type: string;
  event?: SessionEvent;
  [key: string]: unknown;
}

/** GET /v1/sessions/:id/history response. */
export interface HistoryPage {
  records: HistoryRecord[];
  cursor?: number | null;
  hasMore?: boolean;
}

/** Assistant streaming frame (protocol 9.1 and the reference mock shape). */
export interface AssistantStreamChunk {
  type: string;
  index?: number;
  text?: string;
  blockType?: string;
  block?: unknown;
  usage?: { inputTokens?: number; outputTokens?: number; [key: string]: unknown };
  [key: string]: unknown;
}

/** SSE session.assistant frame: either attempt start/chunk/end or assistant-stream. */
export interface AssistantStreamFrame {
  type: string;
  attemptId?: string;
  attempt?: string;
  revision?: number;
  index?: number;
  time?: number;
  chunk?: AssistantStreamChunk;
  turn?: number;
  step?: number;
  startedAfterSeq?: number;
  finishReason?: string;
  phase?: string;
  delta?: { text?: string; reasoning?: string; [key: string]: unknown };
  [key: string]: unknown;
}

/** SSE hello payload. */
export interface HelloPayload {
  protocol: number;
  serverTime?: number;
  hostId?: string;
  subscriptions?: { subscriptionId: string; sessionId: string }[];
  [key: string]: unknown;
}

/** SSE session.snapshot payload (protocol 9.4). */
export interface SnapshotPayload {
  subscriptionId: string;
  sessionId: string;
  header?: SessionHeader;
  records?: HistoryRecord[];
  hasMore?: boolean;
  cursor?: number | null;
  projections?: SessionProjections;
  assistantStream?: unknown;
  [key: string]: unknown;
}

/** SSE session.event payload. */
export interface SessionEventPayload {
  subscriptionId: string;
  sessionId: string;
  event: SessionEvent;
  [key: string]: unknown;
}

/** SSE session.assistant payload. */
export interface AssistantPayload {
  subscriptionId: string;
  sessionId: string;
  frame: AssistantStreamFrame;
  [key: string]: unknown;
}

/** SSE session.state payload. */
export interface SessionStatePayload {
  subscriptionId: string;
  sessionId: string;
  state: SessionState;
  [key: string]: unknown;
}

/** SSE session.status payload (global). */
export interface SessionStatusPayload {
  sessionId: string;
  running: boolean;
  active: boolean;
  [key: string]: unknown;
}

/** SSE session.added payload. */
export interface SessionAddedPayload {
  row: SessionRow;
  [key: string]: unknown;
}

/** SSE session.removed payload. */
export interface SessionRemovedPayload {
  sessionId: string;
  [key: string]: unknown;
}

/** SSE subscription.closed payload. */
export interface SubscriptionClosedPayload {
  subscriptionId: string;
  sessionId: string;
  reason?: string;
  [key: string]: unknown;
}

/** SSE error payload (connection level). */
export interface SseErrorPayload {
  code: ProtocolErrorCode | string;
  message?: string;
  [key: string]: unknown;
}

/** POST /v1/pair success payload (protocol 1.3). */
export interface PairResult {
  protocol: number;
  token: string;
  deviceId: string;
  host?: {
    id?: string;
    name?: string;
    platform?: string;
    dshVersion?: string;
    pluginVersion?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** An approval request (protocol 3.10). */
export interface Approval {
  id: string;
  sessionId?: string;
  tool?: string;
  callId?: string;
  reason?: string;
  displayReason?: string;
  requestedAt?: number;
  expiresAt?: number | null;
  /** Present on approval/decided events and resolved approvals. */
  outcome?: string;
  decision?: string;
  [key: string]: unknown;
}

/** Answers accepted by POST /v1/approvals/:id. */
export type ApprovalDecision = 'allow' | 'reject';

/** One selectable answer of a question (the label is also the wire value). */
export interface QuestionOption {
  label: string;
  description?: string;
  [key: string]: unknown;
}

/** Presentation hint. `plan-review` names the option that accepts the plan. */
export interface QuestionIntent {
  kind: string;
  /** Option label that approves the reviewed plan. */
  approve?: string;
  callId?: string;
  [key: string]: unknown;
}

/** One question of a batch (DSH AskUserQuestionItem). */
export interface QuestionItem {
  id: string;
  /** The display string (the host sends no separate title/body). */
  question: string;
  header?: string;
  /** Long text, e.g. the plan under review. */
  detail?: string;
  options?: QuestionOption[];
  multiSelect?: boolean;
  intent?: QuestionIntent;
  [key: string]: unknown;
}

/** An ask_user_question batch (SSE question.request / GET /v1/questions). */
export interface Question {
  id: string;
  sessionId?: string;
  callId?: string;
  requestedAt?: number;
  expiresAt?: number | null;
  questions: QuestionItem[];
  [key: string]: unknown;
}

/** One answer item in POST /v1/questions/:id — every question exactly once. */
export interface QuestionAnswer {
  questionId: string;
  /** Selected option labels (empty when only `custom` answers the question). */
  selected: string[];
  custom?: string;
}

/** POST /v1/questions/:id body: answer the whole batch. */
export interface QuestionAnswerPayload {
  answers: QuestionAnswer[];
}

/** POST /v1/questions/:id body: dismiss the batch unanswered. */
export interface QuestionDeclinePayload {
  declined: true;
}

export type QuestionSubmission = QuestionAnswerPayload | QuestionDeclinePayload;

/** question.resolved payload (unknown future outcomes pass through). */
export interface QuestionResolvedPayload {
  id: string;
  outcome?: string;
}

/** An image queued for the next prompt (protocol 3.8 content block). */
export interface PromptImage {
  id: string;
  name?: string;
  mediaType: string;
  /** Base64 without the data: prefix. */
  data: string;
  /** Local preview URI (never sent to the host). */
  uri?: string;
}

/** POST /v1/sessions/:id/prompt payload (protocol 3.8). */
export interface PromptPayload {
  requestId: string;
  mode?: 'queue' | 'steer';
  content: ContentPart[];
  clientTimeZone?: string;
}

/** Options for POST /v1/sessions/:id/open (protocol 3.7). */
export interface OpenSessionOptions {
  maxMessages?: number;
  turnWindow?: { minMessages?: number; maxMessages?: number; minTurns?: number };
  assistantStream?: boolean;
}

/** Options for POST /v1/sessions (protocol 3.4). */
export interface CreateSessionOptions {
  workspaceId?: string;
  cwd?: string;
  agentPreset?: string;
}

/** SSE connection status shown in the UI. */
export type ConnectionStatus = 'idle' | 'connecting' | 'connected' | 'error';

/** Persistent view of the app's link to the host. */
export interface ConnectionState {
  status: ConnectionStatus;
  baseUrl?: string;
  /**
   * The other address the same QR carried (LAN ↔ Tailscale ↔ public). Both are
   * raced on connect, on restore and when the app returns to the foreground, so
   * `baseUrl` is the closer link and this one is the reserve.
   */
  altBaseUrl?: string;
  /**
   * Every address this host is known at, best-first after a race. New ones are
   * learned from the host's own `tailscaleUrl` / `publicUrl`, so a host that
   * gains a tunnel later becomes reachable without pairing again.
   */
  origins?: string[];
  /** Latency the race measured for `baseUrl`, in milliseconds. */
  originMs?: number;
  host?: HostInfo;
  /** Device display name chosen at pairing time. */
  deviceName?: string;
  error?: string;
  /** True when the stored token was rejected and the user must pair again. */
  needsPairing?: boolean;
}

/** Live assistant text accumulated from session.assistant frames. */
export interface StreamingState {
  attemptId?: string;
  text: string;
  reasoning: string;
  active: boolean;
}

/** An optimistically inserted user bubble that has not been echoed yet. */
export interface PendingUser {
  requestId: string;
  text: string;
  time: number;
  status: 'sending' | 'failed';
  images?: PromptImage[];
}

/** Everything the chat screen needs about the open session. */
export interface CurrentSessionState {
  sessionId?: string;
  title?: string;
  cwd?: string;
  running: boolean;
  active: boolean;
  /** Raw events; snapshot replaces the array, live events append by seq. */
  events: SessionEvent[];
  streaming: StreamingState;
  pendingApprovals: Approval[];
  /** ask_user_question batches staged for this session, oldest first. */
  pendingQuestions: Question[];
  pendingUser: PendingUser[];
  /** Messages waiting for the running/next turn (plugin 0.3.6). */
  queue: QueueItem[];
  /**
   * 队列里已经插进这一轮的消息 id（「已插入」）。
   *
   * 宿主的 inbox 摘除和注入之间有一段空窗，这段时间队列行还在、消息也已经进了
   * 对话；有了这个集合，那一行才会显示「已插入」而不是「待插入」。
   */
  queueInserted: string[];
  /** Slash commands this host offers for the session (plugin 0.3.10). */
  commands?: CommandDescriptor[];
  imagePreviews?: Record<string, PromptImage[]>;
  model?: ModelSelection;
  loading: boolean;
  hasMore: boolean;
  cursor?: number | null;
  todos?: unknown;
  teamTasks?: unknown[];
  /** 启用智能体团队协作：undefined = 宿主未提供 Team 能力。 */
  teamEnabled?: boolean;
  /**
   * Whole-session usage as of the newest snapshot (DSH `tokenUsage` projection),
   * plus the seq it covers: later assistant messages are added on top, so the
   * number stays live without re-reading the log.
   */
  usageBase?: { asOfSeq?: number; totals: TokenUsage };
  /** Context-window pressure from the same snapshot. */
  contextUsage?: { pressureTokens?: number; projectedTokens?: number; contextWindow?: number };
  error?: string;
  /** Transient confirmation (「已撤下」), shown as a neutral toast. */
  notice?: string;
}

/**
 * 一次「下载对话」的运行状态（离线档案）。界面只读它来画进度浮层。
 *
 * `session` 是单个对话的快照/持续下载；`project` 是项目级批量下载（进度按
 * 会话计数 x/y，因为单条对话内部只按 seq 估算百分比）。
 */
export type ArchiveJob =
  | {
      kind: 'session';
      sessionId: string;
      title: string;
      mode: 'snapshot' | 'follow';
      phase: 'fetch' | 'write';
      events: number;
      bytes: number;
      /** 0–1 的估算进度（seq 估算，写盘阶段停在 0.95 以上）。 */
      percent: number;
      cancelling?: boolean;
    }
  | {
      kind: 'project';
      label: string;
      total: number;
      done: number;
      skipped: number;
      failed: number;
      currentTitle?: string;
      cancelling?: boolean;
    };

export interface ChangedFile {
  path: string;
  display?: string;
  added: number;
  deleted: number;
  binary?: boolean;
}
export interface WorkspaceChangeSummary {
  files?: ChangedFile[];
  total?: number;
  added?: number;
  deleted?: number;
  unavailable?: boolean;
}
export interface WorkspaceDiff {
  kind?: string;
  path?: string;
  hunks?: { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }[];
  unavailable?: boolean;
  coarse?: boolean;
}

/** Persisted connection metadata stored in AsyncStorage (token lives elsewhere). */
export interface StoredConnectionMeta {
  baseUrl: string;
  /** Second address from the same QR; both are raced and the closer link wins. */
  altBaseUrl?: string;
  /** Every address known for this host (see `ConnectionState.origins`). */
  origins?: string[];
  deviceId: string;
  deviceName: string;
  hostId?: string;
  hostName?: string;
}
