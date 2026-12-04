// Motion edits (docs/animation-suite.md 6.5 and 7.3): keys, rest values,
// pivots, parents and copy layers of a pixel animation's layers, as pure
// functions on the layer document of anim-model.js, without a DOM.
//
// Like the exposure tools of anim-cels.js, each edit leaves the document
// alone and returns {label, edges, frames, change}; some add `status`, the
// line 6.5 shows after them. Record one with session.edit(e.change, e) or
// recordEdit(history, doc, e.change, e): `edges` scopes the undo entry (6.4)
// and `frames` lists the drawings it adds or repaints. change(doc) plans the
// edit again on the document it gets, applies it and returns its result. A
// refusal throws an Error with the message for the user, when the edit is
// made and again when it is applied. An edit that changes nothing (a drag
// that snaps back) is not refused; its change leaves the document as it
// was, so the history records nothing. The edits are made, checked against
// the limits and applied by the layer edits' documentEdit, and new layers
// (Lift, copy layers) go in through addLayer.
//
// Values. The keyed value of a property is S3's base: the track sample, else
// the rest value, else the default (keyedValue). Gestures change keyed
// values by a delta, so parameter shares never enter keys or rest values.
// A key selection names key times per property: {x: [0, 4], rotation: [2]}.

import {MAX_FRAMES, MAX_PIXEL_BYTES, metadataFault} from './anim-format.js';
import {MAX_COORDINATE, MAX_SCALE, MAX_ROTATION_VALUE, PROPERTIES, layerValue} from './anim-layers.js';
import {detSinCos, localMatrix, compose, quantizedInverse, compositeEntries, IDENTITY} from './anim-compose.js';
import {graphById, graphOfEdge, edgeById, layerById, layerLabel, contentOf, isVectorDocument, newFrameId, framePixels, allGraphs, graphIdOf} from './anim-model.js';
import {runAt, drawingUses, addLayer, documentEdit} from './anim-cels.js';
import {validCurve} from './anim-vector.js';
import {HOLD, sample, keyAt, insertKey, setCurve} from './anim-track.js';

export const TRANSFORM_PROPERTIES = Object.freeze(['x', 'y', 'rotation', 'scale_x', 'scale_y', 'opacity']);
export const PROPERTY_NAMES = Object.freeze({x: 'X', y: 'Y', rotation: 'Rotation', scale_x: 'Scale X', scale_y: 'Scale Y', opacity: 'Opacity', state: 'State', rate: 'Rate'});
// The interpolation buttons of 6.5; Custom… gives any other bezier.
export const CURVE_PRESETS = Object.freeze({
  linear: null, 'ease-in': Object.freeze([0.42, 0, 1, 1]), 'ease-out': Object.freeze([0, 0, 0.58, 1]),
  'ease-in-out': Object.freeze([0.42, 0, 0.58, 1]), hold: HOLD,
});
export const COPY_PRESETS = Object.freeze(['plain', 'shadow', 'reflection']);
// Simplify keys (7.3): how far the simplified motion may stray from the keyed one.
export const SIMPLIFY_TOLERANCE = Object.freeze({x: 0.5, y: 0.5, rotation: 0.5, scale_x: 0.01, scale_y: 0.01, opacity: 0.01});

const DEFAULTS = {x: 0, y: 0, rotation: 0, scale_x: 1, scale_y: 1, opacity: 1, rate: 1};
// The rest-value ranges of 3.8, which gestures keep keys and values within.
const RANGES = {
  x: [-MAX_COORDINATE, MAX_COORDINATE], y: [-MAX_COORDINATE, MAX_COORDINATE],
  rotation: [-MAX_ROTATION_VALUE, MAX_ROTATION_VALUE],
  scale_x: [-MAX_SCALE, MAX_SCALE], scale_y: [-MAX_SCALE, MAX_SCALE], opacity: [0, 1],
};
const PLACEMENT = ['x', 'y', 'rotation', 'scale_x', 'scale_y'];
const CHANNELS = {field: 1, matte: 2, image: 4};

const fail = message => { throw new Error(message); };
const has = (object, key) => object !== null && typeof object === 'object' && Object.hasOwn(object, key);
const clamp = (value, [low, high]) => value < low ? low : value > high ? high : value;
const listOf = names => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

// Edits ---------------------------------------------------------------------------

const unchanged = (result = {}) => ({edges: [], apply: () => result});

function pixelDocument(doc) {
  if (isVectorDocument(doc)) fail('A vector animation has no layers; its shapes move between keyframes');
}

function layerGraph(doc, graphId) {
  pixelDocument(doc);
  return graphById(doc, graphId) ?? fail(`Graph ${graphId} does not exist`);
}

const needLayer = (graph, id) => layerById(graph, id) ?? fail(`Layer ${id} does not exist`);

function edgeLayer(doc, edgeId, layerId) {
  pixelDocument(doc);
  const edge = edgeById(doc, edgeId) ?? fail(`Edge ${edgeId} does not exist`);
  const graph = graphOfEdge(doc, edgeId);
  return {edge, graph, layer: needLayer(graph, layerId)};
}

function checkStep(edge, step) {
  if (!Number.isInteger(step) || step < 0 || step >= edge.steps) fail(`Edge ${edge.id} has no step ${step + 1}`);
  return step;
}

// A clip layer's entry names the subgraph edge it shows (3.7), so keys can
// only go where it has one; elsewhere it shows nothing. Choosing the edge
// is M8's clip dialog.
const showsNoClip = (edge, layer) => layer.kind === 'clip' && !contentOf(edge, layer.id);

function checkTakesKeys(graph, edge, layer) {
  if (showsNoClip(edge, layer)) fail(`${layerLabel(graph, layer)} shows no clip on this edge, so it takes no keys here`);
}

// Whether a layer of `kind` has `property` (3.8).
function kindHas(kind, property) {
  if (property === 'state' || property === 'rate') return kind === 'live';
  if (property.startsWith('param.')) return kind === 'clip' || kind === 'live';
  return TRANSFORM_PROPERTIES.includes(property);
}

function checkProperty(layer, property) {
  if (typeof property !== 'string' || !kindHas(layer.kind, property)) fail(`A ${layer.kind} layer has no property ${property}`);
  return property;
}

// A curve for new keys: null (linear), "hold", or four numbers with x1 and
// x2 in 0..1. State keys always hold.
function checkCurve(curve, property) {
  if (curve === undefined || curve === null) return null;
  if (curve === HOLD) return HOLD;
  if (property === 'state') fail('A state key holds until the next key; it takes no speed curve');
  if (!validCurve(curve)) fail('A speed curve is four numbers; the first and the third are from 0 to 1');
  return curve.slice();
}

