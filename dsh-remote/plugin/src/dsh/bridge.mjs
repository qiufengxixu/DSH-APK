/**
 * DSH bridge: the only part of the plugin that touches DeepSeek Harness services.
 * Verified against DSH 0.2.2-rc.1 in a real host (see docs/wire-events.md):
 *  - ctx.get('sessionController') methods are callable in-process; they take a
 *    plain request object plus a trailing AbortSignal.
 *  - controller.follow(...) yields {type:'snapshot'|'event'|'assistant-stream'}.
 *  - Host events: api-session/added|removed|status|activity, agent/created.
 *  - Approvals are answered through an agent-scoped 'approval/request' waterfall
 *    listener on the live Agent context (payload.agent.ctx).
 */
import { closeSync, createReadStream, openSync, readFileSync, readSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path';
import { stat as statFile } from 'node:fs/promises';

const DEFAULT_APPROVAL_TIMEOUT_MS = 90000;
/**
 * How long the phone keeps its own copy of a question before the card is
 * withdrawn. 0 (the default) means "no timer": the question stays answerable on
 * both surfaces until someone answers, cancels the turn, or the session dies.
 * DSH's own `ask_user_question` timeout (when the caller sets one) still applies.
 */
const DEFAULT_QUESTION_TIMEOUT_MS = 0;
/**
 * Upper bound on the number of prompts kept for the phone. A prompt is dropped
 * from the map as soon as either surface answers it, so this only bites when
 * nobody answers anything at all; the desktop card still owns the decision.
 */
const DEFAULT_MAX_PENDING_PROMPTS = 32;

function safe(fn, fallback) {
  try { return fn(); } catch { return fallback; }
}

function freshSignal() {
  return new AbortController().signal;
}

/**
 * Best-effort DSH version. The desktop bundle ships resources/app.asar whose
 * dsh/package.json is @deepseek-ai/dsh-desktop-runtime; its version is the DSH
 * version (0.2.2-rc.1 etc.). The "<exe>/version" file is the Electron version,
 * so it is deliberately not used.
 */
function detectDshVersion() {
  // Electron patches fs for asar paths, so read the manifest THROUGH the
  // archive instead of parsing the archive container ourselves.
  const manifests = [];
  const execDir = safe(() => dirname(process.execPath), undefined);
  if (execDir !== undefined) manifests.push(join(execDir, 'resources', 'app.asar', 'dsh', 'package.json'));
  for (const arg of safe(() => process.argv, [])) {
    if (typeof arg !== 'string') continue;
    const marker = arg.toLowerCase().indexOf('app.asar');
    if (marker !== -1) {
      const root = arg.slice(0, marker + 'app.asar'.length);
      manifests.push(join(root, 'dsh', 'package.json'));
    }
  }
  for (const manifest of manifests) {
    try {
      const parsed = JSON.parse(readFileSync(manifest, 'utf8'));
      if (typeof parsed.version === 'string' && /^\d+\.\d+\.\d+/.test(parsed.version)) return parsed.version;
    } catch { /* ignore: next candidate */ }
  }
  return undefined;
}

function mapModelSelection(selection) {
  if (selection === null || selection === undefined) return null;
  if (typeof selection.provider !== 'string' || typeof selection.model !== 'string') return null;
  const mapped = { provider: selection.provider, model: selection.model };
  if (typeof selection.reasoningEffort === 'string') mapped.reasoningEffort = selection.reasoningEffort;
  return mapped;
}

/** The address mode of one observed `subagent` projection, when it is usable. */
function subagentMode(identity) {
  if (identity === null || typeof identity !== 'object') return undefined;
  return identity.mode === 'one-shot' || identity.mode === 'continuable' ? identity.mode : undefined;
}

export function mapSessionRow(row) {
  const values = (row && row.projections && row.projections.values) || {};
  const selectionValue = values.modelSelection === undefined ? null : (values.modelSelection.next ?? values.modelSelection.lastUsed ?? null);
  return {
    sessionId: row.sessionId,
    title: typeof values.title === 'string' && values.title.length > 0 ? values.title : null,
    createdAt: Number.isFinite(row.createdAt) ? row.createdAt : 0,
    updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
    cwd: typeof row.cwd === 'string' ? row.cwd : (typeof values.workingDirectory === 'string' ? values.workingDirectory : null),
    running: row.running === true,
    active: row.agentAvailable === true,
    blank: row.blank === true,
    agentAvailable: row.agentAvailable === true,
    model: mapModelSelection(selectionValue),
    lastMessage: null,
    parentSessionId: typeof row.parentSessionId === 'string' ? row.parentSessionId : null,
    origin: row.origin === 'subagent' ? 'subagent' : null,
    agentPreset: typeof values.agentPreset === 'string' ? values.agentPreset : null
  };
}

function mapRecords(records) {
  if (!Array.isArray(records)) return [];
  return records.filter((record) => record !== null && typeof record === 'object');
}

/** Normalise one history page from any of DSH's readers into the wire shape. */
function mapHistoryPage(result) {
  return {
    records: mapRecords(result && result.records),
    cursor: Number.isInteger(result && result.cursor) ? result.cursor : -1,
    hasMore: Boolean(result && result.hasMore)
  };
}

/** Events the phone counts as "a message" when it sizes a page. */
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message']);

/** How many messages a page carries (tools and deltas do not count). */
function countMessages(records) {
  let total = 0;
  for (const record of records || []) {
    const type = record && record.event && record.event.type;
    if (MESSAGE_TYPES.has(type)) total += 1;
  }
  return total;
}

/** The seq a record sits at, or undefined for anything without one. */
function recordSeq(record) {
  const seq = record && record.event && record.event.seq;
  return Number.isInteger(seq) ? seq : undefined;
}

/**
 * Keep the newest `budget` messages, starting on a user message.
 *
 * The host answers in pages, so a naive merge overshoots. This counts back from
 * the end to the budget-th message, then slides the start back to the prompt that
 * owns it — one extra turn at most, which is the only over-fetch allowed.
 */
function trimToBudget(records, budget) {
  if (countMessages(records) <= budget) return records;
  let seen = 0;
  let cut = 0;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const type = records[index] && records[index].event && records[index].event.type;
    if (type === 'user/message' || type === 'assistant/message') {
      seen += 1;
      if (seen === budget) {
        cut = index;
        break;
      }
    }
  }
  for (let index = cut; index >= 0; index -= 1) {
    const type = records[index] && records[index].event && records[index].event.type;
    if (type === 'user/message') {
      cut = index;
      break;
    }
    if (index === 0) cut = 0;
  }
  return records.slice(cut);
}

/** Merge record lists, newest wins, oldest first, no duplicates. */
function mergeRecords(older, newer) {
  const bySeq = new Map();
  let anonymous = 0;
  for (const record of [...older, ...newer]) {
    const seq = recordSeq(record);
    if (seq === undefined) {
      anonymous += 1;
      bySeq.set('x' + anonymous, record);
      continue;
    }
    bySeq.set(String(seq), record);
  }
  const merged = [...bySeq.values()];
  merged.sort((a, b) => {
    const left = recordSeq(a);
    const right = recordSeq(b);
    if (left === undefined || right === undefined) return 0;
    return left - right;
  });
  return merged;
}

/**
 * Slice a raw event log into the same page shape (used when the host only
 * exposes `inspect()`). Records keep the `{ type: 'event', event }` wrapper the
 * protocol promises.
 */
function sliceHistory(events, request) {
  const before = Number.isInteger(request.beforeSeq) ? request.beforeSeq : Number.POSITIVE_INFINITY;
  const eligible = events.filter((event) => event !== null && typeof event === 'object' && Number.isInteger(event.seq) && event.seq < before);
  const max = Number.isInteger(request.maxMessages) ? request.maxMessages : 100;
  const page = eligible.slice(Math.max(0, eligible.length - max));
  return {
    records: page.map((event) => ({ type: 'event', event })),
    cursor: page.length > 0 ? page[page.length - 1].seq : -1,
    hasMore: eligible.length > page.length
  };
}

export function bridgeError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

