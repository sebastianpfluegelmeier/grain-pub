// The animation document and its edits (docs/animation-graph-plan.md 6.2,
// the layer document of docs/animation-suite.md 3.13, and
// docs/vector-animation-design.md for vector animations). Every edit is a
// plain function on the in-memory document from anim-format.js, so it can be
// tested without a DOM. The view records edits in a history created here,
// which stores metadata before and after plus copies of only the frames an
// edit touched (6.8).

import {FORMAT_BYTES, MAX_SIDE, MAX_NODES, MAX_EDGES, MAX_NODE_ID, MAX_FRAMES, MAX_PIXEL_BYTES, MAX_EDGE_FRAMES, validNodeName,
  drawingLayer, poolOrder, checkLimits} from './anim-format.js';
import {buildGraph, distance} from './anim-machine.js';
import {isBlank, tweenFrame} from './anim-paint.js';
import {SHAPE_KINDS, MIN_EDGE_LENGTH, MAX_EDGE_LENGTH, MAX_PARAMETERS, MAX_SHAPES, MIN_POINTS, MAX_POINTS, MAX_KEYFRAMES,
  RESERVED_PARAMETER_NAMES, trackNames, hasTrack, isColorTrack, pointOfTrack, pointTrack, validParameterName, parseColor,
  formatColor, validCurve, sampleTrack, sliderRange, checkShape} from './anim-vector.js';
import {keyAt, checkKeyIndex, insertKey, moveKey, deleteKey, setKeyCurve, setCurve, fitTrack, reverseTrack, reverseKeys} from './anim-track.js';

// Pixel formats, as the new-animation form offers them. A vector animation
// has the format VECTOR.
export const FORMATS = ['image', 'matte', 'field'];
export const VECTOR = 'vector';
export const MAX_FPS = 60;
export const HISTORY_ENTRIES = 100;
export const HISTORY_BYTES = 64 * 1024 * 1024;
export const EXTENSION = '.grainanim';

const fail = message => { throw new Error(message); };
const wholeIn = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

// File names follow the node-name rule, which the host enforces for new files.
export function validAnimationName(name) {
  // A file name follows the rule for state names, but cannot be empty.
  return name !== '' && validNodeName(name);
}

export function checkAnimationName(name) {
  if (!validAnimationName(name)) fail('Animation names use 1 to 64 letters, digits, spaces, _ or -, without a leading or trailing space');
  return name;
}

// A new asset has no states yet. The format accepts that, so the empty file can
// be saved before the graph view adds the first node. A pixel animation has
// one unnamed drawing layer, as a decoded format 1 file. A vector animation has
// no frame rate, so `fps` is ignored for it; it has parameters instead, and
// `pixels` stays empty.
export function newAnimation({format = 'image', width = 64, height = 64, fps = 12} = {}) {
  if (format !== VECTOR && !FORMATS.includes(format)) fail('Choose image, matte, field or vector as the format');
  if (!wholeIn(width, 1, MAX_SIDE) || !wholeIn(height, 1, MAX_SIDE)) fail(`Width and height are whole numbers from 1 to ${MAX_SIDE}`);
  if (format === VECTOR) {
    return {format, width, height, parameters: [], nodes: [], edges: [], nextNodeId: 0, nextEdgeId: 0, palette: [], pixels: new Map()};
  }
  checkFps(fps);
  return {format, width, height, fps, parameters: [], layers: [drawingLayer(0)], nodes: [], edges: [], graphs: [],
    nextNodeId: 0, nextEdgeId: 0, nextLayerId: 1, nextGraphId: 1, palette: [], pixels: new Map()};
}

export const isVectorDocument = doc => doc.format === VECTOR;

function checkFps(fps) {
  if (!wholeIn(fps, 1, MAX_FPS)) fail(`Drawings per second is a whole number from 1 to ${MAX_FPS}`);
}

export function setFps(doc, fps) {
  if (isVectorDocument(doc)) fail('A vector animation has no frame rate; the host decides how often it is drawn');
  checkFps(fps);
  doc.fps = fps;
}

export function framePixels(doc) {
  return doc.width * doc.height * FORMAT_BYTES[doc.format];
}

// Everything except pixels. Small enough to copy on every edit.
export function metadataOf(doc) {
  const {pixels, ...metadata} = doc;
  return structuredClone(metadata);
}

function applyMetadata(doc, metadata) {
  for (const key of Object.keys(doc)) if (key !== 'pixels' && !(key in metadata)) delete doc[key];
  Object.assign(doc, structuredClone(metadata));
}

const copyFrame = data => data ? data.slice() : null;
const sameFrame = (a, b) => a === b || (a && b && a.length === b.length && a.every((value, index) => value === b[index]));

export function createHistory({maxEntries = HISTORY_ENTRIES, maxBytes = HISTORY_BYTES, verify = false} = {}) {
  return {undo: [], redo: [], bytes: 0, maxEntries, maxBytes, verify};
}

function entryBytes(entry) {
  let bytes = 2 * JSON.stringify(entry.before).length + 2 * JSON.stringify(entry.after).length;
  for (const {before, after} of entry.frames.values()) bytes += (before?.length ?? 0) + (after?.length ?? 0);
  return bytes;
}

// The byte count covers the undo and the redo stack. The newest entry is
// always kept, even when it alone exceeds the byte limit, so the last edit can
// still be undone.
function trim(history) {
  while (history.undo.length > 1 && (history.undo.length > history.maxEntries || history.bytes > history.maxBytes)) {
    history.bytes -= history.undo.shift().bytes;
  }
}

// What a scoped entry stores (docs/animation-suite.md 6.4): all metadata
// with every graph's edge list left out (null keeps the key in its place),
// plus copies of the edges in scope. Most of a large document is in its
// edges, so a stroke or a cel edit copies little.
function scopedMetadata(doc, scope) {
  const {pixels, ...metadata} = doc;
  const outline = {...metadata, edges: null};
  if (Array.isArray(metadata.graphs)) outline.graphs = metadata.graphs.map(graph => ({...graph, edges: null}));
  return {outline: structuredClone(outline), edges: structuredClone(scope.map(id => edgeById(doc, id)).filter(Boolean))};
}

// Restores a scoped snapshot. The edge lists stay as they are, graph by
// graph, and the edges in scope are replaced by their copies.
function applyScoped(doc, {outline, edges}) {
  const lists = allGraphs(doc).map(graph => graph.edges);
  applyMetadata(doc, outline);
  allGraphs(doc).forEach((graph, index) => { graph.edges = lists[index] ?? []; });
  for (const edge of edges) {
    const list = graphOfEdge(doc, edge.id)?.edges;
    if (list) list[list.findIndex(other => other.id === edge.id)] = structuredClone(edge);
  }
}

// Everything a scoped edit must leave alone: each graph's edge list, with
// the edges in scope reduced to their ids.
function outsideScope(doc, scope) {
  const inside = new Set(scope);
  return JSON.stringify(allGraphs(doc).map(graph => graph.edges.map(edge => inside.has(edge.id) ? edge.id : edge)));
}

const sameScope = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// Runs `change(doc)` and records it. `frames` lists the frame ids the change
// may create, modify or delete; only those are copied. When the pixels were
// already changed before this call (a stroke painted as the pointer moves),
// `before` maps frame id to the copy taken when the gesture started.
// `merge` names one continuous change, such as a colour slider being dragged:
// an edit without frames whose `merge` equals that of the newest undo entry
// (and has the same scope) joins that entry, so undo takes the whole drag
// back at once.
// `edges` lists edge ids and scopes the edit to them: the entry then copies
// only those edges besides the rest of the metadata. A scoped edit may change
// anything except the edges outside its scope and the edge lists themselves
// (adding, removing or reordering edges); those edits are not scoped. With
// `history.verify` set (tests), a scoped edit that breaks this throws and is
// rolled back.
// Returns the change's result, or undefined when nothing changed.
export function recordEdit(history, doc, change, {frames = [], before = new Map(), label = '', merge = null, edges = null} = {}) {
  const scope = edges === null ? null : [...new Set(edges)];
  const snapshot = () => scope ? scopedMetadata(doc, scope) : metadataOf(doc);
  const metadataBefore = snapshot();
  const verifying = scope !== null && Boolean(history.verify);
  const whole = verifying ? metadataOf(doc) : null;
  const outside = verifying ? outsideScope(doc, scope) : null;
  const pixelsBefore = new Map(frames.map(id => [id, before.has(id) ? copyFrame(before.get(id)) : copyFrame(doc.pixels.get(id))]));
  let result;
  try {
    result = change(doc);
    if (verifying && outsideScope(doc, scope) !== outside) fail(`The edit changed edges outside its scope (${scope.join(', ')})`);
  } catch (error) {
    if (whole) applyMetadata(doc, whole);
    else if (scope) applyScoped(doc, metadataBefore);
    else applyMetadata(doc, metadataBefore);
    for (const [id, data] of pixelsBefore) restoreFrame(doc, id, data);
    throw error;
  }
  noteFrames(doc, frames);
  const metadataAfter = snapshot();
  const changedFrames = new Map();
  for (const [id, data] of pixelsBefore) {
    const after = doc.pixels.get(id) ?? null;
    if (!sameFrame(data, after)) changedFrames.set(id, {before: data, after: copyFrame(after)});
  }
  if (!changedFrames.size && JSON.stringify(metadataBefore) === JSON.stringify(metadataAfter)) return undefined;
  for (const dropped of history.redo.splice(0)) history.bytes -= dropped.bytes;
  const top = history.undo.at(-1);
  if (merge !== null && !changedFrames.size && top?.merge === merge && !top.frames.size && sameScope(top.scope, scope)) {
    history.bytes -= top.bytes;
    top.after = metadataAfter;
    top.bytes = entryBytes(top);
    history.bytes += top.bytes;
    return result ?? true;
  }
  const entry = {label, before: metadataBefore, after: metadataAfter, frames: changedFrames, ...(scope ? {scope} : {}), ...(merge !== null ? {merge} : {})};
  entry.bytes = entryBytes(entry);
  history.undo.push(entry);
  history.bytes += entry.bytes;
  trim(history);
  return result ?? true;
}