// The metadata limit up front, for an edit whose result format 1 may hold
// (removing keys, a rest value or the pivot, Bake, Match pose's cels), so
// its menu item can say so: `layers` maps main-graph layer ids to their new
// objects and `contents` main-edge ids to their new content. metadataFault
// gives 1 MiB when format 1 holds the result, else 8 MiB; documentEdit
// checks every result again when it is applied.
function checkMetadata(doc, {layers = new Map(), contents = new Map()} = {}) {
  const after = {...doc, layers: doc.layers.map(layer => layers.get(layer.id) ?? layer),
    edges: doc.edges.map(edge => contents.has(edge.id) ? {...edge, content: contents.get(edge.id)} : edge)};
  const fault = metadataFault(after);
  if (fault) fail(fault);
}

// Values -------------------------------------------------------------------------------

// The keyed value of `property` (S3 step 1): the track of `edge`'s content
// sampled at `step`, else the layer's rest value, else the default (for
// `param.<name>` the instance graph's). null for a state with neither.
export function keyedValue(doc, layer, property, edge, step) {
  const track = edge ? contentOf(edge, layer.id)?.tracks?.[property] : undefined;
  if (track?.length) return sample(track, step, property === 'state');
  if (has(layer.values, property)) return layer.values[property];
  if (property.startsWith('param.')) {
    const name = property.slice('param.'.length);
    return graphById(doc, layer.graph)?.parameters?.find(parameter => parameter.name === name)?.default ?? 0;
  }
  return DEFAULTS[property] ?? null;
}

// The parameter values of a graph: those `given` (a Map or an object) has,
// and the defaults for the others.
function parameterValues(graph, given = {}) {
  const values = Object.create(null);
  for (const {name, default: fallback} of graph.parameters ?? []) {
    const value = given instanceof Map ? given.get(name) : has(given, name) ? given[name] : undefined;
    values[name] = value === undefined ? fallback : value;
  }
  return values;
}

const pivotOf = (doc, layer) => layer.pivot ?? [doc.width / 2, doc.height / 2];

// S5 W(L) in the graph's own space at (edge, step) with parameter values
// `parameters` (defaults for those missing): the matrix the stage draws the
// layer with, shares included.
export function worldMatrix(doc, graph, layer, edge, step, parameters = {}) {
  const P = parameterValues(graph, parameters), seen = new Set();
  const world = current => {
    const value = property => layerValue(doc, current, property, edge, step, P);
    const local = localMatrix({x: value('x'), y: value('y'), rotation: value('rotation'), scale_x: value('scale_x'), scale_y: value('scale_y')}, pivotOf(doc, current));
    const parent = current.parent ?? null;
    if (parent === null || seen.has(current.id)) return local;
    seen.add(current.id);
    const outer = layerById(graph, parent);
    return outer ? compose(world(outer), local) : local;
  };
  return world(layer);
}

// A canvas move [dx, dy] as a change of x and y: through the inverse of the
// parent's world 2×2 (6.5), so a child of a turned or scaled parent follows
// the pointer.
function parentSpace(doc, graph, layer, edge, step, [dx, dy], parameters) {
  const parent = layer.parent ?? null;
  if (parent === null) return [dx, dy];
  const outer = layerById(graph, parent);
  if (!outer) return [dx, dy];
  const [a, b, c, d] = worldMatrix(doc, graph, outer, edge, step, parameters);
  const det = a * d - b * c;
  if (!(det !== 0 && Number.isFinite(det))) fail(`${layerLabel(graph, outer)} is scaled to nothing here, so the layers it carries cannot be moved`);
  return [(d * dx - b * dy) / det, (a * dy - c * dx) / det];
}

// Snapping (6.5): x and y to whole pixels unless Sub-pixel, rotation to
// 0.1° (15° with Snap), scale to 0.01; then the ranges of 3.8.
function snapped(property, value, {subPixel = false, snap = false} = {}) {
  let result = value;
  if (property === 'x' || property === 'y') result = subPixel ? value : Math.round(value);
  else if (property === 'rotation') result = snap ? Math.round(value / 15) * 15 : Math.round(value * 10) / 10;
  else if (property === 'scale_x' || property === 'scale_y') result = Math.round(value * 100) / 100;
  // -0 becomes 0.
  return clamp(result, RANGES[property]) || 0;
}

// The values a gesture gives at `step`, by property: `move` [dx, dy] in
// canvas pixels, `by` deltas and `to` values (keyed, without shares), each
// from `base(property)`.
function gestureValues(doc, graph, layer, edge, step, gesture, base, options) {
  const targets = new Map();
  const add = (property, delta) => targets.set(property, (targets.get(property) ?? base(property)) + delta);
  if (gesture.move !== undefined) {
    const [dx, dy] = gesture.move ?? [];
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) fail('A move is two finite numbers of pixels');
    const [px, py] = parentSpace(doc, graph, layer, edge, step, [dx, dy], options.parameters);
    add('x', px);
    add('y', py);
  }
  for (const [property, delta] of Object.entries(gesture.by ?? {})) {
    if (!TRANSFORM_PROPERTIES.includes(property)) fail(`A ${layer.kind} layer has no property ${property}`);
    if (!Number.isFinite(delta)) fail(`The change of ${PROPERTY_NAMES[property]} is a finite number`);
    add(property, delta);
  }
  for (const [property, value] of Object.entries(gesture.to ?? {})) {
    if (!TRANSFORM_PROPERTIES.includes(property)) fail(`A ${layer.kind} layer has no property ${property}`);
    if (!Number.isFinite(value)) fail(`${PROPERTY_NAMES[property]} is a finite number`);
    targets.set(property, value);
  }
  // A property the gesture leaves where it was keeps its value, even off the snapping grid.
  for (const [property, value] of targets) targets.set(property, value === base(property) ? value : snapped(property, value, options));
  return targets;
}

// Writes value `v` at step `t` of a track (a copy is returned): the key
// there changes, otherwise a key with curve `curve` goes in, the earlier
// key's curve split so the movement up to it stays (6.5).
function keyed(track, t, v, curve) {
  const next = (track ?? []).map(key => ({...key}));
  const index = keyAt(next, t);
  if (index >= 0) next[index].v = v;
  else insertKey(next, t, {value: v, curve});
  return next;
}

// Auto-key and rest pose ---------------------------------------------------------

