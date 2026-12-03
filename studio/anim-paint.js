// Pixel operations for the animation editor (docs/animation-graph-plan.md
// 6.6 and docs/animation-suite.md 7.1), on the typed arrays of the in-memory
// document. Nothing here touches the DOM, so every tool can be tested on
// plain buffers.
//
// A surface is `{format, width, height, data}`, where `data` is one frame:
// 1 byte per pixel for Field, grey and alpha for Matte, RGBA for Image, all
// with straight (not premultiplied) alpha. Colours are `[r, g, b, a]` arrays
// of bytes in every format; Field and Matte read the grey from `r`.

export const CHANNELS = {field: 1, matte: 2, image: 4};
export const MIN_BRUSH = 1;
export const MAX_BRUSH = 64;
// Tip shapes. Square and round are filled; ring is the outline of round; the
// rest are one-pixel lines as long as the brush size, for strokes whose width
// depends on the direction of travel.
export const SHAPES = ['square', 'round', 'ring', 'slash', 'backslash', 'horizontal', 'vertical'];
// The brush types of the pen and the eraser: a tip shape and how a stamp of
// it is filled. `pen` marks the types that need a colour, which an eraser has
// no use for.
export const BRUSH_TYPES = [
  {id: 'square', label: 'Square', shape: 'square'},
  {id: 'round', label: 'Round', shape: 'round'},
  {id: 'slash', label: 'Diagonal /', shape: 'slash'},
  {id: 'backslash', label: 'Diagonal \\', shape: 'backslash'},
  {id: 'horizontal', label: 'Horizontal', shape: 'horizontal'},
  {id: 'vertical', label: 'Vertical', shape: 'vertical'},
  {id: 'dither', label: 'Dither', shape: 'square', density: true},
  {id: 'spray', label: 'Spray', shape: 'round'},
  {id: 'jiggle', label: 'Jiggle', shape: 'round'},
  {id: 'hatch', label: 'Hatch', shape: 'square', density: true},
  {id: 'ring', label: 'Ring', shape: 'ring'},
  {id: 'noise', label: 'Noise', shape: 'square', pen: true},
];
export const brushType = id => BRUSH_TYPES.find(type => type.id === id) ?? BRUSH_TYPES[0];

const clampByte = value => value < 0 ? 0 : value > 255 ? 255 : Math.round(value);
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function surface(format, width, height, data) {
  return {format, width, height, data};
}

// Colours ---------------------------------------------------------------------

// The colour as the format stores it: Field keeps only the grey and is always
// opaque, Matte keeps grey and alpha.
export function normalizeColour(format, colour) {
  const [r, g, b, a] = colour.map(clampByte);
  if (format === 'field') return [r, r, r, 255];
  if (format === 'matte') return [r, r, r, a];
  return [r, g, b, a];
}

export function pixelAt(s, index) {
  const d = s.data;
  if (s.format === 'field') return [d[index], d[index], d[index], 255];
  if (s.format === 'matte') return [d[2 * index], d[2 * index], d[2 * index], d[2 * index + 1]];
  const o = 4 * index;
  return [d[o], d[o + 1], d[o + 2], d[o + 3]];
}

export function setPixel(s, index, colour) {
  const d = s.data;
  if (s.format === 'field') d[index] = colour[0];
  else if (s.format === 'matte') { d[2 * index] = colour[0];d[2 * index + 1] = colour[3]; }
  else d.set(colour, 4 * index);
}

const hex2 = value => clampByte(value).toString(16).padStart(2, '0');
export function toHex(colour) {
  return '#' + colour.map(hex2).join('');
}

