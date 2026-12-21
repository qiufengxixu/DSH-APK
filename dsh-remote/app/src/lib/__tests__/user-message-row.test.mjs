import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

test('the native selection wrapper spans the whole user row, not the content-sized bubble', () => {
  const row = readFileSync(resolve(here, '../../components/chat/user-message-row.tsx'), 'utf8');
  // The wrapper must be outside <Message>; inside the bubble its FrameLayout
  // would again measure the selectable TextView against a content-sized parent.
  assert.equal(row.includes('<QuotableMessage enabled style={{ alignSelf: "stretch" }}>\n      <Message from="user"'), true);
  assert.equal(row.includes('<MessageBubbleText selectable>{item.text}</MessageBubbleText>'), true);
  assert.equal(row.includes('<QuotableMessage enabled>\n              <MessageBubbleText'), false);

  const list = readFileSync(resolve(here, '../../components/chat/message-list.tsx'), 'utf8');
  assert.equal(list.includes('<RowHighlight key={epoch}'), false);
  assert.equal(list.includes('key={item.id + ":" + epoch}'), true);
});
