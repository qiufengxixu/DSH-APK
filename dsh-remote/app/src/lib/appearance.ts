/**
 * appearance.ts - 「外观」的纯逻辑：壁纸 / 模糊 / 遮罩 / 主题色。
 *
 * Nothing here imports React Native, so node can unit-test it. The store, the
 * file copy and the CSS-variable write live in appearance-store.ts.
 *
 * Colour choices follow the theme in src/styles/theme.css: the light theme uses
 * DeepSeek blue #4d6bfe and the dark theme a lighter #6b83ff, so a custom accent
 * is lifted the same way in dark mode instead of turning into a dark patch.
 */

/** Where the settings live in AsyncStorage (same versioned-prefix style as drafts). */
export const APPEARANCE_STORAGE_KEY = 'dshremote_appearance_v1';

/** Base name of the stored wallpaper; the extension follows the picked image. */
export const WALLPAPER_BASENAME = 'background';

export type AppearanceSettings = {
  /** `file://` URI of the wallpaper copied into the app directory. */
  wallpaper?: string;
  /** Wallpapers used before, newest first; 换一张 never throws the old one away. */
  history: string[];
  /**
   * The 背景开关. Off shows the plain themed app and suspends every appearance
   * tweak without deleting any of them, so turning it back on restores the exact
   * look that was there before.
   */
  backgroundEnabled: boolean;
  /** Width / height of the wallpaper, so the cover crop can be computed. */
  aspect: number;
  /** Which part of the picture is shown: 0 = left/top, 1 = right/bottom. */
  focusX: number;
  focusY: number;
  /** 1 = the picture exactly covers the screen; 3 = three times closer. */
  zoom: number;
  /** Crop remembered per picture, so going back to one keeps its framing. */
  crops: Record<string, { x: number; y: number; zoom: number }>;
  /** 0–100: how strongly the wallpaper is blurred. */
  blur: number;
  /** 0–100: how thick the scrim between the wallpaper and the content is. */
  scrim: number;
  /**
   * 0–100: how OPAQUE the cards and other surface blocks are.
   *
   * 100 = solid (like the theme), 0 = fully see-through. Every other slider in
   * 外观 grows to the right, and the blocks follow the same direction: drag left
   * to let the wallpaper through.
   */
  surfaceOpacity: number;
  /** Thicker, higher-contrast text for a see-through background. */
  strongText: boolean;
  /** Accent colour as `#rrggbb`; undefined keeps the DeepSeek default. */
  primary?: string;
};

export const DEFAULT_BLUR = 40;
export const DEFAULT_SCRIM = 55;

/**
 * Surfaces start slightly see-through, which is what 0.3.75 did for a card on
 * top of a wallpaper; over the plain background the difference is invisible.
 * 0 makes every block fully transparent.
 */
export const DEFAULT_SURFACE_OPACITY = 85;

/** The theme's own surface colours (mirrors `--color-surface` in theme.css). */
export const SURFACE_LIGHT = '#f7f7f7';
export const SURFACE_DARK = '#171923';

/**
 * `Image blurRadius` at 100 %.
 *
 * Fresco's blur filter downscales the bitmap by (roughly) the radius before it
 * blurs, so the picture stops changing once the radius is a noticeable fraction
 * of the screen width: from about 30 px on a 1080-wide phone, 30 → 60 looked the
 * same ("过了一半就没变化"), while the whole 0–30 range still shows a difference.
 * The cap is therefore 32, not 60: every step of the slider now moves something.
 */
export const MAX_BLUR_RADIUS = 32;

/** A 100 % scrim would hide the wallpaper entirely, so the top of the range is 90 %. */
export const MAX_SCRIM_ALPHA = 0.9;

/** Brand defaults, mirroring `--color-primary` in src/styles/theme.css. */
export const DEFAULT_PRIMARY_LIGHT = '#4d6bfe';
export const DEFAULT_PRIMARY_DARK = '#6b83ff';

/** How much white a custom accent is mixed with in the dark theme. */
export const DARK_ACCENT_LIFT = 0.15;

/**
 * The palette offered in 设置 → 外观.
 *
 * Every entry is a mid tone: readable as a link on the near-white surface and
 * still visible as a fill on the near-black one. The stored value is the colour
 * after `normalizeHex`, and the swatch itself is painted with an inline style,
 * so these never have to appear in a className.
 */