/**
 * Validate a phone answer batch against the questions that were asked.
 *
 * Rules come from the `ask_user_question` output schema: one answer per question
 * in request order, `selected` holds option labels of that question, `custom` is
 * optional free text, and a skipped question is `{ id, selected: [] }`.
 *
 * @param {{id: string, options?: {label: string}[], multiSelect?: boolean}[]} questions
 * @param {unknown} raw
 * @returns {{id: string, selected: string[], custom?: string}[]}
 */
export function normalizeQuestionAnswers(questions, raw) {
  if (!Array.isArray(raw)) throw bridgeError('invalid-argument', 'answers must be an array');
  const byId = new Map();
  for (const item of raw) {
    if (item === null || typeof item !== 'object') throw bridgeError('invalid-argument', 'each answer must be an object');
    const id = typeof item.questionId === 'string' ? item.questionId : typeof item.id === 'string' ? item.id : undefined;
    if (id === undefined) throw bridgeError('invalid-argument', 'each answer needs a questionId');
    if (byId.has(id)) throw bridgeError('invalid-argument', 'duplicate answer for question ' + id);
    byId.set(id, item);
  }
  const known = new Set(questions.map((question) => String(question.id)));
  for (const id of byId.keys()) {
    if (!known.has(id)) throw bridgeError('invalid-argument', 'unknown questionId ' + id);
  }
  return questions.map((question) => {
    const id = String(question.id);
    const answer = byId.get(id);
    const labels = new Set((question.options ?? []).map((option) => option.label));
    const selected = [];
    let custom;
    if (answer !== undefined) {
      if (answer.selected !== undefined) {
        if (!Array.isArray(answer.selected)) throw bridgeError('invalid-argument', 'selected must be an array for ' + id);
        for (const label of answer.selected) {
          if (typeof label !== 'string') throw bridgeError('invalid-argument', 'selected entries must be strings for ' + id);
          if (labels.size > 0 && !labels.has(label)) throw bridgeError('invalid-argument', 'option ' + JSON.stringify(label) + ' does not exist on ' + id);
          if (!selected.includes(label)) selected.push(label);
        }
      }
      if (answer.custom !== undefined) {
        if (typeof answer.custom !== 'string') throw bridgeError('invalid-argument', 'custom must be a string for ' + id);
        const text = answer.custom.trim();
        if (text.length > 0) custom = text;
      }
      if (question.multiSelect !== true && selected.length > 1) {
        throw bridgeError('invalid-argument', 'question ' + id + ' accepts a single option');
      }
    }
    return { id, selected, ...(custom === undefined ? {} : { custom }) };
  });
}

/**
 * True when `file` sits inside `root` (or is `root` itself).
 * Case-insensitive and separator-aware, so `C:\a` never matches `C:\ab`.
 * @param {string} root
 * @param {string} file
 */
function isInsideDirectory(root, file) {
  const rootKey = String(root).toLowerCase().replace(/[\\/]+$/, '');
  const fileKey = String(file).toLowerCase();
  if (rootKey.length === 0) return false;
  return fileKey === rootKey || fileKey.startsWith(rootKey + sep);
}

export class DshBridge {
  constructor(ctx, options) {
    this.ctx = ctx;
    this.options = options || {};
    this.handlers = this.options.handlers || {};
    this.hasMobileClients = this.options.hasMobileClients || (() => true);
    // Extra directories the phone may download from, on top of the session's own
    // working directory (config.allowReadPaths). Resolved once so `..` and
    // trailing separators cannot widen or trick the match.
    this.readRoots = (Array.isArray(this.options.readRoots) ? this.options.readRoots : [])
      .filter((entry) => typeof entry === 'string' && entry.trim().length > 0)
      .map((entry) => resolvePath(entry.trim()));
    this.approvalTimeoutMs = Number.isInteger(this.options.approvalTimeoutMs) ? this.options.approvalTimeoutMs : DEFAULT_APPROVAL_TIMEOUT_MS;
    this.questionTimeoutMs = Number.isInteger(this.options.questionTimeoutMs) ? this.options.questionTimeoutMs : DEFAULT_QUESTION_TIMEOUT_MS;
    // A prompt stays answerable on the phone even when no phone was attached at
    // the moment it was asked (the desktop card answered that case before). The
    // cap only exists so a host nobody answers can never grow the map forever.
    this.maxPendingPrompts = Number.isInteger(this.options.maxPendingPrompts) && this.options.maxPendingPrompts > 0
      ? this.options.maxPendingPrompts
      : DEFAULT_MAX_PENDING_PROMPTS;
    this.controller = undefined;
    this.approvalService = undefined;
    this.questionService = undefined;
    this.pendingApprovals = new Map();
    this.pendingQuestions = new Map();
    this.pendingByCallId = new Map();
    this.follows = new Map();
    /** Resolved DSH addresses; origin and parent never change for one session id. */
    this.sessionAddresses = new Map();
    this.disposers = [];
    this.initialized = false;
    this.compatibility = undefined;
  }

  async init() {
    if (this.initialized) return;
    this.controller = this.ctx.get('sessionController');
    if (this.controller === undefined) throw new Error('dsh-remote: sessionController service is unavailable');
    this.approvalService = this.ctx.get('approval');
    // `ask_user_question` goes through this service as a scoped waterfall
    // ("user-questions/request"); the phone answers through the same seam the
    // desktop UI uses, so no DSH modification is needed.
    this.questionService = this.ctx.get('userQuestions');
    this.compatibility = this.checkCompatibility();
    const compatibilityErrors = this.compatibility.issues.filter((issue) => issue.severity === 'error');
    if (compatibilityErrors.length > 0) {
      this.log('warn', 'DSH compatibility check failed: '
        + compatibilityErrors.map((issue) => issue.id + ': ' + issue.message).join(' | '));
    } else {
      this.log('info', 'DSH compatibility check ok: DSH ' + (this.compatibility.dshVersion ?? 'unknown')
        + ', model catalog via ' + (this.compatibility.modelCatalog ?? 'unknown'));
    }
    const listen = (event, listener) => {
      const dispose = safe(() => this.ctx.on(event, listener), undefined);
      if (typeof dispose === 'function') this.disposers.push(dispose);
    };
    listen('api-session/added', (summary) => {
      try { this.handlers.onSessionAdded && this.handlers.onSessionAdded(this.mapRow(summary)); } catch (error) { this.log('warn', 'onSessionAdded failed', error); }
    });
    listen('api-session/removed', (sessionId) => {
      try { this.handlers.onSessionRemoved && this.handlers.onSessionRemoved(String(sessionId)); } catch (error) { this.log('warn', 'onSessionRemoved failed', error); }
    });
    listen('api-session/status', (sessionId, running) => {
      try { this.handlers.onSessionStatus && this.handlers.onSessionStatus({ sessionId: String(sessionId), running: running === true, active: true }); } catch (error) { this.log('warn', 'onSessionStatus failed', error); }
    });
    const attachApprovalAnswerer = (agent) => {
      const agentCtx = safe(() => agent && agent.ctx, undefined);
      if (agentCtx === undefined || typeof agentCtx.on !== 'function') return;
      try {
        const dispose = agentCtx.on('approval/request', (request, next) => this.answerApprovalRequest(request, next));
        if (typeof dispose === 'function') this.disposers.push(dispose);
        this.log('info', 'approval answerer attached');
      } catch (error) {
        this.log('warn', 'approval answerer attach failed', error);
      }
      try {
        // `prepend` matters: a waterfall stops at the first listener that returns
        // an answer. The shipped Web answerer is registered by the desktop shell,
        // so without precedence the phone would never see the question while a
        // browser panel is open. Declining (next()) when no phone is connected
        // keeps the desktop panel in charge.
        // Older cordis versions may not accept listener options; fall back to a
        // plain registration rather than losing the feature entirely.
        const listener = (request, next) => this.answerQuestionRequest(request, next);
        let dispose;
        try {
          dispose = agentCtx.on('user-questions/request', listener, { prepend: true });
        } catch {
          dispose = agentCtx.on('user-questions/request', listener);
        }
        if (typeof dispose === 'function') this.disposers.push(dispose);
        this.log('info', 'question answerer attached');
      } catch (error) {
        this.log('warn', 'question answerer attach failed', error);
      }
    };
    listen('agent/created', (payload) => attachApprovalAnswerer(safe(() => payload && payload.agent, undefined)));
    const agents = this.ctx.get('agents');
    for (const agent of safe(() => (agents && typeof agents.list === 'function' ? agents.list() : []), [])) attachApprovalAnswerer(agent);
    this.initialized = true;
    this.log('info', 'bridge initialized');
  }

