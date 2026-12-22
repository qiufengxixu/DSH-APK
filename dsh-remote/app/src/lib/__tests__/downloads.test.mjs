/**
 * saveDownload: progress, cancellation and the download history, with a fake
 * downloader / filesystem.
 *
 * Run: node --test src/lib/__tests__/downloads.test.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceLoader } from './load-source.mjs';

function abortError() {
  const error = new Error('Aborted');
  error.name = 'AbortError';
  return error;
}

function fakeExpo() {
  const downloads = [];
  const writes = [];
  const created = [];
  const deleted = [];
  const opens = [];
  const missing = new Set();
  let size = 1234;
  const FileMode = { ReadOnly: 'r', WriteOnly: 'w', ReadWrite: 'rw' };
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
      return size;
    }
    open(mode) {
      opens.push({ uri: this.uri, mode });
      let remaining = size;
      return {
        async readBytes(length) {
          if (remaining <= 0) return new Uint8Array(0);
          const count = Math.min(length, remaining);
          remaining -= count;
          return new Uint8Array(count).fill(1);
        },
        async writeBytes(bytes) {
          writes.push({ uri: this.uri, length: bytes.length });
        },
        close() {},
      };
    }
    delete() {
      deleted.push(this.uri);
      missing.add(this.uri);
    }
    async base64() {
      return 'QUJD';
    }
    async write(content, options) {
      writes.push({ uri: this.uri, content, encoding: options?.encoding });
    }
    static async downloadFileAsync(url, target, options = {}) {
      downloads.push({ url, uri: target.uri, headers: options.headers, signal: options.signal });
      const signal = options.signal;
      if (signal?.aborted) throw abortError();
      // Stay "in flight" briefly so a caller can abort mid-transfer.
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 5);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(abortError());
        });
      });
      options.onProgress?.({ bytesWritten: 1, totalBytes: 4 });
      return target;
    }
  }
  Directory.prototype.createFile = function createFile(name, mimeType) {
    const file = new File(this.uri, name);
    created.push({ uri: file.uri, mimeType });
    return file;
  };
  const Paths = { document: new Directory('file:///documents'), cache: new Directory('file:///cache') };
  return {
    Directory,
    File,
    Paths,
    FileMode,
    downloads,
    writes,
    created,
    deleted,
    opens,
    missing,
    setSize(bytes) {
      size = bytes;
    },
  };
}

function loader(fs, storage) {
  return sourceLoader({
    'expo-file-system': { Directory: fs.Directory, File: fs.File, Paths: fs.Paths, FileMode: fs.FileMode },
    'expo-sharing': { isAvailableAsync: async () => false, shareAsync: async () => undefined },
    '@react-native-async-storage/async-storage': {
      getItem: async (key) => storage.get(key) ?? null,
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

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

test('the share-sheet target reports downloader progress and completes at 100%', async () => {
  const fs = fakeExpo();
  const { saveDownload } = loader(fs, new Map())('downloads');
  const seen = [];
  const saved = await saveDownload(
    { url: 'https://host/report.pdf' },
    { onProgress: (fraction) => seen.push(fraction) },
  );
  assert.equal(saved.location, 'share');
  assert.equal(fs.downloads.length, 1);
  assert.equal(fs.downloads[0].url, 'https://host/report.pdf');
  assert.deepEqual(seen, [0.25, 1], 'byte fraction, then the final completion');
  assert.equal(saved.savedPath, '应用目录/downloads/report.pdf');
  assert.equal(saved.size, 1234);
});

test('the picked folder target reports progress and writes the bytes as base64', async () => {
  const fs = fakeExpo();
  const storage = new Map();
  const load = loader(fs, storage);
  const { saveDownload, setDownloadDirectory } = load('downloads');
  await setDownloadDirectory('content://tree/primary%3ADownload', 'Download');

  const seen = [];
  const stages = [];
  const saved = await saveDownload(
    { url: 'https://host/files/a.pdf', filename: '报告.pdf' },
    { onProgress: (fraction) => seen.push(fraction), onStage: (stage) => stages.push(stage) },
  );
  assert.equal(saved.location, 'directory');
  assert.equal(saved.savedPath, 'Download/报告.pdf');
  assert.equal(saved.uri, 'content://tree/primary%3ADownload/报告.pdf');
  // The downloader reported 1/4; the bar puts the transfer on its own slice.
  assert.ok(Math.abs(seen[0] - 0.2125) < 1e-9, 'quarter of the transfer slice, got ' + seen[0]);
  assert.equal(seen.at(-1), 1);
  assert.deepEqual(stages, ['write']);
  assert.equal(fs.writes.length, 1);
  assert.equal(fs.writes[0].encoding, 'base64');
  assert.equal(fs.writes[0].content, 'QUJD');
  assert.equal(fs.created[0].mimeType, 'application/pdf');
});

test('a file above the base64 limit is copied through file handles', async () => {
  const fs = fakeExpo();
  const total = 40 * 1024 * 1024;
  fs.setSize(total);
  const load = loader(fs, new Map());
  const { saveDownload, setDownloadDirectory } = load('downloads');
  await setDownloadDirectory('content://tree/primary%3ADownload', 'Download');

  const seen = [];
  const saved = await saveDownload(
    { url: 'https://host/dsh-remote.apk', filename: 'dsh-remote.apk' },
    { onProgress: (fraction) => seen.push(fraction) },
  );
  assert.equal(saved.location, 'directory');
  assert.equal(fs.writes.some((write) => write.encoding === 'base64'), false, 'no base64 for a big file');
  assert.deepEqual(fs.opens.map((open) => open.mode), ['r', 'w']);
  const written = fs.writes.reduce((sum, write) => sum + (write.length ?? 0), 0);
  assert.equal(written, total, 'every byte lands in the target document');
  assert.equal(fs.writes.length, 20, 'copied in 2 MB chunks');
  assert.equal(seen.at(-1), 1);
  // The copy into the folder is the tail of the same bar, not a second run.
  assert.equal(
    seen.filter((value, index) => index > 0 && value < seen[index - 1]).length,
    0,
    'the bar never goes backwards: ' + seen.join(', '),
  );
  assert.ok(seen.length >= 20, 'the copy still reports its own chunk progress');
});

test('the copy into the picked folder stays inside the write slice of the bar', async () => {
  const fs = fakeExpo();
  const total = 40 * 1024 * 1024;
  fs.setSize(total);
  const load = loader(fs, new Map());
  const { saveDownload, setDownloadDirectory, WRITE_PHASE_START } = load('downloads');
  await setDownloadDirectory('content://tree/primary%3ADownload', 'Download');

  const seen = [];
  await saveDownload(
    { url: 'https://host/big.apk', filename: 'big.apk' },
    { onProgress: (fraction) => seen.push(fraction) },
  );
  assert.equal(WRITE_PHASE_START, 0.85);
  // downloader says 1/4 → 21.25 %; every copy chunk lands in 85–100 %.
  const copy = seen.filter((value) => value > WRITE_PHASE_START);
  assert.ok(copy.length > 0, 'the copy reported progress');
  assert.ok(copy.every((value) => value <= 1), 'and never past 100 %');
  const last = seen.at(-1);
  assert.equal(last, 1);
});

test('cancelling a save to the app directory deletes the partial file', async () => {
  const fs = fakeExpo();
  const { saveDownload } = loader(fs, new Map())('downloads');
  const controller = new AbortController();
  const pending = saveDownload({ url: 'https://host/big.apk', filename: 'big.apk' }, { signal: controller.signal });
  await tick();
  controller.abort();
  await assert.rejects(pending, (error) => error.code === 'cancelled' && /取消/.test(error.message));
  assert.ok(fs.deleted.some((uri) => uri.endsWith('/big.apk')), 'the partial file was removed');
});

test('cancelling into the picked folder leaves no document behind', async () => {
  const fs = fakeExpo();
  const load = loader(fs, new Map());
  const { saveDownload, setDownloadDirectory } = load('downloads');
  await setDownloadDirectory('content://tree/primary%3ADownload', 'Download');
  const controller = new AbortController();
  const pending = saveDownload({ url: 'https://host/big.apk', filename: 'big.apk' }, { signal: controller.signal });
  await tick();
  controller.abort();
  await assert.rejects(pending, (error) => error.code === 'cancelled');
  assert.equal(fs.created.length, 0, 'no SAF document was created');
  assert.ok(fs.deleted.some((uri) => uri.includes('dsh-download-')), 'the cache copy was removed');
});

test('a successful save is recorded in the download history', async () => {
  const fs = fakeExpo();
  const load = loader(fs, new Map());
  const { saveDownload, loadDownloadHistory } = load('downloads');
  await saveDownload({ url: 'https://host/demo.apk', filename: 'demo.apk' });
  const history = await loadDownloadHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].name, 'demo.apk');
  assert.equal(history[0].target, 'share');
  assert.equal(history[0].size, 1234);
  assert.match(history[0].path, /demo\.apk$/);
});

test('opening the history prunes files that are gone, silently', async () => {
  const fs = fakeExpo();
  const storage = new Map();
  const load = loader(fs, storage);
  const { loadPrunedDownloadHistory } = load('downloads');
  storage.set('dshremote_downloads_v2:local', JSON.stringify([
    { id: 'a', name: 'a.apk', path: 'file:///documents/downloads/a.apk', at: 2, target: 'share' },
    { id: 'b', name: 'b.apk', path: 'file:///documents/downloads/b.apk', at: 1, target: 'share' },
  ]));
  fs.missing.add('file:///documents/downloads/b.apk');
  const kept = await loadPrunedDownloadHistory();
  assert.deepEqual(kept.map((entry) => entry.id), ['a']);
  assert.deepEqual(
    JSON.parse(storage.get('dshremote_downloads_v2:local')).map((entry) => entry.id),
    ['a'],
    'the pruned list is persisted',
  );
});

test('deleting a record removes the file and the entry', async () => {
  const fs = fakeExpo();
  const storage = new Map();
  const load = loader(fs, storage);
  const { deleteDownloadRecord, loadDownloadHistory, saveDownloadHistory } = load('downloads');
  await saveDownloadHistory([
    { id: 'a', name: 'a.apk', path: 'file:///documents/downloads/a.apk', at: 2, target: 'share' },
  ]);
  const left = await deleteDownloadRecord('a');
  assert.deepEqual(left, []);
  assert.deepEqual(await loadDownloadHistory(), []);
  assert.ok(fs.deleted.includes('file:///documents/downloads/a.apk'));
});

test('without onProgress the download still works', async () => {
  const fs = fakeExpo();
  const { saveDownload } = loader(fs, new Map())('downloads');
  const saved = await saveDownload({ url: 'https://host/a.png', filename: 'a.png' });
  assert.equal(saved.location, 'share');
  assert.equal(fs.downloads.length, 1);
});

test('a non-http link is rejected before touching the downloader', async () => {
  const fs = fakeExpo();
  const { saveDownload, describeDownloadError } = loader(fs, new Map())('downloads');
  await assert.rejects(saveDownload({ url: 'data:image/png;base64,AAAA' }), (error) => {
    assert.equal(error.name, 'DownloadError');
    assert.match(describeDownloadError(error), /不能保存/);
    return true;
  });
  assert.equal(fs.downloads.length, 0);
});