export const ACCENT_SWATCHES: readonly { label: string; color: string }[] = [
  { label: '砖红', color: '#ef4444' },
  { label: '暖橘', color: '#f97316' },
  { label: '琥珀', color: '#f59e0b' },
  { label: '明黄', color: '#eab308' },
  { label: '草绿', color: '#84cc16' },
  { label: '松绿', color: '#10b981' },
  { label: '青绿', color: '#14b8a6' },
  { label: '湖蓝', color: '#0ea5e9' },
  { label: '深海蓝', color: DEFAULT_PRIMARY_LIGHT },
  { label: '靛蓝', color: '#6366f1' },
  { label: '紫罗兰', color: '#8b5cf6' },
  { label: '丁香紫', color: '#a855f7' },
  { label: '玫紫', color: '#d946ef' },
  { label: '玫红', color: '#ec4899' },
];

/** Settings with every field at its default (no wallpaper, brand accent). */
export const DEFAULT_APPEARANCE: AppearanceSettings = {
  history: [],
  backgroundEnabled: true,
  aspect: 0,
  focusX: 0.5,
  focusY: 0.5,
  zoom: 1,
  crops: {},
  blur: DEFAULT_BLUR,
  scrim: DEFAULT_SCRIM,
  surfaceOpacity: DEFAULT_SURFACE_OPACITY,
  strongText: false,
};

/** A number inside 0–100, or `fallback` when the input is not usable. */
export function clampPercent(value: unknown, fallback = 0): number {
  const number =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(number)) return fallback;
  return Math.min(100, Math.max(0, Math.round(number)));
}

/** A number inside 0–1, or `fallback` when the input is not usable. */
export function clampUnit(value: unknown, fallback = 0.5): number {
  const number = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(number)) return fallback;
  return Math.min(1, Math.max(0, number));
}

/** Zoom range for the crop: 1 = exactly covering, 3 = three times closer. */
export const MIN_ZOOM = 1;
export const MAX_ZOOM = 3;

export function clampZoom(value: unknown): number {
  const number = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(number)) return MIN_ZOOM;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(number * 100) / 100));
}

/** One picture's framing. */
export type WallpaperCrop = { x: number; y: number; zoom: number };

/**
 * The crop that was last used on each picture, keyed by its file URI.
 *
 * Switching to a picture from 用过的背景 should not throw the framing away every
 * time — a portrait shot usually wants the same off-centre window it had.
 */
export function normalizeCrops(value: unknown): Record<string, WallpaperCrop> {
  if (value === null || typeof value !== 'object') return {};
  const crops: Record<string, WallpaperCrop> = {};
  for (const [uri, crop] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[a-z]+:\/\//i.test(uri)) continue;
    if (crop === null || typeof crop !== 'object') continue;
    const entry = crop as Record<string, unknown>;
    crops[uri] = {
      x: clampUnit(entry.x, 0.5),
      y: clampUnit(entry.y, 0.5),
      zoom: clampZoom(entry.zoom),
    };
  }
  return crops;
}

/** The remembered framing of one picture, or a centred default. */
export function cropFor(
  crops: Record<string, WallpaperCrop> | undefined,
  uri: string | undefined,
): WallpaperCrop {
  const found = uri === undefined ? undefined : crops?.[uri];
  return found ?? { x: 0.5, y: 0.5, zoom: MIN_ZOOM };
}

/**
 * Zoom while keeping the point under the fingers where it is.
 *
 * `crop` is the framing when the pinch started and `zoom` the target zoom, so the
 * result is stable for the whole gesture instead of accumulating rounding. The
 * focal point is in container pixels; on an axis where the picture cannot slide
 * (no overflow) the old focus is kept, which is what stops a pinch from jumping
 * at 1×.
 */
