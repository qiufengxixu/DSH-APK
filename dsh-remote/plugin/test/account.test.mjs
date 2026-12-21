/**
 * GET /v1/account and the probe behind it: is a DeepSeek account signed in on
 * this host, and what does its wallet say?
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createAccountProbe } from "../src/net/account.mjs";
import { pairDevice, request, startHarness } from "./helpers/harness.mjs";

const LINKS = { usageUrl: "https://platform.deepseek.com/usage", topUpUrl: "https://platform.deepseek.com/top_up" };

/** A fake `deepseekAccount` service. */
function fakeAccount(options = {}) {
  const calls = [];
  const service = {
    async getState() {
      calls.push("getState");
      if (options.stateError === true) throw new Error("boom");
      return { status: options.signedIn === false ? "signed-out" : "credential-stored", links: LINKS, attempt: null };
    },
    async getProfile() {
      calls.push("getProfile");
      if (options.profileError === true) throw new Error("nope");
      if (options.profileFailed === true) return { status: "failed" };
      return { status: "ready", value: { id: "u1", name: "张三", contact: "z***@example.com", avatarUrl: null } };
    },
    async getBalance() {
      calls.push("getBalance");
      if (options.balanceHang === true) return new Promise(() => undefined);
      if (options.balanceFailed === true) return { status: "failed" };
      return {
        status: "ready",
        value: [{ currency: "CNY", balance: "12.34" }],
        bonusWallets: [{ currency: "CNY", balance: "0.00" }]
      };
    }
  };
  const ctx = { get: (name) => (name === "deepseekAccount" ? service : undefined) };
  return { ctx, calls, service };
}

test("a host without the account service reports it instead of failing", async () => {
  const probe = createAccountProbe({ ctx: { get: () => undefined } });
  assert.equal(probe.available(), false);
  const answer = await probe.inspect();
  assert.equal(answer.available, false);
  assert.equal(answer.signedIn, false);
  assert.equal(answer.balances, null);
});

test("signed out is a normal answer with no platform query", async () => {
  const { ctx, calls } = fakeAccount({ signedIn: false });
  const probe = createAccountProbe({ ctx });
  assert.equal(probe.available(), true);
  const answer = await probe.inspect();
  assert.equal(answer.available, true);
  assert.equal(answer.signedIn, false);
  assert.deepEqual(answer.links, LINKS);
  assert.deepEqual(calls, ["getState"], "no profile or balance request while signed out");
});

test("a signed-in account reports name, contact and wallets", async () => {
  const { ctx } = fakeAccount();
  const answer = await createAccountProbe({ ctx }).inspect();
  assert.equal(answer.signedIn, true);
  assert.deepEqual(answer.profile, { name: "张三", contact: "z***@example.com", avatarUrl: null });
  assert.deepEqual(answer.balances, [{ currency: "CNY", balance: "12.34" }]);
  assert.deepEqual(answer.bonusWallets, [{ currency: "CNY", balance: "0.00" }]);
  assert.equal(answer.error, undefined);
});

test("profile and balance failures degrade one at a time", async () => {
  const profileFailed = await createAccountProbe({ ctx: fakeAccount({ profileFailed: true }).ctx }).inspect();
  assert.equal(profileFailed.signedIn, true);
  assert.equal(profileFailed.profile, null);
  assert.equal(profileFailed.error, "profile-failed");
  assert.equal(profileFailed.balances?.[0]?.balance, "12.34", "the wallet still shows");

  const balanceFailed = await createAccountProbe({ ctx: fakeAccount({ balanceFailed: true }).ctx }).inspect();
  assert.equal(balanceFailed.balances, null);
  assert.equal(balanceFailed.error, "balance-failed");
  assert.equal(balanceFailed.profile?.name, "张三");

  const stateFailed = await createAccountProbe({ ctx: fakeAccount({ stateError: true }).ctx }).inspect();
  assert.equal(stateFailed.error, "state-failed");
  assert.equal(stateFailed.signedIn, false);
});

test("a hanging platform query times out instead of holding the response", async () => {
  const { ctx } = fakeAccount({ balanceHang: true });
  const started = Date.now();
  const answer = await createAccountProbe({ ctx, timeoutMs: 40 }).inspect();
  assert.equal(answer.error, "balance-timeout");
  assert.ok(Date.now() - started < 2000);
});

test("one answer is reused inside the TTL", async () => {
  const { ctx, calls } = fakeAccount();
  let clock = 1_000;
  const probe = createAccountProbe({ ctx, now: () => clock, ttlMs: 500 });
  await probe.inspect();
  await probe.inspect();
  assert.deepEqual(calls, ["getState", "getProfile", "getBalance"], "the second call costs no request");
  clock += 600;
  await probe.inspect();
  assert.equal(calls.length, 6);
});

test("GET /v1/account needs a token and answers with the probe payload", async () => {
  const harness = await startHarness({
    account: { available: () => true, inspect: async () => ({ available: true, signedIn: false, profile: null, balances: null, bonusWallets: null, links: LINKS, checkedAt: 1 }), reset() {} }
  });
  try {
    assert.equal((await request(harness.baseUrl, "/v1/account")).status, 401);
    const paired = await pairDevice(harness);
    const answer = await request(harness.baseUrl, "/v1/account", { token: paired.token });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.signedIn, false);
    const host = await request(harness.baseUrl, "/v1/host", { token: paired.token });
    assert.equal(host.body.capabilities.account, true);
  } finally {
    await harness.close();
  }
});
