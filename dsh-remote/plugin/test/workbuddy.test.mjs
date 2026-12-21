import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { pairDevice, request, startHarness } from "./helpers/harness.mjs";

const NOW = 1796610000000;

/** A fake wb-proxy: the four endpoints the check talks to. */
async function startGateway(options = {}) {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const path = req.url.split("?")[0];
      const url = new URL(req.url, "http://127.0.0.1");
      const realm = url.searchParams.get("realm");
      // The panel proxy's startup liveness probe is not part of the check.
      if (req.headers["x-dsh-remote-probe"] === "1" || path === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("ok");
        return;
      }
      seen.push({ method: req.method, url: req.url, body, headers: req.headers });
      const send = (status, payload) => {
        res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(payload));
      };
      if (path === "/health") {
        if (options.healthStatus !== undefined && options.healthStatus !== 200) {
          return send(options.healthStatus, { error: { message: "health down" } });
        }
        return send(200, {
          ok: true,
          realm: "cn",
          accounts: 2,
          accounts_ready: 2,
          api_key_required: false
        });
      }
      if (path === "/v1/models") {
        if (realm === "intl" && options.modelsIntlStatus !== undefined && options.modelsIntlStatus !== 200) {
          return send(options.modelsIntlStatus, { error: { message: "intl models down" } });
        }
        if (options.modelsStatus !== undefined && options.modelsStatus !== 200) {
          return send(options.modelsStatus, { error: { message: "models down" } });
        }
        const data = options.modelsByRealm?.[realm] ?? (realm === "intl"
          ? [{ id: "m3" }, { id: "m4" }]
          : [{ id: "m1" }, { id: "m2" }]);
        return send(200, { object: "list", data, realm: realm ?? "cn" });
      }
      if (path === "/panel/login") {
        if (options.loginStatus !== undefined && options.loginStatus !== 200) {
          return send(options.loginStatus, { error: { message: "invalid panel password" } });
        }
        let parsed = {};
        try {
          parsed = JSON.parse(body);
        } catch {
          parsed = {};
        }
        if (parsed.password !== "secret") {
          return send(401, { error: { message: "invalid panel password" } });
        }
        return send(200, { ok: true, token: "tok-123" });
      }
      if (path === "/accounts") {
        if (options.accountsStatus !== undefined && options.accountsStatus !== 200) {
          return send(options.accountsStatus, { error: { message: "accounts down" } });
        }
        if (req.headers["x-panel-token"] !== "tok-123") {
          return send(401, { error: { message: "panel password required" } });
        }
        return send(200, options.accountsPayload ?? {
          accounts: [
            {
              uid: "u1", nickname: "alpha", enabled: true, realm: "intl",
              modelCooldowns: [], cooldownFor: 0, restrictedFor: 0,
              breakerFor: 0, degradeFor: 0
            },
            {
              uid: "u2", nickname: "beta", enabled: true, realm: "cn",
              modelCooldowns: [{ model: "m2", expiresAt: NOW / 1000 + 600 }],
              cooldownFor: 0, restrictedFor: 0, breakerFor: 0, degradeFor: 0
            }
          ]
        });
      }
      if (path === "/accounts/credits/detail") {
        if (options.creditsStatus !== undefined && options.creditsStatus !== 200) {
          return send(options.creditsStatus, { error: { message: "credits down" } });
        }
        if (req.headers["x-panel-token"] !== "tok-123") {
          return send(401, { error: { message: "panel password required" } });
        }
        const uid = new URL(req.url, "http://127.0.0.1").searchParams.get("uid");
        const defaults = {
          u1: {
            ok: true,
            uid: "u1",
            nickname: "alpha",
            realm: "intl",
            credits: {
              remain: 470,
              size: 500,
              used: 30,
              updated_at: NOW / 1000,
              packages: [
                {
                  name: "Bonus Pack",
                  remain: 30,
                  size: 30,
                  used: 0,
                  no_expiry: false,
                  is_expired: false,
                  expire_time: "2027-01-07 05:44:41"
                },
                {
                  name: "Free Plan",
                  remain: 440,
                  size: 470,
                  used: 30,
                  no_expiry: true,
                  is_expired: false,
                  expire_time: "2035-03-06 10:44:49"
                }
              ]
            }
          },
          u2: {
            ok: true,
            uid: "u2",
            nickname: "beta",
            realm: "cn",
            credits: {
              remain: 180,
              size: 200,
              used: 20,
              updated_at: NOW / 1000,
              packages: [
                {
                  name: "体验包",
                  remain: 180,
                  size: 200,
                  used: 20,
                  no_expiry: true,
                  is_expired: false,
                  expire_time: "2035-01-01 00:00:00"
                }
              ]
            }
          }
        };
        const payload = options.creditPayloads?.[uid] ?? defaults[uid];
        if (payload === undefined) return send(404, { ok: false, error: "未找到指定账号" });
        return send(200, payload);
      }
      return send(404, { error: { message: "not found" } });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: "http://127.0.0.1:" + server.address().port,
    seen,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

