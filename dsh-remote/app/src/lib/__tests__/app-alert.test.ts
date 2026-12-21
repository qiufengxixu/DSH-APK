import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Alert, dismissAlert, getCurrentAlert, subscribeAlert } from '../app-alert.ts';

const here = dirname(fileURLToPath(import.meta.url));
const tick = () => new Promise((resolveTick) => setTimeout(resolveTick, 0));

test('Alert queues dialogs, supplies a default button and runs callbacks after dismissal', async () => {
  let notifications = 0;
  const unsubscribe = subscribeAlert(() => { notifications += 1; });
  try {
    Alert.alert('第一条');
    const first = getCurrentAlert();
    assert.equal(first?.title, '第一条');
    assert.deepEqual(first?.buttons.map((button) => button.text), ['好']);

    let pressed = 0;
    let dismissed = 0;
    Alert.alert('第二条', '内容', [
      { text: '取消', style: 'cancel' },
      { text: '删除', style: 'destructive', onPress: () => { pressed += 1; } },
    ], { onDismiss: () => { dismissed += 1; } });
    // The second dialog waits until the first is answered.
    assert.equal(getCurrentAlert()?.title, '第一条');

    dismissAlert(first!.id);
    assert.equal(getCurrentAlert()?.title, '第二条');
    assert.ok(notifications >= 2);
    const second = getCurrentAlert();
    dismissAlert(second!.id, second!.buttons[1]);
    await tick();
    assert.equal(pressed, 1);
    assert.equal(dismissed, 1);
    assert.equal(getCurrentAlert(), undefined);
  } finally {
    unsubscribe();
  }
});

test('every Alert.alert caller imports the wallpaper alert host', () => {
  const sourceRoot = resolve(here, '../..');
  const offenders: string[] = [];
  const visit = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      if (statSync(file).isDirectory()) {
        if (name !== '__tests__') visit(file);
        continue;
      }
      if (!/\.(ts|tsx)$/.test(name)) continue;
      if (name === 'app-alert.ts') continue;
      const source = readFileSync(file, 'utf8');
      if (!source.includes('Alert.alert(')) continue;
      if (/import\s*\{[^}]*\bAlert\b[^}]*\}\s*from\s*['"]react-native['"]/.test(source)) {
        offenders.push(file + ' (native Alert import)');
      } else if (!source.includes('app-alert')) {
        offenders.push(file + ' (missing app-alert import)');
      }
    }
  };
  visit(sourceRoot);
  assert.deepEqual(offenders, []);
  const layout = readFileSync(resolve(here, '../../app/_layout.tsx'), 'utf8');
  assert.equal(layout.includes('<AlertHost'), true);
});
