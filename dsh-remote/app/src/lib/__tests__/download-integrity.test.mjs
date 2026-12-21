/**
 * A save must never report success for a truncated file. These exercise the
 * real downloads.ts streaming/resume path with a fake expo-file-system and a
 * fake expo/fetch, including the native downloader stopping half-way.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceLoader } from './load-source.mjs';

const TOTAL = 1000;

function fakeExpo(nativeImpl, expoFetchCalls, responses) {
  const files = new Map();
  const FileMode = { ReadOnly: 'r', WriteOnly: 'w', Append: 'a', ReadWrite: 'rw' };
  class Directory {
    constructor(...parts) {
      this.uri = parts.map((part) => (typeof part === 'string' ? part : part.uri)).join('/');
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
      return files.has(this.uri);
    }
    get size() {
      return files.get(this.uri) ?? 0;
    }
    open(mode) {
      const uri = this.uri;
      let position = mode === FileMode.Append ? files.get(this.uri) ?? 0 : 0;
      return {
        async writeBytes(bytes) {
          if (mode === FileMode.Append || mode === FileMode.WriteOnly) {
            position += bytes.length;
            files.set(uri, position);
          }
        },
        async readBytes() {
          return new Uint8Array(0);
        },
        close() {},
      };
    }
    async write(content) {
      files.set(this.uri, content.length);
    }
    delete() {
      files.delete(this.uri);
    }
    static async downloadFileAsync(url, target, options = {}) {
      await nativeImpl(target, options);
      return target;
    }
  }
  Directory.prototype.createFile = function createFile(name) {
    return new File(this.uri, name);
  };
  return {
    Directory,
    File,
    FileMode,
    Paths: { document: new Directory('file:///documents'), cache: new Directory('file:///cache') },
    files,
  };
}

function fakeStreamResponse(status, headers, chunks) {
  let index = 0;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return headers[name.toLowerCase()] ?? null;
      },
    },
    body: {
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true, value: undefined };
            const value = chunks[index++];
            return { done: false, value };
          },
        };
      },
    },
  };
}

function buildDownloader(fs, expoFetch) {
  return sourceLoader({
    'expo-file-system': { Directory: fs.Directory, File: fs.File, Paths: fs.Paths, FileMode: fs.FileMode },
    'expo-sharing': { isAvailableAsync: async () => false, shareAsync: async () => undefined },
    '@react-native-async-storage/async-storage': {
      getItem: async () => null,
      setItem: async () => undefined,
      removeItem: async () => undefined,
    },
    'react-native': { Platform: { OS: 'android' } },
    'expo/fetch': { fetch: expoFetch },
  })('downloads');
}

async function withProbe(run) {
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 206,
    headers: {
      get(name) {
        return name.toLowerCase() === 'content-range' ? `bytes 0-0/${TOTAL}` : null;
      },
    },
    arrayBuffer: async () => new ArrayBuffer(1),
  });
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

test('native download stopping short is not accepted; resume asks for the Range tail', async () => {
  await withProbe(async () => {
    const fetchCalls = [];
    const responses = [
      fakeStreamResponse(206, { 'content-range': `bytes 400-${TOTAL - 1}/${TOTAL}`, 'content-length': '600' }, [
        new Uint8Array(600).fill(1),
      ]),
    ];
    const fs = fakeExpo((target) => {
      // The native downloader reports success with only half the APK on disk.
      fs.files.set(target.uri, 400);
    }, fetchCalls, responses);
    const expoFetch = async (url, init) => {
      fetchCalls.push({ url, headers: init.headers });
      return responses.shift();
    };
    const { saveDownload } = buildDownloader(fs, expoFetch);
    const saved = await saveDownload({
      url: 'https://host/integrity-native.apk',
      filename: 'integrity-native.apk',
      headers: { Authorization: 'Bearer test' },
    });
    assert.equal(saved.size, TOTAL);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].headers.Range, 'bytes=400-');
  });
});

test('a streamed body that ends early is verified and resumed from bytes actually written', async () => {
  await withProbe(async () => {
    const fetchCalls = [];
    const responses = [
      // First resumed answer is also cut short: 300 bytes of a 600-byte tail.
      fakeStreamResponse(206, { 'content-range': `bytes 400-${TOTAL - 1}/${TOTAL}`, 'content-length': '600' }, [
        new Uint8Array(300).fill(1),
      ]),
      fakeStreamResponse(206, { 'content-range': `bytes 700-${TOTAL - 1}/${TOTAL}`, 'content-length': '300' }, [
        new Uint8Array(300).fill(1),
      ]),
    ];
    const fs = fakeExpo((target) => {
      fs.files.set(target.uri, 400);
      throw new Error('socket dropped');
    }, fetchCalls, responses);
    const expoFetch = async (url, init) => {
      fetchCalls.push({ url, headers: init.headers });
      return responses.shift();
    };
    const { saveDownload } = buildDownloader(fs, expoFetch);
    const saved = await saveDownload({
      url: 'https://host/integrity-stream.apk',
      filename: 'integrity-stream.apk',
      headers: { Authorization: 'Bearer test' },
    });
    assert.equal(saved.size, TOTAL, 'a short body must not be saved as complete');
    assert.equal(fetchCalls.length, 2);
    assert.equal(fetchCalls[0].headers.Range, 'bytes=400-');
    assert.equal(fetchCalls[1].headers.Range, 'bytes=700-');
  });
});
