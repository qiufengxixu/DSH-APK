/**
 * Follow-state unit tests for the inverted transcript list.
 *
 * Two regressions shaped these rules:
 *  - 「回到最新」 stayed on screen while the transcript was at its bottom, because
 *    every offset change counted as "the reader scrolled away" — including the
 *    ones `maintainVisibleContentPosition` produces when rows arrive;
 *  - the list refused to scroll up, because the view was pulled back to offset 0
 *    in the middle of a drag.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { followAfterScroll, shouldSnapBack } from '../scroll-follow.ts';

test('a layout-induced offset keeps following and is pulled back', () => {
  const state = { following: true, interacting: false, offsetY: 300 };
  assert.equal(followAfterScroll(state), true, 'nobody touched the list: still following');
  assert.equal(shouldSnapBack(state), true, 'and the view returns to the newest row');
});

test('a finger scrolling up stops following and is never snapped back', () => {
  const state = { following: true, interacting: true, offsetY: 300 };
  assert.equal(followAfterScroll(state), false);
  assert.equal(shouldSnapBack(state), false, 'pulling back mid-drag is what made the list feel stuck');
});

test('once the reader is away, later layout shifts leave them alone', () => {
  const state = { following: false, interacting: false, offsetY: 900 };
  assert.equal(followAfterScroll(state), false);
  assert.equal(shouldSnapBack(state), false);
});

test('being near the bottom always follows again', () => {
  for (const interacting of [true, false]) {
    const state = { following: false, interacting, offsetY: 0 };
    assert.equal(followAfterScroll(state), true);
    assert.equal(shouldSnapBack(state), false, 'nothing to correct at offset 0');
  }
});

test('settling on release uses the final position and never snaps', () => {
  // Released at the bottom: follow.
  assert.equal(followAfterScroll({ following: false, interacting: true, offsetY: 20 }, { settle: true }), true);
  // Released away from the bottom: stay away, even though the gesture is over.
  assert.equal(followAfterScroll({ following: true, interacting: true, offsetY: 600 }, { settle: true }), false);
});

test('the threshold is inclusive and configurable', () => {
  assert.equal(followAfterScroll({ following: false, interacting: true, offsetY: 56 }), true);
  assert.equal(followAfterScroll({ following: false, interacting: true, offsetY: 57 }), false);
  assert.equal(shouldSnapBack({ following: true, interacting: false, offsetY: 120 }, 200), false);
});
