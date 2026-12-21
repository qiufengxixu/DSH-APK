/**
 * account.mjs - the DeepSeek account signed in on this host, when there is one.
 *
 * The app shows two unrelated things side by side: the official DeepSeek account
 * (who is signed in, what the wallet holds) and a host-local dashboard that some
 * users run behind it. The dashboard is the panel proxy; the account lives in
 * DSH's own `deepseekAccount` service, so this module only translates it into a
 * small, client-safe payload. Nothing here is cached to disk and no credential
 * ever leaves the host: `getState()` reads a local record, `getProfile()` and
 * `getBalance()` ask the platform.
 *
 * A host that never signed in (or does not load the account service) is not an
 * error: the payload says so and the app prints "未登录" / "不支持".
 */

/** How long one account answer is reused, so a settings refresh costs no request. */
export const ACCOUNT_CACHE_MS = 30_000;

/** Deadline for one platform query (profile or balance). */
export const ACCOUNT_QUERY_TIMEOUT_MS = 8000;

/** Race a promise against a deadline; never rejects. */
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, ms);
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    Promise.resolve(promise).then(done, () => done(fallback));
  });
}

/** The client identity DSH's account service expects with a query. */
function clientMetadata(now) {
  const offsetSeconds = -new Date(now()).getTimezoneOffset() * 60;
  return { version: "1.0.0", locale: "zh_CN", timezoneOffsetSeconds: offsetSeconds };
}

/**
 * @param {{ctx?: object, now?: () => number, ttlMs?: number,
 *   timeoutMs?: number, logger?: {debug?: Function, warn?: Function}}} [options]
 */
export function createAccountProbe(options = {}) {
  const ctx = options.ctx;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? ACCOUNT_CACHE_MS;
  const timeoutMs = options.timeoutMs ?? ACCOUNT_QUERY_TIMEOUT_MS;
  const logger = options.logger;
  let cached = null;
  let inflight = null;

  /** DSH's account service, if this profile loads it. */
  function service() {
    try {
      if (typeof ctx?.get === "function") return ctx.get("deepseekAccount");
      return ctx?.deepseekAccount;
    } catch {
      return undefined;
    }
  }

  /** True when the host can answer the question at all. */
  function available() {
    return typeof service()?.getState === "function";
  }

  async function read() {
    const account = service();
    const empty = {
      available: false,
      signedIn: false,
      profile: null,
      balances: null,
      bonusWallets: null,
      links: null,
      checkedAt: now()
    };
    if (typeof account?.getState !== "function") return empty;

    let state;
    try {
      state = await account.getState();
    } catch (error) {
      logger?.warn?.("dsh-remote: account getState failed: " + (error?.message ?? error));
      return { ...empty, available: true, error: "state-failed" };
    }
    const links = state !== null && typeof state.links === "object" ? state.links : null;
    if (state?.status !== "credential-stored") {
      // Signed out: presence of a credential is what "signed in" means here.
      return { ...empty, available: true, links };
    }

    const client = clientMetadata(now);
    const profileResult = await withTimeout(
      Promise.resolve().then(() => account.getProfile(client)).catch(() => null),
      timeoutMs,
      "timeout"
    );
    const balanceResult = await withTimeout(
      Promise.resolve().then(() => account.getBalance(client)).catch(() => null),
      timeoutMs,
      "timeout"
    );

    let error;
    let profile = null;
    if (profileResult === "timeout") error = "profile-timeout";
    else if (profileResult === null) {
      // The grant disappeared between getState and the query.
      return { ...empty, available: true, links };
    } else if (profileResult.status === "ready") {
      const value = profileResult.value ?? {};
      profile = {
        name: typeof value.name === "string" ? value.name : null,
        contact: typeof value.contact === "string" ? value.contact : null,
        avatarUrl: typeof value.avatarUrl === "string" ? value.avatarUrl : null
      };
    } else {
      error = "profile-failed";
    }

    let balances = null;
    let bonusWallets = null;
    const wallets = (value) => Array.isArray(value)
      ? value
        .filter((wallet) => wallet !== null && typeof wallet === "object" && typeof wallet.balance === "string")
        .map((wallet) => ({ currency: String(wallet.currency ?? "CNY"), balance: wallet.balance }))
      : null;
    if (balanceResult === "timeout") error = error ?? "balance-timeout";
    else if (balanceResult === null) error = error ?? "balance-failed";
    else if (balanceResult.status === "ready") {
      balances = wallets(balanceResult.value);
      bonusWallets = wallets(balanceResult.bonusWallets);
    } else {
      error = error ?? "balance-failed";
    }

    return {
      available: true,
      signedIn: true,
      profile,
      balances,
      bonusWallets,
      links,
      ...(error === undefined ? {} : { error }),
      checkedAt: now()
    };
  }

  return {
    available,
    /** Never throws; the answer is cached for `ttlMs`. */
    async inspect() {
      if (cached !== null && now() - cached.at < ttlMs) return cached.value;
      if (inflight !== null) return inflight;
      const attempt = read().then((value) => {
        cached = { at: now(), value };
        if (inflight === attempt) inflight = null;
        return value;
      });
      inflight = attempt;
      return attempt;
    },
    reset() {
      cached = null;
      inflight = null;
    }
  };
}