/** A port nobody listens on: bind, note it, close. */
async function closedPort() {
  const server = createServer(() => {});
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startCheckHarness(gateway) {
  const harness = await startHarness({
    now: () => NOW,
    config: { panelUrl: gateway.baseUrl }
  });
  const paired = await pairDevice(harness);
  return { harness, token: paired.token };
}

function itemsById(body) {
  return Object.fromEntries(body.items.map((item) => [item.id, item]));
}

test("the workbuddy capability is advertised and the route requires a device token", async () => {
  const gateway = await startGateway();
  const harness = await startHarness({ config: { panelUrl: gateway.baseUrl } });
  try {
    await harness.runtime.service.panelProxy.probe();
    assert.equal(harness.runtime.service.hostDescriptor().capabilities.workbuddy, true);
    const anonymous = await request(harness.baseUrl, "/v1/workbuddy/check", { method: "POST", body: {} });
    assert.equal(anonymous.status, 401);
    const paired = await pairDevice(harness);
    const answer = await request(harness.baseUrl, "/v1/workbuddy/check", {
      method: "POST",
      token: paired.token,
      body: {}
    });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.items.length, 5);
  } finally {
    await harness.close();
    await gateway.close();
  }
});

test("a plain DSH host never advertises the WorkBuddy card", async () => {
  const port = await closedPort();
  const harness = await startHarness({ config: { panelUrl: "http://127.0.0.1:" + port } });
  try {
    await harness.runtime.service.panelProxy.probe();
    assert.equal(harness.runtime.service.panelProxy.everReached(), false);
    assert.equal(harness.runtime.service.hostDescriptor().capabilities.workbuddy, false);
  } finally {
    await harness.close();
  }
});

test("a dashboard that answered once keeps the card after it stops", async () => {
  const gateway = await startGateway();
  const harness = await startHarness({ config: { panelUrl: gateway.baseUrl } });
  try {
    assert.equal(await harness.runtime.service.panelProxy.probe(), true);
    assert.equal(harness.runtime.service.hostDescriptor().capabilities.workbuddy, true);
    await gateway.close();
    assert.equal(await harness.runtime.service.panelProxy.probe(), false);
    assert.equal(harness.runtime.service.panelProxy.everReached(), true);
    assert.equal(harness.runtime.service.hostDescriptor().capabilities.workbuddy, true);
  } finally {
    await harness.close();
    await gateway.close();
  }
});

test("without a password the public checks still run and the private rows are skipped", async () => {
  const gateway = await startGateway();
  const { harness, token } = await startCheckHarness(gateway);
  try {
    const answer = await request(harness.baseUrl, "/v1/workbuddy/check", {
      method: "POST",
      token,
      body: {}
    });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.ok, true);
    assert.equal(answer.body.mode, "public");
    const items = itemsById(answer.body);
    assert.equal(items.gateway.ok, true);
    assert.match(items.gateway.detail, /2 个账号/);
    assert.equal(items.models.ok, true);
    assert.equal(items.models.detail, "4 个模型（国内版 2 / 国际版 2）");
    assert.equal(items.login.ok, null);
    assert.equal(items.login.detail, "未输入面板密码");
    assert.equal(items.accounts.ok, null);
    assert.equal(items.availability.ok, null);
    assert.equal(answer.body.credits, undefined);
    assert.equal(gateway.seen.some((row) => row.url.startsWith("/panel/login")), false);
    assert.equal(gateway.seen.some((row) => row.url.startsWith("/accounts")), false);
  } finally {
    await harness.close();
    await gateway.close();
  }
});

