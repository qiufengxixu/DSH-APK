/**
 * The WorkBuddy check page keeps the long model list compact: unusable models
 * are expanded, usable models are one collapsed row, and credits sit below.
 *
 * Run: node --test src/lib/__tests__/workbuddy-screen.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const source = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '../../app/workbuddy-check.tsx'),
  'utf8'
);

test('the model list collapses usable models and expands unusable ones', () => {
  assert.match(source, /const unavailable = models\.filter\(\(row\) => !row\.ready\)/);
  assert.match(source, /const usable = models\.filter\(\(row\) => row\.ready\)/);
  assert.match(source, /accessibilityState=\{\{ expanded \}\}/);
  assert.match(source, /accessibilityLabel=\{countText \+/);
  assert.match(source, /const countText = '共 ' \+ models\.length \+ ' 个模型' \+ realmText \+ ' · ' \+ statusText/);
  assert.match(source, /国内版 ' \+ \(failedRealms\.includes\('cn'\) \? '—' : cnCount\)/);
  assert.match(source, /\{unavailable\.map\(/);
  assert.match(source, /\{expanded && usable\.length > 0 \?/);
});

test('credits are rendered after the model detail card', () => {
  const modelsAt = source.indexOf('title="模型明细"');
  const creditsAt = source.indexOf('title="账号积分"');
  assert.ok(modelsAt >= 0, 'model detail card exists');
  assert.ok(creditsAt > modelsAt, 'credit card follows the model detail card');
  assert.match(source, /workbuddyCreditExpiryLabel\(line\.expiresAt, checkedAt\)/);
  assert.match(source, /workbuddyCreditSort\(credits, sort\)/);
  assert.match(source, /workbuddyRealmLabel\(row\.realm\)/);
  assert.match(source, /（\{realmLabel\}）/);
  assert.match(source, /className="ml-2 text-\[11px\] leading-4 text-muted"/);
  assert.match(source, /const dateWidth = maxWidth > 0 \? Math\.ceil\(maxWidth\) : 152/);
  assert.match(source, /onLayout=\{\(event\) => measure\(label, event\.nativeEvent\.layout\.width\)\}/);
  assert.match(source, /style=\{\{ width: dateWidth, fontVariant: \['tabular-nums'\] \}\}/);
  assert.match(source, /numberOfLines=\{1\}[\s\S]*?\{workbuddyCreditExpiryLabel/);
  assert.match(source, /className="min-w-0 shrink text-sm text-foreground"/);
});
