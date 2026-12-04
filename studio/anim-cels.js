// Exposure tools of the dope sheet (docs/animation-suite.md 7.2): pure
// functions on the layer document of anim-model.js, without a DOM.
//
// Steps count from 0 and ranges include both ends. `layer` defaults to the
// bottom drawing layer of the edge's graph, the only layer of a format 1
// document; `layers` lists rows for the block tools.
//
// Queries: runsOf(cels) and runAt(doc, edge, step) give runs (holds) as
// {start, end, id}; celRuns adds each run's drawing number and how many other
// runs show its drawing; drawingNumbers, drawingUses and drawingChoices (the
// order of Use drawing…); repeatSource(mode, M, i) is Repeat's g(i).
//
// Edits (newDrawingAt, useDrawing, makeUnique, linkToPrevious, holdBy,
// splitHold, insertSteps, deleteSteps, moveSteps, moveCels, clearCels,
// pasteCels, repeatBlock, retimeSteps, reverseSteps, changeDrawingRate, and
// the layer edits of M6 at the end) leave the document alone and return
// {label, edges, frames, change}. Record one with session.edit(e.change, e)
// or recordEdit(history, doc, e.change, e): `edges` scopes the undo entry
// (null for an edit of every edge) and `frames` lists the drawings it adds.
// change(doc) checks the edit again on the document it gets, applies it and
// returns the cels to select, {start, end} and `id` where one drawing shows.
// A refusal throws an Error with the message for the user, both when the
// edit is made and when it is applied. copyCels returns a clip for pasteCels.
//
// Keys (M7) and clips (M8): an edit is planned as changes of edges, each
// with new cels per layer and how keys move, and its undo scope is the
// edges its plan changes. Edits that insert or delete steps move keys by a
// map of times, and of keys that land on one step the earlier stays.
// Retime, Reverse, Repeat with Include keys and the rate change edit whole
// tracks with anim-track.js, which pins ranges and reverses curves, as a map
// of times cannot do. An edit that changes the steps of an edge a clip
// shows adds the clip's regenerated cels on the parent edges to the plan as
// changes of their own edges (clipFollowers), which widens the scope with
// them; a clip without a generator (another tool's file) refuses it.

import {MAX_FRAMES, MAX_PIXEL_BYTES, MAX_EDGE_FRAMES, poolOrder, validNodeName, drawingLayer, checkLimits, metadataFault} from './anim-format.js';
import {MAX_COORDINATE} from './anim-layers.js';
import {MAX_FPS, allGraphs, graphIdOf, graphById, graphOfEdge, edgeById, layerById, layerLabel, defaultLayerId, contentOf, celsOf, nodeById,
  nodeLabel, isLoop, isVectorDocument, newFrameId, blankFrame, framePixels, poolSize} from './anim-model.js';

// The key edits of Retime, Reverse, Repeat and the rate change (M7).
import {reverseKeys, retimeKeys, repeatKeys, shiftKeys} from './anim-track.js';

export const REPEAT_MODES = ['loop', 'ping-pong'];
// Change drawings per second, keep timing: ×2, ×3, ÷2 and ÷3.
export const RATE_FACTORS = [2, 3, 1 / 2, 1 / 3];

const fail = message => { throw new Error(message); };
const range = (from, to) => Array.from({length: Math.max(0, to - from)}, (_, index) => from + index);

// Runs ----------------------------------------------------------------------------

// The runs of a row of cels: consecutive equal cels, null ones included.
export function runsOf(cels) {
  const runs = [];
  cels.forEach((id, step) => {
    const last = runs.at(-1);
    if (last && last.id === id) last.end = step;
    else runs.push({start: step, end: step, id});
  });
  return runs;
}

function runAround(cels, step) {
  let start = step, end = step;
  while (start > 0 && cels[start - 1] === cels[step]) start--;
  while (end < cels.length - 1 && cels[end + 1] === cels[step]) end++;
  return {start, end, id: cels[step]};
}

function pixelEdge(doc, edgeId) {
  if (isVectorDocument(doc)) fail('A vector animation has no cels; its shapes move between keyframes');
  return edgeById(doc, edgeId) ?? fail(`Edge ${edgeId} does not exist`);
}

function drawingRow(doc, edge, layer) {
  const graph = graphOfEdge(doc, edge.id), id = layer ?? defaultLayerId(graph) ?? fail('Add a drawing layer first');
  if (layerById(graph, id)?.kind !== 'drawing') fail(`Layer ${id} is not a drawing layer`);
  return id;
}

function drawingRows(doc, edge, {layer, layers = [layer]}) {
  const ids = layers.map(id => drawingRow(doc, edge, id));
  if (!ids.length) fail('Select cels on a drawing layer');
  if (new Set(ids).size !== ids.length) fail('Each layer can be chosen once');
  return ids;
}

function checkStep(edge, step) {
  if (!Number.isInteger(step) || step < 0 || step >= edge.steps) fail(`Edge ${edge.id} has no step ${step + 1}`);
  return step;
}

function checkRange(edge, from, to) {
  checkStep(edge, from);
  checkStep(edge, to);
  if (from > to) fail('A range of steps runs from an earlier step to a later one');
}

// Where new steps go: before step `index`, or after the last one.
function checkGap(edge, index) {
  if (!Number.isInteger(index) || index < 0 || index > edge.steps) fail(`Steps go in at 0 to ${edge.steps} on edge ${edge.id}`);
}

// The edge, the drawing layer and its cels at a step.
function celAt(doc, edgeId, step, layer) {
  const edge = pixelEdge(doc, edgeId), id = drawingRow(doc, edge, layer);
  checkStep(edge, step);
  return {edge, layer: id, cels: celsOf(edge, id)};
}

// The run at a step of a drawing layer.
export function runAt(doc, edgeId, step, {layer} = {}) {
  const {cels} = celAt(doc, edgeId, step, layer);
  return runAround(cels, step);
}

// Every run that shows each drawing, across all graphs, edges and drawing
// layers in pool order, as id → [{graph, edge, layer, start, end}].
export function drawingUses(doc) {
  const uses = new Map();
  for (const graph of allGraphs(doc)) {
    const layers = (graph.layers ?? []).filter(layer => layer.kind === 'drawing');
    for (const edge of graph.edges) {
      for (const layer of layers) {
        for (const run of runsOf(contentOf(edge, layer.id)?.cels ?? [])) {
          if (run.id === null) continue;
          if (!uses.has(run.id)) uses.set(run.id, []);
          uses.get(run.id).push({graph: graphIdOf(doc, graph), edge: edge.id, layer: layer.id, start: run.start, end: run.end});
        }
      }
    }
  }
  return uses;
}

// The drawing numbers of a layer, as id → number from 1: the order in which
// its drawings are first used over its graph's edges.
export function drawingNumbers(doc, edgeId, {layer} = {}) {
  const edge = pixelEdge(doc, edgeId), id = drawingRow(doc, edge, layer), numbers = new Map();
  for (const other of graphOfEdge(doc, edgeId).edges) {
    for (const cel of celsOf(other, id)) if (cel !== null && !numbers.has(cel)) numbers.set(cel, numbers.size + 1);
  }
  return numbers;
}

