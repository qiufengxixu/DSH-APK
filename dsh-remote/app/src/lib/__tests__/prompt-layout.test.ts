/**
 * Unit tests for the composer field geometry (lib/prompt-layout.ts).
 *
 * Run: node --test src/lib/__tests__/prompt-layout.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  PROMPT_FONT_SIZE,
  PROMPT_LINE_HEIGHT,
  promptExpanded,
  promptFieldLayout,
} from '../prompt-layout.ts';

test('the line box is font size 脳 1.375', () => {
  assert.equal(PROMPT_FONT_SIZE, 16);
  assert.equal(PROMPT_LINE_HEIGHT, 22);
});

test('one line keeps the 22pt box and never scrolls', () => {
  // The mirror measures the platform line height, which is a bit under 22.
  for (const measured of [18, 19.5, 22]) {
    const layout = promptFieldLayout(measured, 5);
    assert.equal(layout.singleLine, true, 'measured ' + measured);
    assert.equal(layout.height, PROMPT_LINE_HEIGHT);
    assert.equal(layout.scrollEnabled, false);
  }
  // A larger font scale measures past the 22pt box: grow instead of clipping.
  const largeText = promptFieldLayout(24, 5);
  assert.equal(largeText.singleLine, true);
  assert.equal(largeText.height, 24);
});

test('wrapped text grows by its measured height and does not scroll while it fits', () => {
  const twoLines = promptFieldLayout(38, 5);
  assert.equal(twoLines.singleLine, false);
  assert.equal(twoLines.height, 38);
  assert.equal(twoLines.scrollEnabled, false);

  const fiveLines = promptFieldLayout(PROMPT_LINE_HEIGHT * 5, 5);
  assert.equal(fiveLines.height, PROMPT_LINE_HEIGHT * 5);
  assert.equal(fiveLines.scrollEnabled, false, 'exactly maxRows still fits');
});

test('past maxRows the field is capped and scrolls', () => {
  const sixLines = promptFieldLayout(PROMPT_LINE_HEIGHT * 6, 5);
  assert.equal(sixLines.height, PROMPT_LINE_HEIGHT * 5);
  assert.equal(sixLines.scrollEnabled, true);

  const huge = promptFieldLayout(900, 5);
  assert.equal(huge.height, PROMPT_LINE_HEIGHT * 5);
  assert.equal(huge.scrollEnabled, true);
});

test('maxRows one collapses to a single scrolling line', () => {
  const layout = promptFieldLayout(60, 1);
  assert.equal(layout.height, PROMPT_LINE_HEIGHT);
  assert.equal(layout.scrollEnabled, true);
  assert.equal(layout.singleLine, false);
});

test('degenerate measurements fall back to one line', () => {
  for (const measured of [0, -4, Number.NaN, Number.POSITIVE_INFINITY]) {
    const layout = promptFieldLayout(measured, 5);
    assert.equal(layout.singleLine, true, 'measured ' + measured);
    assert.equal(layout.height, PROMPT_LINE_HEIGHT);
    assert.equal(layout.scrollEnabled, false);
  }
});

test('attachments always open the card layout so the field stays visible', () => {
  assert.equal(promptExpanded('capsule', false, 0), false, 'empty pill stays a pill');
  assert.equal(promptExpanded('capsule', true, 0), false, 'wrapped text grows the pill');
  assert.equal(promptExpanded('capsule', false, 1), true, 'one chip needs a row of its own');
  assert.equal(promptExpanded('adaptive', false, 0), false);
  assert.equal(promptExpanded('adaptive', true, 0), true);
  assert.equal(promptExpanded('adaptive', false, 3), true);
});