function restoreFrame(doc, id, data) {
  if (data) doc.pixels.set(id, data.slice());
  else doc.pixels.delete(id);
}

function step(history, doc, from, to, side) {
  const entry = history[from].pop();
  if (!entry) return null;
  if (entry.scope) applyScoped(doc, entry[side]);
  else applyMetadata(doc, entry[side]);
  for (const [id, frame] of entry.frames) restoreFrame(doc, id, frame[side]);
  history[to].push(entry);
  return entry;
}

// Both return the entry that was applied, or null when there is none. The
// byte count covers both stacks, so moving an entry leaves it unchanged.
export function undo(history, doc) {
  return step(history, doc, 'undo', 'redo', 'before');
}

export function redo(history, doc) {
  return step(history, doc, 'redo', 'undo', 'after');
}

// Graphs (docs/animation-suite.md 3.13) ----------------------------------------
//
// The main graph is the document itself; subgraphs are the entries of
// `doc.graphs`. Both hold parameters, layers, nodes and edges under the same
// names, so node, layer and parameter edits take either graph object. Edge
// ids are unique across the file, so edges are found by id alone. A vector
// document is a single graph without layers.

export const allGraphs = doc => [doc, ...(doc.graphs ?? [])];

export function graphById(doc, id) {
  return id === 0 ? doc : doc.graphs?.find(graph => graph.id === id) ?? null;
}

// The id of a graph object: 0 for the document itself.
export const graphIdOf = (doc, graph) => graph === doc ? 0 : graph.id;

export function graphOfEdge(doc, edgeId) {
  return allGraphs(doc).find(graph => graph.edges.some(edge => edge.id === edgeId)) ?? null;
}

export function layerById(graph, id) {
  return graph.layers?.find(layer => layer.id === id) ?? null;
}

// The layer that frame edits draw on when none is named: the bottom drawing
// layer that is not a guide, which is the only layer of a format 1
// document, else the bottom guide. null when the graph has no drawing layer.
export function defaultLayerId(graph) {
  const drawing = (graph?.layers ?? []).filter(layer => layer.kind === 'drawing');
  return (drawing.find(layer => !layer.guide) ?? drawing[0])?.id ?? null;
}

// What layer `layerId` does on `edge`, or null. Content is sparse: with
// `create` a missing entry is added, for a layer of kind `create` when it is
// a kind name and of kind drawing when it is true. A new drawing or clip
// entry shows nothing at every step; a new clip entry still needs its edge.
export function contentOf(edge, layerId, create = false) {
  const found = edge.content?.find(entry => entry.layer === layerId) ?? null;
  if (found || !create) return found;
  const kind = create === true ? 'drawing' : create;
  const entry = {layer: layerId, hidden: false, tracks: {}};
  if (kind === 'drawing' || kind === 'clip') entry.cels = Array(edge.steps).fill(null);
  if (kind === 'clip') Object.assign(entry, {edge: null, generator: null});
  if (kind === 'live') entry.restart = false;
  edge.content.push(entry);
  return entry;
}

// The cels of layer `layerId` on a pixel edge, one per step, null where it
// shows nothing: the content's own array, or a new one when the layer has no
// content there. Layer 0 is the only layer of a format 1 document. null for
// a vector edge, which has no cels.
export function celsOf(edge, layerId = 0) {
  if (!Array.isArray(edge?.content)) return null;
  return contentOf(edge, layerId)?.cels ?? Array(edge.steps).fill(null);
}

// Graph edits (6.4) ----------------------------------------------------------
//
// Each edit mutates the document, throws an Error with a message for the user
// when the result would break a rule of section 3.3, and returns what it
// created or removed. A document changed only through these functions always
// encodes. Deleting edges or nodes leaves the edges' drawings in
// `doc.pixels`: undo then restores the references without copying pixels,
// and the encoder drops drawings no cel refers to. So frame ids must come
// from `newFrameId`, never from the size of `doc.pixels`, and code that
// removes entries from `doc.pixels` must list them in the edit's `frames`
// option. Node edits take a graph object: the document or a subgraph.

export const MAX_EDGE_ID = 0xFFFFFFFF;
export const MAX_COORDINATE = 1e6;

export function nodeById(graph, id) {
  return graph.nodes.find(node => node.id === id) ?? null;
}

export function edgeById(doc, id) {
  for (const graph of allGraphs(doc)) {
    const edge = graph.edges.find(other => other.id === id);
    if (edge) return edge;
  }
  return null;
}

const needGraph = (doc, id) => graphById(doc, id) ?? fail(`Graph ${id} does not exist`);
const needNode = (graph, id) => nodeById(graph, id) ?? fail(`State ${id} does not exist`);
const needEdge = (doc, id) => edgeById(doc, id) ?? fail(`Edge ${id} does not exist`);
// Frame edits apply to pixel edges only; a vector edge has keyframes instead.
function needPixelEdge(doc, id) {
  const edge = needEdge(doc, id);
  if (!Array.isArray(edge.content)) fail('A vector edge has no frames; its shapes move between keyframes');
  return edge;
}

export const isLoop = edge => edge.from === edge.to;

export function loopsOf(graph, id) {
  return graph.edges.filter(edge => edge.from === id && edge.to === id);
}

export function edgesOf(graph, id) {
  return graph.edges.filter(edge => edge.from === id || edge.to === id);
}

export function checkNodeName(graph, name, exceptId = null) {
  if (!validNodeName(name)) fail('State names use up to 64 letters, digits, spaces, _ or -, without a leading or trailing space');
  // Names are case-sensitive in the file and in code, so `Idle` and `idle` are two states.
  // A state needs no name; any number of states can go without one.
  if (name !== '' && graph.nodes.some(node => node.name === name && node.id !== exceptId)) fail(`A state named ${name} already exists`);
  return name;
}

// How a state is called in the editor: its name, or `#id` when it has none.
export const nodeLabel = node => node ? node.name || '#' + node.id : '';

function coordinate(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail('State positions must be finite numbers');
  return Math.round(Math.max(-MAX_COORDINATE, Math.min(MAX_COORDINATE, value)));
}

// Ids are assigned in creation order and never reused (2.1), so a deleted
// state's id stays taken even when it was the last one.
export function addNode(graph, {name = '', x = 0, y = 0} = {}) {
  if (graph.nodes.length >= MAX_NODES) fail(`An animation can have at most ${MAX_NODES} states`);
  if (graph.nextNodeId > MAX_NODE_ID) fail('This animation has used all 65536 state ids; duplicate the file to start numbering again');
  checkNodeName(graph, name);
  const node = {id: graph.nextNodeId, name, x: coordinate(x), y: coordinate(y)};
  graph.nodes.push(node);
  graph.nextNodeId++;
  return node;
}

export function renameNode(graph, id, name) {
  const node = needNode(graph, id);
  checkNodeName(graph, name, id);
  node.name = name;
  return node;
}

// Positions that arrange the states in rows, as {id: {x, y}}. The state with
// the most edges goes on top; every other state goes one row below the
// nearest row it is connected to, so connected states end up next to each
// other and most edges run straight between two rows or along one. Within a
// row the states stand in the order of the states they connect to above.
// Parts of the graph that are not connected stand side by side. The
// arrangement keeps the middle of the graph where it was. `widthOf(node)` is
// the width of a state's box.
export function tidyPositions(doc, widthOf = () => 64, {rowGap = 110, columnGap = 56} = {}) {
  const nodes = doc.nodes, result = new Map();
  if (!nodes.length) return result;
  const near = new Map(nodes.map(node => [node.id, new Set()]));
  for (const edge of doc.edges) if (edge.from !== edge.to && near.has(edge.from) && near.has(edge.to)) { near.get(edge.from).add(edge.to);near.get(edge.to).add(edge.from); }
  const degree = id => doc.edges.filter(edge => edge.from === id || edge.to === id).length;
  const byWeight = [...nodes].sort((a, b) => degree(b.id) - degree(a.id) || a.id - b.id);
  const placed = new Set();
  let offset = 0;
  for (const root of byWeight) {
    if (placed.has(root.id)) continue;
    // Rows by distance from the root.
    const rows = [[root.id]];
    placed.add(root.id);
    for (;;) {
      const next = [];
      for (const id of rows.at(-1)) for (const other of [...near.get(id)].sort((a, b) => a - b)) if (!placed.has(other)) { placed.add(other);next.push(other); }
      if (!next.length) break;
      rows.push(next);
    }
    // Order each row by where its neighbours in the row above stand.
    const place = new Map([[root.id, 0]]);
    for (let index = 1; index < rows.length; index++) {
      const above = new Set(rows[index - 1]);
      const middle = id => { const list = [...near.get(id)].filter(other => above.has(other)).map(other => place.get(other));return list.reduce((sum, value) => sum + value, 0) / list.length; };
      const keys = new Map(rows[index].map(id => [id, middle(id)]));
      rows[index].sort((a, b) => keys.get(a) - keys.get(b) || a - b);
      rows[index].forEach((id, position) => place.set(id, position - (rows[index].length - 1) / 2));
    }
    const width = id => widthOf(nodes.find(node => node.id === id));
    const rowWidth = row => row.reduce((sum, id) => sum + width(id), 0) + columnGap * (row.length - 1);
    const total = Math.max(...rows.map(rowWidth));
    rows.forEach((row, index) => {
      let x = offset + (total - rowWidth(row)) / 2;
      for (const id of row) { result.set(id, {x: x + width(id) / 2, y: index * rowGap});x += width(id) + columnGap; }
    });
    offset += total + 2 * columnGap;
  }
  // Keep the middle of the graph in place, on whole tens.
  const middleOf = list => (Math.min(...list) + Math.max(...list)) / 2;
  const dx = middleOf(nodes.map(node => node.x)) - middleOf([...result.values()].map(spot => spot.x));
  const dy = middleOf(nodes.map(node => node.y)) - middleOf([...result.values()].map(spot => spot.y));
  for (const spot of result.values()) { spot.x = Math.round((spot.x + dx) / 10) * 10;spot.y = Math.round((spot.y + dy) / 10) * 10; }
  return result;
}

