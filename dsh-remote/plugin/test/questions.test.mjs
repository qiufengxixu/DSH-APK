/**
 * Question batches (`ask_user_question`) over the mobile protocol.
 *
 * The host half lives in DshBridge (waterfall listener); this file covers the
 * HTTP/SSE surface a phone uses: discovery, answering, validation and the
 * "already answered" 410.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { openSse, pairDevice, request, startHarness } from "./helpers/harness.mjs";
import { FakeBridge } from "./helpers/fake-bridge.mjs";

const questionBatch = {
  id: "qst_1",
  sessionId: "session-1",
  callId: "call-7",
  requestedAt: 1763000000000,
  expiresAt: null,
  questions: [
    {
      id: "pick-one",
      question: "用哪个方案？",
      header: "方案",
      options: [
        { label: "Cloudflare", description: "免注册，地址会变" },
        { label: "樱花 frp", description: "固定地址，需注册" }
      ]
    },
    {
      id: "pick-many",
      question: "还要改哪些？",
      multiSelect: true,
      options: [{ label: "文档" }, { label: "测试" }]
    }
  ]
};

test("a phone can list and answer a pending question batch", async (t) => {
  const bridge = new FakeBridge({
    host: { capabilities: { assistantStream: true, approvals: true, problemQuestions: true, models: true, images: true } }
  });
  const harness = await startHarness({ fake: bridge });
  t.after(() => harness.close());
  const device = await pairDevice(harness);
  const sse = await openSse(harness.baseUrl, device.token);
  t.after(() => sse.close());

  bridge.pushQuestion(questionBatch);
  const announced = await sse.waitFor("question.request");
  assert.equal(announced.data.id, "qst_1");
  assert.equal(announced.data.questions.length, 2);
  assert.equal(announced.data.questions[0].options[0].label, "Cloudflare");

  const list = await request(harness.baseUrl, "/v1/questions", { token: device.token });
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  assert.equal(list.body.items[0].callId, "call-7");

  const answered = await request(harness.baseUrl, "/v1/questions/qst_1", {
    method: "POST",
    token: device.token,
    body: {
      answers: [
        { questionId: "pick-one", selected: ["Cloudflare"] },
        { questionId: "pick-many", selected: ["文档", "测试"], custom: "再加一个 e2e" }
      ]
    }
  });
  assert.equal(answered.status, 200);
  assert.deepEqual(answered.body, { resolved: true, outcome: "answered" });

  const resolved = await sse.waitFor("question.resolved");
  assert.equal(resolved.data.id, "qst_1");
  assert.equal(resolved.data.outcome, "answered");

  const after = await request(harness.baseUrl, "/v1/questions", { token: device.token });
  assert.equal(after.body.items.length, 0);

  const again = await request(harness.baseUrl, "/v1/questions/qst_1", {
    method: "POST",
    token: device.token,
    body: { answers: [{ questionId: "pick-one", selected: ["Cloudflare"] }] }
  });
  assert.equal(again.status, 410);
  assert.equal(again.body.error.code, "question-gone");
});

test("an unknown option label is rejected and the batch stays answerable", async (t) => {
  const bridge = new FakeBridge();
  const harness = await startHarness({ fake: bridge });
  t.after(() => harness.close());
  const device = await pairDevice(harness);
  bridge.pushQuestion(questionBatch);

  const bad = await request(harness.baseUrl, "/v1/questions/qst_1", {
    method: "POST",
    token: device.token,
    body: { answers: [{ questionId: "pick-one", selected: ["不存在的选项"] }] }
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, "invalid-argument");

  const still = await request(harness.baseUrl, "/v1/questions", { token: device.token });
  assert.equal(still.body.items.length, 1);

  const skipped = await request(harness.baseUrl, "/v1/questions/qst_1", {
    method: "POST",
    token: device.token,
    body: { answers: [{ questionId: "pick-one", selected: [] }, { questionId: "pick-many", selected: [] }] }
  });
  assert.equal(skipped.status, 200);
  const call = bridge.questionAnswerCalls.at(-1);
  assert.deepEqual(call.body.answers.map((answer) => answer.selected), [[], []]);
});

test("declining hands the batch back to the desktop answerers", async (t) => {
  const bridge = new FakeBridge();
  const harness = await startHarness({ fake: bridge });
  t.after(() => harness.close());
  const device = await pairDevice(harness);
  bridge.pushQuestion(questionBatch);

  const declined = await request(harness.baseUrl, "/v1/questions/qst_1", {
    method: "POST",
    token: device.token,
    body: { declined: true }
  });
  assert.equal(declined.status, 200);
  assert.equal(declined.body.outcome, "declined");
  const resolved = bridge.questionAnswerCalls.at(-1);
  assert.equal(resolved.body.declined, true);
});

test("question routes require a paired device", async (t) => {
  const harness = await startHarness({ fake: new FakeBridge() });
  t.after(() => harness.close());
  const unauthenticated = await request(harness.baseUrl, "/v1/questions");
  assert.equal(unauthenticated.status, 401);
  const post = await request(harness.baseUrl, "/v1/questions/qst_1", { method: "POST", body: {} });
  assert.equal(post.status, 401);
});