// The Transform tool's gesture or an options-bar change of layer `layerId`
// at `step` of edge `edgeId` (6.5): `change` is {move: [dx, dy], by:
// {property: delta}, to: {property: value}}. Only properties whose keyed
// value changes get keys at the step, with the keyed value plus the delta,
// snapped; a key there changes, otherwise one goes in with `curve` (the
// default interpolation, linear unless given). With `rest` the rest values
// change instead (Rest pose), and the status says which of them this edge
// keys, as it then shows its keys. Options: curve, rest, subPixel, snap
// (15°), parameters (the slider values, which place the parent) and label.
// The result lists the changed properties.
export function transformLayer(doc, edgeId, layerId, step, change = {}, options = {}) {
  return documentEdit(doc, options.label ?? 'Transform', d => {
    const {edge, graph, layer} = edgeLayer(d, edgeId, layerId);
    checkStep(edge, step);
    const curve = checkCurve(options.curve);
    const rest = options.rest === true;
    const restValue = property => has(layer.values, property) ? layer.values[property] : DEFAULTS[property];
    const base = rest ? restValue : property => keyedValue(d, layer, property, edge, step);
    const targets = gestureValues(d, graph, layer, edge, step, change, base, options);
    const changed = [...targets].filter(([property, value]) => value !== base(property));
    const properties = changed.map(([property]) => property);
    if (!changed.length) return unchanged({properties});
    if (rest) {
      const values = {...layer.values};
      for (const [property, value] of changed) {
        if (value === DEFAULTS[property]) delete values[property];
        else values[property] = value;
      }
      const ordered = inPropertyOrder(values);
      if (graph === d) checkMetadata(d, {layers: new Map([[layer.id, {...layer, values: ordered}]])});
      const tracked = properties.filter(property => contentOf(edge, layer.id)?.tracks?.[property]?.length);
      const status = tracked.length ? `${listOf(tracked.map(property => PROPERTY_NAMES[property]))} ${tracked.length === 1 ? 'is' : 'are'} keyed on this edge; the rest ${tracked.length === 1 ? 'value shows' : 'values show'} on edges without keys.` : '';
      return {edges: [], status, apply: () => {
        layer.values = ordered;
        return {properties, status};
      }};
    }
    checkTakesKeys(graph, edge, layer);
    const tracks = contentOf(edge, layer.id)?.tracks ?? {};
    const next = new Map(changed.map(([property, value]) => [property, keyed(tracks[property], step, value, curve)]));
    return {edges: [edge.id], apply: () => {
      applyTracks(edge, layer, next);
      return {properties};
    }};
  });
}

// Tracks or rest values in property order (3.12), `param.<name>` last in
// the order they came, so a document reads the same however its keys came.
function inPropertyOrder(object) {
  const rank = name => PROPERTIES.includes(name) ? PROPERTIES.indexOf(name) : PROPERTIES.length;
  return Object.fromEntries(Object.keys(object).sort((a, b) => rank(a) - rank(b)).map(name => [name, object[name]]));
}

// Keys and lanes ------------------------------------------------------------------

function selectionOf(layer, entry, selection) {
  const chosen = [];
  for (const [property, times] of Object.entries(selection ?? {})) {
    checkProperty(layer, property);
    const track = entry?.tracks?.[property];
    if (!track) fail(`${PROPERTY_NAMES[property] ?? property} has no keys on this edge`);
    const list = times === null || times === undefined ? track.map(key => key.t) : times;
    for (const t of list) if (keyAt(track, t) < 0) fail(`${PROPERTY_NAMES[property] ?? property} has no key at step ${t + 1}`);
    chosen.push([property, new Set(list)]);
  }
  if (!chosen.length) fail('Select keys first');
  return chosen;
}

// The key diamond and K (6.5, 6.11): when every one of `properties` has a
// key at `step` they all lose it, otherwise each one without a key gets one
// that keeps the motion (its value there, the curve split). A track left
// without keys goes, so the rest value shows again.
export function toggleKeys(doc, edgeId, layerId, step, properties = TRANSFORM_PROPERTIES) {
  return documentEdit(doc, 'Keys', d => {
    const {edge, graph, layer} = edgeLayer(d, edgeId, layerId);
    checkStep(edge, step);
    for (const property of properties) checkProperty(layer, property);
    const tracks = contentOf(edge, layer.id)?.tracks ?? {};
    const keyedHere = property => keyAt(tracks[property] ?? [], step) >= 0;
    const remove = properties.every(keyedHere);
    if (!remove) checkTakesKeys(graph, edge, layer);
    const next = new Map();
    for (const property of properties) {
      const value = keyedValue(d, layer, property, edge, step);
      if (remove) next.set(property, tracks[property].filter(key => key.t !== step).map(key => ({...key})));
      // A state without a request has no value to key.
      else if (!keyedHere(property) && value !== null) next.set(property, keyed(tracks[property], step, value, undefined));
    }
    if (remove && graph === d) checkMetadata(d, {contents: new Map([[edge.id, contentAfter(edge, layer, next)]])});
    return {edges: [edge.id], apply: () => {
      applyTracks(edge, layer, next);
      return {keyed: !remove, properties: [...next.keys()]};
    }};
  });
}

// The content of `edge` with layer `layer`'s tracks replaced (an empty
// track removed), for checkMetadata.
function contentAfter(edge, layer, tracks) {
  return edge.content.map(entry => {
    if (entry.layer !== layer.id) return entry;
    const next = {...entry.tracks};
    for (const [property, track] of tracks) {
      if (track.length) next[property] = track;
      else delete next[property];
    }
    return {...entry, tracks: next};
  });
}

function applyTracks(edge, layer, tracks) {
  const create = [...tracks.values()].some(track => track.length);
  const entry = contentOf(edge, layer.id, create && layer.kind);
  if (!entry) return;
  for (const [property, track] of tracks) {
    if (track.length) entry.tracks[property] = track;
    else delete entry.tracks[property];
  }
  entry.tracks = inPropertyOrder(entry.tracks);
}

// A lane's number field or state select (6.5): `value` keyed at `step` of
// any property of the layer's kind, without snapping. A new key takes
// `curve`; state keys hold. Values are checked as rest values are (3.8).
export function setKeyValue(doc, edgeId, layerId, property, step, value, {curve} = {}) {
  return documentEdit(doc, 'Key', d => {
    const {edge, graph, layer} = edgeLayer(d, edgeId, layerId);
    checkStep(edge, step);
    checkProperty(layer, property);
    checkTakesKeys(graph, edge, layer);
    if (property === 'state') {
      if (!Number.isInteger(value) || value < 0 || value > 65535) fail('A state is a whole number from 0 to 65535');
    } else if (!Number.isFinite(value)) fail(`${PROPERTY_NAMES[property] ?? property} is a finite number`);
    else if (RANGES[property] && (value < RANGES[property][0] || value > RANGES[property][1])) {
      fail(`${PROPERTY_NAMES[property]} is a number from ${RANGES[property][0]} to ${RANGES[property][1]}`);
    } else if (property === 'rate' && (value < 0 || value > 64)) fail('Rate is a number from 0 to 64');
    const newCurve = property === 'state' ? HOLD : checkCurve(curve, property);
    const track = contentOf(edge, layer.id)?.tracks?.[property];
    const index = track ? keyAt(track, step) : -1;
    if (index >= 0 && track[index].v === value) return unchanged({});
    const next = new Map([[property, keyed(track, step, value, newCurve)]]);
    return {edges: [edge.id], apply: () => { applyTracks(edge, layer, next);return {}; }};
  });
}

