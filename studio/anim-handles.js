// Geometry of the transform handles (docs/animation-suite.md 6.5 and 7.1):
// where the handles of a transformed box sit, which one a press hits, and the
// values a drag on each one gives. Nothing here touches the DOM: the canvas
// passes points in canvas pixels and `zoom`, the screen pixels per canvas
// pixel, so hit radii and the rotation handle keep their size on screen.
//
// A transform is {x, y, rotation, scale_x, scale_y, pivot: [px, py]}: the
// values of S5 with the pivot in drawing pixels. Its matrix is localMatrix's,
// so the handles sit where the composite draws. A box {x, y, w, h} is the
// area of the drawing the handles go around, in drawing pixels. Points are
// {x, y}.

import {detSinCos, localMatrix} from './anim-compose.js';

// Screen pixels a press may miss a handle by: a Pencil or a mouse is fine, a
// fingertip coarse.
export const HIT_RADIUS = {fine: 10, coarse: 22};
// Inside the box a handle reaches at most this part of the box's shorter side
// on screen, so however small the box, a press in its middle moves it.
export const INNER_REACH = 1 / 4;
// The crosshair is grabbed within half a handle's reach, and only on a box
// whose shorter side shows at least this many reaches on screen (40 px fine,
// 88 px coarse). On a smaller box a press there moves the box; the canvas
// lets a press held still on the crosshair move the pivot instead.
export const PIVOT_SIDE = 4;
// The round rotation handle stands this far beyond the top side, in screen pixels.
export const ROTATE_OFFSET = 32;
export const SNAP_DEGREES = 15;
export const MIN_SCALE = 0.01;
export const MAX_SCALE = 256;
// The scale handles by name, as fractions of the box.
export const HANDLES = Object.freeze({nw: [0, 0], n: [0.5, 0], ne: [1, 0], e: [1, 0.5], se: [1, 1], s: [0.5, 1], sw: [0, 1], w: [0, 0.5]});
const CORNERS = new Set(['nw', 'ne', 'se', 'sw']);
const WIDTH_ONLY = new Set(['e', 'w']), HEIGHT_ONLY = new Set(['n', 's']);
// Below this a drag starts too close to the pivot to scale by.
const EPSILON = 1e-9;

export const hitRadius = pointerType => pointerType === 'touch' ? HIT_RADIUS.coarse : HIT_RADIUS.fine;

// The untransformed state of a box, with the pivot at its centre. A quarter
// turn about (px, py) maps whole pixels onto whole pixels only when px + py
// and py - px are whole. A box whose width and height differ in parity has a
// centre with one whole and one half coordinate, so that half moves by half
// a pixel to where px + py is even: the boxes a turn makes then all choose
// the same pivot, and four turns, each applied, come back to the start.
export function startTransform(box) {
  let px = box.x + box.w / 2, py = box.y + box.h / 2;
  if (!Number.isInteger(px + py)) {
    const shift = Math.abs((Math.floor(px) + Math.floor(py)) % 2) === 0 ? -0.5 : 0.5;
    if (Number.isInteger(px)) py += shift;else px += shift;
  }
  return {x: 0, y: 0, rotation: 0, scale_x: 1, scale_y: 1, pivot: [px, py]};
}

export const transformMatrix = t => localMatrix(t, t.pivot);

export function mapPoint([a, b, c, d, e, f], u, v) {
  return {x: a * u + b * v + e, y: c * u + d * v + f};
}

// The drawing point a matrix maps to (x, y), or null when it is singular.
export function unmapPoint([a, b, c, d, e, f], x, y) {
  const det = a * d - b * c;
  if (!det || !Number.isFinite(det)) return null;
  const dx = x - e, dy = y - f;
  return {x: (d * dx - b * dy) / det, y: (a * dy - c * dx) / det};
}

// Where the pivot shows: localMatrix keeps it fixed, then moves it by (x, y).
export const pivotPoint = t => ({x: t.pivot[0] + t.x, y: t.pivot[1] + t.y});