export function moveNode(graph, id, x, y) {
  const node = needNode(graph, id);
  node.x = coordinate(x);
  node.y = coordinate(y);
  return node;
}

// Removes the state and every edge of its graph that starts or ends at it.
export function deleteNode(graph, id) {
  const node = needNode(graph, id);
  const edges = edgesOf(graph, id);
  graph.nodes = graph.nodes.filter(other => other.id !== id);
  graph.edges = graph.edges.filter(edge => edge.from !== id && edge.to !== id);
  return {node, edges};
}

// Drawings in the saved pool: every distinct frame id a drawing cel of any
// graph refers to. Vector edges have none.
export function poolSize(doc) {
  return poolOrder(doc).length;
}

// The lowest frame id each document has never shown, kept outside the
// undo history so that undo never lowers it (noteFrames).
const issuedIds = new WeakMap();

// Raises the document's lowest unused frame id past the given ids that
// exist now. recordEdit calls it for the frames of every edit, the only
// ids an undo can free.
function noteFrames(doc, ids) {
  let next = issuedIds.get(doc) ?? 0;
  for (const id of ids) if (doc.pixels.has(id)) next = Math.max(next, id + 1);
  issuedIds.set(doc, next);
}

// One above every frame id in use, kept for undo, or freed by an undo: an
// id that once showed a drawing is never given to another one in the same
// document, so a copied clip that names it still means that drawing.
export function newFrameId(doc) {
  let next = issuedIds.get(doc) ?? 0;
  for (const id of doc.pixels.keys()) next = Math.max(next, id + 1);
  for (const id of poolOrder(doc)) next = Math.max(next, id + 1);
  return next;
}

export function blankFrame(doc) {
  const Pixels = doc.format === 'image' ? Uint8ClampedArray : Uint8Array;
  return new Pixels(framePixels(doc));
}

function checkRoomForDrawings(doc, count) {
  const pool = poolSize(doc) + count;
  if (pool > MAX_FRAMES) fail(`An animation can hold at most ${MAX_FRAMES} frames`);
  if (pool * framePixels(doc) > MAX_PIXEL_BYTES) fail('The frames of this animation would exceed 32 MiB');
}

function checkRoomForEdge(doc, graph, drawings) {
  if (graph.edges.length >= MAX_EDGES) fail(`An animation can have at most ${MAX_EDGES} edges`);
  if (doc.nextEdgeId > MAX_EDGE_ID) fail('This animation has used all edge ids; duplicate the file to start numbering again');
  checkRoomForDrawings(doc, drawings);
}

// A new edge lasts one step, plays one way and cannot be cut short (6.4).
// Its step shows a new blank drawing on the bottom drawing layer of its graph
// (`graph`, an id, default the main graph). A new vector edge lasts
// DEFAULT_EDGE_LENGTH seconds and has no shapes. `from === to` makes a loop.
export function addEdge(doc, from, to, {graph: graphId = 0} = {}) {
  const graph = needGraph(doc, graphId);
  needNode(graph, from);
  needNode(graph, to);
  let edge;
  if (isVectorDocument(doc)) {
    checkRoomForEdge(doc, graph, 0);
    edge = {id: doc.nextEdgeId, from, to, bidirectional: false, cancelable: false, length: DEFAULT_EDGE_LENGTH, shapes: []};
  } else {
    const layer = defaultLayerId(graph);
    checkRoomForEdge(doc, graph, layer === null ? 0 : 1);
    edge = {id: doc.nextEdgeId, name: '', from, to, bidirectional: false, cancelable: false, steps: 1, content: []};
    if (layer !== null) {
      const frame = newFrameId(doc);
      doc.pixels.set(frame, blankFrame(doc));
      edge.content.push({layer, hidden: false, tracks: {}, cels: [frame]});
    }
  }
  graph.edges.push(edge);
  doc.nextEdgeId++;
  return edge;
}

// Turns the arrow around and reverses the steps with it, so every drawing
// stays next to the state it was drawn against: the edge now shows what
// playing it backwards showed before. A vector edge reverses its keyframes
// the same way.
export function reverseEdge(doc, id) {
  const edge = needEdge(doc, id);
  if (isLoop(edge)) fail('A loop starts and ends at the same state, so it has no direction to reverse');
  [edge.from, edge.to] = [edge.to, edge.from];
  if (isVectorDocument(doc)) reverseShapes(edge);
  else reverseSteps(edge);
  return edge;
}

export function setBidirectional(doc, id, value) {
  const edge = needEdge(doc, id);
  if (typeof value !== 'boolean') fail('Bidirectional is on or off');
  // The runtime ignores the flag on loops (2.1); keeping it off avoids a
  // setting that does nothing.
  if (value && isLoop(edge)) fail('A loop cannot be bidirectional');
  edge.bidirectional = value;
  return edge;
}

export function setCancelable(doc, id, value) {
  const edge = needEdge(doc, id);
  if (typeof value !== 'boolean') fail('Cancelable is on or off');
  edge.cancelable = value;
  return edge;
}

// A copy with the same ends, flags and content and its own copies of the
// drawings, added after the original in its graph. A drawing shown twice on
// the edge is copied once, so the copy shares it the same way. Edge names
// are unique in a graph, so the copy has none. Parallel edges are allowed
// (2.1). A vector edge's copy has the same length and copies of its shapes.
export function duplicateEdge(doc, id) {
  const edge = needEdge(doc, id), graph = graphOfEdge(doc, id);
  if (isVectorDocument(doc)) {
    checkRoomForEdge(doc, graph, 0);
    const copy = {id: doc.nextEdgeId, from: edge.from, to: edge.to, bidirectional: edge.bidirectional,
      cancelable: edge.cancelable, length: edge.length, shapes: structuredClone(edge.shapes)};
    graph.edges.splice(graph.edges.indexOf(edge) + 1, 0, copy);
    doc.nextEdgeId++;
    return copy;
  }
  const drawing = new Set(graph.layers.filter(layer => layer.kind === 'drawing').map(layer => layer.id));
  const content = structuredClone(edge.content), drawn = content.filter(entry => drawing.has(entry.layer));
  const originals = new Set(drawn.flatMap(entry => entry.cels).filter(frame => frame !== null));
  checkRoomForEdge(doc, graph, originals.size);
  const copies = new Map();
  let next = newFrameId(doc);
  for (const frame of originals) {
    const pixels = doc.pixels.get(frame);
    copies.set(frame, next);
    doc.pixels.set(next++, pixels ? pixels.slice() : blankFrame(doc));
  }
  for (const entry of drawn) entry.cels = entry.cels.map(frame => frame === null ? null : copies.get(frame));
  const copy = {id: doc.nextEdgeId, name: '', from: edge.from, to: edge.to, bidirectional: edge.bidirectional,
    cancelable: edge.cancelable, steps: edge.steps, content};
  graph.edges.splice(graph.edges.indexOf(edge) + 1, 0, copy);
  doc.nextEdgeId++;
  return copy;
}

export function deleteEdge(doc, id) {
  const edge = needEdge(doc, id), graph = graphOfEdge(doc, id);
  graph.edges = graph.edges.filter(other => other.id !== id);
  return edge;
}

// Frame edits (6.5) ----------------------------------------------------------
//
// Positions are the steps of an edge, and each edit moves whole steps: the
// cels of every layer and their keys go together. The edits that add
// drawings put them on one drawing layer, the `layer` option or the bottom
// drawing layer; every other layer holds the cel it shows just before the
// new steps. New drawings get ids from `newFrameId`; a deleted step keeps its
// drawing in `doc.pixels`, so undo restores the reference without a copy, as
// for deleted edges. Names and messages still say frames, as the editor does.

const stepIndices = edge => Array.from({length: edge.steps}, (_, index) => index);

// Gives every key the step `map(t)`, or drops it when that is null. A track
// left without keys is removed.
function moveKeys(entry, map) {
  for (const [property, track] of Object.entries(entry.tracks)) {
    const keys = track.map(key => ({...key, t: map(key.t)})).filter(key => key.t !== null).sort((a, b) => a.t - b.t);
    if (keys.length) entry.tracks[property] = keys;
    else delete entry.tracks[property];
  }
}

// Inserts steps at `index`, where layer `layer` shows `cels`. Keys at or
// after `index` move along.
function insertSteps(edge, index, layer, cels) {
  contentOf(edge, layer, true);
  for (const entry of edge.content) {
    if (Array.isArray(entry.cels)) {
      const held = entry.cels[Math.max(0, index - 1)] ?? null;
      entry.cels.splice(index, 0, ...(entry.layer === layer ? cels : cels.map(() => held)));
    }
    moveKeys(entry, t => t >= index ? t + cels.length : t);
  }
  edge.steps += cels.length;
}

// Keeps the steps `order` lists, in that order: step i becomes what step
// order[i] was. Keys move with their steps and go with dropped ones.
function reorderSteps(edge, order) {
  const to = new Map(order.map((from, index) => [from, index]));
  for (const entry of edge.content) {
    if (Array.isArray(entry.cels)) {
      const cels = entry.cels.slice();
      entry.cels.splice(0, cels.length, ...order.map(from => cels[from]));
    }
    moveKeys(entry, t => to.get(t) ?? null);
  }
  edge.steps = order.length;
}