// Deletes the selected keys; a track left without keys goes.
export function deleteKeys(doc, edgeId, layerId, selection) {
  return documentEdit(doc, 'Delete keys', d => {
    const {edge, graph, layer} = edgeLayer(d, edgeId, layerId);
    const entry = contentOf(edge, layer.id);
    const next = new Map(selectionOf(layer, entry, selection).map(([property, times]) =>
      [property, entry.tracks[property].filter(key => !times.has(key.t)).map(key => ({...key}))]));
    if (graph === d) checkMetadata(d, {contents: new Map([[edge.id, contentAfter(edge, layer, next)]])});
    return {edges: [edge.id], apply: () => { applyTracks(edge, layer, next);return {}; }};
  });
}

// Gives the selected keys a curve: a preset, "hold", or a Custom… bezier.
// State keys always hold: they take hold or linear, never a bezier.
export function setKeyCurves(doc, edgeId, layerId, selection, curve) {
  return documentEdit(doc, 'Interpolation', d => {
    const {edge, layer} = edgeLayer(d, edgeId, layerId);
    const entry = contentOf(edge, layer.id);
    const next = new Map(selectionOf(layer, entry, selection).map(([property, times]) => {
      const value = checkCurve(curve, property);
      return [property, entry.tracks[property].map(key => {
        const copy = {...key};
        if (times.has(key.t)) setCurve(copy, value);
        return copy;
      })];
    }));
    return {edges: [edge.id], apply: () => { applyTracks(edge, layer, next);return {}; }};
  });
}

// Moves the selected keys by `delta` whole steps (6.2 key drags), as far as
// the edge and the nearest unselected key allow, so keys never pass one
// another. Returns {delta}, the move made.
export function moveKeysBy(doc, edgeId, layerId, selection, delta) {
  return documentEdit(doc, 'Move keys', d => {
    const {edge, layer} = edgeLayer(d, edgeId, layerId);
    if (!Number.isInteger(delta)) fail('Keys move by whole steps');
    const entry = contentOf(edge, layer.id), chosen = selectionOf(layer, entry, selection);
    const [low, high] = moveLimits(edge, entry, chosen);
    const move = Math.max(low, Math.min(high, delta));
    if (move === 0) return unchanged({delta: 0});
    const next = new Map(chosen.map(([property, times]) => [property, entry.tracks[property].map(key => ({...key, t: times.has(key.t) ? key.t + move : key.t}))]));
    return {edges: [edge.id], apply: () => { applyTracks(edge, layer, next);return {delta: move}; }};
  });
}

// How far the chosen keys may move, [low, high] in whole steps: to the
// edge's ends and up to the nearest unselected key.
function moveLimits(edge, entry, chosen) {
  let low = -Infinity, high = Infinity;
  for (const [property, times] of chosen) {
    const track = entry.tracks[property];
    track.forEach((key, index) => {
      if (!times.has(key.t)) return;
      const before = track[index - 1], after = track[index + 1];
      low = Math.max(low, (before && !times.has(before.t) ? before.t + 1 : 0) - key.t);
      high = Math.min(high, (after && !times.has(after.t) ? after.t - 1 : edge.steps - 1) - key.t);
    });
  }
  return [low, high];
}

// The move a drag of the selected keys by `delta` steps makes (moveKeysBy
// clamps it the same way), for the dope sheet to show while it is dragged.
export function keyMoveFor(doc, edgeId, layerId, selection, delta) {
  const {edge, layer} = edgeLayer(doc, edgeId, layerId), entry = contentOf(edge, layer.id);
  const [low, high] = moveLimits(edge, entry, selectionOf(layer, entry, selection));
  return Math.max(low, Math.min(high, delta));
}

// The keys a layer has at one step on an edge, as a selection
// ({x: [step], ...}), or null without any: what a key's diamond stands for.
export function keysAtStep(doc, edgeId, layerId, step) {
  const edge = edgeById(doc, edgeId), tracks = (edge && contentOf(edge, layerId)?.tracks) ?? {}, selection = {};
  for (const [property, track] of Object.entries(tracks)) if (track.some(key => key.t === step)) selection[property] = [step];
  return Object.keys(selection).length ? selection : null;
}

// Copy keys at the playhead (6.5): the selected keys as a clip, their times
// counted from the first.
export function copyKeys(doc, edgeId, layerId, selection) {
  const {edge, layer} = edgeLayer(doc, edgeId, layerId);
  const entry = contentOf(edge, layer.id), chosen = selectionOf(layer, entry, selection);
  const start = Math.min(...chosen.flatMap(([, times]) => [...times]));
  return {kind: layer.kind, tracks: Object.fromEntries(chosen.map(([property, times]) =>
    [property, entry.tracks[property].filter(key => times.has(key.t)).map(key => ({...key, t: key.t - start}))]))};
}

// Paste keys at the playhead: the clip's keys from `step` on, replacing the
// keys at their steps. Keys past the end of the edge are dropped.
export function pasteKeys(doc, edgeId, layerId, step, clip) {
  return documentEdit(doc, 'Paste keys', d => {
    const {edge, graph, layer} = edgeLayer(d, edgeId, layerId);
    checkStep(edge, step);
    if (!clip?.tracks || !Object.keys(clip.tracks).length) fail('No keys have been copied');
    checkTakesKeys(graph, edge, layer);
    const tracks = contentOf(edge, layer.id)?.tracks ?? {}, next = new Map();
    for (const [property, keys] of Object.entries(clip.tracks)) {
      checkProperty(layer, property);
      const pasted = keys.map(key => ({...structuredClone(key), t: step + key.t})).filter(key => key.t < edge.steps);
      const times = new Set(pasted.map(key => key.t));
      next.set(property, [...(tracks[property] ?? []).filter(key => !times.has(key.t)), ...pasted].sort((a, b) => a.t - b.t));
    }
    return {edges: [edge.id], apply: () => { applyTracks(edge, layer, next);return {}; }};
  });
}

// Record motion ------------------------------------------------------------------------