// Accepts #rgb, #rgba, #rrggbb and #rrggbbaa, with or without the #. Returns
// null for anything else.
export function parseHex(text) {
  let value = String(text).trim().replace(/^#/, '').toLowerCase();
  if (!/^[0-9a-f]+$/.test(value) || ![3, 4, 6, 8].includes(value.length)) return null;
  if (value.length <= 4) value = [...value].map(char => char + char).join('');
  if (value.length === 6) value += 'ff';
  return [0, 2, 4, 6].map(start => parseInt(value.slice(start, start + 2), 16));
}

// h in 0..360, s and v in 0..1.
export function hsvToRgb(h, s, v) {
  const f = n => {
    const k = (n + h / 60) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return [f(5), f(3), f(1)].map(value => clampByte(value * 255));
}

export function rgbToHsv(r, g, b) {
  r /= 255;g /= 255;b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min;
  let h = 0;
  if (delta) {
    if (max === r) h = 60 * (((g - b) / delta) % 6);
    else if (max === g) h = 60 * ((b - r) / delta + 2);
    else h = 60 * ((r - g) / delta + 4);
  }
  return {h: (h + 360) % 360, s: max ? delta / max : 0, v: max};
}

// The runtime decodes Field values and Matte grey as sRGB (plan section 10),
// so a drawn 128 reads as about 0.216. These convert between the stored byte
// and the number a program sees.
export function decodeValue(byte) {
  const x = clamp(byte, 0, 255) / 255;
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
}

// The byte whose decoded value is nearest to `value`.
export function encodeValue(value) {
  const x = clamp(Number(value) || 0, 0, 1);
  const guess = clampByte(255 * (x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055));
  let best = guess;
  for (const candidate of [guess - 1, guess + 1]) {
    if (candidate >= 0 && candidate <= 255 && Math.abs(decodeValue(candidate) - x) < Math.abs(decodeValue(best) - x)) best = candidate;
  }
  return best;
}

// Blending --------------------------------------------------------------------

// Writes into `out` at `oo` the result of painting `colour` with `strength`
// (0..1, brush opacity times pen pressure) over the pixel in `base` at `bo`,
// using source-over on straight 8-bit alpha. With `erase` the alpha is
// lowered by `strength` instead and the colour channels are kept; a Field,
// which has no alpha, moves towards 0. With `lock` (lock transparency) the
// alpha stays as it was and the colour moves towards the paint (source-atop),
// so painting recolours what is drawn without spreading it; a Field ignores
// it. The one implementation behind strokes, fills and `blend`.
function compose(format, base, bo, out, oo, colour, strength, erase, lock = false) {
  if (format === 'field') {
    const d = base[bo];
    out[oo] = erase ? clampByte(d * (1 - strength)) : clampByte(d + (colour[0] - d) * strength * colour[3] / 255);
    return;
  }
  const n = CHANNELS[format], alpha = n - 1;
  if (lock) {
    const t = erase ? 0 : colour[3] / 255 * strength;
    for (let channel = 0; channel < alpha; channel++) out[oo + channel] = clampByte(base[bo + channel] + (colour[channel] - base[bo + channel]) * t);
    out[oo + alpha] = base[bo + alpha];
    return;
  }
  if (erase) {
    for (let channel = 0; channel < alpha; channel++) out[oo + channel] = base[bo + channel];
    out[oo + alpha] = clampByte(base[bo + alpha] * (1 - strength));
    return;
  }
  const sa = colour[3] / 255 * strength, da = base[bo + alpha] / 255;
  if (sa <= 0) {
    for (let channel = 0; channel < n; channel++) out[oo + channel] = base[bo + channel];
    return;
  }
  const oa = sa + da * (1 - sa), keep = da * (1 - sa);
  for (let channel = 0; channel < alpha; channel++) out[oo + channel] = clampByte((colour[channel] * sa + base[bo + channel] * keep) / oa);
  out[oo + alpha] = clampByte(oa * 255);
}

// One pixel, for tests and previews: the colour that painting `colour` over
// `pixel` gives, both as [r, g, b, a].
export function blend(format, pixel, colour, strength = 1, erase = false, lock = false) {
  const out = new Uint8Array(CHANNELS[format]);
  compose(format, packColour(format, pixel), 0, out, 0, normalizeColour(format, colour), strength, erase, lock);
  return pixelAt({format, data: out}, 0);
}

// A colour as the bytes one pixel of `format` stores.
function packColour(format, colour) {
  return Uint8Array.from(format === 'field' ? [colour[0]] : format === 'matte' ? [colour[0], colour[3]] : colour.slice(0, 4));
}

// Brushes ---------------------------------------------------------------------

const brushes = new Map();
// The cells a brush of `size` covers around its hot spot and, for each cell,
// its distance from the centre as 0 (centre) to 1 (edge), the value the radial
// value modes read. Even sizes extend one pixel further up and left, as in the
// asset editor's forBrushCells. A round brush keeps the cells whose centres
// lie within half the size of the brush centre.
function brushOf(size, shape) {
  size = clamp(Math.round(size) || 1, MIN_BRUSH, MAX_BRUSH);
  const key = size + shape;
  if (brushes.has(key)) return brushes.get(key);
  const start = -Math.floor(size / 2), centre = (size - 1) / 2, radius = Math.max(0.5, size / 2);
  const squareRadius = Math.max(0.5, Math.floor(size / 2));
  const cells = [], distances = [];
  for (let by = 0; by < size; by++) {
    for (let bx = 0; bx < size; bx++) {
      const dx = bx - centre, dy = by - centre;
      if ((shape === 'round' || shape === 'ring') && dx * dx + dy * dy > radius * radius) continue;
      // The ring keeps the cells of the disc that have a neighbour outside it.
      if (shape === 'ring' && size > 2 && [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([ox, oy]) => (dx + ox) ** 2 + (dy + oy) ** 2 <= radius * radius)) continue;
      if (shape === 'slash' && bx + by !== size - 1) continue;
      if (shape === 'backslash' && bx !== by) continue;
      if (shape === 'horizontal' && by !== Math.floor(size / 2)) continue;
      if (shape === 'vertical' && bx !== Math.floor(size / 2)) continue;
      cells.push(start + bx, start + by);
      distances.push(shape !== 'square' ? Math.min(1, Math.sqrt(dx * dx + dy * dy) / radius) : Math.min(1, Math.max(Math.abs(dx), Math.abs(dy)) / squareRadius));
    }
  }
  const result = {cells: Int16Array.from(cells), distances: Float32Array.from(distances)};
  brushes.set(key, result);
  return result;
}
// The pixel offsets a brush covers, as [dx0, dy0, dx1, dy1, ...].
export function footprint(size, shape = 'square') {
  return brushOf(size, shape).cells;
}

// Random numbers and patterns ---------------------------------------------------
//
// Brushes that scatter or pick values at random draw from a generator the
// stroke owns, seeded when the stroke starts, so a stroke can be replayed
// exactly and tests can fix its outcome.

// xorshift32 as a function returning numbers in [0, 1). A seed of 0 is
// replaced, because the generator never leaves 0.
export function createRandom(seed = 1) {
  let state = (seed >>> 0) || 0x9E3779B9;
  return () => {
    state = (state ^ (state << 13)) >>> 0;
    state = (state ^ (state >>> 17)) >>> 0;
    state = (state ^ (state << 5)) >>> 0;
    return state / 4294967296;
  };
}

// An integer from min to max, both included.
export const randomInt = (random, min, max) => min + Math.floor(random() * (max - min + 1));

// The asset editor's 4 × 4 ordered-dither matrix: a pixel is drawn when its
// entry is below the density level (0..16).
export const BAYER4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];
export const ditherPasses = (x, y, level) => BAYER4[y & 3][x & 3] < level;

// A stable hash of a pixel index in [0, 1), so a tween dissolve flips each
// pixel exactly once across the frames it fills.
export function hash01(index) {
  const s = Math.sin((index + 1) * 12.9898) * 43758.5453;
  return s - Math.floor(s);
}

// Value modes ------------------------------------------------------------------
//
// A value mode decides the position t (0..1) of each painted pixel between the
// first and the second colour: fixed (always the first), random, along the
// stroke (from where it started towards where the pointer is now), and radial
// (from the brush centre outwards, or from the edge inwards).

export const VALUE_MODES = ['fixed', 'random', 'along', 'radial-out', 'radial-in'];

// How far (x, y) lies from `from` towards `to`, as 0..1.
export function gradientFraction(x, y, from, to) {
  const dx = to.x - from.x, dy = to.y - from.y, lengthSq = dx * dx + dy * dy;
  return lengthSq <= 0 ? 0 : clamp(((x - from.x) * dx + (y - from.y) * dy) / lengthSq, 0, 1);
}

// The asset editor's gradientLevelAt: the rounded level between `min` and
// `max` at (x, y). Without end points the gradient runs along the top edge.
export function gradientLevelAt(x, y, width, height, from = null, to = null, min = 0, max = 255) {
  const start = from || {x: 0, y: 0}, end = to || {x: Math.max(1, width - 1), y: 0};
  return Math.round(min + (max - min) * gradientFraction(x, y, start, end));
}

// The asset editor's rangedValue, as a number between `min` and `max` that is
// not rounded. `options`: `gradient` {from, to} for 'along', `distance` (0 at
// the brush centre, 1 at its edge) for the radial modes and `random` for
// 'random'.
export function rangedValue(mode, min, max, x, y, width, height, options = {}) {
  if (mode === 'random') return min + (max - min) * (options.random ?? Math.random)();
  if (mode === 'along' && options.gradient) return min + (max - min) * gradientFraction(x, y, options.gradient.from, options.gradient.to);
  if (mode === 'radial-out') return min + (max - min) * (options.distance ?? 0);
  if (mode === 'radial-in') return min + (max - min) * (1 - (options.distance ?? 0));
  return min;
}

const mixByte = (a, b, t) => a + (b - a) * t;
// Between two [r, g, b, a] colours: colour channels by `t`, alpha by `ta`.
export function mixColours(a, b, t, ta = t) {
  return [mixByte(a[0], b[0], t), mixByte(a[1], b[1], t), mixByte(a[2], b[2], t), mixByte(a[3], b[3], ta)];
}

// Strokes ---------------------------------------------------------------------
//
// A stroke paints into the surface as the pointer moves. It keeps a copy of
// the frame from before the stroke and the highest strength each pixel has
// received, and recomputes a pixel from that copy only when the strength
// grows. So within one stroke each pixel is blended once against its value
// from before the stroke, and overlapping stamps of a low-opacity brush do not
// darken where they overlap.
//
// Options: colour and colour2 (the second colour of the value modes, noise and
// the gradient), modes {colour, alpha} (value modes, see above), erase, size,
// shape, opacity (0..1), weight (0..1, scales every strength: the share of the
// stroke that reaches a neighbouring frame), density (percent, for the dither
// pen) and seed (for the random brushes). Every pixel a stroke paints also
// obeys `mask` (a selection mask; null paints everywhere), `lockAlpha` (lock
// transparency: alpha is kept and pixels of alpha 0 are left alone; ignored
// in a Field) and `mirror` ({x, y}: the pixel is painted again at
// x' = W - 1 - x and/or y' = H - 1 - y). `pixelPerfect` thins one-pixel pen
// strokes (see stampBrush). `base` may pass a copy taken earlier, which the
// stroke then owns.
export function createStroke(s, {colour = [0, 0, 0, 255], colour2 = [0, 0, 0, 255], modes = {}, erase = false, size = 1, shape = 'square',
  opacity = 1, weight = 1, density = 50, seed = 1, type = null, mask = null, lockAlpha = false, mirror = null, pixelPerfect = false} = {}, base = null) {
  if (mask && mask.length !== s.width * s.height) throw new Error('The selection mask does not match the frame size');
  const stroke = {
    s, format: s.format, width: s.width, height: s.height,
    base: base ?? s.data.slice(),
    coverage: new Float32Array(s.width * s.height),
    colour: normalizeColour(s.format, colour), colour2: normalizeColour(s.format, colour2),
    modes: {colour: modes.colour ?? 'fixed', alpha: modes.alpha ?? 'fixed'},
    // `type` is a brush type id; it sets the tip shape and what stampBrush does.
    erase, size, shape: type ? brushType(type).shape : shape, type, opacity: clamp(opacity, 0, 1), weight: clamp(weight, 0, 1),
    density: clamp(density, 1, 100), wobble: 0,
    level: clamp(Math.round(density / 100 * 16), 0, 16),
    seed, random: createRandom(seed),
    // The line a stroke's 'along' mode runs over: {from, to}.
    gradient: null,
    // The previous stamp and the direction of travel, for the displace brush.
    lastStamp: null, motion: null,
    // The pixels changed so far, as {x0, y0, x1, y1} inclusive, or null.
    bounds: null,
    mask, lock: Boolean(lockAlpha) && s.format !== 'field',
    mirror: mirror && (mirror.x || mirror.y) ? {x: Boolean(mirror.x), y: Boolean(mirror.y)} : null,
    // The last pixels of a pixel-perfect stroke, as [x, y, painted first].
    pixelPerfect: Boolean(pixelPerfect), trail: [],
  };
  return stroke;
}

// Puts the surface back to its state before the stroke and forgets the
// coverage and the random sequence, so a shape tool can redraw its preview on
// every pointer move and a stroke can be replayed.
export function resetStroke(stroke) {
  stroke.s.data.set(stroke.base);
  stroke.coverage.fill(0);
  stroke.bounds = null;
  stroke.random = createRandom(stroke.seed);
  stroke.lastStamp = null;stroke.motion = null;stroke.wobble = 0;
  stroke.trail = [];
}

// The pixel offset when the stroke may paint (x, y) with `strength`, else -1.
// Keeps the highest strength per pixel and the changed bounds. Pixels outside
// the mask, and transparent ones under lock transparency, are never claimed.
function claim(stroke, x, y, strength) {
  const index = y * stroke.width + x;
  if (strength <= stroke.coverage[index]) return -1;
  if (stroke.mask && !stroke.mask[index]) return -1;
  if (stroke.lock) {
    const n = CHANNELS[stroke.format];
    if (stroke.base[index * n + n - 1] === 0) return -1;
  }
  stroke.coverage[index] = strength;
  const b = stroke.bounds;
  if (!b) stroke.bounds = {x0: x, y0: y, x1: x, y1: y};
  else { if (x < b.x0) b.x0 = x;if (x > b.x1) b.x1 = x;if (y < b.y0) b.y0 = y;if (y > b.y1) b.y1 = y; }
  return index;
}

// Paints one pixel of a stroke with `strength`, keeping the highest strength
// per pixel, and its mirror images. Exported for brushes that choose their
// own pixels; `colour` overrides the stroke's colour for this pixel. A mirror
// image takes the same colour, so value modes mirror too.
export function coverPixel(stroke, x, y, strength, colour = stroke.colour) {
  strength *= stroke.weight;
  paintPixel(stroke, x, y, strength, colour);
  const mirror = stroke.mirror;
  if (!mirror) return;
  const mx = stroke.width - 1 - x, my = stroke.height - 1 - y;
  if (mirror.x) paintPixel(stroke, mx, y, strength, colour);
  if (mirror.y) paintPixel(stroke, x, my, strength, colour);
  if (mirror.x && mirror.y) paintPixel(stroke, mx, my, strength, colour);
}
function paintPixel(stroke, x, y, strength, colour) {
  const index = claim(stroke, x, y, strength);
  if (index < 0) return;
  const n = CHANNELS[stroke.format];
  compose(stroke.format, stroke.base, index * n, stroke.s.data, index * n, colour, strength, stroke.erase, stroke.lock);
}

// Calls `fn(x, y, sx, sy)` for (x, y) and each of its mirror images under the
// stroke's mirror; sx and sy are -1 on a mirrored axis, so a brush that reads
// pixels around the one it paints can mirror its reach too.
function eachMirror(stroke, x, y, fn) {
  fn(x, y, 1, 1);
  const mirror = stroke.mirror;
  if (!mirror) return;
  const mx = stroke.width - 1 - x, my = stroke.height - 1 - y;
  if (mirror.x) fn(mx, y, -1, 1);
  if (mirror.y) fn(x, my, 1, -1);
  if (mirror.x && mirror.y) fn(mx, my, -1, -1);
}

// For brushes that compute a whole new pixel from the stroke's base. `make`
// gets the pixel index and the weighted strength and returns [r, g, b, a].
// Under lock transparency the pixel keeps its alpha. Mirroring is left to
// the caller (eachMirror), as the new pixel depends on where it is.
function coverWith(stroke, x, y, strength, make) {
  strength *= stroke.weight;
  const index = claim(stroke, x, y, strength);
  if (index < 0) return;
  const colour = normalizeColour(stroke.format, make(index, strength));
  if (stroke.lock) colour[3] = pixelAt({format: stroke.format, data: stroke.base}, index)[3];
  setPixel(stroke.s, index, colour);
}

// Puts a pixel and its mirror images back as they were before the stroke and
// lets the stroke paint them again.
function restorePixel(stroke, x, y) {
  if (!inBounds(stroke, x, y)) return;
  const n = CHANNELS[stroke.format];
  eachMirror(stroke, x, y, (px, py) => {
    const index = py * stroke.width + px;
    stroke.s.data.set(stroke.base.subarray(index * n, index * n + n), index * n);
    stroke.coverage[index] = 0;
  });
}

const inBounds = (stroke, x, y) => x >= 0 && y >= 0 && x < stroke.width && y < stroke.height;

// The colour of one pixel under the stroke's value modes. `distance` is the
// pixel's distance from the brush centre (0..1).
export function modeColour(stroke, x, y, distance = 0) {
  const {modes} = stroke;
  if (modes.colour === 'fixed' && modes.alpha === 'fixed') return stroke.colour;
  const options = {gradient: stroke.gradient, distance, random: stroke.random};
  const t = rangedValue(modes.colour, 0, 1, x, y, stroke.width, stroke.height, options);
  const ta = rangedValue(modes.alpha, 0, 1, x, y, stroke.width, stroke.height, options);
  return normalizeColour(stroke.format, mixColours(stroke.colour, stroke.colour2, t, ta));
}

// A random colour between the stroke's two colours; colour and alpha draw
// separately.
export function noiseColour(stroke) {
  const t = stroke.random(), ta = stroke.random();
  return normalizeColour(stroke.format, mixColours(stroke.colour, stroke.colour2, t, ta));
}

// One brush stamp centred on (x, y). `size` and `strength` default to the
// stroke's own and let pen pressure vary them per stamp. `dither` leaves out
// the pixels the ordered-dither matrix does not pass at the stroke's density.
// `noise` gives each pixel a random colour between the two.
function stampCells(stroke, x, y, size, strength, {dither = false, noise = false, hatch = 0} = {}) {
  if (strength <= 0) return;
  const {cells, distances} = brushOf(size, stroke.shape), {width, height} = stroke;
  const varying = stroke.modes.colour !== 'fixed' || stroke.modes.alpha !== 'fixed';
  for (let index = 0; index < cells.length; index += 2) {
    const px = x + cells[index], py = y + cells[index + 1];
    if (px < 0 || py < 0 || px >= width || py >= height) continue;
    if (dither && !ditherPasses(px, py, stroke.level)) continue;
    if (hatch && (px + py) % hatch) continue;
    const colour = noise ? noiseColour(stroke) : varying ? modeColour(stroke, px, py, distances[index / 2]) : stroke.colour;
    coverPixel(stroke, px, py, strength, colour);
  }
}

export function stamp(stroke, x, y, size = stroke.size, strength = stroke.opacity) {
  stampCells(stroke, x, y, size, strength);
}
export function stampDither(stroke, x, y, size = stroke.size, strength = stroke.opacity) {
  stampCells(stroke, x, y, size, strength, {dither: true});
}
export function stampNoise(stroke, x, y, size = stroke.size, strength = stroke.opacity) {
  stampCells(stroke, x, y, size, strength, {noise: true});
}

// Diagonal stripes that stay in place on the canvas, so strokes that overlap
// continue each other's lines. The density sets how close the stripes are:
// every 2nd pixel at 100 % down to every 8th at the lowest.
export function stampHatch(stroke, x, y, size = stroke.size, strength = stroke.opacity) {
  stampCells(stroke, x, y, size, strength, {hatch: Math.round(8 - 6 * (stroke.density - 1) / 99)});
}

// A rough hand-made line. The width drifts as the stroke goes on, single
// pixels are left out and a few land just outside. Which pixels are left out
// depends on their place on the canvas, so later stamps of the same stroke do
// not fill them in again.
export function stampJiggle(stroke, x, y, size = stroke.size, strength = stroke.opacity) {
  if (strength <= 0) return;
  const random = stroke.random;
  stroke.wobble = clamp(stroke.wobble + (random() - 0.5) * 0.25, -0.35, 0.35);
  const wide = clamp(Math.round(size * (1 + stroke.wobble)), MIN_BRUSH, MAX_BRUSH);
  const {cells, distances} = brushOf(wide, 'round'), {width, height} = stroke;
  const varying = stroke.modes.colour !== 'fixed' || stroke.modes.alpha !== 'fixed';
  for (let index = 0; index < cells.length; index += 2) {
    const px = x + cells[index], py = y + cells[index + 1];
    if (px < 0 || py < 0 || px >= width || py >= height) continue;
    if (size > 1 && hash01(py * width + px + stroke.seed % 9973) < 0.07) continue;
    coverPixel(stroke, px, py, strength, varying ? modeColour(stroke, px, py, distances[index / 2]) : stroke.colour);
  }
  // Stray pixels one or two pixels outside the edge.
  const reach = wide / 2 + 1 + random() * 1.5, angle = random() * Math.PI * 2;
  if (random() < 0.3) {
    const px = Math.round(x + Math.cos(angle) * reach), py = Math.round(y + Math.sin(angle) * reach);
    if (inBounds(stroke, px, py)) coverPixel(stroke, px, py, strength, varying ? modeColour(stroke, px, py, 1) : stroke.colour);
  }
}

// One stamp of the stroke's brush type (see BRUSH_TYPES). A pixel-perfect
// stroke of size 1 keeps its line one pixel thin: when its last three pixels
// form an L, the corner pixel is put back as it was before the stroke. The
// scattering types are left as they are.
export function stampBrush(stroke, x, y, size = stroke.size, strength = stroke.opacity) {
  const type = stroke.type;
  const perfect = stroke.pixelPerfect && Math.round(size) <= 1 && type !== 'spray' && type !== 'jiggle';
  // Only a pixel this stamp paints first may be put back, so a stroke that
  // crosses itself keeps the line it crosses.
  const fresh = perfect && inBounds(stroke, x, y) && !stroke.coverage[y * stroke.width + x];
  if (type === 'dither') stampDither(stroke, x, y, size, strength);
  else if (type === 'spray') stampSpray(stroke, x, y, size, strength);
  else if (type === 'jiggle') stampJiggle(stroke, x, y, size, strength);
  else if (type === 'hatch') stampHatch(stroke, x, y, size, strength);
  else if (type === 'noise' && !stroke.erase) stampNoise(stroke, x, y, size, strength);
  else stamp(stroke, x, y, size, strength);
  if (perfect) pixelPerfectStep(stroke, x, y, fresh);
  else stroke.trail = [];
}

function pixelPerfectStep(stroke, x, y, fresh) {
  const trail = stroke.trail, last = trail.at(-1);
  if (last && last[0] === x && last[1] === y) return;
  trail.push([x, y, fresh]);
  if (trail.length > 3) trail.shift();
  if (trail.length < 3) return;
  const [a, b, c] = trail;
  // a and c touch diagonally and b shares a row with one and a column with
  // the other: b is the corner of the L.
  const corner = Math.abs(a[0] - c[0]) === 1 && Math.abs(a[1] - c[1]) === 1
    && ((b[0] === a[0] && b[1] === c[1]) || (b[1] === a[1] && b[0] === c[0]));
  if (!corner || !b[2]) return;
  restorePixel(stroke, b[0], b[1]);
  trail.splice(1, 1);
}

// The asset editor's sprayStamp: a scatter of single pixels in a square of
// twice the brush size around (x, y), about 58 % of up to 192 tries. The
// random numbers are drawn in a fixed order, so a seeded stroke is exact.
export function stampSpray(stroke, x, y, size = stroke.size, strength = stroke.opacity) {
  if (strength <= 0) return;
  const radius = Math.max(2, size * 2), count = Math.min(192, Math.max(8, size * size * 2)), random = stroke.random;
  const varying = stroke.modes.colour !== 'fixed' || stroke.modes.alpha !== 'fixed';
  for (let i = 0; i < count; i++) {
    const skip = random() > 0.58;
    if (skip) continue;
    const dx = randomInt(random, -radius, radius), dy = randomInt(random, -radius, radius);
    const px = x + dx, py = y + dy;
    if (!inBounds(stroke, px, py)) continue;
    coverPixel(stroke, px, py, strength, varying ? modeColour(stroke, px, py, Math.min(1, Math.max(Math.abs(dx), Math.abs(dy)) / radius)) : stroke.colour);
  }
}

// Mixes two pixels ([r, g, b, a]) by `t`. Matte and Image mix premultiplied,
// so a transparent pixel's colour does not tint the result.
export function mixPixels(format, a, b, t) {
  if (format === 'field') return [mixByte(a[0], b[0], t), 0, 0, 255].map(clampByte);
  const aa = a[3] / 255, ba = b[3] / 255, alpha = aa + (ba - aa) * t;
  if (alpha <= 0) return [a[0], a[1], a[2], 0];
  const channel = index => (a[index] * aa * (1 - t) + b[index] * ba * t) / alpha;
  return [channel(0), channel(1), channel(2), alpha * 255].map(clampByte);
}

// The asset editor's blurredPixel: the average of the 3 × 3 pixels around
// (x, y) read from `data` (a frame of `format` and size), per channel and
// weighted by alpha so transparent neighbours do not darken the colour. The
// alpha is the plain average. Returns [r, g, b, a], or the pixel itself when
// every neighbour is transparent.
export function blurredPixel(format, data, width, height, x, y) {
  const s = {format, width, height, data};
  let sum = [0, 0, 0], alpha = 0, count = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const px = x + dx, py = y + dy;
      if (px < 0 || py < 0 || px >= width || py >= height) continue;
      const pixel = pixelAt(s, py * width + px);
      count++;
      alpha += pixel[3];
      for (let channel = 0; channel < 3; channel++) sum[channel] += pixel[channel] * pixel[3];
    }
  }
  if (format === 'field') return [clampByte(sum[0] / (alpha || 1)), 0, 0, 255];
  if (alpha <= 0) return pixelAt(s, y * width + x);
  return [...sum.map(value => clampByte(value / alpha)), clampByte(alpha / count)];
}