// The canvas positions of the scale handles (by name), `rotate` and
// `rotateFrom` (the end of its stalk on the top side), `pivot` and `centre`.
export function handlePositions(t, box, zoom = 1) {
  const m = transformMatrix(t), at = {};
  for (const [name, [fx, fy]] of Object.entries(HANDLES)) at[name] = mapPoint(m, box.x + fx * box.w, box.y + fy * box.h);
  // Up is the drawing's own up, so the handle follows the box as it turns
  // and stays outside it when the box is flipped.
  const up = {x: -m[1], y: -m[3]}, reach = ROTATE_OFFSET / zoom / (Math.hypot(up.x, up.y) || 1);
  at.rotateFrom = at.n;
  at.rotate = {x: at.n.x + up.x * reach, y: at.n.y + up.y * reach};
  at.pivot = pivotPoint(t);
  at.centre = mapPoint(m, box.x + box.w / 2, box.y + box.h / 2);
  return at;
}

export function insideBox(t, box, point) {
  const local = unmapPoint(transformMatrix(t), point.x, point.y);
  return Boolean(local) && local.x >= box.x && local.x <= box.x + box.w && local.y >= box.y && local.y <= box.y + box.h;
}

// The shorter side of the box as it shows on screen, in screen pixels.
function screenSide(t, box, zoom) {
  const m = transformMatrix(t);
  return Math.min(box.w * Math.hypot(m[0], m[2]), box.h * Math.hypot(m[1], m[3])) * zoom;
}

// Whether a press at `point` is on the crosshair: within half a handle's reach.
export function onPivot(t, point, {zoom = 1, radius = HIT_RADIUS.fine} = {}) {
  const at = pivotPoint(t);
  return Math.hypot(at.x - point.x, at.y - point.y) * zoom <= radius / 2;
}

// Whether a press can grab the crosshair, which needs a box of at least
// PIVOT_SIDE reaches on screen.
export const pivotGrabbable = (t, box, {zoom = 1, radius = HIT_RADIUS.fine} = {}) => screenSide(t, box, zoom) >= PIVOT_SIDE * radius;

// What a press at `point` grabs: 'pivot', 'rotate', a scale handle's name,
// 'move' (inside the box) or null. The nearest handle in reach wins. Outside
// the box a handle reaches `radius`; inside it, no further than INNER_REACH of
// the shorter side, so the middle of a small box is left for moving. The
// crosshair counts only where pivotGrabbable allows it.
export function hitHandle(t, box, point, {zoom = 1, radius = HIT_RADIUS.fine} = {}) {
  const at = handlePositions(t, box, zoom), inside = insideBox(t, box, point), side = screenSide(t, box, zoom);
  const reach = inside ? Math.min(radius, side * INNER_REACH) : radius;
  let best = null, nearest = Infinity;
  const consider = (name, within) => {
    const distance = Math.hypot(at[name].x - point.x, at[name].y - point.y) * zoom;
    if (distance <= within && distance < nearest) { best = name;nearest = distance; }
  };
  if (side >= PIVOT_SIDE * radius) consider('pivot', radius / 2);
  consider('rotate', reach);
  for (const name of Object.keys(HANDLES)) consider(name, reach);
  return best ?? (inside ? 'move' : null);
}

// Moves the pivot to `pivot` (drawing pixels) and changes x and y so the
// matrix, and with it the drawing on screen, stays where it was:
// (x, y) gains (I − RS)(p − p').
export function movePivot(t, pivot) {
  const [a, b, c, d] = transformMatrix(t), dx = t.pivot[0] - pivot[0], dy = t.pivot[1] - pivot[1];
  return {...t, pivot: [pivot[0], pivot[1]], x: t.x + (dx - (a * dx + b * dy)), y: t.y + (dy - (c * dx + d * dy))};
}

export const centrePivot = (t, box) => movePivot(t, [box.x + box.w / 2, box.y + box.h / 2]);

