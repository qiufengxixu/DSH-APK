import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DshBridge } from '../src/dsh/bridge.mjs';

function makeCtx(options) {
  const settings = options ?? {};
  const agent = settings.agent ?? { id: 's1' };
  const calls = { isEnabled: [], setEnabled: [] };
  const teams = settings.teams === null ? undefined : {
    isEnabled(received) {
      calls.isEnabled.push(received);
      return settings.enabled === true;
    },
    async setEnabled(received, enabled, signal) {
      calls.setEnabled.push({ agent: received, enabled, signal });
      if (settings.setError) throw settings.setError;
    }
  };
  const services = new Map([
    ['agents', settings.agents === null ? undefined : { get: (id) => (id === agent.id ? agent : undefined) }],
    ['agentTeams', teams]
  ]);
  return { ctx: { get: (name) => services.get(name) }, calls, agent };
}

test('teamMode reports unavailable when the host has no agentTeams service', async () => {
  const bridge = new DshBridge(makeCtx({ teams: null }).ctx, {});
  assert.deepEqual(await bridge.teamMode('s1'), { available: false, enabled: false });
});

test('teamMode reads the current switch through the live agent', async () => {
  const on = makeCtx({ enabled: true });
  const bridge = new DshBridge(on.ctx, {});
  assert.deepEqual(await bridge.teamMode('s1'), { available: true, enabled: true });
  assert.equal(on.calls.isEnabled[0], on.agent);

  const off = makeCtx({ enabled: false });
  assert.deepEqual(await new DshBridge(off.ctx, {}).teamMode('s1'), { available: true, enabled: false });
});

test('teamMode falls back to "available but off" when the session is not live', async () => {
  const bridge = new DshBridge(makeCtx({ enabled: true }).ctx, {});
  assert.deepEqual(await bridge.teamMode('s-other'), { available: true, enabled: false });
});

test('setTeamMode calls agentTeams.setEnabled with the live agent', async () => {
  const { ctx, calls, agent } = makeCtx();
  const bridge = new DshBridge(ctx, {});
  assert.deepEqual(await bridge.setTeamMode('s1', true), { enabled: true });
  assert.equal(calls.setEnabled[0].agent, agent);
  assert.equal(calls.setEnabled[0].enabled, true);
  assert.equal(typeof calls.setEnabled[0].signal.aborted, 'boolean');
});

test('setTeamMode translates a descendant error and a missing service', async () => {
  const lead = makeCtx({ setError: Object.assign(new Error('root only'), { code: 'TEAM_LEAD_REQUIRED' }) });
  await assert.rejects(() => new DshBridge(lead.ctx, {}).setTeamMode('s1', true), { code: 'invalid-argument' });

  const missing = makeCtx({ teams: null });
  await assert.rejects(() => new DshBridge(missing.ctx, {}).setTeamMode('s1', true), { code: 'feature-unavailable' });
});