export function zoomAround(input: {
  containerWidth: number;
  containerHeight: number;
  aspect: number;
  crop: WallpaperCrop;
  focalX: number;
  focalY: number;
  zoom: number;
}): WallpaperCrop {
  const cw = Math.max(1, input.containerWidth);
  const ch = Math.max(1, input.containerHeight);
  const zoom = clampZoom(input.zoom);
  const before = coverLayout({
    containerWidth: cw,
    containerHeight: ch,
    aspect: input.aspect,
    focusX: input.crop.x,
    focusY: input.crop.y,
    zoom: input.crop.zoom,
  });
  const ratio = zoom / Math.max(MIN_ZOOM, input.crop.zoom);
  const afterWidth = before.width * ratio;
  const afterHeight = before.height * ratio;
  const u = (input.focalX - before.left) / before.width;
  const v = (input.focalY - before.top) / before.height;
  const overflowX = afterWidth - cw;
  const overflowY = afterHeight - ch;
  return {
    x: overflowX > 0.5 ? clampUnit((u * afterWidth - input.focalX) / overflowX, input.crop.x) : input.crop.x,
    y: overflowY > 0.5 ? clampUnit((v * afterHeight - input.focalY) / overflowY, input.crop.y) : input.crop.y,
    zoom,
  };
}

/** A rectangle in the crop window's own (stage) pixels. */
export type CropStageRect = { left: number; top: number; width: number; height: number };

export type CropStageLayout = {
  /**
   * The whole picture at 1×, scaled to fit the card. The stage has the picture's
   * shape so the photo sits in it without letterboxing; the frame is drawn on
   * top of it and never moves.
   */
  stage: { width: number; height: number };
  /** The phone's screen, fixed in the middle of the stage (the white frame). */
  frame: CropStageRect;
  /** Phone pixels → stage pixels. */
  scale: number;
  /** What the phone itself draws for this crop, in screen pixels. */
  phone: { width: number; height: number; left: number; top: number };
  /** The very same picture, moved behind the frame by the crop. */
  image: { width: number; height: number; left: number; top: number };
  /** Picture pixels outside the phone's view: 0 means "just covers" on that axis. */
  overhang: { width: number; height: number };
};

/**
 * The crop window: the whole photo, with the phone's screen drawn on top of it.
 *
 * 取景 is `coverLayout(屏幕)` — the one layout every screen already draws — scaled
 * into the stage. The window never invents a second crop, so what is inside the
 * white frame is exactly what the phone will show.
 *
 * The frame is the phone screen and it does **not** move: the picture slides
 * behind it, exactly like a selection window over a photo. At 1× the picture is
 * the whole stage; dragging it past the edge simply lets the page behind show
 * through (there is no dark backdrop to make a «black band» out of it).
 */
export function cropStageLayout(input: {
  /** Width the card gives the window. */
  availableWidth: number;
  /** Tallest the window may get; the picture decides the actual height. */
  maxHeight: number;
  /** Size of the phone screen, i.e. the container every screen renders into. */
  screenWidth: number;
  screenHeight: number;
  aspect: number;
  crop: WallpaperCrop;
}): CropStageLayout {
  const availableWidth = Math.max(1, input.availableWidth);
  const maxHeight = Math.max(1, input.maxHeight);
  const screenWidth = Math.max(1, input.screenWidth);
  const screenHeight = Math.max(1, input.screenHeight);

  // The picture at 1×: the stage is exactly this, so the whole photo is shown.
  const one = coverLayout({
    containerWidth: screenWidth,
    containerHeight: screenHeight,
    aspect: input.aspect,
    focusX: 0.5,
    focusY: 0.5,
    zoom: 1,
  });
  const scale = Math.min(availableWidth / one.width, maxHeight / one.height);
  const stageWidth = one.width * scale;
  const stageHeight = one.height * scale;
  const frameWidth = screenWidth * scale;
  const frameHeight = screenHeight * scale;

  const phone = coverLayout({
    containerWidth: screenWidth,
    containerHeight: screenHeight,
    aspect: input.aspect,
    focusX: input.crop.x,
    focusY: input.crop.y,
    zoom: input.crop.zoom,
  });

  // Fixed frame in the middle; the picture is placed so the frame covers exactly
  // the phone's crop. At maximum focus the picture's own edge lands on the
  // frame's edge — beyond it the page shows through, which is why there is no
  // backdrop at all.
  const frame: CropStageRect = {
    left: (stageWidth - frameWidth) / 2,
    top: (stageHeight - frameHeight) / 2,
    width: frameWidth,
    height: frameHeight,
  };

  return {
    stage: { width: stageWidth, height: stageHeight },
    frame,
    scale,
    phone,
    image: {
      left: frame.left + phone.left * scale,
      top: frame.top + phone.top * scale,
      width: phone.width * scale,
      height: phone.height * scale,
    },
    overhang: {
      width: Math.max(0, phone.width - screenWidth),
      height: Math.max(0, phone.height - screenHeight),
    },
  };
}

