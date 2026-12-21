import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DshBridge } from '../src/dsh/bridge.mjs';

/**
 * A context with just the two services slash commands need. The live Agent is
 * the only lookup key DSH accepts, so the fake records which object it was
 * handed — a session id there would be a real bug.
 */
function makeCtx(options) {
  const settings = options ?? {};
  const agent = settings.agent ?? { id: 's1', inbox: {} };
  const calls = { list: [], execute: [] };
  const commands = settings.commands === null ? undefined : {
    list(received) {
      calls.list.push(received);
      return settings.descriptors ?? [
        { name: 'compact', description: 'Compact history', input: { hint: 'range' } },
        { name: 'permission', description: 'Switch preset', input: { hint: 'preset', attachments: true } },
        { name: 'bare', description: 'No input block' }
      ];
    },
    async execute(received, line, attachments, signal) {
      calls.execute.push({ agent: received, line, attachments, signal });
      if (settings.execute !== undefined) return settings.execute(line);
      return { commandId: 'cmd-1', result: { kind: 'success', text: 'ok', sourceEventSeq: 12 } };
    }
  };
  const services = new Map([
    ['agents', settings.agents === null ? undefined : { get: (id) => (id === agent.id ? agent : undefined) }],
    ['commands', commands]
  ]);
  return { ctx: { get: (name) => services.get(name) }, calls, agent };
}

test('command catalog maps DSH descriptors and resolves the live agent', () => {
  const { ctx, calls, agent } = makeCtx();
  const bridge = new DshBridge(ctx, {});
  const rows = bridge.commandCatalog('s1');
  assert.deepEqual(rows, [
    { name: 'compact', description: 'Compact history', hint: 'range', acceptsAttachments: false },
    { name: 'permission', description: 'Switch preset', hint: 'preset', acceptsAttachments: true },
    { name: 'bare', description: 'No input block', hint: null, acceptsAttachments: false }
  ]);
  assert.equal(calls.list[0], agent);
});

test('an inactive session has no command surface', () => {
  const { ctx } = makeCtx();
  const bridge = new DshBridge(ctx, {});
  assert.throws(() => bridge.commandCatalog('s-other'), { code: 'session-unavailable' });
});

test('a host without the commands service reports feature-unavailable', async () => {
  const { ctx } = makeCtx({ commands: null });
  const bridge = new DshBridge(ctx, {});
  assert.throws(() => bridge.commandCatalog('s1'), { code: 'feature-unavailable' });
  await assert.rejects(() => bridge.runCommand('s1', '/compact'), { code: 'feature-unavailable' });
});

test('runCommand settles a known line and reports admission for an unknown one', async () => {
  const { ctx, calls, agent } = makeCtx();
  const bridge = new DshBridge(ctx, {});
  const ran = await bridge.runCommand('s1', '/compact');
  assert.deepEqual(ran, {
    matched: true,
    executed: true,
    commandId: 'cmd-1',
    result: { kind: 'success', text: 'ok' }
  });
  assert.equal(calls.execute[0].agent, agent);
  assert.equal(calls.execute[0].line, '/compact');
  assert.deepEqual(calls.execute[0].attachments, []);
  assert.equal(typeof calls.execute[0].signal.aborted, 'boolean');

  const miss = makeCtx({ execute: () => undefined });
  const missBridge = new DshBridge(miss.ctx, {});
  assert.deepEqual(await missBridge.runCommand('s1', '/nope'), { matched: false, executed: false });
});

test('a throwing command handler keeps DSH text and becomes a client error', async () => {
  const { ctx } = makeCtx({ execute: () => { throw new Error('/compact is unavailable while a turn is running'); } });
  const bridge = new DshBridge(ctx, {});
  await assert.rejects(
    () => bridge.runCommand('s1', '/compact'),
    (error) => error.code === 'invalid-argument' && /turn is running/.test(error.message)
  );
});

test('hostInfo advertises the commands capability', () => {
  const withCommands = makeCtx();
  assert.equal(new DshBridge(withCommands.ctx, {}).hostInfo().capabilities.commands, true);
  const without = makeCtx({ commands: null });
  assert.equal(new DshBridge(without.ctx, {}).hostInfo().capabilities.commands, false);
});