// Blur and smudge: each pixel under the brush moves towards the average of
// its neighbourhood in the frame as it was before the stroke.
export function stampBlur(stroke, x, y, size = stroke.size, strength = stroke.opacity) {
  if (strength <= 0) return;
  const cells = footprint(size, stroke.shape), {width, height, format} = stroke;
  for (let index = 0; index < cells.length; index += 2) {
    const px = x + cells[index], py = y + cells[index + 1];
    if (!inBounds(stroke, px, py)) continue;
    eachMirror(stroke, px, py, (tx, ty) => coverWith(stroke, tx, ty, strength, (offset, weighted) => {
      const here = pixelAt({format, data: stroke.base}, offset);
      return mixPixels(format, here, blurredPixel(format, stroke.base, width, height, tx, ty), weighted);
    }));
  }
}

// The asset editor's displaceStamp: pixels under the brush take the value of
// the pixel behind them along the direction the pointer is moving, by up to
// size / 16 pixels, fading towards the brush edge. The first stamp of a
// stroke only learns the direction.
export function stampDisplace(stroke, x, y, size = stroke.size, strength = stroke.opacity) {
  const previous = stroke.lastStamp;
  if (!previous || previous.x !== x || previous.y !== y) {
    if (previous) {
      const dx = x - previous.x, dy = y - previous.y, length = Math.hypot(dx, dy);
      stroke.motion = {dx: dx / length, dy: dy / length};
    }
    stroke.lastStamp = {x, y};
  }
  const motion = stroke.motion;
  if (!motion || strength <= 0) return;
  const {cells, distances} = brushOf(size, stroke.shape), {width, format} = stroke;
  const maxShift = Math.max(1, Math.round(clamp(Math.round(size) || 1, MIN_BRUSH, MAX_BRUSH) / 16)), amount = strength * stroke.weight;
  for (let index = 0; index < cells.length; index += 2) {
    const px = x + cells[index], py = y + cells[index + 1];
    if (!inBounds(stroke, px, py)) continue;
    const falloff = Math.max(0, 1 - distances[index / 2]);
    const shiftX = Math.round(motion.dx * maxShift * falloff * amount), shiftY = Math.round(motion.dy * maxShift * falloff * amount);
    if (!shiftX && !shiftY) continue;
    // A mirror image pulls from the mirrored direction.
    eachMirror(stroke, px, py, (tx, ty, mx, my) => {
      const sx = tx - mx * shiftX, sy = ty - my * shiftY;
      if (!inBounds(stroke, sx, sy)) return;
      // Claimed by the size of the shift, so a stamp nearer the centre wins.
      // Under lock transparency the pulled pixel goes over the one here by
      // its own alpha (source-atop), so a transparent one changes nothing:
      // its colour channels are hidden, often black.
      coverWith(stroke, tx, ty, falloff * strength, offset => {
        const pulled = pixelAt({format, data: stroke.base}, sy * width + sx);
        return stroke.lock ? blend(format, pixelAt({format, data: stroke.base}, offset), pulled, 1, false, true) : pulled;
      });
    });
  }
}