test("a password runs login and accounts and never appears in the response", async () => {
  const gateway = await startGateway();
  const { harness, token } = await startCheckHarness(gateway);
  try {
    const answer = await request(harness.baseUrl, "/v1/workbuddy/check", {
      method: "POST",
      token,
      body: { password: "secret" }
    });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.ok, true);
    assert.equal(answer.body.mode, "panel");
    const items = itemsById(answer.body);
    assert.equal(items.login.ok, true);
    assert.equal(items.login.detail, "已登录");
    assert.equal(items.accounts.ok, true);
    assert.match(items.accounts.detail, /2 个账号，2 就绪/);
    assert.equal(items.availability.ok, true);
    assert.match(items.availability.detail, /^4\/4 个模型可用；1 个账号限流；最快 10 分 0 秒后恢复$/);
    assert.equal(answer.body.summary.models, 4);
    assert.equal(answer.body.summary.modelsReady, 4);
    assert.equal(answer.body.summary.modelsCn, 2);
    assert.equal(answer.body.summary.modelsIntl, 2);
    assert.equal(answer.body.summary.accounts, 2);
    assert.equal(answer.body.summary.accountsReady, 2);
    assert.equal(answer.body.summary.cooling, 1);
    assert.match(answer.body.summary.nextRecovery, /分/);
    assert.equal(answer.body.models.length, 4);
    assert.equal(answer.body.credits.length, 2);
    const alphaCredits = answer.body.credits.find((row) => row.name === "alpha");
    assert.equal(alphaCredits.realm, "intl");
    assert.equal(alphaCredits.remain, 470);
    assert.equal(alphaCredits.size, 500);
    assert.equal(alphaCredits.used, 30);
    assert.equal(alphaCredits.updatedAt, NOW / 1000);
    assert.equal(alphaCredits.error, undefined);
    assert.equal(alphaCredits.packages.length, 2);
    assert.equal(alphaCredits.packages[0].name, "Bonus Pack");
    assert.equal(alphaCredits.packages[0].remain, 30);
    assert.equal(
      alphaCredits.packages[0].expiresAt,
      new Date(2027, 0, 7, 5, 44, 41).getTime() / 1000
    );
    assert.equal(alphaCredits.packages[1].expiresAt, null, "no_expiry packages have no timestamp");
    const m2 = answer.body.models.find((row) => row.model === "m2");
    assert.equal(m2.realm, "cn");
    assert.equal(m2.ready, true);
    assert.equal(m2.usable, 1);
    assert.equal(m2.total, 2);
    assert.equal(m2.detail.length, 1);
    assert.equal(m2.detail[0].name, "beta");
    assert.equal(m2.detail[0].status, "模型限流");
    assert.ok(m2.detail[0].remaining > 0);
    const m1 = answer.body.models.find((row) => row.model === "m1");
    assert.equal(m1.detail.length, 0);
    const m3 = answer.body.models.find((row) => row.model === "m3");
    assert.equal(m3.realm, "intl");
    assert.equal(answer.text.includes("secret"), false, "the password must not be echoed");

    const login = gateway.seen.find((row) => row.url === "/panel/login");
    assert.deepEqual(JSON.parse(login.body), { password: "secret" });
    const accounts = gateway.seen.find((row) => row.url.startsWith("/accounts"));
    assert.equal(accounts.headers["x-panel-token"], "tok-123");
    const creditRequests = gateway.seen.filter((row) => row.url.startsWith("/accounts/credits/detail"));
    assert.equal(creditRequests.length, 2);
    for (const row of creditRequests) {
      assert.equal(row.headers["x-panel-token"], "tok-123");
      assert.match(row.url, /refresh=1/);
    }
  } finally {
    await harness.close();
    await gateway.close();
  }
});