// The runs of a layer on an edge, each with its drawing `number` (null for
// an empty run) and `places`, the other runs that show the drawing anywhere
// in the file: on another layer or edge, or apart from it on this row.
// `shared` is places > 0, which the dope sheet underlines and Make unique
// needs. Pass `uses` from drawingUses to share one walk of the file between
// rows.
export function celRuns(doc, edgeId, {layer, uses = drawingUses(doc)} = {}) {
  const edge = pixelEdge(doc, edgeId), id = drawingRow(doc, edge, layer);
  const numbers = drawingNumbers(doc, edgeId, {layer: id});
  return runsOf(celsOf(edge, id)).map(run => {
    const places = run.id === null ? 0 : (uses.get(run.id)?.length ?? 1) - 1;
    return {...run, number: run.id === null ? null : numbers.get(run.id), places, shared: places > 0};
  });
}

// The drawings Use drawing… offers: the layer's own in first-use order,
// then the others in pool order.
export function drawingChoices(doc, edgeId, {layer} = {}) {
  const own = [...drawingNumbers(doc, edgeId, {layer}).keys()], mine = new Set(own);
  return [...own, ...poolOrder(doc).filter(id => !mine.has(id))];
}

// Planning --------------------------------------------------------------------------
//
// A plan holds `changes`, one per edge it changes: the edge, its new step
// count, the new cels of the layers it changes (`cels`, layer id → array)
// and how keys move (`keys`, t → new t or null to drop them, or `tracks`,
// (track, property, entry) → the new track; null leaves keys alone). It
// also holds the drawings the edit adds (`add`, [id, pixels]) and the
// result. Planning reads the document and never changes
// it, so an edit is planned once when it is made, to refuse early, list its
// frames and scope it to the edges it changes, and again when it is applied.

function edgeEdit(doc, label, edgeId, plan) {
  const first = plan(doc);
  return {label, edges: first.changes.map(change => change.edge.id), frames: first.add.map(([id]) => id), change: d => applyPlan(d, plan(d))};
}

// The plan of an edit of `edge`, with `also` the changes it makes to other
// edges, each {edge, steps, cels, keys} with the same defaults.
function planned(doc, edge, {steps = edge.steps, cels = new Map(), keys = null, tracks = null, also = [], add = [], result}) {
  const changes = [{edge, steps, cels, keys, tracks}, ...also.map(change => ({steps: change.edge.steps, cels: new Map(), keys: null, tracks: null, ...change}))];
  // Clips that play an edge whose length changes follow it (6.6): their rows
  // on the parent edges are regenerated, which widens the scope with them.
  for (const change of changes.slice()) if (change.steps !== change.edge.steps) changes.push(...clipFollowers(doc, change.edge, change.steps));
  for (const change of changes) if (change.steps > MAX_EDGE_FRAMES) fail(`An edge can have at most ${MAX_EDGE_FRAMES} steps`);
  if (changes.some(change => change.cels.size)) {
    checkPool(doc, changes);
    const fault = metadataAfter(doc, changes);
    if (fault) fail(fault);
  }
  return {changes, add, result};
}

// The metadata limit (metadataFault: 1 MiB when format 1 holds the result,
// else 8 MiB) after the changes, at `fps`, or null: every edit result must
// still encode. The changed edges are worked out on copies, keys included.
function metadataAfter(doc, changes, fps = doc.fps) {
  const byEdge = new Map(changes.map(change => [change.edge, change]));
  const after = edge => {
    const change = byEdge.get(edge);
    if (!change) return edge;
    const copy = {...edge, content: edge.content.map(entry => ({...entry, tracks: {...entry.tracks}}))};
    applyChange(copy, change);
    return copy;
  };
  return metadataFault({...doc, fps, edges: doc.edges.map(after), graphs: (doc.graphs ?? []).map(graph => ({...graph, edges: graph.edges.map(after)}))});
}

// The pool after the edit: every graph's drawing cels, with the planned
// ones in place of the changed edges' (3.12).
function checkPool(doc, changes) {
  const plannedCels = new Map(changes.map(change => [change.edge, change.cels])), pool = new Set();
  for (const graph of allGraphs(doc)) {
    const layers = graph.layers.filter(layer => layer.kind === 'drawing').map(layer => layer.id);
    for (const other of graph.edges) {
      for (const layer of layers) {
        const list = plannedCels.get(other)?.get(layer) ?? contentOf(other, layer)?.cels ?? [];
        for (const id of list) if (id !== null) pool.add(id);
      }
    }
  }
  if (pool.size > MAX_FRAMES) fail(`An animation can hold at most ${MAX_FRAMES} drawings`);
  if (pool.size * framePixels(doc) > MAX_PIXEL_BYTES) fail('The drawings of this animation would exceed 32 MiB');
}

function applyPlan(doc, {changes, add, result}) {
  for (const [id, data] of add) doc.pixels.set(id, data);
  for (const change of changes) applyChange(change.edge, change);
  return result;
}

function applyChange(edge, {steps, cels, keys, tracks}) {
  for (const [layer, list] of cels) {
    // A layer without content shows nothing, so an empty row needs no entry.
    const entry = contentOf(edge, layer, list.some(id => id !== null));
    if (entry) entry.cels = list;
  }
  if (keys) for (const entry of edge.content) moveKeys(entry, keys);
  if (tracks) for (const entry of edge.content) retrack(entry, tracks);
  edge.steps = steps;
}

// Replaces every track of a content entry by `tracks(track, property,
// entry)`. A track left without keys is removed.
function retrack(entry, tracks) {
  for (const [property, track] of Object.entries(entry.tracks ?? {})) {
    const next = tracks(track, property, entry);
    if (next.length) entry.tracks[property] = next;
    else delete entry.tracks[property];
  }
}

const isState = property => property === 'state';

// Gives every key the step `map(t)`, or drops it when that is null. A move
// of steps can change the order of keys, so they are sorted again. Of keys
// that land on the same step the one that came first stays, as Retime ×½
// keeps the earlier of two (7.2), so times stay strictly increasing. A
// track left without keys is removed.
function moveKeys(entry, map) {
  for (const [property, track] of Object.entries(entry.tracks ?? {})) {
    // The sort is stable and the track was in time order, so the first of equal times came first.
    const moved = track.map(key => ({...key, t: map(key.t)})).filter(key => key.t !== null).sort((a, b) => a.t - b.t);
    const keys = moved.filter((key, index) => index === 0 || key.t !== moved[index - 1].t);
    if (keys.length) entry.tracks[property] = keys;
    else delete entry.tracks[property];
  }
}

const fill = (cels, from, to, id) => cels.map((cel, step) => step >= from && step <= to ? id : cel);
const copyOf = (doc, id) => (doc.pixels.get(id) ?? blankFrame(doc)).slice();

// Step i of the edge shows what step sources[i] showed, on every layer with
// cels. Clip cels are values per step like drawings, so they move the same.
function remapped(edge, sources) {
  const cels = new Map();
  for (const entry of edge.content) if (Array.isArray(entry.cels)) cels.set(entry.layer, sources.map(step => entry.cels[step]));
  return cels;
}