// Flip H ('x') or V ('y') as seen on screen, about the pivot. Negating the
// rotation as well keeps a turned box mirroring across the screen axis, not
// its own.
export function flipTransform(t, axis) {
  const scale = axis === 'y' ? 'scale_y' : 'scale_x';
  return {...t, rotation: 0 - t.rotation, [scale]: 0 - t[scale]};
}

// Quarter turns clockwise about the pivot.
export const turnTransform = (t, quarters = 1) => ({...t, rotation: t.rotation + 90 * quarters});

const snapHalf = value => Math.round(value * 2) / 2 || 0;
const snapRotation = (degrees, snap) => (snap ? Math.round(degrees / SNAP_DEGREES) * SNAP_DEGREES : Math.round(degrees * 10) / 10) || 0;
function snapScale(value) {
  const size = Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(Math.abs(value) * 100) / 100));
  return value < 0 ? -size : size;
}

// A canvas offset in the drawing's own axes: turned back by the rotation, not scaled.
function unturn(t, dx, dy) {
  const [sn, cs] = detSinCos(t.rotation);
  return {x: cs * dx + sn * dy, y: cs * dy - sn * dx};
}

// Starts dragging `handle` (from hitHandle) at `point`. Pass the result to
// dragTransform on every move.
export function beginDrag(t, box, handle, point) {
  const drag = {handle, start: t, box, from: {x: point.x, y: point.y}, turned: 0};
  const pivot = pivotPoint(t);
  if (handle === 'rotate') drag.angle = Math.atan2(point.y - pivot.y, point.x - pivot.x);
  else if (handle in HANDLES) drag.local = unturn(t, point.x - pivot.x, point.y - pivot.y);
  return drag;
}

// The transform for a drag that has reached `point`. Moves snap to whole
// pixels unless `subpixel`; rotation to 0.1°, or to 15° with `snap`; scale to
// 0.01, between MIN_SCALE and MAX_SCALE either way up; the pivot to 0.5 px.
// Rotation and scale act about the pivot. Corners scale both axes by one
// factor unless `free`; sides scale one axis. Dragging past the pivot flips.
export function dragTransform(drag, point, {snap = false, free = false, subpixel = false} = {}) {
  const {handle, start} = drag, pivot = pivotPoint(start);
  if (handle === 'move') {
    const dx = point.x - drag.from.x, dy = point.y - drag.from.y;
    return {...start, x: start.x + (subpixel ? dx : Math.round(dx)), y: start.y + (subpixel ? dy : Math.round(dy))};
  }
  if (handle === 'pivot') {
    const local = unmapPoint(transformMatrix(start), point.x, point.y);
    return local ? movePivot(start, [snapHalf(local.x), snapHalf(local.y)]) : start;
  }
  if (handle === 'rotate') {
    const dx = point.x - pivot.x, dy = point.y - pivot.y;
    // Turned step by step, so turning past half a turn keeps counting.
    if (dx !== 0 || dy !== 0) {
      const angle = Math.atan2(dy, dx);
      let step = angle - drag.angle;
      step -= Math.round(step / (2 * Math.PI)) * 2 * Math.PI;
      drag.turned += step;
      drag.angle = angle;
    }
    return {...start, rotation: snapRotation(start.rotation + drag.turned * 180 / Math.PI, snap)};
  }
  if (!(handle in HANDLES)) return start;
  const from = drag.local, now = unturn(start, point.x - pivot.x, point.y - pivot.y);
  let sx = start.scale_x, sy = start.scale_y;
  if (CORNERS.has(handle) && !free) {
    const length = from.x * from.x + from.y * from.y;
    if (length > EPSILON) {
      const factor = (now.x * from.x + now.y * from.y) / length;
      sx *= factor;sy *= factor;
    }
  } else {
    if (!HEIGHT_ONLY.has(handle) && Math.abs(from.x) > EPSILON) sx *= now.x / from.x;
    if (!WIDTH_ONLY.has(handle) && Math.abs(from.y) > EPSILON) sy *= now.y / from.y;
  }
  return {...start, scale_x: snapScale(sx), scale_y: snapScale(sy)};
}