// Plays the edge back to front on every layer. Keys mirror with the steps,
// and each move keeps its curve, reversed (reverseKeys, as Reverse does).
function reverseSteps(edge) {
  for (const entry of edge.content) {
    if (Array.isArray(entry.cels)) entry.cels.reverse();
    for (const [property, track] of Object.entries(entry.tracks)) entry.tracks[property] = reverseKeys(track, 0, edge.steps - 1, edge.steps, property === 'state');
  }
}

// The edge and the drawing layer an edit that adds or reads drawings works on.
function frameTarget(doc, edgeId, layer) {
  const edge = needPixelEdge(doc, edgeId), graph = graphOfEdge(doc, edgeId);
  const id = layer ?? defaultLayerId(graph) ?? fail('Add a drawing layer first');
  if (layerById(graph, id)?.kind !== 'drawing') fail(`Layer ${id} is not a drawing layer`);
  return {edge, layer: id};
}

function checkRoomForStep(doc, edge) {
  if (edge.steps >= MAX_EDGE_FRAMES) fail(`An edge can have at most ${MAX_EDGE_FRAMES} frames`);
  checkRoomForDrawings(doc, 1);
}
function checkPosition(edge, index, last = edge.steps - 1) {
  if (!Number.isInteger(index) || index < 0 || index > last) fail(`Edge ${edge.id} has no frame ${index + 1}`);
  return index;
}

// Inserts a step with an empty drawing at `index` (default: the end).
// Returns {id, index}.
export function addFrame(doc, edgeId, index = needPixelEdge(doc, edgeId).steps, {layer} = {}) {
  const target = frameTarget(doc, edgeId, layer), edge = target.edge;
  checkPosition(edge, index, edge.steps);
  checkRoomForStep(doc, edge);
  const id = newFrameId(doc);
  doc.pixels.set(id, blankFrame(doc));
  insertSteps(edge, index, target.layer, [id]);
  return {id, index};
}

// Inserts a step right after `index` with a copy of the drawing there.
// Returns {id, index}.
export function duplicateFrame(doc, edgeId, index, {layer} = {}) {
  const target = frameTarget(doc, edgeId, layer), edge = target.edge;
  checkPosition(edge, index);
  checkRoomForStep(doc, edge);
  const id = newFrameId(doc), pixels = doc.pixels.get(celsOf(edge, target.layer)[index]);
  doc.pixels.set(id, pixels ? pixels.slice() : blankFrame(doc));
  insertSteps(edge, index + 1, target.layer, [id]);
  return {id, index: index + 1};
}

// Removes the step at `index`. An edge keeps at least one step (3.3).
// Returns the frame id the layer showed there.
export function deleteFrame(doc, edgeId, index, {layer} = {}) {
  const target = frameTarget(doc, edgeId, layer), edge = target.edge;
  checkPosition(edge, index);
  if (edge.steps <= 1) fail('An edge needs at least one frame');
  const removed = celsOf(edge, target.layer)[index];
  reorderSteps(edge, stepIndices(edge).filter(other => other !== index));
  return removed;
}

// Moves the step at `from` so it ends up at position `to`. Returns `to`.
export function moveFrame(doc, edgeId, from, to) {
  const edge = needPixelEdge(doc, edgeId);
  checkPosition(edge, from);
  checkPosition(edge, to);
  const order = stepIndices(edge);
  order.splice(to, 0, ...order.splice(from, 1));
  reorderSteps(edge, order);
  return to;
}

// Group edits. `indices` are positions in the edge, in any order.
function checkPositions(edge, indices) {
  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  if (!sorted.length) fail('No frames are selected');
  for (const index of sorted) checkPosition(edge, index);
  return sorted;
}
// Removes the steps at `indices`. An edge keeps at least one step.
export function deleteFrames(doc, edgeId, indices) {
  const edge = needPixelEdge(doc, edgeId), sorted = checkPositions(edge, indices);
  if (sorted.length >= edge.steps) fail('An edge needs at least one frame');
  const removed = new Set(sorted);
  reorderSteps(edge, stepIndices(edge).filter(index => !removed.has(index)));
  return sorted.length;
}
// Takes the steps at `indices` out, keeps their order and puts them back
// together so the first of them lands at position `to` of the result.
// Returns the position used.
export function moveFrames(doc, edgeId, indices, to) {
  const edge = needPixelEdge(doc, edgeId), sorted = checkPositions(edge, indices);
  const taken = new Set(sorted);
  const rest = stepIndices(edge).filter(index => !taken.has(index));
  const at = Math.max(0, Math.min(rest.length, Math.round(to)));
  rest.splice(at, 0, ...sorted);
  reorderSteps(edge, rest);
  return at;
}
// The drawings at `indices` as a clip that pasteFrames takes: copies of the
// pixels with the format and size they belong to. An empty cel copies as a
// blank drawing.
export function copyFrames(doc, edgeId, indices, {layer} = {}) {
  const target = frameTarget(doc, edgeId, layer), sorted = checkPositions(target.edge, indices);
  const cels = celsOf(target.edge, target.layer);
  return {format: doc.format, width: doc.width, height: doc.height,
    frames: sorted.map(index => (doc.pixels.get(cels[index]) ?? blankFrame(doc)).slice())};
}
// Inserts steps at `index` with copies of a clip's drawings. Returns the new
// frame ids.
export function pasteFrames(doc, edgeId, index, clip, {layer} = {}) {
  const target = frameTarget(doc, edgeId, layer), edge = target.edge;
  checkPosition(edge, index, edge.steps);
  if (!clip?.frames?.length) fail('No frames have been copied');
  if (clip.format !== doc.format || clip.width !== doc.width || clip.height !== doc.height) {
    fail(`The copied frames are ${clip.width} × ${clip.height} ${clip.format}, this animation is ${doc.width} × ${doc.height} ${doc.format}`);
  }
  if (edge.steps + clip.frames.length > MAX_EDGE_FRAMES) fail(`An edge can have at most ${MAX_EDGE_FRAMES} frames`);
  const ids = [];
  for (const pixels of clip.frames) {
    checkRoomForStep(doc, edge);
    const id = newFrameId(doc);
    doc.pixels.set(id, pixels.slice());
    // In the edge at once, so the next room check counts it.
    insertSteps(edge, index + ids.length, target.layer, [id]);
    ids.push(id);
  }
  return ids;
}

// Reverses the order of the edge's steps and leaves its direction alone, so
// the edge plays its drawings back to front. Compare reverseEdge, which also
// turns the arrow around and so keeps what is shown.
export function reverseFrames(doc, edgeId) {
  const edge = needPixelEdge(doc, edgeId);
  reverseSteps(edge);
  return edge;
}

// Tween (6.6) ----------------------------------------------------------------

// The steps a tween from the drawing at `index` would fill: the blank
// drawings of the layer after its hold, up to its next drawn step. Returns
// {start, end, ids}, where `start` is the last step of the hold, `end` the
// next drawn step and `ids` the frame ids to fill, each once. Throws when
// there is nothing to fill.
export function tweenSpan(doc, edgeId, index, {layer} = {}) {
  const target = frameTarget(doc, edgeId, layer), edge = target.edge;
  checkPosition(edge, index);
  const cels = celsOf(edge, target.layer);
  const drawn = position => {
    const data = doc.pixels.get(cels[position]);
    return data && !isBlank(doc.format, data);
  };
  if (!drawn(index)) fail('Tween starts from a drawing that is not blank');
  let start = index, end = -1;
  while (start + 1 < edge.steps && cels[start + 1] === cels[index]) start++;
  for (let position = start + 1; position < edge.steps; position++) if (drawn(position)) { end = position;break; }
  if (end < 0 || end === start + 1) fail('Tween needs blank drawings before the next drawn one');
  return {start, end, ids: [...new Set(cels.slice(start + 1, end).filter(id => id !== null))]};
}

// Fills the blank drawings between the one at `index` and the next drawn
// step of the layer (mode 'dissolve' or 'blend', see tweenFrame). Empty cels
// stay empty. A blank drawing is filled once, for the middle of its hold, so
// a tween on twos is the halfway drawing. With a selection `mask` only its
// pixels are tweened and the rest of each drawing stays. Callers list the
// ids from `tweenSpan` as the edit's frames. Returns the span.
export function tweenEdge(doc, edgeId, index, mode = 'dissolve', {layer, mask = null} = {}) {
  const span = tweenSpan(doc, edgeId, index, {layer}), target = frameTarget(doc, edgeId, layer);
  const cels = celsOf(target.edge, target.layer);
  const from = doc.pixels.get(cels[span.start]), to = doc.pixels.get(cels[span.end]), filled = new Set();
  for (let position = span.start + 1; position < span.end; position++) {
    const id = cels[position];
    if (id === null || filled.has(id)) continue;
    filled.add(id);
    let last = position;
    while (last + 1 < span.end && cels[last + 1] === id) last++;
    const t = ((position + last) / 2 - span.start) / (span.end - span.start), data = doc.pixels.get(id);
    if (mask) tweenFrame(doc.format, from, to, t, mode, data, mask);
    else data.set(tweenFrame(doc.format, from, to, t, mode));
  }
  return span;
}

// Resize (6.3) ---------------------------------------------------------------

export const ANCHORS = ['top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right'];
// The largest pivot coordinate a file holds (docs/animation-suite.md 3.6).
const MAX_PIVOT = 4096;
// The properties a pivot acts on: without them local(L) is a translation (S5).
const PIVOT_PROPERTIES = ['rotation', 'scale_x', 'scale_y'];

