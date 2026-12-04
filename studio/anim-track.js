// Keyframe tracks (docs/animation-suite.md 6.5): the keys of one property,
// [{t, v, curve?}] in increasing t. A curve is absent (linear), four numbers
// (a CSS cubic-bezier speed curve) or "hold". Layer tracks (3.8) count t in
// whole steps and are sampled by S2; vector tracks
// (docs/vector-animation-design.md) count t in seconds, may hold colours and
// never hold. The vector keyframe edits of anim-model.js and the motion
// edits of anim-motion.js share this core, so both editors place, split and
// move keys the same way.
//
// The edits of single keys (insertKey, setValueAt, moveKey, deleteKey,
// setKeyCurve) change the track they get; the edits of whole tracks
// (fitTrack, reverseTrack, shiftKeys, scaleKeys and the step-range edits
// pinKeys, reverseKeys, retimeKeys and repeatKeys) return a new array and
// leave theirs alone.

export const MAX_KEYFRAMES = 1024;
export const HOLD = 'hold';
// Two key times closer than this are the same time. Steps are whole numbers,
// so on a layer track this is plain equality.
export const SAME_TIME = 1e-9;
// Newton steps on a speed curve stop once x(s) is this close to the progress.
const CURVE_EPSILON = 1e-12;

const fail = message => { throw new Error(message); };
const isNumber = value => typeof value === 'number' && Number.isFinite(value);

// Speed curves -------------------------------------------------------------------

// One coordinate of the speed curve: a cubic Bézier from 0 to 1 with inner
// control values p1 and p2, at curve parameter s.
function bezier(p1, p2, s) {
  const c = 3 * p1;
  const b = 3 * (p2 - p1) - c;
  const a = 1 - c - b;
  return ((a * s + b) * s + c) * s;
}

function bezierSlope(p1, p2, s) {
  const c = 3 * p1;
  const b = 3 * (p2 - p1) - c;
  const a = 1 - c - b;
  return (3 * a * s + 2 * b) * s + c;
}

// The curve parameter s where x(s) equals x, for x in 0..1. Newton's method
// from s = x usually converges in a few steps; where the curve is flat it can
// stall or jump out of 0..1, and bisection finishes the job, which always
// works because x(s) never decreases for x1, x2 in 0..1.
function solveCurve(x1, x2, x) {
  let s = x;
  for (let i = 0; i < 8; i++) {
    const error = bezier(x1, x2, s) - x;
    if (Math.abs(error) < CURVE_EPSILON) return s;
    const slope = bezierSlope(x1, x2, s);
    if (Math.abs(slope) < 1e-6) break;
    s -= error / slope;
    if (!(s >= 0 && s <= 1)) break;
  }
  let low = 0, high = 1;
  s = x;
  for (let i = 0; i < 64; i++) {
    const value = bezier(x1, x2, s);
    if (Math.abs(value - x) < CURVE_EPSILON) return s;
    if (value < x) low = s;
    else high = s;
    s = (low + high) / 2;
  }
  return s;
}

// The eased progress of a speed curve, with CSS cubic-bezier semantics: solve
// x(s) = progress for s and return y(s). A missing curve is linear. S2 and
// src/animvector.rs evaluate it in this order; a hold never reaches it.
export function ease(curve, progress) {
  if (!curve) return progress;
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  const [x1, y1, x2, y2] = curve;
  return bezier(y1, y2, solveCurve(x1, x2, progress));
}

// Splits a speed curve where it reaches `progress` (0..1, exclusive), so a
// keyframe added there keeps the movement: returns the curves of the two
// halves, each scaled back to run from (0, 0) to (1, 1). A half whose values
// do not change (it starts and ends at the same y) cannot be scaled and comes
// back null, as does every half of a linear curve. Both halves of a hold
// hold.
export function splitCurve(curve, progress) {
  if (curve === HOLD) return [HOLD, HOLD];
  if (!curve) return [null, null];
  const [x1, y1, x2, y2] = curve;
  const s = solveCurve(x1, x2, progress);
  const lerp = (a, b) => a + (b - a) * s;
  const [ax, ay, bx, by, cx, cy] = [lerp(0, x1), lerp(0, y1), lerp(x1, x2), lerp(y1, y2), lerp(x2, 1), lerp(y2, 1)];
  const [dx, dy, ex, ey] = [lerp(ax, bx), lerp(ay, by), lerp(bx, cx), lerp(by, cy)];
  const [fx, fy] = [lerp(dx, ex), lerp(dy, ey)];
  const unit = value => Math.min(1, Math.max(0, value));
  const checked = curve => curve.every(isNumber) ? curve : null;
  const left = fx > 0 && fy !== 0 ? checked([unit(ax / fx), ay / fy, unit(dx / fx), dy / fy]) : null;
  const right = fx < 1 && fy !== 1
    ? checked([unit((ex - fx) / (1 - fx)), (ey - fy) / (1 - fy), unit((cx - fx) / (1 - fx)), (cy - fy) / (1 - fy)])
    : null;
  return [left, right];
}