  log(level, message, detail) {
    const logger = this.ctx.logger;
    if (!logger) return;
    const write = typeof logger[level] === 'function' ? logger[level] : logger.info;
    if (typeof write !== 'function') return;
    try {
      if (detail === undefined) write.call(logger, 'dsh-remote: ' + message);
      else write.call(logger, 'dsh-remote: ' + message, detail);
    } catch (error) { /* logging must never break the bridge */ }
  }

  /**
   * The last compatibility report, or a fresh one when init has not run yet.
   * This is deliberately computed from live service methods rather than a
   * fixed version table so a renamed/moved DSH API shows up as a named issue
   * in `/v1/health` and `/v1/host` instead of only a raw TypeError on the phone.
   */
  compatibilityInfo() {
    if (this.compatibility === undefined) this.compatibility = this.checkCompatibility();
    return this.compatibility;
  }

  checkCompatibility() {
    const controller = this.controller ?? safe(() => this.ctx.get('sessionController'), undefined);
    const has = (name) => Boolean(controller && typeof controller[name] === 'function');
    const issues = [];
    const add = (id, severity, message) => { issues.push({ id, severity, message }); };
    for (const name of ['list', 'create', 'prompt', 'cancel', 'rename', 'follow']) {
      if (!has(name)) {
        add('sessionController.' + name, 'error',
          'DSH sessionController.' + name + '() 不存在或被改名；依赖它的手机接口会失败，需要更新 dsh-remote 插件');
      }
    }
    if (!has('events') && !has('page') && !has('inspect')) {
      add('sessionController.events', 'error',
        'DSH 历史读取接口不存在（sessionController.events / page / inspect 都没有）；手机无法加载对话历史，需要更新 dsh-remote 插件');
    }
    const optional = [
      ['selectModel', '选择模型'],
      ['state', '会话状态'],
      ['projections', '会话投影/子智能体'],
      ['updateQueue', '消息队列操作'],
      ['fork', '消息分支']
    ];
    for (const [name, feature] of optional) {
      if (!has(name)) {
        add('sessionController.' + name, 'warning',
          'DSH sessionController.' + name + '() 不存在或被改名；' + feature + '功能不可用（可能是旧版 DSH 或接口已变）');
      }
    }
    const modelController = safe(() => this.ctx.get('modelController'), undefined);
    const newModelCatalog = Boolean(modelController && typeof modelController.catalog === 'function');
    const oldModelCatalog = has('modelCatalog');
    if (!newModelCatalog && !oldModelCatalog) {
      add('models.catalog', 'error',
        'DSH 模型目录接口不存在：modelController.catalog() 与 sessionController.modelCatalog() 都没有；模型列表和选择会失败，需要更新 dsh-remote 插件');
    }
    return {
      ok: !issues.some((issue) => issue.severity === 'error'),
      dshVersion: detectDshVersion() ?? null,
      modelCatalog: newModelCatalog
        ? 'modelController.catalog'
        : oldModelCatalog ? 'sessionController.modelCatalog' : null,
      issues
    };
  }

  compatibilityIssue(id) {
    return this.compatibilityInfo().issues.find((issue) => issue.id === id);
  }

  hostInfo() {
    const detectedName = safe(() => hostname(), '');
    const cwd = safe(() => process.cwd(), '');
    return {
      hostId: undefined,
      name: detectedName.length > 0 ? detectedName : 'dsh-host',
      platform: process.platform,
      dshVersion: detectDshVersion(),
      defaultCwd: typeof cwd === 'string' && cwd.length > 0 ? cwd : null,
      compatibility: this.compatibilityInfo(),
      capabilities: {
        assistantStream: true,
        approvals: this.approvalService !== undefined,
        problemQuestions: this.questionService !== undefined,
        models: true,
        commands: this.ctx.get('commands') !== undefined,
        archiveSessions: this.workspaceArchiveService() !== undefined,
        messageFork: true,
        messageFeedback: Boolean(this.ctx.get('messageFeedback')),
        images: true,
        workspaceFiles: Boolean(this.ctx.get('workspaceFiles')),
        workspaceChanges: Boolean(this.ctx.get('workspaceChanges'))
      }
    };
  }

  /**
   * Session ids the desktop has archived.
   *
   * Archiving is a workspace-registry concept, not a session flag: the desktop
   * list hides these, so the phone must too — otherwise archived conversations
   * show up as if they were live (and, without a workspace, as "未分组").
   */
  archivedSessionIds() {
    const registry = this.ctx.get('workspaceRegistry');
    const ids = safe(() => registry && registry.archivedSessionIds, undefined);
    return new Set(Array.isArray(ids) ? ids.map(String) : []);
  }

  /**
   * The service that owns the archive set, or undefined on a host without one.
   *
   * DSH keeps archiving behind `workspaceController.archiveSession`; the name is
   * stable but a host may compose the controller under a Workspaces service, so
   * probe the known names instead of crashing when one is missing.
   */
  workspaceArchiveService() {
    for (const name of ['workspaceController', 'workspaces', 'workspaceRegistry']) {
      const service = safe(() => this.ctx.get(name), undefined);
      if (service && typeof service.archiveSession === 'function') return service;
    }
    return undefined;
  }

  listWorkspaces() {
    const registry = this.ctx.get('workspaceRegistry');
    if (!registry || typeof registry.list !== 'function') return undefined;
    const archived = this.archivedSessionIds();
    // Snapshot membership once: entity getters can consult persisted headers.
    return registry.list().map((workspace) => ({
      id: workspace.id, title: workspace.title, path: workspace.path,
      sessionIds: [...workspace.sessionIds].filter((id) => !archived.has(String(id)))
    }));
  }

  mapRow(row, workspaces = this.listWorkspaces()) {
    const mapped = mapSessionRow(row);
    // An explicit null means the desktop knows this session is ungrouped.
    // Omitted fields retain compatibility with older hosts without Workspaces.
    if (workspaces) {
      const workspace = workspaces.find((item) => item.sessionIds.includes(row.sessionId));
      mapped.workspaceId = workspace?.id ?? null;
      mapped.workspaceTitle = workspace?.title ?? null;
      mapped.workspacePath = workspace?.path ?? null;
    }
    return mapped;
  }

  async listSessions(request) {
    const query = request || {};
    const result = await this.controller.list({}, freshSignal());
    const workspaces = this.listWorkspaces();
    const archived = this.archivedSessionIds();
    const rows = Array.isArray(result && result.items) ? result.items : [];
    // The desktop hides archived conversations; the phone list must match it.
    // Subagent rows stay: the app needs them for the "子智能体" view.
    // Empty drafts are hidden outright. Tapping "新建会话" creates a real DSH
    // session before anything is typed, and a draft nobody typed into is not a
    // conversation; keeping them for a day piled 未命名对话 into 未分组 on every
    // restart. The phone never lists a blank row, the app navigates by id anyway.
    const items = rows
      .filter((row) => !archived.has(String(row.sessionId)))
      .filter((row) => row.blank !== true)
      .map((row) => this.mapRow(row, workspaces));
    const limit = Number.isInteger(query.limit) && query.limit > 0 ? Math.min(query.limit, 100) : 50;
    const cursor = query.cursor ?? '0';
    if (typeof cursor !== 'string' || !/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) {
      throw bridgeError('invalid-argument', 'invalid session cursor');
    }
    const offset = Number(cursor);
    return {
      items: items.slice(offset, offset + limit),
      nextCursor: offset + limit < items.length ? String(offset + limit) : null,
      ...(workspaces ? { workspaces: workspaces.map(({ id, title, path }) => ({ id, title, path })) } : {})
    };
  }

  async findRow(sessionId) {
    const result = await this.controller.list({}, freshSignal());
    const rows = Array.isArray(result && result.items) ? result.items : [];
    return rows.find((row) => row.sessionId === sessionId);
  }

