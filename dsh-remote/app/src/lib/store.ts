/**
 * useRemoteStore: the single source of truth for the app's link to the host.
 *
 * Shape follows docs/app-architecture.md section 3.2. The store owns the
 * RemoteClient instance and translates SSE frames into UI state:
 *  - session.snapshot replaces the event list, session.event appends by seq,
 *  - session.assistant accumulates text-delta chunks into current.streaming,
 *  - assistant/message clears the streaming buffer,
 *  - approvals are queued in current.pendingApprovals,
 *  - ask_user_question batches are queued in current.pendingQuestions,
 *  - optimistic user bubbles live in current.pendingUser until the host echoes
 *    the same source.rpcId (protocol 6.4) — except a queue-mode send during a
 *    running turn, which the 「排队中」 strip confirms instead — and
 *  - on SSE reconnect the open session is re-opened (protocol 6.2).
 */

import { create } from 'zustand';

import { RemoteClient } from './client';
import { listDraftSessionIds, migrateDraftHostScope, migrateLegacyDrafts } from './drafts';
import { fetchIncrement, fetchSnapshot, type ArchiveImageResolver } from './archive-sync';
import {
  ARCHIVE_LIMIT_UNLIMITED,
  archiveTotalLimit,
  formatArchiveLimit,
  loadArchiveTotalLimit,
  migrateArchiveLimitHostScope,
  migrateLegacyArchiveLimit,
  saveArchiveTotalLimit,
} from './archive-limit';
import {
  archiveFollowAll,
  isProjectFollowed,
  loadArchiveAutoDeleteOrphans,
  loadArchiveFollowAll,
  loadFollowedProjects,
  migrateArchiveSettingsHostScope,
  migrateLegacyArchiveSettings,
  saveArchiveAutoDeleteOrphans,
  saveArchiveFollowAll,
  saveFollowedProject,
  shouldFollowArchive,
} from './archive-follow';
import {
  applyLiveFrame,
  liveArchiveIsStale,
  liveFromSnapshot,
  type ArchiveLiveState,
} from './archive-live';
import { orphanArchiveIds } from './archive-orphans';
import { shouldSeedArchive } from './archive-seed';
import {
  archiveImageIds,
  archiveNeedsIncrement,
  archiveTruncationLifted,
  formatArchiveBytes,
  newArchiveEvents,
  planAppend,
  toArchiveLines,
  totalArchiveBytes,
  type ArchiveEntry,
  type ArchiveImageData,
  type ArchiveIndex,
  type ArchiveLine,
  type ArchiveMode,
} from './archive-format';
import { attachmentReader, fetchArchiveImages, type AttachmentReader } from './archive-images';
import {
  appendArchiveEntries,
  backfillArchiveHostTimes,
  clearArchiveLive,
  deleteAllArchives,
  deleteArchive,
  deleteArchives,
  listArchiveScopes,
  loadArchives,
  loadArchiveUsage,
  migrateArchiveHostScope,
  migrateLegacyArchives,
  patchArchiveEntry,
  readArchive,
  writeArchiveLive,
  writeArchiveSnapshot,
  type ArchiveUsage,
} from './archives';
import {
  appVersion,
  clearConnectionMeta,
  clearHostToken,
  clearToken,
  defaultDeviceName,
  getClientTimeZone,
  loadConnectionMeta,
  loadDeviceId,
  loadHostToken,
  loadToken,
  platformName,
  saveConnectionMeta,
  saveDeviceId,
  saveHostToken,
  saveToken,
} from './config';
import {
  hostRecordFromMeta,
  hostRecordId,
  loadActiveHostId,
  loadDefaultHostId,
  loadHosts,
  removeHostRecord,
  saveActiveHostId,
  saveDefaultHostId,
  saveHosts,
  summarizeHosts,
  upsertHost,
  type HostRecord,
  type HostSummary,
} from './hosts';
import { ApiError, describeError, isApiError, isClientTimeZoneError, isSteerUnavailable } from './errors';
import { matchCommand, readCommandCatalog } from './commands';
import { randomUuid } from './ids';
import { isValidPairingCode, normalizeBaseUrl } from './pairing';
import {
  DEFAULT_LINE_PREFS,
  clearLinePrefs,
  isDefaultLinePrefs,
  lineKindOfOrigin,
  loadLinePrefs,
  normalizeLinePrefs,
  raceByPrefs,
  saveLinePrefs,
  type LinePrefs,
} from './line-prefs';
import { DeadlineError, withDeadline } from './deadline';
import {
  migrateDownloadHistoryHostScope,
  migrateDownloadSettingsHostScope,
  migrateLegacyDownloadHistory,
  migrateLegacyDownloadSettings,
} from './download-scope';
import { getActiveHostKey, setActiveHostKey } from './host-scope';
import { migrateWorkBuddyCheckHostScope, migrateLegacyWorkBuddyCheck } from './workbuddy-cache';
import {
  loadOfflineSnapshot,
  migrateOfflineSnapshotHostScope,
  saveOfflineSnapshot,
} from './offline-cache';
import {
  classifyOrigin,
  mergeOrigins,
  pruneOrigins,
  originRank,
  originsFromChoice,
  raceOrigins,
  type OriginChoice,
  resetOriginRace,
  uniqueOrigins,
} from './origin-race';
import { buildDeclinePayload } from './questions';
import { readContextUsage, readTokenUsage } from './session-usage';
import { mergeTeamTask, teamEnabledFromProjection, teamTasksFromProjection } from './task-state';
import { readSessionCatalog, sessionProjectId } from './projects';
import { dropQueueItem, insertedQueueItems, readQueueItems, spliceQueueItems, type LandedUser } from './queue';
import {
  appendEvent,
  applyAssistantFrame,
  applySessionStatus,
  applySessionEventToRows,
  cwdFromEvent,
  emptyStreaming,
  streamingFromSnapshot,
  filterPendingByEvents,
  historyBoundary,
  mergeApproval,
  mergeEventLists,
  mergeQuestion,
  modelFromEvent,
  modelFromProjections,
  reconcilePrompts,
  removeApproval,
  removeConfirmedPending,
  removeQuestion,
  removeSessionRow,
  replaceEvents,
  countMessageEvents,
  runningFromEvent,
  titleFromEvent,
  titleFromProjections,
  upsertSessionRow,
} from './state-updates';
import type {
  AccountInfo,
  Approval,
  ApprovalDecision,
  ArchiveJob,
  AssistantPayload,
  ConnectionState,
  CreateSessionOptions,
  CurrentSessionState,
  Device,
  Health,
  HistoryPage,
  HostInfo,
  HostRebootResult,
  HostRestartResult,
  HostShutdownResult,
  LinkInfo,
  ModelCatalog,
  MessageFeedback,
  ModelSelection,
  PanelSummary,
  PendingUser,
  PromptImage,
  Question,
  QuestionSubmission,
  SessionEvent,
  SessionEventPayload,
  SessionRow,
  SessionStatePayload,
  SessionStatusPayload,
  SnapshotPayload,
  SseErrorPayload,
  StoredConnectionMeta,
  WorkBuddyCheck,
  WorkspaceRow,
  WorkspaceChangeSummary,
  WorkspaceDiff,
} from './types';
import { PROTOCOL_VERSION } from './types';

/** Input for connect() (protocol 1.2 / 1.3). */
export interface ConnectInput {
  baseUrl: string;
  /** Second address from the same QR (LAN ↔ Tailscale); both are raced, the closer one wins. */
  altBaseUrl?: string;
  code: string;
  /** Defaults to the persisted name or a platform default. */
  deviceName?: string;
  /** 二维码里钉住的电脑公钥：配对时校验，防止有人冒充电脑。 */
  hostKey?: string;
  /** 取消等待电脑确认。 */
  signal?: AbortSignal;
  /** 配对进度：等待电脑确认时把 6 位核对码给界面显示。 */
  onPairProgress?: (progress: { phase: 'waiting-code' | 'waiting-approval'; verificationCode: string; requestId: string }) => void;
}

/** Actions exposed on the store. Screens call store.actions.*. */
export interface RemoteActions {
  /** Pair with a host and establish the session/SSE link. Throws on failure. */
  connect(input: ConnectInput): Promise<void>;
  /** Restore a persisted pairing; returns false when the user must pair again. */
  restore(): Promise<boolean>;
  /** Re-validate the host and re-open the current session (app foregrounded). */
  resume(): Promise<void>;
  /** Forget the pairing and close the SSE stream. */
  disconnect(): Promise<void>;
  /** 切换到另一台已配对的电脑（断开当前连接，连上目标电脑）。 */
  switchHost(id: string): Promise<void>;
  /** 本机给某台电脑起别名（只存在手机上，不发给电脑）；传 null 清除别名。 */
  renameHost(id: string, alias: string | null): Promise<void>;
  /** 设置默认连接的电脑端（null = 不设默认）。 */
  setDefaultHost(id: string | null): Promise<void>;
  /** 从这台手机移除一台电脑（清掉它的本地令牌）。 */
  removeHost(id: string): Promise<void>;
  /** 关掉「多台在线，选择电脑」弹窗（不连接）。 */
  dismissHostChooser(): void;
  /** 重新探测所有电脑端是否在线。 */
  refreshHosts(): Promise<void>;
  refreshSessions(): Promise<void>;
  createSession(options?: CreateSessionOptions): Promise<string>;
  /** Hide one conversation from both lists (plugin 0.3.11+). */
  archiveSession(sessionId: string): Promise<void>;
  forkSession(sessionId: string, atSeq: number): Promise<{ sessionId: string }>;
  loadMessageFeedback(sessionId: string): Promise<MessageFeedback[]>;
  rateMessage(sessionId: string, messageId: string, rating: 'positive' | 'negative' | null, ifVersion: string | null): Promise<Partial<MessageFeedback>>;
  openSession(id: string): Promise<void>;
  /** Page backwards through the open session's history (protocol 3.6). */
  loadOlderHistory(): Promise<void>;
  loadChanges(sessionId: string, seq: number): Promise<WorkspaceChangeSummary>;
  loadDiff(sessionId: string, seq: number, index: number): Promise<WorkspaceDiff>;
  readFile(sessionId: string, path: string): Promise<{ text: string; eof?: boolean; path?: string }>;
  closeSession(): Promise<void>;
  /**
   * Send a prompt. A queue-mode send during a running turn adds no optimistic
   * bubble: the 「排队中」 strip is its confirmation. Every other send shows one
   * until the host echoes it (or it fails, leaving a tap-to-retry bubble).
   */
  sendPrompt(text: string, options?: { mode?: 'queue' | 'steer'; images?: PromptImage[] }): Promise<void>;
  cancel(): Promise<void>;
  answerApproval(id: string, decision: ApprovalDecision): Promise<void>;
  /** Answer an ask_user_question batch, or decline it when no submission is given. */
  answerQuestion(id: string, submission?: QuestionSubmission): Promise<void>;
  /** Re-read GET /v1/questions (hosts that advertise problemQuestions). */
  refreshQuestions(): Promise<void>;
  /**
   * Re-read both pending-prompt lists (GET /v1/questions + GET /v1/approvals) for
   * every session, so a prompt the PC is still waiting on is answerable here even
   * when it was asked while this app was closed or asleep.
   */
  refreshPrompts(): Promise<void>;
  /** Tell the host whether this app is on screen; it decides who owns a prompt. */
  setPresence(foreground: boolean): Promise<void>;
  /** Re-read GET /v1/sessions/:id/queue (silent on failure). */
  refreshQueue(): Promise<void>;
  /** Re-read the current context-window pressure after a turn (silent on failure). */
  refreshContextUsage(sessionId?: string): Promise<void>;
  /** Read the host's slash-command catalog for the open session (silent on failure). */
  loadCommands(): Promise<void>;
  /**
   * Run one `/…` line. The host logs `command/run` + `command/done` on the
   * session, so the transcript row arrives through the event stream; this only
   * reports a line DSH refused outright.
   */
  runCommand(line: string): Promise<void>;
  /** Inject a queued message into the running turn (DSH steer). */
  steerQueued(itemId: string): Promise<void>;
  /** Drop a queued message. */
  removeQueued(itemId: string): Promise<void>;
  /** Rewrite a queued message before it is sent. */
  editQueued(itemId: string, text: string): Promise<boolean>;
  /** Clear the transient confirmation toast. */
  clearNotice(): void;
  /** Show the same quiet confirmation the queue actions use (e.g. 已引用到输入框). */
  notify(text: string): void;
  selectModel(selection: ModelSelection): Promise<void>;
  loadModels(): Promise<void>;
  /** Read the open session's Agent Teams switch (undefined host = not available). */
  loadTeamMode(): Promise<void>;
  /** Turn the open session's Agent Teams switch on or off. */
  setTeamMode(enabled: boolean): Promise<void>;
  refreshHost(): Promise<void>;
  refreshDevices(): Promise<void>;
  /** Re-read the web panel's public status (silent on failure). */
  refreshPanel(): Promise<void>;
  /**
   * Run the host-side WorkBuddy check. `password` is used for this call only;
   * the store never keeps it. Throws when the host is offline or the check
   * cannot be requested.
   */
  checkWorkBuddy(password?: string): Promise<WorkBuddyCheck>;
  /**
   * Ask the host to restart DSH on the computer. Resolves after the host has
   * answered; the connection then drops and reconnects on its own.
   */
  restartHost(): Promise<HostRestartResult>;
  /** Ask the host to shut the computer down. */
  shutdownHost(): Promise<HostShutdownResult>;
  /** Ask the host to restart the computer. */
  rebootHost(): Promise<HostRebootResult>;
  /** Ask the host how this request reached it (direct Tailscale, DERP, LAN). */
  refreshLink(): Promise<void>;
  /** Read the DeepSeek account signed in on the host (plugin 0.3.16+). */
  refreshAccount(): Promise<void>;
  removeDevice(deviceId: string): Promise<void>;
  /** Absolute URL of the host's web panel (undefined when unsupported or unpaired). */
  panelUrl(): string | undefined;
  /** Clear transient error banners. */
  clearError(): void;

  // ---- 离线档案（下载对话）----------------------------------------------
  /**
   * 下载一条对话的离线档案。`snapshot` = 存下这一刻的整段对话；
   * `follow` = 先存快照，之后这条会话有新事件就自动追加。
   */
  archiveDownload(sessionId: string, mode: ArchiveMode): Promise<void>;
  /** 忽略已有内容，整段重新下载（菜单里的「重新下载完整对话」）。 */
  archiveRedownload(sessionId: string): Promise<void>;
  /** 停止持续下载：档案保留，只是不再跟着追加。 */
  archiveStopFollow(sessionId: string): Promise<void>;
  /** 删除一条对话的离线档案（文件 + 索引项）。 */
  archiveDelete(sessionId: string): Promise<void>;
  /** 删除一批对话的离线档案（项目级），返回真正删掉的条数。 */
  archiveDeleteMany(sessionIds: readonly string[]): Promise<number>;
  /** 删除指定设备名下的一批离线档案（清理页跨设备用），返回真正删掉的条数。 */
  archiveDeleteManyInHost(hostId: string, sessionIds: readonly string[]): Promise<number>;
  /** 清空全部离线档案（设置页），返回删掉的条数。 */
  archiveDeleteAll(): Promise<number>;
  /** 项目级下载：逐个会话补齐/整段存；mode='follow' 时全部转成持续。 */
  archiveDownloadProject(
    rows: readonly { sessionId: string; title?: string | null; workspaceId?: string | null; blank?: boolean }[],
    label: string,
    mode?: ArchiveMode,
    options?: { full?: boolean; projectKey?: string },
  ): Promise<{ total: number; done: number; skipped: number; failed: number; cancelled: boolean }>;
  /**
   * 「持续下载全部对话」开关（设置页）：打开时把现有对话都转成持续，并让**以后新建的
   * 对话也自动开始存**；关闭时全部停止持续（档案保留）。
   */
  setArchiveFollowAll(enabled: boolean): Promise<void>;

  /**
   * 自动删除「电脑上已经没有了」的离线档案（设置页，默认关）。开着的时候，每次拿到
   * 完整的会话列表就顺手清掉失效档案，不用用户点「清理」。
   */
  setArchiveAutoDeleteOrphans(enabled: boolean): Promise<void>;

  /**
   * 改「总量上限」（设置页的档位 / 自定义 / 无上限），返回实际生效的字节数。
   * 调大时会把当时因为满了被截断的档案放开，并在持续下载开着时接着补（0.4.82）。
   */
  setArchiveLimit(bytes: number): Promise<number>;

  /**
   * 项目级「持续下载整个项目」开关：打开后该项目**以后新建的会话**也会自动开始存。
   * rows 是这个项目当前的会话（用于立刻转成持续）。
   */
  archiveSetProjectFollow(
    projectId: string,
    name: string,
    rows: readonly { sessionId: string; title?: string | null; workspaceId?: string | null; blank?: boolean }[],
    enabled: boolean,
  ): Promise<void>;

  /** 一次下载全部对话（设置页）：等于把当前会话列表整个当成一个项目。 */
  archiveDownloadAll(
    mode?: ArchiveMode,
    options?: { full?: boolean },
  ): Promise<{ total: number; done: number; skipped: number; failed: number; cancelled: boolean }>;
  /** 一次把多条档案的「持续」关掉（项目级），返回改了几条。 */
  archiveStopFollowMany(sessionIds: readonly string[]): Promise<number>;
  /** 取消正在进行的档案下载（当前会话会在下一个分页边界停下）。 */
  archiveCancel(): void;
  /** 补一次增量：不传 sessionId 就补齐所有「持续」中的档案。 */
  archiveCatchUp(sessionId?: string): Promise<void>;
  /** 重新读取索引（启动、清数据后）。 */
  refreshArchives(): Promise<void>;
  /** 重新汇总「几台设备 · 几个对话 · 多少 MB」。 */
  refreshArchiveUsage(): Promise<void>;

  /** 重新读一遍「哪些会话还有草稿」（列表页标「草稿」用）。 */
  refreshDrafts(): Promise<void>;

  /** 保存线路顺序：`save=false` 只对这次运行有效（重启回默认）。 */
  setLinePrefs(prefs: LinePrefs, save: boolean): void;
  /** 恢复默认顺序「局域网 → 公网 → Tailscale」。 */
  resetLinePrefs(): Promise<void>;
}

/** Store state (app-architecture 3.2 plus a few convenience fields). */
export interface RemoteState {
  connection: ConnectionState;
  /** 已配对的电脑端（多电脑）；设置页和选择器都用它。 */
  hosts: HostSummary[];
  /** 当前生效的电脑作用域 key（档案 / 下载 / 设置都按它分开存）；切电脑会变。 */
  hostScope?: string;
  /** 多台电脑同时在线且没有默认电脑时，主页弹出选择。 */
  hostChooser?: HostSummary[];
  sessions: SessionRow[];
  workspaces?: WorkspaceRow[];
  sessionsLoading: boolean;
  /** Error from the session list refresh (kept separate from connection.error). */
  sessionsError?: string;
  current: CurrentSessionState;
  /** Approvals staged for every session (shown once its session is open). */
  approvals: Approval[];
  /** ask_user_question batches staged for every session. */
  questions: Question[];
  models?: ModelCatalog;
  host?: HostInfo;
  devices: Device[];
  /** Public status of the host's web panel (WorkBuddy dashboard), when proxied. */
  panel?: PanelSummary;
  /** How the current request reached the host (plugin 0.3.14+). */
  link?: LinkInfo;
  /** The DeepSeek account signed in on the host (plugin 0.3.16+). */
  account?: AccountInfo;
  /**
   * Set when the app opened from the offline cache because the host did not
   * answer: the time the cached list was captured. Cleared by the next
   * successful refresh or SSE reconnect.
   */
  offlineSince?: number;
  /**
   * 已下载的离线档案索引（sessionId -> 元数据），镜像自 AsyncStorage。
   * 菜单、列表角标和进度都从这里同步读，不需要 await。
   */
  archives: ArchiveIndex;
  /** 所有设备的离线档案合计（设置页 / 清理页显示）。 */
  archiveUsage: ArchiveUsage;
  /**
   * 「电脑上已经有新内容、但档案还没下到」的会话。
   *
   * 为什么不能只比时间戳：正在看这条会话时来了新消息，`sessions` 里的
   * `updatedAt` 要等下一次列表刷新才变，那段时间角标会一直显示「已下载」。
   * SSE 事件本来就带 seq，比一下 `seq > lastSeq` 就知道落后了 —— 而且是实时的。
   * 只存 true/不存在（不进 seq 数值），所以一条会话最多触发一次重渲染。
   */
  archiveBehind: Record<string, true>;
  /** 正在进行的下载（单会话或项目）；undefined = 空闲。 */
  archiveJob?: ArchiveJob;
  /** 还有草稿（文字或图片）的会话 id。 */
  draftIds: Record<string, true>;
  /** 「持续下载全部对话」是否开启（开着时新对话也自动存）。 */
  archiveFollowAll: boolean;
  /** 自动删除失效档案（电脑上已经没有的对话）。 */
  archiveAutoOrphans: boolean;
  /** 开了「持续下载整个项目」的项目 id（新会话同样自动存）。 */
  followProjects: Record<string, true>;
  /**
   * 新对话（还没有会话）里选的模型。
   *
   * 新对话在发送前没有 sessionId，selectModel 没法直接写给宿主，所以先存这里；
   * 会话一建好就应用（并留作下一次新对话的默认，免得每次都重选）。
   */
  draftModel?: ModelSelection;
  /** 用户自定义的线路顺序（默认 局域网 → 公网 → Tailscale）。 */
  linePrefs: LinePrefs;
  /** true = 已永久保存；false = 只在这次运行里有效。 */
  linePrefsSaved: boolean;
  actions: RemoteActions;
}

/**
 * The message id a landed `user/message` event carries.
 *
 * The host's queue snapshot keys rows by the inbox message id, and the
 * `user/message` event that follows a steer reuses it — so this is what links a
 * strip row to the bubble it just became. Falls back to the request id for
 * hosts that omit `data.id`.
 */
function landedUserId(event: SessionEvent): string | undefined {
  const data = event.data;
  if (!data || typeof data !== 'object') return undefined;
  const record = data as Record<string, unknown>;
  if (typeof record.id === 'string' && record.id) return record.id;
  const source = record.source;
  if (source && typeof source === 'object') {
    const rpcId = (source as Record<string, unknown>).rpcId;
    if (typeof rpcId === 'string' && rpcId) return rpcId;
  }
  return undefined;
}