// The cells of a Bresenham line from (x0, y0) to (x1, y1), both included.
export function linePoints(x0, y0, x1, y1) {
  const points = [];
  const dx = Math.abs(x1 - x0), sx = x0 < x1 ? 1 : -1, dy = -Math.abs(y1 - y0), sy = y0 < y1 ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    points.push([x0, y0]);
    if (x0 === x1 && y0 === y1) return points;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy;x0 += sx; }
    if (e2 <= dx) { err += dx;y0 += sy; }
  }
}

// Stamps along a line. `from` and `to` are {x, y, size, strength}; size and
// strength are interpolated along the line, so pen pressure changes smoothly
// between two pointer events. `stampFn` lets other brush tools reuse the walk.
export function strokeLine(stroke, from, to, stampFn = stamp) {
  const points = linePoints(from.x, from.y, to.x, to.y), last = Math.max(1, points.length - 1);
  const size0 = from.size ?? stroke.size, size1 = to.size ?? size0;
  const strength0 = from.strength ?? stroke.opacity, strength1 = to.strength ?? strength0;
  points.forEach(([x, y], index) => {
    const t = index / last;
    stampFn(stroke, x, y, Math.max(1, Math.round(size0 + (size1 - size0) * t)), strength0 + (strength1 - strength0) * t);
  });
}

// Corners in what is drawn ------------------------------------------------------
//
// A corner is a pixel vertex where a hard edge turns: of the four half-edges
// that meet there (left, right, up, down), at least one horizontal and one
// vertical have a strong contrast between the pixels on their two sides.
// Contrast is the largest difference of the premultiplied channels and the
// alpha, so black on white, white on transparent and black on transparent
// all count fully, and soft gradients do not.