  /**
   * DSH 0.3 no longer accepts a plain session address for a subagent child:
   * history and follow need `{kind:'subagent', parentSessionId, childSessionId,
   * mode}` where `mode` matches the child's durable descriptor. Sending the old
   * `{kind:'session'}` address gets HTTP 500 "subagent Sessions require their
   * durable parent address". Older DSH builds only know the plain address, so
   * gate the new shape on the host version (or the 0.3 model service when the
   * version cannot be detected).
   */
  supportsSubagentAddresses() {
    const version = detectDshVersion();
    if (typeof version === 'string') {
      const match = /^(\d+)\.(\d+)/.exec(version);
      if (match) return Number(match[1]) > 0 || Number(match[2]) >= 3;
    }
    const models = safe(() => this.ctx.get('modelController'), undefined);
    return Boolean(models && typeof models.catalog === 'function');
  }

  async sessionAddress(sessionId) {
    const cached = this.sessionAddresses.get(sessionId);
    if (cached !== undefined) return cached;
    let row;
    try {
      row = await this.findRow(sessionId);
    } catch {
      row = undefined;
    }
    let address = { kind: 'session', sessionId };
    if (row && row.origin === 'subagent'
      && typeof row.parentSessionId === 'string' && row.parentSessionId.length > 0
      && this.supportsSubagentAddresses()) {
      // List hints may carry the projection already; otherwise read it. A
      // malformed or missing identity becomes `unknown`, which DSH validates
      // itself and reports as a diagnostic instead of a misleading 500.
      let mode = subagentMode(row.projections && row.projections.values && row.projections.values.subagent);
      if (mode === undefined) {
        const projections = await Promise.resolve(
          safe(() => this.controller.projections({ sessionId }, freshSignal()), null),
        ).then((value) => value, () => null);
        mode = subagentMode(projections && projections.values && projections.values.subagent);
      }
      address = {
        kind: 'subagent',
        parentSessionId: row.parentSessionId,
        childSessionId: sessionId,
        mode: mode ?? 'unknown'
      };
    }
    if (row !== undefined) this.sessionAddresses.set(sessionId, address);
    return address;
  }

  async getSession(sessionId) {
    const row = await this.findRow(sessionId);
    if (row === undefined) throw bridgeError('session-not-found', 'Session ' + sessionId + ' is not visible');
    const stateValue = await Promise.resolve(safe(() => this.controller.state({ sessionId }, freshSignal()), null)).then((value) => value, () => null);
    const projections = await Promise.resolve(safe(() => this.controller.projections({ sessionId }, freshSignal()), null)).then((value) => value, () => null);
    const mapped = this.mapRow(row);
    return {
      sessionId,
      title: mapped.title,
      header: { id: sessionId, createdAt: mapped.createdAt, cwd: mapped.cwd, agentPreset: mapped.agentPreset },
      state: stateValue || { active: false, running: false, queue: null, pendingInput: [] },
      projections: projections || null,
      row: mapped
    };
  }

  /**
   * One message-aligned history page, tolerant of DSH API drift.
   *
   * 0.2.2-rc.1 exposes `controller.events(request)`. 0.2.1-rc.3 instead exposes
   * `controller.page(request)` (which wants an inclusive `throughSeq` cut) and
   * `controller.inspect(sessionId)` (the whole log). Calling the wrong one used
   * to surface as `this.controller.events is not a function` → HTTP 500, which is
   * why the phone sat on a loading skeleton.
   */
  async history(sessionId, options) {
    const query = options || {};
    const want = Number.isInteger(query.maxMessages) && query.maxMessages > 0
      ? Math.min(query.maxMessages, 500)
      : 100;
    const address = await this.sessionAddress(sessionId);
    // A host page is message-aligned and capped (the service keeps its own
    // snapshotRecordLimit, default 100), so asking for 200 used to come back
    // with 100 and the phone had to loop. Loop in-process instead: the device
    // gets the size it asked for.
    // Each host page is capped at ~100 records, so the budget is reached in a few
    // calls. Ask only for what is still missing: the merge then lands on the
    // budget instead of "whatever the last page happened to carry" (a 200-message
    // request used to come back as 395).
    const chunk = Math.max(1, Math.min(want, 100));
    let collected = [];
    let before = Number.isInteger(query.beforeSeq) ? query.beforeSeq : undefined;
    let more = true;
    let guard = 0;
    let lastHasMore = false;
    while (more && countMessages(collected) < want && guard < 12) {
      guard += 1;
      const remaining = Math.max(1, want - countMessages(collected));
      const request = { address, maxMessages: Math.min(chunk, remaining) };
      if (before !== undefined) request.beforeSeq = before;
      const page = await this.readHistoryPage(request);
      lastHasMore = page.hasMore;
      if (page.records.length === 0) break;
      collected = mergeRecords(page.records, collected);
      const seqs = page.records.map(recordSeq).filter((value) => value !== undefined);
      const minSeq = seqs.length > 0 ? Math.min(...seqs) : undefined;
      const next = (minSeq !== undefined ? minSeq : page.cursor) - 1;
      if (!Number.isInteger(next) || next < 0 || next === before) break;
      before = next;
      more = page.hasMore;
    }
    const seqs = collected.map(recordSeq).filter((value) => value !== undefined);
    return {
      records: collected,
      cursor: seqs.length > 0 ? Math.min(...seqs) : -1,
      hasMore: lastHasMore,
    };
  }

  /** One raw page from whichever reader this DSH build exposes. */
  async readHistoryPage(request) {
    if (typeof this.controller.events === 'function') {
      return mapHistoryPage(await this.controller.events(request, freshSignal()));
    }
    if (typeof this.controller.page === 'function') {
      try {
        const result = await this.controller.page(
          { ...request, throughSeq: Number.MAX_SAFE_INTEGER },
          freshSignal(),
        );
        const mapped = mapHistoryPage(result);
        if (mapped.records.length > 0 || mapped.hasMore === false) return mapped;
      } catch (error) {
        this.log('debug', 'session history page() failed: ' + (error?.message ?? error));
      }
    }
    if (typeof this.controller.inspect === 'function') {
      const targetId = request.address.kind === 'subagent' ? request.address.childSessionId : request.address.sessionId;
      const inspected = await this.controller.inspect(targetId, freshSignal());
      const events = Array.isArray(inspected && inspected.events) ? inspected.events : [];
      return sliceHistory(events, request);
    }
    throw bridgeError('feature-unavailable', 'this DSH build exposes no session history reader');
  }

  async changes(sessionId, seq, index) {
    if (!await this.findRow(sessionId)) throw bridgeError('session-not-found', 'Session is not visible');
    const changes = this.ctx.get('workspaceChanges');
    if (!changes) throw bridgeError('feature-unavailable', 'Host does not provide workspace changes');
    const result = index === undefined
      ? await changes.summary(sessionId, seq)
      : await changes.diff(sessionId, seq, index, freshSignal());
    return result ?? { unavailable: true, reason: 'snapshot-released' };
  }

  /** Roots this session may read from: its working directory plus allowReadPaths. */
  allowedReadRoots(root) {
    return root.length > 0 ? [root, ...this.readRoots] : [...this.readRoots];
  }

  /**
   * Resolves `path` the way DSH would and checks it against the allowed roots.
   *
   * Both download channels go through here. DSH's own file API (`workspaceFiles`)
   * does not look at the directory at all — a small file anywhere on the machine
   * was readable through /v1/sessions/:id/file — so the boundary has to be
   * enforced by the plugin, not by the caller.
   * @returns {string} the absolute path
   */
  assertReadablePath(row, path) {
    const root = typeof row?.cwd === "string" && row.cwd.length > 0 ? resolvePath(row.cwd) : "";
    const absolute = isAbsolute(path) ? resolvePath(path) : resolvePath(root.length > 0 ? root : process.cwd(), path);
    if (!this.allowedReadRoots(root).some((entry) => isInsideDirectory(entry, absolute))) {
      throw bridgeError("forbidden", "文件不在允许的目录里（会话工作目录，或插件配置 allowReadPaths）");
    }
    return absolute;
  }

