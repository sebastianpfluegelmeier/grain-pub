// Composites for the editor (docs/animation-suite.md 6.3, 6.10, S12 and
// S14): the exact composite of one step of an edge as the stage, the onion,
// thumbnails and Duplicate as flattened show it. The entries come from S12
// in anim-layers.js (edgeEntries) and the pixels from S8 in anim-compose.js
// (compositeEntries), so the editor never repeats the rules of section 4.
// What only the stage shows (the active layer at full strength, the other
// layers through the light table, guides at 50 % and layers whose eye is
// off left out) is drawn by putting each layer's own entries in a group,
// never by changing how a layer is drawn.
//
// A request is {graph, edge, step, parameters, pending, view}: `graph` the
// graph id (0, the main graph, by default), `edge` and `step` the edge id
// and the shown step, `parameters` the graph's parameter values by name
// (absent ones take their defaults, S3), `pending` a cel being painted
// {edge, layer, step, id} that is shown in place of the empty one (6.3),
// and `view` null for the exact composite or the stage's view {active,
// others, guides, hidden}: the active layer's id, LIGHT_TABLE's choice for
// the other layers, whether guides show, and the ids of layers whose eye is
// off. Surfaces are those of anim-paint.js: {format, width, height, data}.

import {edgeEntries, simulateEdge} from './anim-layers.js';
import {compositeEntries} from './anim-compose.js';
import {FORMAT_BYTES, MAX_FRAMES, MAX_PIXEL_BYTES, drawingLayer, v1MetadataFits} from './anim-format.js';

export const COMPOSITE_BUDGET = 64 * 1024 * 1024;
// The light table (6.3): the layers other than the active one are shown,
// faded to FADED_OPACITY, or hidden. Guides show at GUIDE_OPACITY.
export const LIGHT_TABLE = Object.freeze(['shown', 'faded', 'hidden']);
export const FADED_OPACITY = 0.35;
export const GUIDE_OPACITY = 0.5;
// Requests, and entries in all, whose entry lists one document version
// keeps; more start the memo again.
const MEMO_LIMIT = 4096;
const MEMO_ENTRIES = 1 << 18;

const fail = message => { throw new Error(message); };
const graphOf = (doc, id) => id === 0 ? doc : (doc.graphs ?? []).find(graph => graph.id === id) ?? null;
const opacityByte = opacity => Math.floor(Math.min(1, Math.max(0, opacity)) * 255 + 0.5);

// A view of `doc` with graph `id` replaced by make(graph). Nothing is
// copied deeply; the view is read only.
function withGraph(doc, id, make) {
  if (id === 0) return make(doc);
  return {...doc, graphs: doc.graphs.map(graph => graph.id === id ? make(graph) : graph)};
}

// The document as a stroke on a pending cel shows it: that cel holds the
// pending drawing.
export function withPending(doc, pending) {
  if (!pending) return doc;
  const graph = [doc, ...(doc.graphs ?? [])].find(candidate => candidate.edges.some(edge => edge.id === pending.edge));
  if (!graph) return doc;
  return withGraph(doc, graph === doc ? 0 : graph.id, source => ({...source, edges: source.edges.map(edge => {
    if (edge.id !== pending.edge) return edge;
    const entry = edge.content.find(candidate => candidate.layer === pending.layer);
    const cels = (entry?.cels ?? Array(edge.steps).fill(null)).slice();
    cels[pending.step] = pending.id;
    const next = entry ? {...entry, cels} : {layer: pending.layer, hidden: false, tracks: {}, cels};
    return {...edge, content: entry ? edge.content.map(candidate => candidate === entry ? next : candidate) : [...edge.content, next]};
  })}));
}

// A view in which only layer `id` of graph `graphId` is drawn: S7 visits no
// guide layer, so every other layer becomes one and this one stops being
// one. Parents still place their children (S7), and a copy still draws its
// source, which it reaches without the visit.
function isolated(doc, graphId, id) {
  return withGraph(doc, graphId, graph => ({...graph, layers: graph.layers.map(layer => {
    if (layer.id === id) return layer.guide ? {...layer, guide: false} : layer;
    return layer.guide ? layer : {...layer, guide: true};
  })}));
}

// The entries of a request (see the top of this file). `simulation` is
// simulateEdge's for the edge and parameters, worked out when not given.
// The layers' entries are drawn one after another, so the stage's view
// keeps the exact composite's order and only puts layers in groups.
export function stepEntries(doc, {graph = 0, edge, step, parameters = {}, pending = null, view = null}, simulation) {
  const source = withPending(doc, pending), sim = simulation ?? simulateEdge(doc, graph, edge, parameters);
  const layers = graphOf(doc, graph)?.layers ?? [];
  const {active = null, others = 'shown', guides = true, hidden = []} = view ?? {};
  if (!view || (others === 'shown' && !hidden.length && !(guides && layers.some(layer => layer.guide)))) {
    return edgeEntries(source, graph, edge, step, parameters, sim);
  }
  if (!LIGHT_TABLE.includes(others)) fail('The other layers are shown, faded or hidden');
  const out = [];
  for (const layer of layers) {
    if (hidden.includes(layer.id)) continue;
    let opacity = layer.id === active ? 1 : others === 'hidden' ? 0 : others === 'faded' ? FADED_OPACITY : 1;
    if (layer.guide && layer.id !== active) opacity = guides ? opacity * GUIDE_OPACITY : 0;
    const op8 = opacityByte(opacity);
    if (op8 === 0) continue;
    const entries = edgeEntries(isolated(source, graph, layer.id), graph, edge, step, parameters, sim);
    if (!entries.length) continue;
    if (op8 === 255) out.push(...entries);
    else out.push(['group', op8, entries]);
  }
  return out;
}