// A pixel as premultiplied [r, g, b, a]. Positions outside the frame read the
// nearest pixel inside, so the frame's own border is never an edge.
function inkAt(s, x, y) {
  x = clamp(x, 0, s.width - 1);y = clamp(y, 0, s.height - 1);
  const n = CHANNELS[s.format], i = (y * s.width + x) * n, d = s.data;
  if (n === 4) { const a = d[i + 3] / 255;return [d[i] * a, d[i + 1] * a, d[i + 2] * a, d[i + 3]]; }
  if (n === 2) { const g = d[i] * d[i + 1] / 255;return [g, g, g, d[i + 1]]; }
  return [d[i], d[i], d[i], 255];
}
const contrastOf = (p, q) => Math.max(Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]), Math.abs(p[2] - q[2]), Math.abs(p[3] - q[3])) / 255;
const CORNER_REACH = 8;
// The corner nearest to (fx, fy) within `radius` pixels, as {x, y, score}
// with x and y on pixel edges (0 is the left side of pixel 0), or null.
//
// The score is the contrast at the corner, raised by how far the two edges
// run straight from it and lowered by the distance from (fx, fy). A real
// corner of a shape has long straight edges; the steps of a rounded corner or
// of a diagonal line have edges of one or two pixels, so they lose against a
// real corner nearby but are still found when nothing better is around.
export function findCorner(s, fx, fy, radius, threshold = 0.3) {
  const {width, height} = s;
  // How far the hard edge runs from vertex (x, y) in one direction, and its
  // contrast at the vertex. (ax, ay) and (bx, by) are the two pixels across
  // the edge at the vertex, (sx, sy) the step along it.
  const arm = (ax, ay, bx, by, sx, sy) => {
    let length = 0, first = 0;
    for (let i = 0; i < CORNER_REACH; i++) {
      const px = ax + sx * i, py = ay + sy * i, qx = bx + sx * i, qy = by + sy * i;
      if (px < 0 || py < 0 || qx < 0 || qy < 0 || px >= width || py >= height || qx >= width || qy >= height) break;
      const c = contrastOf(inkAt(s, px, py), inkAt(s, qx, qy));
      if (c <= threshold) break;
      if (!i) first = c;
      length++;
    }
    return {length, first};
  };
  let best = null;
  for (let y = Math.max(1, Math.ceil(fy - radius)); y <= Math.min(height - 1, Math.floor(fy + radius)); y++) {
    for (let x = Math.max(1, Math.ceil(fx - radius)); x <= Math.min(width - 1, Math.floor(fx + radius)); x++) {
      const distance = Math.hypot(x - fx, y - fy);
      if (distance > radius) continue;
      const right = arm(x, y - 1, x, y, 1, 0), left = arm(x - 1, y - 1, x - 1, y, -1, 0);
      const down = arm(x - 1, y, x, y, 0, 1), up = arm(x - 1, y - 1, x, y - 1, 0, -1);
      const h = right.length >= left.length ? right : left, v = down.length >= up.length ? down : up;
      if (!h.length || !v.length) continue;
      // An edge that only crosses another one straight is not a corner of either.
      const sharp = Math.min(h.length, v.length, 6) / 6;
      const score = Math.min(h.first, v.first) * (0.35 + 0.65 * sharp) * (1 - 0.6 * distance / radius);
      if (!best || score > best.score) best = {x, y, score};
    }
  }
  return best;
}

// The straight hard edges nearest to (fx, fy) within `radius` pixels, as
// {x, y}: `y` is the pixel edge of a horizontal edge crossing the pointer's
// column, `x` that of a vertical edge crossing its row, and each is null when
// there is none. An edge counts when it is hard on at least two pixels in a
// row, so single specks do not catch the pointer.
export function findEdges(s, fx, fy, radius, threshold = 0.3) {
  const {width, height} = s, cx = clamp(Math.floor(fx), 0, width - 1), cy = clamp(Math.floor(fy), 0, height - 1);
  const hard = (ax, ay, bx, by) => ax >= 0 && ay >= 0 && bx < width && by < height && ax < width && ay < height && bx >= 0 && by >= 0
    && contrastOf(inkAt(s, ax, ay), inkAt(s, bx, by)) > threshold;
  let x = null, y = null;
  for (let edge = Math.max(1, Math.ceil(fy - radius)); edge <= Math.min(height - 1, Math.floor(fy + radius)); edge++) {
    const across = column => hard(column, edge - 1, column, edge);
    if (across(cx) && (across(cx - 1) || across(cx + 1)) && (y === null || Math.abs(edge - fy) < Math.abs(y - fy))) y = edge;
  }
  for (let edge = Math.max(1, Math.ceil(fx - radius)); edge <= Math.min(width - 1, Math.floor(fx + radius)); edge++) {
    const across = row => hard(edge - 1, row, edge, row);
    if (across(cy) && (across(cy - 1) || across(cy + 1)) && (x === null || Math.abs(edge - fx) < Math.abs(x - fx))) x = edge;
  }
  return {x, y};
}

// Shapes ------------------------------------------------------------------------

// The box a shape tool draws in for a drag from `from` to `to`, as {from, to}
// with both corners included. `constrain` makes it square, as large as the
// longer side of the drag; `fromCentre` makes `from` its centre, so the box
// reaches as far on the other side.
export function shapeBox(from, to, {constrain = false, fromCentre = false} = {}) {
  let dx = to.x - from.x, dy = to.y - from.y;
  if (constrain) {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    dx = dx < 0 ? -side : side;dy = dy < 0 ? -side : side;
  }
  if (fromCentre) return {from: {x: from.x - dx, y: from.y - dy}, to: {x: from.x + dx, y: from.y + dy}};
  return {from: {x: from.x, y: from.y}, to: {x: from.x + dx, y: from.y + dy}};
}

const sizeOf = stroke => clamp(Math.round(stroke.size) || 1, MIN_BRUSH, MAX_BRUSH);

// A rectangle between two corners, both included. Filled, like the asset
// editor's drawSquare, it ignores the brush size; with `outline` it is a
// border as wide as the brush size inside the box.
export function strokeRect(stroke, from, to, {outline = false} = {}) {
  const bx0 = Math.min(from.x, to.x), bx1 = Math.max(from.x, to.x), by0 = Math.min(from.y, to.y), by1 = Math.max(from.y, to.y);
  if (bx1 < 0 || bx0 >= stroke.width || by1 < 0 || by0 >= stroke.height) return;
  const x0 = Math.max(0, bx0), x1 = Math.min(stroke.width - 1, bx1), y0 = Math.max(0, by0), y1 = Math.min(stroke.height - 1, by1);
  const border = outline ? sizeOf(stroke) : Infinity;
  for (let y = y0; y <= y1; y++) {
    const edgeRow = y - by0 < border || by1 - y < border;
    for (let x = x0; x <= x1; x++) {
      if (edgeRow || x - bx0 < border || bx1 - x < border) coverPixel(stroke, x, y, stroke.opacity);
    }
  }
}

// The cells of the midpoint ellipse in the box from (x0, y0) to (x1, y1),
// both included, as [[x, y], ...] with possible repeats. This is Zingl's
// form of the algorithm for a box, which draws even sizes, whose centre lies
// between pixels, as symmetrically as odd ones.
export function ellipsePoints(x0, y0, x1, y1) {
  if (x0 > x1) [x0, x1] = [x1, x0];
  if (y0 > y1) [y0, y1] = [y1, y0];
  const points = [], a = x1 - x0, b = y1 - y0, odd = b & 1;
  let dx = 4 * (1 - a) * b * b, dy = 4 * (odd + 1) * a * a, err = dx + dy + odd * a * a;
  const a8 = 8 * a * a, b8 = 8 * b * b;
  y0 += (b + 1) >> 1;y1 = y0 - odd;
  do {
    points.push([x1, y0], [x0, y0], [x0, y1], [x1, y1]);
    const e2 = 2 * err;
    if (e2 <= dy) { y0++;y1--;err += dy += a8; }
    if (e2 >= dx || 2 * err > dy) { x0++;x1--;err += dx += b8; }
  } while (x0 <= x1);
  // A flat ellipse stops before its tips; finish them.
  while (y0 - y1 <= b) {
    points.push([x0 - 1, y0], [x1 + 1, y0++], [x0 - 1, y1], [x1 + 1, y1--]);
  }
  return points;
}

// Per row of the ellipse in a box, the first and last cell: a Map from y to
// [x0, x1]. The rows of a filled ellipse.
function ellipseRows(x0, y0, x1, y1) {
  const rows = new Map();
  for (const [x, y] of ellipsePoints(x0, y0, x1, y1)) {
    const row = rows.get(y);
    if (!row) rows.set(y, [x, x]);
    else { if (x < row[0]) row[0] = x;if (x > row[1]) row[1] = x; }
  }
  return rows;
}