// Playing a move backwards needs the speed curve turned half around: the
// curve through (1 - x, 1 - y), with its control points swapped. Linear and
// hold stay as they are.
export function reverseCurve(curve) {
  if (!Array.isArray(curve)) return curve ?? null;
  const [x1, y1, x2, y2] = curve;
  return [1 - x2, 1 - y2, 1 - x1, 1 - y1];
}

// Sets a key's curve; null (linear) removes it.
export function setCurve(key, curve) {
  if (curve) key.curve = Array.isArray(curve) ? curve.slice() : curve;
  else delete key.curve;
}

const copyKey = key => {
  const copy = {...key};
  if (Array.isArray(key.curve)) copy.curve = key.curve.slice();
  return copy;
};

// Finding and sampling -----------------------------------------------------------

// The index of the key at `t`, or -1.
export function keyAt(track, t) {
  return track.findIndex(key => Math.abs(key.t - t) < SAME_TIME);
}

// The index of the first key later than t; NaN finds none before the first.
export function nextKey(track, t) {
  let low = 0, high = track.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (track[middle].t <= t) low = middle + 1;
    else high = middle;
  }
  return low;
}

// Where `t` falls on a track: before the first key and after the last the
// key whose value holds there (`to` null), otherwise the keys around it and
// how far it lies between them.
export function spanAt(track, t) {
  const next = nextKey(track, t);
  if (next === 0) return {from: track[0], to: null, progress: 0};
  if (next === track.length) return {from: track[next - 1], to: null, progress: 0};
  const from = track[next - 1], to = track[next];
  return {from, to, progress: (t - from.t) / (to.t - from.t)};
}

// A track's value at `t`: S2 for a layer track (with `hold` for a state
// track), and the numeric case of the vector sampleTrack. Keys hold their
// value before the first and after the last; between keys a "hold" key keeps
// its value, and others move along the earlier key's curve.
export function sample(track, t, hold = false) {
  const {from, to, progress} = spanAt(track, t);
  if (!to || hold || from.curve === HOLD) return from.v;
  return from.v + (to.v - from.v) * ease(from.curve ?? null, progress);
}

// Whether every key has the same value, so the track shows one value at
// every time.
export const isConstant = track => track.every(key => key.v === track[0].v);

// Single keys ----------------------------------------------------------------------

export function checkKeyIndex(track, index) {
  if (!Number.isInteger(index) || index < 0 || index >= track.length) fail(`This property has no keyframe ${index + 1}`);
  return index;
}

// The index of the key at `t`, added when there is none. The new key takes
// `value`, by default the value the track has at `t` (`hold` for a state
// track). Inside a move the earlier key's curve is split at `t`, so the
// movement up to the new key stays as it was; the new key takes `curve`
// when given and otherwise the second half, so the movement after it stays
// too. A key before the first or after the last gets `curve` (default
// linear).
export function insertKey(track, t, {value, curve, hold = false} = {}) {
  const found = keyAt(track, t);
  if (found >= 0) return found;
  if (track.length >= MAX_KEYFRAMES) fail(`A property can have at most ${MAX_KEYFRAMES} keyframes`);
  const next = nextKey(track, t);
  const key = {t, v: value === undefined ? sample(track, t, hold) : value};
  if (next > 0 && next < track.length) {
    const from = track[next - 1], to = track[next];
    const [left, right] = splitCurve(from.curve ?? null, (t - from.t) / (to.t - from.t));
    setCurve(from, left);
    setCurve(key, curve === undefined ? right : curve);
  } else setCurve(key, curve ?? null);
  track.splice(next, 0, key);
  return next;
}

