/**
 * DshBridge question answerer: the `user-questions/request` waterfall listener.
 *
 * These tests drive the bridge directly (no HTTP) because the contract being
 * checked is DSH's: race the desktop answerer against the phone, let the first
 * answer win, withdraw the losing phone card, and return the exact answer shape
 * `ask_user_question` validates.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { DshBridge, normalizeQuestionAnswers } from "../src/dsh/bridge.mjs";

const logger = { info() {}, warn() {}, error() {}, debug() {} };

/** Minimal cordis-like ctx: the bridge only reads services and logs here. */
function makeContext() {
  return { get: () => undefined, on: () => () => {}, logger };
}

const request = {
  questions: [
    { id: "q1", question: "用哪个？", options: [{ label: "A" }, { label: "B" }] },
    { id: "q2", question: "补充？", multiSelect: true, options: [{ label: "x" }, { label: "y" }] }
  ],
  wait: { callId: "call-1" },
  agent: { session: { id: "session-1" }, ctx: {} }
};

/** A desktop answerer that never answers: the card is open, nobody clicked. */
const idleDesktop = () => new Promise(() => {});

test("no phone connected: the batch waits in the list so a late phone can still answer", async () => {
  const bridge = new DshBridge(makeContext(), { hasMobileClients: () => false, handlers: {} });
  // Nobody is holding the phone; the desktop card is open and unanswered.
  const pending = bridge.answerQuestionRequest(request, idleDesktop);
  const [batch] = bridge.listQuestions();
  assert.equal(batch.sessionId, "session-1");
  assert.equal(batch.questions.length, 2);
  // A phone that connects half an hour later finds it through GET /v1/questions.
  bridge.answerQuestion(batch.id, {
    answers: [
      { questionId: "q1", selected: ["A"] },
      { questionId: "q2", selected: [] }
    ]
  });
  assert.deepEqual(await pending, {
    answers: [
      { id: "q1", selected: ["A"] },
      { id: "q2", selected: [] }
    ]
  });
  assert.equal(bridge.listQuestions().length, 0);
});

test("a connected phone claims the batch and its answer resolves the waterfall", async () => {
  const seen = [];
  const resolved = [];
  const bridge = new DshBridge(makeContext(), {
    hasMobileClients: () => true,
    handlers: {
      onQuestionRequest: (batch) => seen.push(batch),
      onQuestionResolved: (info) => resolved.push(info)
    }
  });
  const pending = bridge.answerQuestionRequest(request, idleDesktop);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].sessionId, "session-1");
  assert.equal(seen[0].callId, "call-1");
  assert.deepEqual(seen[0].questions[0].options, [{ label: "A" }, { label: "B" }]);
  assert.equal(seen[0].questions[1].multiSelect, true);
  // No timer by default: the card stays answerable.
  assert.equal(seen[0].expiresAt, null);

  const result = bridge.answerQuestion(seen[0].id, {
    answers: [
      { questionId: "q1", selected: ["B"] },
      { questionId: "q2", selected: ["x", "y"], custom: "再来一个" }
    ]
  });
  assert.equal(result.outcome, "answered");
  const answer = await pending;
  assert.deepEqual(answer, {
    answers: [
      { id: "q1", selected: ["B"] },
      { id: "q2", selected: ["x", "y"], custom: "再来一个" }
    ]
  });
  assert.deepEqual(resolved, [{ id: seen[0].id, outcome: "answered" }]);
});

test("the desktop answering first withdraws the phone card", async () => {
  const resolved = [];
  const bridge = new DshBridge(makeContext(), {
    hasMobileClients: () => true,
    handlers: { onQuestionResolved: (info) => resolved.push(info) }
  });
  const desktopAnswer = { answers: [{ id: "q1", selected: ["A"] }, { id: "q2", selected: [] }] };
  const pending = bridge.answerQuestionRequest(request, async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return desktopAnswer;
  });
  assert.deepEqual(await pending, desktopAnswer);
  assert.deepEqual(resolved, [{ id: resolved[0].id, outcome: "answered" }]);
  assert.equal(bridge.listQuestions().length, 0);
});

