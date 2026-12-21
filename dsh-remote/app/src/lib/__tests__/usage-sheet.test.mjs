import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

test('the session-usage breakdown is a wallpaper-backed sheet, not a native alert', () => {
  const screen = readFileSync(resolve(here, '../../app/session/[id].tsx'), 'utf8');
  assert.equal(screen.includes("Alert.alert('会话用量'"), false);
  assert.equal(screen.includes('<UsageSheet'), true);

  const sheet = readFileSync(resolve(here, '../../components/chat/usage-sheet.tsx'), 'utf8');
  assert.equal(sheet.includes('WallpaperPlate'), true);
  assert.equal(sheet.includes('bg-background'), false);
  // It is a centered dialog (the old alert position), not a bottom sheet.
  assert.equal(sheet.includes('items-center justify-center'), true);
  assert.equal(sheet.includes('justify-end'), false);
  assert.equal(sheet.includes('rounded-t-3xl'), false);
});