// `count` steps inserted before step `index`. Every layer holds the cel it
// shows just before them (at the first step when they go first), except the
// layers of `rows`, which show the cels given there. Later keys move along.
function insertion(edge, index, count, rows = new Map()) {
  const held = Math.max(0, index - 1);
  const sources = [...range(0, index), ...Array(count).fill(held), ...range(index, edge.steps)];
  const cels = remapped(edge, sources);
  for (const [layer, list] of rows) {
    const next = cels.get(layer) ?? sources.map(() => null);
    next.splice(index, count, ...list);
    cels.set(layer, next);
  }
  return {steps: sources.length, cels, keys: t => t >= index ? t + count : t};
}

// Steps `from` to `to` removed from every layer, with their keys.
function deletion(edge, from, to) {
  const count = to - from + 1;
  const sources = [...range(0, from), ...range(to + 1, edge.steps)];
  return {steps: sources.length, cels: remapped(edge, sources), keys: t => t < from ? t : t > to ? t - count : null};
}

// A clip shows steps of its content edge by number (3.7), so moving the steps
// of such an edge needs its clip cels remapped across the file (6.6, M8). A
// clip with a generator (one the editor made) is regenerated instead
// (clipFollowers); one without, as another tool may write, is refused.
function checkStepsMayMove(doc, edge) {
  for (const {entry} of clipEntries(doc, edge.id)) {
    if (!CLIP_MODES.includes(entry.generator?.mode)) fail(`Edge ${edgeLabel(doc, edge)} is shown by a clip, so its steps cannot move yet`);
  }
}

// Every clip content entry of the file that plays edge `edgeId`, with the
// edge it is on: [{edge, entry}].
export function clipEntries(doc, edgeId) {
  const found = [];
  for (const graph of allGraphs(doc)) {
    const clips = new Set((graph.layers ?? []).filter(layer => layer.kind === 'clip').map(layer => layer.id));
    if (!clips.size) continue;
    for (const other of graph.edges) for (const entry of other.content ?? []) if (clips.has(entry.layer) && entry.edge === edgeId) found.push({edge: other, entry});
  }
  return found;
}

// The modes of a clip's generator (6.6): Loop, Once then empty, Once then
// hold and Ping-pong.
export const CLIP_MODES = ['loop', 'once', 'hold', 'ping-pong'];

// The cel a generator {start, mode, rate, from} gives step `s` of its row
// when its content edge has M steps (6.6).
export function generatedCel({start, mode, rate, from}, s, M) {
  const raw = start + Math.floor((s - from) * rate + 1e-9);
  if (mode === 'once') return raw < M ? raw : null;
  if (mode === 'hold') return Math.min(raw, M - 1);
  if (mode === 'ping-pong') {
    if (M === 1) return 0;
    const q = raw % (2 * M - 2);
    return q < M ? q : 2 * M - 2 - q;
  }
  return raw % M;
}

// A clip's row for a content edge of M steps: the generator's steps
// generated again, and any other cel past the end held on the last step.
export function clipRow(entry, M) {
  const g = CLIP_MODES.includes(entry.generator?.mode) ? entry.generator : null;
  return entry.cels.map((cel, s) => g && s >= g.from && s <= g.to ? generatedCel(g, s, M) : cel === null ? null : Math.min(cel, M - 1));
}

// The changes that make the clips playing `edge` follow its new length of
// M steps, one per parent edge.
function clipFollowers(doc, edge, M) {
  const byEdge = new Map();
  for (const {edge: other, entry} of clipEntries(doc, edge.id)) {
    if (!byEdge.has(other)) byEdge.set(other, new Map());
    byEdge.get(other).set(entry.layer, clipRow(entry, M));
  }
  return [...byEdge].map(([other, cels]) => ({edge: other, steps: other.steps, cels, keys: null, tracks: null}));
}

// As the clip dialog labels edges (6.6), with the subgraph's name in front.
function edgeLabel(doc, edge) {
  const graph = graphOfEdge(doc, edge.id), node = id => nodeLabel(nodeById(graph, id)) || '#' + id;
  const label = edge.name || (isLoop(edge) ? `${node(edge.from)} loop` : `${node(edge.from)} → ${node(edge.to)}`);
  return graph === doc ? label : `${graph.name} › ${label}`;
}

// Cel edits ----------------------------------------------------------------------------

// Shows `drawing` from the step to the end of its run (mode 'replace'), or
// on one new step after the run ('insert'), where the other layers hold.
function showDrawing(d, at, step, drawing, mode) {
  const run = runAround(at.cels, step);
  if (mode === 'replace') return {cels: new Map([[at.layer, fill(at.cels, step, run.end, drawing)]]), result: {start: step, end: run.end, id: drawing}};
  if (mode !== 'insert') fail('A drawing replaces the cels or goes in after the hold');
  checkStepsMayMove(d, at.edge);
  return {...insertion(at.edge, run.end + 1, 1, new Map([[at.layer, [drawing]]])), result: {start: run.end + 1, end: run.end + 1, id: drawing}};
}

// A new blank drawing from the step to the end of its run (mode 'replace'),
// or on one new step after the run ('insert').
export function newDrawingAt(doc, edgeId, step, {layer, mode = 'replace'} = {}) {
  return edgeEdit(doc, 'New drawing', edgeId, d => {
    const at = celAt(d, edgeId, step, layer), id = newFrameId(d);
    return planned(d, at.edge, {...showDrawing(d, at, step, id, mode), add: [[id, blankFrame(d)]]});
  });
}

// A drawing of the pool from the step to the end of its run (mode
// 'replace'), or on one new step after the run ('insert').
export function useDrawing(doc, edgeId, step, drawing, {layer, mode = 'replace'} = {}) {
  return edgeEdit(doc, 'Use drawing', edgeId, d => {
    const at = celAt(d, edgeId, step, layer);
    if (!poolOrder(d).includes(drawing)) fail(`Drawing ${drawing} is not used in this animation`);
    return planned(d, at.edge, showDrawing(d, at, step, drawing, mode));
  });
}

// Gives the run at the step its own copy of a drawing other runs show too.
export function makeUnique(doc, edgeId, step, {layer} = {}) {
  return edgeEdit(doc, 'Make unique', edgeId, d => {
    const at = celAt(d, edgeId, step, layer), run = runAround(at.cels, step);
    if (run.id === null) fail('This cel is empty');
    if (drawingUses(d).get(run.id).length < 2) fail('This drawing is shown only here, so it is unique already');
    const id = newFrameId(d);
    return planned(d, at.edge, {cels: new Map([[at.layer, fill(at.cels, run.start, run.end, id)]]), add: [[id, copyOf(d, run.id)]],
      result: {start: run.start, end: run.end, id}});
  });
}

// The run at the step shows the drawing just before it, so the two holds
// become one.
export function linkToPrevious(doc, edgeId, step, {layer} = {}) {
  return edgeEdit(doc, 'Link to previous', edgeId, d => {
    const at = celAt(d, edgeId, step, layer), run = runAround(at.cels, step);
    if (run.start === 0) fail('This hold starts the edge, so there is no drawing before it');
    const previous = runAround(at.cels, run.start - 1);
    if (previous.id === null) fail('The step before this hold is empty');
    return planned(d, at.edge, {cels: new Map([[at.layer, fill(at.cels, run.start, run.end, previous.id)]]),
      result: {start: previous.start, end: run.end, id: previous.id}});
  });
}