test("a broken desktop answerer with no phone reports the failure instead of hanging", () => {
  const bridge = new DshBridge(makeContext(), { hasMobileClients: () => false, handlers: {} });
  assert.throws(
    () => bridge.answerQuestionRequest(request, () => { throw new Error("desktop blew up"); }),
    /desktop blew up/
  );
});

test("the mobile copy is capped so an unattended host cannot grow the list forever", async () => {
  const resolved = [];
  const bridge = new DshBridge(makeContext(), {
    hasMobileClients: () => false,
    maxPendingPrompts: 2,
    handlers: { onQuestionResolved: (info) => resolved.push(info) }
  });
  bridge.answerQuestionRequest(request, idleDesktop);
  bridge.answerQuestionRequest(request, idleDesktop);
  bridge.answerQuestionRequest(request, idleDesktop);
  assert.equal(bridge.listQuestions().length, 2);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].outcome, "cancelled");
});

test("declining on the phone hands the batch back to the desktop", async () => {
  const resolved = [];
  const bridge = new DshBridge(makeContext(), {
    hasMobileClients: () => true,
    handlers: { onQuestionResolved: (info) => resolved.push(info) }
  });
  const desktopAnswer = { answers: [{ id: "q1", selected: ["A"] }, { id: "q2", selected: [] }] };
  const pending = bridge.answerQuestionRequest(request, async () => desktopAnswer);
  const batch = bridge.listQuestions()[0];
  bridge.answerQuestion(batch.id, { declined: true });
  assert.deepEqual(await pending, desktopAnswer);
  assert.equal(resolved[0].outcome, "declined");
});

test("an optional timeout withdraws the phone card and leaves the desktop in charge", async () => {
  const resolved = [];
  const bridge = new DshBridge(makeContext(), {
    hasMobileClients: () => true,
    questionTimeoutMs: 15,
    handlers: { onQuestionResolved: (info) => resolved.push(info) }
  });
  const desktopAnswer = { answers: [{ id: "q1", selected: ["A"] }, { id: "q2", selected: [] }] };
  // The desktop card is answered by a human, i.e. later than the safety timer.
  const pending = bridge.answerQuestionRequest(request, async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return desktopAnswer;
  });
  assert.deepEqual(await pending, desktopAnswer);
  assert.equal(bridge.listQuestions().length, 0);
  assert.equal(resolved[0].outcome, "cancelled");
});

test("an aborted call withdraws the phone card", async () => {
  const controller = new AbortController();
  const resolved = [];
  const bridge = new DshBridge(makeContext(), {
    hasMobileClients: () => true,
    handlers: { onQuestionResolved: (info) => resolved.push(info) }
  });
  const pending = bridge.answerQuestionRequest({ ...request, signal: controller.signal }, idleDesktop);
  controller.abort();
  assert.equal(bridge.listQuestions().length, 0);
  assert.equal(resolved[0].outcome, "cancelled");
  // The waterfall itself is left to the desktop answerer, which never settles.
  void pending;
});

test("answers are normalised into request order with labels validated", () => {
  const questions = [
    { id: "q1", options: [{ label: "A" }, { label: "B" }] },
    { id: "q2", options: [{ label: "x" }, { label: "y" }], multiSelect: true }
  ];
  assert.deepEqual(
    normalizeQuestionAnswers(questions, [
      { questionId: "q2", selected: ["y", "x"] },
      { questionId: "q1", selected: ["A"], custom: "  " }
    ]),
    [
      { id: "q1", selected: ["A"] },
      { id: "q2", selected: ["y", "x"] }
    ]
  );
  assert.deepEqual(normalizeQuestionAnswers(questions, [{ questionId: "q1", selected: [] }]), [
    { id: "q1", selected: [] },
    { id: "q2", selected: [] }
  ]);
  assert.throws(() => normalizeQuestionAnswers(questions, [{ questionId: "q1", selected: ["A", "B"] }]), /single option/);
});
