/**
 * drafts.ts - composer drafts that survive leaving a conversation.
 *
 * The composer text used to live in component state only: backing out of a chat
 * (or the system reclaiming it) threw away whatever was typed. Drafts are now
 * written to AsyncStorage per session, restored when the screen opens, and
 * cleared the moment the message is sent. Force-quitting the app is the only
 * case that does not strictly need them, and even then the last write is there.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

const PREFIX = 'dshremote_draft_v1:';
const IMAGES_PREFIX = 'dshremote_draft_images_v1:';

/** Longest draft kept: a pasted novel is not worth a storage write. */
export const DRAFT_MAX_CHARS = 8000;

/** Storage key for one session (also the unit tests' handle on the shape). */
export function draftStorageKey(sessionId: string): string {
  return PREFIX + sessionId;
}

/** Keeps the head of an over-long draft; trims nothing else. */
export function capDraft(text: string, max = DRAFT_MAX_CHARS): string {
  const value = typeof text === 'string' ? text : '';
  if (value.length <= max) return value;
  return value.slice(0, Math.max(0, max));
}

/** The stored draft, or '' when there is none. Never throws. */
export async function loadDraft(sessionId: string | undefined | null): Promise<string> {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return '';
  try {
    const raw = await AsyncStorage.getItem(draftStorageKey(sessionId));
    return typeof raw === 'string' ? capDraft(raw) : '';
  } catch {
    return '';
  }
}

/** Writes a draft; an empty (or whitespace-only) one deletes the key. */
export async function saveDraft(sessionId: string | undefined | null, text: string): Promise<void> {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return;
  const value = capDraft(text);
  try {
    if (value.trim().length === 0) await AsyncStorage.removeItem(draftStorageKey(sessionId));
    else await AsyncStorage.setItem(draftStorageKey(sessionId), value);
  } catch {
    // A failed write must never block typing or sending.
  }
}

/** Forgets a draft (after a successful send). */
export async function clearDraft(sessionId: string | undefined | null): Promise<void> {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return;
  try {
    await AsyncStorage.removeItem(draftStorageKey(sessionId));
  } catch {
    // Ignore: the next save overwrites it anyway.
  }
}

/* ---------------------------------------------- 图片（草稿里的待发送附件） */

/** 一张草稿图片只要这几样：不给 host 的数据在发送时才读。 */
export interface DraftImage {
  id: string;
  name?: string;
  mediaType: string;
  uri: string;
}

/** 最多记住这么多张，别让草稿无限长。 */
export const DRAFT_IMAGE_LIMIT = 12;

export function draftImagesStorageKey(sessionId: string): string {
  return IMAGES_PREFIX + sessionId;
}

/** 只留能用的字段；文件已经不在的丢掉（系统清了缓存）。 */
export function normalizeDraftImages(value: unknown): DraftImage[] {
  if (!Array.isArray(value)) return [];
  const out: DraftImage[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue;
    const row = entry as Record<string, unknown>;
    const uri = typeof row.uri === 'string' ? row.uri : '';
    if (uri.length === 0) continue;
    out.push({
      id: typeof row.id === 'string' && row.id.length > 0 ? row.id : String(out.length),
      mediaType: typeof row.mediaType === 'string' && row.mediaType.length > 0 ? row.mediaType : 'image/jpeg',
      uri,
      ...(typeof row.name === 'string' && row.name.length > 0 ? { name: row.name } : {}),
    });
    if (out.length >= DRAFT_IMAGE_LIMIT) break;
  }
  return out;
}

/** 读回草稿里的图片；文件是否还在由 `lib/draft-images.ts` 过滤（这里不碰文件系统）。 */
export async function loadDraftImages(sessionId: string | undefined | null): Promise<DraftImage[]> {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return [];
  try {
    const raw = await AsyncStorage.getItem(draftImagesStorageKey(sessionId));
    if (raw === null) return [];
    // 文件是否还在由 draft-images 那边过滤（drafts 不依赖 expo-file-system，便于 node 测试）。
    return normalizeDraftImages(JSON.parse(raw));
  } catch {
    return [];
  }
}

/** 保存（或清空）草稿里的图片清单。 */
export async function saveDraftImages(
  sessionId: string | undefined | null,
  images: readonly (Omit<DraftImage, 'uri'> & { uri?: string })[],
): Promise<void> {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return;
  const rows = normalizeDraftImages(images);
  try {
    if (rows.length === 0) await AsyncStorage.removeItem(draftImagesStorageKey(sessionId));
    else await AsyncStorage.setItem(draftImagesStorageKey(sessionId), JSON.stringify(rows));
  } catch {
    // 写不进去不影响发送。
  }
}

/** 发送成功后清掉图片清单（文件由 Composer 删除）。 */
export async function clearDraftImages(sessionId: string | undefined | null): Promise<void> {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return;
  try {
    await AsyncStorage.removeItem(draftImagesStorageKey(sessionId));
  } catch {
    // Ignore.
  }
}

/**
 * 所有还有草稿的会话 id（列表页用来标「草稿」）。
 *
 * 文字草稿和图片草稿分别存两个键，任一存在就算有草稿。读不出来就当没有。
 */
export async function listDraftSessionIds(): Promise<string[]> {
  try {
    const keys = await AsyncStorage.getAllKeys();
    const ids = new Set<string>();
    for (const key of keys) {
      if (typeof key !== 'string') continue;
      if (key.startsWith(PREFIX)) ids.add(key.slice(PREFIX.length));
      else if (key.startsWith(IMAGES_PREFIX)) ids.add(key.slice(IMAGES_PREFIX.length));
    }
    return [...ids].filter((id) => id.length > 0);
  } catch {
    return [];
  }
}

/**
 * 所有草稿还在引用的图片 uri（启动清扫用：不在这张表里的文件都可以删）。
 *
 * 读不出来就返回空表 —— 调用方据此会清掉整个目录，所以这里出错时宁可返回
 * 「全部键都读不到」的保守结果？不行：那样会误删。所以单独返回 null 表示未知。
 */
export async function listReferencedDraftImageUris(): Promise<string[] | null> {
  try {
    const keys = await AsyncStorage.getAllKeys();
    const uris: string[] = [];
    for (const key of keys) {
      if (typeof key !== 'string' || !key.startsWith(IMAGES_PREFIX)) continue;
      const raw = await AsyncStorage.getItem(key);
      if (raw === null) continue;
      try {
        for (const image of normalizeDraftImages(JSON.parse(raw))) uris.push(image.uri);
      } catch {
        // 坏掉的一条草稿：不贡献引用，它的文件会在清扫里被删（正是我们要的）。
      }
    }
    return uris;
  } catch {
    return null;
  }
}
