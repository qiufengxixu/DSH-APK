/**
 * draft-images.ts - 把输入框里待发送的图片存到「文档目录」，让草稿也能带上图片。
 *
 * 图片选择器给的 uri 在缓存目录（ImagePicker/…），系统清缓存或重启后可能就没了；
 * 草稿要跨重启保留，所以选完就复制到 `Paths.document/drafts/`，草稿里只记这个稳定路径。
 * 发送成功或从输入框移除时把文件删掉，不留垃圾。
 */
import { Directory, File, Paths } from 'expo-file-system';

import type { PromptImage } from './types';

const DIR = 'drafts';

function draftsDir(): Directory {
  const directory = new Directory(Paths.document, DIR);
  try {
    directory.create({ idempotent: true, intermediates: true });
  } catch {
    // 已存在或暂时建不了；后面的复制会失败并退回原 uri。
  }
  return directory;
}

function safeName(name: string | undefined, id: string): string {
  const base = (name ?? 'image.jpg').replace(/[^A-Za-z0-9._-]/g, '_').slice(-40) || 'image.jpg';
  return id.replace(/[^A-Za-z0-9._-]/g, '_') + '-' + base;
}

/** 我们自己的草稿目录（uri 结尾带 `/`）。 */
function draftsDirUri(): string {
  return new Directory(Paths.document, DIR).uri.replace(/\/+$/, '') + '/';
}

/**
 * 这个 uri 是不是**我们复制的副本**（只有这种才允许删）。
 *
 * 必须严格比对目录前缀：用户相册里的原图（`content://…`、`file:///…/DCIM/…`、
 * 甚至路径里恰好带 `drafts` 的）一律不算 —— 删草稿绝不能动源文件
 * （用户 2026-12-05 明确要求）。
 */
export function isDraftImageUri(uri: string | undefined): boolean {
  if (typeof uri !== 'string' || uri.length === 0) return false;
  try {
    return uri.startsWith(draftsDirUri());
  } catch {
    return false;
  }
}

/**
 * 把选中的图片复制进文档目录，返回新的 uri。
 *
 * 失败（空间不足、没有权限）就退回原 uri —— 草稿可能因此在重启后少一张图，
 * 但绝不会因为复制失败而让「选图」本身报错。
 */
export async function storeDraftImage(image: PromptImage): Promise<PromptImage> {
  if (!image.uri || isDraftImageUri(image.uri)) return image;
  try {
    const directory = draftsDir();
    const target = new File(directory, safeName(image.name, image.id));
    const source = new File(image.uri);
    if (!source.exists) return image;
    if (!target.exists) await source.copy(target);
    return { ...image, uri: target.uri };
  } catch {
    return image;
  }
}

/** 删除一张草稿图片的文件（只删我们自己目录里的）。 */
export function discardDraftImage(uri: string | undefined): void {
  if (!isDraftImageUri(uri)) return;
  try {
    const file = new File(uri as string);
    if (file.exists) file.delete();
  } catch {
    // 删不掉不影响使用：下次清理还会遇到它。
  }
}

/** 批量删除。 */
export function discardDraftImages(images: readonly PromptImage[]): void {
  for (const image of images) discardDraftImage(image.uri);
}

/** 读回草稿时用：丢掉文件已经不在了的（系统清过缓存 / 用户删过）。 */
export function keepExistingDraftImages<T extends { uri?: string }>(images: readonly T[]): T[] {
  return images.filter((image) => {
    if (!image.uri) return false;
    try {
      return new File(image.uri).exists;
    } catch {
      return false;
    }
  });
}

/**
 * 启动清扫：删掉草稿目录里没有被任何草稿引用的图片。
 *
 * 发送成功、手动移除、以及「草稿因为换会话被丢下」都会漏掉一些文件；
 * 每次启动扫一遍，保证文件不会越攒越多（用户 2026-12-05 要求确认不会残留）。
 */
export function pruneOrphanDraftImages(referenced: readonly string[]): number {
  const keep = new Set(referenced);
  let removed = 0;
  try {
    const directory = draftsDir();
    for (const entry of directory.list()) {
      if (!(entry instanceof File)) continue;
      if (keep.has(entry.uri)) continue;
      try {
        entry.delete();
        removed += 1;
      } catch {
        // 删不掉就留着，下次再试。
      }
    }
  } catch {
    // 目录读不出来就算了，绝不能因为清理失败影响启动。
  }
  return removed;
}