// An edit of a property at `t`: the key at `t` changes, and without one
// there a key is added (insertKey). A value the track already has at `t`
// (`same(sampled, value)`, default equality) adds no key. Returns the
// changed key's index, or -1 when nothing changed.
export function setValueAt(track, t, value, {curve, hold = false, same = Object.is} = {}) {
  let index = keyAt(track, t);
  if (index < 0) {
    if (track.length && same(sample(track, t, hold), value)) return -1;
    index = insertKey(track, t, {value, curve, hold});
  }
  track[index].v = value;
  return index;
}

// Moves key `index` to `t`. Fails when another key is there. Returns the
// key's new index.
export function moveKey(track, index, t) {
  checkKeyIndex(track, index);
  const other = keyAt(track, t);
  if (other >= 0 && other !== index) fail('This property already has a keyframe at that time');
  const [key] = track.splice(index, 1);
  key.t = t;
  const at = nextKey(track, t);
  track.splice(at, 0, key);
  return at;
}

// Removes key `index` and returns it.
export function deleteKey(track, index) {
  checkKeyIndex(track, index);
  return track.splice(index, 1)[0];
}

// Sets the curve from key `index` toward the next one.
export function setKeyCurve(track, index, curve) {
  checkKeyIndex(track, index);
  setCurve(track[index], curve);
  return track[index];
}

// Whole tracks ---------------------------------------------------------------------

// Shortening an edge drops the keys after its new end. A track whose keys
// all lie after it keeps its first one, moved to the new end, since every
// vector property needs a keyframe.
export function fitTrack(track, length) {
  const kept = track.filter(key => key.t <= length);
  return kept.length ? kept : [{...track[0], t: length}];
}

// The track as it plays backwards on an edge of `length` seconds (a vector
// edge). Each move keeps its curve, reversed and moved to the key it now
// leaves from. Layer tracks reverse by reverseKeys, which keeps holds exact.
export function reverseTrack(track, length) {
  const reversed = track.map((key, index) => {
    const before = track[index - 1];
    const result = {t: Math.min(length, Math.max(0, length - key.t)), v: key.v};
    if (before?.curve) result.curve = reverseCurve(before.curve);
    return result;
  }).reverse();
  // Rounding can make two times equal; the file needs them increasing.
  return reversed.filter((key, index) => index === 0 || key.t > reversed[index - 1].t);
}

// Gives every key the time `map(t)`, or drops it when that is null. Keys
// keep their curves; of keys that land on the same time the one that came
// first stays, so times stay strictly increasing. May return [].
export function shiftKeys(track, map) {
  // The sort is stable and the track was in time order, so the first of equal times comes first.
  const moved = track.map(key => ({...copyKey(key), t: map(key.t)})).filter(key => key.t !== null).sort((a, b) => a.t - b.t);
  return moved.filter((key, index) => index === 0 || key.t !== moved[index - 1].t);
}

// Every key time times `factor`: ×k of Change drawings per second.
export function scaleKeys(track, factor) {
  return shiftKeys(track, t => t * factor);
}

// Step ranges of layer tracks (7.2) ------------------------------------------------------
//
// An edit of steps from..to of an edge of `steps` steps changes what the
// track shows inside the range and must leave the rest as it was. A segment
// that crosses the range's edge would carry the change outside, so these
// edits first pin the track: a key at each of `pins` where it has none,
// with the value shown there and the curve split as insertKey splits it.
// A track that shows one value everywhere needs nothing.

// The track with keys added at `pins` (steps of the edge; others are
// ignored).
export function pinKeys(track, pins, steps, hold = false) {
  const pinned = track.map(copyKey);
  if (isConstant(track)) return pinned;
  for (const t of pins) if (Number.isInteger(t) && t >= 0 && t < steps) pin(pinned, t, track, hold);
  return pinned;
}

const close = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

// Adds a key at step `t` to `keys` that keeps the values `reference` shows
// at every step. A speed curve split where its halves would leave the
// 0..1 range of a CSS curve comes back clamped and strays from the move;
// the move is then written as one linear key per step, which S2 samples
// exactly.
function pin(keys, t, reference, hold) {
  if (keyAt(keys, t) >= 0) return;
  const index = insertKey(keys, t, {hold});
  const before = keys[index - 1], after = keys[index + 1];
  if (!before || !after) return;
  for (let s = before.t + 1; s < after.t; s++) {
    if (close(sample(keys, s, hold), sample(reference, s, hold))) continue;
    const steps = [];
    for (let step = before.t; step < after.t; step++) steps.push({t: step, v: sample(reference, step, hold)});
    keys.splice(index - 1, 2, ...steps);
    return;
  }
}