// A midpoint ellipse in the box between two corners, both included: filled,
// or an outline. An outline of size 1 is the plain midpoint ellipse; a wider
// brush makes a band that wide inside the box: the pixels of the filled
// ellipse that lie within the brush size of its edge, that is, nearer than
// size + 0.5 (between centres) to a pixel outside it. An ellipse shrunk by
// the size on every side would leave the band thinner near the ends of a
// long axis.
export function strokeEllipse(stroke, from, to, {filled = false} = {}) {
  const bx0 = Math.min(from.x, to.x), bx1 = Math.max(from.x, to.x), by0 = Math.min(from.y, to.y), by1 = Math.max(from.y, to.y);
  const paint = (x, y) => { if (inBounds(stroke, x, y)) coverPixel(stroke, x, y, stroke.opacity); };
  const border = sizeOf(stroke);
  if (!filled && border === 1) {
    for (const [x, y] of ellipsePoints(bx0, by0, bx1, by1)) paint(x, y);
    return;
  }
  const rows = ellipseRows(bx0, by0, bx1, by1);
  // reach[dy + border]: how far along a row `dy` away a pixel reaches the
  // outside, the largest dx with dx² + dy² < (border + 0.5)².
  const reach = Array.from({length: 2 * border + 1}, (_, index) => Math.floor(Math.sqrt(border * border + border - (index - border) ** 2)));
  for (const [y, [start, end]] of rows) {
    if (y < 0 || y >= stroke.height) continue;
    // The ellipse is convex, so the hole of a row is one run: the cells
    // farther than the reach from the ends of every row near it. A row
    // beyond the box is all outside, and leaves no hole.
    let first = Infinity, last = -Infinity;
    if (!filled) {
      first = -Infinity;last = Infinity;
      for (let dy = -border; dy <= border; dy++) {
        const row = rows.get(y + dy), dx = reach[dy + border];
        if (!row) { first = Infinity;break; }
        first = Math.max(first, row[0] + dx);last = Math.min(last, row[1] - dx);
      }
    }
    for (let x = Math.max(0, start); x <= Math.min(stroke.width - 1, end); x++) {
      if (x < first || x > last) paint(x, y);
    }
  }
}

// The asset editor's drawGradient: every pixel of the frame is painted with
// the colour at its place on the line from `from` to `to`, running from the
// stroke's first colour (colour and alpha) to its second.
export function drawGradient(stroke, from, to) {
  for (let y = 0; y < stroke.height; y++) {
    for (let x = 0; x < stroke.width; x++) {
      const colour = normalizeColour(stroke.format, mixColours(stroke.colour, stroke.colour2, gradientFraction(x, y, from, to)));
      coverPixel(stroke, x, y, stroke.opacity, colour);
    }
  }
}

// Fill and pick ---------------------------------------------------------------

export function inside(s, x, y) {
  return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < s.width && y < s.height;
}

// How far apart two colours are for the wand, fill and replace colour: the
// largest difference of the channels the format stores, alpha included, as
// 0..255. Two fully transparent colours are the same colour, whatever their
// hidden channels hold (the eraser keeps them).
export function colourDistance(format, a, b) {
  const p = packColour(format, normalizeColour(format, a)), q = packColour(format, normalizeColour(format, b));
  if (p.length > 1 && p.at(-1) === 0 && q.at(-1) === 0) return 0;
  let distance = 0;
  for (let channel = 0; channel < p.length; channel++) distance = Math.max(distance, Math.abs(p[channel] - q[channel]));
  return distance;
}

// Whether the pixel at `index` lies within `tolerance` of the packed colour
// `target`, as colourDistance measures it.
function near(data, index, n, target, tolerance) {
  if (n > 1 && data[index * n + n - 1] === 0 && target[n - 1] === 0) return true;
  for (let channel = 0; channel < n; channel++) if (Math.abs(data[index * n + channel] - target[channel]) > tolerance) return false;
  return true;
}

// The magic wand: a mask of the pixels within `tolerance` (see
// colourDistance) of the pixel at (x, y). With `contiguous` only those
// reached from it through 4-connected matching pixels, else every matching
// pixel of the frame. `within`, a mask, limits the region; a start outside
// it, or outside the frame, gives an empty mask.
export function wandMask(s, x, y, {tolerance = 0, contiguous = true, within = null} = {}) {
  const {width, height, data} = s, n = CHANNELS[s.format], mask = createMask(width, height);
  if (!inside(s, x, y) || (within && !within[y * width + x])) return mask;
  const start = y * width + x, target = data.slice(start * n, start * n + n);
  tolerance = clamp(Math.round(tolerance) || 0, 0, 255);
  const matches = index => (!within || within[index]) && near(data, index, n, target, tolerance);
  if (!contiguous) {
    for (let index = 0; index < width * height; index++) if (matches(index)) mask[index] = 1;
    return mask;
  }
  // Each pixel is queued at most once, so the walk ends whatever matches.
  const queued = createMask(width, height), stack = [start];
  queued[start] = 1;
  const visit = index => { if (!queued[index]) { queued[index] = 1;stack.push(index); } };
  while (stack.length) {
    const index = stack.pop();
    if (!matches(index)) continue;
    mask[index] = 1;
    const cx = index % width, cy = (index - cx) / width;
    if (cx > 0) visit(index - 1);
    if (cx < width - 1) visit(index + 1);
    if (cy > 0) visit(index - width);
    if (cy < height - 1) visit(index + width);
  }
  return mask;
}

// Fill from (x, y): the pixels the wand would select with `tolerance` and
// `contiguous`, inside `mask` when there is one, are painted or erased with
// `opacity` like a stroke, each against its own value. `lockAlpha` keeps
// alpha and leaves transparent pixels alone. Returns the number of pixels
// changed.
export function floodFill(s, x, y, {colour = [0, 0, 0, 255], erase = false, opacity = 1, tolerance = 0, contiguous = true, mask = null,
  lockAlpha = false} = {}) {
  if (!inside(s, x, y)) return 0;
  const region = wandMask(s, x, y, {tolerance, contiguous, within: mask});
  const n = CHANNELS[s.format], data = s.data, paint = normalizeColour(s.format, colour), strength = clamp(opacity, 0, 1);
  const lock = lockAlpha && s.format !== 'field', before = new Uint8Array(n);
  let changed = 0;
  for (let index = 0; index < region.length; index++) {
    if (!region[index] || (lock && data[index * n + n - 1] === 0)) continue;
    before.set(data.subarray(index * n, index * n + n));
    compose(s.format, before, 0, data, index * n, paint, strength, erase, lock);
    for (let channel = 0; channel < n; channel++) if (data[index * n + channel] !== before[channel]) { changed++;break; }
  }
  return changed;
}

// Replace colour: every pixel within `tolerance` of `from` (see
// colourDistance), inside `mask` when there is one, becomes `to`. With
// `lockAlpha` only the colour changes and transparent pixels are left alone.
// Returns the number of pixels changed.
export function replaceColour(s, from, to, {tolerance = 0, mask = null, lockAlpha = false} = {}) {
  const n = CHANNELS[s.format], data = s.data, target = packColour(s.format, normalizeColour(s.format, from));
  const paint = packColour(s.format, normalizeColour(s.format, to)), lock = lockAlpha && s.format !== 'field';
  tolerance = clamp(Math.round(tolerance) || 0, 0, 255);
  let changed = 0;
  for (let index = 0; index < s.width * s.height; index++) {
    if ((mask && !mask[index]) || !near(data, index, n, target, tolerance)) continue;
    if (lock && data[index * n + n - 1] === 0) continue;
    let differs = false;
    for (let channel = 0; channel < (lock ? n - 1 : n); channel++) {
      if (data[index * n + channel] !== paint[channel]) { data[index * n + channel] = paint[channel];differs = true; }
    }
    if (differs) changed++;
  }
  return changed;
}

export const REPLACE_SCOPES = ['drawing', 'edge', 'all'];

// The drawings Replace colour changes, each once: the active drawing, the
// drawings the edge shows (`edgeIds`, in order of appearance) or every
// drawing (`allIds`). Empty cels (null) are skipped.
export function replaceTargets(scope, activeId, edgeIds = [], allIds = []) {
  const ids = scope === 'all' ? allIds : scope === 'edge' ? edgeIds : [activeId];
  return [...new Set(ids)].filter(id => id !== null && id !== undefined);
}

// The colour of one pixel, or null outside the surface.
export function pick(s, x, y) {
  return inside(s, x, y) ? pixelAt(s, y * s.width + x) : null;
}

// Selection masks -------------------------------------------------------------
//
// A selection is a mask: a Uint8Array of width × height bytes, 1 where a
// pixel is selected and 0 where it is not. Everything that reads a mask takes
// any non-zero byte as selected, and a null mask as no selection, which
// leaves every pixel free to change.

export const SELECTION_MODES = ['replace', 'add', 'subtract'];

// An empty mask, or with `all` a mask selecting the whole frame (Select all;
// None is the empty one).
export function createMask(width, height, all = false) {
  const mask = new Uint8Array(width * height);
  if (all) mask.fill(1);
  return mask;
}

// The rectangle {x, y, w, h} as a mask, clipped to the frame.
export function rectMask(width, height, rect) {
  const mask = createMask(width, height), r = clipRect({width, height}, rect);
  if (r) for (let y = r.y; y < r.y + r.h; y++) mask.fill(1, y * width + r.x, y * width + r.x + r.w);
  return mask;
}

export function invertMask(mask) {
  return mask.map(value => value ? 0 : 1);
}