/** `#rgb` / `#rrggbb` normalised to lower-case `#rrggbb`, otherwise undefined. */
export function normalizeHex(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const raw = value.trim().toLowerCase();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(raw);
  if (short) return '#' + short[1] + short[1] + short[2] + short[2] + short[3] + short[3];
  return /^#[0-9a-f]{6}$/.test(raw) ? raw : undefined;
}

/** `#rrggbb` + alpha → `rgba(r,g,b,a)`; used for every see-through colour. */
export function rgba(hex: string, alpha: number): string {
  const value = normalizeHex(hex) ?? '#000000';
  const channels = [1, 3, 5].map((index) => parseInt(value.slice(index, index + 2), 16));
  const a = Math.round(Math.min(1, Math.max(0, Number.isFinite(alpha) ? alpha : 1)) * 1000) / 1000;
  return 'rgba(' + channels.join(',') + ',' + a + ')';
}

/**
 * Anything read back from storage turned into usable settings.
 *
 * A corrupt or older payload must never leave the app without a background
 * policy, so every field falls back to its default independently.
 */
export function normalizeAppearance(value: unknown): AppearanceSettings {
  const record: Record<string, unknown> =
    value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const uri = (input: unknown): string | undefined => {
    const text = typeof input === 'string' ? input.trim() : '';
    return text && /^[a-z]+:\/\//i.test(text) ? text : undefined;
  };
  const wallpaper = uri(record.wallpaper);
  const legacyPrevious = uri(record.previousWallpaper);
  const stored: string[] = Array.isArray(record.history)
    ? record.history.filter((entry): entry is string => uri(entry) !== undefined).slice(0, HISTORY_LIMIT)
    : [];
  const primary = normalizeHex(record.primary);
  const aspect = typeof record.aspect === 'number' && Number.isFinite(record.aspect) && record.aspect > 0
    ? Math.min(10, Math.max(0.1, record.aspect))
    : 0;
  // 0.3.77 stored `surface` as *transparency*; 0.3.78 stores the opacity, so an
  // upgrade has to flip the old value instead of reading 15 as "15 % opaque".
  const legacySurface = typeof record.surface === 'number' && Number.isFinite(record.surface)
    ? 100 - clampPercent(record.surface, 0)
    : undefined;
  // Older builds kept exactly one picture (`previousWallpaper`); fold it in.
  const history = legacyPrevious ? withHistory(stored, legacyPrevious) : stored;
  return {
    ...(wallpaper ? { wallpaper } : {}),
    history,
    backgroundEnabled: record.backgroundEnabled !== false,
    aspect,
    focusX: clampUnit(record.focusX, 0.5),
    focusY: clampUnit(record.focusY, 0.5),
    zoom: clampZoom(record.zoom),
    crops: normalizeCrops(record.crops),
    blur: clampPercent(record.blur, DEFAULT_BLUR),
    scrim: clampPercent(record.scrim, DEFAULT_SCRIM),
    surfaceOpacity: record.surfaceOpacity === undefined
      ? (legacySurface ?? DEFAULT_SURFACE_OPACITY)
      : clampPercent(record.surfaceOpacity, DEFAULT_SURFACE_OPACITY),
    strongText: record.strongText === true,
    ...(primary ? { primary } : {}),
  };
}

/** True when a wallpaper is set, which is what turns the frost layers on. */
export function wallpaperActive(settings: { wallpaper?: string } | undefined): boolean {
  return typeof settings?.wallpaper === 'string' && settings.wallpaper.length > 0;
}

/** How many used wallpapers 设置 → 外观 offers to go back to. */
export const HISTORY_LIMIT = 6;

/**
 * Puts `uri` at the front of the history, newest first, without duplicates.
 *
 * 换一张 calls this with the picture that was just replaced; tapping an entry in
 * the history calls it with the one that was on screen. One function for both,
 * so "the list is the recent ones, most recent first" holds either way.
 */
export function withHistory(history: readonly string[], uri: string | undefined): string[] {
  const rest = history.filter((entry) => entry !== uri);
  const next = uri === undefined || uri.length === 0 ? rest : [uri, ...rest];
  return next.slice(0, HISTORY_LIMIT);
}

/** The history without one entry (删除用). */
export function withoutHistory(history: readonly string[], uri: string): string[] {
  return history.filter((entry) => entry !== uri);
}