// Whether a layer of `graph` may turn or scale: a rest value, a track on any
// of its graph's edges or a parameter assignment for one of PIVOT_PROPERTIES.
function turnsOrScales(graph, layer) {
  if (PIVOT_PROPERTIES.some(property => property in (layer.values ?? {}))) return true;
  if ((layer.assignments ?? []).some(assignment => PIVOT_PROPERTIES.includes(assignment.property))) return true;
  return graph.edges.some(edge => (edge.content ?? []).some(entry => entry.layer === layer.id &&
    PIVOT_PROPERTIES.some(property => property in (entry.tracks ?? {}))));
}

// Pads or crops every frame to `width` × `height`, keeping the old content
// fixed at `anchor`: a corner, an edge midpoint or the centre. New area is
// transparent (0 in a Field). When the offset falls between two pixels, the
// extra pixel goes to the right or bottom when padding and is cropped from
// the left or top when cropping. Frames kept only for undo are resized
// too, so every frame in `doc.pixels` keeps one size, and pivots set on
// layers of any graph move with the content. A default pivot (null, the
// centre) follows the new centre, which can lie elsewhere than the old one
// moved with the content; a layer that may turn or scale then gets the old
// centre, moved, as its pivot, so it stays where it was. Layers that cannot
// are left at null, as their pivot changes nothing and a pivot would keep
// the file from format 1. Callers list every frame id of
// `doc.pixels` as the edit's frames. Returns the new size. A vector animation
// moves the x and y keyframes of every shape instead, by the exact offset,
// so its content stays fixed at `anchor` too.
export function resizeAnimation(doc, width, height, anchor = 'center') {
  if (!wholeIn(width, 1, MAX_SIDE) || !wholeIn(height, 1, MAX_SIDE)) fail(`Width and height are whole numbers from 1 to ${MAX_SIDE}`);
  if (!ANCHORS.includes(anchor)) fail('Choose one of the nine anchors');
  if (width === doc.width && height === doc.height) return {width, height};
  const horizontal = anchor.includes('left') ? 0 : anchor.includes('right') ? 1 : 0.5;
  const vertical = anchor.includes('top') ? 0 : anchor.includes('bottom') ? 1 : 0.5;
  if (isVectorDocument(doc)) {
    const shift = {x: (width - doc.width) * horizontal, y: (height - doc.height) * vertical};
    for (const edge of doc.edges) for (const shape of edge.shapes) for (const axis of ['x', 'y']) for (const keyframe of shape.tracks[axis]) keyframe.v += shift[axis];
    doc.width = width;doc.height = height;
    return {width, height};
  }
  // The work a frame takes grows with the canvas (R5), as do the drawings.
  checkLimits({...doc, width, height});
  const n = FORMAT_BYTES[doc.format];
  const dx = Math.floor((width - doc.width) * horizontal), dy = Math.floor((height - doc.height) * vertical);
  const x0 = Math.max(0, dx), x1 = Math.min(width, dx + doc.width), y0 = Math.max(0, dy), y1 = Math.min(height, dy + doc.height);
  for (const [id, data] of [...doc.pixels]) {
    const next = new data.constructor(width * height * n);
    if (x1 > x0) {
      for (let y = y0; y < y1; y++) {
        const from = ((y - dy) * doc.width + (x0 - dx)) * n;
        next.set(data.subarray(from, from + (x1 - x0) * n), (y * width + x0) * n);
      }
    }
    doc.pixels.set(id, next);
  }
  const clampPivot = value => Math.max(-MAX_PIVOT, Math.min(MAX_PIVOT, value));
  const centreMoves = doc.width / 2 + dx !== width / 2 || doc.height / 2 + dy !== height / 2;
  for (const graph of allGraphs(doc)) {
    for (const layer of graph.layers ?? []) {
      const pivot = layer.pivot ?? (centreMoves && turnsOrScales(graph, layer) ? [doc.width / 2, doc.height / 2] : null);
      if (pivot) layer.pivot = [clampPivot(pivot[0] + dx), clampPivot(pivot[1] + dy)];
    }
  }
  doc.width = width;doc.height = height;
  return {width, height};
}

// Layers and painting (docs/animation-suite.md 3.9, 6.2 and 6.3) ---------------

// How the editor names a layer: its name, or "Layer N" counted from the
// bottom of its graph.
export const layerLabel = (graph, layer) => layer.name || `Layer ${graph.layers.indexOf(layer) + 1}`;

// The drawing layer `layerId` of an edge's graph, and the edge, for the
// edits that set its cels.
function drawingCel(doc, edgeId, layerId, step) {
  const edge = needPixelEdge(doc, edgeId), layer = layerById(graphOfEdge(doc, edgeId), layerId);
  if (layer?.kind !== 'drawing') fail(`Layer ${layerId} is not a drawing layer`);
  if (!Number.isInteger(step) || step < 0 || step >= edge.steps) fail(`Edge ${edgeId} has no step ${step + 1}`);
  return edge;
}

// Shows drawing `id` (or nothing, null) at one step of a drawing layer.
// Returns the id.
export function setCel(doc, edgeId, layerId, step, id) {
  const edge = drawingCel(doc, edgeId, layerId, step);
  if (id !== null) {
    if (!doc.pixels.has(id)) fail(`Drawing ${id} does not exist`);
    if (!poolOrder(doc).includes(id)) checkRoomForDrawings(doc, 1);
  }
  const entry = contentOf(edge, layerId, id !== null);
  if (entry) entry.cels[step] = id;
  return id;
}

// Why the stage cannot paint layer `layerId` on an edge (6.3), or null.
// `locked` is the layer's lock, which is view state.
export function paintRefusal(doc, edgeId, layerId, {locked = false} = {}) {
  const edge = edgeById(doc, edgeId), graph = edge && graphOfEdge(doc, edgeId), layer = graph && layerById(graph, layerId);
  if (!layer) return 'Choose a layer to draw on.';
  if (layer.kind === 'clip' || layer.kind === 'live') return 'Enter the subgraph to draw in it.';
  if (layer.kind === 'copy') {
    const source = layerById(graph, layer.source);
    return `This layer copies ${source ? layerLabel(graph, source) : 'another layer'}.`;
  }
  if (locked) return 'The layer is locked.';
  if (contentOf(edge, layerId)?.hidden) return 'The layer is hidden on this edge.';
  return null;
}

// Painting an empty cel (6.3) creates its drawing in the stroke's undo step.
// beginNewCel puts a blank drawing into `doc.pixels`, outside the history,
// and returns the pending cel {edge, layer, step, id} that composites show
// in place of the empty one while the stroke paints into it. At the end of
// the stroke newCelEdit gives the edit that shows it there, one undo step
// for the drawing and the cel, or deletes a drawing left blank and gives
// null: a blank stroke records nothing. cancelNewCel deletes it.
export function beginNewCel(doc, {edge: edgeId, layer, step}) {
  const edge = drawingCel(doc, edgeId, layer, step);
  if (celsOf(edge, layer)[step] !== null) fail('This cel shows a drawing already');
  checkRoomForDrawings(doc, 1);
  const id = newFrameId(doc);
  doc.pixels.set(id, blankFrame(doc));
  return {edge: edgeId, layer, step, id};
}

export function cancelNewCel(doc, pending) {
  if (pending) doc.pixels.delete(pending.id);
}

export function newCelEdit(doc, pending) {
  const data = doc.pixels.get(pending.id);
  if (!data || isBlank(doc.format, data)) {
    doc.pixels.delete(pending.id);
    return null;
  }
  const {edge, layer, step, id} = pending;
  return {label: 'Draw', edges: [edge], frames: [id], before: new Map([[id, null]]), change: d => setCel(d, edge, layer, step, id)};
}

// newCelEdit recorded: the result, or undefined when nothing was recorded.
export function commitNewCel(history, doc, pending) {
  const edit = newCelEdit(doc, pending);
  return edit ? recordEdit(history, doc, edit.change, edit) : undefined;
}

// A stroke that painted into drawings as the pointer moved (6.3): `entries`
// [{id, data, base}] are the pixel arrays it painted and copies taken when
// it began. A drawing whose array was replaced meanwhile (an undo) is left
// out. The edit changes no metadata, so it is scoped to no edge. null when
// nothing is left to record.
export function inPlaceEdit(doc, entries, {label = 'Paint'} = {}) {
  const kept = entries.filter(entry => doc.pixels.get(entry.id) === entry.data);
  if (!kept.length) return null;
  return {label, edges: [], frames: kept.map(entry => entry.id), before: new Map(kept.map(entry => [entry.id, entry.base])), change: () => {}};
}

export function commitInPlace(history, doc, entries, options) {
  const edit = inPlaceEdit(doc, entries, options);
  return edit ? recordEdit(history, doc, edit.change, edit) : undefined;
}

// Saved swatches (6.6) live in the file's `palette` as #rrggbbaa strings.
export const MAX_SWATCHES = 256;
const SWATCH = /^#[0-9a-f]{8}$/;

export function addSwatch(doc, colour) {
  const value = String(colour).toLowerCase();
  if (!SWATCH.test(value)) fail('Swatches are colours written as #rrggbbaa');
  if (doc.palette.includes(value)) return undefined;
  if (doc.palette.length >= MAX_SWATCHES) fail(`An animation can keep at most ${MAX_SWATCHES} swatches`);
  doc.palette.push(value);
  return value;
}

export function removeSwatch(doc, colour) {
  const value = String(colour).toLowerCase(), index = doc.palette.indexOf(value);
  if (index < 0) return undefined;
  doc.palette.splice(index, 1);
  return value;
}

// Vector edits (docs/vector-animation-design.md) --------------------------------
//
// Shapes are addressed by their edge's id and their index in the edge's
// drawing order, properties by track name, keyframes by their index in the
// track. Like the graph edits, each edit throws an Error with a message for
// the user instead of breaking a rule of section 11, so a document changed
// only through these functions always encodes. None touches `doc.pixels`, so
// recordEdit needs no `frames` option for them.