// A new selection `next` combined with the `current` one (null when there is
// none) by a selection mode: replace, add or subtract.
export function combineMasks(current, next, mode = 'replace') {
  if (mode === 'add' && current) return current.map((value, index) => value || next[index] ? 1 : 0);
  if (mode === 'subtract') return current ? current.map((value, index) => value && !next[index] ? 1 : 0) : new Uint8Array(next.length);
  return next.map(value => value ? 1 : 0);
}

// The smallest rectangle {x, y, w, h} holding every selected pixel, or null
// when nothing is selected.
export function maskBounds(mask, width) {
  let x0 = width, y0 = Infinity, x1 = -1, y1 = -1;
  for (let index = 0; index < mask.length; index++) {
    if (!mask[index]) continue;
    const x = index % width, y = (index - x) / width;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    y1 = y;
  }
  return x1 < 0 ? null : {x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1};
}

// The lasso: the pixels whose centres lie inside the closed path `points`
// ([{x, y}], closed from the last point back to the first) by the even-odd
// rule. Points are in canvas units, where pixel (x, y) covers x..x+1 and
// y..y+1, so its centre is (x + 0.5, y + 0.5).
export function lassoMask(width, height, points) {
  const mask = createMask(width, height);
  if (!points || points.length < 3) return mask;
  const crossings = [];
  for (let y = 0; y < height; y++) {
    const cy = y + 0.5;
    crossings.length = 0;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const a = points[j], b = points[i];
      if ((a.y <= cy) !== (b.y <= cy)) crossings.push(a.x + (cy - a.y) * (b.x - a.x) / (b.y - a.y));
    }
    crossings.sort((p, q) => p - q);
    // A centre is inside between an odd crossing and the next one:
    // crossings[k] <= x + 0.5 < crossings[k + 1].
    for (let k = 0; k + 1 < crossings.length; k += 2) {
      const from = Math.max(0, Math.ceil(crossings[k] - 0.5)), to = Math.min(width, Math.ceil(crossings[k + 1] - 0.5));
      if (to > from) mask.fill(1, y * width + from, y * width + to);
    }
  }
  return mask;
}

// One tap of the polygon lasso. A tap within `closeDistance` of the first
// point closes the polygon once it has three points; a tap that close to the
// last point adds nothing, so a double tap does not leave a zero-length side.
// Returns {points, closed}; `points` is a new array when one was added.
export function addPolygonPoint(points, point, closeDistance = 0) {
  const first = points[0], last = points.at(-1);
  const close = (p, q) => Math.hypot(p.x - q.x, p.y - q.y) <= closeDistance;
  if (points.length >= 3 && close(point, first)) return {points, closed: true};
  if (last && close(point, last)) return {points, closed: false};
  return {points: [...points, {x: point.x, y: point.y}], closed: false};
}

// The outline of a selection, for marching ants: the pixel edges between a
// selected and an unselected pixel (or the frame's border), joined into
// straight runs, as [x0, y0, x1, y1] in canvas units.
export function maskOutline(mask, width, height) {
  const at = (x, y) => x >= 0 && y >= 0 && x < width && y < height && Boolean(mask[y * width + x]);
  const segments = [];
  for (let y = 0; y <= height; y++) {
    let start = -1;
    for (let x = 0; x <= width; x++) {
      const edge = x < width && at(x, y - 1) !== at(x, y);
      if (edge && start < 0) start = x;
      if (!edge && start >= 0) { segments.push([start, y, x, y]);start = -1; }
    }
  }
  for (let x = 0; x <= width; x++) {
    let start = -1;
    for (let y = 0; y <= height; y++) {
      const edge = y < height && at(x - 1, y) !== at(x, y);
      if (edge && start < 0) start = y;
      if (!edge && start >= 0) { segments.push([x, start, x, y]);start = -1; }
    }
  }
  return segments;
}

// Rectangles and clips -----------------------------------------------------------
//
// A rectangle {x, y, w, h} lies inside the surface. A clip is a surface of
// its own, so it can be pasted into any frame of any edge, and into an
// animation of another format. A clip copied through a mask carries its own
// `mask` (clip width × height) of the pixels that belong to it.

// The rectangle spanned by two cells, both included, clipped to the surface.
// Null when it lies entirely outside.
export function rectFrom(s, a, b) {
  const x0 = Math.max(0, Math.min(a.x, b.x)), y0 = Math.max(0, Math.min(a.y, b.y));
  const x1 = Math.min(s.width - 1, Math.max(a.x, b.x)), y1 = Math.min(s.height - 1, Math.max(a.y, b.y));
  if (x1 < x0 || y1 < y0) return null;
  return {x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1};
}

export function clipRect(s, rect) {
  return rect && rectFrom(s, {x: rect.x, y: rect.y}, {x: rect.x + rect.w - 1, y: rect.y + rect.h - 1});
}

export function copyRect(s, rect) {
  const r = clipRect(s, rect);
  if (!r) return null;
  const n = CHANNELS[s.format];
  const data = new Uint8Array(r.w * r.h * n);
  for (let row = 0; row < r.h; row++) {
    const from = ((r.y + row) * s.width + r.x) * n;
    data.set(s.data.subarray(from, from + r.w * n), row * r.w * n);
  }
  return surface(s.format, r.w, r.h, data);
}

// Clears to transparent, or to 0 in a Field.
export function clearRect(s, rect) {
  const r = clipRect(s, rect);
  if (!r) return;
  const n = CHANNELS[s.format];
  for (let row = 0; row < r.h; row++) {
    const from = ((r.y + row) * s.width + r.x) * n;
    s.data.fill(0, from, from + r.w * n);
  }
}

// A clip pixel as a colour of the target format. Colour turns into grey by
// its Rec. 709 luma on the bytes; that only happens when pasting between
// animations of different formats.
function clipColour(clip, index, format) {
  const colour = pixelAt(clip, index);
  if (clip.format === 'image' && format !== 'image') {
    const grey = clampByte(0.2126 * colour[0] + 0.7152 * colour[1] + 0.0722 * colour[2]);
    return [grey, grey, grey, colour[3]];
  }
  return colour;
}

// Pastes `clip` with its top-left corner at (x, y). In Matte and Image the
// clip is laid over the frame with source-over, so its transparent pixels
// leave the frame as it is, as in the asset editor. A Field has no
// transparency, so the clip replaces the pixels under it. Pixels left out of
// the clip's own mask are skipped, and with `mask` only selected pixels of
// the frame change. Returns the pasted rectangle clipped to the surface, or
// null.
export function paste(s, clip, x, y, mask = null) {
  const n = CHANNELS[s.format], one = new Uint8Array(n);
  for (let row = 0; row < clip.height; row++) {
    const ty = y + row;
    if (ty < 0 || ty >= s.height) continue;
    for (let column = 0; column < clip.width; column++) {
      const tx = x + column;
      if (tx < 0 || tx >= s.width) continue;
      if ((clip.mask && !clip.mask[row * clip.width + column]) || (mask && !mask[ty * s.width + tx])) continue;
      const colour = normalizeColour(s.format, clipColour(clip, row * clip.width + column, s.format));
      const index = (ty * s.width + tx) * n;
      if (s.format === 'field') { s.data[index] = colour[0];continue; }
      compose(s.format, s.data, index, one, 0, colour, 1, false);
      s.data.set(one, index);
    }
  }
  return clipRect(s, {x, y, w: clip.width, h: clip.height});
}

// Moves the selected pixels by (dx, dy): the old area is cleared and the
// pixels are pasted at the new place. Returns the new selection, clipped to
// the surface (null when it left the surface entirely).
export function moveRect(s, rect, dx, dy) {
  const clip = copyRect(s, rect);
  if (!clip) return null;
  clearRect(s, rect);
  const r = clipRect(s, rect);
  return paste(s, clip, r.x + dx, r.y + dy);
}

// Copy through a selection mask: a clip as large as the mask's bounds, with
// the unselected pixels cleared and left out of the clip's own mask. Null
// when nothing is selected.
export function copyMasked(s, mask) {
  const r = maskBounds(mask, s.width);
  if (!r) return null;
  const clip = copyRect(s, r), n = CHANNELS[s.format];
  clip.mask = new Uint8Array(r.w * r.h);
  for (let row = 0; row < r.h; row++) {
    for (let column = 0; column < r.w; column++) {
      const index = row * r.w + column;
      if (mask[(r.y + row) * s.width + r.x + column]) clip.mask[index] = 1;
      else clip.data.fill(0, index * n, index * n + n);
    }
  }
  return clip;
}

// Clears the selected pixels to transparent, or to 0 in a Field. Cut is
// copyMasked then clearMasked.
export function clearMasked(s, mask) {
  const n = CHANNELS[s.format];
  for (let index = 0; index < s.width * s.height; index++) if (mask[index]) s.data.fill(0, index * n, index * n + n);
}