// Lengthens (k > 0) or shortens (k < 0) the run at the step by k steps, with
// Ripple (6.2): new steps go in after the run, where the other layers hold
// the cel they show at its end, and shortening removes the run's last steps
// from every layer. Later keys move along; keys on removed steps go. With
// `ripple` false the edge keeps its steps: lengthening overwrites the next
// k cels of the row and shortening empties the run's last k cels.
export function holdBy(doc, edgeId, step, k, {layer, ripple = true} = {}) {
  return edgeEdit(doc, 'Hold', edgeId, d => {
    const at = celAt(d, edgeId, step, layer), run = runAround(at.cels, step);
    if (!Number.isInteger(k)) fail('A hold changes by whole steps');
    const result = {start: run.start, end: run.end + k, id: run.id};
    if (k === 0) return planned(d, at.edge, {result});
    if (run.end - run.start + 1 + k < 1) fail('A hold keeps at least one step');
    if (!ripple) {
      const room = at.edge.steps - 1 - run.end;
      if (k > room) fail(room ? `Without Ripple this hold can grow by at most ${room} ${room === 1 ? 'step' : 'steps'}` : 'This hold ends the edge, so without Ripple it cannot grow');
      const cels = k > 0 ? fill(at.cels, run.end + 1, run.end + k, run.id) : fill(at.cels, run.end + k + 1, run.end, null);
      return planned(d, at.edge, {cels: new Map([[at.layer, cels]]), result});
    }
    checkStepsMayMove(d, at.edge);
    return planned(d, at.edge, {...(k > 0 ? insertion(at.edge, run.end + 1, k) : deletion(at.edge, run.end + k + 1, run.end)), result});
  });
}

// A copy of the run's drawing from the step to the end of the run.
export function splitHold(doc, edgeId, step, {layer} = {}) {
  return edgeEdit(doc, 'Split hold', edgeId, d => {
    const at = celAt(d, edgeId, step, layer), run = runAround(at.cels, step);
    if (run.id === null) fail('This cel is empty');
    if (step === run.start) fail('Split a hold at one of its later steps');
    const id = newFrameId(d);
    return planned(d, at.edge, {cels: new Map([[at.layer, fill(at.cels, step, run.end, id)]]), add: [[id, copyOf(d, run.id)]],
      result: {start: step, end: run.end, id}});
  });
}

// Step edits -------------------------------------------------------------------------

// Inserts `count` steps before step `index` (the step count: at the end),
// holding every layer's cel before them. Later keys move along.
export function insertSteps(doc, edgeId, index, count = 1) {
  return edgeEdit(doc, 'Insert steps', edgeId, d => {
    const edge = pixelEdge(d, edgeId);
    checkGap(edge, index);
    if (!Number.isInteger(count) || count < 1) fail('Insert one step or more');
    checkStepsMayMove(d, edge);
    return planned(d, edge, {...insertion(edge, index, count), result: {start: index, end: index + count - 1}});
  });
}

// Removes steps `from` to `to` from every layer, with their keys. An edge
// keeps at least one step.
export function deleteSteps(doc, edgeId, from, to = from) {
  return edgeEdit(doc, 'Delete steps', edgeId, d => {
    const edge = pixelEdge(d, edgeId);
    checkRange(edge, from, to);
    if (to - from + 1 >= edge.steps) fail('An edge keeps at least one step');
    checkStepsMayMove(d, edge);
    const plan = deletion(edge, from, to), next = Math.min(from, plan.steps - 1);
    return planned(d, edge, {...plan, result: {start: next, end: next}});
  });
}

// Moves steps `from` to `to` of every layer so that the first of them lands
// at `at`, counted in the edge without them: picked-up cels moving with
// Ripple on (6.2). Keys go with their steps.
export function moveSteps(doc, edgeId, from, to, at) {
  return edgeEdit(doc, 'Move steps', edgeId, d => {
    const edge = pixelEdge(d, edgeId);
    checkRange(edge, from, to);
    const rest = [...range(0, from), ...range(to + 1, edge.steps)];
    if (!Number.isInteger(at) || at < 0 || at > rest.length) fail(`The steps go in at 0 to ${rest.length} on edge ${edge.id}`);
    if (at === from) fail('The steps are there already');
    checkStepsMayMove(d, edge);
    const sources = [...rest.slice(0, at), ...range(from, to + 1), ...rest.slice(at)];
    const target = new Map(sources.map((step, index) => [step, index]));
    return planned(d, edge, {cels: remapped(edge, sources), keys: t => target.get(t) ?? null, result: {start: at, end: at + to - from}});
  });
}

// Moves the cels of steps `from` to `to` on each of `layers` so that the
// first lands at step `at` of the same rows: picked-up cels moving with
// Ripple off (6.2). The steps stay, so keys stay; the cels the block lands
// on are overwritten and those it leaves are emptied.
export function moveCels(doc, edgeId, from, to, at, options = {}) {
  return edgeEdit(doc, 'Move cels', edgeId, d => {
    const edge = pixelEdge(d, edgeId), layers = drawingRows(d, edge, options);
    checkRange(edge, from, to);
    const count = to - from + 1;
    if (!Number.isInteger(at) || at < 0 || at + count > edge.steps) fail(`The cels go in at steps 1 to ${edge.steps - count + 1} of edge ${edge.id}`);
    if (at === from) fail('The cels are there already');
    const cels = new Map(layers.map(layer => {
      const list = celsOf(edge, layer), next = fill(list, from, to, null);
      next.splice(at, count, ...list.slice(from, to + 1));
      return [layer, next];
    }));
    return planned(d, edge, {cels, result: {start: at, end: at + count - 1}});
  });
}

// Empties steps `from` to `to` on each of `layers` (Clear, M6). The steps
// stay, so the other layers and the keys are left alone.
export function clearCels(doc, edgeId, from, to, options = {}) {
  return edgeEdit(doc, 'Clear', edgeId, d => {
    const edge = pixelEdge(d, edgeId), layers = drawingRows(d, edge, options);
    checkRange(edge, from, to);
    const cels = new Map();
    for (const layer of layers) {
      const list = celsOf(edge, layer);
      if (list.slice(from, to + 1).some(id => id !== null)) cels.set(layer, fill(list, from, to, null));
    }
    if (!cels.size) fail('These cels are empty already');
    return planned(d, edge, {cels, result: {start: from, end: to, id: null}});
  });
}

// Each document gets a token, so a paste knows whether a clip came from the
// same document without the clip holding on to it.
const tokens = new WeakMap();
let nextToken = 1;
function tokenOf(doc) {
  if (!tokens.has(doc)) tokens.set(doc, nextToken++);
  return tokens.get(doc);
}

// Steps `from` to `to` of drawing layers (`layers`, one row each) as a clip
// for pasteCels: the cels with copies of their drawings, so a paste into
// another document can copy them.
export function copyCels(doc, edgeId, from, to, options = {}) {
  const edge = pixelEdge(doc, edgeId), layers = drawingRows(doc, edge, options);
  checkRange(edge, from, to);
  const rows = layers.map(id => celsOf(edge, id).slice(from, to + 1)), drawings = new Map();
  for (const id of rows.flat()) if (id !== null && !drawings.has(id)) drawings.set(id, copyOf(doc, id));
  return {document: tokenOf(doc), format: doc.format, width: doc.width, height: doc.height, rows, drawings};
}

