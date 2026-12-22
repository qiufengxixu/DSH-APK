/**
 * The 「已下载」 state behind the save cards (lib/use-downloads.ts): a record
 * added by a save flips a card, a deleted or pruned record flips it back, and
 * the persisted list is read once per launch unless a refresh is forced.
 *
 * Run: node --test src/lib/__tests__/use-downloads.test.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceLoader } from './load-source.mjs';

const HISTORY_KEY = 'dshremote_downloads_v2:local';

function fakeExpo() {
  const downloads = [];
  const missing = new Set();
  class Directory {
    constructor(...parts) {
      this.uri = parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('/');
    }
    get name() {
      return this.uri.split('/').filter(Boolean).pop() ?? 'dir';
    }
    create() {}
    list() {
      return [];
    }
  }
  class File {
    constructor(...parts) {
      this.uri = parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('/');
    }
    get exists() {
      return !missing.has(this.uri);
    }
    get size() {
      return 1234;
    }
    delete() {
      missing.add(this.uri);
    }
    static async downloadFileAsync(url, target) {
      downloads.push({ url, uri: target.uri });
      return target;
    }
  }
  const Paths = { document: new Directory('file:///documents'), cache: new Directory('file:///cache') };
  return { Directory, File, Paths, downloads, missing };
}

function loader(fs, storage, reads = { count: 0 }) {
  return sourceLoader({
    'expo-file-system': { Directory: fs.Directory, File: fs.File, Paths: fs.Paths },
    'expo-sharing': { isAvailableAsync: async () => false, shareAsync: async () => undefined },
    '@react-native-async-storage/async-storage': {
      getItem: async (key) => {
        // 只数当前电脑的列表读取；首次读时对旧版全局 key 的探测不算。
        if (key === HISTORY_KEY) reads.count += 1;
        return storage.get(key) ?? null;
      },
      setItem: async (key, value) => {
        storage.set(key, value);
      },
      removeItem: async (key) => {
        storage.delete(key);
      },
    },
    'react-native': { Platform: { OS: 'android' } },
  });
}

function record(id, name) {
  return { id, name, path: 'file:///documents/downloads/' + name, at: 1, target: 'share' };
}

test('a save flips the card to 已下载 and deleting the record flips it back', async () => {
  const fs = fakeExpo();
  const storage = new Map();
  const load = loader(fs, storage);
  const { saveDownload, deleteDownloadRecord, loadDownloadHistory } = load('downloads');
  const state = load('use-downloads');

  let events = 0;
  const unsubscribe = state.subscribeDownloaded(() => {
    events += 1;
  });

  await state.refreshDownloaded(true);
  assert.equal(state.isDownloaded('work/报告.pdf'), false, 'nothing saved yet');
  assert.equal(state.findDownloaded('work/报告.pdf'), undefined);

  await saveDownload({ url: 'https://host/v1/sessions/s1/file?path=work%2Freport', filename: '报告.pdf' });
  // What useSaveDownload() does right after a successful save.
  await state.refreshDownloaded(true);
  assert.equal(state.isDownloaded('work/报告.pdf'), true, 'the new record matches the card');
  assert.equal(state.findDownloaded('work/报告.pdf')?.name, '报告.pdf');
  assert.equal(state.isDownloaded('报告.pdf'), true, 'the file name alone matches too');
  assert.ok(events >= 2, 'subscribers hear about the new list (no remount needed)');

  const list = await loadDownloadHistory();
  assert.equal(list.length, 1);
  await deleteDownloadRecord(list[0].id);
  await state.refreshDownloaded(true);
  assert.equal(state.isDownloaded('work/报告.pdf'), false, 'the deleted record flips it back');

  unsubscribe();
  const before = events;
  state.setDownloadedRecords([record('x', 'x.zip')]);
  assert.equal(events, before, 'unsubscribed listeners stop hearing');
});

test('a record whose file is gone stops counting as downloaded', async () => {
  const fs = fakeExpo();
  const storage = new Map();
  storage.set(HISTORY_KEY, JSON.stringify([record('a', 'a.zip'), record('b', 'b.zip')]));
  const load = loader(fs, storage);
  const { loadPrunedDownloadHistory } = load('downloads');
  const state = load('use-downloads');

  await state.refreshDownloaded(true);
  assert.equal(state.isDownloaded('out/b.zip'), true);
  assert.equal(state.isDownloaded('out/a.zip'), true);

  // The file disappeared outside the app: a refresh must not keep offering it.
  fs.missing.add('file:///documents/downloads/b.zip');
  await state.refreshDownloaded(true);
  assert.equal(state.isDownloaded('out/b.zip'), false, 'the missing file flipped the card back');
  assert.equal(state.isDownloaded('out/a.zip'), true, 'the surviving file still counts');
  assert.equal(
    JSON.parse(storage.get(HISTORY_KEY)).length,
    2,
    'a plain refresh prunes in memory only (settings owns the persisted list)',
  );

  // What the 「已下载」 settings section does on open.
  state.setDownloadedRecords(await loadPrunedDownloadHistory());
  assert.equal(JSON.parse(storage.get(HISTORY_KEY)).length, 1, 'opening the section persists the prune');
  assert.equal(state.isDownloaded('out/b.zip'), false);
});

test('a file deleted outside the app flips the card on the next lookup, without a refresh', async () => {
  const fs = fakeExpo();
  const storage = new Map();
  storage.set(HISTORY_KEY, JSON.stringify([record('a', 'a.zip'), record('b', 'b.zip')]));
  const load = loader(fs, storage);
  const state = load('use-downloads');

  await state.refreshDownloaded(true);
  assert.equal(state.isDownloaded('out/a.zip'), true);
  assert.equal(state.isDownloaded('out/b.zip'), true);

  // Deleted in the Files app / by a cleaner: no refresh, no remount, no restart.
  fs.missing.add('file:///documents/downloads/b.zip');
  assert.equal(state.isDownloaded('out/b.zip'), false, 'the card stops claiming 已下载 immediately');
  assert.equal(state.findDownloaded('out/b.zip'), undefined);
  assert.equal(state.isDownloaded('out/a.zip'), true, 'the surviving file still counts');
  assert.equal(
    JSON.parse(storage.get(HISTORY_KEY)).length,
    2,
    'hiding a missing file is in-memory only; persisting stays the settings section’s job',
  );
});

test('the list is read once, concurrent first loads share the read, force re-reads', async () => {
  const fs = fakeExpo();
  const storage = new Map();
  const reads = { count: 0 };
  const load = loader(fs, storage, reads);
  const state = load('use-downloads');

  await Promise.all([state.refreshDownloaded(), state.refreshDownloaded()]);
  assert.equal(reads.count, 1, 'one read for the whole launch');
  assert.deepEqual(state.getDownloadedRecords(), []);

  await state.refreshDownloaded();
  assert.equal(reads.count, 1, 'a loaded list is not read again');

  // A save that lands while the first read is still in flight must still be seen.
  const inFlight = state.refreshDownloaded(true);
  storage.set(HISTORY_KEY, JSON.stringify([record('a', 'a.zip')]));
  const forced = state.refreshDownloaded(true);
  assert.deepEqual(await inFlight, []);
  assert.deepEqual((await forced).map((entry) => entry.id), ['a'], 'a forced refresh queues behind the read in flight');
  assert.equal(reads.count, 3);
  assert.equal(state.isDownloaded('a.zip'), true);

  state.forgetDownloaded();
  assert.equal(state.getDownloadedRecords(), null, 'forget drops the in-memory copy');
});