test("one account's credit failure is reported without failing the model check", async () => {
  const gateway = await startGateway({
    creditPayloads: {
      u1: { ok: false, error: "上游超时" }
    }
  });
  const { harness, token } = await startCheckHarness(gateway);
  try {
    const answer = await request(harness.baseUrl, "/v1/workbuddy/check", {
      method: "POST",
      token,
      body: { password: "secret" }
    });
    assert.equal(answer.body.ok, true);
    const items = itemsById(answer.body);
    assert.equal(items.accounts.ok, true);
    assert.equal(items.availability.ok, true);
    assert.equal(answer.body.credits.length, 2);
    const failed = answer.body.credits.find((row) => row.name === "alpha");
    assert.equal(failed.error, "上游超时");
    assert.equal(failed.packages.length, 0);
    const okRow = answer.body.credits.find((row) => row.name === "beta");
    assert.equal(okRow.realm, "cn");
    assert.equal(okRow.error, undefined);
    assert.equal(okRow.remain, 180);
  } finally {
    await harness.close();
    await gateway.close();
  }
});

test("credit packages with no remainder or a past expiry are not sent to the phone", async () => {
  const gateway = await startGateway({
    creditPayloads: {
      u1: {
        ok: true,
        uid: "u1",
        nickname: "alpha",
        realm: "intl",
        credits: {
          remain: 25,
          size: 60,
          used: 35,
          updated_at: NOW / 1000,
          packages: [
            { name: "zero", remain: 0, no_expiry: false, is_expired: false, expire_time: "2027-01-07 05:44:41" },
            { name: "expired", remain: 10, no_expiry: false, is_expired: true, expire_time: "2027-01-07 05:44:41" },
            { name: "past", remain: 5, no_expiry: false, is_expired: false, expire_time: "2020-01-01 00:00:00" },
            { name: "soon", remain: 10, no_expiry: false, is_expired: false, expire_time: "2027-01-07 05:44:41" },
            { name: "forever", remain: 15, no_expiry: true, is_expired: false, expire_time: "2035-01-01 00:00:00" }
          ]
        }
      }
    }
  });
  const { harness, token } = await startCheckHarness(gateway);
  try {
    const answer = await request(harness.baseUrl, "/v1/workbuddy/check", {
      method: "POST",
      token,
      body: { password: "secret" }
    });
    const alpha = answer.body.credits.find((row) => row.name === "alpha");
    assert.equal(alpha.remain, 25);
    assert.deepEqual(alpha.packages.map((item) => item.name), ["soon", "forever"]);
    assert.equal(alpha.packages[0].remain, 10);
    assert.equal(alpha.packages[1].expiresAt, null);
  } finally {
    await harness.close();
    await gateway.close();
  }
});

test("a model with no usable account lists every blocked account and why", async () => {
  const gateway = await startGateway({
    accountsPayload: {
      accounts: [
        { uid: "u1", nickname: "disabled", enabled: false, realm: "cn", modelCooldowns: [] },
        { uid: "u2", nickname: "cooling", enabled: true, realm: "cn", modelCooldowns: [], cooldownFor: 600 }
      ]
    }
  });
  const { harness, token } = await startCheckHarness(gateway);
  try {
    const answer = await request(harness.baseUrl, "/v1/workbuddy/check", {
      method: "POST",
      token,
      body: { password: "secret" }
    });
    assert.equal(answer.body.ok, false);
    const model = answer.body.models.find((row) => row.model === "m1");
    assert.equal(model.ready, false);
    assert.equal(model.usable, 0);
    assert.equal(model.total, 2);
    assert.equal(model.status, "冷却");
    assert.equal(model.detail.length, 2);
    const byName = Object.fromEntries(model.detail.map((row) => [row.name, row]));
    assert.equal(byName.disabled.status, "已禁用");
    assert.equal(byName.disabled.remaining, 0);
    assert.equal(byName.cooling.status, "账号冷却");
    assert.ok(byName.cooling.remaining > 0);
    assert.ok(model.remaining > 0);
  } finally {
    await harness.close();
    await gateway.close();
  }
});