// The pool drawings an entry list draws, inside groups too.
export function drawingsOf(entries, found = new Set()) {
  for (const entry of entries) {
    if (entry[0] === 'item') found.add(entry[1]);
    else drawingsOf(entry[2], found);
  }
  return found;
}

// S8: a new surface with the entries drawn over the document's drawings. A
// drawing missing from `doc.pixels` draws nothing.
export function compositeOf(doc, entries) {
  let blank = null;
  const drawing = id => doc.pixels.get(id) ?? (blank ??= new Uint8Array(doc.width * doc.height * FORMAT_BYTES[doc.format]));
  return compositeEntries(doc.format, doc.width, doc.height, entries, drawing);
}

// The composite of a request, without a cache.
export function stepComposite(doc, request) {
  return compositeOf(doc, stepEntries(doc, request));
}

// A key for parameter values: names in order, and the sign of zero kept.
function parametersKey(parameters) {
  const pairs = parameters instanceof Map ? [...parameters] : Object.entries(parameters ?? {});
  return pairs.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([name, value]) => `${name}=${Object.is(value, -0) ? '-0' : value}`).join('&');
}

function requestKey({graph = 0, edge, step, parameters, pending = null, view = null}) {
  const pend = pending ? `${pending.edge}:${pending.layer}:${pending.step}:${pending.id}` : '';
  const shown = view ? JSON.stringify([view.active ?? null, view.others ?? 'shown', view.guides ?? true, [...(view.hidden ?? [])].sort((a, b) => a - b)]) : '';
  return `${graph}|${edge}|${step}|${parametersKey(parameters)}|${pend}|${shown}`;
}

// A composite cache for one open document (M6), within `budget` bytes.
//
// Requests are keyed by graph, edge, step, parameters, the pending cel and
// the view under a document `version` that the caller changes with every
// edit of the metadata; each gives its entries, kept until the version
// changes. Composites are keyed by those entries, compared in full as the
// Rust runtime's cache keys them (S13), and the paint version of each
// drawing they draw: its pixel array and how often painted(ids) named it.
// So a metadata edit that leaves a step's entries alone keeps its
// composite, an undo that puts other pixels back misses, and painted(ids),
// called whenever pixels of drawings change in place (a stroke as the
// pointer moves), drops exactly the composites that draw them. A composite
// is charged its pixel bytes and its key's (two bytes a character); before
// one is added the least recently used go until it fits, and the newest
// always stays. Without a version nothing is memoised but the composites.
//
// Surfaces and entry lists it returns are shared: never change them.
export function createCompositeCache({budget = COMPOSITE_BUDGET} = {}) {
  let owner = null, version, bytes = 0, memoEntries = 0;
  const memo = new Map(), simulations = new Map(), store = new Map(), users = new Map(), paint = new Map();
  let arrays = new WeakMap(), nextArray = 1;
  const stats = {hits: 0, misses: 0};

  function drop(key) {
    const item = store.get(key);
    store.delete(key);
    bytes -= item.bytes;
    for (const id of item.drawings) users.get(id)?.delete(key);
  }
  function forget() {
    memo.clear();simulations.clear();
    memoEntries = 0;
  }
  function clear() {
    forget();store.clear();users.clear();paint.clear();
    arrays = new WeakMap();
    bytes = 0;
  }
  // The cache belongs to one document at a time: drawing ids of another
  // document mean other drawings.
  function hold(doc, at) {
    if (doc !== owner) { clear();owner = doc; }
    if (at === undefined || at !== version) { forget();version = at; }
  }
  // The paint version of a drawing: its pixel array, numbered as first
  // seen, and its count of painted() calls. A missing drawing is 0.
  function paintVersion(doc, id) {
    const data = doc.pixels.get(id);
    if (!data) return '0';
    let number = arrays.get(data);
    if (!number) { number = nextArray++;arrays.set(data, number); }
    return `${number}.${paint.get(id) ?? 0}`;
  }
  // A request's entries, with the text and the drawings its composite key
  // is made of, memoised under the version.
  function lookup(doc, request, at) {
    hold(doc, at);
    const key = requestKey(request);
    let found = memo.get(key);
    if (!found) {
      const {graph = 0, edge, parameters = {}} = request, simKey = `${graph}|${edge}|${parametersKey(parameters)}`;
      let simulation = simulations.get(simKey);
      if (!simulation) { simulation = simulateEdge(doc, graph, edge, parameters);simulations.set(simKey, simulation); }
      const list = stepEntries(doc, request, simulation), count = entryCount(list);
      found = {list, text: `${doc.format} ${doc.width}x${doc.height}|${JSON.stringify(list)}`, drawings: [...drawingsOf(list)].sort((a, b) => a - b)};
      if (memo.size >= MEMO_LIMIT || memoEntries + count > MEMO_ENTRIES) forget();
      memo.set(key, found);
      memoEntries += count;
    }
    return found;
  }
  function entries(doc, request, at) {
    return lookup(doc, request, at).list;
  }
  function composite(doc, request, at) {
    const {list, text, drawings} = lookup(doc, request, at);
    const key = `${text}|${drawings.map(id => `${id}:${paintVersion(doc, id)}`).join(',')}`;
    const found = store.get(key);
    if (found) {
      stats.hits++;
      store.delete(key);store.set(key, found);
      return found.surface;
    }
    stats.misses++;
    const surface = compositeOf(doc, list), cost = surface.data.byteLength + 2 * key.length;
    while (store.size && bytes + cost > budget) drop(store.keys().next().value);
    store.set(key, {surface, drawings, bytes: cost});
    bytes += cost;
    for (const id of drawings) {
      if (!users.has(id)) users.set(id, new Set());
      users.get(id).add(key);
    }
    return surface;
  }
  function painted(ids) {
    for (const id of ids) {
      paint.set(id, (paint.get(id) ?? 0) + 1);
      for (const key of [...(users.get(id) ?? [])]) drop(key);
      users.delete(id);
    }
  }
  return {
    // The entries of a request under document version `at`.
    entries,
    // The composite of a request under document version `at`.
    composite,
    painted,
    clear() { clear();owner = null;version = undefined; },
    get budget() { return budget; },
    get bytes() { return bytes; },
    get size() { return store.size; },
    // Lookups of composites so far, {hits, misses}.
    get stats() { return {...stats}; },
  };
}