export const DEFAULT_EDGE_LENGTH = 1;
// Keyframe times snap to 1/60 second (section 11, Editor).
export const KEYFRAME_STEPS_PER_SECOND = 60;
export const DEFAULT_POLYGON_POINTS = 3;
// Two keyframe times closer than this are the same time.
const SAME_TIME = 1e-9;

const isNumber = value => typeof value === 'number' && Number.isFinite(value);

function needVectorEdge(doc, id) {
  if (!isVectorDocument(doc)) fail('Only a vector animation has shapes, keyframes and parameters');
  return needEdge(doc, id);
}

export function shapeAt(doc, edgeId, index) {
  return edgeById(doc, edgeId)?.shapes?.[index] ?? null;
}

function checkShapeIndex(edge, index, last = edge.shapes.length - 1) {
  if (!Number.isInteger(index) || index < 0 || index > last) fail(`Edge ${edge.id} has no shape ${index + 1}`);
  return index;
}

function needShape(doc, edgeId, index) {
  const edge = needVectorEdge(doc, edgeId);
  checkShapeIndex(edge, index);
  return {edge, shape: edge.shapes[index]};
}

const pointsOf = shape => shape.kind === 'polygon' ? shape.points : 0;

function needTrack(shape, property) {
  if (!hasTrack(shape.kind, pointsOf(shape), property)) fail(`A ${shape.kind} has no property ${property}`);
  return shape.tracks[property];
}

function checkValue(property, value) {
  if (isColorTrack(property)) {
    if (parseColor(value) === null) fail('Colours are written #rrggbb');
    return value.toLowerCase();
  }
  if (!isNumber(value)) fail(`The ${property.replaceAll('_', ' ')} is a finite number`);
  return value;
}

// null for a linear move.
function checkCurve(curve) {
  if (curve === null || curve === undefined) return null;
  if (!validCurve(curve)) fail('A speed curve is four numbers; the first and the third are from 0 to 1');
  return curve.slice();
}

export function snapTime(t) {
  return Math.round(t * KEYFRAME_STEPS_PER_SECOND) / KEYFRAME_STEPS_PER_SECOND;
}

// A keyframe time on `edge`: snapped to 1/60 second and kept within the edge.
// The end of the edge is reachable even when its length is not on that grid.
function checkTime(edge, t) {
  if (!isNumber(t)) fail('Keyframe times are numbers of seconds');
  const snapped = Math.min(edge.length, Math.max(0, snapTime(t)));
  return Math.abs(t - edge.length) < Math.abs(t - snapped) ? edge.length : snapped;
}

// The time an edit at `t` on a vector edge reaches: the keyframe time the
// edits above would use. The editor compares the playhead with keyframes
// through it.
export function keyframeTime(edge, t) {
  return checkTime(edge, t);
}

// The keyframe core is anim-track.js; these keep the vector editor's
// times, colours and messages.

const keyframeAt = keyAt;

// The index of the keyframe at `t`, added when there is none. A new keyframe
// takes the value the track has at `t`. Inside a move, the move's speed curve
// is split at `t`, so the movement stays as it was.
function insertKeyframe(track, t) {
  const found = keyAt(track, t);
  if (found >= 0) return found;
  const value = sampleTrack(track, t);
  return insertKey(track, t, {value: Array.isArray(value) ? formatColor(value) : value});
}

// A malformed track of a pasted clip is left for checkShape to report.
function fitShape(shape, length) {
  for (const [name, track] of Object.entries(shape.tracks)) if (Array.isArray(track) && track.length) shape.tracks[name] = fitTrack(track, length);
}

function reverseShapes(edge) {
  for (const shape of edge.shapes) {
    for (const name of Object.keys(shape.tracks)) shape.tracks[name] = reverseTrack(shape.tracks[name], edge.length);
  }
}

// Reverses the keyframes of a vector edge and leaves its direction alone, so
// the edge plays its movement back to front. Compare reverseEdge, which also
// turns the arrow around and so keeps what is shown.
export function reverseKeyframes(doc, edgeId) {
  const edge = needVectorEdge(doc, edgeId);
  reverseShapes(edge);
  return edge;
}

export function setEdgeLength(doc, edgeId, length) {
  const edge = needVectorEdge(doc, edgeId);
  if (!isNumber(length) || length < MIN_EDGE_LENGTH || length > MAX_EDGE_LENGTH) fail(`An edge lasts ${MIN_EDGE_LENGTH} to ${MAX_EDGE_LENGTH} seconds`);
  edge.length = length;
  for (const shape of edge.shapes) fitShape(shape, length);
  return edge;
}

// Shapes --------------------------------------------------------------------------

const rounded = value => Math.round(value * 1000) / 1000 || 0;

// Values for the one keyframe at 0 s of every track of a new shape: centred
// on the canvas, half as large as its shorter side, filled white with a
// 1-pixel black outline. A polygon is regular, with its first point on top
// and the others following clockwise, and straight sides.
function newShapeTracks(doc, kind, points, t) {
  const size = Math.max(1, Math.round(Math.min(doc.width, doc.height) / 2));
  const values = {x: doc.width / 2, y: doc.height / 2, rotation: 0, outline_thickness: 1, outline_color: '#000000',
    outline_opacity: 1, fill_color: '#ffffff', fill_opacity: 1, width: size, height: size};
  for (let index = 0; index < points; index++) {
    const angle = 2 * Math.PI * index / points - Math.PI / 2;
    values[pointTrack(index, 'x')] = rounded(size / 2 * Math.cos(angle));
    values[pointTrack(index, 'y')] = rounded(size / 2 * Math.sin(angle));
  }
  return Object.fromEntries(trackNames(kind, points).map(name => [name, [{t, v: values[name] ?? 0}]]));
}

// Adds a shape at `index` of the drawing order (default: on top). Every
// property gets one keyframe at `t`, the playhead when the shape is drawn,
// so a later edit at another time animates from where the shape was drawn.
// `values` sets the value of any of its properties by track name. Returns
// {index, shape}.
export function addShape(doc, edgeId, kind, {index, points = DEFAULT_POLYGON_POINTS, values = {}, t = 0} = {}) {
  const edge = needVectorEdge(doc, edgeId);
  if (!SHAPE_KINDS.includes(kind)) fail('Choose a rectangle, an oval or a polygon');
  if (edge.shapes.length >= MAX_SHAPES) fail(`An edge can have at most ${MAX_SHAPES} shapes`);
  if (kind === 'polygon' && !wholeIn(points, MIN_POINTS, MAX_POINTS)) fail(`A polygon has ${MIN_POINTS} to ${MAX_POINTS} points`);
  const at = checkShapeIndex(edge, index ?? edge.shapes.length, edge.shapes.length);
  const time = checkTime(edge, t);
  const shape = {kind, ...(kind === 'polygon' ? {points} : {}), tracks: newShapeTracks(doc, kind, kind === 'polygon' ? points : 0, time), assignments: []};
  for (const [name, value] of Object.entries(values)) needTrack(shape, name)[0].v = checkValue(name, value);
  edge.shapes.splice(at, 0, shape);
  return {index: at, shape};
}

export function deleteShape(doc, edgeId, index) {
  const {edge} = needShape(doc, edgeId, index);
  return edge.shapes.splice(index, 1)[0];
}

// A copy right above the original. Returns {index, shape}.
export function duplicateShape(doc, edgeId, index) {
  const {edge, shape} = needShape(doc, edgeId, index);
  if (edge.shapes.length >= MAX_SHAPES) fail(`An edge can have at most ${MAX_SHAPES} shapes`);
  const copy = structuredClone(shape);
  edge.shapes.splice(index + 1, 0, copy);
  return {index: index + 1, shape: copy};
}

// Moves the shape at `from` to position `to` of the drawing order; later
// shapes cover earlier ones, so `from + 1` brings it forward. Returns `to`.
export function moveShape(doc, edgeId, from, to) {
  const {edge} = needShape(doc, edgeId, from);
  checkShapeIndex(edge, to);
  edge.shapes.splice(to, 0, ...edge.shapes.splice(from, 1));
  return to;
}

// The shapes at `indices` as a clip that pasteShapes takes: copies with
// their keyframes and assignments, in drawing order, plus the definitions of
// the parameters they use, so they can be pasted into another animation.
export function copyShapes(doc, edgeId, indices) {
  const edge = needVectorEdge(doc, edgeId);
  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  if (!sorted.length) fail('No shapes are selected');
  for (const index of sorted) checkShapeIndex(edge, index);
  const shapes = sorted.map(index => structuredClone(edge.shapes[index]));
  const used = new Set(shapes.flatMap(shape => shape.assignments.map(assignment => assignment.parameter)));
  return {format: VECTOR, shapes, parameters: structuredClone(doc.parameters.filter(parameter => used.has(parameter.name)))};
}

// Inserts copies of a clip's shapes at `index` (default: on top). Keyframes
// after the end of this edge are dropped as setEdgeLength drops them. A
// parameter the clip uses but this animation lacks is added from the clip.
// Returns the new shapes' indices.
export function pasteShapes(doc, edgeId, clip, index) {
  const edge = needVectorEdge(doc, edgeId);
  if (clip?.format !== VECTOR || !clip.shapes?.length) fail('No shapes have been copied');
  if (edge.shapes.length + clip.shapes.length > MAX_SHAPES) fail(`An edge can have at most ${MAX_SHAPES} shapes`);
  const at = checkShapeIndex(edge, index ?? edge.shapes.length, edge.shapes.length);
  const names = new Set(doc.parameters.map(parameter => parameter.name)), missing = [];
  for (const name of new Set(clip.shapes.flatMap(shape => shape.assignments?.map(assignment => assignment.parameter) ?? []))) {
    if (names.has(name)) continue;
    missing.push(clip.parameters?.find(other => other.name === name) ?? fail(`The copied shapes use the parameter ${name}, which the clip does not define`));
    names.add(name);
  }
  const shapes = clip.shapes.map(shape => {
    const copy = structuredClone(shape);
    if (copy?.tracks && typeof copy.tracks === 'object') fitShape(copy, edge.length);
    checkShape(edge.id, copy, edge.length, names);
    return copy;
  });
  for (const parameter of missing) addParameter(doc, parameter);
  edge.shapes.splice(at, 0, ...shapes);
  return shapes.map((_, offset) => at + offset);
}

