import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DshBridge } from '../src/dsh/bridge.mjs';

function silentLogger() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

function makeBridge(services) {
  const ctx = {
    get(name) {
      return services[name];
    },
    logger: silentLogger()
  };
  return new DshBridge(ctx, {});
}

function controllerWith(overrides) {
  const names = [
    'list', 'create', 'prompt', 'cancel', 'rename', 'follow', 'state',
    'projections', 'selectModel', 'updateQueue', 'fork', 'events'
  ];
  const controller = {};
  for (const name of names) controller[name] = async () => ({});
  return Object.assign(controller, overrides);
}

test('model catalog uses DSH 0.3 modelController.catalog', async () => {
  const calls = [];
  const catalog = {
    default: { provider: 'deepseek-account', model: 'deepseek-v4.1-flash' },
    routableProviders: ['deepseek-account'],
    groups: [],
    failures: []
  };
  const bridge = makeBridge({
    modelController: {
      async catalog() {
        calls.push('modelController.catalog');
        return catalog;
      }
    }
  });
  bridge.controller = {
    async modelCatalog() {
      calls.push('sessionController.modelCatalog');
      throw new Error('the removed old API must not be called');
    }
  };
  assert.deepEqual(await bridge.modelCatalog(), catalog);
  assert.deepEqual(calls, ['modelController.catalog']);
});

test('model catalog falls back to the old sessionController on older hosts', async () => {
  const bridge = makeBridge({});
  bridge.controller = {
    async modelCatalog() {
      return { default: null, routableProviders: [], groups: [], failures: [] };
    }
  };
  assert.deepEqual(await bridge.modelCatalog(), {
    default: null,
    routableProviders: [],
    groups: [],
    failures: []
  });
});

test('subagent history uses the durable parent address on DSH 0.3', async () => {
  const requests = [];
  const projectionCalls = [];
  const bridge = makeBridge({});
  bridge.supportsSubagentAddresses = () => true;
  bridge.controller = {
    async list() {
      return {
        items: [
          { sessionId: 'parent-1', origin: 'session' },
          { sessionId: 'child-1', parentSessionId: 'parent-1', origin: 'subagent' }
        ]
      };
    },
    async projections(request) {
      projectionCalls.push(request);
      return { values: { subagent: { mode: 'continuable', label: '子智能体', seq: 0 } } };
    },
    async events(request) {
      requests.push(request);
      return {
        records: [{ type: 'event', event: { type: 'user/message', seq: 5 } }],
        cursor: 5,
        hasMore: false
      };
    }
  };

  const page = await bridge.history('child-1', { maxMessages: 10 });
  assert.equal(page.records.length, 1);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].address, {
    kind: 'subagent',
    parentSessionId: 'parent-1',
    childSessionId: 'child-1',
    mode: 'continuable'
  });
  assert.deepEqual(projectionCalls, [{ sessionId: 'child-1' }]);

  // Address resolution is cached: a second page read does not list or project again.
  await bridge.history('child-1', { maxMessages: 10 });
  assert.equal(requests.length, 2);
  assert.equal(projectionCalls.length, 1);
});

test('subagent address mode can come from the list projection hint', async () => {
  const requests = [];
  const bridge = makeBridge({});
  bridge.supportsSubagentAddresses = () => true;
  let projections = 0;
  bridge.controller = {
    async list() {
      return {
        items: [{
          sessionId: 'child-2',
          parentSessionId: 'parent-2',
          origin: 'subagent',
          projections: { values: { subagent: { mode: 'one-shot', seq: 0 } } }
        }]
      };
    },
    async projections() {
      projections += 1;
      return null;
    },
    async events(request) {
      requests.push(request);
      return { records: [], cursor: 0, hasMore: false };
    }
  };
  await bridge.history('child-2', { maxMessages: 10 });
  assert.equal(projections, 0);
  assert.deepEqual(requests[0].address, {
    kind: 'subagent',
    parentSessionId: 'parent-2',
    childSessionId: 'child-2',
    mode: 'one-shot'
  });
});

