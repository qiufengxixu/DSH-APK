/**
 * Host-side WorkBuddy gateway check.
 *
 * The desktop's `check-model.exe` is a PyInstaller binary and cannot run on a
 * phone. This module performs the same probes from the plugin process:
 *
 *   GET  /health             — cheap, public liveness + pool counts
 *   GET  /v1/models          — model catalogue
 *   POST /panel/login        — only when the app supplies a password
 *   GET  /accounts?realm=all — only after a successful login
 *   GET  /accounts/credits/detail?uid=…&refresh=1 — per-account credits
 *
 * and derives per-model availability and the compact credit/expiry view from
 * the account rows. The password is a per-request argument: it is never written
 * to disk, logged, cached, or echoed in the response.
 */

const HEALTH_TIMEOUT_MS = 2500;
const MODELS_TIMEOUT_MS = 5000;
const LOGIN_TIMEOUT_MS = 8000;
const ACCOUNTS_TIMEOUT_MS = 8000;
const CREDITS_TIMEOUT_MS = 10000;
const CREDITS_CONCURRENCY = 3;

export const WORKBUDDY_TIMEOUTS = Object.freeze({
  health: HEALTH_TIMEOUT_MS,
  models: MODELS_TIMEOUT_MS,
  login: LOGIN_TIMEOUT_MS,
  accounts: ACCOUNTS_TIMEOUT_MS,
  credits: CREDITS_TIMEOUT_MS
});

