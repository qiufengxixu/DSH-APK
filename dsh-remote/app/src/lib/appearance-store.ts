/**
 * appearance-store.ts - 「外观」 state: wallpaper + frost + see-through blocks +
 * accent colour.
 *
 * Everything lives in one AsyncStorage record and one zustand store, and the
 * theme-related values are pushed into uniwind's CSS variables so every existing
 * `bg-surface` / `bg-primary` / `text-foreground` follows without touching the
 * components. The wallpaper is copied out of the picker's cache into the app's
 * document directory: the picker URI points into the cache and would vanish the
 * next time Android reclaims space. The gallery original is never touched — the
 * app only ever deletes its own two copies (current + 上一张).
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Directory, File, Paths } from 'expo-file-system';
import { Image } from 'react-native';
import { Uniwind } from 'uniwind';
import { create } from 'zustand';

import {
  APPEARANCE_STORAGE_KEY,
  DEFAULT_APPEARANCE,
  accentVariables,
  clampUnit,
  clampZoom,
  cropFor,
  normalizeAppearance,
  surfaceColorFor,
  textVariablesFor,
  withHistory,
  withoutHistory,
  type AppearanceSettings,
} from './appearance';

/** Folder under the app's document directory that holds the wallpaper. */
const WALLPAPER_FOLDER = 'appearance';
/**
 * Prefix of a stored wallpaper. Each picture gets a unique name (`wp-<stamp>.jpg`)
 * so replacing one produces a new URI — see saveWallpaper for why that matters.
 */
const WALLPAPER_PREFIX = 'wp-';

export type AppearanceState = AppearanceSettings;

export const useAppearance = create<AppearanceState>(() => ({ ...DEFAULT_APPEARANCE }));

/* --------------------------------------------------------- theme variables */

/**
 * Writes the accent, the surface alpha and the text contrast into uniwind for
 * both themes.
 *
 * `updateCSSVariables` merges into the per-theme variable table, so calling it
 * again later (theme switch, re-hydration) simply overwrites the entries.
 */
export function applyTheme(): void {
  const { primary, surfaceOpacity, strongText, backgroundEnabled } = useAppearance.getState();
  // With the 背景开关 off the app has to look exactly like it did before any of
  // this existed: solid surfaces and normal text. The stored values stay put.
  const effectiveOpacity = backgroundEnabled ? surfaceOpacity : 100;
  const effectiveStrong = backgroundEnabled ? strongText : false;
  for (const dark of [false, true]) {
    const theme = dark ? 'dark' : 'light';
    try {
      Uniwind.updateCSSVariables(theme, {
        ...accentVariables(primary, dark),
        '--color-surface': surfaceColorFor(effectiveOpacity, dark),
        ...textVariablesFor(effectiveStrong, dark),
      });
    } catch {
      // A theme the runtime does not know about must not crash the app.
    }
  }
}

// Any change to a themed value repaints immediately: the store is the only writer.
useAppearance.subscribe((next, previous) => {
  if (
    next.primary !== previous.primary ||
    next.surfaceOpacity !== previous.surfaceOpacity ||
    next.strongText !== previous.strongText ||
    next.backgroundEnabled !== previous.backgroundEnabled
  ) {
    applyTheme();
  }
});

/* ------------------------------------------------------------- persistence */

async function persist(settings: AppearanceSettings): Promise<void> {
  const record: Record<string, unknown> = {
    aspect: settings.aspect,
    focusX: settings.focusX,
    focusY: settings.focusY,
    zoom: settings.zoom,
    crops: settings.crops,
    blur: settings.blur,
    scrim: settings.scrim,
    surfaceOpacity: settings.surfaceOpacity,
    strongText: settings.strongText,
  };
  record.backgroundEnabled = settings.backgroundEnabled;
  if (settings.wallpaper) record.wallpaper = settings.wallpaper;
  if (settings.history.length > 0) record.history = settings.history;
  if (settings.primary) record.primary = settings.primary;
  try {
    await AsyncStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // A failed write must never block the settings screen.
  }
}

/**
 * Live values while a slider moves: repaints, writes nothing.
 *
 * The release calls `updateAppearance`, which is what reaches disk, so a drag
 * never causes one storage write per pixel.
 */
