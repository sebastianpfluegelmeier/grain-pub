// The layered compositor's matrix and pixel stages (docs/animation-suite.md
// section 4: S4 to S6 and S8). src/animcompose.rs and reference/compose.py
// port this bit for bit, so the matrix stage keeps to S15: only + − × /, the
// truncated %, floor and comparisons on f64, evaluated in the order the spec
// writes them. Lint tests read this file for the names S15 forbids, so they
// appear nowhere in it, not even in comments.
//
// A matrix is [a, b, c, d, e, f] and maps drawing pixels to container
// pixels: X = a·u + b·v + e, Y = c·u + d·v + f. Surfaces are those of
// anim-paint.js: {format, width, height, data} with straight alpha.

export const INVERSE_GRID = 4096;
export const MAX_INVERSE_LINEAR = 256;
// 2^24.
export const MAX_INVERSE_OFFSET = 16777216;
export const IDENTITY = Object.freeze([1, 0, 0, 1, 0, 0]);

const RADIANS_PER_DEGREE = Math.PI / 180;
const SINE_DIVISORS = [110, 72, 42, 20, 6];
const COSINE_DIVISORS = [90, 56, 30, 12, 2];

// S4: [sine, cosine] of `degrees` from a fixed polynomial on the nearest
// quarter turn, so every port gets the same bits and multiples of 90° are
// exact. Non-finite input gives NaNs, which make the inverse invalid.
export function detSinCos(degrees) {
  let r = degrees % 360;
  if (r < 0) r += 360;
  // A tiny negative r rounds up to 360 above.
  if (r >= 360) r = 0;
  const q = Math.floor((r + 45) / 90);
  const e = r - 90 * q;
  const x = e * RADIANS_PER_DEGREE;
  const x2 = x * x;
  let t = 1 - x2 / 156;
  for (const k of SINE_DIVISORS) t = 1 - (x2 / k) * t;
  const sn = x * t;
  t = 1 - x2 / 132;
  for (const k of COSINE_DIVISORS) t = 1 - (x2 / k) * t;
  const cs = t;
  switch (q % 4) {
    case 0: return [sn, cs];
    case 1: return [cs, -sn];
    case 2: return [-sn, -cs];
    default: return [-cs, sn];
  }
}

// S5 local(L): scale by (scale_x, scale_y) and turn by `rotation` degrees
// clockwise on screen, both about the pivot [px, py] in drawing pixels, then
// move by (x, y). The defaults give the identity up to the sign of zero.
export function localMatrix({x = 0, y = 0, rotation = 0, scale_x = 1, scale_y = 1} = {}, [px, py]) {
  const [sn, cs] = detSinCos(rotation);
  const a = cs * scale_x;
  const b = -(sn * scale_y);
  const c = sn * scale_x;
  const d = cs * scale_y;
  const e = (px + x) - (a * px + b * py);
  const f = (py + y) - (c * px + d * py);
  return [a, b, c, d, e, f];
}

// S5 compose(A, B): B applies first, then A.
export function compose(A, B) {
  return [
    A[0] * B[0] + A[1] * B[2],
    A[0] * B[1] + A[1] * B[3],
    A[2] * B[0] + A[3] * B[2],
    A[2] * B[1] + A[3] * B[3],
    (A[0] * B[4] + A[1] * B[5]) + A[4],
    (A[2] * B[4] + A[3] * B[5]) + A[5],
  ];
}

const quantize = value => Math.floor(value * INVERSE_GRID + 0.5) / INVERSE_GRID;
const within = (value, limit) => value >= -limit && value <= limit;

// S6: the inverse [ia, ib, ic, id, ie, if] on a 1/4096 grid, or null when
// the item is invalid. On the grid the per-pixel stage below is exact in any
// evaluation order, which is what lets every port scan and blit freely.
export function quantizedInverse(m) {
  if (!m.every(Number.isFinite)) return null;
  const [a, b, c, d, e, f] = m;
  const det = a * d - b * c;
  if (!Number.isFinite(det) || det === 0) return null;
  const ia = d / det;
  const ib = (-b) / det;
  const ic = (-c) / det;
  const id = a / det;
  const ie = -(ia * e + ib * f);
  const iF = -(ic * e + id * f);
  const inverse = [ia, ib, ic, id, ie, iF].map(quantize);
  // The comparisons also reject NaN and the infinities.
  for (let index = 0; index < 4; index++) if (!within(inverse[index], MAX_INVERSE_LINEAR)) return null;
  if (!within(inverse[4], MAX_INVERSE_OFFSET) || !within(inverse[5], MAX_INVERSE_OFFSET)) return null;
  return inverse;
}