  async readFile(sessionId, path, format) {
    const row = await this.findRow(sessionId);
    if (!row) throw bridgeError('session-not-found', 'Session is not visible');
    // Checked before DSH is asked: its file API would happily read anything.
    this.assertReadablePath(row, path);
    const files = this.ctx.get('workspaceFiles');
    if (!files) throw bridgeError('feature-unavailable', 'Host does not provide workspace files');
    const scope = { sessionId, workspaceRoot: row.cwd ?? this.ctx.get("sandboxPolicy")?.workspaceRoot };
    try {
    // Preserve DSH filesystem access rules instead of using raw node:fs paths.
    if (format === 'text') return await files.read(scope, path, { offset: 1, limit: Math.min(3000, files.config?.maxLines ?? 3000) }, freshSignal());
    const stat = await files.stat(scope, path, freshSignal());
    if ((stat.bytes ?? stat.size) > 256 * 1024 * 1024) throw bridgeError('invalid-argument', 'File exceeds the 256 MB download limit');
    const result = await files.readBytes(scope, path, {}, freshSignal());
    const bytes = Buffer.from(result.data);
    if (bytes.length > 256 * 1024 * 1024) throw bridgeError('invalid-argument', 'File exceeds the 256 MB download limit');
    return { data: bytes, path: result.absolutePath ?? result.path ?? path };
    } catch (error) {
      const code = String(error?.code ?? '');
      if (/not-found|ENOENT/.test(code)) throw bridgeError('not-found', '文件不存在或已被移动');
      if (/permission|denied|forbidden|EACCES/.test(code)) throw bridgeError('forbidden', 'DSH 文件访问权限不足');
      if (/not-text|too-large/.test(code)) throw bridgeError('invalid-argument', /not-text/.test(code) ? '此文件不支持文本预览，请下载后打开' : '文件超过预览或下载上限');
      throw error;
    }
  }

  /**
   * Stream one workspace file straight from disk. Only used when DSH's own
   * reader refuses the file as too large: the resolved path must stay inside the
   * session working directory, and only the paired device can reach this route.
   * @param {string} sessionId
   * @param {string} path absolute or cwd-relative path
   */
  async openFileStream(sessionId, path) {
    const row = await this.findRow(sessionId);
    if (!row) throw bridgeError('session-not-found', 'Session is not visible');
    // Same roots as readFile: one helper keeps the two channels in step.
    const absolute = this.assertReadablePath(row, path);
    let info;
    try {
      info = await statFile(absolute);
    } catch {
      throw bridgeError('not-found', '文件不存在或已被移动');
    }
    if (!info.isFile()) throw bridgeError('invalid-argument', 'Not a regular file');
    return { stream: createReadStream(absolute), size: info.size, path: absolute };
  }