// Inserts a clip's steps before step `index`, its rows on `layers` (as many
// as it has rows) while the other layers hold, as insertSteps does. In the
// document it was copied from the cels show the same drawings; in another
// one each drawing is copied into the pool once. An id the clip names is
// still its drawing when the document has it, as newFrameId never hands an
// id to another drawing, not even after an undo freed it; a drawing an undo
// removed is copied back from the clip.
export function pasteCels(doc, edgeId, index, clip, options = {}) {
  return edgeEdit(doc, 'Paste cels', edgeId, d => {
    const edge = pixelEdge(d, edgeId);
    checkGap(edge, index);
    const count = clip?.rows?.[0]?.length ?? 0;
    if (!count || clip.rows.some(row => row.length !== count)) fail('No cels have been copied');
    const layers = drawingRows(d, edge, options);
    if (layers.length !== clip.rows.length) fail(`The copied cels fill ${clip.rows.length} layers; choose as many to paste them on`);
    checkStepsMayMove(d, edge);
    const same = clip.document === tokenOf(d), ids = new Map([[null, null]]), add = [];
    let next = newFrameId(d);
    for (const id of new Set(clip.rows.flat())) {
      if (id === null) continue;
      if (same && d.pixels.has(id)) { ids.set(id, id);continue; }
      if (clip.format !== d.format || clip.width !== d.width || clip.height !== d.height) {
        fail(`The copied cels are ${clip.width} × ${clip.height} ${clip.format}, this animation is ${d.width} × ${d.height} ${d.format}`);
      }
      ids.set(id, next);
      add.push([next++, clip.drawings.get(id).slice()]);
    }
    const rows = new Map(layers.map((layer, row) => [layer, clip.rows[row].map(id => ids.get(id))]));
    return planned(d, edge, {...insertion(edge, index, count, rows), add, result: {start: index, end: index + count - 1}});
  });
}

// Repeat (7.2) ----------------------------------------------------------------------------

// pp(j) of Ping-pong over a block of M steps: back and forth, turning on
// the first and the last step without showing them twice.
function pingPong(j, M) {
  if (M === 1) return 0;
  const q = j % (2 * M - 2);
  return q < M ? q : 2 * M - 2 - q;
}

// g(i): the step of the block that Repeat shows at b + 1 + i.
export function repeatSource(mode, M, i) {
  return mode === 'loop' ? i % M : pingPong(M + i, M);
}

// Repeats the block of steps `from` to `to` over the steps after it up to
// `until` (default the last step) on each of `layers`, as Loop or Ping-pong.
// Steps do not move, so keys stay where they are; with `keys` (Include
// keys, Loop only) the motion of those layers repeats too: their keys of
// the block are copied into each repetition, replacing the keys there
// (repeatKeys).
export function repeatBlock(doc, edgeId, from, to, {mode = 'loop', until, keys = false, ...options} = {}) {
  return edgeEdit(doc, 'Repeat', edgeId, d => {
    const edge = pixelEdge(d, edgeId), layers = drawingRows(d, edge, options);
    checkRange(edge, from, to);
    if (!REPEAT_MODES.includes(mode)) fail('Repeat as Loop or Ping-pong');
    if (keys && mode !== 'loop') fail('Include keys repeats the motion of a Loop only');
    const last = checkStep(edge, until ?? edge.steps - 1);
    if (last <= to) fail('Repeat needs steps after the block to fill');
    const cels = new Map();
    for (const layer of layers) {
      const list = celsOf(edge, layer).slice(), block = list.slice(from, to + 1);
      for (let i = 0; to + 1 + i <= last; i++) list[to + 1 + i] = block[repeatSource(mode, block.length, i)];
      cels.set(layer, list);
    }
    const rows = new Set(layers), steps = edge.steps;
    const tracks = keys ? (track, property, entry) => rows.has(entry.layer) ? repeatKeys(track, from, to, last, steps, isState(property)) : track : null;
    return planned(d, edge, {cels, tracks, result: {start: from, end: last}});
  });
}

// Retime and reverse across all layers (7.2) ------------------------------------------------

// Retime ×2 (factor 2) shows each step from `from` to `to` twice and moves
// the later steps along; ×½ (factor 1/2) keeps from, from + 2, … up to `to`.
// Keys follow (retimeKeys): ×2 sends them to from + 2(t − from), ×½ to
// from + floor((t − from)/2), and later keys move along.
export function retimeSteps(doc, edgeId, from, to, factor) {
  return edgeEdit(doc, 'Retime', edgeId, d => {
    const edge = pixelEdge(d, edgeId);
    checkRange(edge, from, to);
    if (factor !== 2 && factor !== 1 / 2) fail('Retime doubles or halves the steps');
    if (factor !== 2 && from === to) fail('Halving needs at least two steps');
    checkStepsMayMove(d, edge);
    const inner = range(from, to + 1).flatMap(step => factor === 2 ? [step, step] : (step - from) % 2 ? [] : [step]);
    const sources = [...range(0, from), ...inner, ...range(to + 1, edge.steps)], steps = edge.steps;
    return planned(d, edge, {steps: sources.length, cels: remapped(edge, sources),
      tracks: (track, property) => retimeKeys(track, from, to, factor, steps, isState(property)),
      result: {start: from, end: from + inner.length - 1}});
  });
}

// Plays steps `from` to `to` backwards on every layer, motion included:
// keys go to from + to − t with their curves reversed (reverseKeys).
export function reverseSteps(doc, edgeId, from, to) {
  return edgeEdit(doc, 'Reverse', edgeId, d => {
    const edge = pixelEdge(d, edgeId);
    checkRange(edge, from, to);
    if (from === to) fail('Reverse needs at least two steps');
    checkStepsMayMove(d, edge);
    const sources = [...range(0, from), ...range(from, to + 1).reverse(), ...range(to + 1, edge.steps)], steps = edge.steps;
    return planned(d, edge, {cels: remapped(edge, sources),
      tracks: (track, property) => reverseKeys(track, from, to, steps, isState(property)), result: {start: from, end: to}});
  });
}

// Change drawings per second, keep timing ---------------------------------------------------

// Multiplies (factor 2 or 3) or divides (1/2 or 1/3) the drawings per second
// and every edge's steps of every graph, so each step lasts as long as
// before: ×k shows every cel k times and puts every key at t × k, so motion
// gets finer; ÷k keeps every k-th step and puts keys at t / k. ÷k needs
// every key time, step count and change of cel to fall on a multiple of k,
// and the refusal names the first edge where one does not. Unscoped, as it
// changes every edge.
export function changeDrawingRate(doc, factor) {
  ratePlan(doc, factor);
  return {label: 'Drawings per second', edges: null, frames: [], change: d => applyRate(d, ratePlan(d, factor))};
}