// Record motion (6.5): `samples` are the steps reached while the pointer
// was down, in order, each {step, move, by, to} as in transformLayer and
// counted from where the drag began. Every reached step gets a key per
// dragged property: the keyed value at the drag's first step plus the
// change, snapped. The keys of those properties within the span of reached
// steps are replaced; a step reached twice keeps the later sample. The
// status counts the steps keyed: "Recorded 14 keys".
export function recordMotion(doc, edgeId, layerId, samples, options = {}) {
  return documentEdit(doc, 'Record motion', d => {
    const {edge, graph, layer} = edgeLayer(d, edgeId, layerId);
    if (!Array.isArray(samples) || !samples.length) fail('Nothing was recorded');
    for (const {step} of samples) checkStep(edge, step);
    checkTakesKeys(graph, edge, layer);
    const curve = checkCurve(options.curve);
    const start = samples[0].step;
    const startValues = new Map(TRANSFORM_PROPERTIES.map(property => [property, keyedValue(d, layer, property, edge, start)]));
    const byStep = new Map(), properties = new Set();
    for (const recorded of samples) {
      const values = gestureValues(d, graph, layer, edge, recorded.step, recorded, property => startValues.get(property), options);
      for (const property of values.keys()) properties.add(property);
      byStep.set(recorded.step, values);
    }
    if (!properties.size) fail('Drag the layer or a handle to record motion');
    const steps = [...byStep.keys()].sort((a, b) => a - b), from = steps[0], to = steps.at(-1);
    const tracks = contentOf(edge, layer.id)?.tracks ?? {}, next = new Map();
    for (const property of TRANSFORM_PROPERTIES.filter(name => properties.has(name))) {
      const kept = (tracks[property] ?? []).filter(key => key.t < from || key.t > to).map(key => ({...key}));
      const added = steps.map(step => {
        const key = {t: step, v: byStep.get(step).get(property) ?? snapped(property, startValues.get(property), options)};
        setCurve(key, curve);
        return key;
      });
      next.set(property, [...kept, ...added].sort((a, b) => a.t - b.t));
    }
    const status = `Recorded ${plural(steps.length, 'key', 'keys')}`;
    return {edges: [edge.id], status, apply: () => {
      applyTracks(edge, layer, next);
      return {steps, properties: [...next.keys()], status};
    }};
  });
}

// Keep pose ----------------------------------------------------------------------------

// Moves the pivot of a layer to `pivot`, snapped to 0.5 px (6.5). Turned or
// scaled about another pivot the layer lands elsewhere, by Δ = (I − R·S)(p −
// p') for the keyed rotation R and scales S. Keep pose puts it back, so
// W(L), and with it every child and copy, stays as it was: the rest x and y
// take the Δ of the rest rotation and scales, so an edge without keys for
// them keeps its place without keys; then on every edge of the layer's graph
// where an axis would still show another value at some step, that axis
// takes old value + Δs at each step s (a linear key per step, or one key
// when the value is the same at every step). A pivot at the canvas centre
// is stored as the default (null).
export function movePivot(doc, graphId, layerId, pivot, {keepPose = true} = {}) {
  return documentEdit(doc, 'Move pivot', d => {
    const graph = layerGraph(d, graphId), layer = needLayer(graph, layerId);
    if (!Array.isArray(pivot) || pivot.length !== 2 || !pivot.every(Number.isFinite)) fail('A pivot is two finite numbers of pixels');
    const next = pivot.map(value => clamp(Math.round(value * 2) / 2, [-MAX_COORDINATE, MAX_COORDINATE]) || 0);
    const old = pivotOf(d, layer);
    if (next[0] === old[0] && next[1] === old[1]) return unchanged({pivot: layer.pivot});
    const stored = next[0] === d.width / 2 && next[1] === d.height / 2 ? null : next;
    const dpx = old[0] - next[0], dpy = old[1] - next[1];
    // S5's 2×2 at (rotation, scale_x, scale_y) applied to the pivot move in
    // local()'s order, so a value plus its Δ is what local() needs.
    const shift = (rotation, sx, sy) => {
      const [sn, cs] = detSinCos(rotation);
      const a = cs * sx, b = -(sn * sy), c = sn * sx, dd = cs * sy;
      return [dpx - (a * dpx + b * dpy), dpy - (c * dpx + dd * dpy)];
    };
    const rest = property => has(layer.values, property) ? layer.values[property] : DEFAULTS[property];
    const restShift = shift(rest('rotation'), rest('scale_x'), rest('scale_y'));
    const values = {...layer.values};
    ['x', 'y'].forEach((axis, i) => {
      if (restShift[i] === 0) return;
      const value = rest(axis) + restShift[i];
      if (!(Math.abs(value) <= MAX_COORDINATE)) fail(`Keeping the pose would put ${layerLabel(graph, layer)} more than ${MAX_COORDINATE} pixels away; move the pivot less far`);
      if (value === 0) delete values[axis];
      else values[axis] = value;
    });
    const restMoves = restShift.some(delta => delta !== 0);
    const rewrites = [];
    for (const edge of graph.edges) {
      // A clip without an entry shows nothing on the edge, so nothing moves there.
      if (showsNoClip(edge, layer)) continue;
      const tracks = contentOf(edge, layer.id)?.tracks ?? {};
      const axes = ['x', 'y'].map(name => ({name, keyed: tracks[name]?.length > 0, values: [], changed: false}));
      for (let step = 0; step < edge.steps; step++) {
        const value = property => keyedValue(d, layer, property, edge, step);
        const delta = shift(value('rotation'), value('scale_x'), value('scale_y'));
        axes.forEach((axis, i) => {
          const kept = value(axis.name) + delta[i];
          // A keyed axis shows its track; one without keys shows the new rest value.
          const shown = axis.keyed ? value(axis.name) : has(values, axis.name) ? values[axis.name] : 0;
          if (kept !== shown) axis.changed = true;
          axis.values.push(kept);
        });
      }
      const changed = axes.filter(axis => axis.changed);
      if (changed.length) rewrites.push({edge, tracks: new Map(changed.map(axis => [axis.name, perStep(axis.values)]))});
    }
    const count = rewrites.length, moves = count > 0 || restMoves;
    const status = !moves ? 'Pivot moved.' : !keepPose ? 'Set the pivot before animating rotation.'
      : count ? `Pivot moved; x and y were keyed on every step of ${plural(count, 'edge', 'edges')} to keep the drawing in place.`
        : 'Pivot moved; the rest x and y changed to keep the drawing in place.';
    if (!keepPose) rewrites.length = 0;
    const restValues = keepPose && restMoves ? inPropertyOrder(values) : layer.values;
    // Without keys the file may be format 1 again.
    if (graph === d && !rewrites.length) checkMetadata(d, {layers: new Map([[layer.id, {...layer, pivot: stored, values: restValues}]])});
    return {edges: rewrites.map(({edge}) => edge.id), status, apply: () => {
      layer.pivot = stored;
      layer.values = restValues;
      for (const {edge, tracks} of rewrites) applyTracks(edge, layer, tracks);
      return {pivot: stored, edges: rewrites.map(({edge}) => edge.id), status};
    }};
  });
}

// One key per step, or one key when every step has the same value.
function perStep(values) {
  if (values.every(value => value === values[0])) return [{t: 0, v: values[0]}];
  return values.map((v, t) => ({t, v}));
}

// The centre of the opaque pixels of the layer's drawing at a step (Centre
// in the layer menu, and a double tap on the crosshair), on the 0.5 px
// grid, or null when the cel is empty or blank.
export function opaqueCentre(doc, edgeId, layerId, step) {
  const {edge, layer} = edgeLayer(doc, edgeId, layerId);
  checkStep(edge, step);
  const cel = contentOf(edge, layer.id)?.cels?.[step] ?? null;
  const bounds = cel === null ? null : opaqueBounds(doc, [doc.pixels.get(cel)]);
  return bounds ? [(bounds.left + bounds.right + 1) / 2, (bounds.top + bounds.bottom + 1) / 2] : null;
}

