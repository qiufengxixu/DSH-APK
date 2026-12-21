/**
 * secure-image.ts - 把电脑端的 `/v1/...` 图片经端到端加密取回来，落到 App 缓存
 * 目录，再交给 <Image> 显示（原生图片加载器不会解密）。
 *
 * 非电脑端地址（data:、第三方 https）原样返回，不碰。同一 URL 的下载只做一次。
 */
import { useEffect, useState } from 'react';

import { getSecureChannel, hostOriginsFor, isHostV1Url, splitHostUrl } from './secure-session';

const cache = new Map<string, Promise<string | null>>();

// 图片解密在 JS 线程上做（tweetnacl 是纯 JS）：同时只解两张，避免一屏图片
// 一起解密把界面卡住。
const MAX_CONCURRENT_DOWNLOADS = 2;
let activeDownloads = 0;
const waitingSlots: (() => void)[] = [];

function acquireSlot(): Promise<void> {
  if (activeDownloads < MAX_CONCURRENT_DOWNLOADS) {
    activeDownloads += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    waitingSlots.push(() => {
      activeDownloads += 1;
      resolve();
    });
  });
}

function releaseSlot(): void {
  const next = waitingSlots.shift();
  if (next !== undefined) {
    next();
    return;
  }
  activeDownloads -= 1;
}

function cacheName(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return 'img-' + hash.toString(16).padStart(8, '0') + '.bin';
}

/** Returns a local `file://` URI for an encrypted host image, or null on failure. */
export async function resolveSecureImage(uri: string): Promise<string | null> {
  const secure = getSecureChannel();
  if (secure === null) return null;
  if (!isHostV1Url(uri, secure.origins)) return null;
  const parts = splitHostUrl(uri, secure.origins);
  if (parts === null) return null;
  const hit = cache.get(uri);
  if (hit !== undefined) return hit;
  const task = (async () => {
    await acquireSlot();
    try {
      const { Directory, File, Paths } = await import('expo-file-system');
      const directory = new Directory(Paths.cache, 'secure-images');
      try {
        directory.create({ idempotent: true, intermediates: true });
      } catch {
        // Already exists on some platforms.
      }
      const target = new File(directory, cacheName(uri));
      const response = await secure.fetchBlob(parts.path, parts.query, undefined, undefined, parts.origin);
      if (!response.ok) return null;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length === 0) return null;
      if (target.exists) target.delete();
      await target.write(bytes);
      return target.uri;
    } catch {
      return null;
    } finally {
      releaseSlot();
    }
  })();
  cache.set(uri, task);
  const result = await task;
  if (result === null) cache.delete(uri);
  return result;
}

/**
 * The URI an <Image> should use: the original one for data:/remote images, a
 * decrypted cache file for host `/v1/...` images, and undefined while loading.
 */
export function useSecureImage(uri: string | undefined): string | undefined {
  const needsDecrypt = uri !== undefined && isHostV1Url(uri, hostOriginsFor());
  const [resolved, setResolved] = useState<{ uri: string; file: string } | undefined>(undefined);
  useEffect(() => {
    if (!needsDecrypt || uri === undefined) return;
    let alive = true;
    void resolveSecureImage(uri).then((fileUri) => {
      if (alive && fileUri !== null) setResolved({ uri, file: fileUri });
    });
    return () => {
      alive = false;
    };
  }, [needsDecrypt, uri]);
  if (uri === undefined) return undefined;
  if (!needsDecrypt) return uri;
  return resolved?.uri === uri ? resolved.file : undefined;
}