/**
 * 0–100 blur percentage → the `blurRadius` handed to the Image.
 *
 * Slightly convex (1.25) so the low end — where the eye still sees detail — gets
 * finer steps than the top, which is already a heavy frost: 25 % → 5, 50 % → 13,
 * 75 % → 22, 100 % → 32.
 */
export function blurRadiusFor(blur: number): number {
  const percent = clampPercent(blur, DEFAULT_BLUR);
  if (percent <= 0) return 0;
  return Math.round(Math.pow(percent / 100, 1.25) * MAX_BLUR_RADIUS);
}

/**
 * The scrim between the wallpaper and everything drawn on top of it.
 *
 * It is the theme's own background colour, so light mode fades the picture into
 * paper and dark mode into ink; the alpha is what the slider moves.
 */
export function scrimColorFor(scrim: number, dark: boolean): string {
  const percent = clampPercent(scrim, DEFAULT_SCRIM);
  const alpha = (percent / 100) * MAX_SCRIM_ALPHA;
  const rgb = dark ? '14,15,19' : '250,250,252';
  return 'rgba(' + rgb + ',' + Math.round(alpha * 1000) / 1000 + ')';
}

/** 0–100 「底板不透明」 → the alpha every surface block is painted with. */
export function surfaceAlphaFor(opacity: number): number {
  const percent = clampPercent(opacity, DEFAULT_SURFACE_OPACITY);
  return Math.round((percent / 100) * 1000) / 1000;
}

/** The theme's own surface colour, at the chosen opacity. */
export function surfaceColorFor(opacity: number, dark: boolean): string {
  return rgba(dark ? SURFACE_DARK : SURFACE_LIGHT, surfaceAlphaFor(opacity));
}

/**
 * The white tile behind the DeepSeek mark (连接页 / 空对话欢迎页).
 *
 * It is a fixed `bg-white` today. The same 底板不透明 slider turns it see-through,
 * so a wallpaper is not blocked by two opaque squares — the mark itself is
 * untouched.
 */
export function markTileColorFor(opacity: number): string {
  return rgba('#ffffff', surfaceAlphaFor(opacity));
}


/**
 * Text and border variables for 字体增强.
 *
 * A fully transparent background means body text sits straight on the picture;
 * pushing the foreground to pure black/white and the muted tone up is what keeps
 * it readable. The "off" case writes the theme's own values back rather than
 * writing nothing: uniwind variables can only be overwritten, never removed, so
 * an empty result would leave the last boosted colours in place for good.
 */
export function textVariablesFor(strong: boolean, dark: boolean): Record<string, string> {
  if (!strong) {
    return dark
      ? {
          '--color-foreground': '#f2f2f2',
          '--color-muted': '#9a9a9a',
          '--color-border': 'rgba(255,255,255,0.06)',
          '--color-border-strong': 'rgba(255,255,255,0.16)',
        }
      : {
          '--color-foreground': '#262626',
          '--color-muted': '#767676',
          '--color-border': 'rgba(0,0,0,0.06)',
          '--color-border-strong': 'rgba(0,0,0,0.16)',
        };
  }
  return dark
    ? {
        '--color-foreground': '#ffffff',
        // Nearly white, not grey: "字体增强" has to fix the grey text too.
        '--color-muted': '#ececec',
        '--color-border': 'rgba(255,255,255,0.22)',
        '--color-border-strong': 'rgba(255,255,255,0.38)',
      }
    : {
        '--color-foreground': '#000000',
        '--color-muted': '#1c1c1c',
        '--color-border': 'rgba(0,0,0,0.16)',
        '--color-border-strong': 'rgba(0,0,0,0.32)',
      };
}

/**
 * The halo painted behind every glyph by 字体增强.
 *
 * React Native has no real text stroke, so a shadow with no offset and a small
 * radius reads as one. The halo takes the *background's* side of the theme (a
 * light halo under dark text, a dark halo under light text), which is what keeps
 * a line readable when the picture behind it is busy.
 */
export function textOutlineColorFor(dark: boolean): string {
  return dark ? 'rgba(0,0,0,0.85)' : 'rgba(255,255,255,0.9)';
}

/**
 * Where the wallpaper goes so that its chosen part fills the screen.
 *
 * `resizeMode="cover"` always centres; the picture is therefore scaled to cover
 * the box here and shifted by the focus point, and the caller clips the overflow.
 * 0.5/0.5 reproduces the plain centre crop, 0/0 shows the top-left corner.
 */