// Whether pixel `i` of a drawing of `format` shows anything.
const drawn = (format, data, i) => format === 'field' ? data[i] > 0 : data[i * CHANNELS[format] + CHANNELS[format] - 1] > 0;

// The bounds of the pixels any of `drawings` shows, inclusive, or null.
function opaqueBounds(doc, drawings) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const data of drawings) {
    if (!data) continue;
    for (let y = 0; y < doc.height; y++) {
      for (let x = 0; x < doc.width; x++) {
        if (!drawn(doc.format, data, y * doc.width + x)) continue;
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
  }
  return right < left ? null : {left, top, right, bottom};
}

// Simplify keys --------------------------------------------------------------------------

// Simplify keys (7.3) on the selected keys of each property, or on its
// whole track when its times are null; without a selection, on every
// transform track of the edge. Between the first and the last selected key
// each step is sampled and Ramer–Douglas–Peucker keeps the steps the
// motion strays more than SIMPLIFY_TOLERANCE from a straight line between
// kept ones. The first and last keys, each hold key and the key that ends
// a hold are always kept; the kept steps become linear keys with the value
// shown there, except the holds, and the last key keeps the curve that
// leads on past the selection.
export function simplifyKeys(doc, edgeId, layerId, selection = null) {
  return documentEdit(doc, 'Simplify keys', d => {
    const {edge, layer} = edgeLayer(d, edgeId, layerId);
    const entry = contentOf(edge, layer.id);
    const chosen = selection ? Object.keys(selection) : TRANSFORM_PROPERTIES.filter(property => entry?.tracks?.[property]);
    if (!chosen.length) fail('This layer has no keys on this edge');
    const next = new Map();
    for (const property of chosen) {
      if (!has(SIMPLIFY_TOLERANCE, property)) fail('Simplify works on the keys of x, y, rotation, scale and opacity');
      const [[, times]] = selectionOf(layer, entry, {[property]: selection?.[property] ?? null});
      const track = entry.tracks[property], simple = simplified(track, times, SIMPLIFY_TOLERANCE[property]);
      if (JSON.stringify(simple) !== JSON.stringify(track)) next.set(property, simple);
    }
    if (!next.size) fail('These keys are as simple as they get');
    return {edges: [edge.id], apply: () => {
      applyTracks(edge, layer, next);
      return {properties: [...next.keys()]};
    }};
  });
}

function simplified(track, times, tolerance) {
  const indices = track.map((key, index) => times.has(key.t) ? index : -1).filter(index => index >= 0);
  const first = indices[0], last = indices.at(-1);
  if (last === first) return track.map(key => ({...key}));
  // Keys that always stay, as indices into the track.
  const fixed = new Set([first, last]);
  for (let index = first; index < last; index++) {
    if (track[index].curve === HOLD) {
      fixed.add(index);
      fixed.add(index + 1);
    }
  }
  const anchors = [...fixed].sort((a, b) => a - b);
  const kept = [];
  for (let i = 0; i < anchors.length; i++) {
    const from = track[anchors[i]];
    kept.push({t: from.t, v: from.v, ...(from.curve === HOLD ? {curve: HOLD} : {})});
    if (i === anchors.length - 1 || from.curve === HOLD) continue;
    const to = track[anchors[i + 1]];
    const steps = [];
    for (let t = from.t; t <= to.t; t++) steps.push({t, v: sample(track, t)});
    for (const step of reduce(steps, tolerance).slice(1, -1)) kept.push({t: step.t, v: step.v});
  }
  const end = kept.at(-1), original = track[last];
  if (original.curve !== undefined && last < track.length - 1) setCurve(end, original.curve);
  return [...track.slice(0, first).map(key => ({...key})), ...kept, ...track.slice(last + 1).map(key => ({...key}))];
}

// Ramer–Douglas–Peucker on the vertical deviation from the straight line
// between the ends, which is what a linear key between them shows.
function reduce(points, tolerance) {
  if (points.length < 3) return points;
  const a = points[0], b = points.at(-1);
  let worst = 0, at = -1;
  for (let i = 1; i < points.length - 1; i++) {
    const line = a.v + (b.v - a.v) * ((points[i].t - a.t) / (b.t - a.t));
    const deviation = Math.abs(points[i].v - line);
    if (deviation > worst) {
      worst = deviation;
      at = i;
    }
  }
  if (worst <= tolerance) return [a, b];
  return [...reduce(points.slice(0, at + 1), tolerance).slice(0, -1), ...reduce(points.slice(at), tolerance)];
}

// Bake transform ------------------------------------------------------------------------

// Bake transform into drawings (7.3) of a drawing layer on one edge: each
// cel is drawn through local(L) of its step, from keyed values (no shares,
// no parent), as the entry [cel, inverse, 255, null], into a new drawing;
// equal (cel, inverse) pairs share one. A drawing that comes out as it was
// (always under the identity, which S13 shows unchanged) is kept. Then the
// x, y, rotation and scale tracks go, and where a rest value of those is not
// the default a key {t: 0, v: default} keeps it off this edge. Opacity is
// not baked. Refused for a layer that carries others, which would move.
export function bakeTransform(doc, edgeId, layerId) {
  return documentEdit(doc, 'Bake transform', d => {
    const {edge, graph, layer} = edgeLayer(d, edgeId, layerId);
    const label = layerLabel(graph, layer);
    if (layer.kind !== 'drawing') fail('Only a drawing layer can be baked');
    const children = graph.layers.filter(other => other.parent === layer.id);
    if (children.length) fail(`${label} carries ${listOf(children.map(child => layerLabel(graph, child)))}, which baking would move`);
    const entry = contentOf(edge, layer.id), tracks = entry?.tracks ?? {};
    if (!entry?.cels.some(cel => cel !== null)) fail(`${label} shows no drawing on this edge`);
    const restKeys = PLACEMENT.filter(property => has(layer.values, property) && layer.values[property] !== DEFAULTS[property]);
    if (!PLACEMENT.some(property => tracks[property]) && !restKeys.length) fail(`${label} is not moved, turned or scaled on this edge`);
    const pivot = pivotOf(d, layer), shared = new Map(), add = [];
    let id = newFrameId(d);
    const cels = entry.cels.map((cel, step) => {
      if (cel === null) return null;
      const matrix = localMatrix(Object.fromEntries(PLACEMENT.map(property => [property, keyedValue(d, layer, property, edge, step)])), pivot);
      const inverse = quantizedInverse(matrix);
      const pair = `${cel} ${inverse ?? 'none'}`;
      if (!shared.has(pair)) {
        if (inverse && inverse.every((value, index) => value === IDENTITY[index])) shared.set(pair, cel);
        else {
          const source = d.pixels.get(cel);
          const baked = compositeEntries(d.format, d.width, d.height, inverse ? [['item', cel, ...inverse, 255, null]] : [], k => d.pixels.get(k)).data;
          if (source && sameBytes(source, baked)) shared.set(pair, cel);
          else {
            shared.set(pair, id);
            add.push([id++, baked]);
          }
        }
      }
      return shared.get(pair);
    });
    const nextTracks = {...tracks};
    for (const property of PLACEMENT) delete nextTracks[property];
    for (const property of restKeys) nextTracks[property] = [{t: 0, v: DEFAULTS[property]}];
    checkPool(d, edge, layer, cels);
    if (graph === d) checkMetadata(d, {contents: new Map([[edge.id, edge.content.map(other => other === entry ? {...entry, cels, tracks: nextTracks} : other)]])});
    return {edges: [edge.id], frames: add.map(([frame]) => frame), apply: () => {
      for (const [frame, data] of add) d.pixels.set(frame, data);
      entry.cels = cels;
      entry.tracks = inPropertyOrder(nextTracks);
      return {drawings: add.map(([frame]) => frame)};
    }};
  });
}

const sameBytes = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);

