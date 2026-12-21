import { test } from 'node:test';
import assert from 'node:assert/strict';

import { taskPanelMaxHeight } from '../chat-layout.ts';

test('the task board cap only depends on the viewport and the header', () => {
  // Two arguments on purpose: feeding the board's own measured height back in
  // made the cap oscillate with the layout (10-task sessions crawled).
  assert.equal(taskPanelMaxHeight.length, 2);
  assert.equal(taskPanelMaxHeight(800, 80), 288);
  assert.equal(taskPanelMaxHeight(1200, 80), 400);
  assert.equal(taskPanelMaxHeight(560, 80), 192);
  assert.equal(taskPanelMaxHeight(240, 80), 96);
  assert.equal(taskPanelMaxHeight(240, 400), 96);
  assert.equal(taskPanelMaxHeight(3000, 80), 400);
});

test('a taller viewport or a shorter header never shrinks the board', () => {
  const base = taskPanelMaxHeight(800, 100);
  assert.ok(taskPanelMaxHeight(1000, 100) >= base);
  assert.ok(taskPanelMaxHeight(800, 40) >= base);
  for (const viewport of [320, 560, 800, 1200]) {
    const board = taskPanelMaxHeight(viewport, 80);
    assert.ok(board >= 96, 'always room for the header line and one capsule');
    assert.ok(board <= 400, 'never the whole screen');
    assert.ok(viewport - 80 - board >= 0, 'never overflows the viewport');
  }
});