// The frame-sized mask of the pixels a clip covers when pasted at (x, y):
// its own mask, or its whole rectangle, clipped to the frame.
export function pastedMask(width, height, clip, x, y) {
  const mask = createMask(width, height);
  for (let row = 0; row < clip.height; row++) {
    const ty = y + row;
    if (ty < 0 || ty >= height) continue;
    for (let column = 0; column < clip.width; column++) {
      const tx = x + column;
      if (tx >= 0 && tx < width && (!clip.mask || clip.mask[row * clip.width + column])) mask[ty * width + tx] = 1;
    }
  }
  return mask;
}

// moveRect for a selection mask. Returns the moved mask, or null when nothing
// was selected or the pixels left the frame entirely.
export function moveMasked(s, mask, dx, dy) {
  const clip = copyMasked(s, mask);
  if (!clip) return null;
  const r = maskBounds(mask, s.width);
  clearMasked(s, mask);
  paste(s, clip, r.x + dx, r.y + dy);
  const moved = pastedMask(s.width, s.height, clip, r.x + dx, r.y + dy);
  return maskBounds(moved, s.width) ? moved : null;
}

// Whole-frame transforms ------------------------------------------------------

// Moves the whole frame by (dx, dy). Pixels that leave are dropped and the
// uncovered area is cleared; animation frames do not wrap around. `source`
// lets a drag preview shift a copy taken at pointer down.
export function shift(s, dx, dy, source = s.data.slice()) {
  const n = CHANNELS[s.format], {width, height} = s;
  s.data.fill(0);
  for (let y = 0; y < height; y++) {
    const sy = y - dy;
    if (sy < 0 || sy >= height) continue;
    const x0 = Math.max(0, dx), x1 = Math.min(width, width + dx);
    if (x1 <= x0) continue;
    s.data.set(source.subarray((sy * width + x0 - dx) * n, (sy * width + x1 - dx) * n), (y * width + x0) * n);
  }
}

function remap(s, sourceIndex) {
  const n = CHANNELS[s.format], source = s.data.slice(), {width, height} = s;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const from = sourceIndex(x, y) * n, to = (y * width + x) * n;
      for (let channel = 0; channel < n; channel++) s.data[to + channel] = source[from + channel];
    }
  }
}

// axis 'x' mirrors left and right, 'y' top and bottom.
export function flip(s, axis) {
  const {width, height} = s;
  remap(s, axis === 'y' ? (x, y) => (height - 1 - y) * width + x : (x, y) => y * width + (width - 1 - x));
}

export const canRotate = s => s.width === s.height;

// A quarter turn clockwise. Only square frames can turn in place.
export function rotate(s) {
  if (!canRotate(s)) throw new Error('Rotate needs a square canvas');
  const size = s.width;
  remap(s, (x, y) => (size - 1 - x) * size + y);
}

// Tween -------------------------------------------------------------------------

// True when the frame has nothing drawn: every alpha is 0 (every value, in a
// Field).
export function isBlank(format, data) {
  const n = CHANNELS[format];
  if (format === 'field') return data.every(value => value === 0);
  for (let index = n - 1; index < data.length; index += n) if (data[index] !== 0) return false;
  return true;
}

export const TWEEN_MODES = ['dissolve', 'blend'];

// The frame a fraction `t` (0..1, exclusive) of the way from frame `a` to
// frame `b`. 'dissolve' takes each whole pixel from `b` once `t` passes its
// hash, so a pixel flips from a to b exactly once across the frames in
// between. 'blend' mixes every channel, premultiplied in Matte and Image, so
// a pixel that is empty in one frame fades in or out with the other's colour.
// With `mask` only selected pixels are tweened and the rest of `out` is left
// as it is, so a caller tweening part of a frame passes that frame as `out`.
export function tweenFrame(format, a, b, t, mode = 'dissolve', out = a.slice(), mask = null) {
  const n = CHANNELS[format], count = a.length / n;
  if (mode === 'blend') {
    const sa = {format, data: a}, sb = {format, data: b};
    for (let index = 0; index < count; index++) {
      if (!mask || mask[index]) setPixel({format, data: out}, index, mixPixels(format, pixelAt(sa, index), pixelAt(sb, index), t));
    }
    return out;
  }
  for (let index = 0; index < count; index++) {
    if (mask && !mask[index]) continue;
    const from = hash01(index) < t ? b : a;
    for (let channel = 0; channel < n; channel++) out[index * n + channel] = from[index * n + channel];
  }
  return out;
}

// Which frames a paint operation reaches (6.6). `count` is the number of
// frames of the edge and `active` the selected one. 'frame' is just the active
// frame, 'nearby' the frames within `radius` of it (without wrapping, as the
// edge's ends are not joined), 'edge' every frame. With `fade`, a nearby
// frame's weight falls off with its distance, as the asset editor's soft Z
// brush does. Returns [{index, weight}], the active frame first.
export function paintTargets(count, active, {scope = 'frame', radius = 1, fade = true} = {}) {
  active = clamp(active, 0, count - 1);
  if (scope === 'edge') {
    return [{index: active, weight: 1}, ...Array.from({length: count}, (_, index) => ({index, weight: 1})).filter(target => target.index !== active)];
  }
  if (scope !== 'nearby') return [{index: active, weight: 1}];
  radius = clamp(Math.round(radius) || 0, 0, count);
  const targets = [];
  for (let distance = 0; distance <= radius; distance++) {
    for (const index of distance ? [active - distance, active + distance] : [active]) {
      if (index >= 0 && index < count) targets.push({index, weight: fade && radius > 0 ? 1 - distance / (radius + 1) : 1});
    }
  }
  return targets;
}

// Display ---------------------------------------------------------------------

// The frame as RGBA bytes for an ImageData. Field values show as opaque grey.
export function toRGBA(s, out = new Uint8ClampedArray(s.width * s.height * 4)) {
  const d = s.data, count = s.width * s.height;
  if (s.format === 'image') { out.set(d);return out; }
  for (let index = 0, o = 0; index < count; index++, o += 4) {
    if (s.format === 'field') { out[o] = out[o + 1] = out[o + 2] = d[index];out[o + 3] = 255; }
    else { out[o] = out[o + 1] = out[o + 2] = d[2 * index];out[o + 3] = d[2 * index + 1]; }
  }
  return out;
}

// RGBA pixels scaled down to `dw` x `dh` by averaging the source pixels each
// target pixel covers. Colours are weighted by alpha, so transparent pixels
// do not darken an edge. Done here and not with drawImage, so a thumbnail
// depends on nothing but the frame's pixels.
export function shrinkRGBA(rgba, sw, sh, dw, dh, out = new Uint8ClampedArray(dw * dh * 4)) {
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor(y * sh / dh), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sh / dh));
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor(x * sw / dw), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sw / dw));
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0, i = (sy * sw + x0) * 4; sx < x1; sx++, i += 4) {
          const alpha = rgba[i + 3];
          r += rgba[i] * alpha;g += rgba[i + 1] * alpha;b += rgba[i + 2] * alpha;a += alpha;
        }
      }
      const o = (y * dw + x) * 4;
      if (a > 0) { out[o] = r / a;out[o + 1] = g / a;out[o + 2] = b / a; } else out[o] = out[o + 1] = out[o + 2] = 0;
      out[o + 3] = a / ((x1 - x0) * (y1 - y0));
    }
  }
  return out;
}

// A 32-bit checksum of a frame's bytes (FNV-1a), to tell whether pixels
// changed without keeping a copy.
export function checksum(data) {
  let hash = 2166136261;
  for (let index = 0; index < data.length; index++) hash = Math.imul(hash ^ data[index], 16777619);
  return hash >>> 0;
}

// Lays a ghost of the frame over `out` (RGBA, source-over), for onion skins.
// Each pixel covers with its alpha times `strength`, in the tint (mode
// 'tinted') or in its own colour (mode 'true'). A Field has no alpha, so its
// value is the coverage: 0 leaves no ghost, and in its own colour it is
// white, which over black gives the value times `strength`.
export const GHOST_MODES = ['tinted', 'true'];
export function addGhost(out, s, tint, strength, mode = 'tinted') {
  const d = s.data, count = s.width * s.height, n = CHANNELS[s.format], own = mode === 'true', colour = [...tint];
  for (let index = 0, o = 0; index < count; index++, o += 4) {
    const coverage = (s.format === 'field' ? d[index] : d[index * n + n - 1]) / 255 * strength;
    if (coverage <= 0) continue;
    if (own) {
      if (s.format === 'field') colour.fill(255);
      else if (s.format === 'matte') colour.fill(d[index * 2]);
      else { colour[0] = d[index * 4];colour[1] = d[index * 4 + 1];colour[2] = d[index * 4 + 2]; }
    }
    const da = out[o + 3] / 255, oa = coverage + da * (1 - coverage), keep = da * (1 - coverage);
    for (let channel = 0; channel < 3; channel++) out[o + channel] = (colour[channel] * coverage + out[o + channel] * keep) / oa;
    out[o + 3] = oa * 255;
  }
  return out;
}
