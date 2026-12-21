/**
 * archive-images.ts - 离线档案里的图片字节：把「消息里看得见的图」从宿主取回来。
 *
 * 0.4.80 起档案只存看得见的东西，但图片那时只留了一个附件引用（`sha256:…`），断网
 * 打开档案看到的是「图片暂不可用」。这个文件补上那一步：`GET /v1/attachments/:id`
 * 的字节取下来交给 archive-format.ts 内联成 base64。
 *
 * 为什么单独一个文件：
 * - archive-format.ts 必须保持纯函数（`node --test` 直测），碰网络的代码不能进去；
 * - 取字节要用原生下载（expo-file-system），node 里跑不了，所以把「怎么取」做成一参数
 *   （`AttachmentTransfer`）注入，逻辑本身仍然可测。
 *
 * **字节落在哪儿**（别和「保存到手机」混起来；两者只是用了同一个原生下载接口）：
 * 下载目标一律是 `Paths.cache/archive-images/` 里的**临时文件**，读完 base64 立刻删；
 * 真正的字节进对话的离线档案（`Paths.document/archives/<sessionId>.jsonl`，和档案同一份
 * 上限）。所以它**不进**用户在设置里选的「下载位置」、不进分享面板、不写下载历史、
 * 不弹保存进度条、也不出现在「已下载」列表里。
 *
 * 四条规则：
 * 1. **只取看得见的图**：取哪些 id 由 `archiveImageIds()` 决定（正文里的 image 块）。
 *    工具输出里的截图、思考里的图不进档案，也就不在这里。
 * 2. **一次下载一张图只取一次**：`fetchArchiveImages()` 按 attachmentId 去重，并把结果
 *    留在调用方给的 `cache` 里。快照翻页会对同一批事件问好几次，第二次起直接命中。
 * 3. **单张失败不算失败**：404 / 超时 / 半路断掉只让那一张没字节（界面上照旧显示
 *    「图片暂不可用」），绝不能让整份档案下载失败。
 * 4. **字节不搬进 JS 堆**：下载与 base64 都在原生侧做，临时文件读完就删。
 */

import type { ArchiveImageData } from './archive-format.ts';
import { getKnownHostOrigins, getSecureChannel, isHostV1Url, splitHostUrl } from './secure-session';

/** 插件侧的附件路由（协议 3.8）。 */
export const ATTACHMENT_PATH = '/v1/attachments/';

/** 同时取几张：3 张够填满一条链路，又不至于把手机网络挤爆。 */
export const IMAGE_CONCURRENCY = 3;

/** 临时文件放在哪儿：cache 目录下的独立子目录，读完即删。 */
export const IMAGE_CACHE_DIR = 'archive-images';

/** 从 base64 头部认图片类型。认不出来就返回 undefined（渲染时按 jpeg 兜底）。 */
export function sniffImageMediaType(data: string | null | undefined): string | undefined {
  const head = typeof data === 'string' ? data.slice(0, 32) : '';
  if (head.startsWith('iVBORw0KGgo')) return 'image/png';
  if (head.startsWith('/9j/')) return 'image/jpeg';
  if (head.startsWith('R0lGOD')) return 'image/gif';
  if (head.startsWith('UklGR')) return 'image/webp';
  return undefined;
}

/**
 * 附件 URL。和 `components/chat/user-message-row.tsx` 里拼的一模一样：`sha256:…` 这个
 * 冒号必须 encode，否则宿主的 `/^\/v1\/attachments\/([^/]+)$/` 也能收，但反向代理不一定。
 */
export function attachmentUrl(baseUrl: string | null | undefined, attachmentId: string): string {
  const base = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : '';
  const id = typeof attachmentId === 'string' ? attachmentId.trim() : '';
  if (base.length === 0 || id.length === 0) return '';
  return base + ATTACHMENT_PATH + encodeURIComponent(id);
}

/** 取一张图的字节 -> 裸 base64；空串表示「没有内容」。实现见下方两种。 */
export type AttachmentTransfer = (url: string, headers: Record<string, string>) => Promise<string>;

/** 取一张图：成功给 `{data}`，失败/没有这张图给 null（调用方要能继续）。 */
export type AttachmentReader = (attachmentId: string) => Promise<ArchiveImageData | null>;

export interface AttachmentReaderOptions {
  baseUrl: string;
  token?: string | null;
  /** 注入取字节的实现（测试用）。默认走 expo-file-system 的原生下载。 */
  transfer?: AttachmentTransfer;
}

/**
 * 真实取字节：下载到 **cache 临时文件** 再 `base64()`，然后把临时文件删掉。
 *
 * 只借用「保存到手机」那条已经验证过的原生接口（`downloadFileAsync` + `file.base64()`），
 * 不共用它的目的地和界面：这里的目标是 `Paths.cache/archive-images/`（App 私有、系统可清），
 * 永远不会写进用户在设置里选的下载文件夹。
 *
 * 为什么不 `fetch()` + `arrayBuffer()`：那要把几 MB 的字节串搬进 JS 堆再自己编码，
 * 一张 3 MB 的截图就能让主线程卡一下。临时文件一定删（成功失败都删）。
 */