// Copies shapes from one edge to another, also the same one. Returns the new
// shapes' indices on `toEdgeId`.
export function copyShapesToEdge(doc, fromEdgeId, indices, toEdgeId, index) {
  return pasteShapes(doc, toEdgeId, copyShapes(doc, fromEdgeId, indices), index);
}

// Polygon points ------------------------------------------------------------------

function needPolygon(doc, edgeId, index) {
  const found = needShape(doc, edgeId, index);
  if (found.shape.kind !== 'polygon') fail('Only a polygon has points');
  return found;
}

// Gives every point track and assignment the index `map(old)`, or drops it
// when `map` returns null, and stores the tracks in file order for `points`.
function renumberPoints(shape, points, map, added = {}) {
  const tracks = {...added};
  for (const [name, track] of Object.entries(shape.tracks)) {
    const point = pointOfTrack(name);
    const index = point ? map(point.index) : null;
    if (!point) tracks[name] = track;
    else if (index !== null) tracks[pointTrack(index, point.part)] = track;
  }
  shape.assignments = shape.assignments.flatMap(assignment => {
    const point = pointOfTrack(assignment.property);
    if (!point) return [assignment];
    const index = map(point.index);
    return index === null ? [] : [{...assignment, property: pointTrack(index, point.part)}];
  });
  shape.points = points;
  shape.tracks = Object.fromEntries(trackNames('polygon', points).map(name => [name, tracks[name]]));
}

// Adds a point in the middle of the side from point `after` to the next one
// (the last point's side leads back to point 0), with zero handles. Its
// position is the middle of the side's curve at every keyframe time of the
// tracks that shape that side. Returns the new point's index, `after + 1`.
export function addPolygonPoint(doc, edgeId, shapeIndex, after) {
  const {shape} = needPolygon(doc, edgeId, shapeIndex);
  const count = shape.points;
  if (!Number.isInteger(after) || after < 0 || after >= count) fail(`This polygon has no point ${after + 1}`);
  if (count >= MAX_POINTS) fail(`A polygon has at most ${MAX_POINTS} points`);
  const next = (after + 1) % count;
  const middle = axis => {
    const names = [pointTrack(after, axis), pointTrack(after, 'out.' + axis), pointTrack(next, 'in.' + axis), pointTrack(next, axis)];
    const times = [...new Set(names.flatMap(name => shape.tracks[name].map(keyframe => keyframe.t)))].sort((a, b) => a - b);
    return times.slice(0, MAX_KEYFRAMES).map(t => {
      const [start, out, into, end] = names.map(name => sampleTrack(shape.tracks[name], t));
      // B(1/2) of the cubic with control points start + out and end + in.
      return {t, v: (start + 3 * (start + out) + 3 * (end + into) + end) / 8};
    });
  };
  const index = after + 1;
  const added = {[pointTrack(index, 'x')]: middle('x'), [pointTrack(index, 'y')]: middle('y')};
  for (const part of ['in.x', 'in.y', 'out.x', 'out.y']) added[pointTrack(index, part)] = [{t: 0, v: 0}];
  renumberPoints(shape, count + 1, old => old > after ? old + 1 : old, added);
  return index;
}

// Removes a point from every keyframe, with its handles and the assignments
// to them. Returns the removed point's index.
export function removePolygonPoint(doc, edgeId, shapeIndex, point) {
  const {shape} = needPolygon(doc, edgeId, shapeIndex);
  if (!Number.isInteger(point) || point < 0 || point >= shape.points) fail(`This polygon has no point ${point + 1}`);
  if (shape.points <= MIN_POINTS) fail(`A polygon needs at least ${MIN_POINTS} points`);
  renumberPoints(shape, shape.points - 1, old => old === point ? null : old > point ? old - 1 : old);
  return point;
}

// Keyframes ----------------------------------------------------------------------

// Sets the value of `property` at `t`: the keyframe there changes, or a new
// one is added. `curve` (four numbers, or null for linear) sets the speed
// curve toward the next keyframe when given. Returns the keyframe's index.
export function setKeyframe(doc, edgeId, shapeIndex, property, t, value, {curve} = {}) {
  const {edge, shape} = needShape(doc, edgeId, shapeIndex);
  const track = needTrack(shape, property);
  const time = checkTime(edge, t), checked = checkValue(property, value), speed = checkCurve(curve);
  const index = insertKeyframe(track, time);
  track[index].v = checked;
  if (curve !== undefined) setCurve(track[index], speed);
  return index;
}

// An edit to a property at the playhead (section 11, Editor): the keyframe
// at `t` changes, and without one there a new keyframe is added at `t`. A
// value the property already has at `t` adds no keyframe, so a gesture that
// writes an unchanged property leaves its track as it is. Returns the
// changed keyframe's index, or -1 when nothing changed.
export function setPropertyAt(doc, edgeId, shapeIndex, property, t, value) {
  const {edge, shape} = needShape(doc, edgeId, shapeIndex);
  const track = needTrack(shape, property);
  const time = checkTime(edge, t), checked = checkValue(property, value);
  let index = keyframeAt(track, time);
  if (index < 0) {
    if (sameValue(sampleTrack(track, time), checked)) return -1;
    index = insertKeyframe(track, time);
  }
  track[index].v = checked;
  return index;
}

// A sampled track value (a number, or sRGB channels) against a checked one
// (a number, or a `#rrggbb` colour).
function sameValue(sampled, checked) {
  return Array.isArray(sampled) ? formatColor(sampled) === checked : sampled === checked;
}

// The Keyframe button: a keyframe at `t` on every property of the shape that
// has none there, holding the value it already has, so nothing moves
// differently. Returns how many keyframes were added.
export function keyframeShapeAt(doc, edgeId, shapeIndex, t) {
  const {edge, shape} = needShape(doc, edgeId, shapeIndex);
  const time = checkTime(edge, t);
  let added = 0;
  for (const track of Object.values(shape.tracks)) {
    if (keyframeAt(track, time) >= 0) continue;
    insertKeyframe(track, time);
    added++;
  }
  return added;
}

// Moves keyframe `index` of a property to `t`. Fails when another keyframe of
// the property is there. Returns the keyframe's new index.
export function moveKeyframe(doc, edgeId, shapeIndex, property, index, t) {
  const {edge, shape} = needShape(doc, edgeId, shapeIndex);
  const track = needTrack(shape, property);
  checkKeyIndex(track, index);
  return moveKey(track, index, checkTime(edge, t));
}

// Removes keyframe `index`; every property keeps at least one. Returns it.
export function deleteKeyframe(doc, edgeId, shapeIndex, property, index) {
  const {shape} = needShape(doc, edgeId, shapeIndex);
  const track = needTrack(shape, property);
  checkKeyIndex(track, index);
  if (track.length <= 1) fail('A property keeps at least one keyframe');
  return deleteKey(track, index);
}

// Sets the speed curve from keyframe `index` toward the next one: four
// numbers as in CSS cubic-bezier, or null for constant speed.
export function setKeyframeCurve(doc, edgeId, shapeIndex, property, index, curve) {
  const {shape} = needShape(doc, edgeId, shapeIndex);
  const track = needTrack(shape, property);
  checkKeyIndex(track, index);
  return setKeyCurve(track, index, checkCurve(curve));
}

// Parameters ---------------------------------------------------------------------

export function parameterByName(doc, name) {
  return doc.parameters?.find(parameter => parameter.name === name) ?? null;
}

const needParameter = (doc, name) => parameterByName(doc, name) ?? fail(`There is no parameter named ${name}`);

export function checkParameterName(doc, name, except = null) {
  if (!validParameterName(name)) {
    fail(`Parameter names start with a letter or _, continue with letters, digits or _, have at most 64 characters, and are not ${RESERVED_PARAMETER_NAMES.join(', ')}`);
  }
  if (name !== except && parameterByName(doc, name)) fail(`A parameter named ${name} already exists`);
  return name;
}

// The slider range: both ends finite with min < max, or both left out for
// the default range around the parameter's default.
function checkRange(value, min, max) {
  if (min === undefined && max === undefined) return sliderRange(value);
  if (!isNumber(min) || !isNumber(max) || !(min < max)) fail('A parameter slider runs from a smaller to a larger number');
  return {min, max};
}

// Adds a parameter. Without a name it is called param, param_2, ...
// Returns the parameter: {name, default, min, max}.
export function addParameter(doc, {name, default: value = 0, min, max} = {}) {
  if (!isVectorDocument(doc)) fail('Only a vector animation has parameters');
  if (doc.parameters.length >= MAX_PARAMETERS) fail(`An animation can have at most ${MAX_PARAMETERS} parameters`);
  let chosen = name;
  for (let index = 1; chosen === undefined; index++) {
    const candidate = index === 1 ? 'param' : `param_${index}`;
    if (!parameterByName(doc, candidate)) chosen = candidate;
  }
  checkParameterName(doc, chosen);
  if (!isNumber(value)) fail('A parameter default is a finite number');
  const parameter = {name: chosen, default: value, ...checkRange(value, min, max)};
  doc.parameters.push(parameter);
  return parameter;
}