function ratePlan(doc, factor) {
  if (isVectorDocument(doc)) fail('A vector animation has no frame rate; the host decides how often it is drawn');
  if (!RATE_FACTORS.includes(factor)) fail('Drawings per second change by ×2, ×3, ÷2 or ÷3');
  const up = factor > 1, k = up ? factor : Math.round(1 / factor);
  const refuse = reason => fail(`Drawings per second cannot be ${up ? 'multiplied' : 'divided'} by ${k}: ${reason}`);
  if (allGraphs(doc).some(graph => graph.layers.some(layer => layer.kind === 'clip'))) refuse('clip layers cannot be retimed yet');
  if (up && doc.fps * k > MAX_FPS) refuse(`${doc.fps * k} is more than ${MAX_FPS}`);
  if (!up && doc.fps % k) refuse(`${doc.fps} is not a multiple of ${k}`);
  const edges = [];
  for (const graph of allGraphs(doc)) {
    for (const edge of graph.edges) {
      const label = () => edgeLabel(doc, edge);
      if (!up) {
        const key = edge.content.flatMap(entry => Object.values(entry.tracks ?? {}).flat()).filter(each => each.t % k).sort((a, b) => a.t - b.t)[0];
        if (key) refuse(`on edge ${label()} a key is at step ${key.t + 1}`);
      }
      if (up && edge.steps * k > MAX_EDGE_FRAMES) refuse(`edge ${label()} would have ${edge.steps * k} steps, more than ${MAX_EDGE_FRAMES}`);
      if (!up && edge.steps % k) refuse(`edge ${label()} has ${edge.steps} steps`);
      if (!up) {
        for (const entry of edge.content) {
          const change = runsOf(entry.cels ?? []).find(run => run.start % k);
          if (change) refuse(`on edge ${label()} the cel changes at step ${change.start + 1}`);
        }
      }
      edges.push({edge, sources: up ? range(0, edge.steps * k).map(step => Math.floor(step / k)) : range(0, edge.steps / k).map(step => step * k)});
    }
  }
  const fps = up ? doc.fps * k : doc.fps / k;
  if (up) {
    const changes = edges.map(({edge, sources}) => ({edge, steps: sources.length,
      cels: new Map(edge.content.filter(entry => Array.isArray(entry.cels)).map(entry => [entry.layer, sources.map(step => entry.cels[step])]))}));
    const fault = metadataAfter(doc, changes, fps);
    if (fault) refuse(fault[0].toLowerCase() + fault.slice(1));
  }
  return {fps, edges, time: up ? t => t * k : t => t / k};
}

function applyRate(doc, {fps, edges, time}) {
  doc.fps = fps;
  for (const {edge, sources} of edges) {
    for (const entry of edge.content) if (Array.isArray(entry.cels)) entry.cels = sources.map(step => entry.cels[step]);
    for (const entry of edge.content) retrack(entry, track => shiftKeys(track, time));
    edge.steps = sources.length;
  }
  return {fps};
}

// Layers (6.2, M6) -------------------------------------------------------------------
//
// Layer edits name the graph by id (0 is the main graph) and its layers by
// id, and return {label, edges, frames, change} like the cel edits. Their
// undo scope is the edges whose content they change: none for adding,
// renaming, moving a layer or making it a guide, the edges with content for
// the layer when duplicating or deleting it, and the one edge of Hide on
// this edge. Each refuses up front what 3.6, 3.9 and 3.10 forbid, naming
// the limit or the layers in the way. A graph keeps a drawing layer that is
// not a guide: the stage paints on it when nothing else is chosen, and a
// new edge shows its first drawing there.

// An edit planned on the document it gets: plan(d) checks it and returns
// {edges, frames, status, apply, …}, where apply() changes d and returns the
// result; further fields (Lift's places and copies) go on the edit. The
// layer edits and the motion edits of anim-motion.js share it. A plan
// refuses up front what its edit can break; when the edit is applied the
// whole result is checked against the limits of 3.10 too (checkLimits), so
// a recorded document always encodes: recordEdit rolls back a change that
// throws.
export function documentEdit(doc, label, plan) {
  const {edges, frames = [], status, apply, ...report} = plan(doc);
  const edit = {label, edges, frames, ...report, change: d => {
    const result = plan(d).apply();
    checkLimits(d);
    return result;
  }};
  if (status) edit.status = status;
  return edit;
}

function layerGraph(doc, graphId) {
  if (isVectorDocument(doc)) fail('A vector animation has no layers; its shapes are drawn in order');
  return graphById(doc, graphId) ?? fail(`Graph ${graphId} does not exist`);
}

const needLayer = (graph, id) => layerById(graph, id) ?? fail(`Layer ${id} does not exist`);

function checkLayerName(name) {
  if (typeof name !== 'string' || !validNodeName(name)) fail('Layer names use up to 64 letters, digits, spaces, _ or -, without a leading or trailing space');
  return name;
}

const MAX_LAYER_ID = 65535;

// Layer ids are unique in their graph and, like state ids, never reused, so
// a live layer added later never takes over the child of a deleted one (S11).
function layerIdFor(graph) {
  const id = Math.max(graph.nextLayerId ?? 0, ...graph.layers.map(layer => layer.id + 1));
  if (id > MAX_LAYER_ID) fail('This graph has used all 65536 layer ids; duplicate the file to start numbering again');
  return id;
}

// Once a graph has more than one layer, every layer gets a name: an unnamed
// one takes the label its place gives it now ("Layer 1"), so a layer added
// or moved later never makes two rows read the same.
export function nameLayers(graph) {
  if (graph.layers.length < 2) return;
  const labels = graph.layers.map(layer => layerLabel(graph, layer)), taken = new Set(graph.layers.filter(layer => layer.name).map(layer => layer.name));
  graph.layers.forEach((layer, index) => {
    if (layer.name) return;
    let name = labels[index];
    for (let n = 2; taken.has(name); n++) name = `${labels[index]} ${n}`;
    layer.name = name;
    taken.add(name);
  });
}

// Checks the document with `layer` put in at `index` of the graph's layers
// against the limits of 3.10 (checkLimits): the layer count, the work a
// frame takes (R5 with the canvas, R6) and the layer's rest values.
function withLayer(doc, graph, layer, index) {
  const layers = [...graph.layers.slice(0, index), layer, ...graph.layers.slice(index)];
  checkLimits(graph === doc ? {...doc, layers} : {...doc, graphs: doc.graphs.map(other => other === graph ? {...other, layers} : other)});
}

const listOf = names => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
const labels = (graph, layers) => listOf(layers.map(layer => layerLabel(graph, layer)));
const edgesWith = (graph, id) => graph.edges.filter(edge => contentOf(edge, id)).map(edge => edge.id);
const isPainted = layer => layer.kind === 'drawing' && !layer.guide;
// Whether `layer` is the graph's only drawing layer that is not a guide.
const lastPainted = (graph, layer) => isPainted(layer) && graph.layers.filter(isPainted).length === 1;

// The name of a layer's duplicate: its label with " copy", within 64 characters.
function copyName(graph, layer) {
  return layerLabel(graph, layer).slice(0, 59).trimEnd() + ' copy';
}

