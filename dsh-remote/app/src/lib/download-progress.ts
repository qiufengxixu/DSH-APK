/**
 * download-progress.ts - the one save that is currently running.
 *
 * Pure state (no React, no IO): the save hook starts a download, feeds it byte
 * fractions, and always finishes it in a `finally`, which is what hides the
 * progress card. `cancel` is only a callback the caller registered, so this
 * module never touches the filesystem.
 */

import type { DownloadRoute } from './download-route';
import type { SaveStage } from './downloads';

export interface ActiveDownload {
  /** Monotonic id: a newer save replaces the previous one. */
  id: number;
  name: string;
  /** 0–1 while the bytes move. */
  fraction: number;
  /** Bytes per second, once two samples span enough time to mean something. */
  bytesPerSecond?: number;
  /** Workspace path a preview can open, when the save came from one. */
  path?: string;
  /** 这条下载走的是哪种连接：局域网 / Tailscale / 公网（宿主文件才有）。 */
  route?: DownloadRoute;
  /** 具体名字：局域网 / Tailscale / 樱花 frp / Cloudflare 隧道 / 公网。 */
  routeLabel?: string;
  /** `write` once the transfer is over and the folder copy is running. */
  stage?: SaveStage;
}

/** One byte counter reading, used to derive the transfer rate. */
export interface DownloadSample {
  at: number;
  bytes: number;
}

/** A shorter span than this cannot tell a fast link from a slow one. */
export const SPEED_MIN_SPAN_MS = 400;
/** …but the very first second is reported from much shorter steps, so it shows up at once. */
export const SPEED_FRESH_MIN_SPAN_MS = 100;
/** Readings are averaged over a full second: a per-callback rate is unreadable. */
export const SPEED_WINDOW_MS = 1000;
/** The number on the card is redrawn at most this often, whatever the callbacks do. */
export const SPEED_REFRESH_MS = 300;
/** …but while the first second is filling, it follows the bytes closely. */
export const SPEED_FRESH_REFRESH_MS = 120;

/**
 * Bytes per second across the readings in `samples` (oldest first).
 *
 * Two phases, because a download's first second is the one people watch:
 * - until a full window is buffered, the newest pair of readings is reported as
 *   it is — live, no averaging;
 * - afterwards the whole window is averaged, which is what stops the number from
 *   flickering once bytes are flowing steadily.
 *
 * Pure so the card's number can be tested without a download.
 */
export function measureSpeed(samples: readonly DownloadSample[]): number | undefined {
  if (samples.length < 2) return undefined;
  const first = samples[0];
  const last = samples[samples.length - 1];
  const span = last.at - first.at;
  if (span < SPEED_WINDOW_MS) {
    const previous = samples[samples.length - 2];
    const step = last.at - previous.at;
    // 400 ms was too coarse for the start of a download: the first rate only
    // appeared after the card had already been showing "no speed" for a while.
    if (!(step >= SPEED_FRESH_MIN_SPAN_MS)) return undefined;
    const instant = last.bytes - previous.bytes;
    return Number.isFinite(instant) && instant >= 0 ? (instant / step) * 1000 : undefined;
  }
  const delta = last.bytes - first.bytes;
  if (!Number.isFinite(delta) || delta < 0) return undefined;
  return (delta / span) * 1000;
}

/** True while the sample window is still filling: the rate is live there. */
export function speedIsFresh(samples: readonly DownloadSample[]): boolean {
  if (samples.length < 2) return false;
  return samples[samples.length - 1].at - samples[0].at < SPEED_WINDOW_MS;
}

type Listener = () => void;

let active: ActiveDownload | null = null;
let cancel: { id: number; abort: () => void } | null = null;
let sequence = 0;
let samples: DownloadSample[] = [];
let speed: number | undefined;
/** Last rate pushed to the card, and when — the card updates a few times a second. */
let shownSpeed: number | undefined;
let speedShownAt = 0;
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** The running save, or null when the card should be hidden. */
export function getActiveDownload(): ActiveDownload | null {
  return active;
}

export function subscribeDownload(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Shows the card for a new save and returns its id. `onCancel` is invoked by
 * the card's 取消 action (and never by tapping the card itself).
 */
export function startDownload(input: {
  name: string;
  path?: string;
  route?: DownloadRoute;
  onCancel?: () => void;
}): number {
  sequence += 1;
  const id = sequence;
  samples = [];
  speed = undefined;
  active = {
    id,
    name: input.name,
    fraction: 0,
    ...(input.path ? { path: input.path } : {}),
    ...(input.route ? { route: input.route } : {}),
  };
  cancel = input.onCancel ? { id, abort: input.onCancel } : null;
  emit();
  return id;
}

/**
 * Updates the running save; a stale id (a newer save) is ignored.
 *
 * `bytes` is optional: a route that cannot report byte counters still moves the
 * bar, it just shows no rate.
 */
export function updateDownloadProgress(
  id: number,
  fraction: number,
  bytes?: { written: number; total?: number },
  now: number = Date.now(),
): void {
  if (!active || active.id !== id) return;
  const clamped = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : active.fraction;
  // A bar that jumps backwards reads as "it started over": the copy into the
  // chosen folder used to reset it to 0, and a progress event whose total is
  // unknown (-1) still does. Keep the highest value reached — a transfer that
  // genuinely restarts (server ignored Range) simply holds the bar until it
  // catches up, which is far less confusing than a second run.
  const next = Math.max(active.fraction, clamped);

  let nextSpeed = speed;
  if (bytes !== undefined && Number.isFinite(bytes.written) && bytes.written >= 0) {
    samples.push({ at: now, bytes: bytes.written });
    // Two readings are always kept so a slow callback rate still measures.
    while (samples.length > 2 && now - samples[0].at > SPEED_WINDOW_MS) samples.shift();
    const measured = measureSpeed(samples);
    if (measured !== undefined) {
      // In the first second the reading is already an instant one, so smoothing
      // would only add lag; after that the window average is smoothed further.
      nextSpeed = speedIsFresh(samples) || speed === undefined ? measured : speed * 0.8 + measured * 0.2;
    }
  }

  // The bar follows every tick; the *number* changes at most every
  // SPEED_REFRESH_MS, so it reads as "about 40 MB/s" instead of flickering.
  const refresh = speedIsFresh(samples) ? SPEED_FRESH_REFRESH_MS : SPEED_REFRESH_MS;
  const rateDue = nextSpeed !== undefined && (now - speedShownAt >= refresh || next >= 1);
  if (rateDue) {
    shownSpeed = nextSpeed;
    speedShownAt = now;
  }
  speed = nextSpeed;
  const displayed = rateDue ? shownSpeed : active.bytesPerSecond;
  if (next === active.fraction && displayed === active.bytesPerSecond) return;
  active = {
    ...active,
    fraction: next,
    ...(displayed !== undefined ? { bytesPerSecond: displayed } : {}),
  };
  emit();
}

/**
 * Marks the hand-over from the transfer to the folder copy.
 *
 * The bar keeps moving (the copy owns its tail), but the card stops showing a
 * transfer rate that no longer describes what the phone is doing.
 */
export function setDownloadStage(id: number, stage: SaveStage): void {
  if (!active || active.id !== id || active.stage === stage) return;
  active = { ...active, stage };
  emit();
}

/** Hides the card (success, failure or cancel) — always safe to call. */
export function finishDownload(id: number): void {
  if (cancel?.id === id) cancel = null;
  if (!active || active.id !== id) return;
  active = null;
  emit();
}

/** Aborts the running save; a no-op when nothing is saving. */
export function cancelActiveDownload(): void {
  cancel?.abort();
}