class CheckFailure extends Error {
  /**
   * @param {string} detail
   * @param {number} ms
   * @param {number} [status]
   * @param {boolean} [network] true for timeout/DNS/refused/TLS, false for an
   *   HTTP answer or a bad payload
   */
  constructor(detail, ms, status, network = false) {
    super(detail);
    this.name = "CheckFailure";
    this.detail = detail;
    this.ms = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0;
    this.network = network;
    if (status !== undefined) this.status = status;
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function formatSeconds(ms) {
  const seconds = ms / 1000;
  return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1);
}

/** A short, human-readable message from a panel error body. */
function panelMessage(text) {
  if (typeof text !== "string" || text.length === 0) return "";
  try {
    const data = JSON.parse(text);
    if (isRecord(data)) {
      const error = data.error;
      if (typeof error === "string" && error.length > 0) return error;
      if (isRecord(error) && typeof error.message === "string" && error.message.length > 0) {
        return error.message;
      }
      if (typeof data.message === "string" && data.message.length > 0) return data.message;
    }
  } catch {
    // Not JSON: fall through to a bounded plain-text excerpt.
  }
  return text.replace(/\s+/g, " ").trim().slice(0, 160);
}

function httpDetail(status, text, kind) {
  const message = panelMessage(text);
  const suffix = message.length > 0 ? "（" + message + "）" : "";
  // A login failure never carries the panel's response body: a hostile or
  // chatty upstream must not be able to echo the password back into the app.
  if (kind === "login") {
    if (status === 401) return "401 密码错误";
    if (status === 429) return "429 尝试过多" + suffix;
    return "HTTP " + status;
  }
  if (status === 401) {
    if (kind === "accounts" || kind === "credits") return "401 令牌失效" + suffix;
    if (kind === "models") return "401 需要 API Key" + suffix;
    return "401 未授权" + suffix;
  }
  if (status === 429) return "429 尝试过多" + suffix;
  return "HTTP " + status + suffix;
}

function networkDetail(error) {
  const code = error?.cause?.code ?? error?.code;
  switch (code) {
    case "ECONNREFUSED":
      return "连接被拒绝（wb-proxy 没启动？）";
    case "ECONNRESET":
      return "连接被重置";
    case "ENOTFOUND":
      return "域名解析失败";
    case "EAI_AGAIN":
      return "域名解析超时";
    case "ETIMEDOUT":
    case "UND_ERR_CONNECT_TIMEOUT":
      return "连接超时";
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return "网络不可达";
    case "CERT_HAS_EXPIRED":
      return "证书已过期";
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return "证书校验失败";
    default: {
      const message = typeof error?.message === "string" ? error.message : "";
      return message.length > 0 ? message : "网络请求失败";
    }
  }
}

/**
 * One JSON request with a hard deadline. Throws CheckFailure with a detail
 * string that is safe to show in the app (never includes the password).
 *
 * @param {string} url
 * @param {{method?: string, body?: unknown, headers?: Record<string,string>,
 *   timeoutMs: number, kind?: string, fetchImpl: typeof fetch}} options
 */
async function fetchJson(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  const started = Date.now();
  try {
    /** @type {Record<string,string>} */
    const headers = { accept: "application/json", ...(options.headers ?? {}) };
    let body;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    const response = await options.fetchImpl(url, {
      method: options.method ?? "GET",
      headers,
      body,
      signal: controller.signal,
      // Never follow a redirect on the login POST: a 307/308 would replay the
      // password body at whatever host the redirect names.
      redirect: "manual"
    });
    const text = await response.text();
    const ms = Date.now() - started;
    if (!response.ok) {
      throw new CheckFailure(httpDetail(response.status, text, options.kind), ms, response.status);
    }
    let data;
    try {
      data = text.length === 0 ? {} : JSON.parse(text);
    } catch {
      throw new CheckFailure("返回不是 JSON", ms, response.status);
    }
    return { data, ms };
  } catch (error) {
    if (error instanceof CheckFailure) throw error;
    const ms = Date.now() - started;
    if (controller.signal.aborted) {
      throw new CheckFailure("超时 " + formatSeconds(options.timeoutMs) + " 秒", ms, undefined, true);
    }
    throw new CheckFailure(networkDetail(error), ms, undefined, true);
  } finally {
    clearTimeout(timer);
  }
}

async function checkHealth(baseUrl, fetchImpl) {
  const { data, ms } = await fetchJson(baseUrl + "/health", {
    timeoutMs: HEALTH_TIMEOUT_MS,
    fetchImpl,
    kind: "health"
  });
  if (!isRecord(data) || data.ok !== true) throw new CheckFailure("返回格式不对", ms);
  const parts = [];
  if (Number.isFinite(data.accounts)) parts.push(data.accounts + " 个账号");
  if (Number.isFinite(data.accounts_ready)) parts.push(data.accounts_ready + " 就绪");
  if (typeof data.realm === "string" && data.realm.length > 0) parts.push(data.realm);
  return { data, ms, detail: parts.length > 0 ? parts.join(" / ") : "200" };
}

const MODEL_REALMS = Object.freeze(["cn", "intl"]);
const MODEL_REALM_LABELS = Object.freeze({ cn: "国内版", intl: "国际版" });

async function fetchRealmModels(baseUrl, realm, fetchImpl) {
  const { data, ms } = await fetchJson(baseUrl + "/v1/models?realm=" + encodeURIComponent(realm), {
    timeoutMs: MODELS_TIMEOUT_MS,
    fetchImpl,
    kind: "models"
  });
  const list = isRecord(data) && Array.isArray(data.data)
    ? data.data
    : isRecord(data) && Array.isArray(data.models)
      ? data.models
      : null;
  if (list === null) throw new CheckFailure("返回格式不对", ms);
  if (isRecord(data) && typeof data.realm === "string" && data.realm.length > 0 && data.realm !== realm) {
    throw new CheckFailure("目录区域不对（" + data.realm + "）", ms);
  }
  const ids = [];
  for (const item of list) {
    const id = typeof item === "string" ? item : isRecord(item) ? item.id : undefined;
    if (typeof id === "string" && id.length > 0) ids.push(id);
  }
  if (ids.length === 0) throw new CheckFailure("没有模型", ms);
  return { ids, ms };
}

async function checkModels(baseUrl, fetchImpl) {
  const results = await Promise.all(MODEL_REALMS.map(async (realm) => {
    try {
      const { ids, ms } = await fetchRealmModels(baseUrl, realm, fetchImpl);
      return { realm, ids, ms, error: null };
    } catch (error) {
      return { realm, ids: [], ms: error?.ms ?? 0, error: error?.detail ?? "检测失败" };
    }
  }));
  const successful = results.filter((result) => result.error === null);
  if (successful.length === 0) {
    const first = results[0];
    throw new CheckFailure(first.error ?? "检测失败", first.ms);
  }
  const entries = [];
  const counts = { cn: 0, intl: 0 };
  for (const result of successful) {
    counts[result.realm] = result.ids.length;
    for (const id of result.ids) entries.push({ id, realm: result.realm });
  }
  const realmParts = MODEL_REALMS.map((realm) => {
    const result = results.find((row) => row.realm === realm);
    const label = MODEL_REALM_LABELS[realm];
    return result?.error === null
      ? label + " " + result.ids.length
      : label + "失败";
  });
  return {
    entries,
    counts,
    errors: results.filter((result) => result.error !== null),
    ms: Math.max(...results.map((result) => result.ms)),
    detail: entries.length + " 个模型（" + realmParts.join(" / ") + "）"
  };
}

async function checkLogin(baseUrl, password, fetchImpl) {
  const { data, ms } = await fetchJson(baseUrl + "/panel/login", {
    method: "POST",
    body: { password },
    timeoutMs: LOGIN_TIMEOUT_MS,
    fetchImpl,
    kind: "login"
  });
  const token = isRecord(data) && typeof data.token === "string" ? data.token : "";
  if (token.length === 0) throw new CheckFailure("登录成功但没有 token", ms);
  return { token, ms, detail: "已登录" };
}

async function checkAccounts(baseUrl, token, fetchImpl) {
  const { data, ms } = await fetchJson(baseUrl + "/accounts?realm=all", {
    headers: { "x-panel-token": token },
    timeoutMs: ACCOUNTS_TIMEOUT_MS,
    fetchImpl,
    kind: "accounts"
  });
  if (!isRecord(data) || !Array.isArray(data.accounts)) {
    throw new CheckFailure("返回格式不对", ms);
  }
  const accounts = data.accounts.filter(isRecord);
  const ready = accounts.filter(accountReady).length;
  return { accounts, ms, detail: accounts.length + " 个账号，" + ready + " 就绪" };
}

function finiteNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim().length > 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

/**
 * The gateway writes package timestamps in host-local wall-clock time
 * (`YYYY-MM-DD HH:MM:SS`, no zone). Parse them as local time so the app gets
 * an absolute epoch it can compare with `checkedAt` on any timezone.
 */
function parseLocalTime(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(value.trim());
  if (match === null) return null;
  const date = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6])
  );
  const time = date.getTime();
  return Number.isFinite(time) ? Math.floor(time / 1000) : null;
}