// Adds a layer at position `at` of the graph's layers, bottom first
// (default: on top), and returns {layer, index}. A drawing layer, or a
// guide with `guide` (a rough layer: shown while drawing, never in the
// animation), shows nothing on any edge until cels are set. A copy layer
// (M7) draws layer `source` again under its own transform, tinted with
// `tint` (Image [r, g, b], Matte [grey], integers 0..255; none in a Field).
// `pivot`, `parent`, `values` and `assignments` give the new layer those
// keys of 3.6 at once: Lift to layer and the copy presets of anim-motion.js
// add their layers here. Clip and live layers come with M8 and M9.
export function addLayer(doc, {graph: graphId = 0, at, name = '', kind = 'drawing', guide = false, pivot = null, parent = null,
  values = {}, assignments = [], source, tint = null} = {}) {
  return documentEdit(doc, kind === 'copy' ? 'Add copy layer' : guide ? 'Add guide layer' : 'Add layer', d => {
    const graph = layerGraph(d, graphId);
    if (kind !== 'drawing' && kind !== 'copy') fail('Only drawing and copy layers can be added yet');
    if (typeof guide !== 'boolean') fail('A layer is a guide or not');
    if (guide && kind !== 'drawing') fail('Only a drawing layer can be a guide');
    checkLayerName(name);
    const index = at ?? graph.layers.length;
    if (!Number.isInteger(index) || index < 0 || index > graph.layers.length) fail(`A layer goes in at 0 to ${graph.layers.length}`);
    const id = layerIdFor(graph);
    const layer = {...drawingLayer(id, name), kind, guide, pivot: checkPivot(pivot), parent: checkParent(graph, kind, parent),
      values: checkValues(kind, values), assignments: checkAssignments(graph, kind, assignments)};
    if (kind === 'copy') Object.assign(layer, {source: checkSource(graph, source), tint: checkTint(d, tint)});
    withLayer(d, graph, layer, index);
    return {edges: [], apply: () => {
      graph.layers.splice(index, 0, layer);
      graph.nextLayerId = id + 1;
      nameLayers(graph);
      return {layer: id, index};
    }};
  });
}

// The keys of a new layer (3.6), copied so the document never shares the
// caller's arrays and objects. The ranges of rest values, and the counts,
// are checkLimits' (withLayer).

const TRANSFORM = ['x', 'y', 'rotation', 'scale_x', 'scale_y', 'opacity'];

function checkPivot(pivot) {
  if (pivot === null) return null;
  if (!Array.isArray(pivot) || pivot.length !== 2 || !pivot.every(value => Number.isFinite(value) && Math.abs(value) <= MAX_COORDINATE)) {
    fail(`A pivot is two numbers of pixels within ${MAX_COORDINATE} of the canvas origin`);
  }
  return pivot.slice();
}

function checkParent(graph, kind, parent) {
  if (parent === null) return null;
  if (kind === 'copy') fail('A copy layer follows its source, so it has no parent');
  const layer = needLayer(graph, parent);
  if (layer.kind === 'copy') fail(`${layerLabel(graph, layer)} copies another layer, so it cannot carry layers`);
  return parent;
}

// Rest values of the transform properties, the only ones a drawing or a copy layer has (3.8).
function checkValues(kind, values) {
  if (values === null || typeof values !== 'object' || Array.isArray(values)) fail('Rest values are a set of properties');
  const out = {};
  for (const property of TRANSFORM) {
    if (!Object.hasOwn(values, property)) continue;
    if (!Number.isFinite(values[property])) fail(`The rest value of ${property} is a finite number`);
    out[property] = values[property];
  }
  const other = Object.keys(values).find(property => !TRANSFORM.includes(property));
  if (other !== undefined) fail(`A ${kind} layer has no property ${other}`);
  return out;
}

function checkAssignments(graph, kind, assignments) {
  if (!Array.isArray(assignments)) fail('Parameter assignments are a list');
  const pairs = new Set();
  return assignments.map(({property, parameter, factor} = {}) => {
    if (!TRANSFORM.includes(property)) fail(`A ${kind} layer has no property ${property}`);
    if (!(graph.parameters ?? []).some(each => each.name === parameter)) fail(`This graph has no parameter ${parameter}`);
    if (!Number.isFinite(factor)) fail('An assignment\'s factor is a finite number');
    const pair = `${property} ${parameter}`;
    if (pairs.has(pair)) fail(`${property} is assigned ${parameter} twice`);
    pairs.add(pair);
    return {property, parameter, factor};
  });
}

// A copy's source (3.6): a layer of its graph that is not a copy and not a guide.
function checkSource(graph, id) {
  const source = needLayer(graph, id), label = layerLabel(graph, source);
  if (source.kind === 'copy') fail(`${label} is a copy already; copy its source instead`);
  if (source.guide) fail(`${label} is a guide, which never shows, so it cannot be copied`);
  return id;
}

function checkTint(doc, tint) {
  if (tint === null) return null;
  if (doc.format === 'field') fail('A Field animation has no colour to tint a copy with');
  const channels = doc.format === 'image' ? 3 : 1;
  if (!Array.isArray(tint) || tint.length !== channels || !tint.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) {
    fail(doc.format === 'image' ? 'A tint is red, green and blue from 0 to 255' : 'A tint is a grey from 0 to 255');
  }
  return tint.slice();
}

export function renameLayer(doc, graphId, layerId, name) {
  return documentEdit(doc, 'Rename layer', d => {
    const layer = needLayer(layerGraph(d, graphId), layerId);
    checkLayerName(name);
    return {edges: [], apply: () => { layer.name = name;return {layer: layerId}; }};
  });
}

// Moves a layer to position `index` of its graph's layers, bottom first:
// Move up is its position + 1. Order belongs to the rig, so every edge
// changes with it (1.2).
export function moveLayer(doc, graphId, layerId, index) {
  return documentEdit(doc, 'Move layer', d => {
    const graph = layerGraph(d, graphId), layer = needLayer(graph, layerId), from = graph.layers.indexOf(layer);
    if (!Number.isInteger(index)) fail('A layer moves by whole places');
    if (index < 0) fail('This layer is at the bottom already');
    if (index >= graph.layers.length) fail('This layer is on top already');
    if (index === from) fail('The layer is there already');
    return {edges: [], apply: () => {
      // Named first, so each row keeps the label it shows now.
      nameLayers(graph);
      graph.layers.splice(from, 1);
      graph.layers.splice(index, 0, layer);
      return {layer: layerId, index};
    }};
  });
}

// Guide (6.2): a guide drawing layer is shown while drawing and never in
// the animation, so a copy cannot show it (3.6).
export function setLayerGuide(doc, graphId, layerId, guide) {
  return documentEdit(doc, guide ? 'Make guide' : 'Make drawing', d => {
    const graph = layerGraph(d, graphId), layer = needLayer(graph, layerId), label = layerLabel(graph, layer);
    if (typeof guide !== 'boolean') fail('A layer is a guide or not');
    if (layer.kind !== 'drawing') fail('Only a drawing layer can be a guide');
    if (guide && lastPainted(graph, layer)) fail(`${label} is the only drawing layer that is not a guide, and a graph keeps one`);
    const copies = graph.layers.filter(other => other.kind === 'copy' && other.source === layerId);
    if (guide && copies.length) fail(`${label} is copied by ${labels(graph, copies)}; a guide never shows, so it cannot be copied`);
    return {edges: [], apply: () => { layer.guide = guide;return {layer: layerId}; }};
  });
}