export function previewAppearance(patch: Partial<AppearanceSettings>): void {
  useAppearance.setState(patch);
}

/** Applies a patch, normalises it and writes it back; resolves when stored. */
export async function updateAppearance(patch: Partial<AppearanceSettings>): Promise<void> {
  const next = normalizeAppearance({ ...useAppearance.getState(), ...patch });
  useAppearance.setState(next);
  await persist(next);
}

let hydration: Promise<void> | undefined;

/**
 * Reads the stored settings once (call from the root layout).
 *
 * A wallpaper whose file disappeared (cleared data, an uninstalled reinstall)
 * falls back to the plain background instead of showing a broken Image.
 */
export function hydrateAppearance(): Promise<void> {
  hydration ??= hydrate();
  return hydration;
}

async function hydrate(): Promise<void> {
  let stored: unknown;
  try {
    const raw = await AsyncStorage.getItem(APPEARANCE_STORAGE_KEY);
    stored = raw ? JSON.parse(raw) : undefined;
  } catch {
    stored = undefined;
  }
  const settings = normalizeAppearance(stored);
  const wallpaper = settings.wallpaper && fileExists(settings.wallpaper) ? settings.wallpaper : undefined;
  // Drop history entries whose file is gone (cleared data, a deleted folder).
  const history = settings.history.filter((entry) => fileExists(entry));
  // …and forget the framing of pictures that are no longer around.
  const kept = new Set([wallpaper, ...history].filter((uri): uri is string => typeof uri === 'string'));
  const crops = Object.fromEntries(Object.entries(settings.crops).filter(([uri]) => kept.has(uri)));
  useAppearance.setState({ ...settings, wallpaper, history, crops });
  // Anything the settings no longer point at (a 0.3.83 fixed-name file, a picture
  // replaced while the app was killed) is dead weight: drop it here once.
  pruneWallpapers(wallpaperFolder(false), [wallpaper, ...history]);
  applyTheme();
}

/* ---------------------------------------------------------------- wallpaper */

function fileExists(uri: string): boolean {
  try {
    return new File(uri).exists;
  } catch {
    return false;
  }
}

function wallpaperFolder(create: boolean): Directory {
  const folder = new Directory(Paths.document, WALLPAPER_FOLDER);
  if (create) {
    try {
      folder.create({ idempotent: true, intermediates: true });
    } catch {
      // Already there, or unreadable: the copy below reports the real problem.
    }
  }
  return folder;
}

function file(folder: Directory, name: string): File {
  return new File(folder, name);
}

function deleteQuietly(target: File | undefined): void {
  if (!target) return;
  try {
    if (target.exists) target.delete();
  } catch {
    // A leftover file is harmless: the same name is overwritten next time.
  }
}

/** Width / height of a picture, or 0 when the runtime will not tell us. */
function measure(uri: string): Promise<number> {
  return new Promise((resolve) => {
    try {
      Image.getSize(
        uri,
        (width, height) => resolve(width > 0 && height > 0 ? width / height : 0),
        () => resolve(0),
      );
    } catch {
      resolve(0);
    }
  });
}

/**
 * Copies a picked image into the app directory and makes it the wallpaper.
 *
 * Every picture gets its **own file name**. That is not tidiness: writing over a
 * fixed `background.jpg` meant the new URI was byte-identical to the old one, so
 * React saw no change and Fresco answered with the bitmap it already had cached —
 * 换一张 looked like it did nothing (0.3.77–0.3.83).
 *
 * The picture that was in use joins 用过的背景; the gallery original is untouched,
 * because the bytes were copied, not moved.
 */
export async function saveWallpaper(sourceUri: string, width?: number, height?: number): Promise<void> {
  if (!sourceUri) throw new Error('没有读到这张图片，请换一张。');
  const folder = wallpaperFolder(true);
  const leaving = useAppearance.getState();
  const name = WALLPAPER_PREFIX + Date.now().toString(36) + '.jpg';
  const target = file(folder, name);
  await new File(sourceUri).copy(target, { overwrite: true });
  const history = withHistory(leaving.history, leaving.wallpaper);
  pruneWallpapers(folder, [target.uri, ...history]);
  const aspect = width && height && width > 0 && height > 0 ? width / height : await measure(target.uri);
  await updateAppearance({
    wallpaper: target.uri,
    backgroundEnabled: true,
    history,
    aspect,
    // A new picture starts centred: the old crop may point at nothing.
    focusX: 0.5,
    focusY: 0.5,
    zoom: 1,
    crops: { ...leaving.crops, [target.uri]: { x: 0.5, y: 0.5, zoom: 1 } },
  });
}