// Entries in a list, those inside groups too.
function entryCount(entries) {
  let count = 0;
  for (const entry of entries) count += entry[0] === 'item' ? 1 : 1 + entryCount(entry[2]);
  return count;
}

// FNV-1a over bytes, to find composites that may be equal.
function checksum(data) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < data.length; index++) hash = Math.imul(hash ^ data[index], 0x01000193);
  return hash >>> 0;
}
const sameBytes = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);

// Duplicate as flattened (6.10): a new format 1 document in which every
// step of every main edge shows its S12 composite at the main graph's
// default parameters. Equal composites share one drawing, numbered in pool
// order; a step that shows nothing gets a blank drawing, as format 1 has no
// empty cels. Edge names, layers, keys, subgraphs and parameters do not
// carry over. Refused when the drawings would exceed the pool (4096
// drawings or 32 MiB) or the edges 1 MiB of format 1 metadata.
export function flatten(doc) {
  if (doc.format === 'vector') fail('A vector animation is drawn by the program that plays it, so it has nothing to flatten');
  const size = doc.width * doc.height * FORMAT_BYTES[doc.format];
  const pixels = new Map(), byEntries = new Map(), byChecksum = new Map();
  const keep = data => {
    const sum = checksum(data), bucket = byChecksum.get(sum) ?? [];
    const same = bucket.find(id => sameBytes(pixels.get(id), data));
    if (same !== undefined) return same;
    const id = pixels.size;
    if (id + 1 > MAX_FRAMES) fail(`The flattened copy would hold more than ${MAX_FRAMES} drawings, the most an animation holds`);
    if ((id + 1) * size > MAX_PIXEL_BYTES) fail('The drawings of the flattened copy would exceed 32 MiB, the most an animation holds');
    pixels.set(id, data);
    bucket.push(id);
    byChecksum.set(sum, bucket);
    return id;
  };
  const edges = doc.edges.map(edge => {
    const simulation = simulateEdge(doc, 0, edge.id, {}), cels = [];
    for (let step = 0; step < edge.steps; step++) {
      const entries = edgeEntries(doc, 0, edge.id, step, {}, simulation), key = JSON.stringify(entries);
      let id = byEntries.get(key);
      if (id === undefined) {
        id = keep(compositeOf(doc, entries).data);
        byEntries.set(key, id);
      }
      cels.push(id);
    }
    return {id: edge.id, name: '', from: edge.from, to: edge.to, bidirectional: edge.bidirectional, cancelable: edge.cancelable,
      steps: edge.steps, content: [{layer: 0, hidden: false, tracks: {}, cels}]};
  });
  const flat = {format: doc.format, width: doc.width, height: doc.height, fps: doc.fps, parameters: [], layers: [drawingLayer(0)],
    nodes: doc.nodes.map(({id, name, x, y}) => ({id, name, x, y})), edges, graphs: [],
    nextNodeId: doc.nextNodeId, nextEdgeId: doc.nextEdgeId, nextLayerId: 1, nextGraphId: 1, palette: [...(doc.palette ?? [])], pixels};
  if (!v1MetadataFits(flat)) fail('The flattened copy would exceed 1 MiB of metadata, the most a format 1 file holds');
  return flat;
}
