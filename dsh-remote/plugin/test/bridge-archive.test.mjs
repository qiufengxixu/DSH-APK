import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DshBridge } from '../src/dsh/bridge.mjs';

/**
 * A context with only the service that owns the archive set. The bridge must
 * find it by capability, not by assuming one exact cordis name.
 */
function makeCtx(options) {
  const settings = options ?? {};
  const calls = [];
  const controller = settings.controller === null ? undefined : {
    async archiveSession(request) {
      calls.push(request);
      if (settings.fail !== undefined) throw new Error(settings.fail);
      return { archivedSessionIds: [...(settings.archived ?? []), request.sessionId] };
    }
  };
  const services = new Map([[settings.serviceName ?? 'workspaceController', controller]]);
  return { ctx: { get: (name) => services.get(name) }, calls };
}

test('archiving hides one conversation through the workspace controller', async () => {
  const { ctx, calls } = makeCtx({ archived: ['s0'] });
  const bridge = new DshBridge(ctx, {});
  const result = await bridge.archiveSession('s1');
  // No stopActivity: a running conversation must refuse rather than be stopped.
  assert.deepEqual(calls, [{ sessionId: 's1' }]);
  assert.deepEqual(result, { archived: true, archivedSessionIds: ['s0', 's1'] });
});

test('a running conversation is reported instead of being stopped', async () => {
  const { ctx } = makeCtx({ fail: 'workspace/session-active: the session is running' });
  const bridge = new DshBridge(ctx, {});
  await assert.rejects(() => bridge.archiveSession('s1'), { code: 'session-unavailable' });
});

test('an unknown session is a 404, not a crash', async () => {
  const { ctx } = makeCtx({ fail: 'workspace/session-not-found: unknown session s9' });
  const bridge = new DshBridge(ctx, {});
  await assert.rejects(() => bridge.archiveSession('s9'), { code: 'session-not-found' });
});

test('a host without an archive service reports feature-unavailable', async () => {
  const { ctx } = makeCtx({ controller: null });
  const bridge = new DshBridge(ctx, {});
  await assert.rejects(() => bridge.archiveSession('s1'), { code: 'feature-unavailable' });
});

test('hostInfo advertises the archive capability and finds a renamed service', () => {
  const direct = makeCtx();
  assert.equal(new DshBridge(direct.ctx, {}).hostInfo().capabilities.archiveSessions, true);
  const renamed = makeCtx({ serviceName: 'workspaces' });
  assert.equal(new DshBridge(renamed.ctx, {}).hostInfo().capabilities.archiveSessions, true);
  const missing = makeCtx({ controller: null });
  assert.equal(new DshBridge(missing.ctx, {}).hostInfo().capabilities.archiveSessions, false);
});
