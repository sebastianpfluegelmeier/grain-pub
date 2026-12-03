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
// splitHold, insertSteps, deleteSteps, moveSteps, pasteCels, repeatBlock,
// retimeSteps, reverseSteps, changeDrawingRate) leave the document alone and return
// {label, edges, frames, change}. Record one with session.edit(e.change, e)
// or recordEdit(history, doc, e.change, e): `edges` scopes the undo entry
// (null for an edit of every edge) and `frames` lists the drawings it adds.
// change(doc) checks the edit again on the document it gets, applies it and
// returns the cels to select, {start, end} and `id` where one drawing shows.
// A refusal throws an Error with the message for the user, both when the
// edit is made and when it is applied. copyCels returns a clip for pasteCels.
//
// Keys (M7) and clips (M8): an edit of one edge is planned as new cels per
// layer and a map of key times, so later milestones add maps where these
// edits refuse today. Edits that insert or delete steps move keys already;
// retime, reverse and the rate change refuse keys; edits that move steps
// refuse an edge a clip shows, as its clip cels would need remapping.

import {MAX_FRAMES, MAX_PIXEL_BYTES, MAX_EDGE_FRAMES, poolOrder} from './anim-format.js';
import {MAX_FPS, allGraphs, graphIdOf, graphOfEdge, edgeById, layerById, defaultLayerId, contentOf, celsOf, nodeById,
  nodeLabel, isLoop, isVectorDocument, newFrameId, blankFrame, framePixels} from './anim-model.js';

export const REPEAT_MODES = ['loop', 'ping-pong'];
// Change drawings per second, keep timing: ×2, ×3, ÷2 and ÷3.
export const RATE_FACTORS = [2, 3, 1 / 2, 1 / 3];

const fail = message => { throw new Error(message); };
const range = (from, to) => Array.from({length: Math.max(0, to - from)}, (_, index) => from + index);
const hasKeys = entry => Object.keys(entry.tracks ?? {}).length > 0;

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
// A plan of an edit of one edge holds its new step count, the new cels of
// the layers it changes (`cels`, layer id → array), how keys move (`keys`,
// t → new t or null to drop them; null leaves keys alone) and the drawings it
// adds (`add`, [id, pixels]). Planning reads the document and never changes
// it, so an edit is planned once when it is made, to refuse early and list
// its frames, and again when it is applied.

function edgeEdit(doc, label, edgeId, plan) {
  const first = plan(doc);
  return {label, edges: [edgeId], frames: first.add.map(([id]) => id), change: d => applyPlan(d, plan(d))};
}

function planned(doc, edge, {steps = edge.steps, cels = new Map(), keys = null, add = [], result}) {
  if (steps > MAX_EDGE_FRAMES) fail(`An edge can have at most ${MAX_EDGE_FRAMES} steps`);
  if (cels.size) checkPool(doc, edge, cels);
  return {edge, steps, cels, keys, add, result};
}

// The pool after the edit: every graph's drawing cels, with the planned
// ones in place of the edge's (3.12).
function checkPool(doc, edge, cels) {
  const pool = new Set();
  for (const graph of allGraphs(doc)) {
    const layers = graph.layers.filter(layer => layer.kind === 'drawing').map(layer => layer.id);
    for (const other of graph.edges) {
      for (const layer of layers) {
        const list = other === edge && cels.has(layer) ? cels.get(layer) : contentOf(other, layer)?.cels ?? [];
        for (const id of list) if (id !== null) pool.add(id);
      }
    }
  }
  if (pool.size > MAX_FRAMES) fail(`An animation can hold at most ${MAX_FRAMES} drawings`);
  if (pool.size * framePixels(doc) > MAX_PIXEL_BYTES) fail('The drawings of this animation would exceed 32 MiB');
}

function applyPlan(doc, {edge, steps, cels, keys, add, result}) {
  for (const [id, data] of add) doc.pixels.set(id, data);
  for (const [layer, list] of cels) {
    // A layer without content shows nothing, so an empty row needs no entry.
    const entry = contentOf(edge, layer, list.some(id => id !== null));
    if (entry) entry.cels = list;
  }
  if (keys) for (const entry of edge.content) moveKeys(entry, keys);
  edge.steps = steps;
  return result;
}