// Hide on this edge (6.2): saved in the edge's content as `hidden`, unlike
// the eye, which is view state.
export function setLayerHidden(doc, edgeId, layerId, hidden) {
  return documentEdit(doc, hidden ? 'Hide on this edge' : 'Show on this edge', d => {
    const graph = graphOfEdge(d, edgeId), edge = pixelEdge(d, edgeId), layer = needLayer(graph, layerId);
    if (typeof hidden !== 'boolean') fail('A layer is hidden on an edge or not');
    // A clip's entry names the subgraph edge it shows (3.7), chosen in M8's clip dialog.
    if (hidden && layer.kind === 'clip' && !contentOf(edge, layerId)) fail(`${layerLabel(graph, layer)} shows no clip on this edge, so there is nothing to hide`);
    return {edges: [edgeId], apply: () => {
      const entry = contentOf(edge, layerId, hidden && layer.kind);
      if (entry) entry.hidden = hidden;
      return {layer: layerId};
    }};
  });
}

// A copy of a layer directly above it, with its rest values, assignments,
// parent and its content on every edge (cels, keys, hidden). With
// `drawings: 'share'` the copy shows the same drawings; with 'copy' each
// drawing the layer shows gets one copy, shared by the copy's cels as the
// originals are. Layers parented to the original, and copies of it, stay
// with it.
export function duplicateLayer(doc, graphId, layerId, {drawings = 'share'} = {}) {
  return documentEdit(doc, 'Duplicate layer', d => {
    const graph = layerGraph(d, graphId), layer = needLayer(graph, layerId);
    if (drawings !== 'share' && drawings !== 'copy') fail('A duplicate shares the drawings or gets copies of them');
    const id = layerIdFor(graph), index = graph.layers.indexOf(layer) + 1;
    const copy = {...structuredClone(layer), id, name: copyName(graph, layer)};
    withLayer(d, graph, copy, index);
    const edges = edgesWith(graph, layerId), copies = new Map();
    if (drawings === 'copy' && layer.kind === 'drawing') {
      let next = newFrameId(d);
      for (const edgeId of edges) for (const cel of contentOf(edgeById(d, edgeId), layerId).cels) if (cel !== null && !copies.has(cel)) copies.set(cel, next++);
      const pool = poolSize(d) + copies.size;
      if (pool > MAX_FRAMES) fail(`An animation can hold at most ${MAX_FRAMES} drawings`);
      if (pool * framePixels(d) > MAX_PIXEL_BYTES) fail('The drawings of this animation would exceed 32 MiB');
    }
    return {edges, frames: [...copies.values()], apply: () => {
      for (const [from, to] of copies) d.pixels.set(to, copyOf(d, from));
      graph.layers.splice(index, 0, copy);
      graph.nextLayerId = id + 1;
      nameLayers(graph);
      for (const edgeId of edges) {
        const edge = edgeById(d, edgeId), entry = contentOf(edge, layerId), clone = {...structuredClone(entry), layer: id};
        if (copies.size && Array.isArray(clone.cels)) clone.cels = clone.cels.map(cel => cel === null ? null : copies.get(cel));
        edge.content.splice(edge.content.indexOf(entry) + 1, 0, clone);
      }
      return {layer: id, index};
    }};
  });
}

// Deletes a layer and its content on every edge. Refused for the graph's
// only layer and for its only drawing layer that is not a guide, and while
// other layers name it as their parent or copy it; the refusal names them.
// Its drawings stay in `doc.pixels` for undo, as a deleted edge's do; the
// encoder drops drawings no cel shows. A clip or live layer that was the
// last to show its subgraph takes the subgraph with it, and the subgraphs
// only that one showed, with the drawings nothing else shows, in the same
// undo step. Returns {layer}, with `graphs` the ids of the subgraphs
// removed when there are any.
export function deleteLayer(doc, graphId, layerId) {
  return documentEdit(doc, 'Delete layer', d => {
    const graph = layerGraph(d, graphId), layer = needLayer(graph, layerId), label = layerLabel(graph, layer);
    if (graph.layers.length === 1) fail(`${label} is the only layer, and a graph keeps at least one`);
    if (lastPainted(graph, layer)) fail(`${label} is the only drawing layer that is not a guide, and a graph keeps one`);
    const children = graph.layers.filter(other => other.parent === layerId);
    if (children.length) fail(`${label} is the parent of ${labels(graph, children)}; give ${children.length > 1 ? 'them' : 'it'} another parent first`);
    const copies = graph.layers.filter(other => other.kind === 'copy' && other.source === layerId);
    if (copies.length) fail(`${label} is copied by ${labels(graph, copies)}; delete ${copies.length > 1 ? 'those layers' : 'that layer'} first`);
    const edges = edgesWith(graph, layerId), gone = orphanedGraphs(d, layer);
    const drawings = gone.size ? [...drawingUses(d)].filter(([, uses]) => uses.every(use => gone.has(use.graph))).map(([id]) => id) : [];
    // The one layer left keeps the label it had by its place, unnamed, so
    // a file brought back to one layer can be format 1 again.
    const left = graph.layers.filter(other => other !== layer), unname = left.length === 1 && left[0].name === 'Layer 1';
    if (graph === d) {
      // Deleting the second layer can bring the file back to format 1, which
      // holds at most 1 MiB of metadata.
      const next = {...d, layers: left.map(other => unname ? {...other, name: ''} : other), edges: d.edges.map(edge => ({...edge, content: edge.content.filter(entry => entry.layer !== layerId)})),
        graphs: (d.graphs ?? []).filter(other => !gone.has(other.id))};
      const fault = metadataFault(next);
      if (fault) fail(fault);
    }
    return {edges: gone.size ? null : edges, frames: drawings, apply: () => {
      graph.layers.splice(graph.layers.indexOf(layer), 1);
      if (unname) graph.layers[0].name = '';
      for (const edgeId of edges) {
        const edge = edgeById(d, edgeId);
        edge.content.splice(edge.content.findIndex(entry => entry.layer === layerId), 1);
      }
      if (gone.size) d.graphs = d.graphs.filter(other => !gone.has(other.id));
      for (const id of drawings) d.pixels.delete(id);
      return gone.size ? {layer: layerId, graphs: [...gone]} : {layer: layerId};
    }};
  });
}

// The subgraphs no layer shows once `layer` is gone: the one it shows as a
// clip or live layer when no other layer does, and in turn the subgraphs
// only those showed.
function orphanedGraphs(doc, layer) {
  const gone = new Set(), shows = (other, id) => (other.kind === 'clip' || other.kind === 'live') && other.graph === id;
  const pending = shows(layer, layer.graph) ? [layer.graph] : [];
  while (pending.length) {
    const id = pending.pop(), sub = graphById(doc, id);
    if (!sub || sub === doc || gone.has(id)) continue;
    const used = allGraphs(doc).some(other => (other === doc || !gone.has(other.id)) && (other.layers ?? []).some(candidate => candidate !== layer && shows(candidate, id)));
    if (used) continue;
    gone.add(id);
    for (const inner of sub.layers) if (shows(inner, inner.graph)) pending.push(inner.graph);
  }
  return gone;
}