// The pins that keep the steps on either side of from..to as they were and
// make the range's own keys hold all of its motion: the steps next to the
// range, and its ends unless it is the whole edge. `last` is the range's
// last step that stays (×½ drops some).
function rangePins(from, to, steps, last = to) {
  const pins = [];
  if (from > 0) pins.push(from - 1);
  if (from > 0 || to < steps - 1) pins.push(from, last);
  if (to < steps - 1) pins.push(to + 1);
  return pins;
}

// Steps from..to play backwards: the value at step s becomes the one at
// from + to − s, and the steps outside keep theirs. Keys inside go to
// from + to − t; a move keeps its curve, reversed by reverseCurve and moved
// to the key it now leaves from. A hold (and every move of a state track)
// shows the earlier value up to the later key, so backwards it shows the
// later value up to one step after it: the mirrored key holds, and a key one
// step later takes the value it held toward. The range's last key keeps the
// curve that led out of the range.
export function reverseKeys(track, from, to, steps, hold = false) {
  const inRange = key => key.t >= from && key.t <= to;
  const values = [];
  for (let t = from; t <= to; t++) values.push(sample(track, t, hold));
  if (values.every(value => value === values[0])) return track.map(copyKey);
  const pinned = pinKeys(track, rangePins(from, to, steps), steps, hold);
  const inside = pinned.filter(inRange);
  const mirrored = [];
  for (let j = inside.length - 1; j >= 0; j--) {
    const key = {t: from + to - inside[j].t, v: inside[j].v};
    if (j === 0) {
      // Without a key after the range the curve leads nowhere.
      if (pinned.some(other => other.t > to)) setCurve(key, inside.at(-1).curve ?? null);
      mirrored.push(key);
      continue;
    }
    const before = inside[j - 1], curve = before.curve ?? null;
    if (hold || curve === HOLD) {
      setCurve(key, curve);
      mirrored.push(key);
      if (key.t + 1 < from + to - before.t) {
        const held = {t: key.t + 1, v: before.v};
        setCurve(held, curve);
        mirrored.push(held);
      }
    } else {
      setCurve(key, reverseCurve(curve));
      mirrored.push(key);
    }
  }
  return [...pinned.filter(key => key.t < from), ...mirrored, ...pinned.filter(key => key.t > to)];
}

// Retime of steps from..to (factor 2 or 1/2; 7.2): ×2 sends a key inside to
// from + 2(t − from) and ×½ to from + floor((t − from)/2), keeping the
// earlier of two that land together; later keys move by the change in the
// range's length. The range is pinned first (at the last step ×½ keeps), so
// the steps around it keep their values.
export function retimeKeys(track, from, to, factor, steps, hold = false) {
  const length = to - from + 1;
  const inner = factor === 2 ? 2 * length : Math.ceil(length / 2);
  const last = factor === 2 ? to : from + 2 * (inner - 1);
  const map = t => t < from ? t : t > to ? t + inner - length : factor === 2 ? from + 2 * (t - from) : from + Math.floor((t - from) / 2);
  return shiftKeys(pinKeys(track, rangePins(from, to, steps, last), steps, hold), map);
}

// Repeat with Include keys (Loop; 7.2): the motion of steps from..to is
// copied over steps to + 1 .. until, replacing the keys there, and the steps
// after `until` keep theirs. A repetition cut short ends with a key at
// `until`, its curve split as insertKey splits one.
export function repeatKeys(track, from, to, until, steps, hold = false) {
  if (isConstant(track)) return track.map(copyKey);
  const length = to - from + 1;
  const pinned = pinKeys(track, [from, to, until + 1], steps, hold);
  const block = pinned.filter(key => key.t >= from && key.t <= to);
  const copies = [];
  for (let start = to + 1; start <= until; start += length) {
    const offset = start - from, end = Math.min(until, start + length - 1);
    let keys = block;
    if (end < start + length - 1) {
      keys = block.map(copyKey);
      pin(keys, end - offset, pinned, hold);
    }
    for (const key of keys) if (key.t + offset <= end) copies.push({...copyKey(key), t: key.t + offset});
  }
  return [...pinned.filter(key => key.t <= to), ...copies, ...pinned.filter(key => key.t > until)];
}
