/**
 * 「引用」拼进输入框的规则（网页端有，手机端原来只能整条复制）。
 *
 * Run: node --test src/lib/__tests__/quote.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { appendQuote, quoteBlock } from '../quote.ts';

test('every line of the quote gets the markdown prefix', () => {
  assert.equal(quoteBlock('第一行\n第二行'), '> 第一行\n> 第二行');
});

test('a blank line inside the quote stays a bare marker', () => {
  assert.equal(quoteBlock('a\n\nb'), '> a\n>\n> b');
});

test('CRLF is normalised and trailing spaces are dropped', () => {
  assert.equal(quoteBlock('a \r\nb   '), '> a\n> b');
});

test('an empty draft starts with just the quote and a blank line to type into', () => {
  assert.equal(appendQuote('', '好'), '> 好\n\n');
  assert.equal(appendQuote('   \n\n', '好'), '> 好\n\n');
});

test('an existing draft is kept, separated by one blank line', () => {
  assert.equal(appendQuote('我先说一句', '好'), '我先说一句\n\n> 好\n\n');
  assert.equal(appendQuote('我先说一句\n\n', '好'), '我先说一句\n\n> 好\n\n');
});

test('quoting a blank selection changes nothing', () => {
  assert.equal(appendQuote('草稿', '   '), '草稿');
  assert.equal(appendQuote('草稿', ''), '草稿');
});

test('two quotes stack in order', () => {
  const once = appendQuote('', '第一段');
  assert.equal(appendQuote(once, '第二段'), '> 第一段\n\n> 第二段\n\n');
});
