/**
 * archive-images: 离线档案里「取图片字节」的那一步。
 *
 * 网络/原生部分（expo-file-system 的下载 + base64）在真机上跑，这里用一个假的
 * `transfer` 顶替，验的是真正容易出错的地方：
 *  - 附件 URL 拼得对（`sha256:` 的冒号要 encode）；
 *  - 同一张图一次下载只取一次（翻页会把同一批事件问好几遍）；
 *  - 单张失败不能让整批失败；
 *  - 用户取消后不再继续取；
 *  - 媒体的类型能从字节认出来（认错类型图就不显示）。
 *
 * Run: node --test src/lib/__tests__/archive-images.test.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sourceLoader } from './load-source.mjs';

const { attachmentReader, attachmentUrl, fetchArchiveImages, sniffImageMediaType } = sourceLoader()('archive-images');

const PNG = 'iVBORw0KGgoAAAANSUhEUgAA' + 'A'.repeat(32);
const JPEG = '/9j/4AAQSkZJRgABAQAAAQ' + 'A'.repeat(32);
const ID = 'sha256:' + 'a'.repeat(64);

/* ------------------------------------------------------------------- URL */

test('attachmentUrl 拼出宿主那条附件路由，并把 id 编码', () => {
  assert.equal(attachmentUrl('http://192.168.1.5:8790/', ID), 'http://192.168.1.5:8790/v1/attachments/' + encodeURIComponent(ID));
  // 尾巴上的斜杠不能变出双斜杠（Tailscale / 隧道地址常带）。
  assert.equal(attachmentUrl('https://x.test//', ID), 'https://x.test/v1/attachments/' + encodeURIComponent(ID));
  // 冒号一定要 encode：sha256:… 直接进路径有些反代会转成 404。
  assert.ok(attachmentUrl('https://x.test', ID).includes('sha256%3A'));
  assert.equal(attachmentUrl('', ID), '');
  assert.equal(attachmentUrl('https://x.test', '   '), '');
});

/* ------------------------------------------------------------------- 嗅探 */

test('sniffImageMediaType 从 base64 头部认出类型', () => {
  assert.equal(sniffImageMediaType(PNG), 'image/png');
  assert.equal(sniffImageMediaType(JPEG), 'image/jpeg');
  assert.equal(sniffImageMediaType('R0lGODlh' + 'A'.repeat(20)), 'image/gif');
  assert.equal(sniffImageMediaType('UklGR' + 'A'.repeat(30)), 'image/webp');
  assert.equal(sniffImageMediaType('AAAAAAAA'), undefined);
  assert.equal(sniffImageMediaType(''), undefined);
  assert.equal(sniffImageMediaType(null), undefined);
});

/* ------------------------------------------------------------------- 取图 */

test('attachmentReader 取到字节，带上 token 和嗅出来的类型', async () => {
  const seen = [];
  const read = attachmentReader({
    baseUrl: 'https://h.test',
    token: 'tok-1',
    transfer: async (url, headers) => {
      seen.push({ url, headers });
      return PNG;
    },
  });
  const stored = await read(ID);
  assert.equal(stored.data, PNG);
  assert.equal(stored.mediaType, 'image/png');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://h.test/v1/attachments/' + encodeURIComponent(ID));
  assert.deepEqual(seen[0].headers, { Authorization: 'Bearer tok-1' });

  // 空内容 = 没有这张图（不是空字符串进档案）。
  const empty = attachmentReader({ baseUrl: 'https://h.test', transfer: async () => '' });
  assert.equal(await empty(ID), null);
});

test('fetchArchiveImages 按 attachmentId 去重，同一张图只取一次', async () => {
  const calls = [];
  const read = async (id) => {
    calls.push(id);
    return { data: PNG, mediaType: 'image/png' };
  };
  const images = await fetchArchiveImages([ID, ID, '  ' + ID + '  '], read);
  assert.deepEqual(calls, [ID], '重复出现的 id 只问一次');
  assert.equal(Object.keys(images).length, 1);
  assert.equal(images[ID].data, PNG);
});

test('一次下载里复用一个 cache：第二次问同一批事件不重下', async () => {
  const calls = [];
  const read = async (id) => {
    calls.push(id);
    return { data: PNG, mediaType: 'image/png' };
  };
  const cache = new Map();
  const first = await fetchArchiveImages([ID], read, { cache });
  assert.equal(first[ID].data, PNG);
  // 快照翻页 / 重新算行的时候会再问一次：必须直接命中，不能再下一次。
  const second = await fetchArchiveImages([ID], read, { cache });
  assert.equal(second[ID].data, PNG);
  assert.deepEqual(calls, [ID]);
});

test('单张图取不到只让它没有字节，其它图照常', async () => {
  const bad = 'sha256:' + 'b'.repeat(64);
  const read = async (id) => {
    if (id === bad) throw new Error('网络断了');
    return { data: JPEG, mediaType: 'image/jpeg' };
  };
  const images = await fetchArchiveImages([bad, ID], read);
  assert.equal(images[bad], undefined, '失败的那张不进档案');
  assert.equal(images[ID].data, JPEG, '其它图不受影响');
  // reader 返回 null（404）同样只是跳过。
  const missing = await fetchArchiveImages([bad], async () => null);
  assert.deepEqual(missing, {});
});

test('取消后不再开始新的图（已经取到的留下）', async () => {
  const signal = { cancelled: false };
  const calls = [];
  const read = async (id) => {
    calls.push(id);
    signal.cancelled = true;
    return { data: PNG, mediaType: 'image/png' };
  };
  const ids = Array.from({ length: 8 }, (_, index) => 'sha256:' + String(index).repeat(64));
  const images = await fetchArchiveImages(ids, read, { signal, concurrency: 1 });
  assert.equal(calls.length, 1, '第一次之后就该停下');
  assert.equal(Object.keys(images).length, 1);

  const stopped = await fetchArchiveImages(ids, read, { signal: { cancelled: true } });
  assert.deepEqual(stopped, {});
});

test('并发有上限，且所有图最后都取到', async () => {
  let live = 0;
  let peak = 0;
  const read = async (id) => {
    live += 1;
    peak = Math.max(peak, live);
    await new Promise((resolve) => setTimeout(resolve, 5));
    live -= 1;
    return { data: PNG, mediaType: 'image/png' };
  };
  const ids = Array.from({ length: 9 }, (_, index) => 'sha256:' + String(index).repeat(64));
  const images = await fetchArchiveImages(ids, read, { concurrency: 3 });
  assert.equal(Object.keys(images).length, 9);
  assert.ok(peak <= 3, 'peak concurrency ' + peak);
  assert.ok(peak >= 2, '应该是真的并发（peak ' + peak + '）');
});