/** Switches to a picture from 用过的背景 (tap on a thumbnail). */
export async function selectWallpaper(uri: string): Promise<void> {
  const { wallpaper, history, focusX, focusY, zoom, crops } = useAppearance.getState();
  if (uri === wallpaper) return;
  if (!fileExists(uri)) {
    await updateAppearance({ history: withoutHistory(history, uri) });
    return;
  }
  const aspect = await measure(uri);
  // The framing this picture had last time, so returning to it is not a re-crop.
  const remembered = cropFor(crops, uri);
  await updateAppearance({
    wallpaper: uri,
    backgroundEnabled: true,
    history: withHistory(history, wallpaper),
    aspect,
    focusX: remembered.x,
    focusY: remembered.y,
    zoom: remembered.zoom,
    // …and the picture we are leaving keeps its own.
    crops: wallpaper ? { ...crops, [wallpaper]: { x: focusX, y: focusY, zoom } } : crops,
  });
}

/**
 * Live framing while a finger is down: repaints, writes nothing.
 *
 * The crop window calls this on every move so the wallpaper behind the settings
 * page follows the finger; the release calls `setWallpaperCrop`, which is what
 * reaches disk and the per-picture memory.
 */
export function previewWallpaperCrop(crop: { x: number; y: number; zoom: number }): void {
  useAppearance.setState({
    focusX: clampUnit(crop.x, 0.5),
    focusY: clampUnit(crop.y, 0.5),
    zoom: clampZoom(crop.zoom),
  });
}

/**
 * Records the framing of the picture in use.
 *
 * Written both to the live fields (what the backdrop draws) and to the per-picture
 * map, so switching away and back gives the same window instead of a re-crop.
 */
export async function setWallpaperCrop(crop: { x: number; y: number; zoom: number }): Promise<void> {
  const { wallpaper, crops } = useAppearance.getState();
  const next = {
    x: clampUnit(crop.x, 0.5),
    y: clampUnit(crop.y, 0.5),
    zoom: clampZoom(crop.zoom),
  };
  await updateAppearance({
    focusX: next.x,
    focusY: next.y,
    zoom: next.zoom,
    crops: wallpaper ? { ...crops, [wallpaper]: next } : crops,
  });
}

/** Deletes one picture from 用过的背景 (long-press → ×). The one in use stays. */
export async function deleteWallpaperFromHistory(uri: string): Promise<void> {
  const { wallpaper, history, crops } = useAppearance.getState();
  if (uri === wallpaper) return;
  deleteQuietly(new File(uri));
  const remaining = { ...crops };
  delete remaining[uri];
  await updateAppearance({ history: withoutHistory(history, uri), crops: remaining });
}

/** Removes the wallpaper in use and returns to the plain themed background. */
export async function clearWallpaper(): Promise<void> {
  const { wallpaper, crops } = useAppearance.getState();
  if (wallpaper) deleteQuietly(new File(wallpaper));
  const remaining = { ...crops };
  if (wallpaper) delete remaining[wallpaper];
  await updateAppearance({ wallpaper: undefined, focusX: 0.5, focusY: 0.5, zoom: 1, crops: remaining });
}

/** Deletes every wallpaper file that is not in `keep`. */
function pruneWallpapers(folder: Directory, keep: (string | undefined)[]): void {
  const keepNames = new Set(
    keep
      .filter((uri): uri is string => typeof uri === 'string' && uri.length > 0)
      .map((uri) => uri.split('/').pop() ?? ''),
  );
  let entries: { name: string }[] = [];
  try {
    entries = folder.list();
  } catch {
    return;
  }
  for (const entry of entries) {
    if (keepNames.has(entry.name)) continue;
    deleteQuietly(file(folder, entry.name));
  }
}