// The pool limits after layer `layer` of `edge` shows `cels`.
function checkPool(doc, edge, layer, cels, extra = 0) {
  const pool = new Set();
  for (const graph of allGraphs(doc)) {
    const layers = graph.layers.filter(other => other.kind === 'drawing');
    for (const other of graph.edges) {
      for (const drawing of layers) {
        const list = other === edge && drawing === layer ? cels : contentOf(other, drawing.id)?.cels ?? [];
        for (const id of list) if (id !== null) pool.add(id);
      }
    }
  }
  const size = pool.size + extra;
  if (size > MAX_FRAMES) fail(`An animation can hold at most ${MAX_FRAMES} drawings`);
  if (size * framePixels(doc) > MAX_PIXEL_BYTES) fail('The drawings of this animation would exceed 32 MiB');
}

// A layer name of at most 64 characters: `base` shortened, then `suffix`.
const nameWith = (base, suffix) => base.slice(0, 64 - suffix.length).trimEnd() + suffix;

// Lift to layer -------------------------------------------------------------------------

// Lift to layer (7.3): the pixels of `mask` (a width × height Uint8Array)
// in the drawing of drawing layer `layerId` at `step` become a new drawing
// on a new layer "<layer> part N" directly above, parented to the layer
// with its pivot at the centre of the mask's bounds, shown over the run
// that holds the step. With mode 'cut' (the default) the pixels are cleared
// from the drawing, everywhere it shows: `places` counts its other runs and
// `copies` names the copy layers of the layer, which show it without the
// part, for the confirmation. Mode 'copy' keeps them. The new layer starts
// untransformed and takes what else decides how the layer shows on the edge
// (guide, opacity with its shares and this edge's keys, hidden), so the
// edge looks as it did; animate the part's transform to move it.
export function liftToLayer(doc, edgeId, layerId, step, mask, {mode = 'cut'} = {}) {
  return documentEdit(doc, 'Lift to layer', d => {
    const {edge, graph, layer} = edgeLayer(d, edgeId, layerId);
    checkStep(edge, step);
    if (layer.kind !== 'drawing') fail('Lift to layer needs a drawing layer');
    if (mode !== 'cut' && mode !== 'copy') fail('Lift cuts the pixels or copies them');
    const entry = contentOf(edge, layer.id), cel = entry?.cels?.[step] ?? null;
    if (cel === null) fail('This cel is empty');
    if (!(mask instanceof Uint8Array) || mask.length !== d.width * d.height) fail('Select the pixels to lift first');
    const source = d.pixels.get(cel), n = CHANNELS[d.format];
    const part = new source.constructor(source.length), cut = mode === 'cut' ? source.slice() : null;
    let any = false, left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      const x = i % d.width, y = Math.floor(i / d.width);
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
      if (!drawn(d.format, source, i)) continue;
      any = true;
      for (let c = 0; c < n; c++) part[i * n + c] = source[i * n + c];
      if (cut) cut.fill(0, i * n, i * n + n);
    }
    if (!any) fail('The selection holds no drawn pixels');
    const index = graph.layers.indexOf(layer) + 1, label = layerLabel(graph, layer);
    let number = 1;
    while (graph.layers.some(other => other.name === nameWith(label, ` part ${number}`))) number++;
    const add = addLayer(d, {graph: graphIdOf(d, graph), at: index, name: nameWith(label, ` part ${number}`), guide: layer.guide,
      pivot: [(left + right + 1) / 2, (top + bottom + 1) / 2], parent: layer.id,
      values: has(layer.values, 'opacity') ? {opacity: layer.values.opacity} : {},
      assignments: (layer.assignments ?? []).filter(assignment => assignment.property === 'opacity')});
    const opacity = entry.tracks?.opacity;
    const content = {hidden: entry.hidden === true, tracks: opacity?.length ? {opacity: structuredClone(opacity)} : {}};
    const run = runAt(d, edgeId, step, {layer: layer.id}), drawing = newFrameId(d);
    const cels = Array.from({length: edge.steps}, (_, s) => s >= run.start && s <= run.end ? drawing : null);
    checkPool(d, edge, layer, entry.cels, 1);
    const places = drawingUses(d).get(cel).length - 1;
    const copies = cut ? graph.layers.filter(other => other.kind === 'copy' && other.source === layer.id).map(other => layerLabel(graph, other)) : [];
    return {edges: [edgeId], frames: cut ? [drawing, cel] : [drawing], places, copies, apply: () => {
      const {layer: id} = add.change(d);
      d.pixels.set(drawing, part);
      if (cut) d.pixels.set(cel, cut);
      Object.assign(contentOf(edge, id, true), content, {cels});
      return {layer: id, index, drawing, places};
    }};
  });
}

// Match pose ----------------------------------------------------------------------------

// The edges whose boundary pose Match pose can take for edge `edgeId` (6.5),
// by id: 'incoming' lists the edges that arrive at its start node, an edge
// ending there at its last step and a bidirectional edge starting there at
// step 0; 'outgoing' lists the edges that leave its end node, an edge
// starting there at step 0 and a bidirectional edge ending there at its
// last step (the step it shows first when played backwards). Each is
// {edge, step}, the first preselected; a loop lists itself.
export function poseNeighbours(doc, edgeId, direction = 'incoming') {
  pixelDocument(doc);
  const edge = edgeById(doc, edgeId) ?? fail(`Edge ${edgeId} does not exist`);
  if (direction !== 'incoming' && direction !== 'outgoing') fail('Match the pose of an incoming or an outgoing edge');
  const node = direction === 'incoming' ? edge.from : edge.to, found = [];
  for (const other of graphOfEdge(doc, edgeId).edges) {
    const near = direction === 'incoming' ? other.to : other.from, far = direction === 'incoming' ? other.from : other.to;
    const last = other.steps - 1;
    if (near === node) found.push({edge: other.id, step: direction === 'incoming' ? last : 0});
    else if (other.bidirectional && far === node) found.push({edge: other.id, step: direction === 'incoming' ? 0 : last});
  }
  return found.sort((a, b) => a.edge - b.edge);
}