async function transferThroughCache(url: string, headers: Record<string, string>): Promise<string> {
  const { Directory, File, Paths } = await import('expo-file-system');
  const directory = new Directory(Paths.cache, IMAGE_CACHE_DIR);
  try {
    directory.create({ idempotent: true, intermediates: true });
  } catch {
    // 目录已存在时有些平台会抛：交给下面的写操作报错。
  }
  const target = new File(directory, 'att-' + hashName(url) + '.bin');
  try {
    try {
      if (target.exists) target.delete();
    } catch {
      // 删不掉也会被 idempotent 下载覆盖。
    }
    const secure = getSecureChannel();
    const origins = secure !== null ? secure.origins : getKnownHostOrigins();
    const hostUrl = isHostV1Url(url, origins);
    if (hostUrl && secure === null) return '';
    const parts = hostUrl && secure !== null ? splitHostUrl(url, origins) : null;
    if (parts !== null) {
      // 端到端加密通道：先解密到内存，再写临时文件（原生下载器解不了密）。
      const response = await secure!.fetchBlob(parts.path, parts.query, undefined, undefined, parts.origin);
      if (!response.ok) return '';
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length === 0) return '';
      await target.write(bytes);
    } else {
      await File.downloadFileAsync(url, target, { headers, idempotent: true });
    }
    const size = target.size;
    if (typeof size === 'number' && Number.isFinite(size) && size <= 0) return '';
    return await target.base64();
  } finally {
    try {
      if (target.exists) target.delete();
    } catch {
      // 临时文件删不掉不影响档案：下次同名会覆盖。
    }
  }
}

/** 稳定的临时文件名（同一张图重复取时落到同一个文件，覆盖而不是堆积）。 */
function hashName(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** 造一个 reader：同一个 baseUrl/token 反复用，每张图现拼 URL。 */
export function attachmentReader(options: AttachmentReaderOptions): AttachmentReader {
  const transfer = options.transfer ?? transferThroughCache;
  const headers: Record<string, string> = options.token ? { Authorization: 'Bearer ' + options.token } : {};
  return async (attachmentId: string) => {
    const url = attachmentUrl(options.baseUrl, attachmentId);
    if (url.length === 0) return null;
    const data = await transfer(url, headers);
    if (typeof data !== 'string' || data.length === 0) return null;
    const mediaType = sniffImageMediaType(data);
    return { data, ...(mediaType === undefined ? {} : { mediaType }) };
  };
}

export interface FetchArchiveImagesOptions {
  /** 同时取几张，默认 3。 */
  concurrency?: number;
  /** 用户取消（对象身份不变，调用方直接改 .cancelled）。 */
  signal?: { cancelled: boolean };
  /** 这一次下载已经取到的图；命中就不重下，取到的也写回去。 */
  cache?: Map<string, ArchiveImageData>;
  /** 每取完一张报一次（进度条用；不做任何状态更新）。 */
  onImage?: (progress: { done: number; total: number }) => void;
}

/**
 * 取一批图片的字节，返回 `attachmentId -> {data}`。
 *
 * 去重、限并发、单张容错、可取消。已经在 `cache` 里的 id 直接算结果，不会再问 reader
 * —— 这就是「同一次下载里同一张图只取一次」。
 */
export async function fetchArchiveImages(
  ids: readonly string[] | null | undefined,
  read: AttachmentReader,
  options: FetchArchiveImagesOptions = {},
): Promise<Record<string, ArchiveImageData>> {
  const cache = options.cache;
  const result: Record<string, ArchiveImageData> = {};
  const pending: string[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(ids) ? ids : []) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    const hit = cache?.get(id);
    if (hit !== undefined && typeof hit.data === 'string' && hit.data.length > 0) {
      result[id] = hit;
      continue;
    }
    pending.push(id);
  }
  if (pending.length === 0) return result;

  const requested = Math.round(options.concurrency ?? IMAGE_CONCURRENCY);
  const concurrency = Math.max(1, Math.min(8, Number.isFinite(requested) && requested > 0 ? requested : IMAGE_CONCURRENCY));
  let cursor = 0;
  let done = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      if (options.signal?.cancelled) return;
      const index = cursor;
      cursor += 1;
      const id = pending[index];
      if (id === undefined) return;
      try {
        const stored = await read(id);
        if (stored !== null && typeof stored.data === 'string' && stored.data.length > 0) {
          const entry: ArchiveImageData = {
            data: stored.data,
            ...(typeof stored.mediaType === 'string' && stored.mediaType.length > 0 ? { mediaType: stored.mediaType } : {}),
          };
          result[id] = entry;
          cache?.set(id, entry);
        }
      } catch {
        // 单张失败就那样：档案里这张图还是只有引用，界面显示「图片暂不可用」。
      }
      done += 1;
      options.onImage?.({ done, total: pending.length });
    }
  };
  const workers: Promise<void>[] = [];
  for (let index = 0; index < Math.min(concurrency, pending.length); index += 1) workers.push(worker());
  await Promise.all(workers);
  return result;
}
