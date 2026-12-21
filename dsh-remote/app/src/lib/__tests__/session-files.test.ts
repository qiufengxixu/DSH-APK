/**
 * Unit tests for the URL/path classification used by file cards and saves.
 *
 * Run: node --test src/lib/__tests__/session-files.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { desktopPath, fileNameFromPath, isRemoteUrl, remoteUrl, workspaceFileUrl } from '../session-files.ts';

test('a saved file keeps the name of its path, never a deliverable label', () => {
  // Regression: the card's description was used as the file name, so the phone
  // saved "DSH Remote App 0.3.50（arm64-v8a，75.2MB）——覆盖安装即可…" instead of
  // dsh-remote-0.3.50.apk — but only when the save started from the card.
  assert.equal(fileNameFromPath('D:\\AI项目\\DSH-APK\\dsh-remote-0.3.50.apk'), 'dsh-remote-0.3.50.apk');
  assert.equal(fileNameFromPath('/home/u/notes/report.pdf'), 'report.pdf');
  assert.equal(fileNameFromPath('C:\\dir with space\\a b.txt'), 'a b.txt');
  assert.equal(fileNameFromPath('C:\\dir\\'), 'dir');
  assert.equal(fileNameFromPath('bare.apk'), 'bare.apk');
});

test('protocol-relative and absolute URLs are remote, never desktop paths', () => {
  // Regression: //res1.example.com/… used to be sent to the host as a path and
  // made GET /v1/sessions/:id/file?path=… return 500.
  assert.equal(desktopPath('//cdn.example.com/x.png'), undefined);
  assert.equal(desktopPath('https://cdn.example.com/x.png'), undefined);
  assert.equal(desktopPath('http://cdn.example.com/x.png'), undefined);

  assert.equal(remoteUrl('//cdn.example.com/x.png'), 'https://cdn.example.com/x.png');
  assert.equal(remoteUrl('https://cdn.example.com/x.png'), 'https://cdn.example.com/x.png');
  assert.equal(remoteUrl('/home/u/a.png'), undefined);
  assert.equal(remoteUrl('C:\\a\\b.png'), undefined);
  assert.equal(remoteUrl(''), undefined);

  assert.equal(isRemoteUrl('//cdn.example.com/x.png'), true);
  assert.equal(isRemoteUrl('https://cdn.example.com/x.png'), true);
  assert.equal(isRemoteUrl('/home/u/a.png'), false);
});

test('real desktop paths survive classification unchanged', () => {
  assert.equal(desktopPath('C:\\a\\b.png'), 'C:\\a\\b.png');
  assert.equal(desktopPath('D:/work/dir/a.png'), 'D:/work/dir/a.png');
  assert.equal(desktopPath('/home/u/a.png'), '/home/u/a.png');
  assert.equal(desktopPath('sub/dir/a.png'), 'sub/dir/a.png');
  assert.equal(desktopPath('file:///home/u/a.png'), '/home/u/a.png');
  assert.equal(desktopPath('<C:\\a\\b.png>'), 'C:\\a\\b.png');
  assert.equal(desktopPath('C:\\a\\b.png#L12'), 'C:\\a\\b.png');
});

test('inline data and non-file schemes are not paths either', () => {
  assert.equal(desktopPath('data:image/png;base64,AAAA'), undefined);
  assert.equal(desktopPath('mailto:a@b.c'), undefined);
  assert.equal(desktopPath('tel:123'), undefined);
  assert.equal(desktopPath('asset:///logo.png'), undefined);
});

test('workspace file URLs stay scoped to their session', () => {
  const url = workspaceFileUrl('http://host:8787/', 's1', 'C:\\a\\b c.png');
  assert.equal(
    url,
    'http://host:8787/v1/sessions/s1/file?format=bytes&path=C%3A%5Ca%5Cb%20c.png',
  );
});