test("a wrong password fails the login row, skips accounts, and does not leak the input", async () => {
  const gateway = await startGateway({ loginStatus: 401 });
  const { harness, token } = await startCheckHarness(gateway);
  try {
    const answer = await request(harness.baseUrl, "/v1/workbuddy/check", {
      method: "POST",
      token,
      body: { password: "wrong-password" }
    });
    assert.equal(answer.body.ok, false);
    const items = itemsById(answer.body);
    assert.equal(items.login.ok, false);
    assert.match(items.login.detail, /401/);
    assert.match(items.login.detail, /密码错误/);
    assert.equal(items.accounts.ok, null);
    assert.equal(items.accounts.detail, "登录失败，已跳过");
    assert.equal(items.availability.ok, null);
    assert.equal(answer.text.includes("wrong-password"), false);
  } finally {
    await harness.close();
    await gateway.close();
  }
});

test("an accounts payload without a list is a clear failure", async () => {
  const gateway = await startGateway({ accountsPayload: { foo: [] } });
  const { harness, token } = await startCheckHarness(gateway);
  try {
    const answer = await request(harness.baseUrl, "/v1/workbuddy/check", {
      method: "POST",
      token,
      body: { password: "secret" }
    });
    assert.equal(answer.body.ok, false);
    const items = itemsById(answer.body);
    assert.equal(items.accounts.ok, false);
    assert.equal(items.accounts.detail, "返回格式不对");
    assert.equal(items.availability.ok, null);
    assert.equal(items.availability.detail, "账号列表不可用，已跳过");
  } finally {
    await harness.close();
    await gateway.close();
  }
});

test("a models endpoint error fails the catalogue row and skips availability", async () => {
  const gateway = await startGateway({ modelsStatus: 500 });
  const { harness, token } = await startCheckHarness(gateway);
  try {
    const answer = await request(harness.baseUrl, "/v1/workbuddy/check", {
      method: "POST",
      token,
      body: {}
    });
    assert.equal(answer.body.ok, false);
    const items = itemsById(answer.body);
    assert.equal(items.models.ok, false);
    assert.match(items.models.detail, /HTTP 500/);
    assert.equal(items.availability.ok, null);
  } finally {
    await harness.close();
    await gateway.close();
  }
});

test("a models failure with a working account list names the catalogue as the skipped part", async () => {
  const gateway = await startGateway({ modelsStatus: 500 });
  const { harness, token } = await startCheckHarness(gateway);
  try {
    const answer = await request(harness.baseUrl, "/v1/workbuddy/check", {
      method: "POST",
      token,
      body: { password: "secret" }
    });
    const items = itemsById(answer.body);
    assert.equal(items.models.ok, false);
    assert.equal(items.accounts.ok, true);
    assert.equal(items.availability.ok, null);
    assert.equal(items.availability.detail, "模型目录不可用，已跳过");
  } finally {
    await harness.close();
    await gateway.close();
  }
});

test("one realm's model catalogue failure keeps the other realm and reports the missing one", async () => {
  const gateway = await startGateway({ modelsIntlStatus: 500 });
  const { harness, token } = await startCheckHarness(gateway);
  try {
    const answer = await request(harness.baseUrl, "/v1/workbuddy/check", {
      method: "POST",
      token,
      body: { password: "secret" }
    });
    const items = itemsById(answer.body);
    assert.equal(items.models.ok, true);
    assert.equal(items.models.detail, "2 个模型（国内版 2 / 国际版失败）");
    assert.equal(answer.body.summary.models, 2);
    assert.equal(answer.body.summary.modelsCn, 2);
    assert.equal(answer.body.summary.modelsIntl, 0);
    assert.deepEqual(answer.body.summary.modelRealmErrors, ["intl"]);
    assert.equal(answer.body.models.length, 2);
    assert.ok(answer.body.models.every((row) => row.realm === "cn"));
    assert.equal(items.availability.ok, true);
    assert.match(items.availability.detail, /^2\/2 个模型可用/);
  } finally {
    await harness.close();
    await gateway.close();
  }
});