function activeCreditPackages(credits, nowSeconds) {
  const list = Array.isArray(credits.packages) ? credits.packages : [];
  const packages = [];
  for (const item of list) {
    if (!isRecord(item) || item.is_expired === true) continue;
    const remain = finiteNumber(item.remain);
    if (remain === null || remain <= 0) continue;
    const noExpiry = item.no_expiry === true;
    const expiresAt = noExpiry
      ? null
      : parseLocalTime(item.expire_time) ?? parseLocalTime(item.cycle_end_time);
    if (expiresAt !== null && expiresAt <= nowSeconds) continue;
    const rawName = typeof item.name === "string" ? item.name.trim() : "";
    packages.push({
      name: rawName.length > 0 ? rawName.slice(0, 80) : "积分包",
      remain: Math.round(remain * 100) / 100,
      expiresAt
    });
  }
  packages.sort((left, right) => {
    if (left.expiresAt === null && right.expiresAt === null) return 0;
    if (left.expiresAt === null) return 1;
    if (right.expiresAt === null) return -1;
    return left.expiresAt - right.expiresAt;
  });
  return packages;
}

function creditFailure(account, error) {
  const realm = typeof account.realm === "string" && account.realm.length > 0 ? account.realm : undefined;
  return {
    name: accountName(account),
    ...(realm === undefined ? {} : { realm }),
    remain: 0,
    size: 0,
    used: 0,
    updatedAt: null,
    packages: [],
    error: String(error || "获取积分明细失败").slice(0, 160)
  };
}