// Gives every key the step `map(t)`, or drops it when that is null. A move
// of steps can change the order of keys, so they are sorted again. A track
// left without keys is removed.
function moveKeys(entry, map) {
  for (const [property, track] of Object.entries(entry.tracks ?? {})) {
    const keys = track.map(key => ({...key, t: map(key.t)})).filter(key => key.t !== null).sort((a, b) => a.t - b.t);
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
// of such an edge needs its clip cels remapped across the file (6.6, M8).
function checkStepsMayMove(doc, edge) {
  for (const graph of allGraphs(doc)) {
    const clips = new Set((graph.layers ?? []).filter(layer => layer.kind === 'clip').map(layer => layer.id));
    if (!clips.size) continue;
    for (const other of graph.edges) {
      for (const entry of other.content ?? []) {
        if (clips.has(entry.layer) && entry.edge === edge.id) fail(`Edge ${edgeLabel(doc, edge)} is shown by a clip, so its steps cannot move yet`);
      }
    }
  }
}

function checkNoKeys(edge, what) {
  if (edge.content.some(hasKeys)) fail(`${what} cannot move motion keys yet`);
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
// from every layer. Later keys move along; keys on removed steps go.
export function holdBy(doc, edgeId, step, k, {layer} = {}) {
  return edgeEdit(doc, 'Hold', edgeId, d => {
    const at = celAt(d, edgeId, step, layer), run = runAround(at.cels, step);
    if (!Number.isInteger(k)) fail('A hold changes by whole steps');
    const result = {start: run.start, end: run.end + k, id: run.id};
    if (k === 0) return planned(d, at.edge, {result});
    if (run.end - run.start + 1 + k < 1) fail('A hold keeps at least one step');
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
// one each drawing is copied into the pool once.
export function pasteCels(doc, edgeId, index, clip, options = {}) {
  return edgeEdit(doc, 'Paste cels', edgeId, d => {
    const edge = pixelEdge(d, edgeId);
    checkGap(edge, index);
    const count = clip?.rows?.[0]?.length ?? 0;
    if (!count || clip.rows.some(row => row.length !== count)) fail('No cels have been copied');
    const layers = drawingRows(d, edge, options);
    if (layers.length !== clip.rows.length) fail(`The copied cels fill ${clip.rows.length} layers; choose as many to paste them on`);
    // Clear (M6) brings empty cels; until then nothing creates one.
    if (clip.rows.some(row => row.includes(null))) fail('Empty cels cannot be pasted yet');
    checkStepsMayMove(d, edge);
    const same = clip.document === tokenOf(d), ids = new Map(), add = [];
    let next = newFrameId(d);
    for (const id of new Set(clip.rows.flat())) {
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
// Steps do not move, so keys stay where they are.
export function repeatBlock(doc, edgeId, from, to, {mode = 'loop', until, ...options} = {}) {
  return edgeEdit(doc, 'Repeat', edgeId, d => {
    const edge = pixelEdge(d, edgeId), layers = drawingRows(d, edge, options);
    checkRange(edge, from, to);
    if (!REPEAT_MODES.includes(mode)) fail('Repeat as Loop or Ping-pong');
    const last = checkStep(edge, until ?? edge.steps - 1);
    if (last <= to) fail('Repeat needs steps after the block to fill');
    const cels = new Map();
    for (const layer of layers) {
      const list = celsOf(edge, layer).slice(), block = list.slice(from, to + 1);
      for (let i = 0; to + 1 + i <= last; i++) list[to + 1 + i] = block[repeatSource(mode, block.length, i)];
      cels.set(layer, list);
    }
    return planned(d, edge, {cels, result: {start: from, end: last}});
  });
}

// Retime and reverse across all layers (7.2) ------------------------------------------------

// Retime ×2 (factor 2) shows each step from `from` to `to` twice and moves
// the later steps along; ×½ (factor 1/2) keeps from, from + 2, … up to `to`.
export function retimeSteps(doc, edgeId, from, to, factor) {
  return edgeEdit(doc, 'Retime', edgeId, d => {
    const edge = pixelEdge(d, edgeId);
    checkRange(edge, from, to);
    if (factor !== 2 && factor !== 1 / 2) fail('Retime doubles or halves the steps');
    if (factor !== 2 && from === to) fail('Halving needs at least two steps');
    checkNoKeys(edge, 'Retime');
    checkStepsMayMove(d, edge);
    const inner = range(from, to + 1).flatMap(step => factor === 2 ? [step, step] : (step - from) % 2 ? [] : [step]);
    const sources = [...range(0, from), ...inner, ...range(to + 1, edge.steps)];
    return planned(d, edge, {steps: sources.length, cels: remapped(edge, sources), result: {start: from, end: from + inner.length - 1}});
  });
}

// Plays steps `from` to `to` backwards on every layer.
export function reverseSteps(doc, edgeId, from, to) {
  return edgeEdit(doc, 'Reverse', edgeId, d => {
    const edge = pixelEdge(d, edgeId);
    checkRange(edge, from, to);
    if (from === to) fail('Reverse needs at least two steps');
    checkNoKeys(edge, 'Reverse');
    checkStepsMayMove(d, edge);
    const sources = [...range(0, from), ...range(from, to + 1).reverse(), ...range(to + 1, edge.steps)];
    return planned(d, edge, {cels: remapped(edge, sources), result: {start: from, end: to}});
  });
}

// Change drawings per second, keep timing ---------------------------------------------------

// Multiplies (factor 2 or 3) or divides (1/2 or 1/3) the drawings per second
// and every edge's steps of every graph, so each step lasts as long as
// before: ×k shows every cel k times, ÷k keeps every k-th step. ÷k needs
// every step count and every change of cel to fall on a multiple of k, and
// the refusal names the first edge where one does not. Unscoped, as it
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
      if (edge.content.some(hasKeys)) refuse(`edge ${label()} has motion keys, which cannot be retimed yet`);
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
  return {fps: up ? doc.fps * k : doc.fps / k, edges};
}

function applyRate(doc, {fps, edges}) {
  doc.fps = fps;
  for (const {edge, sources} of edges) {
    for (const entry of edge.content) if (Array.isArray(entry.cels)) entry.cels = sources.map(step => entry.cels[step]);
    edge.steps = sources.length;
  }
  return {fps};
}