// Changes the default and the slider range; fields left out keep their value.
export function setParameter(doc, name, {default: value, min, max} = {}) {
  const parameter = needParameter(doc, name);
  const next = {default: value ?? parameter.default, min: min ?? parameter.min, max: max ?? parameter.max};
  if (!isNumber(next.default)) fail('A parameter default is a finite number');
  Object.assign(parameter, next, checkRange(next.default, next.min, next.max));
  return parameter;
}

// Renames a parameter and every assignment to it.
export function renameParameter(doc, name, newName) {
  const parameter = needParameter(doc, name);
  checkParameterName(doc, newName, name);
  parameter.name = newName;
  for (const edge of doc.edges) for (const shape of edge.shapes) for (const assignment of shape.assignments) {
    if (assignment.parameter === name) assignment.parameter = newName;
  }
  return parameter;
}

// Removes a parameter and every assignment to it. Returns {parameter,
// assignments}, the number of assignments removed.
export function deleteParameter(doc, name) {
  const parameter = needParameter(doc, name);
  doc.parameters = doc.parameters.filter(other => other !== parameter);
  let assignments = 0;
  for (const edge of doc.edges) for (const shape of edge.shapes) {
    const kept = shape.assignments.filter(assignment => assignment.parameter !== name);
    assignments += shape.assignments.length - kept.length;
    shape.assignments = kept;
  }
  return {parameter, assignments};
}

function findAssignment(shape, property, parameter) {
  return shape.assignments.findIndex(assignment => assignment.property === property && assignment.parameter === parameter);
}

// Adds `factor × parameter` to a number property of a shape. Returns the
// assignment: {property, parameter, factor}.
export function addAssignment(doc, edgeId, shapeIndex, property, parameter, factor = 1) {
  const {shape} = needShape(doc, edgeId, shapeIndex);
  needTrack(shape, property);
  if (isColorTrack(property)) fail('A colour cannot take a parameter');
  needParameter(doc, parameter);
  if (!isNumber(factor)) fail('A factor is a finite number');
  if (findAssignment(shape, property, parameter) >= 0) fail(`${parameter} is already assigned to ${property}`);
  const assignment = {property, parameter, factor};
  shape.assignments.push(assignment);
  return assignment;
}

export function setAssignmentFactor(doc, edgeId, shapeIndex, property, parameter, factor) {
  const {shape} = needShape(doc, edgeId, shapeIndex);
  const index = findAssignment(shape, property, parameter);
  if (index < 0) fail(`${parameter} is not assigned to ${property}`);
  if (!isNumber(factor)) fail('A factor is a finite number');
  shape.assignments[index].factor = factor;
  return shape.assignments[index];
}

export function removeAssignment(doc, edgeId, shapeIndex, property, parameter) {
  const {shape} = needShape(doc, edgeId, shapeIndex);
  const index = findAssignment(shape, property, parameter);
  if (index < 0) fail(`${parameter} is not assigned to ${property}`);
  return shape.assignments.splice(index, 1)[0];
}

// Onion skin across edges (6.5) ------------------------------------------------
//
// Nodes hold no drawing, so the drawings next to an edge's first and last
// step are on other edges of its graph. `before` lists the edges playback
// can arrive at the edge's start node by, `after` the edges it can leave its
// end node by, each with the cels of one drawing layer (the `layer` option or
// the bottom one) in the order they play:
// - an edge ending at the node plays forwards into it;
// - a bidirectional edge starting at the node plays backwards into it, so it
//   arrives with its first step, and it leaves an end node backwards, with
//   its last step first;
// - a loop on the node both arrives and leaves. The edge itself is listed only
//   when it is a loop, where its own last step comes before its first.
// Bidirectional is ignored on loops, as the runtime does (2.1).
//
// Playback never passes from one edge to another that shares the node the
// other way round: two edges that both start at it, or both end at it. Their
// drawings next to the node still show the same pose, so they are listed
// too, marked `shares: 'start'` or `shares: 'end'`, with their cels in the
// order they lie away from the node.
export function neighbourEdges(doc, edgeId, {layer} = {}) {
  const edge = needEdge(doc, edgeId), graph = graphOfEdge(doc, edgeId), before = [], after = [];
  const id = layer ?? defaultLayerId(graph);
  const cels = other => (celsOf(other, id) ?? []).slice();
  for (const other of graph.edges) {
    const apart = !isLoop(other) && other !== edge, backwards = () => cels(other).reverse();
    if (other.to === edge.from) before.push({edge: other.id, reversed: false, cels: cels(other)});
    else if (apart && other.from === edge.from) before.push({edge: other.id, reversed: true, cels: backwards(), ...(other.bidirectional ? {} : {shares: 'start'})});
    if (other.from === edge.to) after.push({edge: other.id, reversed: false, cels: cels(other)});
    else if (apart && other.to === edge.to) after.push({edge: other.id, reversed: true, cels: backwards(), ...(other.bidirectional ? {} : {shares: 'end'})});
  }
  return {before, after};
}

// The onion ghosts around step `index` of an edge: up to `count` previous
// and `count` next cels of one drawing layer (the `layer` option or the
// bottom one), taken where the cel changes, so holds are skipped
// (docs/animation-suite.md 6.2). Past the start of the edge the previous
// ghosts continue with the changes in the last cels of `before` (an entry of
// neighbourEdges, a list of entries, or null for none); past its end the next
// ghosts continue with the first cels of `after`. A neighbour that goes on
// with the cel next to it adds no change there. With several entries every
// one of them gives its cel at each distance. An empty cel gives no ghost.
// Returns [{id, side, distance}], where side is 'previous' or 'next' and
// distance counts from 1; a frame is listed once per side, at its nearest
// distance. With `places` each ghost also names the edge and the step where
// it lies, {edge, step}, so its composite can be shown.
export function onionGhosts(doc, edgeId, index, {count = 1, before = null, after = null, layer, places = false} = {}) {
  const edge = needEdge(doc, edgeId), cels = celsOf(edge, layer ?? defaultLayerId(graphOfEdge(doc, edgeId))) ?? [], ghosts = [];
  const entries = value => value ? [].concat(value) : [];
  // The cels where `list` changes before position `at`, nearest first, each
  // {id, place} with `place(position)` its edge and step.
  const changes = (list, at, place) => {
    const found = [];
    for (let position = at - 1, shown = list[at]; position >= 0; position--) if (list[position] !== shown) { shown = list[position];found.push({id: shown, position, place}); }
    return found;
  };
  const add = (side, own, others) => {
    const seen = new Set();
    for (let distance = 1; distance <= count; distance++) {
      const hits = distance <= own.length ? [own[distance - 1]] : others.map(list => list[distance - 1]);
      for (const hit of hits) {
        if (!hit || hit.id === undefined || hit.id === null || seen.has(hit.id)) continue;
        seen.add(hit.id);
        ghosts.push(places ? {id: hit.id, side, distance, ...hit.place(hit.position)} : {id: hit.id, side, distance});
      }
    }
  };
  const backwards = list => list.slice().reverse(), last = cels.length - 1 - index, n = cels.length;
  // A step of a neighbour entry, counted in the order its cels are listed.
  const of = (entry, at) => ({edge: entry.edge, step: entry.reversed ? entry.cels.length - 1 - at : at});
  add('previous', changes(cels, index, position => ({edge: edgeId, step: position})), entries(before).map(entry =>
    changes([...entry.cels, ...cels], entry.cels.length + index, position => position < entry.cels.length ? of(entry, position) : {edge: edgeId, step: position - entry.cels.length})));
  add('next', changes(backwards(cels), last, position => ({edge: edgeId, step: n - 1 - position})), entries(after).map(entry => {
    const total = n + entry.cels.length;
    return changes(backwards([...cels, ...entry.cels]), entry.cels.length + last, position => {
      const at = total - 1 - position;
      return at < n ? {edge: edgeId, step: at} : of(entry, at - n);
    });
  }));
  return ghosts;
}

// What playback cannot do well in a graph (6.4; `graph` is a graph object,
// by default the main graph), using the machine's own routing table so the
// warning matches what the runtime does:
// - unreachable: for each state, in id order, the states it has no route to.
//   Requesting one of them from there cuts to it without a transition.
// - noLoop: states without a loop. Resting there shows nothing.
export function graphWarnings(doc, graph = doc) {
  const nodes = [...graph.nodes].sort((a, b) => a.id - b.id);
  const built = buildGraph({fps: doc.fps, nodes, edges: graph.edges});
  const unreachable = [];
  nodes.forEach((node, from) => {
    const to = nodes.filter((_, index) => index !== from && distance(built, from, index) === null).map(other => other.id);
    if (to.length) unreachable.push({from: node.id, to});
  });
  const looped = new Set(graph.edges.filter(isLoop).map(edge => edge.from));
  return {unreachable, noLoop: nodes.filter(node => !looped.has(node.id)).map(node => node.id)};
}

// List items from GET /api/animations, grouped in the order of `folders`.
// Folders without items are kept so the list can show where files would go.
export function groupByFolder(items, folders) {
  const groups = folders.map(folder => ({folder, items: []}));
  const byId = new Map(groups.map(group => [group.folder.id, group]));
  for (const item of items) {
    let group = byId.get(item.folder);
    if (!group) {
      group = {folder: {id: item.folder, name: item.library ?? item.folder}, items: []};
      byId.set(item.folder, group);
      groups.push(group);
    }
    group.items.push(item);
  }
  return groups;
}

// The first free name of the form `base`, `base 2`, `base 3` ... that fits
// the 64-character limit. Names compare without case, because the host's
// folders may be on case-insensitive volumes.
export function uniqueName(base, taken) {
  const used = new Set([...taken].map(name => name.toLowerCase()));
  for (let index = 1; ; index++) {
    const suffix = index === 1 ? '' : ' ' + index;
    const name = base.slice(0, 64 - suffix.length).trimEnd() + suffix;
    if (!used.has(name.toLowerCase())) return name;
  }
}