test('ordinary sessions and older hosts keep the plain session address', async () => {
  const requests = [];
  const bridge = makeBridge({});
  let projections = 0;
  bridge.controller = {
    async list() {
      return { items: [{ sessionId: 'ordinary', origin: 'session' }] };
    },
    async projections() {
      projections += 1;
      return null;
    },
    async events(request) {
      requests.push(request);
      return { records: [], cursor: 0, hasMore: false };
    }
  };
  await bridge.history('ordinary', { maxMessages: 10 });
  assert.equal(projections, 0);
  assert.deepEqual(requests[0].address, { kind: 'session', sessionId: 'ordinary' });

  // An older host must not receive an address shape it cannot validate.
  const oldBridge = makeBridge({});
  oldBridge.supportsSubagentAddresses = () => false;
  const oldRequests = [];
  oldBridge.controller = {
    async list() {
      return { items: [{ sessionId: 'old-child', parentSessionId: 'p', origin: 'subagent' }] };
    },
    async projections() {
      projections += 1;
      return { values: { subagent: { mode: 'continuable', seq: 0 } } };
    },
    async events(request) {
      oldRequests.push(request);
      return { records: [], cursor: 0, hasMore: false };
    }
  };
  await oldBridge.history('old-child', { maxMessages: 10 });
  assert.equal(projections, 0);
  assert.deepEqual(oldRequests[0].address, { kind: 'session', sessionId: 'old-child' });
});

test('subagent follow opens with the durable parent address', async () => {
  const followRequests = [];
  const bridge = makeBridge({});
  bridge.supportsSubagentAddresses = () => true;
  bridge.controller = {
    async list() {
      return { items: [{ sessionId: 'child-3', parentSessionId: 'parent-3', origin: 'subagent' }] };
    },
    async projections() {
      return { values: { subagent: { mode: 'continuable', seq: 0 } } };
    },
    async *follow(request) {
      followRequests.push(request);
      yield { type: 'snapshot', header: {}, records: [], hasMore: false, cursor: -1 };
    }
  };
  const opened = await bridge.openFollow('child-3', { maxMessages: 10 }, () => {});
  assert.deepEqual(followRequests[0].address, {
    kind: 'subagent',
    parentSessionId: 'parent-3',
    childSessionId: 'child-3',
    mode: 'continuable'
  });
  opened.subscription.close();
});

test('compatibility check names the model catalog API on new and old hosts', () => {
  const newBridge = makeBridge({ modelController: { catalog: async () => ({}) } });
  newBridge.controller = controllerWith();
  const newReport = newBridge.compatibilityInfo();
  assert.equal(newReport.ok, true);
  assert.equal(newReport.modelCatalog, 'modelController.catalog');
  assert.deepEqual(newReport.issues, []);
  assert.equal(newBridge.hostInfo().compatibility, newReport);

  const oldBridge = makeBridge({});
  oldBridge.controller = controllerWith({ modelCatalog: async () => ({}) });
  const oldReport = oldBridge.compatibilityInfo();
  assert.equal(oldReport.ok, true);
  assert.equal(oldReport.modelCatalog, 'sessionController.modelCatalog');
  assert.deepEqual(oldReport.issues, []);
});

test('missing model catalog is a named error, not a raw TypeError', async () => {
  const bridge = makeBridge({});
  bridge.controller = controllerWith();
  const report = bridge.compatibilityInfo();
  assert.equal(report.ok, false);
  assert.equal(report.modelCatalog, null);
  assert.ok(report.issues.some((issue) => issue.id === 'models.catalog' && issue.severity === 'error'));
  await assert.rejects(
    () => bridge.modelCatalog(),
    (error) => error.code === 'feature-unavailable'
      && /modelController\.catalog/.test(error.message)
      && /sessionController\.modelCatalog/.test(error.message)
  );
});

test('a renamed required controller method is reported by name', () => {
  const bridge = makeBridge({ modelController: { catalog: async () => ({}) } });
  const controller = controllerWith();
  delete controller.follow;
  delete controller.state;
  bridge.controller = controller;
  const report = bridge.compatibilityInfo();
  assert.equal(report.ok, false);
  assert.ok(report.issues.some((issue) => issue.id === 'sessionController.follow' && issue.severity === 'error'));
  // Optional APIs are warned about without failing the whole host.
  assert.ok(report.issues.some((issue) => issue.id === 'sessionController.state' && issue.severity === 'warning'));
});