// S8 for one pixel: pixel `si` of `source` drawn over pixel `ti` of `target`,
// both byte arrays of `format`, at opacity byte `op8`. A tint ([r, g, b] for
// Image, [grey] for Matte; Field has none) replaces the source colour and
// keeps its alpha. Integer arithmetic throughout; every intermediate value
// stays below 2^17.
export function blendPixel(format, target, ti, source, si, op8 = 255, tint = null) {
  if (format === 'field') {
    const value = Math.floor((source[si] * op8 + 127) / 255);
    if (value > target[ti]) target[ti] = value;
    return;
  }
  const alpha = format === 'matte' ? 1 : 3, s = si * (alpha + 1), t = ti * (alpha + 1);
  const sa = Math.floor((source[s + alpha] * op8 + 127) / 255);
  if (sa === 0) return;
  if (sa === 255) {
    for (let channel = 0; channel < alpha; channel++) target[t + channel] = tint ? tint[channel] : source[s + channel];
    target[t + alpha] = 255;
    return;
  }
  const keep = Math.floor((target[t + alpha] * (255 - sa) + 127) / 255);
  const oa = sa + keep, half = Math.floor(oa / 2);
  for (let channel = 0; channel < alpha; channel++) {
    const colour = tint ? tint[channel] : source[s + channel];
    target[t + channel] = Math.floor((colour * sa + target[t + channel] * keep + half) / oa);
  }
  target[t + alpha] = oa;
}

// The values of X = column + 0.5 for which 0 <= slope·X + offset < size,
// narrowed into [low, high], or null when a level row misses entirely. Only
// the scan uses it: the exact test per pixel decides coverage, so rounding
// here is harmless once the span is widened.
function narrow(span, slope, offset, size) {
  if (!span) return null;
  if (slope === 0) return offset >= 0 && offset < size ? span : null;
  let from = -offset / slope, to = (size - offset) / slope;
  if (slope < 0) [from, to] = [to, from];
  return [from > span[0] ? from : span[0], to < span[1] ? to : span[1]];
}

// The per-pixel stage of S6: calls visit(targetIndex, sourceIndex) for every
// pixel of a targetWidth × targetHeight output that the inverse maps into a
// width × height drawing. Each row scans only the columns its span allows,
// widened by 2.
function eachCovered(inverse, width, height, targetWidth, targetHeight, visit) {
  const [ia, ib, ic, id, ie, iF] = inverse;
  for (let cy = 0; cy < targetHeight; cy++) {
    const Y = cy + 0.5, u0 = ib * Y + ie, v0 = id * Y + iF;
    const span = narrow(narrow([0, targetWidth], ia, u0, width), ic, v0, height);
    if (!span) continue;
    const first = Math.floor(span[0] - 0.5) - 2, last = Math.floor(span[1] - 0.5) + 2;
    const from = first > 0 ? first : 0, to = last < targetWidth - 1 ? last : targetWidth - 1;
    for (let cx = from; cx <= to; cx++) {
      const X = cx + 0.5;
      const u = Math.floor(ia * X + u0), v = Math.floor(ic * X + v0);
      // Compared as f64 before they index anything (S15.4).
      if (u < 0 || u > width - 1 || v < 0 || v > height - 1) continue;
      visit(cy * targetWidth + cx, v * width + u);
    }
  }
}

// Draws `source` over `target` through a quantised inverse, as an S7 item:
// each target pixel the item covers samples its source pixel and is blended
// by S8 with opacity byte `op8` and the optional tint. A null inverse or op8
// 0 draws nothing. Both surfaces must have the same format. Returns target.
export function transformSurface(target, source, inverse, {op8 = 255, tint = null} = {}) {
  if (target.format !== source.format) throw new Error(`Cannot draw a ${source.format} surface into a ${target.format} surface`);
  if (!inverse || op8 === 0) return target;
  const {format} = target, to = target.data, from = source.data;
  eachCovered(inverse, source.width, source.height, target.width, target.height, (ti, si) => blendPixel(format, to, ti, from, si, op8, tint));
  return target;
}

// A width × height selection mask carried through the same mapping: a
// targetWidth × targetHeight mask of the covered pixels whose source pixel is
// selected. With a null inverse nothing is covered.
export function transformMask(mask, width, height, inverse, targetWidth, targetHeight) {
  const out = new Uint8Array(targetWidth * targetHeight);
  if (inverse) eachCovered(inverse, width, height, targetWidth, targetHeight, (ti, si) => { if (mask[si]) out[ti] = 1; });
  return out;
}

const CHANNELS = {field: 1, matte: 2, image: 4};

// S8: the output of an S7 entry list, a new zeroed width × height surface of
// `format`. Entries are ['item', k, ia, ib, ic, id, ie, if, op8, tint] and
// ['group', op8, entries]; `drawing(k)` returns the bytes of pool drawing k,
// width × height in the same format with straight alpha. A group is drawn
// into its own zeroed buffer, which then goes over the output through the
// identity at the group's op8, so overlaps inside it fade as one.
export function compositeEntries(format, width, height, entries, drawing) {
  const Pixels = format === 'image' ? Uint8ClampedArray : Uint8Array;
  const blank = () => ({format, width, height, data: new Pixels(width * height * CHANNELS[format])});
  const draw = (target, list) => {
    for (const entry of list) {
      if (entry[0] === 'item') {
        const [, k, ia, ib, ic, id, ie, iF, op8, tint] = entry;
        transformSurface(target, {format, width, height, data: drawing(k)}, [ia, ib, ic, id, ie, iF], {op8, tint});
      } else {
        const [, op8, children] = entry;
        const layer = draw(blank(), children);
        for (let pixel = 0; pixel < width * height; pixel++) blendPixel(format, target.data, pixel, layer.data, pixel, op8);
      }
    }
    return target;
  };
  return draw(blank(), entries);
}