function summarizeCreditAccount(account, data, nowMs) {
  const nickname = isRecord(data) && typeof data.nickname === "string" ? data.nickname.trim() : "";
  const name = nickname.length > 0 ? nickname : accountName(account);
  const realm = isRecord(data) && typeof data.realm === "string" && data.realm.length > 0
    ? data.realm
    : typeof account.realm === "string" && account.realm.length > 0 ? account.realm : undefined;
  const credits = isRecord(data) && isRecord(data.credits) ? data.credits : null;
  if (credits === null) {
    return { ...creditFailure(account, "没有积分数据"), name };
  }
  const remain = finiteNumber(credits.remain);
  if (remain === null || remain < 0) {
    return { ...creditFailure(account, "没有积分数据"), name };
  }
  const size = Math.max(0, finiteNumber(credits.size) ?? 0);
  const used = Math.max(0, finiteNumber(credits.used) ?? 0);
  const updatedAt = finiteNumber(credits.updated_at);
  return {
    name,
    ...(realm === undefined ? {} : { realm }),
    remain: Math.round(remain * 100) / 100,
    size: Math.round(size * 100) / 100,
    used: Math.round(used * 100) / 100,
    updatedAt: updatedAt !== null && updatedAt > 0 ? Math.floor(updatedAt) : null,
    packages: activeCreditPackages(credits, nowMs / 1000)
  };
}

async function fetchAccountCredits(baseUrl, token, account, nowMs, fetchImpl) {
  const uid = typeof account.uid === "string" ? account.uid.trim() : "";
  if (uid.length === 0) return creditFailure(account, "账号没有 uid");
  const url = baseUrl + "/accounts/credits/detail?uid=" + encodeURIComponent(uid) + "&refresh=1";
  try {
    const { data } = await fetchJson(url, {
      headers: { "x-panel-token": token },
      timeoutMs: CREDITS_TIMEOUT_MS,
      fetchImpl,
      kind: "credits"
    });
    if (!isRecord(data)) return creditFailure(account, "返回格式不对");
    if (data.ok !== true) {
      const message = typeof data.error === "string" && data.error.trim().length > 0
        ? data.error.trim()
        : "获取积分明细失败";
      return creditFailure(account, message);
    }
    return summarizeCreditAccount(account, data, nowMs);
  } catch (error) {
    return creditFailure(account, error?.detail ?? "获取积分明细失败");
  }
}

/**
 * Refresh every account's credits. The gateway's per-account refresh is
 * intentionally single-flight and cheap; a small bounded pool keeps seven
 * accounts well inside the app's request deadline without firing them all at
 * once at the upstream.
 */
async function fetchAllCredits(baseUrl, token, accounts, nowMs, fetchImpl) {
  const results = new Array(accounts.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(CREDITS_CONCURRENCY, accounts.length) },
    async () => {
      while (next < accounts.length) {
        const index = next;
        next += 1;
        results[index] = await fetchAccountCredits(baseUrl, token, accounts[index], nowMs, fetchImpl);
      }
    }
  );
  await Promise.all(workers);
  return results;
}

const GATE_LABELS = [
  ["cooldownFor", "账号冷却"],
  ["restrictedFor", "风控限制"],
  ["breakerFor", "熔断"],
  ["degradeFor", "降级"]
];