  async openFollow(sessionId, options, onFrame) {
    const query = options || {};
    const emit = typeof onFrame === 'function' ? onFrame : () => {};
    const address = await this.sessionAddress(sessionId);
    const ac = new AbortController();
    const previous = this.follows.get(sessionId);
    if (previous !== undefined) previous.close();
    const request = {
      address,
      activate: query.activate !== false,
      assistantStream: query.assistantStream !== false
    };
    if (Number.isInteger(query.maxMessages)) request.maxMessages = Math.min(query.maxMessages, 200);
    if (query.turnWindow !== undefined) request.turnWindow = query.turnWindow;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      ac.abort();
      const current = this.follows.get(sessionId);
      if (current !== undefined && current.close === close) this.follows.delete(sessionId);
    };
    const iterable = this.controller.follow(request, ac.signal);
    const run = (async () => {
      try {
        for await (const frame of iterable) {
          if (closed) break;
          const type = frame && frame.type;
          if (type === 'snapshot') {
            const opening = {
              header: frame.header,
              records: mapRecords(frame.records),
              hasMore: frame.hasMore === true,
              cursor: Number.isInteger(frame.cursor) ? frame.cursor : -1,
              projections: frame.projections || null,
              assistantStream: frame.assistantStream || null
            };
            emit('snapshot', opening);
          } else if (type === 'event') {
            const event = frame.event;
            emit('event', event);
            if (event && event.type === 'turn/start') emit('state', { active: true, running: true, queue: this.queueSnapshot(sessionId), pendingInput: [] });
            else if (event && event.type === 'turn/end') emit('state', { active: true, running: false, queue: this.queueSnapshot(sessionId), pendingInput: [] });
          } else if (type === 'assistant-stream') {
            emit('assistant', frame.frame);
          } else {
            emit('other', frame);
          }
        }
        if (!closed) { closed = true; emit('closed', { reason: 'upstream-ended' }); }
      } catch (error) {
        if (!closed) { closed = true; emit('error', { code: 'stream-unavailable', message: String((error && error.message) || error) }); }
      } finally {
        const current = this.follows.get(sessionId);
        if (current !== undefined && current.close === close) this.follows.delete(sessionId);
      }
    })();
    this.follows.set(sessionId, { close, done: run });
    return { subscription: { close }, opening: null };
  }

  /**
   * Prompts waiting behind the running turn. DSH 0.2.1 has no controller.state(),
   * so the live Agent's inbox is the only place a remote client can see them.
   * @param {string} sessionId
   */
  queueSnapshot(sessionId) {
    const agents = this.ctx.get('agents');
    const agent = safe(() => (agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined), undefined);
    const inbox = safe(() => agent && agent.inbox, undefined);
    if (!inbox) return [];
    const rows = [];
    const collect = (messages, target) => {
      if (!Array.isArray(messages)) return;
      for (const message of messages) {
        if (!message || typeof message.id !== 'string') continue;
        const parts = Array.isArray(message.content) ? message.content : [];
        const text = parts
          .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text)
          .join('\n')
          .trim();
        const images = parts.filter((block) => block && block.type === 'image').length;
        rows.push({
          itemId: message.id,
          target,
          text: text.slice(0, 500),
          images,
          time: Number.isFinite(message.time) ? message.time : null
        });
      }
    };
    collect(safe(() => inbox.nextTurn, []), 'next-turn');
    collect(safe(() => inbox.nextStep, []), 'next-step');
    return rows;
  }

  /**
   * Steer a queued prompt into the running turn, or drop it from the queue.
   * @param {string} sessionId
   * @param {string} itemId
   * @param {'steer'|'remove'|'edit'} kind
   * @param {string} [text] replacement text, required for 'edit'
   */
  async updateQueue(sessionId, itemId, kind, text) {
    if (typeof this.controller.updateQueue !== 'function') {
      throw bridgeError('feature-unavailable', '当前 DSH 不支持队列操作');
    }
    try {
      await Promise.resolve(this.controller.updateQueue({
        sessionId,
        itemId,
        // DSH takes an edit as replacement content, not as a kind alone.
        action: kind === 'edit' ? { kind, content: [{ type: 'text', text: String(text ?? '') }] } : { kind },
      }));
    } catch (error) {
      const code = String(error?.code ?? '');
      if (/queue-item-not-found/.test(code)) throw bridgeError('not-found', '这条消息已经不在队列里了');
      if (/steer-unavailable/.test(code)) throw bridgeError('invalid-argument', '当前这一轮已经不能插话了');
      throw error;
    }
    return { queue: this.queueSnapshot(sessionId) };
  }

  /**
   * The live Agent behind one session.
   *
   * Slash commands are agent-scoped in DSH 0.2.1: `commands.list(agent)` and
   * `commands.execute(agent, ...)` take the Agent, not a session id, and only an
   * activated session has one. `agents.get()` is therefore the exact lookup the
   * desktop composer uses when it resolves `/…` against the catalog.
   * @param {string} sessionId
   */
  liveAgent(sessionId) {
    const agents = this.ctx.get('agents');
    const agent = safe(() => (agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined), undefined);
    if (!agent) throw bridgeError('session-unavailable', '会话没有在运行：先在手机上打开它，再执行指令');
    return agent;
  }

  /**
   * Slash commands this host offers for one session, name-sorted by DSH.
   * Descriptors are discovery metadata only: `name` has no leading slash.
   * @param {string} sessionId
   */
  commandCatalog(sessionId) {
    const commands = this.ctx.get('commands');
    if (!commands || typeof commands.list !== 'function') {
      throw bridgeError('feature-unavailable', '当前 DSH 不提供斜杠指令');
    }
    const agent = this.liveAgent(sessionId);
    let rows;
    try {
      rows = commands.list(agent);
    } catch (error) {
      throw bridgeError('internal', '读取指令列表失败：' + String((error && error.message) || error));
    }
    return (Array.isArray(rows) ? rows : []).map((row) => {
      const input = row && typeof row.input === 'object' && row.input !== null ? row.input : undefined;
      return {
        name: String(row.name),
        description: typeof row.description === 'string' ? row.description : '',
        hint: typeof input?.hint === 'string' ? input.hint : null,
        acceptsAttachments: input?.attachments === true
      };
    });
  }

  /**
   * Execute one slash-command line against this session's agent. The host logs
   * `command/run` and `command/done` on the session, so every client — the
   * desktop and this phone — sees the same row in the transcript; the response
   * only reports admission.
   * @param {string} sessionId
   * @param {string} line the full command line, leading slash included
   */
  async runCommand(sessionId, line) {
    const commands = this.ctx.get('commands');
    if (!commands || typeof commands.execute !== 'function') {
      throw bridgeError('feature-unavailable', '当前 DSH 不提供斜杠指令');
    }
    const agent = this.liveAgent(sessionId);
    let execution;
    try {
      execution = await commands.execute(agent, line, [], freshSignal());
    } catch (error) {
      // A handler that throws has already logged command/done with its message;
      // surface the same text instead of a generic 500.
      throw bridgeError('invalid-argument', String((error && error.message) || error));
    }
    // Undefined means the line did not parse or no command has that name; DSH
    // logs nothing for an admission miss, so the phone must report it itself.
    if (execution === undefined) return { matched: false, executed: false };
    const result = execution.result || {};
    return {
      matched: true,
      executed: true,
      commandId: typeof execution.commandId === 'string' ? execution.commandId : null,
      result: {
        kind: typeof result.kind === 'string' ? result.kind : 'success',
        ...(typeof result.text === 'string' ? { text: result.text } : {})
      }
    };
  }

  async prompt(sessionId, payload) {
    const input = payload || {};
    const content = Array.isArray(input.content) ? input.content : [];
    const requestId = typeof input.requestId === 'string' && input.requestId.length > 0
      ? input.requestId
      : 'req-' + Date.now() + '-' + Math.random().toString(16).slice(2);
    const request = {
      requestId,
      sessionId,
      mode: input.mode === 'steer' ? 'steer' : 'queue',
      content
    };
    if (typeof input.clientTimeZone === 'string') request.clientTimeZone = input.clientTimeZone;
    const result = await this.controller.prompt(request, freshSignal());
    return result || { accepted: true };
  }

  async cancel(sessionId) {
    const result = await this.controller.cancel({ sessionId });
    return result || { accepted: true };
  }

  async rename(sessionId, title) {
    if (typeof title !== 'string' || title.trim().length === 0) throw bridgeError('invalid-argument', 'title is required');
    const result = await this.controller.rename({ sessionId, title: title.trim() });
    return { title: (result && result.title) || title.trim(), seq: Number.isInteger(result && result.seq) ? result.seq : -1 };
  }

  /**
   * Hide one conversation from every grouping surface, exactly like the desktop.
   *
   * Archiving is a Workspace-registry flag, not a delete: the session files stay
   * on disk and the desktop's archive list can bring the conversation back. A
   * session with live work refuses the archive (`workspace/session-active`), and
   * that refusal is the truthful answer rather than silently stopping the turn.
   *
   * @param {string} sessionId
   */
  /**
   * The Workspace a bare "new chat" belongs to.
   *
   * Without a target DSH falls back to the process cwd — the profile directory —
   * which is not a registered Workspace, so every chat the phone creates with the
   * bottom button would live under 未分组 on both ends and stay unnamed until its
   * first message. Prefer the project of the most recent conversation, then the
   * first registered project.
   */
  async preferredWorkspace() {
    const registry = this.ctx.get('workspaceRegistry');
    if (!registry || typeof registry.list !== 'function') return undefined;
    const workspaces = registry.list();
    if (workspaces.length === 0) return undefined;
    const archived = this.archivedSessionIds();
    const rows = safe(() => this.controller.list({}, freshSignal()), undefined);
    const result = rows && typeof rows.then === 'function' ? await rows : rows;
    let newest = -1;
    let owner;
    for (const row of Array.isArray(result && result.items) ? result.items : []) {
      if (archived.has(String(row.sessionId))) continue;
      // Subagent sessions belong to a turn, never to the "new chat" default.
      if (row.parentSessionId !== null && row.parentSessionId !== undefined) continue;
      const updatedAt = Number.isFinite(row.updatedAt) ? row.updatedAt : 0;
      if (updatedAt <= newest) continue;
      const workspace = workspaces.find((item) => Array.isArray(item.sessionIds) && item.sessionIds.includes(row.sessionId));
      if (workspace === undefined) continue;
      newest = updatedAt;
      owner = workspace;
    }
    return owner ?? workspaces[0];
  }

  /**
   * The first-use default Workspace DSH creates when nothing exists yet.
   *
   * With zero Workspaces and zero sessions `preferredWorkspace()` has nothing
   * to pick. DSH's own `workspaceController.initializeDefault()` is the
   * supported way to create `<Documents>/deepseek-harness/default-workspace`
   * for exactly that state (it refuses once any Workspace or session exists),
   * so the phone's empty-state「新建会话」gets a real project instead of an
   * 未分组 draft. Hosts without that method keep the old bare request.
   */
  async ensureDefaultWorkspace() {
    const controller = this.ctx.get('workspaceController');
    if (!controller || typeof controller.initializeDefault !== 'function') return undefined;
    try {
      const value = await controller.initializeDefault(freshSignal());
      const id = value?.workspace?.workspaceId;
      if (typeof id === 'string' && id.length > 0) return { id };
    } catch {
      // First-use initialization is best effort: fall back to the bare request.
    }
    return undefined;
  }

  async archiveSession(sessionId) {
    const service = this.workspaceArchiveService();
    if (service === undefined) throw bridgeError('feature-unavailable', '当前 DSH 没有提供归档接口。');
    let result;
    try {
      result = await service.archiveSession({ sessionId });
    } catch (error) {
      const message = String((error && error.message) || error);
      if (message.includes('session-active')) throw bridgeError('session-unavailable', '这个对话还在运行，先停止它再归档。');
      if (message.includes('not-found') || message.includes('unknown session')) throw bridgeError('session-not-found', 'DSH 里找不到这个对话：' + sessionId);
      throw error;
    }
    return {
      archived: true,
      archivedSessionIds: Array.isArray(result && result.archivedSessionIds) ? result.archivedSessionIds.map(String) : []
    };
  }

  async selectModel(sessionId, selection) {
    const input = selection || {};
    const request = { sessionId, provider: input.provider, model: input.model };
    if (typeof input.reasoningEffort === 'string') request.reasoningEffort = input.reasoningEffort;
    const result = await this.controller.selectModel(request);
    return result || { selected: request };
  }

  async modelCatalog() {
    // DSH 0.3 moved the catalog to the settings-owned modelController
    // (`catalog()`, same response shape). Keep the old sessionController
    // method for hosts that still expose it.
    const modelController = this.ctx.get('modelController');
    if (modelController && typeof modelController.catalog === 'function') return modelController.catalog();
    if (this.controller && typeof this.controller.modelCatalog === 'function') return this.controller.modelCatalog();
    const issue = this.compatibilityIssue('models.catalog');
    throw bridgeError('feature-unavailable',
      issue ? issue.message : 'DSH 模型目录接口不存在，需要更新 dsh-remote 插件');
  }

  /**
   * The Agent Teams switch for one session.
   *
   * The host service is `agentTeams` (isEnabled / setEnabled), installed by the
   * @deepseek-ai/dsh-agent-team bundle. A host without that bundle simply has no
   * service, which reads as `available: false` and hides the phone toggle.
   */
  async teamMode(sessionId) {
    const teams = this.ctx.get('agentTeams');
    if (!teams || typeof teams.isEnabled !== 'function') return { available: false, enabled: false };
    let agent;
    try {
      agent = this.liveAgent(sessionId);
    } catch {
      return { available: true, enabled: false };
    }
    return { available: true, enabled: safe(() => teams.isEnabled(agent) === true, false) };
  }

  async setTeamMode(sessionId, enabled) {
    const teams = this.ctx.get('agentTeams');
    if (!teams || typeof teams.setEnabled !== 'function') {
      throw bridgeError('feature-unavailable', '当前 DSH 没有安装智能体团队协作');
    }
    const agent = this.liveAgent(sessionId);
    try {
      await teams.setEnabled(agent, enabled === true, freshSignal());
    } catch (error) {
      const code = String((error && error.code) || '');
      if (code === 'TEAM_LEAD_REQUIRED') {
        throw bridgeError('invalid-argument', '只能从根会话切换智能体团队协作');
      }
      throw bridgeError('invalid-argument', String((error && error.message) || error));
    }
    return { enabled: enabled === true };
  }

  async createSession(options) {
    const input = options || {};
    const request = {};
    if (input.workspaceId !== undefined && input.cwd !== undefined) {
      throw bridgeError('invalid-argument', 'Specify workspaceId or cwd, not both');
    }
    if (typeof input.workspaceId === 'string' && input.workspaceId.length > 0) {
      request.workspaceId = input.workspaceId;
    } else if (typeof input.cwd === 'string' && input.cwd.length > 0) {
      // Older mobile apps send cwd. A directory alone does not attach a DSH
      // session to a Workspace; resolve its registered identity first.
      const registry = this.ctx.get('workspaceRegistry');
      const workspace = registry && typeof registry.resolveByPath === 'function'
        ? await registry.resolveByPath(input.cwd) : undefined;
      if (workspace) request.workspaceId = workspace.id;
      else request.cwd = input.cwd;
    } else {
      // No target at all: DSH would use its process cwd (the profile directory)
      // and the draft would be a permanent 未分组 entry on both ends.
      let workspace = await this.preferredWorkspace();
      // 没有项目也没有会话：让 DSH 自己建首次使用的默认项目（Documents 下），
      // 会话就落在真实项目里，而不是又造一条未分组草稿。
      if (workspace === undefined) workspace = await this.ensureDefaultWorkspace();
      if (workspace !== undefined) request.workspaceId = workspace.id;
    }
    if (typeof input.agentPreset === 'string' && input.agentPreset.length > 0) request.agentPreset = input.agentPreset;
    return this.controller.create(request);
  }

  async forkSession(sessionId, options) {
    const input = options || {};
    const request = { sessionId };
    if (Number.isInteger(input.atSeq)) request.atSeq = input.atSeq;
    return this.controller.fork(request);
  }

  async messageFeedback(sessionId, body) {
    const feedback = this.ctx.get('messageFeedback');
    if (!feedback) throw bridgeError('feature-unavailable', '当前 DSH 未启用消息反馈服务。');
    const result = body === undefined ? await feedback.list({ sessionId }) : body.rating === null
      ? await feedback.delete({ sessionId, messageId: body.messageId, ifVersion: body.ifVersion })
      : await feedback.put({ sessionId, messageId: body.messageId, rating: body.rating, ifVersion: body.ifVersion });
    if (!result?.ok) throw bridgeError(result?.error?.code === 'version-conflict' ? 'session-unavailable' : 'invalid-argument', '消息反馈未保存：' + (result?.error?.code ?? 'unknown'), result?.error);
    return result.value;
  }

  listApprovals() {
    const result = [];
    for (const entry of this.pendingApprovals.values()) result.push({ ...entry.public });
    return result;
  }

  /** Pending question batches, newest first, for `GET /v1/questions`. */
  listQuestions() {
    const result = [];
    for (const entry of this.pendingQuestions.values()) result.push({ ...entry.public });
    return result;
  }

  /**
   * Answer one pending question batch from the phone.
   *
   * The answer shape is the one `ask_user_question` expects back from the
   * waterfall: `{ answers: [{ id, selected, custom? }] }`, one item per question
   * in the request, `selected: []` meaning "skipped".
   *
   * @param {string} questionId
   * @param {object} body `{ answers?, declined? }`
   */
  answerQuestion(questionId, body) {
    const entry = this.pendingQuestions.get(questionId);
    if (entry === undefined) throw bridgeError('question-gone', 'question is no longer pending');
    const input = body !== null && typeof body === 'object' ? body : {};
    if (input.declined === true) {
      this.pendingQuestions.delete(questionId);
      // Delegating leaves the desktop answerer in charge; the phone only stops
      // showing the card.
      entry.decline();
      return { resolved: true, outcome: 'declined' };
    }
    const answers = normalizeQuestionAnswers(entry.public.questions, input.answers);
    // `entry.resolve` runs the race settle path, which removes the pending entry
    // and broadcasts `question.resolved` exactly once.
    entry.resolve({ answers });
    return { resolved: true, outcome: 'answered' };
  }

  /**
   * Waterfall listener for `user-questions/request`.
   *
   * Both surfaces get the batch at once and the first answer wins, whether or not
   * a phone is attached right now: the desktop card is started immediately, and
   * the phone can still claim the batch after reconnecting (the pending entry is
   * what `GET /v1/questions` lists). A timeout or abort hands the batch back to
   * the desktop, because DSH's own timed wait decides what a pending question
   * means.
   */
  answerQuestionRequest(request, next) {
    if (typeof next !== 'function') return undefined;
    const questions = Array.isArray(request && request.questions) ? request.questions : [];
    if (questions.length === 0) return next();
    const sessionId = safe(() => (request.agent && request.agent.session && request.agent.session.id) || '', '');
    const callId = request && request.wait && typeof request.wait.callId === 'string' ? request.wait.callId : null;
    const publicRequest = {
      id: 'qst_' + Date.now().toString(36) + '_' + Math.random().toString(16).slice(2, 8),
      sessionId: String(sessionId),
      callId,
      questions: questions.map((question) => ({
        id: String(question.id),
        question: typeof question.question === 'string' ? question.question : '',
        ...(typeof question.header === 'string' ? { header: question.header } : {}),
        // `detail` + `intent` only exist on the live waterfall; the session
        // projection never carries them, so pass them through verbatim here.
        ...(typeof question.detail === 'string' ? { detail: question.detail } : {}),
        ...(question.intent !== null && typeof question.intent === 'object'
          ? {
              intent: {
                kind: String(question.intent.kind ?? 'plan-review'),
                ...(typeof question.intent.approve === 'string' ? { approve: question.intent.approve } : {}),
                ...(typeof question.intent.callId === 'string' ? { callId: question.intent.callId } : {})
              }
            }
          : {}),
        ...(Array.isArray(question.options)
          ? {
              options: question.options.map((option) => ({
                label: typeof option?.label === 'string' ? option.label : String(option),
                ...(typeof option?.description === 'string' ? { description: option.description } : {})
              }))
            }
          : {}),
        ...(question.multiSelect === true ? { multiSelect: true } : {})
      })),
      requestedAt: Date.now(),
      expiresAt: this.questionTimeoutMs > 0 ? Date.now() + this.questionTimeoutMs : null
    };

    // Start the desktop answerer at the same time: the chat card keeps working,
    // and whichever surface answers first wins. A desktop that never answers
    // (nobody at the keyboard) must not settle the race, so its failure or
    // silence leaves the phone in charge.
    let desktop = undefined;
    let downstreamError = undefined;
    try {
      const downstream = next();
      desktop = Promise.resolve(downstream).then(
        (value) => ({ source: 'desktop', value }),
        () => new Promise(() => {}) // no desktop answerer: wait for the phone
      );
    } catch (error) {
      desktop = undefined;
      downstreamError = error;
    }
    // A desktop answerer that blew up and no phone attached would hang the turn:
    // report the failure the way the waterfall would have.
    if (desktop === undefined && downstreamError !== undefined && !this.hasMobileClients()) {
      throw downstreamError;
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let timer;
      const entry = {
        public: publicRequest,
        resolve: (answers) => settle({ source: 'phone', value: answers }),
        decline: () => settle({ source: 'declined' })
      };
      const cleanup = () => {
        settled = true;
        clearTimeout(timer);
        this.pendingQuestions.delete(publicRequest.id);
      };
      const settle = (winner) => {
        if (settled) return;
        cleanup();
        if (winner.source === 'phone') {
          this.emitQuestionResolved(publicRequest.id, 'answered');
          resolve(winner.value);
          return;
        }
        if (winner.source === 'desktop') {
          // The desktop card answered first: drop the phone card so the two
          // surfaces never disagree.
          this.emitQuestionResolved(publicRequest.id, 'answered');
          resolve(winner.value);
          return;
        }
        // Declined from the phone: hand the batch back to the desktop answerer.
        this.emitQuestionResolved(publicRequest.id, 'declined');
        if (desktop === undefined) {
          reject(bridgeError('question-gone', 'question was declined on the phone'));
          return;
        }
        resolve(desktop.then((settledByDesktop) => settledByDesktop.value));
      };

      this.pendingQuestions.set(publicRequest.id, entry);
      this.trimPending(this.pendingQuestions, (id) => this.emitQuestionResolved(id, 'cancelled'));
      // Optional safety valve; 0 keeps the question answerable indefinitely.
      if (this.questionTimeoutMs > 0) {
        timer = setTimeout(() => {
          this.log('warn', 'question unanswered on mobile; leaving it to the desktop answerers');
          if (settled) return;
          cleanup();
          this.emitQuestionResolved(publicRequest.id, 'cancelled');
          if (desktop === undefined) reject(bridgeError('question-gone', 'question timed out before an answer'));
          else resolve(desktop.then((settledByDesktop) => settledByDesktop.value));
        }, this.questionTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
      try { this.handlers.onQuestionRequest && this.handlers.onQuestionRequest(publicRequest); } catch (error) { this.log('warn', 'onQuestionRequest failed', error); }

      if (desktop !== undefined) {
        void desktop.then((winner) => settle(winner));
      }

      const requestSignal = request && request.signal;
      if (requestSignal !== undefined && requestSignal !== null) {
        const onAbort = () => {
          if (settled) return;
          cleanup();
          this.emitQuestionResolved(publicRequest.id, 'cancelled');
          // The tool call is gone; let the waterfall settle the same way the
          // desktop answerer would.
          if (desktop === undefined) reject(bridgeError('question-gone', 'question was aborted'));
          else resolve(desktop.then((settledByDesktop) => settledByDesktop.value));
        };
        if (requestSignal.aborted) onAbort();
        else requestSignal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  /** Broadcast one question's final state (also used when the desktop wins). */
  emitQuestionResolved(id, outcome) {
    try { this.handlers.onQuestionResolved && this.handlers.onQuestionResolved({ id, outcome }); } catch (error) { /* ignore */ }
  }

  /** Broadcast one approval's final state (also used when the desktop wins). */
  emitApprovalResolved(id, outcome) {
    try { this.handlers.onApprovalResolved && this.handlers.onApprovalResolved({ id, outcome }); } catch (error) { /* ignore */ }
  }

  /**
   * Keep a pending map bounded. Dropping an entry only removes the phone's copy:
   * the waterfall promise is still settled by the desktop answerer, so the turn
   * never hangs because of this.
   */
  trimPending(map, onDrop) {
    while (map.size > this.maxPendingPrompts) {
      const first = map.entries().next();
      if (first.done === true) return;
      const [id, entry] = first.value;
      map.delete(id);
      try { onDrop(id, entry); } catch (error) { /* ignore */ }
    }
  }

  answerApproval(approvalId, decision) {
    const entry = this.pendingApprovals.get(approvalId);
    if (entry === undefined) throw bridgeError('approval-gone', 'approval is no longer pending');
    const outcome = decision === 'allow' ? 'allowed-once' : 'rejected';
    // `entry.resolve` runs the race settle path, which removes the pending entry
    // and broadcasts `approval.resolved` exactly once.
    entry.resolve(outcome);
    return { resolved: true, outcome };
  }

  /**
   * Waterfall listener for `approval/request`.
   *
   * Same shape as the question answerer: the desktop card starts immediately, the
   * phone joins as a parallel answerer, and whichever surface is answered first
   * wins while the other card is withdrawn by the `approval.resolved` broadcast.
   * Holding the request back until `approvalTimeoutMs` (the old behaviour) meant a
   * prompt asked while the phone was asleep only ever reached the desktop.
   */
  answerApprovalRequest(request, next) {
    if (typeof next !== 'function') return Promise.resolve('unavailable');
    const callId = typeof (request && request.callId) === 'string' && request.callId.length > 0 ? request.callId : null;
    const sessionId = safe(() => (request.agent && request.agent.session && request.agent.session.id) || (request.agent && request.agent.id) || '', '');
    const publicRequest = {
      id: 'apr_' + Date.now().toString(36) + '_' + Math.random().toString(16).slice(2, 8),
      sessionId: String(sessionId),
      tool: typeof (request && request.tool) === 'string' ? request.tool : 'unknown',
      callId,
      reason: typeof (request && request.reason) === 'string' ? request.reason : 'approval required',
      displayReason: typeof (request && request.displayReason) === 'string' ? request.displayReason : null,
      requestedAt: Date.now(),
      expiresAt: null
    };

    // Start the desktop answerer now: its card must be up even when nobody holds
    // the phone. A downstream that never settles simply leaves the phone in charge.
    let desktop;
    let downstreamError;
    try {
      const downstream = next();
      desktop = Promise.resolve(downstream).then(
        (value) => ({ source: 'desktop', value }),
        () => new Promise(() => {})
      );
    } catch (error) {
      desktop = undefined;
      downstreamError = error;
    }
    // Same guard as the question answerer: never hang a turn on a broken desktop.
    if (desktop === undefined && downstreamError !== undefined && !this.hasMobileClients()) {
      throw downstreamError;
    }

    return new Promise((resolve) => {
      let settled = false;
      let timer;
      const entry = {
        public: publicRequest,
        callId,
        resolve: (outcome) => settle({ source: 'phone', value: outcome })
      };
      const cleanup = () => {
        settled = true;
        clearTimeout(timer);
        this.pendingApprovals.delete(publicRequest.id);
        if (callId !== null) this.pendingByCallId.delete(callId);
      };
      const settle = (winner) => {
        if (settled) return;
        cleanup();
        if (winner.source === 'phone' || winner.source === 'desktop') {
          this.emitApprovalResolved(publicRequest.id, winner.value);
          resolve(winner.value);
          return;
        }
        // Expired or aborted on the phone: the desktop answerer owns the decision.
        this.emitApprovalResolved(publicRequest.id, 'cancelled');
        if (desktop === undefined) resolve('cancelled');
        else resolve(desktop.then((settledByDesktop) => settledByDesktop.value));
      };

      this.pendingApprovals.set(publicRequest.id, entry);
      if (callId !== null) this.pendingByCallId.set(callId, entry);
      this.trimPending(this.pendingApprovals, (id, dropped) => {
        if (dropped.callId !== null) this.pendingByCallId.delete(dropped.callId);
        this.emitApprovalResolved(id, 'cancelled');
      });
      // The timer only withdraws the phone's copy; the desktop keeps waiting.
      timer = setTimeout(() => {
        this.log('warn', 'approval unanswered on the phone; dropping the mobile copy');
        settle({ source: 'expired' });
      }, this.approvalTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      try { this.handlers.onApprovalRequest && this.handlers.onApprovalRequest(publicRequest); } catch (error) { this.log('warn', 'onApprovalRequest failed', error); }
      if (desktop !== undefined) void desktop.then((winner) => settle(winner));
      const requestSignal = request && request.signal;
      if (requestSignal !== undefined && requestSignal !== null) {
        const onAbort = () => settle({ source: 'aborted' });
        if (requestSignal.aborted) onAbort();
        else requestSignal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  async dispose() {
    for (const follow of this.follows.values()) safe(() => follow.close(), undefined);
    this.follows.clear();
    for (const entry of this.pendingApprovals.values()) safe(() => entry.resolve('cancelled'), undefined);
    this.pendingApprovals.clear();
    for (const entry of this.pendingQuestions.values()) safe(() => entry.decline(), undefined);
    this.pendingQuestions.clear();
    for (const dispose of this.disposers.splice(0)) safe(() => dispose(), undefined);
    this.initialized = false;
  }
}

export default DshBridge;