/** `user/message` 的文字（和 transcript.ts 读 content 的规则一致，只取文字块）。 */
function userEventText(event: SessionEvent): string {
  const data = event.data;
  if (!data || typeof data !== 'object') return '';
  const content = (data as Record<string, unknown>).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const texts: string[] = [];
  for (const raw of content) {
    if (typeof raw === 'string') {
      texts.push(raw);
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;
    const block = raw as Record<string, unknown>;
    if (block.type !== 'text' && block.type !== 'output_text') continue;
    const text = typeof block.text === 'string' ? block.text : typeof block.value === 'string' ? block.value : '';
    if (text) texts.push(text);
  }
  return texts.join('\n');
}

/**
 * 尾部若干条真实用户消息：判断「这条排队消息插进去了吗」只看最近的这些。
 *
 * `source.kind` 不是 `user` 的消息（运行时上下文、技能目录、问题回复）不是用户
 * 自己写的，绝不能拿来和排队行比对。
 */
function landedUsers(events: readonly SessionEvent[], limit = 24): LandedUser[] {
  const out: LandedUser[] = [];
  for (let index = events.length - 1; index >= 0 && out.length < limit; index -= 1) {
    const event = events[index];
    if (!event || event.type !== 'user/message' || !event.data || typeof event.data !== 'object') continue;
    const data = event.data as Record<string, unknown>;
    const source = data.source && typeof data.source === 'object' ? (data.source as Record<string, unknown>) : undefined;
    if (!source || source.kind !== 'user') continue;
    out.push({
      ...(typeof data.id === 'string' && data.id.length > 0 ? { id: data.id } : {}),
      text: userEventText(event),
      time: typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : 0,
    });
  }
  return out;
}

function createEmptyCurrent(): CurrentSessionState {
  return {
    sessionId: undefined,
    title: undefined,
    running: false,
    active: true,
    events: [],
    streaming: emptyStreaming(),
    pendingApprovals: [],
    pendingQuestions: [],
    pendingUser: [],
    queue: [],
    queueInserted: [],
    loading: false,
    hasMore: false,
    cursor: null,
    error: undefined,
  };
}

// The device token lives in memory so attachment images can authenticate
// their own GET requests without persisting it a second place.
let activeToken: string | null = null;

/** Current device token for network image headers (null when disconnected). */
export function getActiveToken(): string | null {
  return activeToken;
}

export const useRemoteStore = create<RemoteState>()((set, get) => {
  let client: RemoteClient | null = null;
  let restoreInFlight: Promise<boolean> | null = null;
  let sessionGeneration = 0;
  let unsubscribers: (() => void)[] = [];
  // True once the SSE stream has opened at least once on this client, so the
  // next open() is a reconnect that must re-open the active session.
  let streamOpened = false;
  // True while the host still streams the open session to this device. Set when
  // a follow subscription is confirmed, cleared whenever the SSE link or the
  // subscription drops, so resume() only re-subscribes when it is really gone.
  let sessionSubscriptionLive = false;
  /**
   * 已经被宿主插进这一轮、从 inbox 摘掉的排队项 id。
   *
   * 宿主摘除和 `GET /queue` 返回之间有时间差，重读一次会把刚消失的行又读回来
   * （用户 2026-12-10 两次说「还显示待插入」）。这些 id 在本条会话里从此不再显示。
   */
  let inboxConsumed = new Set<string>();
  // The SSE socket is currently delivering. Used to restore the "connected"
  // badge after a successful request cleared a stale error.
  let streamLive = false;
  // Reconnects that failed in a row. One drop on a relayed link is normal and
  // must not paint the banner; the second one is worth telling the user about.
  let streamFailures = 0;
  /** 当前连接的主机记录 id（hosts 注册表里的 id）。 */
  let activeHostId: string | undefined;
  /**
   * 当前 client 属于哪台电脑（和 activeHostId 不一致的 client 一律不能用）。
   *
   * 2026-12-23 用户反馈的「默认设备和选中的设备之间反复横跳、设置串台」：
   * 切换目标连不上时旧 client 还挂在 store 里，resume() 又拿它当当前电脑用，
   * 于是界面作用域是 A、实际请求打到 B。这个变量就是用来堵住这条路的。
   */
  let clientHostId: string | undefined;
  /** 每次真正换电脑 +1：还在路上的 restore / 切换结果必须作废。 */
  let hostSwitchEpoch = 0;
  /** 当前这台设备的 deviceId（端到端加密握手要用）。 */
  let activeDeviceId: string | undefined;

  /* --------------------------------------------------- 按电脑分开的数据 */

  /** 当前电脑的数据作用域（档案 / 下载 / 草稿 / 离线快照……都按它分开存）。 */
  function archiveScopeKey(): string {
    return activeHostId ?? getActiveHostKey();
  }

  /**
   * 每台电脑最近一次在内存里的界面数据（用户 2026-12-22：切电脑不要清空内存，
   * 某台不在线时切回来也要能看它上次的列表和离线档案）。
   *
   * 切走前把当前这台的状态存进来，切回来时先铺上，再按磁盘/网络刷新。
   * 只存内存（进程重启后由磁盘上的离线快照与档案接手）。
   */
  interface HostMemorySnapshot {
    archives: ArchiveIndex;
    archiveBehind: Record<string, true>;
    archiveFollowAll: boolean;
    archiveAutoOrphans: boolean;
    followProjects: Record<string, true>;
    sessions: SessionRow[];
    workspaces?: WorkspaceRow[];
    host?: HostInfo;
    offlineSince?: number;
    draftIds: Record<string, true>;
  }
  const hostMemoryCache = new Map<string, HostMemorySnapshot>();

  /** 把当前界面状态按当前电脑存进内存缓存（切走 / 断开之前调用）。 */
  function rememberHostMemory(hostKey: string): void {
    const state = get();
    const existing = hostMemoryCache.get(hostKey);
    // 已经被清空的界面状态不要把之前存好的列表覆盖成空（例如弹选择器时先清了一次）。
    if (
      existing !== undefined &&
      state.sessions.length === 0 &&
      Object.keys(state.archives).length === 0 &&
      Object.keys(state.followProjects).length === 0
    ) {
      return;
    }
    hostMemoryCache.set(hostKey, {
      archives: state.archives,
      archiveBehind: state.archiveBehind,
      archiveFollowAll: state.archiveFollowAll,
      archiveAutoOrphans: state.archiveAutoOrphans,
      followProjects: state.followProjects,
      sessions: state.sessions,
      ...(state.workspaces === undefined ? {} : { workspaces: state.workspaces }),
      ...(state.host === undefined ? {} : { host: state.host }),
      ...(state.offlineSince === undefined ? {} : { offlineSince: state.offlineSince }),
      draftIds: state.draftIds,
    });
  }

  /**
   * 电脑 id 从 `url-xxxx` 升级成 hostId 时，把它名下的所有本机数据搬过去。
   * 只做 key/文件移动，不改变内容。
   */
  async function migrateHostScopedData(fromKey: string, toKey: string): Promise<void> {
    if (fromKey === toKey) return;
    await Promise.all([
      migrateArchiveHostScope(fromKey, toKey),
      migrateArchiveSettingsHostScope(fromKey, toKey),
      migrateArchiveLimitHostScope(fromKey, toKey),
      migrateOfflineSnapshotHostScope(fromKey, toKey),
      migrateDownloadHistoryHostScope(fromKey, toKey),
      migrateDownloadSettingsHostScope(fromKey, toKey),
      migrateDraftHostScope(fromKey, toKey),
      migrateWorkBuddyCheckHostScope(fromKey, toKey),
    ]);
  }

  /**
   * 旧版「所有电脑共用一份」的数据拆给升级前的那台电脑（一次性，幂等）。
   * 每条迁移都只在旧 key 存在时动手，失败下次启动再试。
   */
  async function migrateLegacyHostData(legacyHostKey: string): Promise<void> {
    await Promise.all([
      migrateLegacyArchives(legacyHostKey),
      migrateLegacyArchiveSettings(legacyHostKey),
      migrateLegacyArchiveLimit(legacyHostKey),
      migrateLegacyDownloadHistory(legacyHostKey),
      migrateLegacyDownloadSettings(legacyHostKey),
      migrateLegacyDrafts(legacyHostKey),
      migrateLegacyWorkBuddyCheck(legacyHostKey),
    ]);
  }

  /**
   * 切换到某台电脑的数据作用域：先读它自己的设置，再铺它的离线档案。
   *
   * 切换期间 activeHostId 可能又被改掉（用户连点两台）：每次 await 之后都核对，
   * 过期的那次直接放弃，绝不把 A 的设置/档案写进 B 的界面。
   */
  async function activateHostScope(hostKey: string): Promise<void> {
    // 真正换到另一台：先把上一台的界面数据清掉（内存快照已在 resetArchiveHostState
    // 里存好），否则 A 的列表/设置会一直留在 B 的界面上。
    if (get().hostScope !== undefined && get().hostScope !== hostKey) {
      set({
        archives: {},
        archiveBehind: {},
        archiveJob: undefined,
        archiveFollowAll: false,
        archiveAutoOrphans: false,
        followProjects: {},
        sessions: [],
        workspaces: undefined,
        host: undefined,
        offlineSince: undefined,
        draftIds: {},
      });
    }
    setActiveHostKey(hostKey);
    if (get().hostScope !== hostKey) set({ hostScope: hostKey });
    // 切回一台之前连过的电脑：先把上次的内存快照铺上（它不在线也能立刻看）。
    const memory = hostMemoryCache.get(hostKey);
    if (memory !== undefined && activeHostId === hostKey) {
      set({
        archives: { ...memory.archives },
        archiveBehind: { ...memory.archiveBehind },
        archiveFollowAll: memory.archiveFollowAll,
        archiveAutoOrphans: memory.archiveAutoOrphans,
        followProjects: { ...memory.followProjects },
        sessions: memory.sessions,
        workspaces: memory.workspaces,
        host: memory.host,
        offlineSince: memory.offlineSince,
        draftIds: { ...memory.draftIds },
        sessionsLoading: false,
      });
    }
    const [followAll, autoOrphans, projects] = await Promise.all([
      loadArchiveFollowAll(hostKey),
      loadArchiveAutoDeleteOrphans(hostKey),
      loadFollowedProjects(hostKey),
      loadArchiveTotalLimit(hostKey),
    ]);
    if (activeHostId !== hostKey) return;
    set({
      archiveFollowAll: followAll,
      archiveAutoOrphans: autoOrphans,
      followProjects: projects,
    });
    await hydrateArchives(hostKey);
    if (activeHostId !== hostKey) return;
    void refreshArchiveUsageNow();
    scheduleAutoFollow();
    reconcileArchiveLiveFollows();
  }

  /**
   * 汇总所有设备（已配对 + 已移除但档案还在）的离线档案占用。
   * 设置页显示「几台设备 · 几个对话 · 多少 MB」，清理页按设备分组。
   */
  async function refreshArchiveUsageNow(): Promise<void> {
    const records = await loadHosts();
    const scopes = new Set<string>();
    for (const record of records) scopes.add(record.id);
    if (activeHostId !== undefined) scopes.add(activeHostId);
    for (const scope of await listArchiveScopes()) scopes.add(scope);
    const usage = await loadArchiveUsage([...scopes]);
    set({ archiveUsage: usage });
  }

  // Assistant deltas arrive per model chunk. Coalescing them into one state
  // update every ~50ms keeps the JS thread free for scrolling and taps.
  let assistantFrames: { sessionId: string; frame: AssistantPayload['frame'] }[] = [];
  let assistantTimer: ReturnType<typeof setTimeout> | undefined;

  function flushAssistantFrames(): void {
    if (assistantTimer !== undefined) {
      clearTimeout(assistantTimer);
      assistantTimer = undefined;
    }
    if (assistantFrames.length === 0) return;
    const frames = assistantFrames;
    assistantFrames = [];
    // 存档的「正在输出」旁路也要吃这些帧，包括不在当前页面的后台会话。
    // 放在 set() 外面：这是有副作用的文件写入调度，不能放进更新函数里。
    for (const item of frames) updateArchiveLiveFrame(item.sessionId, item.frame);
    set((state) => {
      let streaming = state.current.streaming;
      let changed = false;
      for (const item of frames) {
        if (item.sessionId !== state.current.sessionId) continue;
        streaming = applyAssistantFrame(streaming, item.frame);
        changed = true;
      }
      return changed ? { current: { ...state.current, streaming } } : {};
    });
  }

  // ---- origin watchdog ------------------------------------------------------
  // Walking back onto the home Wi-Fi left the app on its public tunnel until it
  // was restarted: nothing in the app notices that the network changed, and the
  // native module that would report it cannot be added to this JS-only build.
  // So poll — but only while a better address class is known to exist, which
  // means at home (already on LAN) it costs nothing at all.
  const ORIGIN_WATCH_MS = 10_000;
  let originWatch: ReturnType<typeof setInterval> | undefined;

  function stopOriginWatch(): void {
    if (originWatch !== undefined) {
      clearInterval(originWatch);
      originWatch = undefined;
    }
  }

  function startOriginWatch(): void {
    if (originWatch !== undefined) return;
    originWatch = setInterval(() => {
      void reconsiderOrigin();
    }, ORIGIN_WATCH_MS);
    // A long-lived timer must not keep a host process alive: react-native returns
    // a number here, node returns a Timeout that supports unref().
    (originWatch as unknown as { unref?: () => void }).unref?.();
  }

  /** Moves the link to a better-known class (LAN over a tunnel) when one answers. */
  async function reconsiderOrigin(): Promise<void> {
    const state = get();
    const current = state.connection.baseUrl ?? '';
    if (state.connection.status !== 'connected' || activeToken === null || !current) return;
    // Switching would cut the live stream of a running turn; it can wait.
    if (state.current.running) return;
    const custom = !isDefaultLinePrefs(state.linePrefs);
    const currentRank = originRank(classifyOrigin(current));
    if (!custom && currentRank === 0) return;
    const known = knownOrigins(state.connection);
    if (!custom && !known.some((item) => originRank(classifyOrigin(item)) < currentRank)) return;
    const choice = await chooseOrigin(known);
    if (choice === null) return;
    if (choice.origin.toLowerCase() === current.toLowerCase()) return;
    // 用户自己排的顺序就是「更好」的定义；默认顺序仍按类别比较，避免来回切。
    if (!custom && originRank(choice.kind) >= currentRank) return;
    await switchOrigin(choice.origin, activeToken as string);
  }

  /**
   * Fallback for proxies that buffer event streams.
   *
   * A Cloudflare tunnel is one of them: it hands over the response headers at
   * once but holds the body until it has a full internal block, so the SSE
   * socket looks "connected" while frames never arrive. The conversation screen
   * then stays on its skeleton forever, because the snapshot that clears
   * `loading` rides on that very stream.
   *
   * Polling the history tail instead works everywhere: every poll is a response
   * that *completes*, and a middlebox that buffers by the block still forwards a
   * finished body. The poll only runs while the live stream has gone quiet, so a
   * healthy LAN/Tailscale/frp link never pays for it.
   */
  const STREAM_SILENT_MS = 5000;
  const STREAM_WATCH_MS = 2500;
  const POLL_INTERVAL_MS = 1800;
  /** Every Nth poll also refreshes running/active and the staged prompts. */
  const POLL_DETAIL_EVERY = 4;

  let streamWatch: ReturnType<typeof setInterval> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  /** Frames delivered for the session that is open right now. */
  let liveFrames = 0;
  let sessionOpenedAt = 0;
  let pollTick = 0;
  let pollInFlight = false;

  /**
   * Any frame from the host proves the live channel still delivers.
   *
   * Silence alone is not suspicious — an idle session only pings every 15 s —
   * so the watchdog keys off "not one frame since the session was opened". A
   * healthy link always delivers the opening snapshot within a second.
   */
  function noteStreamFrame(): void {
    liveFrames += 1;
  }

  function stopPolling(): void {
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
      pollTick = 0;
    }
  }

  function stopStreamWatch(): void {
    stopPolling();
    if (streamWatch !== undefined) {
      clearInterval(streamWatch);
      streamWatch = undefined;
    }
  }

  /** Restart the silence clock: the next frame we expect is the snapshot. */
  function markSessionOpened(): void {
    liveFrames = 0;
    sessionOpenedAt = Date.now();
  }

  /**
   * Merge a `/history` page into the open transcript.
   *
   * Unlike applySnapshot() this leaves projections alone: a history page carries
   * none, and blanking todos/team tasks every poll would flicker the header.
   */
  function applyHistoryTail(sessionId: string, page: HistoryPage): void {
    const records = replaceEvents(page?.records ?? []);
    if (records.length === 0) return;
    set((state) => {
      if (state.current.sessionId !== sessionId) return {};
      const events = mergeEventLists(records, state.current.events);
      return {
        current: {
          ...state.current,
          events,
          loading: false,
          cursor: state.current.cursor ?? historyBoundary(events, page.cursor),
          pendingUser: filterPendingByEvents(state.current.pendingUser, events),
        },
      };
    });
  }

  async function pollSessionOnce(): Promise<void> {
    const active = client;
    const sessionId = get().current.sessionId;
    if (active === null || activeToken === null || sessionId === undefined) return;
    if (pollInFlight) return;
    pollInFlight = true;
    pollTick += 1;
    try {
      const page = await active.history(sessionId, { maxMessages: 40 });
      if (client !== active || get().current.sessionId !== sessionId) return;
      applyHistoryTail(sessionId, page);
      if (pollTick % POLL_DETAIL_EVERY !== 0) return;
      const detail = await active.getSession(sessionId).catch(() => undefined);
      if (detail !== undefined && client === active && get().current.sessionId === sessionId) {
        const contextUsage = readContextUsage(detail.projections?.values?.contextPressure);
        set((state) => ({
          current: {
            ...state.current,
            running: typeof detail.state?.running === 'boolean' ? detail.state.running : state.current.running,
            active: typeof detail.state?.active === 'boolean' ? detail.state.active : state.current.active,
            ...(contextUsage === undefined ? {} : { contextUsage }),
          },
        }));
      }
      await get().actions.refreshPrompts().catch(() => undefined);
      await get().actions.refreshQueue().catch(() => undefined);
    } catch {
      // A dropped poll is not worth a banner: the next tick tries again.
    } finally {
      pollInFlight = false;
    }
  }

  /**
   * 用本地离线档案铺第一屏（0.4.65）。
   *
   * 判据在 archive-seed.ts：这条对话下载过、而且能证明电脑上没有新内容。条件满足
   * 时档案文件就是完整的历史，读盘（几毫秒到几百毫秒）远快于等宿主那一圈请求
   * （实测一页 1.38 MB / 669 条，弱网几秒）。
   *
   * 只往 `events` 里垫一批：宿主的快照和历史页随后按 seq 合并进来（同 seq 以宿主
   * 为准），`loading` 仍然是 true —— 它表示「宿主的快照还没到」，兜底历史和流式
   * 更新一概照旧。
   */
  async function seedArchiveEvents(
    active: RemoteClient,
    sessionId: string,
    generation: number,
    rowUpdatedAt: number | null | undefined,
  ): Promise<void> {
    let entry: ArchiveEntry | undefined;
    try {
      entry = (await loadArchives())[sessionId];
    } catch {
      return;
    }
    const seedable = shouldSeedArchive({
      entry,
      rowUpdatedAt,
      behind: get().archiveBehind[sessionId] === true,
      archiveHostId: entry?.hostId,
      currentHostId: get().host?.hostId,
    });
    if (!seedable) return;
    // 在线快路径不要读「正在输出」旁路：实时流本身会在当前页显示那段文字，
    // 合成事件再铺进来会和实时流重复。
    const loaded = await readArchive(sessionId, { includeLive: false }).catch(() => null);
    if (loaded === null || loaded.events.length === 0) return;
    if (client !== active || generation !== sessionGeneration) return;
    const seeded = loaded.events;
    set((state) => {
      // 换了一条对话，或者宿主的快照已经先到了（快路径）：以宿主为准，不用再垫。
      if (state.current.sessionId !== sessionId || state.current.loading !== true) return {};
      if (state.current.events.length >= seeded.length) return {};
      const events = mergeEventLists(state.current.events, seeded);
      return {
        current: {
          ...state.current,
          events,
          pendingUser: filterPendingByEvents(state.current.pendingUser, events),
        },
      };
    });
  }

  /**
   * Start watching for a silent stream once a client is attached.
   *
   * The timer itself always runs; polling only begins after STREAM_SILENT_MS of
   * silence, so a working stream costs one comparison every 2.5 s.
   */
  function startStreamWatch(): void {
    if (streamWatch !== undefined) return;
    streamWatch = setInterval(() => {
      const state = get();
      if (state.connection.status !== 'connected' || activeToken === null || state.current.sessionId === undefined) {
        stopPolling();
        return;
      }
      if (liveFrames > 0 || Date.now() - sessionOpenedAt < STREAM_SILENT_MS) {
        stopPolling();
        return;
      }
      if (pollTimer !== undefined) return;
      pollTick = 0;
      pollTimer = setInterval(() => void pollSessionOnce(), POLL_INTERVAL_MS);
      // A long-lived timer must not keep a host process alive (see startOriginWatch).
      (pollTimer as unknown as { unref?: () => void }).unref?.();
    }, STREAM_WATCH_MS);
    (streamWatch as unknown as { unref?: () => void }).unref?.();
  }

  /**
   * Load the transcript from /history when the snapshot never arrived.
   *
   * The grace period keeps a working stream from paying for a second request:
   * on a LAN the snapshot lands in tens of milliseconds.
   */
  async function fillFromHistory(active: RemoteClient, sessionId: string, graceMs: number): Promise<void> {
    if (get().current.loading !== true) return;
    await new Promise<void>((resolve) => setTimeout(resolve, graceMs));
    if (client !== active || get().current.sessionId !== sessionId || get().current.loading !== true) return;
    let page: HistoryPage | undefined;
    try {
      page = await active.history(sessionId, { maxMessages: INITIAL_PAGE_MESSAGES });
    } catch {
      return;
    }
    if (page === undefined || client !== active || get().current.sessionId !== sessionId) return;
    applyHistoryTail(sessionId, page);
  }

  function detachClient(): void {
    stopOriginWatch();
    stopStreamWatch();
    stopArchiveTimers();
    archiveLiveSubEpoch += 1;
    if (client !== null) {
      for (const sessionId of [...archiveLiveSubs]) {
        void client.closeSession(sessionId).catch(() => undefined);
      }
    }
    archiveLiveSubs.clear();
    archiveLiveSubInFlight.clear();
    // 旁路文件留着：离线回放还能看到已经输出的那段；之后重连时 snapshot
    // 会给出权威 baseline，或用最终事件把它清掉。
    forgetAllArchiveLive({ clearFile: false });
    if (assistantTimer !== undefined) {
      clearTimeout(assistantTimer);
      assistantTimer = undefined;
    }
    assistantFrames = [];
    for (const unsubscribe of unsubscribers) {
      try {
        unsubscribe();
      } catch {
        // Ignore: the client is going away anyway.
      }
    }
    unsubscribers = [];
    streamOpened = false;
    sessionSubscriptionLive = false;
    streamLive = false;
    streamFailures = 0;
    if (client) {
      client.disconnect();
      client = null;
    }
    clientHostId = undefined;
  }

  function requireClient(): RemoteClient {
    if (!client) throw new ApiError(0, 'unauthorized', '尚未连接 Host');
    return client;
  }

  function setConnectionError(message: string): void {
    set((state) => ({
      connection: { ...state.connection, status: 'error', error: message },
      // 连接都没了，「刷新会话列表失败」这条单独的记录就没有意义了：它不会自己
      // 消失（以前只能被下一次成功刷新清掉），只会让列表页同时挂两条红条。
      sessionsError: undefined,
    }));
  }

  /**
   * Opens a client on the first origin that answers. The race has already
   * ordered the candidates, so the loop only matters when the winner became
   * unreachable in between (the host restarting, Tailscale re-keying): the next
   * candidate then gets one try instead of the whole screen failing.
   */
  /**
   * Deadline for the whole "can I reach the host" phase of a launch.
   *
   * Each health check alone allows 30 s with one retry, and a stored pairing has
   * two addresses, so a switched-off PC used to hold the splash screen for up to
   * two minutes. Eight seconds is enough for a LAN answer or a warm Tailscale
   * path; anything slower falls through to the offline cache (see restore()).
   */
  const RESTORE_DEADLINE_MS = 8000;

  /** Per-attempt HTTP budget while probing a stored address at launch. */
  const PROBE_TIMEOUT_MS = 4000;

  /** Messages one 「加载更早的消息」 tap brings back, counted as before. */
  const OLDER_PAGE_MESSAGES = 200;
  /** The transcript a session opens with — the same budget as one 「加载更早」 tap. */
  const INITIAL_PAGE_MESSAGES = 200;
  /**
   * How many of them ride in one request.
   *
   * Deliberately small: a chunk that fails leaves the ones before it on screen,
   * and a 50-message page (~700 KB) survives an unstable link where one big page
   * does not. The plugin caps a page at ~100 records anyway, and it now trims its
   * answer to the budget, so four of these land on ~200 messages instead of the
   * 395 a single oversized request used to bring back.
   */
  const OLDER_CHUNK_MESSAGES = 50;
  /**
   * Upper bound on requests per tap.
   *
   * The loop below stops when it has OLDER_PAGE_MESSAGES messages, so this only
   * catches a host that keeps answering with pages that carry no messages at all.
   */
  const OLDER_MAX_REQUESTS = 8;

  async function openClient(
    token: string,
    origins: string[],
    deviceId: string | undefined = activeDeviceId,
  ): Promise<{ client: RemoteClient; baseUrl: string; health: Health }> {
    let lastError: unknown = null;
    for (const baseUrl of uniqueOrigins(origins)) {
      const candidate = new RemoteClient({
        baseUrl,
        token,
        ...(deviceId === undefined ? {} : { deviceId }),
        origins,
        timeoutMs: PROBE_TIMEOUT_MS,
        retryDelayMs: 300,
      });
      try {
        const health = await candidate.health();
        return { client: candidate, baseUrl, health };
      } catch (error) {
        lastError = error;
        candidate.disconnect();
        // A rejected token is rejected by every address of the same host.
        if (isApiError(error) && error.status === 401) break;
      }
    }
    throw lastError ?? new ApiError(0, 'network', '连不上 Host');
  }

  function assertProtocol(health: Health): void {
    if (typeof health.protocol === 'number' && health.protocol !== PROTOCOL_VERSION) {
      throw new ApiError(0, 'protocol-unsupported', 'Host 协议版本不兼容（' + health.protocol + '）');
    }
  }

  /**
   * 新版 App 只走端到端加密（/v1/e2e）；电脑端插件没有 e2e 能力（< 0.3.42）
   * 时直接报错让用户升级插件，不降级到明文。
   */
  function assertE2E(host: HostInfo): void {
    if (host.capabilities?.e2e === true) return;
    throw new ApiError(0, 'upgrade-required', '电脑端插件太旧，请更新到 0.3.42 以上（需要端到端加密）');
  }

  /** The address kept as the fallback: the best known origin that is not `current`. */
  function fallbackOrigin(known: (string | null | undefined)[], current: string): string | undefined {
    const candidates = uniqueOrigins(known).filter((item) => item.toLowerCase() !== current.toLowerCase());
    if (candidates.length === 0) return undefined;
    const prefs = get().linePrefs;
    if (isDefaultLinePrefs(prefs)) return candidates[0];
    // 自定义顺序：备用地址也按用户排的顺序挑（不用排在外面的）。
    const rank = (url: string): number => {
      const kind = lineKindOfOrigin(classifyOrigin(url));
      const index = prefs.order.indexOf(kind);
      return index === -1 ? prefs.order.length + 1 : index;
    };
    return [...candidates].sort((left, right) => rank(left) - rank(right))[0];
  }

  /**
   * 按用户设置的线路顺序选一条能用的地址。
   *
   * 默认顺序直接用内置的并行竞速（最快最稳）；只有用户改过顺序/关掉某条时才走
   * `raceByPrefs` 的分线路串行——并行竞速会在「最好的一类」应答后提前收工，
   * 表达不了任意顺序。
   */
  async function chooseOrigin(candidates: string[]): Promise<OriginChoice | null> {
    const prefs = get().linePrefs;
    if (isDefaultLinePrefs(prefs)) return raceOrigins(candidates);
    return raceByPrefs(candidates, prefs, (list, options) => raceOrigins(list, options), {
      classify: classifyOrigin,
    });
  }

  function metaFromHost(record: HostRecord): StoredConnectionMeta {
    return {
      baseUrl: record.baseUrl,
      ...(record.altBaseUrl === undefined ? {} : { altBaseUrl: record.altBaseUrl }),
      origins: record.origins,
      deviceId: record.deviceId,
      deviceName: record.deviceName,
      ...(record.hostId === undefined ? {} : { hostId: record.hostId }),
      ...(record.name.length === 0 ? {} : { hostName: record.name }),
    };
  }

  /**
   * 进入某台电脑的作用域：断开旧 client、清空界面上的上一台数据，再铺这台自己的。
   *
   * 手动切换、restore 选定目标都走这里。2026-12-23 的「反复横跳 / 设置串台」根因
   * 就是切换目标失败后旧 client 还挂着，界面作用域和实际连接不是同一台。
   */
  async function enterHost(id: string): Promise<void> {
    const epoch = ++hostSwitchEpoch;
    sessionGeneration += 1;
    activeToken = null;
    resetOriginRace();
    flushAssistantFrames();
    const sessionId = get().current.sessionId;
    const active = client;
    if (active && sessionId) {
      try {
        await active.closeSession(sessionId);
      } catch {
        // 换电脑前尽力关掉旧订阅。
      }
    }
    if (hostSwitchEpoch !== epoch) return;
    detachClient();
    // 先把上一台的内存快照存好，再清界面。
    resetArchiveHostState();
    set({
      connection: { status: 'idle' },
      sessions: [],
      workspaces: undefined,
      sessionsLoading: false,
      sessionsError: undefined,
      current: createEmptyCurrent(),
      approvals: [],
      questions: [],
      models: undefined,
      host: undefined,
      devices: [],
      panel: undefined,
      link: undefined,
      account: undefined,
      offlineSince: undefined,
      hostChooser: undefined,
    });
    activeHostId = id;
    activeDeviceId = undefined;
    setActiveHostKey(id);
    // 用户选过 / 自动选过哪台，就固定住这台（除非用户再手动换）。
    void saveActiveHostId(id);
    const [records, defaultId] = await Promise.all([loadHosts(), loadDefaultHostId()]);
    if (hostSwitchEpoch !== epoch) return;
    set({
      hosts: summarizeHosts(records, {
        online: hostOnlineMap(),
        defaultHostId: defaultId,
        activeHostId: id,
      }),
    });
    await activateHostScope(id);
    if (hostSwitchEpoch !== epoch) return;
  }

  /**
   * 探测一台电脑是否在线：先按已知地址挑出最快的一条，再读一次 /v1/health
   * 拿它当前的 hostId（地址可能变过）。
   *
   * 注意 health 里的 `name` 是插件自己的名字（固定 "dsh-remote"），不是电脑名，
   * 不能拿来覆盖注册表里的名字 —— 电脑名只在 /v1/host 里。
   */
  async function probeHost(record: HostRecord): Promise<{ record: HostRecord; online: boolean }> {
    const known = mergeOrigins([record.baseUrl, record.altBaseUrl], record.origins);
    const choice = await chooseOrigin(known);
    if (choice === null) return { record, online: false };
    try {
      const probe = new RemoteClient({ baseUrl: choice.origin, token: '' });
      const health = await probe.health();
      const hostId = typeof health.hostId === 'string' && health.hostId.length > 0 ? health.hostId : record.hostId;
      return {
        record: {
          ...record,
          ...(hostId === undefined ? {} : { hostId }),
          baseUrl: choice.origin,
          origins: uniqueOrigins([choice.origin, ...known]),
        },
        online: true,
      };
    } catch {
      return { record, online: false };
    }
  }

  /** 连接成功后把当前电脑写回注册表（地址、名字、令牌、上次连接时间）。 */
  async function rememberActiveHost(
    host: HostInfo,
    meta: StoredConnectionMeta,
    token: string,
    baseUrl: string,
    origins: string[],
  ): Promise<void> {
    const hostId = host.hostId ?? meta.hostId;
    const id = hostRecordId(hostId, baseUrl);
    const previous = activeHostId;
    // 旧版按地址记的电脑（没有 hostId）连上后 id 会升级成 hostId。只有
    // 「上一条记录就是这台、且地址对得上」才算升级；连到另一台电脑不是。
    const before = await loadHosts();
    const previousRecord = previous === undefined ? undefined : before.find((item) => item.id === previous);
    const sameOrigin = (value: string): boolean =>
      value.trim().replace(/\/+$/, '').toLowerCase() === baseUrl.trim().replace(/\/+$/, '').toLowerCase();
    const upgradedFrom = previous !== undefined && previous !== id && previousRecord !== undefined &&
      previousRecord.hostId === undefined && hostId !== undefined &&
      [previousRecord.baseUrl, ...(previousRecord.origins ?? [])].some(sameOrigin)
      ? previous
      : undefined;
    activeHostId = id;
    // 这个 client 属于这台电脑：后续 resume / 刷新只认它。
    clientHostId = id;
    // 一旦连上（自动选中或手动选中）就固定住：下次启动 / 断线重试都先打开它。
    void saveActiveHostId(id);
    const alt = fallbackOrigin(origins, baseUrl);
    const records = await upsertHost({
      id,
      ...(hostId === undefined ? {} : { hostId }),
      name: host.name ?? meta.hostName ?? '',
      baseUrl,
      ...(alt === undefined ? {} : { altBaseUrl: alt }),
      origins,
      deviceId: meta.deviceId,
      deviceName: meta.deviceName,
      lastConnectedAt: Date.now(),
    });
    await saveHostToken(id, token);
    // 旧记录按地址记、这次升级成 hostId 时，upsertHost 已经把它并掉了：旧 key
    // 下的令牌顺手清掉。切到另一台电脑时旧记录还在，令牌必须保留。
    if (previous !== undefined && previous !== id && !records.some((item) => item.id === previous)) {
      await clearHostToken(previous);
    }
    const defaultId = await loadDefaultHostId();
    const online: Record<string, boolean> = {};
    for (const row of get().hosts) online[row.id] = row.online;
    online[id] = true;
    set({ hosts: summarizeHosts(records, { online, defaultHostId: defaultId, activeHostId: id }) });
    if (upgradedFrom !== undefined) await migrateHostScopedData(upgradedFrom, id);
    // 这台电脑自己的下载设置 / 离线档案：换电脑或升级 id 后立刻按新作用域加载。
    await activateHostScope(id);
    void refreshArchiveUsageNow();
  }

  function hostOnlineMap(): Record<string, boolean> {
    const online: Record<string, boolean> = {};
    for (const row of get().hosts) online[row.id] = row.online;
    return online;
  }

  async function refreshHostSummaries(online?: Record<string, boolean>): Promise<void> {
    const [records, defaultId] = await Promise.all([loadHosts(), loadDefaultHostId()]);
    set({
      hosts: summarizeHosts(records, {
        online: online ?? hostOnlineMap(),
        defaultHostId: defaultId,
        activeHostId,
      }),
    });
  }

  /**
   * 用一份单电脑元数据 + 令牌打开连接（restore / 切换电脑共用）。
   * 成功返回 true；失败时尽量加载离线快照并设置错误。
   */
  async function openStoredHost(
    meta: StoredConnectionMeta,
    token: string,
    expectedHostId?: string,
  ): Promise<boolean> {
    const expected = expectedHostId ?? activeHostId;
    // 已经在路上的 restore 发现用户又换了电脑：这次直接作废，别把新电脑的 client 摘掉。
    if (expected !== undefined && activeHostId !== expected) return false;
    // 旧 client 不管是不是同一台都先断掉：它重连时的回调可能还在写旧电脑的数据。
    if (client !== null) detachClient();
    void saveDeviceId(meta.deviceId);
    const known = mergeOrigins([meta.baseUrl, meta.altBaseUrl], meta.origins ?? []);
    const choice = await chooseOrigin(known);
    if (expected !== undefined && activeHostId !== expected) return false;
    const order = originsFromChoice(known, choice);
    set((state) => ({
      sessionsLoading: state.sessions.length === 0,
      connection: {
        ...state.connection,
        status: 'connecting',
        baseUrl: order[0] ?? meta.baseUrl,
        altBaseUrl: fallbackOrigin(known, order[0] ?? meta.baseUrl),
        origins: known,
        deviceName: meta.deviceName,
        error: undefined,
      },
    }));
    activeToken = token;
    activeDeviceId = meta.deviceId;
    let next: RemoteClient | null = null;
    try {
      const opened = await withDeadline(openClient(token, order), RESTORE_DEADLINE_MS, '电脑没有响应');
      next = opened.client;
      if (expected !== undefined && activeHostId !== expected) {
        next.disconnect();
        return false;
      }
      assertProtocol(opened.health);
      const host = await next.host();
      assertE2E(host);
      if (expected !== undefined && activeHostId !== expected) {
        next.disconnect();
        return false;
      }
      attachClient(next);
      next.connectEvents();
      const confirmed = choice?.attempts.filter((attempt) => attempt.ok).map((attempt) => attempt.origin) ?? [];
      const all = pruneOrigins({
        baseUrl: opened.baseUrl,
        advertised: [host.tailscaleUrl, host.publicUrl, ...(host.lanUrls ?? [])],
        confirmed,
        previous: meta.origins,
      });
      const alt = fallbackOrigin(all, opened.baseUrl);
      const originMs = choice !== null && choice.origin === opened.baseUrl ? choice.ms : undefined;
      set((state) => ({
        connection: {
          ...state.connection,
          status: 'connected',
          baseUrl: opened.baseUrl,
          altBaseUrl: alt,
          origins: all,
          ...(originMs === undefined ? {} : { originMs }),
          deviceName: meta.deviceName,
          host,
          error: undefined,
          needsPairing: false,
        },
        host,
        devices: host.devices ?? [],
      }));
      void saveConnectionMeta({
        ...meta,
        baseUrl: opened.baseUrl,
        ...(alt === undefined ? {} : { altBaseUrl: alt }),
        origins: all,
        hostId: host.hostId ?? meta.hostId,
        hostName: host.name ?? meta.hostName,
      });
      await rememberActiveHost(host, meta, token, opened.baseUrl, all);
      void get().actions.refreshSessions();
      void get().actions.refreshLink();
      return true;
    } catch (error) {
      const failure = error instanceof DeadlineError ? new ApiError(0, 'timeout', error.message) : error;
      next?.disconnect();
      if (client === next) detachClient();
      // 连接期间用户又换了电脑：这次失败属于上一台，不能把错误/快照写到新电脑上。
      if (expected !== undefined && activeHostId !== expected) return false;
      if (isApiError(failure) && (failure.status === 401 || failure.status === 403)) {
        activeToken = null;
        await clearToken();
        if (activeHostId !== undefined) await clearHostToken(activeHostId);
        const message = failure.code === 'repair-required' ? '电脑端已升级加密，请重新配对' : '认证已失效，请重新配对';
        set((state) => ({ connection: { ...state.connection, status: 'error', needsPairing: true, error: message }, sessionsLoading: false }));
        return false;
      }
      const snapshot = await loadOfflineSnapshot(activeHostId);
      if (snapshot !== null) {
        set({
          ...(snapshot.host === undefined ? {} : { host: snapshot.host }),
          sessions: snapshot.sessions,
          ...(snapshot.workspaces === undefined ? {} : { workspaces: snapshot.workspaces }),
          offlineSince: snapshot.savedAt,
        });
      }
      setConnectionError(describeError(failure));
      set({ sessionsLoading: false });
      return false;
    }
  }

  /**
   * 把宿主自报的地址并进已知 origins。
   *
   * 为什么重要：搬家 / 换路由之后电脑的局域网地址变了，但手机还记着旧的。
   * 宿主每次 `/v1/host` 都带上当前的 `lanUrls`，所以只要手机能从任意一条路
   * （公网 / Tailscale）连上并读一次 host，新局域网地址就自动学到 —— 不用重新配对。
   *
   * 同时**清掉过期地址**：只留「正在用的 + 刚探测通的 + 宿主当前自报的」，
   * 否则搬几次家之后列表里会攒着旧局域网的 192.168.10.x 和被换掉的临时域名。
   */
  function learnHostOrigins(host: HostInfo | undefined, confirmed: (string | null | undefined)[] = []): void {
    if (host === undefined) return;
    const state = get();
    const baseUrl = state.connection.baseUrl ?? '';
    const merged = pruneOrigins({
      baseUrl,
      advertised: [host.tailscaleUrl, host.publicUrl, ...(host.lanUrls ?? [])],
      confirmed,
      previous: state.connection.origins,
    });
    const alt = fallbackOrigin(merged, baseUrl);
    const unchanged =
      merged.length === (state.connection.origins?.length ?? 0) &&
      (alt ?? '') === (state.connection.altBaseUrl ?? '');
    if (unchanged) return;
    set((current) => ({
      connection: {
        ...current.connection,
        origins: merged,
        ...(alt === undefined ? {} : { altBaseUrl: alt }),
      },
    }));
    void (async () => {
      const meta = await loadConnectionMeta();
      if (!meta) return;
      await saveConnectionMeta({
        ...meta,
        origins: merged,
        ...(alt === undefined ? {} : { altBaseUrl: alt }),
      });
    })();
  }

  /**
   * Every address this host is known at: the ones remembered from earlier runs
   * plus whatever the host just advertised about itself.
   */
  function knownOrigins(
    connection: Pick<ConnectionState, 'baseUrl' | 'altBaseUrl' | 'origins'>,
    learned: (string | null | undefined)[] = [],
  ): string[] {
    return mergeOrigins([connection.baseUrl, connection.altBaseUrl, ...(connection.origins ?? [])], learned);
  }

  /** Resolves true once the client's event stream opens (or the deadline passes). */
  function waitForStreamOpen(target: RemoteClient, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let done = false;
      const settle = (value: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        off();
        resolve(value);
      };
      const timer = setTimeout(() => settle(false), timeoutMs);
      const off = target.on('open', () => settle(true));
    });
  }

  /**
   * Moves the link to another address of the same host and re-opens the open
   * session on it. Returns false when the new address does not answer, in which
   * case the existing link is left untouched.
   */
  async function switchOrigin(target: string, token: string): Promise<boolean> {
    let opened: { client: RemoteClient; baseUrl: string; health: Health };
    try {
      opened = await openClient(token, uniqueOrigins([target, ...knownOrigins(get().connection)]));
      assertProtocol(opened.health);
    } catch {
      return false;
    }
    const sessionId = get().current.sessionId;
    const previous = get().connection;
    attachClient(opened.client);
    clientHostId = activeHostId;
    activeToken = token;
    opened.client.connectEvents();
    // 新地址 + 切换前正在用的那条（刚证明过能通）；宿主自报的地址照旧合并进来，
    // 旧局域网 / 临时隧道照旧丢掉（Tailscale 作为备选保留）。
    const host = get().host;
    const all = pruneOrigins({
      baseUrl: opened.baseUrl,
      advertised: [host?.tailscaleUrl, host?.publicUrl, ...(host?.lanUrls ?? [])],
      confirmed: [previous.baseUrl],
      previous: previous.origins,
    });
    const alt = fallbackOrigin(all, opened.baseUrl);
    set((state) => ({
      connection: {
        ...state.connection,
        status: 'connecting',
        baseUrl: opened.baseUrl,
        altBaseUrl: alt,
        origins: all,
        error: undefined,
      },
    }));
    const meta = await loadConnectionMeta();
    if (meta) {
      await saveConnectionMeta({
        ...meta,
        baseUrl: opened.baseUrl,
        ...(alt === undefined ? {} : { altBaseUrl: alt }),
        origins: all,
      });
    }
    // The follow subscription died with the old socket: re-open it once the new
    // stream is up, or the transcript would freeze while the host keeps running.
    // A fast LAN socket may already be open, in which case there is nothing to wait for.
    if (sessionId && (streamLive || await waitForStreamOpen(opened.client, 2000))) {
      await reopenAfterReconnect(sessionId);
    }
    void get().actions.refreshLink();
    return true;
  }

  /** Banner text after two failed reconnects (one drop is not worth a banner). */
  const STREAM_UNSTABLE = '实时连接不稳定';
  /** Human message for an SSE error frame or a transport drop. */
  function describeStreamError(payload: SseErrorPayload): string {
    if (payload?.code === 'stream-dropped') return STREAM_UNSTABLE;
    const message = typeof payload?.message === 'string' ? payload.message.trim() : '';
    if (message) return message;
    return payload?.code ? describeError(new ApiError(0, payload.code)) : '实时连接已断开';
  }

  /**
   * A request just succeeded, so the host is reachable: drop a stale banner.
   * The status only returns to "connected" when the SSE socket is delivering;
   * otherwise the banner keeps saying the live link is down (which is true).
   */
  function markLinkHealthy(): void {
    set((state) => {
      const connection = state.connection;
      const stale = connection.error !== undefined;
      if (!streamLive) return stale ? { connection: { ...connection, error: undefined } } : {};
      if (!stale && connection.status === 'connected') return {};
      return { connection: { ...connection, status: 'connected', error: undefined } };
    });
  }

  /**
   * Re-open the current session after an SSE reconnect. The transcript is left
   * untouched: the snapshot that follows is merged into it, so returning from
   * the background never flashes a skeleton or drops scrolled-in history.
   */
  async function reopenAfterReconnect(sessionId: string): Promise<void> {
    const active = client;
    if (!active) return;
    try {
      await active.openSession(sessionId);
      if (client !== active || get().current.sessionId !== sessionId) return;
      sessionSubscriptionLive = true;
      markSessionOpened();
      // A prompt asked while the stream was down has no live frame to replay.
      await get().actions.refreshPrompts();
      // Same buffering-proxy fallback as openSession(): a reconnect on a tunnel
      // must not leave the transcript frozen at whatever was on screen.
      void fillFromHistory(active, sessionId, 1200);
    } catch (error) {
      sessionSubscriptionLive = false;
      set((state) => state.current.sessionId !== sessionId || client !== active ? {} : ({
        current: { ...state.current, error: describeError(error) },
      }));
    }
  }

  /**
   * Session whose transcript has already been topped up by `applySnapshot`.
   * Cleared whenever a session is opened, so each visit gets exactly one attempt.
   */
  let autoFillSessionId: string | undefined;

  function applySnapshot(snapshot: SnapshotPayload): SessionEvent[] {
    if (!snapshot || typeof snapshot.sessionId !== 'string') return [];
    const records = replaceEvents(snapshot.records);    const title = titleFromProjections(snapshot.projections);
    const model = modelFromProjections(snapshot.projections);
    // Whole-session usage comes with the snapshot; later messages are added on
    // top of this baseline (lib/session-usage), so no extra request is needed.
    const usageTotals = readTokenUsage(snapshot.projections?.values?.tokenUsage);
    const contextUsage = readContextUsage(snapshot.projections?.values?.contextPressure);
    const asOfSeq = typeof snapshot.projections?.asOfSeq === 'number' ? snapshot.projections.asOfSeq : undefined;
    set((state) => {
      if (state.current.sessionId !== snapshot.sessionId) return {};
      // A reconnect snapshot is a window (protocol 3.6), not the whole
      // conversation: merge instead of replacing so history the reader already
      // scrolled in survives. Snapshot records win on a seq clash.
      const events = mergeEventLists(records, state.current.events);
      const cwd = events.reduce<string | undefined>((value, event) => cwdFromEvent(event) ?? value, snapshot.header?.cwd);
      return {
        sessions: state.sessions.map((row) => row.sessionId === snapshot.sessionId ? {
          ...row, ...(title === undefined ? {} : { title }), ...(model === undefined ? {} : { model }),
          ...(cwd === undefined ? {} : { cwd }),
        } : row),
        current: {
          ...state.current,
          events,
          todos: snapshot.projections?.values?.todos,
          teamTasks: teamTasksFromProjection(snapshot.projections?.values?.agentTeam),
          teamEnabled: teamEnabledFromProjection(snapshot.projections?.values?.agentTeam) ?? state.current.teamEnabled,
          loading: false,
          error: undefined,
          streaming: streamingFromSnapshot(snapshot.assistantStream),
          hasMore: snapshot.hasMore === true,
          cursor: historyBoundary(events, snapshot.cursor),
          title: title ?? state.current.title,
          model: model ?? state.current.model,
          cwd: cwd ?? state.current.cwd,
          pendingUser: filterPendingByEvents(state.current.pendingUser, events),
          ...(usageTotals === undefined
            ? {}
            : { usageBase: { ...(asOfSeq === undefined ? {} : { asOfSeq }), totals: usageTotals } }),
          ...(contextUsage === undefined ? {} : { contextUsage }),
        },
      };
    });

    // The opening snapshot is only the tail of the conversation: measured against
    // the real host, a 200-message open request still came back with 8 messages
    // (the last turn). So the first screenful is built here — the same paging one
    // 「加载更早」 tap does, run once in the background — instead of trusting the
    // page size on `open`.
    const loaded = countMessageEvents(get().current.events);
    const state = get().current;
    // One attempt per opened session, and never after a failure: without this a
    // host that answers /history with an error (or a reconnect loop) turned the
    // fill into an endless retry storm — the phone froze at dozens of 500s.
    if (
      state.sessionId === snapshot.sessionId &&
      autoFillSessionId !== snapshot.sessionId &&
      state.error === undefined &&
      loaded < INITIAL_PAGE_MESSAGES &&
      state.hasMore !== false &&
      !state.loading
    ) {
      autoFillSessionId = snapshot.sessionId;
      void get().actions.loadOlderHistory();
    }
    // 调用方还要把这些记录追进离线档案（当前会话和后台订阅都可能带来新事件）。
    return records;
  }

  function applySessionEvent(payload: SessionEventPayload): void {
    const event = payload?.event;
    if (!event || typeof event.type !== 'string') return;
    // Deltas buffered behind a session event must land first so the final
    // assistant/message never races ahead of text that belongs before it.
    flushAssistantFrames();
    const isCurrent = get().current.sessionId === payload.sessionId;
    const landedId = event.type === 'user/message' ? landedUserId(event) : undefined;
    set((state) => {
      const sessions = applySessionEventToRows(state.sessions, payload.sessionId, event);
      if (state.current.sessionId !== payload.sessionId) return { sessions };
      const runningHint = runningFromEvent(event);
      const nextRunning = runningHint === undefined ? state.current.running : runningHint;
      const pendingUser =
        event.type === 'user/message'
          ? removeConfirmedPending(state.current.pendingUser, event)
          : state.current.pendingUser;
      const events = appendEvent(state.current.events, event);
      // 队列以宿主的事件为准（0.4.66）：`agent/inbox/spliced` 就是 inbox 的每一次
      // 变化——消息被插进这一轮时宿主发「removedCount: 1」，那一行必须当场消失，
      // 不能再等到 turn/end 重读 REST（用户 2026-12-10 两次说「还显示待插入」）。
      const spliced =
        event.type === 'agent/inbox/spliced' ? spliceQueueItems(state.current.queue, event.data) : undefined;
      if (spliced !== undefined) {
        // 宿主已经摘掉的项记下来：REST 队列可能还没更新，别让它们复活。
        const alive = new Set(spliced.map((item) => item.itemId));
        for (const item of state.current.queue) {
          if (!alive.has(item.itemId)) inboxConsumed.add(item.itemId);
        }
      }
      // A steered row stays 「待插入」 until the host injects it; the
      // user/message carries the same message id, so the strip clears at
      // the same moment the bubble appears.
      const queue = spliced ?? dropQueueItem(state.current.queue, landedId);
      const touchesQueue = event.type === 'user/message' || event.type === 'agent/inbox/spliced';
      return {
        sessions,
        current: {
          ...state.current,
          events,
          queue,
          // 注入 <-> inbox 摘除之间的空窗：消息已经在对话里，宿主那边还挂着。
          // 这时候要显示「已插入」，不能继续假装在等（用户 2026-12-10）。
          queueInserted: touchesQueue
            ? insertedQueueItems(queue, landedUsers(events), state.current.queueInserted)
            : state.current.queueInserted,
          teamTasks: event.type === "team/task" ? mergeTeamTask(state.current.teamTasks, event.data) : state.current.teamTasks,
          teamEnabled: event.type === "team/mode" ? (event.data as { enabled?: unknown } | null | undefined)?.enabled === true : state.current.teamEnabled,
          todos: event.type === "todo/write" ? event.data : event.type === "turn/start" ? undefined : state.current.todos,
          streaming: event.type === 'assistant/message' ? emptyStreaming() : state.current.streaming,
          pendingUser,
          title: titleFromEvent(event) ?? state.current.title,
          model: modelFromEvent(event) ?? state.current.model,
          cwd: cwdFromEvent(event) ?? state.current.cwd,
          running: nextRunning,
        },
      };
    });
    // A finished turn moves the queue; a landing user message is exactly what a
    // steered row waited for. Re-read in both cases; a failure stays silent.
    // Background archive subscriptions also deliver events for other sessions;
    // those must not trigger the open session's queue/context reads.
    if (isCurrent && (event.type === 'turn/end' || event.type === 'user/message')) void get().actions.refreshQueue();
    if (isCurrent && event.type === 'turn/end') void get().actions.refreshContextUsage(payload.sessionId);
  }

  function applyAssistant(payload: AssistantPayload): void {
    const frame = payload?.frame;
    if (!frame || typeof frame.type !== 'string' || typeof payload?.sessionId !== 'string') return;
    assistantFrames.push({ sessionId: payload.sessionId, frame });
    if (assistantTimer === undefined) {
      assistantTimer = setTimeout(() => {
        assistantTimer = undefined;
        flushAssistantFrames();
      }, 50);
    }
  }

  function applySessionState(payload: SessionStatePayload): void {
    const next = payload?.state;
    if (!next || typeof next !== 'object') return;
    flushAssistantFrames();
    set((state) => {
      if (state.current.sessionId !== payload.sessionId) return {};
      const running = typeof next.running === 'boolean' ? next.running : state.current.running;
      // turn/start and turn/end frames carry the queue in the same shape.
      // 队列整份换掉时，「已插入」标记跟着收敛（宿主摘掉的行标记作废）。
      const queue = Array.isArray(next.queue)
        ? readQueueItems(next.queue).filter((item) => !inboxConsumed.has(item.itemId))
        : undefined;
      return {
        current: {
          ...state.current,
          running,
          active: typeof next.active === 'boolean' ? next.active : state.current.active,
          ...(queue === undefined ? {} : { queue }),
          ...(queue === undefined
            ? {}
            : { queueInserted: insertedQueueItems(queue, landedUsers(state.current.events), state.current.queueInserted) }),
          // A finished turn must not leave a spinner behind.
          streaming: running ? state.current.streaming : { ...state.current.streaming, active: false },
        },
      };
    });
  }

  function applyStatusFrame(payload: SessionStatusPayload): void {
    if (!payload || typeof payload.sessionId !== 'string') return;
    set((state) => ({
      sessions: applySessionStatus(state.sessions, payload),
      current:
        state.current.sessionId === payload.sessionId
          ? { ...state.current,
              running: typeof payload.running === 'boolean' ? payload.running : state.current.running,
              active: typeof payload.active === 'boolean' ? payload.active : state.current.active }
          : state.current,
    }));
  }

  function stageApproval(approval: Approval): void {
    set((state) => {
      if (!approval || typeof approval.id !== 'string') return {};
      const approvals = mergeApproval(state.approvals, approval);
      const matchesCurrent =
        Boolean(state.current.sessionId) &&
        (!approval.sessionId || approval.sessionId === state.current.sessionId);
      return {
        approvals,
        current: matchesCurrent
          ? { ...state.current, pendingApprovals: mergeApproval(state.current.pendingApprovals, approval) }
          : state.current,
      };
    });
  }

  function resolveApprovalById(id: string): void {
    set((state) => ({
      approvals: removeApproval(state.approvals, id),
      current: { ...state.current, pendingApprovals: removeApproval(state.current.pendingApprovals, id) },
    }));
  }

  function stageQuestion(question: Question): void {
    set((state) => {
      if (!question || typeof question.id !== 'string') return {};
      const questions = mergeQuestion(state.questions, question);
      const matchesCurrent =
        Boolean(state.current.sessionId) &&
        (!question.sessionId || question.sessionId === state.current.sessionId);
      return {
        questions,
        current: matchesCurrent
          ? { ...state.current, pendingQuestions: mergeQuestion(state.current.pendingQuestions, question) }
          : state.current,
      };
    });
  }

  function resolveQuestionById(id: string): void {
    set((state) => ({
      questions: removeQuestion(state.questions, id),
      current: { ...state.current, pendingQuestions: removeQuestion(state.current.pendingQuestions, id) },
    }));
  }

  // ---- 离线档案（下载对话）------------------------------------------------
  //
  // 为什么这段逻辑在 store 里：只有 store 持有 RemoteClient，而「一直往前翻到最早」
  // 要反复调 /history。读档案（离线回放）不走这里 —— 见 lib/use-archive.ts，
  // 回放完全不碰 current，所以断网时 store 里可以什么都没有。
  //
  // 持续模式的三条追加来源（插件的全局 SSE **不**广播未订阅会话的 session.event，
  // 只有订阅者才收得到，所以不能只等事件流）：
  //   1. 本机正订阅这条会话时收到的 session.event —— 零成本，覆盖正在读的这条；
  //   2. 全局 session.status 帧（running=false）→ 触发一次 /history 增量；
  //   3. 60 s 级的兜底轮转 + 回到前台 resume() 里的全量补齐。
  const ARCHIVE_SWEEP_MS = 15_000;
  /** 正在被整体重写（快照）的会话：这期间跳过 follow 追加，别写进要换掉的文件。 */
  const archiveWrites = new Set<string>();
  /** 正在补增量的会话，避免同一会话两个补齐撞在一起。 */
  const archiveInFlight = new Set<string>();
  const archiveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let archiveSweep: ReturnType<typeof setInterval> | undefined;
  let archiveSweepCursor = 0;
  /** 当前任务的取消标记（每次开始新任务换一个对象，旧任务读自己的）。 */
  let archiveSignal: { cancelled: boolean } = { cancelled: false };
  /** 旧档案的 hostUpdatedAt 每台电脑只在第一次 hydrate 时补。 */
  const archiveBackfilled = new Set<string>();
  /** 永久保存的线路偏好只在第一次 restore 时读。 */
  let linePrefsLoaded = false;

  /** 用户取消 / 连接被换掉：不是错误，静默收尾。 */
  class ArchiveCancelledError extends Error {}
  /** 容量放不下：已经写了能写的那部分，剩下的不写。 */
  class ArchiveFullError extends Error {
    reason: 'session-limit' | 'total-limit' | undefined;
    constructor(reason?: 'session-limit' | 'total-limit') {
      super('离线档案空间不足');
      this.reason = reason;
    }
  }

  function archiveEntry(sessionId: string): ArchiveEntry | undefined {
    return get().archives[sessionId];
  }

  function putArchive(sessionId: string, entry: ArchiveEntry, hostKey?: string): void {
    // 迟到的结果属于上一台电脑：不能写进当前电脑的界面。
    if (hostKey !== undefined && hostKey !== archiveScopeKey()) return;
    set((state) => ({ archives: { ...state.archives, [sessionId]: entry } }));
  }

  function dropArchive(sessionId: string, hostKey?: string): void {
    if (hostKey !== undefined && hostKey !== archiveScopeKey()) return;
    set((state) => {
      if (state.archives[sessionId] === undefined) return {};
      const next = { ...state.archives };
      delete next[sessionId];
      return { archives: next };
    });
  }

  /** 「208 条 · 72 KB」 */
  function archiveSizeLabel(entry: ArchiveEntry): string {
    const size = formatArchiveBytes(entry.bytes);
    return entry.events + ' 条' + (size.length > 0 ? ' · ' + size : '');
  }

  function archiveNotice(text: string): void {
    set((state) => ({ current: { ...state.current, notice: text } }));
  }

  async function hydrateArchives(hostKey?: string): Promise<void> {
    const scope = hostKey ?? activeHostId;
    // 还没确定是哪台电脑（例如旧版单电脑启动早期）：不读任何档案，免得读错。
    if (scope === undefined) return;
    try {
      let index = await loadArchives(scope);
      if (!archiveBackfilled.has(scope)) {
        // 旧档案（0.4.28 及以前）没有 hostUpdatedAt：补一次，角标才能判断新旧。
        archiveBackfilled.add(scope);
        index = await backfillArchiveHostTimes(scope);
      }
      if (activeHostId !== scope) return;
      set({ archives: { ...index } });
      // 上限调大过（或者旧版本留下的永久截断）：当场把「已截断」解除，别让它一直卡着。
      await liftAllTruncations(scope);
    } catch {
      // 索引读不到就当没有档案：回放界面会提示「这个对话没有离线档案」。
    }
    reconcileArchiveLiveFollows();
  }

  /**
   * 离开一台电脑（切换 / 断开 / 弹出选择器）：把它在内存里的档案、下载任务和
   * 设置全部丢掉。磁盘上的数据不动（按电脑各自存着），下次回到这台再读。
   */
  function resetArchiveHostState(): void {
    // 先按当前电脑把界面数据记到内存里：切回来（哪怕它不在线）还能看上次的。
    rememberHostMemory(archiveScopeKey());
    archiveSignal.cancelled = true;
    archiveSignal = { cancelled: false };
    stopArchiveTimers();
    archiveLiveSubEpoch += 1;
    if (client !== null) {
      for (const sessionId of [...archiveLiveSubs]) {
        void client.closeSession(sessionId).catch(() => undefined);
      }
    }
    archiveLiveSubs.clear();
    archiveLiveSubInFlight.clear();
    forgetAllArchiveLive({ clearFile: false });
    autoFollowInFlight.clear();
    set({
      hostScope: undefined,
      archives: {},
      archiveBehind: {},
      archiveJob: undefined,
      archiveFollowAll: false,
      archiveAutoOrphans: false,
      followProjects: {},
    });
  }

  /**
   * 「已截断」只是**当时**的判决（0.4.82）。
   *
   * 以前 `truncated: true` 写进索引就永远粘着：上限从 200 MB 调到 4 GB，那些档案还是
   * 一动不动（用户 2026-12-10：「上限 4 GB，实际下到 196.8 MB 就不继续了」）。
   * 这个函数把「现在还有余量」的截断标记清掉，返回清掉了哪些。
   */
  async function liftAllTruncations(hostKey?: string): Promise<string[]> {
    const scope = hostKey ?? archiveScopeKey();
    const limit = archiveTotalLimit(scope);
    const index = get().archives;
    const total = totalArchiveBytes(index);
    const ids: string[] = [];
    for (const [id, entry] of Object.entries(index)) {
      if (archiveTruncationLifted(entry, total, limit)) ids.push(id);
    }
    const cleared: string[] = [];
    for (const id of ids) {
      const entry = index[id];
      if (entry === undefined) continue;
      const patched = await liftArchiveTruncation(id, entry, scope);
      if (patched.truncated !== true) cleared.push(id);
    }
    return cleared;
  }

  /** 清掉这一条的截断标记（上限已经放得下了）。索引写不进去也先把界面改对。 */
  async function liftArchiveTruncation(
    sessionId: string,
    entry: ArchiveEntry,
    hostKey?: string,
  ): Promise<ArchiveEntry> {
    const scope = hostKey ?? archiveScopeKey();
    if (!archiveTruncationLifted(entry, totalArchiveBytes(get().archives), archiveTotalLimit(scope))) return entry;
    const cleared: ArchiveEntry = { ...entry, truncated: false };
    try {
      const patched = await patchArchiveEntry(sessionId, { truncated: false }, scope);
      if (patched !== null) {
        putArchive(sessionId, patched, scope);
        return patched;
      }
    } catch {
      // 索引写不进去：这一次先当没截断，下一次追加会再试。
    }
    putArchive(sessionId, cleared, scope);
    return cleared;
  }

  /**
   * 上限调大以后：解除截断，并在「持续下载」还开着时把那些档案接回持续、补一次新内容。
   *
   * 只补 `seq > lastSeq` 的部分（增量），不整段重下 —— 想补回当时被丢掉的历史，用那条
   * 对话菜单里的「重新下载完整对话」。这样调大上限的代价只是「从今往后继续存」。
   */
  async function resumeLiftedArchives(hostKey?: string): Promise<void> {
    const scope = hostKey ?? archiveScopeKey();
    const cleared = await liftAllTruncations(scope);
    if (cleared.length === 0) return;
    const followAll = archiveFollowAll(scope);
    const resumed: string[] = [];
    for (const id of cleared) {
      const row = get().sessions.find((item) => item.sessionId === id);
      const following = followAll || (row !== undefined && isProjectFollowed(sessionProjectId(row), scope));
      if (!following) continue;
      try {
        const patched = await patchArchiveEntry(id, { mode: 'follow' }, scope);
        if (patched !== null) {
          putArchive(id, patched, scope);
          resumed.push(id);
        }
      } catch {
        // 这一条失败不影响其它。
      }
    }
    archiveNotice(
      cleared.length + ' 个档案不再算截断' + (resumed.length > 0 ? '，接着补 ' + resumed.length + ' 个' : ''),
    );
    reconcileArchiveLiveFollows();
    if (resumed.length === 0) return;
    // 后台按顺序补：每条只拉新内容，不会把 UI 卡住。
    void (async () => {
      for (const id of resumed) {
        if (get().archives[id]?.mode !== 'follow') continue;
        await catchUpArchive(id).catch(() => undefined);
      }
    })();
  }

  /** 容量到顶：索引标 truncated、停止持续，并告诉用户「已截断」。 */
  async function markArchiveTruncated(
    sessionId: string,
    reason?: 'session-limit' | 'total-limit',
    hostKey?: string,
  ): Promise<void> {
    const scope = hostKey ?? activeHostId;
    try {
      const next = await patchArchiveEntry(sessionId, { truncated: true, mode: 'snapshot' }, scope);
      if (next !== null) putArchive(sessionId, next, scope);
    } catch {
      // 索引都写不进去时档案本来就停不下来；下次追加会再撞一次。
    }
    // 上限是用户自己设的，提示里必须报实际值（0.4.74 起；以前写死「200 MB」）。
    archiveNotice(
      '档案已截断：' +
        (reason === 'session-limit'
          ? '单条对话超过限制'
          : '离线档案已满（' + formatArchiveLimit(archiveTotalLimit(scope)) + '），到设置里清理或调高上限'),
    );
    forgetArchiveLive(sessionId, { hostKey: scope });
    reconcileArchiveLiveFollows();
  }

  /** 空间不足的统一提示（同样报实际上限，不再写死 200 MB）。 */
  function archiveFullNotice(error: ArchiveFullError): void {
    const scope = archiveScopeKey();
    archiveNotice(
      '离线档案空间不足：' +
        (error.reason === 'session-limit'
          ? '单条对话超过限制'
          : '已满（' + formatArchiveLimit(archiveTotalLimit(scope)) + '），到设置里清理或调高上限'),
    );
  }

  /**
   * 造一个「取图片字节」的回调（0.4.81）。
   *
   * 档案要能断网看图，就得把正文里 image 块的 `/v1/attachments/:id` 字节内联进去。
   * 这里只做三件事：挑出这一批事件真正会进档案的图 id（`archiveImageIds`）、按
   * attachmentId 去重（同一个 `cache` 贯穿一次下载）、把取不到的图当没有。
   *
   * `cache` 是「一次下载」的边界：快照翻页会对同一批事件问好几次，第二次起直接命中，
   * 不会重复下同一张图。`signal` 让用户按取消时不再继续取图。
   */
  function archiveImageResolver(
    cache: Map<string, ArchiveImageData>,
    signal?: { cancelled: boolean },
  ): ArchiveImageResolver {
    let reader: AttachmentReader | null = null;
    return async (events) => {
      if (signal?.cancelled === true) return {};
      const ids = archiveImageIds(events);
      if (ids.length === 0) return {};
      const baseUrl = get().connection.baseUrl;
      const token = getActiveToken();
      if (!baseUrl || token === null) return {};
      reader ??= attachmentReader({ baseUrl, token });
      return fetchArchiveImages(ids, reader, {
        cache,
        ...(signal === undefined ? {} : { signal }),
      });
    };
  }

  /**
   * 下载完（或刷新列表）之后，把「该持续」的档案真的转成持续（0.4.83 的 bug 修复）。
   *
   * 出事的样子：那条对话本来是持续下载，用户「清空全部 → 下载全部」以后档案被删掉、
   * 重建成**快照**，而总开关还亮着。以前只在「明确选了持续」的下载里才写 mode，
   * 于是开关说持续、实际一条都不持续 —— 用户再聊，手机上只显示「有新内容」不更新。
   *
   * 现在统一走这里：开关（全局 / 项目）开着就算持续，用户单独停过的（`followStopped`）
   * 除外；用户自己点「持续下载」时传 `force`，连「停过」也盖掉。
   * 判断本身在 archive-follow.ts 的 `shouldFollowArchive()` 里（纯函数，有测试）。
   */
  async function applyFollowIfWanted(
    sessionId: string,
    options: { projectId?: string | null; projectKey?: string | null; force?: boolean } = {},
  ): Promise<ArchiveEntry | null> {
    const scope = archiveScopeKey();
    const entry = archiveEntry(sessionId);
    if (entry === undefined) return null;
    const projectId = options.projectId ?? entry.projectId ?? null;
    // followProjects 的键是 sessionProjectId() 的形状（workspace:<id> 或 cwd 路径），
    // 而档案/行里存的 projectId 是原始 workspaceId；以前只拿后者查，
    // 项目级持续下载永远命中不了，列表刷新后快照档案一直不转 follow。
    const projectKeys = [
      options.projectKey,
      projectId,
    ].filter((value): value is string => typeof value === 'string' && value.length > 0);
    const projectFollowed = projectKeys.some((key) =>
      isProjectFollowed(key, scope) ||
      (!key.startsWith('workspace:') && isProjectFollowed('workspace:' + key, scope)));
    const wanted = shouldFollowArchive({
      followAll: archiveFollowAll(scope),
      projectFollowed,
      stopped: entry.followStopped === true,
      force: options.force === true,
    });
    if (!wanted) {
      reconcileArchiveLiveFollows();
      return entry;
    }
    if (entry.mode === 'follow' && entry.followStopped !== true) {
      reconcileArchiveLiveFollows();
      return entry;
    }
    try {
      const patched = await patchArchiveEntry(sessionId, {
        mode: 'follow',
        // 只在它确实被标过「停」的时候清标记，别给每条档案都塞一个 false。
        ...(entry.followStopped === true ? { followStopped: false } : {}),
      }, scope);
      if (patched !== null) {
        putArchive(sessionId, patched, scope);
        reconcileArchiveLiveFollows();
        return patched;
      }
    } catch {
      // 索引写不进去：下一次列表刷新/下载会再试。
    }
    reconcileArchiveLiveFollows();
    return entry;
  }

  async function appendArchiveItems(
    sessionId: string,
    items: readonly ArchiveLine[],
    hostKey?: string,
  ): Promise<void> {
    const scope = hostKey ?? activeHostId;
    const found = archiveEntry(sessionId);
    if (found === undefined || items.length === 0) return;
    // 上限调大过：先把「当时满了」的判决撤掉，否则这一批永远写不进去（0.4.82）。
    const entry = found.truncated === true ? await liftArchiveTruncation(sessionId, found, scope) : found;
    if (entry.truncated) return;
    const plan = planAppend({
      // 追加不替换任何东西：`currentBytes` 是 0，`totalBytes` 就是现在的总占用
      // → 可写余量 = 上限 − 总占用。以前传的是「本会话已有的字节」，导致总量能超上限
      // 一整份档案（0.4.74 修正：上限就是总占用的上限）。
      currentBytes: 0,
      totalBytes: totalArchiveBytes(get().archives),
      items,
      totalLimit: archiveTotalLimit(scope),
    });
    if (plan.items.length === 0) {
      await markArchiveTruncated(sessionId, plan.reason, scope);
      return;
    }
    try {
      const result = await appendArchiveEntries({ sessionId, items: plan.items }, scope);
      if (result.entry !== undefined) putArchive(sessionId, result.entry, scope);
      // 追上了一点：先清掉「有新内容」；如果还有更后面的事件，下一个 SSE 帧会再标上。
      if (result.added > 0) clearArchiveBehind(sessionId);
      if (result.truncated) await markArchiveTruncated(sessionId, result.reason, scope);
      if (result.missing === true) {
        dropArchive(sessionId, scope);
        forgetArchiveLive(sessionId, { clearFile: false });
      }
    } catch {
      // 写盘失败：lastSeq 没动，下一次补齐会重来。
    }
  }

  /**
   * 实时事件证明这条会话比档案新：角标立刻变「有新内容」。
   *
   * 只记一个 true（不记具体 seq），所以同一条会话在追平之前最多重渲染一次。
   */
  function markArchiveBehind(sessionId: string, seq: number | null | undefined): void {
    if (typeof seq !== 'number' || !Number.isFinite(seq)) return;
    const entry = get().archives[sessionId];
    if (entry === undefined || seq <= entry.lastSeq) return;
    if (get().archiveBehind[sessionId] === true) return;
    set((state) => ({ archiveBehind: { ...state.archiveBehind, [sessionId]: true } }));
  }

  function clearArchiveBehind(sessionId: string): void {
    if (get().archiveBehind[sessionId] !== true) return;
    set((state) => {
      const next = { ...state.archiveBehind };
      delete next[sessionId];
      return { archiveBehind: next };
    });
  }

  /**
   * 实时追加的串行链（0.4.81）。
   *
   * 追加现在要先去取图（网络），两个事件批次并发跑的话，后到的可能先落盘，把先到的
   * seq 当成「已经写过的旧内容」丢掉 —— 用户刚发的那张截图就没进档案。所以一条会话
   * 的追加按到达顺序排队：取图也在队里，档案顺序才和事件顺序一致。
   */
  const archiveAppendChains = new Map<string, Promise<void>>();

  function appendArchiveEvents(sessionId: string, events: readonly unknown[]): Promise<void> {
    const previous = archiveAppendChains.get(sessionId) ?? Promise.resolve();
    const run = previous.then(
      () => appendArchiveEventBatch(sessionId, events),
      () => appendArchiveEventBatch(sessionId, events),
    );
    const tail = run.then(() => undefined, () => undefined);
    archiveAppendChains.set(sessionId, tail);
    void tail.then(() => {
      // 队列空了就把键删掉，别给每条会话留一条永远的 promise。
      if (archiveAppendChains.get(sessionId) === tail) archiveAppendChains.delete(sessionId);
    });
    return run;
  }

  /* ---------------------------------------- 正在输出：旁路文件 + 后台追更订阅 */

  /** 助手已经显示出来、但 DSH 还没有写成 durable `assistant/message` 的文字。 */
  const archiveLiveStates = new Map<string, ArchiveLiveState>();
  const archiveLiveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * 由「持续下载」打开的后台订阅：只追正在跑、且不在当前页面的会话。
   *
   * 当前会话的订阅由 openSession() 负责；这里的订阅只为了让「手机没打开那条
   * 对话」时也能收到 user/message、中间输出和 assistant stream，不用等回合结束。
   */
  const archiveLiveSubs = new Set<string>();
  const archiveLiveSubInFlight = new Set<string>();
  let archiveLiveSubEpoch = 0;

  const ARCHIVE_LIVE_WRITE_MS = 350;
  const ARCHIVE_LIVE_FINAL_EVENTS = new Set(['assistant/message', 'assistant/attempt', 'turn/end', 'turn/start']);

  function archiveLiveFollowed(sessionId: string): boolean {
    const entry = get().archives[sessionId];
    return entry !== undefined && entry.mode === 'follow' && entry.truncated !== true;
  }

  function stopArchiveLiveTimer(sessionId: string): void {
    const timer = archiveLiveTimers.get(sessionId);
    if (timer === undefined) return;
    clearTimeout(timer);
    archiveLiveTimers.delete(sessionId);
  }

  /** 丢掉一条会话的旁路：内存立即清；磁盘默认异步删，重启恢复时也可以只清内存。 */
  function forgetArchiveLive(
    sessionId: string,
    options: { clearFile?: boolean; hostKey?: string } = {},
  ): void {
    stopArchiveLiveTimer(sessionId);
    archiveLiveStates.delete(sessionId);
    if (options.clearFile !== false) {
      void clearArchiveLive(sessionId, options.hostKey ?? activeHostId).catch(() => undefined);
    }
  }

  function forgetAllArchiveLive(options: { clearFile?: boolean } = {}): void {
    const scope = archiveScopeKey();
    for (const sessionId of [...archiveLiveStates.keys()]) {
      stopArchiveLiveTimer(sessionId);
    }
    for (const sessionId of [...archiveLiveTimers.keys()]) stopArchiveLiveTimer(sessionId);
    archiveLiveStates.clear();
    if (options.clearFile === false) return;
    // 盘上可能还有上一次进程留下的旁路文件，逐条删；数量不多，后台跑。
    void (async () => {
      try {
        const index = await loadArchives(scope);
        for (const sessionId of Object.keys(index)) await clearArchiveLive(sessionId, scope).catch(() => undefined);
      } catch {
        // 索引读不到就不管：下次写旁路时会覆盖，读回也会按过期/坏数据忽略。
      }
    })();
  }

  /**
   * 旁路写入是节流的：assistant stream 一块可能只有一个字，每块写一次盘会把
   * 闪存写爆。这里合并到 350 ms 一次，每轮最后一小段在最终事件到达时反正会被
   * 清掉，所以最多晚一小会儿。
   */
  function scheduleArchiveLiveWrite(sessionId: string): void {
    if (archiveLiveTimers.has(sessionId)) return;
    const scope = archiveScopeKey();
    const timer = setTimeout(() => {
      archiveLiveTimers.delete(sessionId);
      if (scope !== archiveScopeKey()) return;
      const state = archiveLiveStates.get(sessionId);
      if (state === undefined || !archiveLiveFollowed(sessionId)) return;
      void writeArchiveLive(sessionId, state, scope).catch(() => undefined);
    }, ARCHIVE_LIVE_WRITE_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    archiveLiveTimers.set(sessionId, timer);
  }

  /**
   * 一块 assistant frame -> 旁路状态。
   *
   * 当前会话和后台订阅都把帧送进这里；当前页面用什么渲染是另一回事，存档只
   * 关心「已经显示出来的正文」。思考/工具块按档案规则忽略。
   */
  function updateArchiveLiveFrame(sessionId: string, frame: AssistantPayload['frame']): void {
    if (!archiveLiveFollowed(sessionId)) return;
    const previous = archiveLiveStates.get(sessionId) ?? null;
    const next = applyLiveFrame(previous, frame);
    if (next === null) {
      if (previous !== null) forgetArchiveLive(sessionId);
      return;
    }
    archiveLiveStates.set(sessionId, next);
    if (next.text.trim().length > 0) scheduleArchiveLiveWrite(sessionId);
  }

  /**
   * 订阅刚打开时的 baseline 是权威的：有 activeAttempt 就恢复文字；
   * 没有就说明现在确实没有输出（别把上一轮遗留的旁路继续显示出来）。
   */
  function syncArchiveLiveSnapshot(sessionId: string, assistantStream: unknown): void {
    if (!archiveLiveFollowed(sessionId)) return;
    const next = liveFromSnapshot(assistantStream);
    if (next === null) {
      if (archiveLiveStates.has(sessionId)) forgetArchiveLive(sessionId);
      else void clearArchiveLive(sessionId, activeHostId).catch(() => undefined);
      return;
    }
    archiveLiveStates.set(sessionId, next);
    if (next.text.trim().length > 0) scheduleArchiveLiveWrite(sessionId);
  }

  /**
   * durable 事件到了：只要它比当前 attempt 的开始水位更晚、而且证明这次输出
   * 已经结束（assistant/message / assistant/attempt / turn/end），旁路就过期。
   *
   * 先看 seq 再清，是为了挡住「旧轮次的最终事件迟到，误删下一条正在输出的
   * attempt」；最终事件到达时 applySessionEvent() 已经先把缓冲的帧冲掉了。
   */
  function noteArchiveLiveDurableEvents(sessionId: string, events: readonly unknown[]): void {
    if (events.length === 0) return;
    const state = archiveLiveStates.get(sessionId);
    if (state === undefined) {
      // 磁盘上可能有上一进程留下的旁路；出现最终事件就把它删掉。
      if (events.some((event) => (
        typeof event === 'object' && event !== null &&
        ARCHIVE_LIVE_FINAL_EVENTS.has((event as { type?: unknown }).type as string)
      ))) {
        void clearArchiveLive(sessionId, activeHostId).catch(() => undefined);
      }
      return;
    }
    if (!liveArchiveIsStale(state, events)) return;
    forgetArchiveLive(sessionId);
  }

  /** 现在有哪些会话需要后台追更：持续档案 + 正在跑 + 不在当前页。 */
  function archiveLiveDesiredIds(): string[] {
    const state = get();
    if (state.connection.status !== 'connected') return [];
    const currentId = state.current.sessionId;
    const desired: string[] = [];
    for (const row of state.sessions) {
      const id = row.sessionId;
      if (typeof id !== 'string' || id.length === 0 || id === currentId) continue;
      if (row.running !== true) continue;
      const entry = state.archives[id];
      if (entry === undefined || entry.mode !== 'follow' || entry.truncated === true) continue;
      desired.push(id);
    }
    return desired;
  }

  /**
   * 让后台订阅和「正在跑的、持续的、非当前会话」对齐。
   *
   * 这里只打开/关闭，不投递数据：所有帧仍然走现有 SSE handler（event /
   * assistant / snapshot），由它们决定更新实时状态、追更档案或旁路。打开一个
   * 非当前会话不会改变 current，所以用户停留在列表页时也不会跳屏。
   */
  function reconcileArchiveLiveFollows(): void {
    const active = client;
    if (active === null || get().connection.status !== 'connected') return;
    const epoch = archiveLiveSubEpoch;
    const desired = new Set(archiveLiveDesiredIds());
    for (const id of [...archiveLiveSubs]) {
      if (desired.has(id)) continue;
      archiveLiveSubs.delete(id);
      // 当前会话的订阅归 openSession() 管；这里不能顺手把它关掉。
      if (get().current.sessionId === id) continue;
      void active.closeSession(id).catch(() => undefined);
    }
    for (const id of desired) {
      if (archiveLiveSubs.has(id) || archiveLiveSubInFlight.has(id)) continue;
      if (get().current.sessionId === id) continue;
      archiveLiveSubInFlight.add(id);
      void active.openSession(id, {
        // 后台订阅只需要一个小快照来补断档；真正的实时内容由 event /
        // assistant 帧给。turnWindow 有最小 1 的要求（DSH 校验）。
        maxMessages: 1,
        turnWindow: { minMessages: 1, minTurns: 1 },
        assistantStream: true,
      }).then(() => {
        if (client !== active || epoch !== archiveLiveSubEpoch) return;
        // 打开期间用户自己进了这条会话：当前订阅已经归 UI，别再记一次。
        if (get().current.sessionId === id) return;
        const entry = get().archives[id];
        if (
          get().connection.status !== 'connected' ||
          entry === undefined || entry.mode !== 'follow' || entry.truncated === true
        ) {
          void active.closeSession(id).catch(() => undefined);
          return;
        }
        archiveLiveSubs.add(id);
      }).catch(() => undefined).finally(() => archiveLiveSubInFlight.delete(id));
    }
  }

  /** 一条实时事件 -> 档案（只有 mode='follow' 的会话会写）。 */
  async function appendArchiveEventBatch(sessionId: string, events: readonly unknown[]): Promise<void> {
    const scope = archiveScopeKey();
    const entry = archiveEntry(sessionId);
    if (entry === undefined || entry.mode !== 'follow' || entry.truncated) return;
    if (archiveWrites.has(sessionId)) return;
    const fresh = newArchiveEvents(entry.lastSeq, events);
    if (fresh.length === 0) return;
    // 实时追加也会带新图（自己在手机上发的截图、助手生成的图）：同一批事件只取一次。
    const images = await archiveImageResolver(new Map())(fresh);
    // 取图期间切了电脑：这一批属于上一台，不能写进当前这台。
    if (scope !== archiveScopeKey()) return;
    await appendArchiveItems(sessionId, toArchiveLines(fresh, images), scope);
  }

  /** 把一条档案的「持续」关掉（索引里 mode 改回 snapshot，文件不动）。 */
  async function stopFollowing(sessionId: string, notice: string, hostKey?: string): Promise<void> {
    const scope = hostKey ?? activeHostId;
    try {
      const patched = await patchArchiveEntry(sessionId, { mode: 'snapshot' }, scope);
      if (patched !== null) putArchive(sessionId, patched, scope);
    } catch {
      // 索引写不进去时下一次补齐还会再来一次；提示照给。
    }
    forgetArchiveLive(sessionId, { hostKey: scope });
    reconcileArchiveLiveFollows();
    archiveNotice(notice);
  }

  /**
   * 刚确认过「电脑上到这一刻为止没有新内容」：把水位线推到会话行的时间。
   *
   * 没有这一步会出现一种死循环：宿主把会话行的 updatedAt 标得比最后一条事件稍晚
   * （文件 mtime / 回合结束时间），角标一直显示「有新内容」，点「下载新内容」又
   * 一条都下不到，水位线不动 —— 永远显示有新内容。补齐时确认无事可做，就推进水位线。
   */
  async function confirmArchiveFresh(sessionId: string, hostKey?: string): Promise<void> {
    const scope = hostKey ?? activeHostId;
    const entry = archiveEntry(sessionId);
    if (entry === undefined) return;
    const rowUpdatedAt = get().sessions.find((item) => item.sessionId === sessionId)?.updatedAt ?? 0;
    if (!(rowUpdatedAt > (entry.hostUpdatedAt ?? 0))) return;
    try {
      const patched = await patchArchiveEntry(sessionId, { hostUpdatedAt: rowUpdatedAt }, scope);
      if (patched !== null) putArchive(sessionId, patched, scope);
      clearArchiveBehind(sessionId);
    } catch {
      // 索引写不进去时下一次补齐还会再来一次。
    }
  }

  /** 补一次增量：从最新一页往回翻到 lastSeq 接上为止（协议没有 afterSeq）。 */
  async function catchUpArchive(sessionId: string): Promise<void> {
    const scope = archiveScopeKey();
    const found = archiveEntry(sessionId);
    const active = client;
    if (active === null || found === undefined) return;
    // 截断只是当时的判决：上限放得下了就先撤掉，再按原模式继续（0.4.82）。
    const entry = found.truncated === true ? await liftArchiveTruncation(sessionId, found, scope) : found;
    if (entry.mode !== 'follow' || entry.truncated) return;
    // 打开的这条已经下载好了、而且在电脑上没有新内容：不要再为了「确认」
    // 把最新一页（最多 200 条消息，实测能到 5 MB 明文）重新拉回来解密。
    // 这曾经是进对话时卡住一到两秒的直接原因。
    const row = get().sessions.find((item) => item.sessionId === sessionId);
    if (!archiveNeedsIncrement(entry, row?.updatedAt, get().archiveBehind[sessionId] === true)) return;
    if (archiveWrites.has(sessionId) || archiveInFlight.has(sessionId)) return;
    archiveInFlight.add(sessionId);
    try {
      const result = await fetchIncrement((id, options) => active.history(id, options), sessionId, entry.lastSeq, {
        images: archiveImageResolver(new Map()),
      });
      if (client !== active || activeHostId !== scope) return;
      if (result.gap) archiveNotice('档案可能缺少一段（离线期间），建议重新下载快照');
      noteArchiveLiveDurableEvents(sessionId, result.events);
      if (result.items.length > 0) await appendArchiveItems(sessionId, result.items, scope);
      else await confirmArchiveFresh(sessionId, scope);
    } catch (error) {
      // 宿主上这个会话已经没了（被删除/被归档）：每 15 s 再问一次没有意义，
      // 直接停止持续下载，已经存下来的档案留着当离线副本。
      if (isApiError(error) && error.code === 'session-not-found') {
        await stopFollowing(sessionId, '电脑上这个对话已不存在，已停止持续下载', scope);
      }
      // 其它失败（断线、超时）留给下一次兜底扫描或回到前台。
    } finally {
      archiveInFlight.delete(sessionId);
    }
  }

  /** 一次回合结束后延迟补一次（同一会话合并成一跳）。 */
  function scheduleArchiveCatchUp(sessionId: string, delayMs = 1200): void {
    if (archiveTimers.has(sessionId)) return;
    const scope = archiveScopeKey();
    const timer = setTimeout(() => {
      archiveTimers.delete(sessionId);
      if (scope !== archiveScopeKey()) return;
      void catchUpArchive(sessionId);
    }, delayMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    archiveTimers.set(sessionId, timer);
  }

  /**
   * 「持续下载全部」开着时，把还没建档的对话排进队列。
   *
   * 用户 2026-12-07：这个开关应当**自动对新的对话生效**，而不是只处理当时已有那些。
   * 会话列表刷新、SSE 说「新增会话」、以及开关刚打开时都会走到这里。
   * 已经建过档的不管（它们各自有自己的 mode，用户可能单独关掉某一条）。
   */
  const autoFollowInFlight = new Set<string>();
  function scheduleAutoFollow(): void {
    if (client === null) return;
    const scope = archiveScopeKey();
    const global = archiveFollowAll(scope);
    if (!global && !(projectCacheSize() > 0)) return;
    const archives = get().archives;
    for (const row of get().sessions) {
      const id = row.sessionId;
      if (typeof id !== 'string' || id.length === 0) continue;
      if (row.blank === true) continue;
      // 全局开关管所有项目；只开了某个项目时只管它自己的新会话。
      if (!global && !isProjectFollowed(sessionProjectId(row), scope)) continue;
      if (autoFollowInFlight.has(id)) continue;
      if (archives[id] !== undefined) {
        // 已经有档案：以前直接跳过（怕覆盖用户单独停掉的那条）。现在只要不是用户
        // 手动停的、而开关还开着，就补成持续并立刻补一次新内容 —— 0.4.83 的修复：
        // 否则「清空全部 → 下载全部」之后总开关亮着但一条都不持续。
        const entry = archives[id]!;
        if (entry.mode === 'follow' || entry.followStopped === true) continue;
        autoFollowInFlight.add(id);
        void applyFollowIfWanted(id, {
          projectId: row.workspaceId ?? null,
          projectKey: sessionProjectId(row),
        })
          .then((patched) => {
            if (scope !== archiveScopeKey()) return undefined;
            if (patched?.mode === 'follow') return catchUpArchive(id);
            return undefined;
          })
          .catch(() => undefined)
          .finally(() => autoFollowInFlight.delete(id));
        continue;
      }
      autoFollowInFlight.add(id);
      void runArchiveSync(id, {
        mode: 'follow',
        title: row.title?.trim() || archiveEntry(id)?.title || '未命名对话',
        projectId: row.workspaceId ?? null,
        quiet: true,
      })
        .then(async (result) => {
          if (scope !== archiveScopeKey()) return;
          // 新会话第一次只会写出快照（mode 默认 snapshot）；**总开关开着**
          // 就必须在这里补成 follow。否则「持续下载全部」对之后新建的会话
          // 只生效一次，后续一轮结束时不再追更。
          if (result.entry !== null) {
            await applyFollowIfWanted(id, {
              projectId: row.workspaceId ?? null,
              projectKey: sessionProjectId(row),
              force: true,
            });
          }
        })
        .catch(() => undefined)
        .finally(() => {
          autoFollowInFlight.delete(id);
          reconcileArchiveLiveFollows();
        });
    }
  }

  /** 有没有任何项目开着持续下载（省得每次都遍历一遍）。 */
  function projectCacheSize(): number {
    return Object.keys(get().followProjects).length;
  }

  /**
   * 自动删掉「电脑上已经没有了」的离线档案（设置里勾了「自动删除无效会话」才做）。
   *
   * 三重闸门在 `orphanArchiveIds` 里：没连上 / 列表正在拉 / 列表为空一律不动，
   * 否则一次冷启动就会把用户辛苦存的离线内容清空。已经有下载任务在跑时也先跳过，
   * 免得边下边删同一条。
   */
  async function pruneOrphanArchives(): Promise<number> {
    const scope = archiveScopeKey();
    if (!get().archiveAutoOrphans) return 0;
    if (get().archiveJob !== undefined) return 0;
    const state = get();
    const ids = orphanArchiveIds({
      archiveIds: Object.keys(state.archives),
      sessions: state.sessions,
      connected: state.connection.status === 'connected',
      loading: state.sessionsLoading,
    });
    if (ids.length === 0) return 0;
    const removed = await deleteArchives(ids, scope);
    if (scope !== archiveScopeKey()) return removed;
    for (const id of ids) forgetArchiveLive(id, { clearFile: false });
    set((current) => {
      const next = { ...current.archives };
      const behind = { ...current.archiveBehind };
      for (const id of ids) {
        delete next[id];
        delete behind[id];
      }
      return { archives: next, archiveBehind: behind };
    });
    if (removed > 0) {
      archiveNotice('已自动清理 ' + removed + ' 个失效档案（对话在电脑上已不存在）');
    }
    reconcileArchiveLiveFollows();
    return removed;
  }

  function stopArchiveTimers(): void {
    for (const timer of archiveTimers.values()) clearTimeout(timer);
    archiveTimers.clear();
    if (archiveSweep !== undefined) {
      clearInterval(archiveSweep);
      archiveSweep = undefined;
    }
  }

  /**
   * 兜底扫描：每 15 s 补**一个**会话（轮转）。
   *
   * 为什么不是每个会话都扫：follow 的档案可能很多，而「本机订阅 + 状态帧」已经
   * 覆盖了绝大多数情况；这一层只防「状态帧丢了 / App 刚才不在线」。
   */
  function startArchiveSweep(): void {
    if (archiveSweep !== undefined) return;
    archiveSweep = setInterval(() => {
      const state = get();
      if (state.connection.status !== 'connected') return;
      // 状态帧丢了、后台订阅被上游关掉：每 15 s 至少对齐一次。
      reconcileArchiveLiveFollows();
      const ids = Object.entries(state.archives)
        .filter(([, entry]) => entry.mode === 'follow' && !entry.truncated)
        .map(([id]) => id);
      if (ids.length === 0) return;
      const sessionId = ids[archiveSweepCursor % ids.length];
      archiveSweepCursor += 1;
      if (sessionId !== undefined) void catchUpArchive(sessionId);
    }, ARCHIVE_SWEEP_MS);
    (archiveSweep as unknown as { unref?: () => void }).unref?.();
  }

  interface SnapshotRunInput {
    mode: ArchiveMode;
    title?: string | null;
    projectId?: string | null;
    /** 项目级下载：不动 archiveJob（外层自己画 x/y 进度）。 */
    quiet?: boolean;
    signal?: { cancelled: boolean };
    /** 强制整段重下（菜单里的「重新下载完整对话」）。 */
    full?: boolean;
  }

  interface SyncResult {
    /** null = 这条会话没有可存的事件（空对话）。 */
    entry: ArchiveEntry | null;
    /** 新增条数；整段重下时为 -1（调用方按「已保存」报）。 */
    added: number;
    full: boolean;
  }

  /** 把一次「补齐」的进度画到浮层上（项目级不动 job）。 */
  function publishArchiveFetch(sessionId: string, quiet: boolean, progress: { events: number; bytes: number; percent: number }): void {
    if (quiet) return;
    set((state) => {
      const job = state.archiveJob;
      if (job === undefined || job.kind !== 'session' || job.sessionId !== sessionId) return {};
      return { archiveJob: { ...job, phase: 'fetch', events: progress.events, bytes: progress.bytes, percent: progress.percent } };
    });
  }

  function publishArchiveWrite(sessionId: string, quiet: boolean, events: number, bytes: number): void {
    if (quiet) return;
    set((state) => {
      const job = state.archiveJob;
      if (job === undefined || job.kind !== 'session' || job.sessionId !== sessionId) return {};
      return { archiveJob: { ...job, phase: 'write', events, bytes, percent: 0.97 } };
    });
  }

  /**
   * 增量补齐已有的档案：只拉 `seq > lastSeq` 的部分（点「下载新内容」走这条路）。
   *
   * 返回 null 表示中间缺了一段（翻页预算内没接上）——调用方改成整段重下，
   * 免得留一个带洞的档案。
   */
  async function incrementArchive(
    sessionId: string,
    previous: ArchiveEntry,
    input: SnapshotRunInput,
  ): Promise<SyncResult | null> {
    const active = client;
    const scope = archiveScopeKey();
    if (active === null) throw new ApiError(0, 'unauthorized', '尚未连接 Host');
    const signal = input.signal ?? { cancelled: false };
    // 这一次补齐里同一张图只取一次（翻页会对同一批事件问好几遍）。
    const images = archiveImageResolver(new Map(), signal);
    const result = await fetchIncrement((id, options) => active.history(id, options), sessionId, previous.lastSeq, {
      maxMessages: 200,
      // 手动点「下载新内容」时给足预算：几天没开也能一次补齐。
      maxPages: 60,
      signal,
      images,
    });
    if (signal.cancelled || result.cancelled) throw new ArchiveCancelledError('已取消');
    if (result.gap) return null;
    publishArchiveFetch(sessionId, input.quiet === true, {
      events: result.items.length,
      bytes: previous.bytes,
      percent: 0.4,
    });
    if (result.items.length === 0) return { entry: previous, added: 0, full: false };
    if (client !== active || activeHostId !== scope) throw new ArchiveCancelledError('连接已切换');
    const plan = planAppend({
      // 同上：增量只追加，所以余量 = 上限 − 总占用（0.4.74）。
      currentBytes: 0,
      totalBytes: totalArchiveBytes(get().archives),
      items: result.items,
      totalLimit: archiveTotalLimit(scope),
    });
    if (plan.items.length === 0) {
      await markArchiveTruncated(sessionId, plan.reason, scope);
      throw new ArchiveFullError(plan.reason);
    }
    publishArchiveWrite(sessionId, input.quiet === true, plan.items.length, previous.bytes + plan.bytes);
    const appended = await appendArchiveEntries({ sessionId, items: plan.items }, scope);
    if (appended.entry !== undefined) putArchive(sessionId, appended.entry, scope);
    if (appended.truncated) await markArchiveTruncated(sessionId, appended.reason, scope);
    return { entry: appended.entry ?? previous, added: appended.added, full: false };
  }

  /**
   * 一次完整的快照下载 + 落盘。返回 null 表示这条会话没有可存的事件（空对话）。
   * 取消 / 空间不足分别抛 ArchiveCancelledError / ArchiveFullError。
   */
  async function runFullSnapshot(sessionId: string, input: SnapshotRunInput): Promise<ArchiveEntry | null> {
    const active = client;
    const scope = archiveScopeKey();
    if (active === null) throw new ApiError(0, 'unauthorized', '尚未连接 Host');
    const previous = get().archives[sessionId];
    const signal = input.signal ?? { cancelled: false };
    archiveWrites.add(sessionId);
    try {
      // 其它会话占用的空间（本会话原有的那部分不算，快照是整体替换）。
      const others = totalArchiveBytes(get().archives) - (previous?.bytes ?? 0);
      // 一点余量都没有：直接说「满了」。否则会拉回一整页再裁成 0 条，界面变成
      // 「这个对话还没有内容」——明明是空间不够（0.4.74）。
      const budget = archiveTotalLimit(scope) - others;
      if (Number.isFinite(budget) && budget <= 0) throw new ArchiveFullError('total-limit');
      // 一次快照里同一张图只取一次；取消后不再继续取图。
      const images = archiveImageResolver(new Map(), signal);
      const snapshot = await fetchSnapshot((id, options) => active.history(id, options), sessionId, {
        // 单条对话不再单独设上限：能下多少由总量上限决定（用户 2026-12-05）。
        byteBudget: budget,
        // 选了「无上限」就连翻页次数也不设限，否则超长对话仍会在第 120 页被截断
        // （0.4.71）。剩下的边界只有宿主的 hasMore 和用户自己按的取消。
        ...(archiveTotalLimit(scope) === ARCHIVE_LIMIT_UNLIMITED ? { maxPages: Number.POSITIVE_INFINITY } : {}),
        signal,
        images,
        onPage: (progress) => publishArchiveFetch(sessionId, input.quiet === true, progress),
      });
      if (snapshot.cancelled || signal.cancelled) throw new ArchiveCancelledError('已取消');
      if (client !== active || activeHostId !== scope) throw new ArchiveCancelledError('连接已切换');
      if (snapshot.items.length === 0) return null;
      // 下载途中被「删除已下载」打断：不要再把档案写回去。
      if (signal.cancelled) throw new ArchiveCancelledError('已删除');
      const plan = planAppend({
        currentBytes: 0,
        totalBytes: others,
        items: snapshot.items,
        totalLimit: archiveTotalLimit(scope),
      });
      if (plan.items.length === 0) throw new ArchiveFullError(plan.reason);
      publishArchiveWrite(sessionId, input.quiet === true, plan.items.length, plan.bytes);
      const hostId = get().host?.hostId;
      const entry = await writeArchiveSnapshot({
        sessionId,
        title: input.title ?? previous?.title ?? '',
        projectId: input.projectId === undefined ? previous?.projectId ?? null : input.projectId,
        ...(hostId === undefined ? {} : { hostId }),
        items: plan.items,
        truncated: snapshot.truncated || plan.truncated,
      }, scope);
      putArchive(sessionId, entry, scope);
      // 整段都下来了：不再落后。
      clearArchiveBehind(sessionId);
      return entry;
    } finally {
      archiveWrites.delete(sessionId);
    }
  }

  /**
   * 「下载对话」的统一起点：有档案就只补新的（省流量），没有就整段存；
   * `input.full` 明确要求整段重下；增量发现缺口时也退回整段。
   */
  async function runArchiveSync(sessionId: string, input: SnapshotRunInput): Promise<SyncResult> {
    const scope = archiveScopeKey();
    const previous = get().archives[sessionId];
    const canIncrement = input.full !== true && previous !== undefined && previous.lastSeq > 0 && !previous.truncated;
    if (canIncrement) {
      archiveWrites.add(sessionId);
      let incremented: SyncResult | null = null;
      try {
        incremented = await incrementArchive(sessionId, previous, input);
      } finally {
        archiveWrites.delete(sessionId);
      }
      if (incremented !== null) return incremented;
      if (scope !== archiveScopeKey()) throw new ArchiveCancelledError('连接已切换');
      // 有缺口：整段重下（顺带把历史补全），并告诉用户为什么多花了流量。
      archiveNotice('档案缺了一段，正在重新下载完整对话');
    }
    const entry = await runFullSnapshot(sessionId, input);
    return { entry, added: -1, full: true };
  }

  function attachClient(next: RemoteClient): void {
    detachClient();
    client = next;
    streamOpened = false;
    // A fresh socket gets the benefit of the doubt: no polling until it has had
    // a chance to deliver a frame of its own.
    markSessionOpened();
    // 离线档案：一有客户端就把索引读进内存（菜单要同步知道「有没有下载过」），
    // 并启动跟随用的兜底扫描。
    // 索引本身按「哪台电脑」由 activateHostScope / rememberActiveHost 读取，
    // 这里不读：connect() 时 activeHostId 还是上一台，读早了会拿错。
    startArchiveSweep();
    const offs: (() => void)[] = [];

    offs.push(
      next.on('open', () => {
        const reconnected = streamOpened;
        streamOpened = true;
        streamLive = true;
        streamFailures = 0;
        markSessionOpened();
        // The link is healthy: start looking for a better address class (the
        // phone may just have walked back into the home Wi-Fi).
        startOriginWatch();
        startStreamWatch();
        set((state) => ({
          connection: { ...state.connection, status: 'connected', error: undefined },
        }));
        if (reconnected) {
          const sessionId = get().current.sessionId;
          if (sessionId) void reopenAfterReconnect(sessionId);
          void get().actions.refreshSessions().then(() => reconcileArchiveLiveFollows());
        } else {
          // 冷启动连上来的第一刻就把「持续下载」的档案补齐：用户重开 App 后不用
          // 等 15 s 兜底，已下载的对话立刻是最新的（验收 3）。先等索引就位，
          // 否则这一跳会因为 archives 还是空的而什么都不做。
          // 先拿到会话列表再补档案：没有行时间就没法判断这份档案是否已经
          // 是最新的，之前会在启动时把每个持续下载的档案各拉一整页历史。
          void hydrateArchives()
            .then(() => get().actions.refreshSessions())
            .then(() => {
              void get().actions.archiveCatchUp();
              reconcileArchiveLiveFollows();
            });
        }
      }),
    );

    offs.push(
      next.on('close', (info) => {
        // The socket is gone, so is the follow subscription that rode on it.
        sessionSubscriptionLive = false;
        streamLive = false;
        if (!info?.willReconnect) return;
        streamFailures += 1;
        if (streamFailures >= 2) {
          // Two failed attempts in a row: this is not a blip any more.
          setConnectionError(STREAM_UNSTABLE);
          return;
        }
        set((state) => ({
          connection: {
            ...state.connection,
            status: state.connection.status === 'error' ? 'error' : 'connecting',
          },
        }));
      }),
    );

    offs.push(
      next.on('hello', (hello) => {
        if (typeof hello?.protocol === 'number' && hello.protocol !== PROTOCOL_VERSION) {
          setConnectionError('Host 协议版本不兼容（' + hello.protocol + '），请升级 App 或插件');
        }
        // 上一次 App 进程（或断线前）留在服务器上的订阅：当前页和后台追更
        // 还在用的留下，其它清掉。否则被杀掉的进程会留下永远挂着的 follow，
        // 每次重启再叠一批。同时以服务器这份清单为准：本地以为还开着、但
        // hello 里没有的后台订阅，必须忘掉并让 reconcile 重开（插件重启或
        // 断线期间上游结束后，不能一直以为自己在收内容）。
        if (Array.isArray(hello?.subscriptions)) {
          const currentId = get().current.sessionId;
          const desired = new Set(archiveLiveDesiredIds());
          const presented = new Set<string>();
          for (const subscription of hello.subscriptions) {
            const id = subscription?.sessionId;
            if (typeof id !== 'string' || id.length === 0) continue;
            presented.add(id);
            if (id === currentId) continue;
            if (desired.has(id)) {
              archiveLiveSubs.add(id);
              continue;
            }
            archiveLiveSubs.delete(id);
            if (!archiveLiveSubInFlight.has(id)) void next.closeSession(id).catch(() => undefined);
          }
          for (const id of [...archiveLiveSubs]) {
            if (!presented.has(id)) archiveLiveSubs.delete(id);
          }
        }
        reconcileArchiveLiveFollows();
      }),
    );

    offs.push(next.on('snapshot', (snapshot) => {
      noteStreamFrame();
      // 快照里的 assistantStream 是权威 baseline。先把之前缓冲的 chunk 冲掉，
      // 否则 baseline 已经包含的文字会在 50 ms 后被队列里的旧 chunk 再加一遍。
      flushAssistantFrames();
      const records = applySnapshot(snapshot);
      if (typeof snapshot?.sessionId !== 'string') return;
      // 后台订阅的 snapshot 也带新内容：快照里的 durable 事件追进档案，
      // assistantStream baseline 恢复「正在输出」的旁路。
      noteArchiveLiveDurableEvents(snapshot.sessionId, records);
      syncArchiveLiveSnapshot(snapshot.sessionId, snapshot.assistantStream);
      void appendArchiveEvents(snapshot.sessionId, records);
    }));
    offs.push(next.on('event', (payload) => {
      noteStreamFrame();
      applySessionEvent(payload);
      // applySessionEvent() 会先冲掉缓冲的 assistant 帧；之后才看这条 durable
      // 事件是否证明当前 attempt 已结束，避免把旁路误删后又让旧帧建回来。
      noteArchiveLiveDurableEvents(payload.sessionId, [payload.event]);
      // 离线档案：这条会话正在被本机订阅（也就是「正在读的这条」），事件顺手入档。
      // 未订阅的会话不会收到 session.event，那条路由 status 帧 + 增量补齐负责。
      void appendArchiveEvents(payload.sessionId, [payload.event]);
      // 事件比档案新 = 角标要立刻说「有新内容」（不等下一次列表刷新）。
      markArchiveBehind(payload.sessionId, payload.event?.seq);
    }));
    offs.push(next.on('assistant', (payload) => { noteStreamFrame(); applyAssistant(payload); }));
    offs.push(next.on('state', (payload) => { noteStreamFrame(); applySessionState(payload); }));
    offs.push(next.on('status', (payload) => {
      noteStreamFrame();
      applyStatusFrame(payload);
      // 开跑先补一次 durable 内容（用户刚发的那句、上一段已经写进日志的输出），
      // 并打开后台追更订阅；结束也补一次。assistant 的逐字内容走订阅帧。
      if (payload.running === true) {
        // 持续下载开着时，新开跑的会话/刚新建的会话也要对齐一次：以前只在
        // 刷新列表时跑 scheduleAutoFollow，项目级持续下载可能一直停在快照。
        scheduleAutoFollow();
        scheduleArchiveCatchUp(payload.sessionId, 250);
      } else if (payload.running === false) {
        // 回合结束了，但 durable 的 assistant/message / turn/end 可能还在路上：
        // 先保留旁路，等真正的事件到达再替换/清除。宁可离线多显示一段「已经
        // 输出的文字」，也不要在状态帧先到时把它删掉、最后什么都没留下。
        scheduleArchiveCatchUp(payload.sessionId);
      }
      reconcileArchiveLiveFollows();
    }));
    offs.push(next.on('subscriptionClosed', (payload) => {
      // 后台订阅没了：下一次状态变化 / 15 s 兜底扫描会重新打开。当前会话的
      // 订阅由 openSession() 管，不在这里重开。
      if (typeof payload.sessionId === 'string') archiveLiveSubs.delete(payload.sessionId);
      // 'replaced'/'closed' are the host closing the previous subscription as
      // part of an open we just issued; the flag is refreshed after that open.
      if (payload.reason === 'replaced' || payload.reason === 'client-close' || payload.reason === 'closed') return;
      sessionSubscriptionLive = false;
      flushAssistantFrames();
      set((state) => state.current.sessionId !== payload.sessionId ? {} : ({
        current: { ...state.current, loading: false, running: false,
          streaming: { ...state.current.streaming, active: false }, error: '会话实时连接已关闭，请重新打开对话' },
      }));
    }));

    offs.push(
      next.on('listChanged', (change) => {
        if (change.kind !== 'added' && get().current.sessionId === change.sessionId) {
          sessionSubscriptionLive = false;
        }
        set((state) => {
          if (change.kind === 'added') {
            return { sessions: upsertSessionRow(state.sessions, change.row) };
          }
          return {
            sessions: removeSessionRow(state.sessions, change.sessionId),
            current:
              state.current.sessionId === change.sessionId
                ? { ...createEmptyCurrent(), error: '会话已从 Host 移除' }
                : state.current,
          };
        });
        // 「持续下载全部」开着时，新出现的对话也要自动开始存（2026-12-07）。
        if (change.kind === 'added') scheduleAutoFollow();
        else if (typeof change.sessionId === 'string') {
          archiveLiveSubs.delete(change.sessionId);
          archiveLiveSubInFlight.delete(change.sessionId);
        }
        reconcileArchiveLiveFollows();
      }),
    );

    offs.push(next.on('approval', (approval) => stageApproval(approval)));
    offs.push(
      next.on('approvalResolved', (resolved) => {
        if (typeof resolved?.id !== 'string') return;
        resolveApprovalById(resolved.id);
      }),
    );

    offs.push(next.on('question', (question) => stageQuestion(question)));
    offs.push(
      next.on('questionResolved', (resolved) => {
        if (typeof resolved?.id !== 'string') return;
        resolveQuestionById(resolved.id);
      }),
    );

    offs.push(
      next.on('error', (payload) => {
        sessionSubscriptionLive = false;
        const message = describeStreamError(payload);
        if (payload.code === 'stream-dropped') {
          // A transport drop: the SSE client reconnects with backoff on its own.
          // One drop on a relayed link is normal and stays silent; only a second
          // failure in a row is worth the banner.
          if (streamFailures >= 1) setConnectionError(message);
          return;
        }
        set((state) => ({
          connection: { ...state.connection, error: message },
        }));
      }),
    );

    offs.push(
      next.on('unauthorized', () => {
        // The token was revoked (desktop removed this device) or the host
        // restarted with fresh state: stop retrying and ask for a new pairing.
        sessionSubscriptionLive = false;
        void clearToken();
        activeToken = null;
        next.disconnect();
        set((state) => ({
          connection: {
            ...state.connection,
            status: 'error',
            needsPairing: true,
            error: '认证已失效，请重新配对',
          },
          current: { ...state.current, loading: false, running: false,
            streaming: { ...state.current.streaming, active: false } },
        }));
      }),
    );

    unsubscribers = offs;
  }

  /**
   * A prompt that never reached the host. The red toast always appears; an
   * optimistic bubble additionally flips to its failed/retry state. A queued
   * send has no bubble (the strip confirms it), so the toast is the only
   * feedback there and must never be swallowed. A late failure never paints
   * another session's screen.
   */
  function failSend(
    setState: (updater: (state: RemoteState) => Partial<RemoteState>) => void,
    sessionId: string,
    requestId: string,
    error: unknown,
  ): void {
    setState((state) => state.current.sessionId !== sessionId ? {} : ({
      current: {
        ...state.current,
        error: describeError(error),
        pendingUser: state.current.pendingUser.some((item) => item.requestId === requestId)
          ? state.current.pendingUser.map((item) =>
              item.requestId === requestId ? { ...item, status: 'failed' as const } : item,
            )
          : state.current.pendingUser,
      },
    }));
  }

  const actions: RemoteActions = {
    async connect(input) {
      const baseUrl = normalizeBaseUrl(input.baseUrl);
      const altBaseUrl = input.altBaseUrl ? normalizeBaseUrl(input.altBaseUrl) : undefined;
      const code = input.code?.trim() ?? '';
      if (!isValidPairingCode(code)) throw new Error('请输入 6 位数字配对码');
      // One QR carries both networks: Tailscale first when available, then the LAN
      // fallback. Only a failed attempt moves on, so a wrong code never turns
      // into two lockout attempts on two endpoints.
      const candidates = altBaseUrl && altBaseUrl !== baseUrl ? [baseUrl, altBaseUrl] : [baseUrl];
      // A fresh pairing starts from a fresh verdict on which address is best.
      resetOriginRace();
      // 已经在连着另一台电脑时（设置页「添加电脑」）：配对失败不能把现有连接拆掉。
      const keep = client !== null
        ? {
            connection: get().connection,
            hostId: activeHostId,
            token: activeToken,
            deviceId: activeDeviceId,
            host: get().host,
            devices: get().devices,
          }
        : null;
      let lastError: unknown = null;
      for (let index = 0; index < candidates.length; index += 1) {
        const target = candidates[index] ?? baseUrl;
        if (keep === null) {
          set((state) => ({
            connection: { ...state.connection, status: 'connecting', baseUrl: target, error: undefined },
          }));
        }
        try {
          const meta = await loadConnectionMeta();
          // The install keeps one device id: re-pairing on another address must
          // re-key that host record instead of adding a second "device".
          const deviceId = (await loadDeviceId()) || meta?.deviceId || randomUuid();
          await saveDeviceId(deviceId);
          const deviceName = input.deviceName?.trim() || meta?.deviceName || defaultDeviceName();
          const result = await RemoteClient.pair(target, code, deviceName, {
            deviceId,
            platform: platformName(),
            appVersion: appVersion(),
            ...(input.hostKey === undefined ? {} : { hostKey: input.hostKey }),
            ...(input.signal === undefined ? {} : { signal: input.signal }),
            ...(input.onPairProgress === undefined ? {} : { onProgress: input.onPairProgress }),
          });
          if (typeof result.protocol === 'number' && result.protocol !== PROTOCOL_VERSION) {
            throw new ApiError(0, 'protocol-unsupported', 'Host 协议版本不兼容（' + result.protocol + '）');
          }
          await saveToken(result.token);
          activeToken = result.token;
          activeDeviceId = typeof result.deviceId === 'string' && result.deviceId ? result.deviceId : deviceId;
          // Pairing answered on `target`, but the other address from the same QR
          // may be the better link (phone next to the PC, QR named Tailscale).
          const known = uniqueOrigins([target, altBaseUrl]);
          const choice = await chooseOrigin(known);
          const opened = await openClient(result.token, originsFromChoice(known, choice));
          assertProtocol(opened.health);
          const next = opened.client;
          const host = await next.host();
          assertE2E(host);
          // 已经确定要切到这台新电脑了：先清掉上一台留在内存里的档案状态。
          hostSwitchEpoch += 1;
          resetArchiveHostState();
          attachClient(next);
          // 永久性且可用的留下：正在用的 + 这次配对验证过的 + 宿主上报的；
          // 旧局域网的、临时隧道的（除非宿主此刻还在用）都丢掉。
          const all = pruneOrigins({
            baseUrl: opened.baseUrl,
            advertised: [host.tailscaleUrl, host.publicUrl, ...(host.lanUrls ?? [])],
            confirmed: [target, altBaseUrl],
            previous: meta?.origins,
          });
          const persistedAlt = fallbackOrigin(all, opened.baseUrl);
          const originMs = choice !== null && choice.origin === opened.baseUrl ? choice.ms : undefined;
          const persistedHostId = host.hostId ?? result.host?.id;
          const persistedHostName = host.name ?? result.host?.name;
          const persistedDeviceId = typeof result.deviceId === 'string' && result.deviceId ? result.deviceId : deviceId;
          const savedMeta: StoredConnectionMeta = {
            baseUrl: opened.baseUrl,
            ...(persistedAlt === undefined ? {} : { altBaseUrl: persistedAlt }),
            origins: all,
            deviceId: persistedDeviceId,
            deviceName,
            ...(persistedHostId === undefined ? {} : { hostId: persistedHostId }),
            ...(persistedHostName === undefined ? {} : { hostName: persistedHostName }),
          };
          await saveConnectionMeta(savedMeta);
          // 多电脑：配对成功就把这台电脑写进本机注册表（名字、地址、令牌）。
          await rememberActiveHost(host, savedMeta, result.token, opened.baseUrl, all);
          // 注册表和作用域都切到新电脑之后再开事件流：open 事件会按当前电脑
          // 读离线档案，开早了会读到上一台。
          next.connectEvents();
          set((state) => ({
            connection: {
              ...state.connection,
              status: 'connected',
              baseUrl: opened.baseUrl,
              altBaseUrl: persistedAlt,
              origins: all,
              ...(originMs === undefined ? {} : { originMs }),
              deviceName,
              host,
              error: undefined,
              needsPairing: false,
            },
            host,
            devices: host.devices ?? [],
            hostChooser: undefined,
          }));
          void get().actions.refreshSessions();
          // The address just chosen may sit on a different transport.
          void get().actions.refreshLink();
          return;
        } catch (error) {
          lastError = error;
          if (keep !== null) {
            // 添加电脑失败：如果新 client 已经挂上必须摘掉，否则界面回到旧电脑、
            // 请求却打到新电脑（2026-12-23 串台问题）。原连接还在就继续用。
            if (client !== null && clientHostId !== keep.hostId) detachClient();
            activeToken = keep.token;
            activeHostId = keep.hostId;
            activeDeviceId = keep.deviceId;
            void saveActiveHostId(keep.hostId ?? null);
            set({
              connection: client !== null
                ? keep.connection
                : { ...keep.connection, status: 'error', error: '添加电脑失败' },
              host: keep.host,
              devices: keep.devices,
            });
          } else {
            detachClient();
            activeToken = null;
            await clearToken();
            await clearConnectionMeta();
          }
          if (index === candidates.length - 1 || !isApiError(error) ||
              (error.code !== 'network' && error.code !== 'timeout')) break;
        }
      }
      if (keep === null) setConnectionError(describeError(lastError));
      throw lastError;
    },

    restore() {
      // 离线档案 / 下载设置按电脑分开，必须等 restore 确定「是哪台电脑」之后再读
      // （见 activateHostScope）；这里不再提前加载全局值。
      // 用户上次「永久保存」的线路顺序（没有就是默认）。
      if (!linePrefsLoaded) {
        linePrefsLoaded = true;
        void loadLinePrefs().then((saved) => {
          if (saved !== null) set({ linePrefs: saved, linePrefsSaved: true });
        });
      }
      // Android foreground events can overlap the launch/retry request.
      if (restoreInFlight) return restoreInFlight;
      restoreInFlight = (async () => {
        const startEpoch = hostSwitchEpoch;
        // 每次重新决定连哪台，之前没选完的「选择电脑」都作废。
        if (get().hostChooser !== undefined) set({ hostChooser: undefined });
        // 多电脑：注册表里有记录就走多电脑流程；没有就走旧的单电脑流程
        // （第一次升级时顺便把旧的单电脑配对迁进注册表）。
        const records = await loadHosts();
        if (hostSwitchEpoch !== startEpoch) return false;
        if (records.length === 0) {
          const [meta, token] = await Promise.all([loadConnectionMeta(), loadToken()]);
          if (!meta || !token) return false;
          const record = { ...hostRecordFromMeta(meta), lastConnectedAt: Date.now() };
          await saveHostToken(record.id, token);
          await upsertHost(record);
          // 旧版全局数据归给这台（升级前唯一的一台）。
          await migrateLegacyHostData(record.id);
          await enterHost(record.id);
          await refreshHostSummaries({ [record.id]: true });
          return openStoredHost(meta, token, record.id);
        }
        // 探测每台电脑是否在线（并行）。
        const probes = await Promise.all(records.map((record) => probeHost(record)));
        if (hostSwitchEpoch !== startEpoch) return false;
        const merged = probes.map((probe) => probe.record);
        const onlineMap: Record<string, boolean> = {};
        for (const probe of probes) {
          onlineMap[probe.record.id] = probe.online;
          if (probe.online) void upsertHost(probe.record);
        }
        const defaultId = await loadDefaultHostId();
        const pinnedId = await loadActiveHostId();
        if (hostSwitchEpoch !== startEpoch) return false;
        set({ hosts: summarizeHosts(merged, { online: onlineMap, defaultHostId: defaultId, activeHostId }) });
        // 旧版全局数据（档案 / 下载历史 / 持续下载开关……）归给升级前那台电脑。
        // 优先用上次连接的 meta.hostId；没有就默认电脑；再没有就最近连接的一台。
        const meta = await loadConnectionMeta();
        const legacyOwner =
          (meta?.hostId !== undefined
            ? merged.find((record) => record.id === meta.hostId || record.hostId === meta.hostId)
            : undefined) ??
          (defaultId !== null ? merged.find((record) => record.id === defaultId) : undefined) ??
          [...merged].sort((left, right) => (right.lastConnectedAt ?? 0) - (left.lastConnectedAt ?? 0))[0];
        if (legacyOwner !== undefined) await migrateLegacyHostData(legacyOwner.id);
        const onlineRecords = merged.filter((record) => onlineMap[record.id] === true);
        const defaultRecord = defaultId !== null ? merged.find((record) => record.id === defaultId) : undefined;
        // 已经选过的电脑固定住（2026-12-23 用户要求）：优先上次选中/自动选中的那台，
        // 其次才是默认电脑。这样默认电脑离线时手动连另一台，断线重试不会跳回默认电脑。
        const pinnedRecord = pinnedId !== null ? merged.find((record) => record.id === pinnedId) : undefined;
        let target: HostRecord | undefined;
        if (pinnedRecord !== undefined) {
          target = pinnedRecord;
        } else if (defaultRecord !== undefined) {
          // 还没选过：打开默认电脑，哪怕现在连不上（走离线快照），不换成别的电脑。
          target = defaultRecord;
        } else {
          if (defaultId !== null) void saveDefaultHostId(null);
          if (onlineRecords.length === 1) target = onlineRecords[0];
        }
        if (target === undefined && onlineRecords.length > 1) {
          // 没设默认、又有多台同时在线：让用户在主页选。
          resetArchiveHostState();
          if (client !== null) detachClient();
          activeHostId = undefined;
          setActiveHostKey(undefined);
          void saveActiveHostId(null);
          set({
            hostChooser: summarizeHosts(onlineRecords, { online: onlineMap, defaultHostId: defaultId, activeHostId }),
            sessionsLoading: false,
          });
          return false;
        }
        if (target === undefined) {
          // 没设默认、又都不在线：上次连接的那台，走离线回退。
          target = merged.find((record) => record.id === activeHostId) ??
            [...merged].sort((left, right) => (right.lastConnectedAt ?? 0) - (left.lastConnectedAt ?? 0))[0];
        }
        if (target === undefined) return false;
        let token = await loadHostToken(target.id);
        if (token === null) {
          // 令牌丢了（比如从更早的版本迁过来）就退回旧的单电脑令牌。
          token = await loadToken();
          if (token !== null) await saveHostToken(target.id, token);
        }
        if (token === null) {
          if (activeHostId !== target.id || get().hostScope !== target.id) await enterHost(target.id);
          set({ sessionsLoading: false });
          setConnectionError('这台电脑需要重新配对');
          return false;
        }
        if (hostSwitchEpoch !== startEpoch) return false;
        // 选中即固定：自动选中（默认 / 唯一在线）和手动选择一样，下次恢复先开它。
        void saveActiveHostId(target.id);
        if (activeHostId !== target.id || get().hostScope !== target.id) {
          // 换到另一台：完整切换（断开旧 client + 清界面 + 读这台自己的数据）。
          await enterHost(target.id);
        } else {
          // 同一台重试：保留界面上的离线数据，但绝不留着别的电脑的 client。
          hostSwitchEpoch += 1;
          if (client !== null) detachClient();
          activeToken = null;
          resetOriginRace();
          sessionGeneration += 1;
          set({
            connection: { ...get().connection, status: 'connecting', error: undefined },
            sessionsLoading: get().sessions.length === 0,
            hostChooser: undefined,
          });
          if (get().hostScope !== target.id) await activateHostScope(target.id);
        }
        return openStoredHost(metaFromHost(target), token, target.id);
      })().finally(() => { restoreInFlight = null; });
      return restoreInFlight;
    },

    async resume() {
      // client 不是当前电脑的就当没有：以前这里拿旧电脑的 client 去 health()，
      // 界面作用域却是新电脑，设置和快照就串台了。
      if (!client || clientHostId !== activeHostId) {
        await get().actions.restore();
        return;
      }
      const token = activeToken;
      const connection = get().connection;
      const known = knownOrigins(connection);
      // Coming back to the app is when the network may have changed: home Wi-Fi,
      // mobile data, a re-keyed Tailscale. Both addresses are asked at once and a
      // better class is adopted (LAN over a relay); an equal class never steals
      // the link, so it cannot flap between two addresses of the same kind. A
      // running turn is left alone: switching would cut its live stream.
      let raced: OriginChoice | null = null;
      if (token !== null && known.length > 1 && !get().current.running) {
        const choice = await chooseOrigin(known);
        raced = choice;
        const current = connection.baseUrl ?? '';
        const custom = !isDefaultLinePrefs(get().linePrefs);
        if (
          choice !== null &&
          choice.origin.toLowerCase() !== current.toLowerCase() &&
          // 默认顺序仍按类别比较，避免同类地址来回切；用户自定义时以他的排序为准。
          (custom || originRank(choice.kind) < originRank(classifyOrigin(current)))
        ) {
          if (await switchOrigin(choice.origin, token)) {
            void get().actions.refreshSessions();
            return;
          }
        }
      }
      try {
        const health = await client.health();
        assertProtocol(health);
        const host = await client.host();
        const previous = get().connection.status;
        set((state) => ({
          connection: { ...state.connection, status: 'connected', host, error: undefined },
          host,
        }));
        // 搬家 / 换网之后，宿主的局域网地址随这次 host 一起送到，这里学进 origins。
        learnHostOrigins(host, raced?.attempts.filter((attempt) => attempt.ok).map((attempt) => attempt.origin) ?? []);
        const sessionId = get().current.sessionId;
        // Coming back from the background must be cheap when nothing was lost:
        // re-subscribing would replace the transcript with a fresh snapshot.
        // Only re-open when the follow stream is gone or the link was in error.
        if (sessionId && (!sessionSubscriptionLive || previous === 'error')) {
          await reopenAfterReconnect(sessionId);
        }
        const sessionsRefreshed = get().actions.refreshSessions();
        // Returning to the app is the moment a prompt asked while the screen was
        // off becomes visible again; one cheap pair of GETs keeps the phone able
        // to answer whatever the desktop is still waiting on.
        void get().actions.refreshPrompts();
        // Tailscale re-negotiates direct/relay on its own; the row follows the link.
        void get().actions.refreshLink();
        // 离线档案：回到前台是「补齐持续下载」最要紧的一刻 —— 息屏/切走那段时间
        // 新回复就写在这里，用户重新打开 App 时看到的就是最新的。
        void sessionsRefreshed.then(() => get().actions.archiveCatchUp());
      } catch (error) {
        const current = (get().connection.baseUrl ?? '').toLowerCase();
        // The address in use is gone: try every other one before showing a
        // banner the user cannot act on. A phone that turned Tailscale off but
        // sits on the home Wi-Fi lands on the LAN address this way.
        for (const other of known) {
          if (other.toLowerCase() === current) continue;
          if (token !== null && await switchOrigin(other, token)) {
            void get().actions.refreshSessions();
            return;
          }
        }
        setConnectionError(describeError(error));
      }
    },

    async disconnect() {
      sessionGeneration += 1;
      activeToken = null;
      resetOriginRace();
      flushAssistantFrames();
      const sessionId = get().current.sessionId;
      const active = client;
      if (active && sessionId) {
        try {
          await active.closeSession(sessionId);
        } catch {
          // Best effort: the token is about to be dropped anyway.
        }
      }
      detachClient();
      // 离开当前这台：清掉它留在内存里的档案 / 下载任务 / 设置（磁盘上各自保留）。
      resetArchiveHostState();
      const currentHostId = activeHostId;
      activeDeviceId = undefined;
      if (currentHostId !== undefined) {
        // 多电脑：只移除当前这台电脑，别的电脑保留；还有别的就切过去。
        await clearHostToken(currentHostId);
        const remaining = await removeHostRecord(currentHostId);
        activeHostId = undefined;
        const defaultId = await loadDefaultHostId();
        if (defaultId === currentHostId) await saveDefaultHostId(null);
        // 配对删掉，但这台电脑的离线快照 / 档案 / 设置留在 App 里（用户 2026-12-23：
        // 快照、下载、设置都存软件里，按设备绑定，不能因为断开就没了）。
        await Promise.all([clearToken(), clearConnectionMeta()]);
        set({
          connection: { status: 'idle' },
          sessions: [],
          workspaces: undefined,
          sessionsLoading: false,
          sessionsError: undefined,
          current: createEmptyCurrent(),
          approvals: [],
          questions: [],
          models: undefined,
          host: undefined,
          devices: [],
          panel: undefined,
          link: undefined,
          account: undefined,
          offlineSince: undefined,
          hostChooser: undefined,
          hosts: summarizeHosts(remaining, {
            online: {},
            defaultHostId: defaultId === currentHostId ? null : defaultId,
          }),
        });
        if (remaining.length > 0) {
          const next = remaining.find((record) => record.id === (defaultId === currentHostId ? null : defaultId)) ?? remaining[0];
          if (next !== undefined) await get().actions.switchHost(next.id);
        } else {
          void saveActiveHostId(null);
          setActiveHostKey(undefined);
        }
        return;
      }
      await Promise.all([clearToken(), clearConnectionMeta()]);
      void saveActiveHostId(null);
      setActiveHostKey(undefined);
      set({
        connection: { status: 'idle' },
        sessions: [],
        workspaces: undefined,
        sessionsLoading: false,
        sessionsError: undefined,
        current: createEmptyCurrent(),
        approvals: [],
        questions: [],
        models: undefined,
        host: undefined,
        devices: [],
        panel: undefined,
        link: undefined,
        account: undefined,
        hostChooser: undefined,
      });
    },

    async switchHost(id) {
      if (id === activeHostId && client && clientHostId === id) return;
      const records = await loadHosts();
      const record = records.find((item) => item.id === id);
      if (record === undefined) throw new Error('找不到这台电脑');
      let token = await loadHostToken(id);
      if (token === null) {
        // 从更早的单电脑版本迁过来的令牌可能还只在旧 key 里。
        token = await loadToken();
        if (token !== null) await saveHostToken(id, token);
      }
      if (token === null) throw new Error('这台电脑需要重新配对');
      // 用户手动选中就固定住这台（enterHost 里也会落盘）：连不上也停在它的离线数据上。
      const epoch = hostSwitchEpoch + 1;
      await enterHost(id);
      if (hostSwitchEpoch !== epoch) return;
      await openStoredHost(metaFromHost(record), token, id);
    },

    async renameHost(id, alias) {
      const records = await loadHosts();
      const index = records.findIndex((item) => item.id === id);
      if (index === -1) return;
      const next = { ...records[index]! };
      const trimmed = typeof alias === 'string' ? alias.trim().slice(0, 60) : '';
      if (trimmed.length === 0) delete next.alias;
      else next.alias = trimmed;
      records[index] = next;
      await saveHosts(records);
      const defaultId = await loadDefaultHostId();
      set({ hosts: summarizeHosts(records, { online: hostOnlineMap(), defaultHostId: defaultId, activeHostId }) });
    },

    async setDefaultHost(id) {
      const records = await loadHosts();
      const target = id !== null && records.some((item) => item.id === id) ? id : null;
      await saveDefaultHostId(target);
      // 设默认是用户手动指定要打开哪台：同步固定住它（下次启动不再被旧的选择带走）。
      if (target !== null) void saveActiveHostId(target);
      set({ hosts: summarizeHosts(records, { online: hostOnlineMap(), defaultHostId: target, activeHostId }) });
    },

    async removeHost(id) {
      const records = await loadHosts();
      if (!records.some((item) => item.id === id)) return;
      await clearHostToken(id);
      const remaining = await removeHostRecord(id);
      const defaultId = await loadDefaultHostId();
      if (defaultId === id) await saveDefaultHostId(null);
      const pinnedId = await loadActiveHostId();
      if (pinnedId === id) void saveActiveHostId(null);
      if (id === activeHostId) {
        if (remaining.length > 0) {
          set({
            hosts: summarizeHosts(remaining, {
              online: hostOnlineMap(),
              defaultHostId: defaultId === id ? null : defaultId,
              activeHostId,
            }),
          });
          await get().actions.switchHost(remaining[0]!.id);
        } else {
          activeHostId = undefined;
          activeDeviceId = undefined;
          resetArchiveHostState();
          setActiveHostKey(undefined);
          sessionGeneration += 1;
          activeToken = null;
          detachClient();
          // 同样只删配对，不删这台电脑留在 App 里的快照 / 档案 / 设置。
          await Promise.all([clearToken(), clearConnectionMeta()]);
          set({
            connection: { status: 'idle' },
            sessions: [],
            workspaces: undefined,
            sessionsLoading: false,
            sessionsError: undefined,
            current: createEmptyCurrent(),
            approvals: [],
            questions: [],
            models: undefined,
            host: undefined,
            devices: [],
            panel: undefined,
            link: undefined,
            account: undefined,
            offlineSince: undefined,
            hostChooser: undefined,
            hosts: summarizeHosts(remaining, {
              online: hostOnlineMap(),
              defaultHostId: defaultId === id ? null : defaultId,
              activeHostId: undefined,
            }),
          });
        }
        return;
      }
      set({
        hosts: summarizeHosts(remaining, {
          online: hostOnlineMap(),
          defaultHostId: defaultId === id ? null : defaultId,
          activeHostId,
        }),
      });
    },

    dismissHostChooser() {
      set({ hostChooser: undefined });
    },

    async refreshHosts() {
      const records = await loadHosts();
      const probes = await Promise.all(records.map((record) => probeHost(record)));
      const merged = probes.map((probe) => probe.record);
      const onlineMap: Record<string, boolean> = {};
      for (const probe of probes) {
        onlineMap[probe.record.id] = probe.online;
        if (probe.online) void upsertHost(probe.record);
      }
      const defaultId = await loadDefaultHostId();
      set({ hosts: summarizeHosts(merged, { online: onlineMap, defaultHostId: defaultId, activeHostId }) });
    },

    async refreshSessions() {
      const active = client;
      if (!active || clientHostId !== activeHostId) return;
      set({ sessionsLoading: true, sessionsError: undefined });
      try {
        const catalog = await readSessionCatalog((cursor) => active.listSessions({ limit: 100, cursor }));
        if (client !== active || clientHostId !== activeHostId) return;
        set({ ...catalog, sessionsLoading: false, offlineSince: undefined });
        // 「持续下载全部」开着：新出现的对话自动开始存。
        scheduleAutoFollow();
        // 列表里的 running 字段也可能是刚恢复窗口时才知道的：顺手对齐后台
        // 追更订阅（状态帧丢失时这是第二个入口）。
        reconcileArchiveLiveFollows();
        // 勾了「自动删除无效会话」：拿到完整列表后顺手清掉已经失效的档案。
        void pruneOrphanArchives();
        // Keep a last-known list on the phone so the app can still open when the
        // computer is off (see offline-cache.ts).
        void saveOfflineSnapshot({ host: get().host, sessions: catalog.sessions, workspaces: catalog.workspaces }, activeHostId);
        // The host just answered: drop a banner left over from a transient drop.
        markLinkHealthy();
      } catch (error) {
        if (client !== active) return;
        set({ sessionsLoading: false, sessionsError: describeError(error) });
        if (isApiError(error) && error.code === 'unauthorized') setConnectionError('认证已失效，请重新配对');
      }
    },

    async createSession(options) {
      const active = requireClient();
      // With no project picked, send nothing: the plugin then continues in the
      // project of the most recent conversation (0.3.11+). host.defaultCwd is
      // DSH's process directory rather than a registered project, so sending it
      // made every "新建会话" start life as an unnamed 未分组 draft.
      const payload: CreateSessionOptions = options ?? {};
      const result = await active.createSession(payload);
      if (!result || typeof result.sessionId !== 'string') {
        throw new ApiError(0, 'internal', 'Host 未返回新会话 id');
      }
      void get().actions.refreshSessions();
      return result.sessionId;
    },

    async archiveSession(sessionId) {
      const active = requireClient();
      await active.archive(sessionId);
      // Drop the row immediately: the archive set is durable, so a refresh would
      // only confirm what the user just saw disappear.
      set((state) => ({ sessions: removeSessionRow(state.sessions, sessionId) }));
      void get().actions.refreshSessions();
    },

    async forkSession(sessionId, atSeq) {
      const result = await requireClient().forkSession(sessionId, { atSeq, requestId: randomUuid() });
      void get().actions.refreshSessions();
      return result;
    },
    async loadMessageFeedback(sessionId) {
      return (await requireClient().messageFeedback(sessionId)).items ?? [];
    },
    async rateMessage(sessionId, messageId, rating, ifVersion) {
      return requireClient().messageFeedback(sessionId, { messageId, rating, ifVersion });
    },

    async openSession(id) {
      const generation = ++sessionGeneration;
      // A fresh visit gets its own one-shot transcript fill.
      autoFillSessionId = undefined;
      // 换了一条对话：上一轮记下的「已被摘除的排队项」不再有意义。
      inboxConsumed = new Set<string>();
      // Until the host confirms the new subscription there is no live stream.
      sessionSubscriptionLive = false;
      flushAssistantFrames();
      const active = requireClient();
      const row = get().sessions.find((item) => item.sessionId === id);
      const previousId = get().current.sessionId;
      // 用户亲自进了这条会话：当前页面的订阅归 openSession()，后台追更
      // 记录先摘掉；否则 reconcile 会以为还由它管着。
      archiveLiveSubs.delete(id);
      if (previousId && previousId !== id) {
        // Opening another session must not leave the old subscription open
        // (P2-3): the host would keep streaming it to this device.
        void active.closeSession(previousId).catch(() => undefined);
      }
      const staged = get().approvals.filter(
        (approval) => !approval.sessionId || approval.sessionId === id,
      );
      const stagedQuestions = get().questions.filter(
        (question) => !question.sessionId || question.sessionId === id,
      );
      set((state) => ({
        current: {
          ...createEmptyCurrent(),
          sessionId: id,
          title: row?.title ?? undefined,
          model: row?.model ?? undefined,
          cwd: row?.cwd,
          running: row?.running === true,
          active: row?.active !== false,
          loading: true,
          pendingApprovals: staged,
          pendingQuestions: stagedQuestions,
        },
        connection: { ...state.connection, status: state.connection.status === 'error' ? 'error' : state.connection.status },
      }));
      if (!get().models) void get().actions.loadModels();
      // 已经下载过、而且电脑上没有新内容：先把本地档案铺上去，别让用户盯着骨架屏
      // 等那一圈请求（0.4.65）。确认档案最新时读完再开订阅（见下）；其它情况
      // 仍与网络并行，谁先到就先用谁。
      const archive = get().archives[id];
      const archiveFresh = shouldSeedArchive({
        entry: archive,
        rowUpdatedAt: row?.updatedAt,
        behind: get().archiveBehind[id] === true,
        archiveHostId: archive?.hostId,
        currentHostId: get().host?.hostId,
      });
      const seedTask = seedArchiveEvents(active, id, generation, row?.updatedAt);
      // 本地档案已经确认是最新的：先让它把整段历史铺好，再向电脑要一个
      // 只带最新消息的小快照（订阅仍然是实时的）。否则电脑默认会按
      // 60 条消息 + 一整轮窗口回一个 2-5 MB 的快照，进对话先冻一下。
      // 必须先等铺完：快照一到就把 loading 置 false，铺档案会因此放弃，
      // 那样两者都没把完整历史放上去。
      if (archiveFresh) await seedTask;
      // The detail read and the follow subscription are independent requests:
      // starting them together lets the transcript stream while the header is
      // still on the wire. allSettled keeps each failure local, so a bad
      // GET /v1/sessions/:id can never cancel the subscription (or vice versa).
      const [detail, opened] = await Promise.allSettled([
        active.getSession(id),
        // Keep the opening page SMALL. Measured against the host: asking for
        // 200 with a turnWindow of {minMessages:160} came back as 547 messages /
        // 4.5 MB — DSH walks back past the turn boundary, and parsing that on a
        // phone froze the UI with nothing drawn. The first screen is filled in
        // afterwards by the one-shot /history pass in applySnapshot(), which is
        // bounded by INITIAL_PAGE_MESSAGES.
        active.openSession(id, archiveFresh ? {
          maxMessages: 1,
          turnWindow: { minMessages: 1, minTurns: 1 },
          assistantStream: true,
        } : undefined),
      ]);
      if (client !== active || get().current.sessionId !== id || generation !== sessionGeneration) return;
      if (opened.status === 'fulfilled') sessionSubscriptionLive = true;
      // Opening resets the silence clock: the snapshot is the frame we expect next.
      markSessionOpened();
      if (detail.status === 'fulfilled') {
        const value = detail.value;
        set((state) => ({ current: { ...state.current,
          active: typeof value.state?.active === 'boolean' ? value.state.active : state.current.active,
          running: typeof value.state?.running === 'boolean' ? value.state.running : state.current.running,
          cwd: value.header?.cwd ?? state.current.cwd,
        } }));
      }
      const failure = opened.status === 'rejected'
        ? opened.reason
        : detail.status === 'rejected' ? detail.reason : undefined;
      if (failure !== undefined) {
        // Whatever did succeed stays: a merged detail still updates the header,
        // and a live subscription keeps streaming events into the transcript.
        set((state) => state.current.sessionId !== id || client !== active || generation !== sessionGeneration ? {} : ({
          current: { ...state.current, loading: false, error: describeError(failure) },
        }));
      }
      // A reconnect during a pending question would otherwise lose the batch:
      // approvals are never re-fetched, questions are (host permitting).
      if (opened.status === 'fulfilled' && generation === sessionGeneration) await get().actions.refreshPrompts();
      // The transcript arrives on the event stream; a buffering proxy may never
      // deliver it, so fall back to the history tail instead of spinning forever.
      // Not awaited: opening the screen must not wait on a fallback that only
      // matters when the stream is already broken.
      if (opened.status === 'fulfilled' && generation === sessionGeneration) void fillFromHistory(active, id, 1200);
      // 打开会话时也补一次档案增量：从上次记到的地方接上（本机订阅只覆盖「从现在起」）。
      if (generation === sessionGeneration) void catchUpArchive(id);
      // 刚才离开的那条如果还在跑，切到后台追更；新开的这条不再重复订阅。
      reconcileArchiveLiveFollows();
      void get().actions.refreshQueue();
      void get().actions.loadCommands();
    },

    loadChanges(sessionId, seq) { return requireClient().changes(sessionId, seq); },
    loadDiff(sessionId, seq, index) { return requireClient().diff(sessionId, seq, index); },
    readFile(sessionId, path) { return requireClient().readFile(sessionId, path); },
    async loadOlderHistory() {
      const generation = sessionGeneration;
      const active = client;
      const sessionId = get().current.sessionId;
      if (!active || !sessionId) return;
      const { cursor, hasMore, loading } = get().current;
      if (loading || hasMore === false) return;
      if (typeof cursor !== 'number' || cursor <= 0) return;
      // One tap → OLDER_PAGE_MESSAGES *messages*, delivered in chunks so no single
      // request carries a multi-megabyte page.
      //
      // The budget used to be counted in requests ("4 × 50 = 200"), which assumed
      // every request comes back with exactly what was asked for. The host decides
      // that — a page is message-aligned and may come back shorter — and the loop
      // then gave up after the first one, which is why 150 and 200 felt identical.
      // It now counts the messages it actually received.
      const collected: SessionEvent[] = [];
      let boundary = cursor;
      let more: boolean = true;
      let failure: unknown = null;
      let got = 0;
      let requests = 0;
      let stalled = 0;
      while (more && got < OLDER_PAGE_MESSAGES && requests < OLDER_MAX_REQUESTS) {
        requests += 1;
        const want = Math.min(OLDER_CHUNK_MESSAGES, Math.max(1, OLDER_PAGE_MESSAGES - got));
        let page;
        try {
          page = await active.history(sessionId, { beforeSeq: Math.max(0, boundary - 1), maxMessages: want });
        } catch (error) {
          // Keep whatever already arrived: the next tap continues from there.
          if (collected.length === 0) failure = error;
          break;
        }
        if (client !== active || get().current.sessionId !== sessionId || generation !== sessionGeneration) return;
        const older = replaceEvents(page.records);
        if (older.length === 0) {
          more = false;
          break;
        }
        collected.push(...older);
        const added = countMessageEvents(older);
        got += added;
        // A page of pure tool/delta events carries no message: stop after two in a
        // row instead of walking the whole session backwards.
        stalled = added === 0 ? stalled + 1 : 0;
        if (stalled >= 2) break;
        const next = historyBoundary(older, page.cursor);
        more = page.hasMore === true && next !== null && next < boundary;
        if (next !== null) boundary = next;
      }
      if (collected.length === 0) {
        if (failure !== null) {
          set((state) => state.current.sessionId !== sessionId || client !== active || generation !== sessionGeneration ? {} : ({ current: { ...state.current, error: describeError(failure) } }));
        } else {
          set((state) => ({ current: { ...state.current, hasMore: false } }));
        }
        return;
      }
      set((state) => ({
        current: {
          ...state.current,
          events: mergeEventLists(collected, state.current.events),
          cursor: historyBoundary(collected, boundary),
          hasMore: more && (historyBoundary(collected, boundary) ?? cursor) < cursor,
        },
      }));
    },

    async closeSession() {
      sessionGeneration += 1;
      sessionSubscriptionLive = false;
      flushAssistantFrames();
      const sessionId = get().current.sessionId;
      const active = client;
      // Release UI ownership before awaiting the network. Navigating to a
      // child can open its snapshot while the previous close is in flight.
      set({ current: createEmptyCurrent() });
      if (active && sessionId) {
        try {
          await active.closeSession(sessionId);
        } catch {
          // Closing is best effort: leaving the screen must not block.
        }
      }
      // 离开会话页后它如果还在跑，交给后台追更订阅继续收内容。
      reconcileArchiveLiveFollows();
    },

    async sendPrompt(text, options) {
      const trimmed = (text ?? '').trim();
      const images = options?.images ?? [];
      if (!trimmed && images.length === 0) return;
      const sessionId = get().current.sessionId;
      if (!sessionId) throw new Error('尚未打开会话');
      // A `/…` line the host knows addresses a command, not the model: DSH runs
      // it locally and logs command/run + command/done, so no prompt bubble is
      // created and nothing is queued. Images always mean a prompt.
      if (images.length === 0 && matchCommand(trimmed, get().current.commands) !== undefined) {
        await get().actions.runCommand(trimmed);
        return;
      }
      const mode = options?.mode ?? 'queue';
      // A 'queue' send during a running turn is held by the host until the next
      // turn and listed in the 「排队中」 strip, which is its confirmation. An
      // optimistic bubble there would show the same text twice — once in the
      // strip, once as 发送中… at the bottom — until the host echoes it. Every
      // other send keeps the bubble, because it carries sending → failed →
      // tap-to-retry (steer lands in the running turn, idle starts a new one).
      const optimistic = !(mode === 'queue' && get().current.running === true);
      const requestId = randomUuid();
      const pending: PendingUser = {
        requestId,
        text: trimmed || '（图片 ×' + images.length + '）',
        time: Date.now(),
        status: 'sending',
        images,
      };
      set((state) => ({
        current: {
          ...state.current,
          error: undefined,
          pendingUser: optimistic ? [...state.current.pendingUser, pending] : state.current.pendingUser,
          imagePreviews: { ...state.current.imagePreviews, [requestId]: images },
        },
      }));
      const active = requireClient();
      const clientTimeZone = getClientTimeZone();
      const basePayload = {
        requestId,
        mode,
        content: [
          ...(trimmed ? [{ type: 'text' as const, text: trimmed }] : []),
          ...images.map((image) => ({
            type: 'image' as const,
            mediaType: image.mediaType,
            data: image.data,
            ...(image.name ? { name: image.name } : {}),
          })),
        ],
      };
      try {
        await active.prompt(sessionId, { ...basePayload, ...(clientTimeZone ? { clientTimeZone } : {}) });
        // A queued prompt shows up in the strip immediately, not at turn end.
        void get().actions.refreshQueue();
      } catch (error) {
        if (clientTimeZone && isClientTimeZoneError(error)) {
          // Defensive fallback: a device timezone the host rejects must not make
          // sending impossible. DSH accepts a missing clientTimeZone.
          try {
            await active.prompt(sessionId, basePayload);
            void get().actions.refreshQueue();
            return;
          } catch (retryError) {
            failSend(set, sessionId, requestId, retryError);
            return;
          }
        }
        failSend(set, sessionId, requestId, error);
      }
    },

    async cancel() {
      const sessionId = get().current.sessionId;
      if (!sessionId) return;
      try {
        await requireClient().cancel(sessionId);
      } catch (error) {
        set((state) => ({ current: { ...state.current, error: describeError(error) } }));
      }
    },

    async answerApproval(id, decision) {
      const active = requireClient();
      try {
        await active.answerApproval(id, decision);
        resolveApprovalById(id);
      } catch (error) {
        if (isApiError(error) && error.code === 'approval-gone') {
          resolveApprovalById(id);
          return;
        }
        set((state) => ({ current: { ...state.current, error: describeError(error) } }));
      }
    },

    async answerQuestion(id, submission) {
      const active = requireClient();
      try {
        await active.answerQuestion(id, submission ?? buildDeclinePayload());
        resolveQuestionById(id);
      } catch (error) {
        // The desktop answered, or the tool was cancelled/expired: drop the card
        // silently, exactly like approval-gone.
        if (isApiError(error) && error.code === 'question-gone') {
          resolveQuestionById(id);
          return;
        }
        set((state) => ({ current: { ...state.current, error: describeError(error) } }));
      }
    },

    async refreshQuestions() {
      await get().actions.refreshPrompts();
    },

    async setPresence(foreground) {
      const active = client;
      if (!active || typeof active.presence !== 'function') return;
      try {
        await active.presence(foreground);
      } catch {
        // Hosts without POST /v1/presence keep the older behaviour.
      }
    },

    async refreshPrompts() {
      const active = client;
      if (!active) return;
      // Older hosts omit the flag and never send question events; the flag is
      // only a hint, so a missing one just skips the questions half.
      const questionsSupported = get().host?.capabilities?.problemQuestions === true;
      // Only prune what we knew before the request: a prompt staged by SSE while
      // the GET is in flight must not be dropped by an older snapshot.
      const knownQuestions = get().questions.map((item) => item.id);
      const knownApprovals = get().approvals.map((item) => item.id);
      // A host (or a test double) without one of the endpoints just skips that
      // half: the stream still stages whatever it can.
      const questionRequest: Promise<{ items: Question[] }> =
        questionsSupported && typeof active.questions === 'function'
          ? active.questions()
          : Promise.reject(new Error('questions unsupported'));
      const approvalRequest: Promise<{ items: Approval[] }> = typeof active.approvals === 'function'
        ? active.approvals()
        : Promise.reject(new Error('approvals unsupported'));
      const [questionPage, approvalPage] = await Promise.allSettled([questionRequest, approvalRequest]);
      if (client !== active) return;
      const questions = questionPage.status === 'fulfilled' && Array.isArray(questionPage.value?.items)
        ? questionPage.value.items.filter((item) => typeof item?.id === 'string')
        : undefined;
      const approvals = approvalPage.status === 'fulfilled' && Array.isArray(approvalPage.value?.items)
        ? approvalPage.value.items.filter((item) => typeof item?.id === 'string')
        : undefined;
      if (questions === undefined && approvals === undefined) return;
      set((state) => {
        const sessionId = state.current.sessionId;
        const nextQuestions = questions === undefined
          ? state.questions
          : reconcilePrompts(state.questions, questions, knownQuestions, mergeQuestion);
        const nextApprovals = approvals === undefined
          ? state.approvals
          : reconcilePrompts(state.approvals, approvals, knownApprovals, mergeApproval);
        return {
          questions: nextQuestions,
          approvals: nextApprovals,
          current: { ...state.current,
            pendingQuestions: nextQuestions.filter((item) => !item.sessionId || item.sessionId === sessionId),
            pendingApprovals: nextApprovals.filter((item) => !item.sessionId || item.sessionId === sessionId),
          },
        };
      });
    },

    async selectModel(selection) {
      const sessionId = get().current.sessionId;
      // 新对话还没有会话：先记住，等会话建好后应用（2026-12-06 用户反馈：
      // 新对话只能选默认模型）。
      if (!sessionId) {
        set({ draftModel: selection });
        return;
      }
      try {
        const result = await requireClient().selectModel(sessionId, selection);
        const selected = result?.selected && typeof result.selected.provider === 'string' ? result.selected : selection;
        set((state) => ({
          current: state.current.sessionId === sessionId ? { ...state.current, model: selected } : state.current,
          sessions: state.sessions.map((row) =>
            row.sessionId === sessionId ? { ...row, model: selected } : row,
          ),
        }));
      } catch (error) {
        set((state) => ({ current: { ...state.current, error: describeError(error) } }));
      }
    },

    async loadModels() {
      if (!client) return;
      try {
        const catalog = await client.models();
        set({ models: catalog });
      } catch (error) {
        set((state) => ({ current: { ...state.current, error: describeError(error) } }));
      }
    },

    async loadTeamMode() {
      const sessionId = get().current.sessionId;
      if (!sessionId || !client) return;
      try {
        const mode = await client.teamMode(sessionId);
        set((state) => state.current.sessionId === sessionId
          ? { current: { ...state.current, teamEnabled: mode.available ? mode.enabled : undefined } }
          : state);
      } catch {
        // Older plugins have no /team endpoint; keep the toggle hidden.
        set((state) => ({ current: { ...state.current, teamEnabled: undefined } }));
      }
    },

    async setTeamMode(enabled) {
      const sessionId = get().current.sessionId;
      if (!sessionId || !client) return;
      try {
        const result = await client.setTeamMode(sessionId, enabled);
        set((state) => state.current.sessionId === sessionId
          ? { current: { ...state.current, teamEnabled: result.enabled === true } }
          : state);
      } catch (error) {
        set((state) => ({ current: { ...state.current, error: describeError(error) } }));
      }
    },

    async refreshHost() {
      const active = client;
      if (!active) return;
      try {
        const host = await active.host();
        if (client !== active) return;
        set((state) => ({
          host,
          devices: host.devices ?? state.devices,
          connection: { ...state.connection, host },
        }));
        // 刷新主机时不带「刚探测通」的名单：以宿主这次自报的为准（顺手清掉过期地址）。
        learnHostOrigins(host);
        markLinkHealthy();
      } catch (error) {
        if (client !== active) return;
        setConnectionError(describeError(error));
      }
    },

    // The panel is optional chrome: a dead wb-proxy must never surface as a
    // connection error, so this keeps every failure to itself.
    async refreshPanel() {
      const active = client;
      if (!active) return;
      // A host without a dashboard would answer 502 every cycle: skip the trip
      // entirely unless it advertises one.
      if (get().host?.capabilities?.panels !== true) {
        set({ panel: undefined });
        return;
      }
      const panel = await active.panelSummary();
      if (client !== active) return;
      set({ panel });
    },

    // The panel password is a per-call argument from the settings screen. It is
    // not stored in Zustand, AsyncStorage, or the pairing record.
    async checkWorkBuddy(password?: string) {
      const active = client;
      if (!active) throw new Error('未连接');
      return active.workbuddyCheck(password);
    },

    async restartHost() {
      const active = client;
      if (!active) throw new Error('未连接');
      return active.restartHost();
    },

    async shutdownHost() {
      const active = client;
      if (!active) throw new Error('未连接');
      return active.shutdownHost();
    },

    async rebootHost() {
      const active = client;
      if (!active) throw new Error('未连接');
      return active.rebootHost();
    },

    // Same rule for the link probe: a host without the tailscale CLI (or an
    // older plugin that has no /v1/link) simply keeps the row hidden.
    async refreshLink() {
      const active = client;
      if (!active) return;
      if (get().host?.capabilities?.link !== true) return;
      try {
        const info = await active.link();
        if (client !== active) return;
        set({ link: info });
      } catch {
        if (client !== active) return;
        set({ link: undefined });
      }
    },

    // The account probe answers "signed out" as a normal payload, so a host that
    // never logged in still renders a card that says so.
    async refreshAccount() {
      const active = client;
      if (!active) return;
      if (get().host?.capabilities?.account !== true) return;
      try {
        const info = await active.account();
        if (client !== active) return;
        set({ account: info });
      } catch {
        if (client !== active) return;
        set({ account: undefined });
      }
    },

    async refreshDevices() {
      const active = client;
      if (!active) return;
      try {
        const result = await active.devices();
        if (client !== active) return;
        set({ devices: Array.isArray(result?.items) ? result.items : [] });
      } catch (error) {
        if (client !== active) return;
        setConnectionError(describeError(error));
      }
    },

    async removeDevice(deviceId) {
      const active = requireClient();
      const target = get().devices.find((device) => device.deviceId === deviceId);
      try {
        await active.deleteDevice(deviceId);
      } catch (error) {
        setConnectionError(describeError(error));
        throw error;
      }
      if (target?.current) {
        // Deleting the current device revokes its token (protocol 3.11).
        await get().actions.disconnect();
        return;
      }
      await get().actions.refreshDevices();
    },

    /** Absolute URL of the host's web panel; undefined while unpaired. */
    panelUrl() {
      return client?.panelUrl();
    },

    async refreshQueue() {
      const sessionId = get().current.sessionId;
      if (!sessionId || client === null) return;
      try {
        const payload = await client.getQueue(sessionId);
        // 宿主已经摘掉的行不再显示（REST 可能还没跟上，见 inboxConsumed）。
        const queue = readQueueItems(payload.queue).filter((item) => !inboxConsumed.has(item.itemId));
        set((state) => (state.current.sessionId === sessionId
          ? {
              current: {
                ...state.current,
                queue,
                // 宿主摘掉的行，「已插入」标记一起作废。
                queueInserted: insertedQueueItems(queue, landedUsers(state.current.events), state.current.queueInserted),
              },
            }
          : {}));
      } catch {
        // The queue is advisory: a failed read must never look like a dead link.
      }
    },

    async refreshContextUsage(sessionId) {
      const active = client;
      const id = sessionId ?? get().current.sessionId;
      if (active === null || id === undefined) return;
      try {
        const detail = await active.getSession(id);
        if (client !== active || get().current.sessionId !== id) return;
        const contextUsage = readContextUsage(detail.projections?.values?.contextPressure);
        if (contextUsage === undefined) return;
        set((state) => (state.current.sessionId === id
          ? { current: { ...state.current, contextUsage } }
          : {}));
      } catch {
        // Context pressure is advisory; a dropped read must never break the chat.
      }
    },

    async steerQueued(itemId) {
      const sessionId = get().current.sessionId;
      if (!sessionId || client === null) return;
      const previous = get().current.queue;
      set((state) => ({
        current: {
          ...state.current,
          queue: state.current.queue.filter((item) => item.itemId !== itemId),
        },
      }));
      try {
        const payload = await client.updateQueue(sessionId, itemId, 'steer');
        // The host does not always drop the row: it can keep it and inject it at
        // the next step. Mark it either way, so a successful steer is visible in
        // the strip even before the next state frame arrives.
        const queue = readQueueItems(payload.queue).map((item) =>
          item.itemId === itemId && item.target !== 'next-step'
            ? { ...item, target: 'next-step' as const }
            : item,
        );
        const notice = queue.some((item) => item.itemId === itemId)
          ? '已提前，下一步就插入'
          : '已插入当前这一轮';
        set((state) => (state.current.sessionId === sessionId
          ? { current: { ...state.current, queue, notice } }
          : {}));
      } catch (error) {
        // DSH refuses `steer` when the queued item is bound for the next step (it
        // will be delivered there anyway) or the turn already ended. Its own
        // desktop client swallows that rejection — so re-read the host queue and
        // report what actually happened instead of painting a red failure.
        if (isSteerUnavailable(error)) {
          await get().actions.refreshQueue();
          const pendingItem = get().current.queue.find((item) => item.itemId === itemId);
          // Three honest outcomes: the host already folded it into the running
          // turn, it is bound for the next step (it will be injected without any
          // steering), or the turn is closing and it waits for the next turn.
          const notice = pendingItem === undefined
            ? '已并入当前这一轮'
            : pendingItem.target === 'next-step'
              ? '已排进下一步，会自动插入'
              : '这一轮正在收尾，消息留在排队中';
          set((state) => ({ current: { ...state.current, notice } }));
          return;
        }
        set((state) => ({ current: { ...state.current, queue: previous, error: describeError(error) } }));
      }
    },

    async removeQueued(itemId) {
      const sessionId = get().current.sessionId;
      if (!sessionId || client === null) return;
      const previous = get().current.queue;
      set((state) => ({
        current: {
          ...state.current,
          queue: state.current.queue.filter((item) => item.itemId !== itemId),
        },
      }));
      try {
        const payload = await client.updateQueue(sessionId, itemId, 'remove');
        set((state) => (state.current.sessionId === sessionId
          ? { current: { ...state.current, queue: readQueueItems(payload.queue), notice: '已撤下' } }
          : {}));
      } catch (error) {
        if (isApiError(error) && error.code === 'not-found') {
          void get().actions.refreshQueue();
          return;
        }
        set((state) => ({ current: { ...state.current, queue: previous, error: describeError(error) } }));
      }
    },

    /**
     * Rewrite one queued message before the host sends it.
     *
     * DSH replaces the whole content with text, so a message that carried an
     * image comes back text-only — the sheet warns about that before saving.
     * Resolves true when the host accepted the edit.
     */
    async editQueued(itemId, text) {
      const sessionId = get().current.sessionId;
      if (!sessionId || client === null) return false;
      const trimmed = text.trim();
      if (trimmed.length === 0) return false;
      try {
        const payload = await client.updateQueue(sessionId, itemId, 'edit', trimmed);
        set((state) => (state.current.sessionId === sessionId
          ? { current: { ...state.current, queue: readQueueItems(payload.queue), notice: '已修改' } }
          : {}));
        return true;
      } catch (error) {
        if (isApiError(error) && error.code === 'not-found') {
          void get().actions.refreshQueue();
        } else {
          set((state) => ({ current: { ...state.current, error: describeError(error) } }));
        }
        return false;
      }
    },

    clearNotice() {
      set((state) => ({ current: { ...state.current, notice: undefined } }));
    },
    notify(text) {
      set((state) => ({ current: { ...state.current, notice: text } }));
    },

    // ---- 离线档案（下载对话）--------------------------------------------

    async archiveDownload(sessionId, mode) {
      requireClient();
      const scope = archiveScopeKey();
      const row = get().sessions.find((item) => item.sessionId === sessionId);
      const signal = { cancelled: false };
      archiveSignal = signal;
      const title = row?.title?.trim() || archiveEntry(sessionId)?.title || '未命名对话';
      set({
        archiveJob: { kind: 'session', sessionId, title, mode, phase: 'fetch', events: 0, bytes: 0, percent: 0 },
      });
      try {
        // 有档案就只补新的（省流量）；没有就整段存。forceFull 由「重新下载完整对话」传入。
        const result = await runArchiveSync(sessionId, { mode, title, projectId: row?.workspaceId ?? null, signal });
        if (scope !== archiveScopeKey()) return;
        if (result.entry === null) {
          set({ archiveJob: undefined });
          archiveNotice('这个对话还没有内容');
          return;
        }
        let final = result.entry;
        // 存好之后再决定「要不要持续」：中途失败时不会留下一个跟不上的 follow。
        // 关着开关时点「下载」只存快照；开关开着（或点的就是「持续下载」）就转持续 —— 0.4.83。
        const patched = await applyFollowIfWanted(sessionId, {
          projectId: row?.workspaceId ?? null,
          projectKey: row ? sessionProjectId(row) : undefined,
          force: mode === 'follow',
        });
        if (scope !== archiveScopeKey()) return;
        if (patched !== null) final = patched;
        set({ archiveJob: undefined });
        if (final.mode === 'follow') {
          archiveNotice('已开始持续下载（' + archiveSizeLabel(final) + '）');
        } else if (result.added === 0) {
          // 刚确认过没有新内容：推进水位线，角标才不会一直说「有新内容」。
          await confirmArchiveFresh(sessionId, scope);
          archiveNotice('已是最新（' + archiveSizeLabel(final) + '）');
        } else if (result.full) {
          archiveNotice('已保存离线档案（' + archiveSizeLabel(final) + '）');
        } else {
          archiveNotice('已下载新内容 +' + result.added + ' 条（共 ' + archiveSizeLabel(final) + '）');
        }
        if (final.mode !== 'follow') forgetArchiveLive(sessionId, { hostKey: scope });
        reconcileArchiveLiveFollows();
        void refreshArchiveUsageNow();
      } catch (error) {
        if (scope !== archiveScopeKey()) return;
        set({ archiveJob: undefined });
        if (error instanceof ArchiveCancelledError || signal.cancelled) {
          archiveNotice('已取消下载对话');
          return;
        }
        if (error instanceof ArchiveFullError) {
          archiveFullNotice(error);
          return;
        }
        throw error;
      }
    },

    async archiveRedownload(sessionId) {
      requireClient();
      const scope = archiveScopeKey();
      const row = get().sessions.find((item) => item.sessionId === sessionId);
      const signal = { cancelled: false };
      archiveSignal = signal;
      const title = row?.title?.trim() || archiveEntry(sessionId)?.title || '未命名对话';
      set({
        archiveJob: { kind: 'session', sessionId, title, mode: 'snapshot', phase: 'fetch', events: 0, bytes: 0, percent: 0 },
      });
      try {
        const result = await runArchiveSync(sessionId, {
          mode: 'snapshot',
          title,
          projectId: row?.workspaceId ?? null,
          signal,
          full: true,
        });
        if (scope !== archiveScopeKey()) return;
        // 「重新下载完整对话」也要看开关：开着持续就别把这条降回快照（0.4.83）。
        const patched = result.entry === null
          ? null
          : await applyFollowIfWanted(sessionId, {
              projectId: row?.workspaceId ?? null,
              projectKey: row ? sessionProjectId(row) : undefined,
            });
        const final = patched ?? result.entry;
        set({ archiveJob: undefined });
        archiveNotice(
          final === null ? '这个对话还没有内容' : '已重新下载完整对话（' + archiveSizeLabel(final) + '）',
        );
        if (final !== null && final.mode !== 'follow') forgetArchiveLive(sessionId, { hostKey: scope });
        reconcileArchiveLiveFollows();
        void refreshArchiveUsageNow();
      } catch (error) {
        if (scope !== archiveScopeKey()) return;
        set({ archiveJob: undefined });
        if (error instanceof ArchiveCancelledError || signal.cancelled) {
          archiveNotice('已取消下载对话');
          return;
        }
        if (error instanceof ArchiveFullError) {
          archiveFullNotice(error);
          return;
        }
        throw error;
      }
    },

    async archiveStopFollow(sessionId) {
      const scope = archiveScopeKey();
      try {
        // 记下「用户单独停过这条」：总开关开着时也不会被自动转回持续（0.4.83）。
        const patched = await patchArchiveEntry(sessionId, { mode: 'snapshot', followStopped: true }, scope);
        if (patched !== null) putArchive(sessionId, patched, scope);
      } catch (error) {
        archiveNotice('停止持续下载失败：' + describeError(error));
        return;
      }
      forgetArchiveLive(sessionId, { hostKey: scope });
      reconcileArchiveLiveFollows();
      if (scope === archiveScopeKey()) archiveNotice('已停止持续下载');
    },

    async archiveDelete(sessionId) {
      const scope = archiveScopeKey();
      const job = get().archiveJob;
      // 正在下这条：先叫停，别让它写完之后又冒出一个索引项。
      if (job !== undefined && job.kind === 'session' && job.sessionId === sessionId) archiveSignal.cancelled = true;
      try {
        await deleteArchive(sessionId, scope);
      } finally {
        dropArchive(sessionId, scope);
        clearArchiveBehind(sessionId);
        forgetArchiveLive(sessionId, { clearFile: false, hostKey: scope });
      }
      reconcileArchiveLiveFollows();
      if (scope === archiveScopeKey()) archiveNotice('已删除离线档案');
      void refreshArchiveUsageNow();
    },

    async archiveDeleteMany(sessionIds) {
      const scope = archiveScopeKey();
      const ids = [...new Set(sessionIds)];
      const removed = await deleteArchives(ids, scope);
      if (scope !== archiveScopeKey()) return removed;
      for (const id of ids) forgetArchiveLive(id, { clearFile: false });
      set((state) => {
        const next = { ...state.archives };
        const behind = { ...state.archiveBehind };
        for (const id of ids) {
          delete next[id];
          delete behind[id];
        }
        return { archives: next, archiveBehind: behind };
      });
      reconcileArchiveLiveFollows();
      if (scope === archiveScopeKey()) {
        archiveNotice(removed > 0 ? '已删除 ' + removed + ' 个离线档案' : '这些对话没有离线档案');
      }
      void refreshArchiveUsageNow();
      return removed;
    },

    async archiveDeleteManyInHost(hostId, sessionIds) {
      const ids = [...new Set(sessionIds)];
      const removed = await deleteArchives(ids, hostId);
      // 删的就是当前设备：内存里的索引和角标也一起清掉。
      if (hostId === archiveScopeKey()) {
        for (const id of ids) forgetArchiveLive(id, { clearFile: false, hostKey: hostId });
        set((state) => {
          const next = { ...state.archives };
          const behind = { ...state.archiveBehind };
          for (const id of ids) {
            delete next[id];
            delete behind[id];
          }
          return { archives: next, archiveBehind: behind };
        });
        reconcileArchiveLiveFollows();
        if (removed > 0) archiveNotice('已删除 ' + removed + ' 个离线档案');
      }
      void refreshArchiveUsageNow();
      return removed;
    },

    async archiveSetProjectFollow(projectId, name, rows, enabled) {
      const scope = archiveScopeKey();
      const map = await saveFollowedProject(projectId, enabled, scope);
      if (scope !== archiveScopeKey()) return;
      set({ followProjects: map });
      if (enabled) {
        if (rows.length > 0) {
          await get().actions.archiveDownloadProject(rows, name, 'follow', { projectKey: projectId })
            .catch(() => undefined);
        }
        scheduleAutoFollow();
        reconcileArchiveLiveFollows();
        return;
      }
      await get().actions.archiveStopFollowMany(rows.map((row) => row.sessionId)).catch(() => undefined);
      reconcileArchiveLiveFollows();
    },

    async setArchiveFollowAll(enabled) {
      const scope = archiveScopeKey();
      set({ archiveFollowAll: enabled });
      void saveArchiveFollowAll(enabled, scope);
      if (enabled) {
        // 先把现在这些全部转成持续，再让以后新建的也自动进来。
        if (get().sessions.length > 0) {
          await get().actions.archiveDownloadAll('follow').catch(() => undefined);
        }
        scheduleAutoFollow();
        reconcileArchiveLiveFollows();
        return;
      }
      const following = Object.keys(get().archives).filter((id) => get().archives[id]?.mode === 'follow');
      if (following.length > 0) await get().actions.archiveStopFollowMany(following).catch(() => undefined);
      reconcileArchiveLiveFollows();
    },

    async setArchiveAutoDeleteOrphans(enabled) {
      const scope = archiveScopeKey();
      set({ archiveAutoOrphans: enabled });
      void saveArchiveAutoDeleteOrphans(enabled, scope);
      // 刚勾上就立刻清一次，用户不用等到下次刷新。
      if (enabled) await pruneOrphanArchives().catch(() => undefined);
    },

    /**
     * 改总量上限（设置页「上限」）。调大时顺手把「当时满了」的档案放开（0.4.82）：
     * 以前那个截断标记是永久的，调大上限也下不动。
     */
    async setArchiveLimit(bytes) {
      const scope = archiveScopeKey();
      const previous = archiveTotalLimit(scope);
      const applied = await saveArchiveTotalLimit(bytes, scope);
      if (applied > previous) await resumeLiftedArchives(scope);
      return applied;
    },

    async archiveDownloadAll(mode = 'snapshot', options) {
      // 当前列表就是全部可见对话：当成一个叫「全部对话」的项目跑同一套流程。
      const rows = get().sessions.filter((row) => typeof row.sessionId === 'string' && row.sessionId.length > 0);
      return get().actions.archiveDownloadProject(rows, '全部对话', mode, options);
    },

    async archiveDownloadProject(rows, label, mode = 'snapshot', options) {
      const list = rows.filter((row) => typeof row.sessionId === 'string' && row.sessionId.length > 0);
      if (list.length === 0) return { total: 0, done: 0, skipped: 0, failed: 0, cancelled: false };
      requireClient();
      const scope = archiveScopeKey();
      const signal = { cancelled: false };
      archiveSignal = signal;
      let done = 0;
      let skipped = 0;
      let failed = 0;
      const publish = (currentTitle?: string): void => {
        set({
          archiveJob: {
            kind: 'project',
            label,
            total: list.length,
            done,
            skipped,
            failed,
            ...(currentTitle === undefined ? {} : { currentTitle }),
            ...(signal.cancelled ? { cancelling: true } : {}),
          },
        });
      };
      publish();
      try {
        for (const row of list) {
          if (signal.cancelled || scope !== archiveScopeKey()) break;
          const title = row.title?.trim() || archiveEntry(row.sessionId)?.title || '未命名对话';
          publish(title);
          // 空会话（刚建没发过消息）直接跳过：存一份 0 条的档案只会占索引。
          if (row.blank === true) {
            skipped += 1;
            publish();
            continue;
          }
          try {
            // 已有档案的会话同样只补新的（项目级也一样省流量）。
            const result = await runArchiveSync(row.sessionId, {
              mode,
              title,
              projectId: row.workspaceId ?? null,
              quiet: true,
              signal,
              full: options?.full === true,
            });
            if (scope !== archiveScopeKey()) break;
            if (result.entry === null) {
              skipped += 1;
            } else {
              // 项目级也一样：开关（全局/项目）开着就转持续，不只是「这次选了持续」（0.4.83）。
              await applyFollowIfWanted(row.sessionId, {
                projectId: row.workspaceId ?? null,
                projectKey: options?.projectKey ?? sessionProjectId(row as SessionRow),
                force: mode === 'follow',
              });
              done += 1;
            }
          } catch (error) {
            if (error instanceof ArchiveCancelledError) break;
            failed += 1;
          }
          publish();
        }
      } finally {
        if (scope === archiveScopeKey()) set({ archiveJob: undefined });
        const tail = [
          done + '/' + list.length,
          skipped > 0 ? '跳过 ' + skipped : '',
          failed > 0 ? failed + ' 个失败' : '',
        ].filter((part) => part.length > 0).join('，');
        if (scope === archiveScopeKey()) {
          archiveNotice(
            signal.cancelled
              ? '已取消（完成 ' + tail + '）'
              : '项目' + (mode === 'follow' ? '持续下载已开启' : '下载完成') + ' ' + tail,
          );
        }
        reconcileArchiveLiveFollows();
        void refreshArchiveUsageNow();
      }
      return { total: list.length, done, skipped, failed, cancelled: signal.cancelled };
    },

    async archiveDeleteAll() {
      const scope = archiveScopeKey();
      archiveSignal.cancelled = true;
      const removed = await deleteAllArchives(scope);
      if (scope !== archiveScopeKey()) return removed;
      forgetAllArchiveLive({ clearFile: false });
      set({ archives: {}, archiveBehind: {} });
      reconcileArchiveLiveFollows();
      if (scope === archiveScopeKey()) {
        archiveNotice(removed > 0 ? '已清空 ' + removed + ' 个离线档案' : '没有离线档案');
      }
      void refreshArchiveUsageNow();
      return removed;
    },

    async archiveStopFollowMany(sessionIds) {
      const scope = archiveScopeKey();
      const ids = [...new Set(sessionIds)];
      let changed = 0;
      const stopped: string[] = [];
      for (const id of ids) {
        const entry = get().archives[id];
        if (entry === undefined || entry.mode !== 'follow') continue;
        try {
          const patched = await patchArchiveEntry(id, { mode: 'snapshot' }, scope);
          if (patched !== null) {
            putArchive(id, patched, scope);
            changed += 1;
            stopped.push(id);
          }
        } catch {
          // 一条失败不影响其它；提示里说明条数即可。
        }
      }
      for (const id of stopped) forgetArchiveLive(id, { hostKey: scope });
      reconcileArchiveLiveFollows();
      if (scope === archiveScopeKey()) {
        archiveNotice(changed > 0 ? '已停止 ' + changed + ' 个对话的持续下载' : '这些对话没有在持续下载');
      }
      return changed;
    },

    archiveCancel() {
      archiveSignal.cancelled = true;
      set((state) => {
        const job = state.archiveJob;
        if (job === undefined) return {};
        return { archiveJob: { ...job, cancelling: true } };
      });
    },

    async archiveCatchUp(sessionId) {
      const scope = archiveScopeKey();
      if (sessionId !== undefined) {
        await catchUpArchive(sessionId);
        return;
      }
      const ids = Object.entries(get().archives)
        .filter(([, entry]) => entry.mode === 'follow' && !entry.truncated)
        .map(([id]) => id);
      for (const id of ids) {
        if (scope !== archiveScopeKey()) return;
        if (get().archives[id] === undefined) continue;
        await catchUpArchive(id);
      }
    },

    async refreshArchives() {
      const scope = archiveScopeKey();
      await hydrateArchives(scope);
      if (scope !== archiveScopeKey()) return;
      // 打开设置页时如果已开着自动清理，顺便清一次（列表已加载的前提下）。
      void pruneOrphanArchives();
      void refreshArchiveUsageNow();
    },

    async refreshArchiveUsage() {
      await refreshArchiveUsageNow();
    },

    async refreshDrafts() {
      const scope = getActiveHostKey();
      const ids = await listDraftSessionIds();
      if (scope !== getActiveHostKey()) return;
      const next: Record<string, true> = {};
      for (const id of ids) next[id] = true;
      set({ draftIds: next });
    },

    setLinePrefs(prefs, save) {
      const normalized = normalizeLinePrefs(prefs);
      set({ linePrefs: normalized, linePrefsSaved: save });
      // 只对这次有效时要清掉旧的永久设置，否则下次启动又把旧的捡回来。
      if (save) void saveLinePrefs(normalized);
      else void clearLinePrefs();
      // 立即按新顺序挑一次（用户可能就是想让当前连接换线）。
      void get().actions.resume();
    },

    async resetLinePrefs() {
      set({ linePrefs: { order: [...DEFAULT_LINE_PREFS.order] }, linePrefsSaved: false });
      await clearLinePrefs();
      void get().actions.resume();
    },

    async loadCommands() {
      const sessionId = get().current.sessionId;
      const active = client;
      if (!sessionId || active === null) return;
      try {
        const payload = await active.commands(sessionId);
        if (client !== active || get().current.sessionId !== sessionId) return;
        set((state) => ({ current: { ...state.current, commands: readCommandCatalog(payload?.items) } }));
      } catch {
        // An older host has no /commands route (503) or lost the session: the
        // composer then simply offers no suggestions and sends `/…` as text.
      }
    },

    async runCommand(line) {
      const trimmed = (line ?? '').trim();
      if (!trimmed.startsWith('/')) return;
      const sessionId = get().current.sessionId;
      if (!sessionId) throw new Error('尚未打开会话');
      const active = requireClient();
      set((state) => ({ current: { ...state.current, error: undefined } }));
      try {
        const result = await active.runCommand(sessionId, trimmed);
        // DSH logs nothing for a line it does not resolve, so the phone has to
        // say so itself; the desktop prints the same thing under the composer.
        if (result?.matched === false) {
          const name = trimmed.split(/\s+/)[0];
          set((state) => ({ current: { ...state.current, notice: '未知指令 ' + name } }));
        }
      } catch (error) {
        set((state) => ({ current: { ...state.current, error: describeError(error) } }));
      }
    },

    clearError() {
      set((state) => ({
        connection: { ...state.connection, error: undefined },
        sessionsError: undefined,
        current: { ...state.current, error: undefined },
      }));
    },
  };

  return {
    connection: { status: 'idle' },
    hosts: [],
    sessions: [],
    workspaces: undefined,
    sessionsLoading: false,
    sessionsError: undefined,
    current: createEmptyCurrent(),
    approvals: [],
    questions: [],
    models: undefined,
    host: undefined,
    devices: [],
    archives: {},
    archiveUsage: { devices: 0, sessions: 0, bytes: 0, byHost: {} },
    archiveBehind: {},
    draftIds: {},
    archiveFollowAll: false,
    archiveAutoOrphans: false,
    followProjects: {},
    archiveJob: undefined,
    linePrefs: { order: [...DEFAULT_LINE_PREFS.order] } as LinePrefs,
    linePrefsSaved: false,
    actions,
  };
});