function gateSeconds(account) {
  let max = 0;
  for (const [key] of GATE_LABELS) {
    const seconds = Number(account[key]);
    if (Number.isFinite(seconds) && seconds > 0) max = Math.max(max, seconds);
  }
  return max;
}

function gateEntries(account, nowSeconds) {
  const entries = [];
  for (const [key, label] of GATE_LABELS) {
    const seconds = Number(account[key]);
    if (Number.isFinite(seconds) && seconds > 0) {
      entries.push({ label, until: nowSeconds + seconds });
    }
  }
  return entries;
}

function hardBlocked(account) {
  return account.enabled === false || account.tokenExpired === true || account.needRelogin === true;
}

function accountReady(account) {
  return !hardBlocked(account) && gateSeconds(account) === 0;
}

function accountName(account) {
  const nickname = typeof account.nickname === "string" ? account.nickname.trim() : "";
  if (nickname.length > 0) return nickname;
  const uid = typeof account.uid === "string" ? account.uid.trim() : "";
  return uid.length > 0 ? uid.slice(0, 8) : "未知账号";
}

function activeModelCooldowns(account, nowSeconds) {
  const list = Array.isArray(account.modelCooldowns) ? account.modelCooldowns : [];
  const active = [];
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const expiresAt = Number(entry.expiresAt);
    if (Number.isFinite(expiresAt) && expiresAt > nowSeconds) {
      active.push({ model: String(entry.model ?? ""), until: expiresAt });
    }
  }
  return active;
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (days > 0) return days + " 天 " + hours + " 小时";
  if (hours > 0) return hours + " 小时 " + minutes + " 分";
  if (minutes > 0) return minutes + " 分 " + secs + " 秒";
  return secs + " 秒";
}

/**
 * Why this account cannot serve this model, or null when it can. Hard blocks
 * have no recovery time; cooldowns and gates do.
 */
function accountBlock(account, model, nowSeconds) {
  if (account.enabled === false) return { status: "已禁用", until: null, remaining: 0 };
  if (account.tokenExpired === true || account.needRelogin === true) {
    return { status: "凭证过期", until: null, remaining: 0 };
  }
  const reasons = [];
  let until = 0;
  for (const entry of gateEntries(account, nowSeconds)) {
    reasons.push(entry.label);
    until = Math.max(until, entry.until);
  }
  for (const cooldown of activeModelCooldowns(account, nowSeconds)) {
    if (cooldown.model === model) {
      reasons.push("模型限流");
      until = Math.max(until, cooldown.until);
    }
  }
  if (reasons.length === 0) return null;
  return {
    status: reasons.join(" / "),
    until: until > nowSeconds ? until : null,
    remaining: until > nowSeconds ? Math.max(0, Math.round(until - nowSeconds)) : 0
  };
}

/** One model row plus the accounts that cannot serve it. */
function analyseModel(model, accounts, nowSeconds) {
  let usable = 0;
  let earliest = 0;
  const detail = [];
  for (const account of accounts) {
    const blocked = accountBlock(account, model, nowSeconds);
    if (blocked === null) {
      usable += 1;
      continue;
    }
    detail.push({
      name: accountName(account),
      status: blocked.status,
      until: blocked.until,
      remaining: blocked.remaining
    });
    if (blocked.until !== null && blocked.until > nowSeconds) {
      earliest = earliest === 0 ? blocked.until : Math.min(earliest, blocked.until);
    }
  }
  const total = accounts.length;
  const ready = usable > 0;
  return {
    model,
    ready,
    usable,
    total,
    status: ready ? "可用" : detail.some((row) => row.until !== null) ? "冷却" : "账号全部不可用",
    until: earliest > 0 ? earliest : null,
    remaining: earliest > 0 ? Math.max(0, Math.round(earliest - nowSeconds)) : 0,
    detail
  };
}

/**
 * Per-model availability. Mirrors the exe's rules:
 *   - hard block: disabled / expired credential -> never usable
 *   - global gate: cooldownFor / restrictedFor / breakerFor / degradeFor
 *   - per-model gate: modelCooldowns[].expiresAt
 * A model is ready when at least one account can serve it. The `detail` rows
 * answer "which account is unavailable, why, and when will it recover".
 */
