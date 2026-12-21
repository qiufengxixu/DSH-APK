/**
 * Unit tests for the Agent Teams projection helpers (lib/task-state.ts).
 *
 * Run: node --test src/lib/__tests__/task-state.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { teamEnabledFromProjection, teamTasksFromProjection } from '../task-state.ts';

test('teamEnabledFromProjection reads the agentTeam.enabled flag', () => {
  assert.equal(teamEnabledFromProjection(undefined), undefined);
  assert.equal(teamEnabledFromProjection(null), undefined);
  assert.equal(teamEnabledFromProjection({}), undefined);
  assert.equal(teamEnabledFromProjection({ enabled: true }), true);
  assert.equal(teamEnabledFromProjection({ enabled: false }), false);
  // A malformed flag is unknown, not truthy.
  assert.equal(teamEnabledFromProjection({ enabled: 'yes' }), undefined);
});

test('teamTasksFromProjection keeps returning the task list', () => {
  assert.deepEqual(teamTasksFromProjection({ tasks: [{ id: 't1' }] }), [{ id: 't1' }]);
  assert.deepEqual(teamTasksFromProjection({}), []);
  assert.deepEqual(teamTasksFromProjection(undefined), []);
});
