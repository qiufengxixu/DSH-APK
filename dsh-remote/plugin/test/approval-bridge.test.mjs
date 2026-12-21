/**
 * DshBridge approval answerer: the `approval/request` waterfall listener.
 *
 * The desktop card and the phone card are opened at the same time, whichever is
 * answered first wins, and the losing card is withdrawn by the `approval.resolved`
 * broadcast. Holding the request back until `approvalTimeoutMs` is what made a
 * prompt asked while the phone was asleep reach the desktop only.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { DshBridge } from "../src/dsh/bridge.mjs";

const logger = { info() {}, warn() {}, error() {}, debug() {} };

/** Minimal cordis-like ctx: the bridge only reads services and logs here. */
function makeContext() {
  return { get: () => undefined, on: () => () => {}, logger };
}

const request = {
  callId: "call-1",
  tool: "bash",
  reason: "run a command",
  displayReason: "执行命令：npm install",
  agent: { session: { id: "session-1" } }
};

/** A desktop answerer that never answers: the card is open, nobody clicked. */
const idleDesktop = () => new Promise(() => {});

test("the desktop card starts immediately even with no phone attached", async () => {
  const seen = [];
  const resolved = [];
  const bridge = new DshBridge(makeContext(), {
    hasMobileClients: () => false,
    handlers: { onApprovalRequest: (item) => seen.push(item), onApprovalResolved: (info) => resolved.push(info) }
  });
  let desktopAsked = false;
  const pending = bridge.answerApprovalRequest(request, () => {
    desktopAsked = true;
    return idleDesktop();
  });
  assert.equal(desktopAsked, true, "the desktop answerer must be asked at once, not after a timeout");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].sessionId, "session-1");
  assert.equal(seen[0].displayReason, "执行命令：npm install");
  assert.equal(bridge.listApprovals().length, 1);

  // A phone connecting later answers it: the phone's decision settles the turn.
  bridge.answerApproval(seen[0].id, "allow");
  assert.equal(await pending, "allowed-once");
  assert.deepEqual(resolved, [{ id: seen[0].id, outcome: "allowed-once" }]);
  assert.equal(bridge.listApprovals().length, 0);
});

test("the desktop answering first withdraws the phone card", async () => {
  const resolved = [];
  const bridge = new DshBridge(makeContext(), {
    handlers: { onApprovalResolved: (info) => resolved.push(info) }
  });
  const pending = bridge.answerApprovalRequest(request, async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return "denied";
  });
  assert.equal(await pending, "denied");
  assert.equal(bridge.listApprovals().length, 0);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].outcome, "denied");
});

test("an approval nobody answers is withdrawn from the phone after the timeout", async () => {
  const resolved = [];
  const bridge = new DshBridge(makeContext(), {
    approvalTimeoutMs: 15,
    handlers: { onApprovalResolved: (info) => resolved.push(info) }
  });
  void bridge.answerApprovalRequest(request, idleDesktop);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(bridge.listApprovals().length, 0);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].outcome, "cancelled");
});

test("an answered approval cannot be answered twice", async () => {
  const bridge = new DshBridge(makeContext(), { handlers: {} });
  const pending = bridge.answerApprovalRequest(request, idleDesktop);
  const [batch] = bridge.listApprovals();
  bridge.answerApproval(batch.id, "reject");
  assert.throws(() => bridge.answerApproval(batch.id, "allow"), /no longer pending/);
  assert.equal(await pending, "rejected");
});