function analyse(models, accounts, nowMs) {
  const nowSeconds = nowMs / 1000;
  if (accounts.length === 0) {
    return {
      ok: false,
      readyModels: 0,
      accountsReady: 0,
      cooling: 0,
      nextRecovery: null,
      detail: "没有账号",
      models: []
    };
  }
  const accountsReady = accounts.filter(accountReady).length;
  const rows = models.map((entry) => {
    const model = typeof entry === "string" ? entry : entry.id;
    const realm = typeof entry === "string" ? undefined : entry.realm;
    const row = analyseModel(model, accounts, nowSeconds);
    return realm === undefined ? row : { ...row, realm };
  });
  // Unavailable models first, then models with some cooling accounts, then
  // fully available ones: the page is long and the problems must be visible.
  const severity = (row) => (row.ready ? (row.detail.length > 0 ? 1 : 2) : 0);
  const realmRank = (realm) => (realm === "cn" ? 0 : realm === "intl" ? 1 : 2);
  rows.sort((left, right) => {
    const diff = severity(left) - severity(right);
    if (diff !== 0) return diff;
    const realmDiff = realmRank(left.realm) - realmRank(right.realm);
    return realmDiff !== 0 ? realmDiff : left.model.localeCompare(right.model);
  });
  const readyModels = rows.filter((row) => row.ready).length;
  let nextUntil = 0;
  for (const row of rows) {
    for (const account of row.detail) {
      if (account.until !== null && account.until > nowSeconds) {
        nextUntil = nextUntil === 0 ? account.until : Math.min(nextUntil, account.until);
      }
    }
  }
  const cooling = accounts.filter((account) => {
    if (hardBlocked(account)) return false;
    return gateSeconds(account) > 0 || activeModelCooldowns(account, nowSeconds).length > 0;
  }).length;
  const parts = [readyModels + "/" + models.length + " 个模型可用"];
  if (cooling > 0) parts.push(cooling + " 个账号限流");
  if (nextUntil > 0) {
    parts.push("最快 " + formatDuration(nextUntil - nowSeconds) + "后恢复");
  }
  return {
    ok: readyModels === models.length,
    readyModels,
    accountsReady,
    cooling,
    nextRecovery: nextUntil > 0 ? formatDuration(nextUntil - nowSeconds) : null,
    detail: parts.join("；"),
    models: rows
  };
}

/**
 * Run the full check. The returned items are display-ready and never contain
 * account credentials.
 *
 * @param {{baseUrl: string, password?: string, now?: () => number,
 *   fetchImpl?: typeof fetch}} options
 */
