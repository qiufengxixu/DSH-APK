/**
 * App 更新检测：版本比较、Release 解析、GitHub 请求、持久化与「暂不更新」。
 *
 * Run: node --test src/lib/__tests__/app-update.test.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sourceLoader } from './load-source.mjs';

const RELEASE = {
  tag_name: 'v0.5.30',
  name: 'DSH Remote 0.5.30',
  body: '修复了一些问题',
  html_url: 'https://github.com/qiufengxixu/dsh-remote-alt/releases/tag/v0.5.30',
  published_at: '2026-12-22T00:00:00Z',
  assets: [
    {
      name: 'dsh-remote-0.5.30.apk',
      browser_download_url: 'https://github.com/qiufengxixu/dsh-remote-alt/releases/download/v0.5.30/dsh-remote-0.5.30.apk',
      size: 75_000_000,
    },
    {
      name: 'dsh-remote-harness-0.3.50.tgz',
      browser_download_url: 'https://github.com/qiufengxixu/dsh-remote-alt/releases/download/v0.5.30/dsh-remote-harness-0.3.50.tgz',
    },
  ],
};

function storageLoader(initial = {}) {
  const store = new Map(Object.entries(initial));
  const module = {
    getItem: async (key) => (store.has(key) ? store.get(key) : null),
    setItem: async (key, value) => { store.set(key, value); },
    removeItem: async (key) => { store.delete(key); },
  };
  module.default = module;
  const load = sourceLoader({ '@react-native-async-storage/async-storage': module });
  return { load, store };
}

test('version comparison handles v-prefix and multi-digit parts', () => {
  const core = storageLoader().load('app-update-core');
  assert.equal(core.compareVersions('0.5.27', '0.5.30') < 0, true);
  assert.equal(core.compareVersions('v0.5.30', '0.5.30'), 0);
  assert.equal(core.compareVersions('0.6.0', '0.5.30') > 0, true);
  assert.equal(core.compareVersions('0.5.10', '0.5.9') > 0, true);
  assert.deepEqual(core.parseVersion('v1.2.3-beta'), [1, 2, 3]);
  assert.equal(core.parseVersion('nope'), null);
});

test('a newer release with an APK is reported as available with a direct link', () => {
  const core = storageLoader().load('app-update-core');
  const info = core.readLatestRelease(RELEASE, '0.5.27');
  assert.equal(info.available, true);
  assert.equal(info.latestVersion, '0.5.30');
  assert.equal(info.apk?.name, 'dsh-remote-0.5.30.apk');
  assert.match(info.apk?.url ?? '', /dsh-remote-0\.5\.30\.apk$/);
  assert.equal(info.notes, '修复了一些问题');
  // 已经是最新版：不提示。
  assert.equal(core.readLatestRelease(RELEASE, '0.5.30').available, false);
  // 当前版本比最新还新（比如开发版）：不提示。
  assert.equal(core.readLatestRelease(RELEASE, '0.5.31').available, false);
});

test('a release without an APK still reports the version and opens the release page', () => {
  const core = storageLoader().load('app-update-core');
  const info = core.readLatestRelease({
    tag_name: 'v0.6.0',
    html_url: 'https://github.com/qiufengxixu/dsh-remote-alt/releases/tag/v0.6.0',
    assets: [],
  }, '0.5.27');
  assert.equal(info.available, true);
  assert.equal(info.latestVersion, '0.6.0');
  assert.equal(info.apk, undefined);
  assert.match(info.releaseUrl, /releases\/tag\/v0\.6\.0$/);
});

test('the highest APK wins when a release carries several', () => {
  const core = storageLoader().load('app-update-core');
  const info = core.readLatestRelease({
    tag_name: 'v0.5.31',
    assets: [
      { name: 'dsh-remote-0.5.30.apk', browser_download_url: 'https://example/0.5.30.apk' },
      { name: 'dsh-remote-0.5.31.apk', browser_download_url: 'https://example/0.5.31.apk' },
      { name: 'notes.txt', browser_download_url: 'https://example/notes.txt' },
    ],
  }, '0.5.27');
  assert.equal(info.apk?.version, '0.5.31');
  assert.equal(info.latestVersion, '0.5.31');
});

test('fetchLatestRelease calls the GitHub API and returns the parsed release', async () => {
  const core = storageLoader().load('app-update-core');
  let seen;
  const info = await core.fetchLatestRelease('0.5.27', {
    fetchImpl: async (url, init) => {
      if (url !== 'https://api.github.com/repos/qiufengxixu/dsh-remote-alt/releases/latest') {
        return { ok: false, status: 404, text: async () => '' };
      }
      seen = { url, init };
      return { ok: true, status: 200, text: async () => JSON.stringify(RELEASE) };
    },
  });
  assert.equal(seen.url, 'https://api.github.com/repos/qiufengxixu/dsh-remote-alt/releases/latest');
  assert.equal(seen.init.headers.Accept, 'application/vnd.github+json');
  assert.match(seen.init.headers['User-Agent'], /^dsh-remote-app\/0\.5\.27$/);
  assert.equal(info.available, true);
  assert.equal(info.latestVersion, '0.5.30');
});

test('GitHub errors become readable messages', async () => {
  const core = storageLoader().load('app-update-core');
  const fail = (status) => core.fetchLatestRelease('0.5.27', {
    fetchImpl: async () => ({ ok: false, status, text: async () => '' }),
  });
  await assert.rejects(fail(404), /还没有发布版本/);
  await assert.rejects(fail(403), /访问受限/);
  await assert.rejects(fail(500), /HTTP 500/);
  await assert.rejects(core.fetchLatestRelease('0.5.27', {
    fetchImpl: async () => { throw new Error('offline'); },
  }), /offline/);
});

test('a check persists the result, throttles automatic checks, and dismissal sticks', async () => {
  const { load, store } = storageLoader();
  const update = load('app-update');
  let calls = 0;
  const apiUrl = 'https://api.github.com/repos/qiufengxixu/dsh-remote-alt/releases/latest';
  const fetchImpl = async (url) => {
    if (url === apiUrl) calls += 1;
    return { ok: true, status: 200, text: async () => JSON.stringify(RELEASE) };
  };

  await update.hydrateAppUpdate('0.5.27');
  assert.equal(update.getAppUpdateState().status, 'idle');

  // 手动检查。
  await update.checkAppUpdate('0.5.27', { fetchImpl });
  let state = update.getAppUpdateState();
  assert.equal(state.status, 'done');
  assert.equal(state.available, true);
  assert.equal(state.latestVersion, '0.5.30');
  assert.equal(update.appUpdateUrl(state), RELEASE.assets[0].browser_download_url);
  assert.match(store.get('dshremote_app_update_v1') ?? '', /0\.5\.30/);

  // 自动检查：距上次尝试不到 6 小时，不再发请求。
  await update.maybeCheckAppUpdate('0.5.27', { fetchImpl, now: () => state.attemptedAt + 1000 });
  assert.equal(calls, 1, 'throttled');

  // 过了间隔会重新查。
  await update.maybeCheckAppUpdate('0.5.27', { fetchImpl, now: () => state.attemptedAt + 7 * 60 * 60 * 1000 });
  assert.equal(calls, 2);

  // 用户选择暂不更新：记住这个版本。
  update.dismissAppUpdate();
  assert.equal(update.getAppUpdateState().dismissedVersion, '0.5.30');
  assert.match(store.get('dshremote_app_update_v1') ?? '', /dismissedVersion/);

  // 重新启动（新的模块实例）：读回上次结果与忽略的版本。
  const restarted = storageLoader(Object.fromEntries(store)).load('app-update');
  const loaded = await restarted.hydrateAppUpdate('0.5.27');
  assert.equal(loaded.status, 'done');
  assert.equal(loaded.available, true);
  assert.equal(loaded.dismissedVersion, '0.5.30');
});

test('a failed check is reported and throttled, without losing the last good result', async () => {
  const { load } = storageLoader();
  const update = load('app-update');
  await update.hydrateAppUpdate('0.5.27');
  let calls = 0;
  const apiUrl = 'https://api.github.com/repos/qiufengxixu/dsh-remote-alt/releases/latest';
  const bad = async (url) => {
    if (url === apiUrl) calls += 1;
    throw new Error('offline');
  };
  await update.checkAppUpdate('0.5.27', { fetchImpl: bad });
  const state = update.getAppUpdateState();
  assert.equal(state.status, 'error');
  assert.match(state.error ?? '', /offline/);
  // 失败也记尝试时间：自动检查不会立刻反复重试。
  await update.maybeCheckAppUpdate('0.5.27', { fetchImpl: bad, now: () => (state.attemptedAt ?? 0) + 1000 });
  assert.equal(calls, 1);
});

test('concurrent checks share one request', async () => {
  const { load } = storageLoader();
  const update = load('app-update');
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const apiUrl = 'https://api.github.com/repos/qiufengxixu/dsh-remote-alt/releases/latest';
  const fetchImpl = async (url) => {
    if (url === apiUrl) calls += 1;
    await gate;
    return { ok: true, status: 200, text: async () => JSON.stringify(RELEASE) };
  };
  const first = update.checkAppUpdate('0.5.27', { fetchImpl });
  const second = update.checkAppUpdate('0.5.27', { fetchImpl });
  release();
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(update.getAppUpdateState().available, true);
});

test('a blocked GitHub API falls back to a mirror and proxies the links', async () => {
  const core = storageLoader().load('app-update-core');
  const apiUrl = 'https://api.github.com/repos/qiufengxixu/dsh-remote-alt/releases/latest';
  const mirrorApi = 'https://gh-proxy.com/' + apiUrl;
  const info = await core.fetchLatestRelease('0.5.27', {
    fetchImpl: async (url) => {
      if (url === apiUrl) return { ok: false, status: 403, text: async () => '' };
      if (url === mirrorApi) return { ok: true, status: 200, text: async () => JSON.stringify(RELEASE) };
      return { ok: false, status: 404, text: async () => '' };
    },
  });
  assert.equal(info.available, true);
  assert.equal(info.latestVersion, '0.5.30');
  assert.match(info.apk?.url ?? '', /^https:\/\/gh-proxy\.com\/https:\/\/github\.com\//);
  assert.match(info.releaseUrl, /^https:\/\/gh-proxy\.com\/https:\/\/github\.com\//);
});

test('when the API is unreachable, the release page and expanded assets are parsed', async () => {
  const core = storageLoader().load('app-update-core');
  const pageUrl = 'https://github.com/qiufengxixu/dsh-remote-alt/releases/latest';
  const assetsUrl = 'https://github.com/qiufengxixu/dsh-remote-alt/releases/expanded_assets/v0.5.30';
  const info = await core.fetchLatestRelease('0.5.27', {
    fetchImpl: async (url) => {
      if (url.includes('api.github.com')) return { ok: false, status: 403, text: async () => '' };
      if (url === pageUrl) {
        return { ok: true, status: 200, text: async () => '<a href="/qiufengxixu/dsh-remote-alt/releases/tag/v0.5.30">v0.5.30</a>' };
      }
      if (url === assetsUrl) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            '<a href="/qiufengxixu/dsh-remote-alt/releases/download/v0.5.30/dsh-remote-0.5.30.apk">apk</a>',
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    },
  });
  assert.equal(info.available, true);
  assert.equal(info.latestVersion, '0.5.30');
  assert.equal(info.apk?.name, 'dsh-remote-0.5.30.apk');
  assert.match(info.apk?.url ?? '', /releases\/download\/v0\.5\.30\/dsh-remote-0\.5\.30\.apk$/);
});
