/**
 * Unit tests for the 「外观」 rules (lib/appearance.ts).
 *
 * Run: node --test src/lib/__tests__/appearance.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ACCENT_SWATCHES,
  DEFAULT_BLUR,
  DEFAULT_PRIMARY_DARK,
  DEFAULT_PRIMARY_LIGHT,
  DEFAULT_SCRIM,
  DEFAULT_SURFACE_OPACITY,
  HISTORY_LIMIT,
  MAX_BLUR_RADIUS,
  accentFor,
  accentVariables,
  blurRadiusFor,
  clampPercent,
  clampUnit,
  clampZoom,
  cropFor,
  normalizeCrops,
  coverLayout,
  cropStageLayout,
  markTileColorFor,
  mixHex,
  normalizeAppearance,
  normalizeHex,
  onPrimaryFor,
  relativeLuminance,
  rgba,
  scrimColorFor,
  surfaceAlphaFor,
  surfaceColorFor,
  textVariablesFor,
  withHistory,
  zoomAround,
  withoutHistory,
  wallpaperActive,
} from '../appearance.ts';

/** What an empty / unreadable record has to turn into. */
const DEFAULTS = {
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

test('a missing or corrupt record falls back to the defaults field by field', () => {
  assert.deepEqual(normalizeAppearance(undefined), DEFAULTS);
  assert.deepEqual(normalizeAppearance('nonsense'), DEFAULTS);
  assert.deepEqual(normalizeAppearance({ blur: 'big', scrim: null }), DEFAULTS);
  // One good field does not drag the others away from their defaults.
  assert.deepEqual(normalizeAppearance({ blur: 12 }), { ...DEFAULTS, blur: 12 });
});

test('stored values are clamped and the wallpaper must be a real URI', () => {
  assert.deepEqual(normalizeAppearance({ blur: -5, scrim: 400 }), { ...DEFAULTS, blur: 0, scrim: 100 });
  assert.deepEqual(normalizeAppearance({ blur: 30.6 }), { ...DEFAULTS, blur: 31 });
  assert.deepEqual(normalizeAppearance({ wallpaper: '   ' }), DEFAULTS);
  assert.deepEqual(normalizeAppearance({ wallpaper: 'background.jpg' }), DEFAULTS);
  const uri = 'file:///data/user/0/dev.dsh.remote/files/appearance/wp-a.jpg';
  assert.equal(normalizeAppearance({ wallpaper: uri }).wallpaper, uri);
  // 0.3.77–0.3.84 kept a single 上一张; it has to survive the upgrade as history.
  const previous = 'file:///data/user/0/dev.dsh.remote/files/appearance/wp-b.jpg';
  assert.deepEqual(normalizeAppearance({ previousWallpaper: previous }).history, [previous]);
});

test('用过的背景 is a newest-first list without duplicates, capped', () => {
  assert.deepEqual(withHistory([], 'file:///a.jpg'), ['file:///a.jpg']);
  assert.deepEqual(withHistory([], undefined), []);
  assert.deepEqual(withHistory(['file:///a.jpg'], 'file:///b.jpg'), ['file:///b.jpg', 'file:///a.jpg']);
  // Re-using a picture that is already in the list moves it to the front.
  assert.deepEqual(withHistory(['file:///a.jpg', 'file:///b.jpg'], 'file:///b.jpg'), ['file:///b.jpg', 'file:///a.jpg']);
  assert.deepEqual(withoutHistory(['file:///a.jpg', 'file:///b.jpg'], 'file:///a.jpg'), ['file:///b.jpg']);
  const many = Array.from({ length: HISTORY_LIMIT + 3 }, (_, index) => 'file:///' + index + '.jpg');
  const capped = withHistory(many, 'file:///new.jpg');
  assert.equal(capped.length, HISTORY_LIMIT);
  assert.equal(capped[0], 'file:///new.jpg');
  // A stored history is parsed, cleaned and trimmed on read.
  const stored = normalizeAppearance({ history: ['file:///a.jpg', 'nonsense', 42, 'file:///b.jpg'] }).history;
  assert.deepEqual(stored, ['file:///a.jpg', 'file:///b.jpg']);
});

test('the crop focus is a 0–1 point and the aspect survives a round trip', () => {
  assert.equal(clampUnit(2), 1);
  assert.equal(clampUnit(-1), 0);
  assert.equal(clampUnit('x'), 0.5);
  assert.deepEqual(
    { x: normalizeAppearance({ focusX: 0.25, focusY: 0.75 }).focusX, y: normalizeAppearance({ focusY: 0.75 }).focusY },
    { x: 0.25, y: 0.75 },
  );
  assert.equal(normalizeAppearance({ aspect: 1.5 }).aspect, 1.5);
  assert.equal(normalizeAppearance({ aspect: -3 }).aspect, 0, 'a broken aspect means "fill the box"');
});

test('the accent keeps only a #rrggbb value', () => {
  assert.equal(normalizeHex('#ABC'), '#aabbcc');
  assert.equal(normalizeHex(' #4D6BFE '), '#4d6bfe');
  assert.equal(normalizeHex('red'), undefined);
  assert.equal(normalizeHex('#12345'), undefined);
  assert.equal(normalizeHex(undefined), undefined);
  assert.equal(normalizeAppearance({ primary: 'blue' }).primary, undefined);
  assert.equal(normalizeAppearance({ primary: '#EC4899' }).primary, '#ec4899');
});

test('blur percentage maps onto the Image blurRadius, 0 meaning "off"', () => {
  assert.equal(blurRadiusFor(0), 0);
  assert.equal(blurRadiusFor(-20), 0);
  assert.equal(blurRadiusFor(100), MAX_BLUR_RADIUS);
  assert.equal(blurRadiusFor(50), Math.round(Math.pow(0.5, 1.25) * MAX_BLUR_RADIUS));
  assert.equal(blurRadiusFor(DEFAULT_BLUR), Math.round(Math.pow(DEFAULT_BLUR / 100, 1.25) * MAX_BLUR_RADIUS));
  // The old linear 0–60 curve was flat past the halfway mark (Fresco downscales by
  // the radius, so 30 → 60 looked the same). Every quarter has to move something.
  const quarters = [0, 25, 50, 75, 100].map((percent) => blurRadiusFor(percent));
  for (let index = 1; index < quarters.length; index += 1) {
    assert.ok(quarters[index] - quarters[index - 1] >= 4, 'step ' + index + ' is visible: ' + quarters.join(','));
  }
  assert.ok(MAX_BLUR_RADIUS <= 36, 'the top of the range must stay under the saturation point');
});

test('the scrim stays translucent at 100 % and follows the theme colour', () => {
  assert.equal(scrimColorFor(0, true), 'rgba(14,15,19,0)');
  assert.equal(scrimColorFor(100, true), 'rgba(14,15,19,0.9)');
  assert.equal(scrimColorFor(100, false), 'rgba(250,250,252,0.9)');
  assert.equal(scrimColorFor(DEFAULT_SCRIM, true), 'rgba(14,15,19,0.495)');
});

test('only a light accent switches the button label to dark text', () => {
  assert.equal(relativeLuminance('#ffffff'), 1);
  assert.equal(relativeLuminance('#000000'), 0);
  assert.equal(onPrimaryFor(DEFAULT_PRIMARY_LIGHT), '#ffffff');
  assert.equal(onPrimaryFor(DEFAULT_PRIMARY_DARK), '#ffffff');
  assert.equal(onPrimaryFor('#111111'), '#ffffff');
  assert.equal(onPrimaryFor('#10b981'), '#111111');
  assert.equal(onPrimaryFor('#f59e0b'), '#111111');
  assert.equal(onPrimaryFor(undefined), '#ffffff');
});

test('the accent is the brand blue by default and lifted in dark mode', () => {
  assert.equal(accentFor(undefined, false), DEFAULT_PRIMARY_LIGHT);
  assert.equal(accentFor(undefined, true), DEFAULT_PRIMARY_DARK);
  assert.equal(accentFor('#ec4899', false), '#ec4899');
  // 15 % towards white, so a custom colour keeps its identity in dark mode.
  assert.equal(accentFor('#ec4899', true), mixHex('#ec4899', '#ffffff', 0.15));
  assert.notEqual(accentFor('#ec4899', true), accentFor('#ec4899', false));
  // Garbage falls back instead of painting an invalid colour.
  assert.equal(accentFor('not a colour', false), DEFAULT_PRIMARY_LIGHT);
});

test('mixHex blends channel by channel', () => {
  assert.equal(mixHex('#000000', '#ffffff', 0), '#000000');
  assert.equal(mixHex('#000000', '#ffffff', 1), '#ffffff');
  assert.equal(mixHex('#000000', '#ffffff', 0.5), '#808080');
});

test('the CSS variables are the two uniwind reads for primary buttons', () => {
  assert.deepEqual(accentVariables(DEFAULT_PRIMARY_LIGHT, false), {
    '--color-primary': DEFAULT_PRIMARY_LIGHT,
    '--color-on-primary': '#ffffff',
  });
  const bright = accentVariables('#f59e0b', false);
  assert.equal(bright['--color-primary'], '#f59e0b');
  assert.equal(bright['--color-on-primary'], '#111111');
});

test('底板不透明 maps 100 to solid and 0 to fully see-through', () => {
  assert.equal(surfaceAlphaFor(100), 1, 'the right end is the solid theme surface');
  assert.equal(surfaceAlphaFor(0), 0, 'the left end lets the wallpaper through');
  assert.equal(surfaceAlphaFor(DEFAULT_SURFACE_OPACITY), 0.85);
  assert.equal(surfaceAlphaFor(-20), 0);
  assert.equal(surfaceAlphaFor(200), 1);
  assert.equal(surfaceColorFor(100, false), 'rgba(247,247,247,1)');
  assert.equal(surfaceColorFor(100, true), 'rgba(23,25,35,1)');
  assert.equal(surfaceColorFor(0, true), 'rgba(23,25,35,0)');
  // The white tile behind the DeepSeek mark follows the same slider.
  assert.equal(markTileColorFor(100), 'rgba(255,255,255,1)');
  assert.equal(markTileColorFor(0), 'rgba(255,255,255,0)');
});

test('a 0.3.77 record stored transparency and is flipped on read', () => {
  // 0.3.77 kept "15 % transparent"; that is 85 % opaque now.
  assert.equal(normalizeAppearance({ surface: 15 }).surfaceOpacity, 85);
  assert.equal(normalizeAppearance({ surface: 0 }).surfaceOpacity, 100);
  assert.equal(normalizeAppearance({ surface: 100 }).surfaceOpacity, 0);
  // The new key always wins over the old one.
  assert.equal(normalizeAppearance({ surface: 100, surfaceOpacity: 20 }).surfaceOpacity, 20);
});

test('字体增强 boosts the text and writes the theme back when switched off', () => {
  const light = textVariablesFor(true, false);
  assert.equal(light['--color-foreground'], '#000000');
  assert.ok(under(light['--color-muted'], '#767676'), 'muted gets darker in light mode');
  assert.ok(under(light['--color-muted'], '#3f3f3f'), 'and is no longer grey');
  const dark = textVariablesFor(true, true);
  assert.equal(dark['--color-foreground'], '#ffffff');
  assert.ok(under('#9a9a9a', dark['--color-muted']), 'muted gets lighter in dark mode');
  assert.ok(under('#d4d4d4', dark['--color-muted']), 'and is no longer grey');

  // Turning it off has to overwrite the variables — uniwind cannot delete them.
  const off = textVariablesFor(false, false);
  assert.equal(off['--color-foreground'], '#262626', 'the light theme foreground');
  assert.equal(off['--color-muted'], '#767676');
  assert.equal(Object.keys(off).length, Object.keys(light).length);
  const offDark = textVariablesFor(false, true);
  assert.equal(offDark['--color-foreground'], '#f2f2f2', 'the dark theme foreground');
});

/** Tiny numeric compare for luminance assertions. */
function under(a: string, b: string): boolean {
  return relativeLuminance(a) < relativeLuminance(b);
}

test('coverLayout reproduces a centre crop and moves with the focus point', () => {
  // A landscape picture in a tall box: it is scaled by height and overflows left/right.
  const centre = coverLayout({ containerWidth: 200, containerHeight: 400, aspect: 2, focusX: 0.5, focusY: 0.5 });
  assert.equal(centre.height, 400);
  assert.equal(centre.width, 800);
  assert.equal(centre.left, -300, 'half of the 600 px overflow');
  assert.equal(centre.top, 0, 'nothing overflows vertically');

  const left = coverLayout({ containerWidth: 200, containerHeight: 400, aspect: 2, focusX: 0, focusY: 0.5 });
  assert.equal(left.left, 0, 'focus 0 shows the left edge');
  const right = coverLayout({ containerWidth: 200, containerHeight: 400, aspect: 2, focusX: 1, focusY: 0.5 });
  assert.equal(right.left, -600, 'focus 1 shows the right edge');

  // A portrait picture in a wide box overflows vertically instead.
  const tall = coverLayout({ containerWidth: 400, containerHeight: 200, aspect: 0.5, focusX: 0.5, focusY: 1 });
  assert.equal(tall.width, 400);
  assert.equal(tall.height, 800);
  assert.equal(tall.left, 0);
  assert.equal(tall.top, -600);
});

test('zoom magnifies around the focus point and stays inside its range', () => {
  assert.equal(clampZoom(0.2), 1);
  assert.equal(clampZoom(9), 3);
  assert.equal(clampZoom(undefined), 1);
  assert.equal(clampZoom(2.345), 2.35);

  const base = coverLayout({ containerWidth: 200, containerHeight: 400, aspect: 2, focusX: 0.5, focusY: 0.5 });
  const zoomed = coverLayout({ containerWidth: 200, containerHeight: 400, aspect: 2, focusX: 0.5, focusY: 0.5, zoom: 2 });
  assert.equal(zoomed.height, base.height * 2);
  assert.equal(zoomed.width, base.width * 2);
  // Zooming keeps the focus point under the centre of the window: the picture
  // coordinate at the window centre is the same at 1× and 2×.
  const centreOf = (layout: { left: number; width: number }) => (-layout.left + 100) / layout.width;
  assert.ok(Math.abs(centreOf(base) - 0.5) < 1e-9);
  assert.ok(Math.abs(centreOf(zoomed) - 0.5) < 1e-9);
});

test('pinch zoom keeps the picture point under the fingers', () => {
  const box = { containerWidth: 200, containerHeight: 400, aspect: 2 };
  const crop = { x: 0.5, y: 0.5, zoom: 1 };

  const centred = zoomAround({ ...box, crop, focalX: 100, focalY: 200, zoom: 2 });
  assert.equal(centred.zoom, 2);
  assert.ok(Math.abs(centred.x - 0.5) < 1e-9, 'pinching the centre keeps it centred');
  assert.ok(Math.abs(centred.y - 0.5) < 1e-9);

  // Pinching off-centre must not slide the picture sideways under the fingers.
  const offCentre = zoomAround({ ...box, crop, focalX: 60, focalY: 200, zoom: 2 });
  const before = coverLayout({ ...box, focusX: crop.x, focusY: crop.y, zoom: 1 });
  const after = coverLayout({ ...box, focusX: offCentre.x, focusY: offCentre.y, zoom: 2 });
  const beforePoint = (60 - before.left) / before.width;
  const afterPoint = (60 - after.left) / after.width;
  assert.ok(Math.abs(beforePoint - afterPoint) < 1e-9, 'the same point stayed under the finger');

  assert.equal(zoomAround({ ...box, crop, focalX: 100, focalY: 200, zoom: 99 }).zoom, 3, 'clamped');
  // Without overflow on an axis the old focus is kept (no jump at 1×).
  const flat = zoomAround({
    containerWidth: 200,
    containerHeight: 400,
    aspect: 0.5,
    crop: { x: 0.3, y: 0.7, zoom: 1 },
    focalX: 100,
    focalY: 200,
    zoom: 1,
  });
  assert.equal(flat.x, 0.3);
  assert.equal(flat.y, 0.7);
});

test('every picture keeps its own framing, so switching back is not a re-crop', () => {
  const crops = normalizeCrops({
    'file:///a.jpg': { x: 0.2, y: 0.8, zoom: 1.5 },
    'b.jpg': { x: 0.1, y: 0.1 },
    'file:///c.jpg': 'nonsense',
  });
  assert.deepEqual(crops, { 'file:///a.jpg': { x: 0.2, y: 0.8, zoom: 1.5 } });
  assert.deepEqual(cropFor(crops, 'file:///a.jpg'), { x: 0.2, y: 0.8, zoom: 1.5 });
  assert.deepEqual(cropFor(crops, 'file:///b.jpg'), { x: 0.5, y: 0.5, zoom: 1 }, 'unknown picture = centred');
  assert.deepEqual(cropFor(undefined, undefined), { x: 0.5, y: 0.5, zoom: 1 });
  assert.deepEqual(normalizeCrops({ 'file:///d.jpg': { x: 5, y: -3, zoom: 99 } }), {
    'file:///d.jpg': { x: 1, y: 0, zoom: 3 },
  });
});

test('an unknown aspect fills the box exactly, so nothing jumps', () => {
  const layout = coverLayout({ containerWidth: 360, containerHeight: 800, aspect: 0, focusX: 0.2, focusY: 0.9 });
  assert.deepEqual(layout, { width: 360, height: 800, left: 0, top: 0 });
});

test('rgba keeps the colour and clamps the alpha', () => {
  assert.equal(rgba('#4d6bfe', 1), 'rgba(77,107,254,1)');
  assert.equal(rgba('#000000', 0.5), 'rgba(0,0,0,0.5)');
  assert.equal(rgba('#000000', 5), 'rgba(0,0,0,1)');
  assert.equal(rgba('not a colour', 0), 'rgba(0,0,0,0)');
});

test('a wallpaper is active only when a URI is stored', () => {
  assert.equal(wallpaperActive(undefined), false);
  assert.equal(wallpaperActive({}), false);
  assert.equal(wallpaperActive({ wallpaper: '' }), false);
  assert.equal(wallpaperActive({ wallpaper: 'file:///tmp/a.jpg' }), true);
});

/** Hue in degrees, for checking that a palette really sweeps red → violet. */
function hueOf(hex: string): number {
  const value = normalizeHex(hex) ?? hex;
  const r = parseInt(value.slice(1, 3), 16) / 255;
  const g = parseInt(value.slice(3, 5), 16) / 255;
  const b = parseInt(value.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (delta === 0) return 0;
  let hue: number;
  if (max === r) hue = ((g - b) / delta) % 6;
  else if (max === g) hue = (b - r) / delta + 2;
  else hue = (r - g) / delta + 4;
  return ((hue * 60) % 360 + 360) % 360;
}

test('every swatch is a usable accent, ordered red to violet', () => {
  // The list is a hue sweep (red → orange → yellow → green → blue → indigo →
  // violet) so the two rows in settings read as a gradient, and the brand blue
  // sits in that sweep rather than leading it.
  assert.equal(ACCENT_SWATCHES.length, 14, 'two rows of seven');
  assert.ok(
    ACCENT_SWATCHES.some((swatch) => swatch.color === DEFAULT_PRIMARY_LIGHT),
    'the brand accent stays available',
  );
  const hues = ACCENT_SWATCHES.map((swatch) => hueOf(swatch.color));
  const first = hues.slice(0, 8);
  for (let index = 1; index < first.length; index += 1) {
    assert.ok(first[index] > first[index - 1], 'row one climbs in hue at ' + ACCENT_SWATCHES[index].label);
  }
  const second = hues.slice(8);
  for (let index = 1; index < second.length; index += 1) {
    assert.ok(second[index] > second[index - 1], 'row two climbs in hue at ' + ACCENT_SWATCHES[index + 8].label);
  }
  for (const swatch of ACCENT_SWATCHES) {
    assert.equal(normalizeHex(swatch.color), swatch.color, swatch.label + ' must be #rrggbb');
    // A white label on an accent that cannot carry one would be unreadable.
    assert.ok(relativeLuminance(swatch.color) < 0.6, swatch.label + ' is too light to read on');
  }
});

test('clampPercent rounds and refuses non-numbers', () => {
  assert.equal(clampPercent(42.4), 42);
  assert.equal(clampPercent('42'), 42);
  assert.equal(clampPercent(undefined, 7), 7);
  assert.equal(clampPercent(Number.NaN, 7), 7);
  assert.equal(clampPercent(101), 100);
});

/**
 * The crop window (0.4.10): the whole photo, with the phone's screen fixed on top.
 *
 * Three rules for every aspect / focus / zoom:
 *   1. the frame never moves — it is the phone's shape, centred in the stage;
 *   2. the picture sits `-phone.left * scale` away from the frame, so what is
 *      inside the frame is exactly what the phone draws;
 *   3. the picture is not clamped: at 1× it is the whole photo, and dragging it
 *      past the edge simply lets the page behind show (no dark backdrop).
 */
test('the crop window keeps the phone frame fixed and slides the photo behind it', () => {
  const screen = { screenWidth: 1080, screenHeight: 2340 };
  const card = { availableWidth: 328, maxHeight: 340 };
  const layoutFor = (aspect: number, crop: { x: number; y: number; zoom: number }) =>
    cropStageLayout({ ...card, ...screen, aspect, crop });

  /** 0 = the picture's left/top edge, 1 = its right/bottom edge. */
  const picturePoint = (
    point: { x: number; y: number },
    box: { left: number; top: number; width: number; height: number },
  ) => ({ u: (point.x - box.left) / box.width, v: (point.y - box.top) / box.height });

  const phoneBox = (aspect: number, crop: { x: number; y: number; zoom: number }) => {
    const phone = coverLayout({
      containerWidth: screen.screenWidth,
      containerHeight: screen.screenHeight,
      aspect,
      focusX: crop.x,
      focusY: crop.y,
      zoom: crop.zoom,
    });
    return { left: phone.left, top: phone.top, width: phone.width, height: phone.height };
  };

  /** The frame is fixed, phone-shaped, and shows exactly the phone's crop. */
  const assertWindow = (
    layout: ReturnType<typeof cropStageLayout>,
    label: string,
    screenAspect = screen.screenWidth / screen.screenHeight,
  ) => {
    const eps = 1e-9;
    // 1. 白框不动：永远在窗口正中，形状＝屏幕。
    assert.ok(Math.abs(layout.frame.left - (layout.stage.width - layout.frame.width) / 2) < eps, label + ': frame centred x');
    assert.ok(Math.abs(layout.frame.top - (layout.stage.height - layout.frame.height) / 2) < eps, label + ': frame centred y');
    assert.ok(Math.abs(layout.frame.width / layout.frame.height - screenAspect) < eps, label + ': frame is the screen shape');
    // 2. 白框 = 手机所见：框相对照片的位置就是手机取景的起点。
    assert.ok(Math.abs(layout.frame.left - layout.image.left + layout.phone.left * layout.scale) < eps, label + ': frame x maps to the phone');
    assert.ok(Math.abs(layout.frame.top - layout.image.top + layout.phone.top * layout.scale) < eps, label + ': frame y maps to the phone');
    // 3. 照片不许被夹住：它的位置完全由取景决定，拖到头就露底下的设置页。
    assert.ok(layout.image.width >= layout.stage.width - eps, label + ': the photo is at least the stage');
  };

  /** Every phone point must land on the same spot of the picture in the stage. */
  const assertSamePicture = (
    layout: ReturnType<typeof cropStageLayout>,
    phone: { left: number; top: number; width: number; height: number },
    points: { x: number; y: number }[],
  ) => {
    for (const point of points) {
      const onPhone = picturePoint(point, phone);
      const onStage = picturePoint(
        { x: layout.frame.left + point.x * layout.scale, y: layout.frame.top + point.y * layout.scale },
        layout.image,
      );
      assert.ok(Math.abs(onPhone.u - onStage.u) < 1e-9, 'u matches at ' + point.x + ',' + point.y);
      assert.ok(Math.abs(onPhone.v - onStage.v) < 1e-9, 'v matches at ' + point.x + ',' + point.y);
    }
  };

  const corners = [
    { x: 0, y: 0 },
    { x: screen.screenWidth, y: screen.screenHeight },
    { x: screen.screenWidth / 2, y: screen.screenHeight / 2 },
    { x: screen.screenWidth * 0.25, y: screen.screenHeight * 0.75 },
  ];

  // 16:9 横图：窗口就是这张照片（宽高比 16:9），白框是手机那条竖缝、居中。
  const landscape = layoutFor(16 / 9, { x: 0.5, y: 0.5, zoom: 1 });
  assert.ok(Math.abs(landscape.stage.width / landscape.stage.height - 16 / 9) < 1e-9);
  assert.ok(Math.abs(landscape.stage.width - 328) < 1e-9, 'the window fills the card');
  assert.ok(Math.abs(landscape.image.width - landscape.stage.width) < 1e-9, '1× is the whole photo');
  assert.ok(Math.abs(landscape.image.height - landscape.stage.height) < 1e-9);
  assert.ok(Math.abs(landscape.image.left) < 1e-9, '1× centred fills the window');
  assert.ok(landscape.stage.height < 340, 'a wide photo does not eat the full height');
  assertWindow(landscape, '16:9 1×');
  assertSamePicture(landscape, phoneBox(16 / 9, { x: 0.5, y: 0.5, zoom: 1 }), corners);

  // 拖到最右边：白框纹丝不动，照片右边缘贴到白框右边 —— 再往右就是设置页的底色。
  const right = layoutFor(16 / 9, { x: 1, y: 0.5, zoom: 1 });
  assert.ok(Math.abs(right.frame.left - landscape.frame.left) < 1e-9, 'the frame never moves');
  assert.ok(Math.abs(right.image.left + right.image.width - (right.frame.left + right.frame.width)) < 1e-9);
  assert.ok(right.frame.left + right.frame.width <= right.stage.width + 1e-9);
  assertWindow(right, '16:9 focus 1');
  assertSamePicture(right, phoneBox(16 / 9, { x: 1, y: 0.5, zoom: 1 }), corners);

  // 9:16 竖图：窗口窄而高。
  const portrait = layoutFor(9 / 16, { x: 0.2, y: 0.8, zoom: 1 });
  assert.ok(Math.abs(portrait.stage.width / portrait.stage.height - 9 / 16) < 1e-9);
  assert.ok(Math.abs(portrait.stage.height - 340) < 1e-9, 'a tall photo is limited by the height');
  assertWindow(portrait, '9:16 1×');
  assertSamePicture(portrait, phoneBox(9 / 16, { x: 0.2, y: 0.8, zoom: 1 }), corners);

  // 放大：照片比窗口大（被窗口裁掉），白框仍然不动。
  const zoomed = layoutFor(16 / 9, { x: 0.5, y: 0.5, zoom: 2 });
  assert.ok(zoomed.image.width > zoomed.stage.width * 1.9);
  assert.ok(Math.abs(zoomed.frame.left - landscape.frame.left) < 1e-9);
  assertWindow(zoomed, '16:9 2×');
  assertSamePicture(zoomed, phoneBox(16 / 9, { x: 0.5, y: 0.5, zoom: 2 }), corners);

  // 全量扫一遍：各种比例 × 取景 × 缩放，框都不动、映射都对。
  for (const aspect of [16 / 9, 9 / 16, 3 / 4, 1, 2.4, 0]) {
    for (const x of [0, 0.35, 0.5, 1]) {
      for (const y of [0, 0.6, 1]) {
        for (const zoom of [1, 1.4, 3]) {
          const layout = layoutFor(aspect, { x, y, zoom });
          assertWindow(layout, aspect + '/' + x + '/' + y + '/' + zoom);
          assertSamePicture(layout, phoneBox(aspect, { x, y, zoom }), corners);
        }
      }
    }
  }

  // 手机横屏（或平板）：白框仍是屏幕比例，窗口仍是照片的形状。
  const wideScreen = cropStageLayout({
    availableWidth: 328,
    maxHeight: 340,
    screenWidth: 2340,
    screenHeight: 1080,
    aspect: 2,
    crop: { x: 0.5, y: 0.5, zoom: 1 },
  });
  assert.ok(Math.abs(wideScreen.frame.width / wideScreen.frame.height - 2340 / 1080) < 1e-9);
  assert.ok(Math.abs(wideScreen.stage.width / wideScreen.stage.height - 2) < 1e-9);
  assert.ok(Math.abs(wideScreen.image.width - wideScreen.stage.width) < 1e-9);
  assertWindow(wideScreen, 'landscape screen', 2340 / 1080);

  // 未知比例：照片就是屏幕本身，窗口 = 白框。
  const unknown = layoutFor(0, { x: 0.5, y: 0.5, zoom: 1 });
  assert.deepEqual(unknown.overhang, { width: 0, height: 0 });
  assert.ok(Math.abs(unknown.stage.width - unknown.frame.width) < 1e-9);
  assert.ok(Math.abs(unknown.stage.height - unknown.frame.height) < 1e-9);
  assert.ok(Math.abs(unknown.image.left - unknown.frame.left) < 1e-9);
  assertWindow(unknown, 'unknown aspect');
});