export async function checkWorkBuddy(options) {
  const baseUrl = typeof options?.baseUrl === "string" ? options.baseUrl.replace(/\/+$/, "") : "";
  if (baseUrl.length === 0) throw new Error("WorkBuddy panel URL is not configured");
  const password = typeof options?.password === "string" ? options.password : "";
  const now = typeof options?.now === "function" ? options.now() : Date.now();
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  /** @type {Array<{id:string,name:string,ok:boolean|null,ms:number,detail:string}>} */
  const items = [];
  const summary = {
    models: 0,
    modelsReady: 0,
    modelsCn: 0,
    modelsIntl: 0,
    modelRealmErrors: [],
    accounts: 0,
    accountsReady: 0,
    realm: null,
    cooling: 0,
    nextRecovery: null
  };
  const add = (id, name, ok, ms, detail) => {
    items.push({ id, name, ok, ms: Math.max(0, Math.round(Number.isFinite(ms) ? ms : 0)), detail });
  };
  /** @type {Array<object>} */
  let modelDetails = [];

  let health = null;
  let gatewayNetworkDown = false;
  try {
    health = await checkHealth(baseUrl, fetchImpl);
    add("gateway", "网关在线", true, health.ms, health.detail);
    if (typeof health.data.realm === "string" && health.data.realm.length > 0) {
      summary.realm = health.data.realm;
    }
  } catch (error) {
    gatewayNetworkDown = error?.network === true;
    add("gateway", "网关在线", false, error?.ms ?? 0, error?.detail ?? "检测失败");
  }

  // A refused/timed-out gateway makes the remaining probes pointless; skipping
  // them keeps "stop wb-proxy → re-check" fast (2.5 s) instead of ~21 s.
  if (gatewayNetworkDown) {
    add("models", "模型目录", null, 0, "网关不通，已跳过");
    add("login", "面板登录", null, 0, "网关不通，已跳过");
    add("accounts", "账号列表", null, 0, "网关不通，已跳过");
    add("availability", "模型可用", null, 0, "网关不通，已跳过");
    return { ok: false, checkedAt: now, mode: "public", items, summary, models: [] };
  }

  let models = null;
  try {
    models = await checkModels(baseUrl, fetchImpl);
    add("models", "模型目录", true, models.ms, models.detail);
    summary.models = models.entries.length;
    summary.modelsCn = models.counts.cn;
    summary.modelsIntl = models.counts.intl;
    summary.modelRealmErrors = models.errors.map((result) => result.realm);
  } catch (error) {
    add("models", "模型目录", false, error?.ms ?? 0, error?.detail ?? "检测失败");
  }

  let login = null;
  let accounts = null;
  let creditDetails;
  if (password.length > 0) {
    try {
      login = await checkLogin(baseUrl, password, fetchImpl);
      add("login", "面板登录", true, login.ms, login.detail);
    } catch (error) {
      add("login", "面板登录", false, error?.ms ?? 0, error?.detail ?? "检测失败");
    }
    if (login === null) {
      add("accounts", "账号列表", null, 0, "登录失败，已跳过");
    } else {
      try {
        accounts = await checkAccounts(baseUrl, login.token, fetchImpl);
        add("accounts", "账号列表", true, accounts.ms, accounts.detail);
        summary.accounts = accounts.accounts.length;
        summary.accountsReady = accounts.accounts.filter(accountReady).length;
      } catch (error) {
        add("accounts", "账号列表", false, error?.ms ?? 0, error?.detail ?? "检测失败");
      }
      if (accounts !== null) {
        try {
          creditDetails = await fetchAllCredits(
            baseUrl,
            login.token,
            accounts.accounts,
            now,
            fetchImpl
          );
        } catch (error) {
          const detail = error?.detail ?? error?.message ?? "获取积分明细失败";
          creditDetails = accounts.accounts.map((account) => creditFailure(account, detail));
        }
      }
    }
  } else {
    add("login", "面板登录", null, 0, "未输入面板密码");
    add("accounts", "账号列表", null, 0, "未输入面板密码");
  }

  if (models !== null && accounts !== null) {
    const started = Date.now();
    const analysis = analyse(models.entries, accounts.accounts, now);
    add("availability", "模型可用", analysis.ok, Date.now() - started, analysis.detail);
    summary.modelsReady = analysis.readyModels;
    summary.cooling = analysis.cooling;
    summary.nextRecovery = analysis.nextRecovery;
    modelDetails = analysis.models;
  } else {
    let skipDetail;
    if (password.length === 0) skipDetail = "输入面板密码后查看";
    else if (models === null && accounts !== null) skipDetail = "模型目录不可用，已跳过";
    else skipDetail = "账号列表不可用，已跳过";
    add("availability", "模型可用", null, 0, skipDetail);
  }

  return {
    ok: items.every((item) => item.ok !== false),
    checkedAt: now,
    mode: password.length > 0 && login !== null ? "panel" : "public",
    items,
    summary,
    models: modelDetails,
    ...(creditDetails === undefined ? {} : { credits: creditDetails })
  };
}