// Match pose (6.5): this edge's first step ('incoming') or last step
// ('outgoing') takes the six transform values that `from` (an edge of
// poseNeighbours, by default the first) shows at its boundary, without
// shares, on every layer or the layers listed in `layers`. Only values that
// differ get keys, with `curve` for new keys. With `drawing` (the default)
// drawing layers also take its cel there.
export function matchPose(doc, edgeId, {direction = 'incoming', from, layers = null, drawing = true, curve} = {}) {
  return documentEdit(doc, 'Match pose', d => {
    const neighbours = poseNeighbours(d, edgeId, direction);
    if (!neighbours.length) fail(direction === 'incoming' ? 'No edge arrives where this edge starts' : 'No edge leaves where this edge ends');
    const neighbour = from === undefined ? neighbours[0] : neighbours.find(each => each.edge === from) ?? fail(`Edge ${from} does not ${direction === 'incoming' ? 'arrive where this edge starts' : 'leave where this edge ends'}`);
    const edge = edgeById(d, edgeId), graph = graphOfEdge(d, edgeId), other = edgeById(d, neighbour.edge);
    const step = direction === 'incoming' ? 0 : edge.steps - 1, newCurve = checkCurve(curve);
    const chosen = layers === null ? graph.layers : layers.map(id => needLayer(graph, id));
    const changes = [];
    for (const layer of chosen) {
      if (showsNoClip(edge, layer)) continue;
      const tracks = contentOf(edge, layer.id)?.tracks ?? {}, next = new Map();
      for (const property of TRANSFORM_PROPERTIES) {
        const value = keyedValue(d, layer, property, other, neighbour.step);
        if (value !== keyedValue(d, layer, property, edge, step)) next.set(property, keyed(tracks[property], step, value, newCurve));
      }
      let cel;
      if (drawing && layer.kind === 'drawing') {
        const theirs = contentOf(other, layer.id)?.cels?.[neighbour.step] ?? null;
        if (theirs !== (contentOf(edge, layer.id)?.cels?.[step] ?? null)) cel = theirs;
      }
      if (next.size || cel !== undefined) changes.push({layer, tracks: next, cel});
    }
    if (graph === d) {
      const content = edge.content.map(entry => {
        const change = changes.find(each => each.layer.id === entry.layer);
        return change?.cel === undefined ? entry : {...entry, cels: entry.cels.map((value, s) => s === step ? change.cel : value)};
      });
      checkMetadata(d, {contents: new Map([[edge.id, content]])});
    }
    return {edges: [edge.id], apply: () => {
      for (const {layer, tracks, cel} of changes) {
        applyTracks(edge, layer, tracks);
        if (cel !== undefined) {
          const entry = contentOf(edge, layer.id, cel !== null);
          if (entry) entry.cels[step] = cel;
        }
      }
      return {edge: other.id, step: neighbour.step, layers: changes.map(({layer}) => layer.id)};
    }};
  });
}

// Parents -------------------------------------------------------------------------------

// Parent (6.2's layer menu): layer `layerId` follows `parentId`, or no
// layer with null. Parents carry transform only (S7). Refused for a copy
// layer, which follows its source and has no parent, for the layer itself,
// for a copy layer as the parent, and for a cycle, naming the chain. A
// chain is at most 63 layers long, as a graph holds 64, and a parent needs
// a second layer, so the file stays format 2 either way.
export function setParent(doc, graphId, layerId, parentId) {
  return documentEdit(doc, 'Parent', d => {
    const graph = layerGraph(d, graphId), layer = needLayer(graph, layerId), label = layerLabel(graph, layer);
    if ((layer.parent ?? null) === parentId) return unchanged({parent: parentId});
    if (parentId !== null) {
      if (layer.kind === 'copy') fail(`${label} copies another layer and follows it, so it has no parent`);
      if (parentId === layerId) fail(`${label} cannot carry itself`);
      const parent = needLayer(graph, parentId), name = layerLabel(graph, parent);
      if (parent.kind === 'copy') fail(`${name} copies another layer, so it cannot carry layers`);
      const chain = [parent];
      for (let up = parent.parent ?? null; up !== null; up = layerById(graph, up)?.parent ?? null) {
        const next = layerById(graph, up);
        if (!next || chain.includes(next)) break;
        chain.push(next);
        if (next === layer) fail(`${name} follows ${label} (${chain.map(each => layerLabel(graph, each)).join(' › ')}), so it cannot carry it`);
      }
    }
    return {edges: [], apply: () => {
      layer.parent = parentId;
      return {parent: parentId};
    }};
  });
}

// Copy layers --------------------------------------------------------------------------

// Add layer › Copy of <layer> (6.5): a copy layer below its source, with a
// preset. 'shadow' (Image and Matte) is tinted black at scale_y −0.4 and
// opacity 0.35, 'reflection' is at scale_y −1 and opacity 0.5, both with
// the pivot at (width/2, the lowest drawn row of the source's drawings on
// its graph's edges + 1; the canvas's bottom for a source without
// drawings), and 'plain' copies it untransformed. The copy is named
// "<source> shadow", "<source> reflection" or "<source> copy".
export function addCopyLayer(doc, graphId, sourceId, {preset = 'plain'} = {}) {
  const edit = d => addLayer(d, copyLayer(d, graphId, sourceId, preset));
  return {...edit(doc), change: d => edit(d).change(d)};
}

// The layer of a copy preset, as addLayer takes it; addLayer refuses a
// source that is a copy or a guide.
function copyLayer(doc, graphId, sourceId, preset) {
  const graph = layerGraph(doc, graphId), source = needLayer(graph, sourceId), label = layerLabel(graph, source);
  if (!COPY_PRESETS.includes(preset)) fail('A copy layer is plain, a shadow or a reflection');
  if (preset === 'shadow' && doc.format === 'field') fail('A shadow needs colour; a Field animation has none to tint');
  const layer = {graph: graphId, at: graph.layers.indexOf(source), kind: 'copy', source: sourceId,
    name: nameWith(label, preset === 'plain' ? ' copy' : ` ${preset}`)};
  if (preset === 'plain') return layer;
  const drawings = source.kind === 'drawing'
    ? [...new Set(graph.edges.flatMap(edge => contentOf(edge, source.id)?.cels ?? []).filter(cel => cel !== null))].map(cel => doc.pixels.get(cel))
    : [];
  const bounds = opaqueBounds(doc, drawings);
  layer.pivot = [doc.width / 2, (bounds ? bounds.bottom : doc.height - 1) + 1];
  layer.values = preset === 'shadow' ? {scale_y: -0.4, opacity: 0.35} : {scale_y: -1, opacity: 0.5};
  if (preset === 'shadow') layer.tint = doc.format === 'image' ? [0, 0, 0] : [0];
  return layer;
}