test("the same model id in both realms stays as two separate detail rows", async () => {
  const gateway = await startGateway({
    modelsByRealm: {
      cn: [{ id: "m1" }, { id: "m2" }],
      intl: [{ id: "m2" }, { id: "m3" }]
    }
  });
  const { harness, token } = await startCheckHarness(gateway);
  try {
    const answer = await request(harness.baseUrl, "/v1/workbuddy/check", {
      method: "POST",
      token,
      body: { password: "secret" }
    });
    assert.equal(answer.body.models.length, 4);
    const m2 = answer.body.models.filter((row) => row.model === "m2");
    assert.deepEqual(m2.map((row) => row.realm).sort(), ["cn", "intl"]);
    assert.equal(answer.body.summary.models, 4);
    assert.equal(answer.body.summary.modelsCn, 2);
    assert.equal(answer.body.summary.modelsIntl, 2);
  } finally {
    await harness.close();
    await gateway.close();
  }
});

test("zero accounts is reported as such, not as a green board", async () => {
  const gateway = await startGateway({ accountsPayload: { accounts: [] } });
  const { harness, token } = await startCheckHarness(gateway);
  try {
    const answer = await request(harness.baseUrl, "/v1/workbuddy/check", {
      method: "POST",
      token,
      body: { password: "secret" }
    });
    assert.equal(answer.body.ok, false);
    const items = itemsById(answer.body);
    assert.equal(items.accounts.ok, true);
    assert.equal(items.accounts.detail, "0 个账号，0 就绪");
    assert.equal(items.availability.ok, false);
    assert.equal(items.availability.detail, "没有账号");
    assert.deepEqual(answer.body.credits, []);
  } finally {
    await harness.close();
    await gateway.close();
  }
});

test("an HTTP error from /health does not skip the other probes", async () => {
  const gateway = await startGateway({ healthStatus: 500 });
  const { harness, token } = await startCheckHarness(gateway);
  try {
    const answer = await request(harness.baseUrl, "/v1/workbuddy/check", {
      method: "POST",
      token,
      body: {}
    });
    const items = itemsById(answer.body);
    assert.equal(items.gateway.ok, false);
    assert.match(items.gateway.detail, /HTTP 500/);
    assert.equal(items.models.ok, true);
    assert.equal(items.models.detail, "4 个模型（国内版 2 / 国际版 2）");
    assert.equal(answer.body.ok, false);
  } finally {
    await harness.close();
    await gateway.close();
  }
});

test("a dead gateway names the failure instead of falling back to stale files", async () => {
  const port = await closedPort();
  const harness = await startHarness({
    now: () => NOW,
    config: { panelUrl: "http://127.0.0.1:" + port }
  });
  try {
    const paired = await pairDevice(harness);
    const answer = await request(harness.baseUrl, "/v1/workbuddy/check", {
      method: "POST",
      token: paired.token,
      body: {}
    });
    assert.equal(answer.body.ok, false);
    const items = itemsById(answer.body);
    assert.equal(items.gateway.ok, false);
    assert.match(items.gateway.detail, /连接被拒绝/);
    assert.equal(items.models.ok, null);
    assert.equal(items.models.detail, "网关不通，已跳过");
    assert.equal(items.login.detail, "网关不通，已跳过");
    assert.equal(items.accounts.detail, "网关不通，已跳过");
    assert.equal(items.availability.detail, "网关不通，已跳过");
  } finally {
    await harness.close();
  }
});

test("a disabled panelUrl clears the capability and rejects the route", async () => {
  const harness = await startHarness({ config: { panelUrl: "" } });
  try {
    assert.equal(harness.runtime.service.hostDescriptor().capabilities.workbuddy, false);
    const paired = await pairDevice(harness);
    const answer = await request(harness.baseUrl, "/v1/workbuddy/check", {
      method: "POST",
      token: paired.token,
      body: {}
    });
    assert.equal(answer.status, 503);
    assert.equal(answer.body.error.code, "feature-unavailable");
  } finally {
    await harness.close();
  }
});