export function coverLayout(input: {
  containerWidth: number;
  containerHeight: number;
  /** Width / height of the picture; 0 (unknown) fills the box exactly. */
  aspect: number;
  focusX: number;
  focusY: number;
  /** 1 = the picture just covers the box; >1 zooms in on the focus point. */
  zoom?: number;
}): { width: number; height: number; left: number; top: number } {
  const cw = Math.max(1, input.containerWidth);
  const ch = Math.max(1, input.containerHeight);
  const aspect = input.aspect > 0 ? input.aspect : cw / ch;
  const scale = Math.max(cw / aspect, ch) * clampZoom(input.zoom ?? 1);
  const width = aspect * scale;
  const height = scale;
  // No overflow on an axis means an offset of exactly 0 (not `-0`), so a picture
  // whose aspect matches the screen does not sit on a fractional edge.
  const offset = (size: number, container: number, focus: number) => {
    const span = size - container;
    if (span <= 0) return 0;
    const travelled = span * clampUnit(focus, 0.5);
    // `-0 * x` would otherwise come out as -0 and print as a signed zero.
    return travelled === 0 ? 0 : -travelled;
  };
  return {
    width,
    height,
    left: offset(width, cw, input.focusX),
    top: offset(height, ch, input.focusY),
  };
}

/** WCAG relative luminance of an `#rrggbb` colour (0 = black, 1 = white). */
export function relativeLuminance(color: string | undefined): number {
  const hex = normalizeHex(color) ?? normalizeHex(DEFAULT_PRIMARY_LIGHT) ?? '#4d6bfe';
  const channels = [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255);
  const [r, g, b] = channels.map((channel) =>
    channel <= 0.03928 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4),
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Text drawn on top of an accent-filled button.
 *
 * Above this luminance white text drops under 3:1 on the fill, so the label
 * flips to near-black (amber 0.44 and teal 0.36 go dark, every blue/green/violet
 * tone stays light). The brand blue sits at 0.20, comfortably under the line.
 */
export const ON_PRIMARY_DARK_TEXT_ABOVE = 0.3;

export function onPrimaryFor(color: string | undefined): string {
  return relativeLuminance(color) > ON_PRIMARY_DARK_TEXT_ABOVE ? '#111111' : '#ffffff';
}

/** Linear blend of two `#rrggbb` colours; `t` 0 returns `a`, 1 returns `b`. */
export function mixHex(a: string, b: string, t: number): string {
  const left = normalizeHex(a) ?? DEFAULT_PRIMARY_LIGHT;
  const right = normalizeHex(b) ?? '#ffffff';
  const ratio = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0));
  const channel = (offset: number) => {
    const from = parseInt(left.slice(offset, offset + 2), 16);
    const to = parseInt(right.slice(offset, offset + 2), 16);
    return Math.round(from + (to - from) * ratio)
      .toString(16)
      .padStart(2, '0');
  };
  return '#' + channel(1) + channel(3) + channel(5);
}

/** The accent actually painted for `theme`, defaulting to the brand colour. */
export function accentFor(color: string | undefined, dark: boolean): string {
  const hex = normalizeHex(color);
  if (!hex) return dark ? DEFAULT_PRIMARY_DARK : DEFAULT_PRIMARY_LIGHT;
  // A custom accent gets the same lift the brand blue gets in dark mode.
  return dark ? mixHex(hex, '#ffffff', DARK_ACCENT_LIFT) : hex;
}

/**
 * The CSS variables uniwind writes at runtime.
 *
 * `--color-primary` is what every `bg-primary` / `text-primary` / `border-primary`
 * resolves against, and `--color-on-primary` is the label on a filled button.
 */
export function accentVariables(color: string | undefined, dark: boolean): Record<string, string> {
  const accent = accentFor(color, dark);
  return {
    '--color-primary': accent,
    '--color-on-primary': onPrimaryFor(accent),
  };
}

/**
 * The stored wallpaper is always `background.jpg` / `previous.jpg`, whatever the
 * picked format was: the bytes are re-encoded by the picker, and the decoder
 * sniffs the format rather than trusting the extension. Fixed names are what let
 * 换一张 and 恢复上一张 be a plain rename.
 */
