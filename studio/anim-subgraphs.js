// Combining animations (docs/animation-suite.md 6.6, the first part of M8):
// pure functions on the layer document of anim-model.js, without a DOM.
//
// Insert animation copies another animation into this one as subgraphs and
// adds a clip layer that plays its main graph. Make subgraph moves a drawing
// layer, with its content on every edge of its graph, into a new subgraph
// and puts a clip layer that plays it in its place, so every step looks the
// same. A clip layer plays one edge of its subgraph on each edge of its own
// graph, looped from the first step (setClipEdge); its generator lets it
// follow when that edge gets longer or shorter (anim-cels.js), and the clip
// settings change how it plays (setClipTiming). The subgraph list renames,
// duplicates, deletes and makes subgraphs.
//
// The edits return {label, edges, frames, change} like those of
// anim-cels.js, and are checked against the limits of 3.10 once applied
// (documentEdit), so a recorded document always encodes.

import {MAX_FRAMES, MAX_PIXEL_BYTES, poolOrder, validNodeName, drawingLayer} from './anim-format.js';
import {graphById, allGraphs, edgeById, layerById, layerLabel, contentOf, nodeById, nodeLabel, isLoop, isVectorDocument, newFrameId,
  blankFrame, poolSize, framePixels, MAX_EDGE_ID} from './anim-model.js';
import {documentEdit, drawingUses, nameLayers, CLIP_MODES, generatedCel} from './anim-cels.js';

const fail = message => { throw new Error(message); };
const MAX_GRAPH_ID = 65535;
const MAX_LAYER_ID = 65535;

// The generator of a clip row that loops its content edge over the whole
// parent edge of `steps` steps (6.6).
export const loopGenerator = steps => ({start: 0, mode: 'loop', rate: 1, from: 0, to: steps - 1});
const loopCels = (steps, M) => Array.from({length: steps}, (_, step) => step % M);

// The edge a new clip of `graph` plays: its first loop, else its first edge.
export function defaultClipEdge(graph) {
  return graph?.edges.find(isLoop) ?? graph?.edges[0] ?? null;
}

// An edge as the clip picker names it: its name, else "<state> loop" or
// "<from> → <to>".
export function clipEdgeLabel(graph, edge) {
  const node = id => nodeLabel(nodeById(graph, id)) || '#' + id;
  return edge.name || (isLoop(edge) ? `${node(edge.from)} loop` : `${node(edge.from)} → ${node(edge.to)}`);
}

// The layers that show subgraph `id` as clips, as "main: layer walk".
export function clipUses(doc, id) {
  const uses = [];
  for (const graph of allGraphs(doc)) {
    for (const layer of graph.layers ?? []) {
      if (layer.kind === 'clip' && layer.graph === id) uses.push(`${graph === doc ? 'main' : graph.name}: layer ${layerLabel(graph, layer)}`);
    }
  }
  return uses;
}

// Where a layer is, as the use lists write it: "main: layer walk".
const placeOf = (doc, graph, layer) => `${graph === doc ? 'main' : graph.name}: layer ${layerLabel(graph, layer)}`;

// The ids of the graphs a clip of graph `id` shows: `id` and those its clip
// layers show, through clip layers only (R4).
export function clipReach(doc, id) {
  const seen = new Set(), todo = [id];
  while (todo.length) {
    const next = todo.pop();
    if (seen.has(next)) continue;
    seen.add(next);
    for (const layer of graphById(doc, next)?.layers ?? []) if (layer.kind === 'clip') todo.push(layer.graph);
  }
  return seen;
}

// The clip layers that show graph `id`, directly or through other clips, as
// "main: layer walk" (R4): a live layer added to `id` would be inside them.
export function clipShows(doc, id) {
  const uses = [];
  for (const graph of allGraphs(doc)) {
    for (const layer of graph.layers ?? []) if (layer.kind === 'clip' && clipReach(doc, layer.graph).has(id)) uses.push(placeOf(doc, graph, layer));
  }
  return uses;
}

// R4's refusal (6.6) for a live layer in graph `id`, which `uses` show as a clip.
export function liveInClipMessage(doc, id, uses) {
  const name = id === 0 ? 'The main graph' : graphById(doc, id)?.name ?? 'This graph';
  return `${name} is shown as a clip in ${uses.join(', ')}. A clip shows the same pixels for a step every time, so it cannot contain live subgraphs.`;
}

// What makes a clip of the document unplayable, in the user's words, or
// null: its subgraph or the edge it plays is gone, a cel is past that
// edge's end, or it would show a live layer (R4). The session checks every
// edit with it, so deleting a state or an edge a clip plays is refused, and
// so is a live layer where a clip shows it.
export function clipFault(doc) {
  if (isVectorDocument(doc)) return null;
  for (const graph of allGraphs(doc)) {
    for (const layer of graph.layers ?? []) {
      if (layer.kind !== 'clip') continue;
      const child = graphById(doc, layer.graph), where = placeOf(doc, graph, layer);
      if (!child) return `The subgraph of ${where} is gone`;
      for (const id of clipReach(doc, layer.graph)) {
        if ((graphById(doc, id)?.layers ?? []).some(other => other.kind === 'live')) return liveInClipMessage(doc, id, [where]);
      }
      for (const edge of graph.edges) {
        const entry = contentOf(edge, layer.id);
        if (!entry) continue;
        const played = child.edges.find(other => other.id === entry.edge);
        if (!played) return `${where} plays an edge of ${child.name} that this would remove; choose another edge for the clip first`;
        if (entry.cels.some(cel => cel !== null && cel >= played.steps)) return `${where} plays steps past the end of ${child.name} › ${clipEdgeLabel(child, played)}`;
      }
    }
  }
  return null;
}

// A subgraph name from `name` that follows the node-name rule and no other
// graph has.
function graphName(doc, name, taken = new Set()) {
  const base = String(name).replace(/[^A-Za-z0-9 _-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 56).trim() || 'clip';
  const used = new Set([...(doc.graphs ?? []).map(graph => graph.name), ...taken]);
  let candidate = base;
  for (let n = 2; used.has(candidate); n++) candidate = `${base} ${n}`;
  if (!validNodeName(candidate)) fail('The subgraph needs a name of letters, digits, spaces, _ or -');
  return candidate;
}

function nextGraphId(doc) {
  return Math.max(doc.nextGraphId ?? 1, 1, ...(doc.graphs ?? []).map(graph => graph.id + 1));
}

function nextLayerId(graph) {
  const id = Math.max(graph.nextLayerId ?? 0, ...graph.layers.map(layer => layer.id + 1));
  if (id > MAX_LAYER_ID) fail('This graph has used all 65536 layer ids; duplicate the file to start numbering again');
  return id;
}

function needGraph(doc, id) {
  if (isVectorDocument(doc)) fail('A vector animation has no layers to combine');
  return graphById(doc, id) ?? fail(`Graph ${id} does not exist`);
}

// The kinds of layer Make subgraph takes: a clip stays a clip inside.
const MAKES_SUBGRAPH = ['drawing', 'clip'];
const clipLayer = (id, name, graph) => ({id, name, kind: 'clip', guide: false, pivot: null, parent: null, values: {}, assignments: [], graph});
const clipContent = (layer, edge, played) => ({layer, hidden: false, tracks: {}, cels: loopCels(edge.steps, played.steps), edge: played.id,
  generator: loopGenerator(edge.steps)});

// Insert animation (6.6, Import animation as subgraph): `other`, a decoded
// pixel document of the same format and size (its name `name`), goes into
// this one. Its main graph becomes a subgraph named after it and its
// subgraphs follow, with new graph and edge ids; its drawings are copied in
// with new ids. A clip layer named like it goes into graph `graph` at `at`
// (default: on top) and plays the new subgraph's first loop on every edge of
// that graph; its main parameters become the subgraph's (6.6). Refused for
// another format or size, for live layers (R4), and past the limits of 3.10.
// Returns {layer, index, graph}: the clip layer and the new subgraph's id.
export function insertAnimation(doc, other, {graph: graphId = 0, at, name = 'clip', origin = null} = {}) {
  return documentEdit(doc, 'Insert animation', d => {
    const graph = needGraph(d, graphId);
    if (isVectorDocument(other)) fail(`${name} is a vector animation; only pixel animations can be combined`);
    if (other.format !== d.format) fail(`${name} is a ${other.format} animation and this one is ${d.format}; only the same kind can be combined`);
    if (other.width !== d.width || other.height !== d.height) {
      fail(`${name} is ${other.width} × ${other.height} and this animation is ${d.width} × ${d.height}; resize one of them (Resize canvas…) to combine them`);
    }
    const sources = [other, ...(other.graphs ?? [])];
    if (sources.some(source => source.layers.some(layer => layer.kind === 'live'))) fail(`${name} uses live layers, which a clip cannot show`);
    if (!other.edges.length) fail(`${name} has no edges yet, so there is nothing to play`);
    const index = at ?? graph.layers.length;
    if (!Number.isInteger(index) || index < 0 || index > graph.layers.length) fail(`A layer goes in at 0 to ${graph.layers.length}`);
    if (!graph.edges.length) fail('Add an edge to this graph first: the clip plays on its edges');

    // New ids for the graphs, the edges (file-wide) and the drawings.
    let graphs = nextGraphId(d), edges = d.nextEdgeId, frames = newFrameId(d);
    const graphIds = new Map(sources.map(source => [source === other ? 0 : source.id, graphs++]));
    if (graphs - 1 > MAX_GRAPH_ID) fail('This animation has used all subgraph ids; duplicate the file to start numbering again');
    const edgeIds = new Map(sources.flatMap(source => source.edges).map(edge => [edge.id, edges++]));
    if (edges - 1 > MAX_EDGE_ID) fail('This animation has used all edge ids; duplicate the file to start numbering again');
    const pool = poolOrder(other);
    if (pool.length > MAX_FRAMES) fail(`An animation can hold at most ${MAX_FRAMES} drawings`);
    const frameIds = new Map(pool.map(id => [id, frames++]));
    const taken = new Set(), main = graphName(d, name, taken);
    taken.add(main);
    const names = new Map(sources.map(source => {
      const chosen = source === other ? main : graphName(d, `${main} ${source.name}`, taken);
      taken.add(chosen);
      return [source, chosen];
    }));

    const copies = sources.map(source => {
      const layers = new Map(source.layers.map(layer => [layer.id, layer]));
      return {
        id: graphIds.get(source === other ? 0 : source.id), name: names.get(source), parameters: structuredClone(source.parameters ?? []),
        layers: source.layers.map(layer => {
          const copy = structuredClone(layer);
          if (layer.kind === 'clip') copy.graph = graphIds.get(layer.graph);
          return copy;
        }),
        nodes: source.nodes.map(({id, name: nodeName, x, y}) => ({id, name: nodeName, x, y})),
        edges: source.edges.map(edge => ({...structuredClone(edge), id: edgeIds.get(edge.id), content: edge.content.map(entry => {
          const copy = structuredClone(entry), kind = layers.get(entry.layer)?.kind;
          if (kind === 'drawing') copy.cels = entry.cels.map(cel => cel === null ? null : frameIds.get(cel) ?? null);
          if (kind === 'clip') copy.edge = edgeIds.get(entry.edge);
          return copy;
        })})),
        nextNodeId: Math.max(source.nextNodeId ?? 0, ...source.nodes.map(node => node.id + 1)),
        nextLayerId: Math.max(source.nextLayerId ?? 0, ...source.layers.map(layer => layer.id + 1)),
        origin: source === other && origin
          ? {folder: origin.folder, path: origin.path, revision: String(origin.revision ?? ''), edges: [...edgeIds], graphs: [...graphIds]} : null,
      };
    });
    const child = copies[0], played = defaultClipEdge(child), id = nextLayerId(graph);
    return {edges: null, frames: [...frameIds.values()], status: other.fps === d.fps ? null
      : `${name} was drawn at ${other.fps} drawings per second; it plays at ${d.fps} here`, apply: () => {
      for (const [from, to] of frameIds) d.pixels.set(to, other.pixels.get(from).slice());
      d.graphs = [...(d.graphs ?? []), ...copies];
      d.nextGraphId = graphs;
      d.nextEdgeId = edges;
      graph.layers.splice(index, 0, clipLayer(id, main, child.id));
      graph.nextLayerId = id + 1;
      nameLayers(graph);
      for (const edge of graph.edges) edge.content.push(clipContent(id, edge, played));
      return {layer: id, index, graph: child.id};
    }};
  });
}

// Make subgraph (6.6) for one drawing or clip layer, or several next to each
// other (`layerId` a list): a new subgraph gets the layers, the states their
// content's edges join and, for each edge of the graph where one of them
// shows something, an edge with the same ends, flags, steps and that content
// (cels, keys and hidden). A clip layer takes the layers' place and their
// common parent outside them and plays each of those edges step for step,
// so every step looks the same; the layers themselves go. A parent among
// the layers stays their parent inside. Refused for other kinds of layers
// and guides, layers that are not next to each other or have different
// parents outside, a layer that is a parent or is copied outside them, and
// layers without content. Returns {layer, index, graph}.
export function makeSubgraph(doc, graphId, layerId) {
  const ids = [...new Set([].concat(layerId))];
  return documentEdit(doc, 'Make subgraph', d => {
    const graph = needGraph(d, graphId);
    const chosen = ids.map(id => layerById(graph, id) ?? fail(`Layer ${id} does not exist`)).sort((a, b) => graph.layers.indexOf(a) - graph.layers.indexOf(b));
    const inside = new Set(chosen.map(layer => layer.id)), many = chosen.length > 1;
    const label = many ? `${chosen.length} layers` : layerLabel(graph, chosen[0]), names = list => list.map(other => layerLabel(graph, other)).join(', ');
    if (!chosen.length) fail('Select a layer first');
    if (chosen.some(layer => layer.kind === 'live')) fail('Live subgraphs cannot go into a clip.');
    if (chosen.some(layer => !MAKES_SUBGRAPH.includes(layer.kind) || layer.guide)) {
      fail(many ? 'Make subgraph works on drawing and clip layers that are not guides' : 'Make subgraph works on a drawing or clip layer that is not a guide');
    }
    const index = graph.layers.indexOf(chosen[0]);
    if (chosen.some((layer, at) => graph.layers.indexOf(layer) !== index + at)) fail('Make subgraph works on layers next to each other; move them together first');
    const children = graph.layers.filter(other => !inside.has(other.id) && inside.has(other.parent));
    if (children.length) fail(`${many ? 'These layers are' : `${label} is`} the parent of ${names(children)}; give ${children.length > 1 ? 'them' : 'it'} another parent first`);
    const copies = graph.layers.filter(other => !inside.has(other.id) && other.kind === 'copy' && inside.has(other.source));
    if (copies.length) fail(`${many ? 'These layers are' : `${label} is`} copied by ${names(copies)}; delete ${copies.length > 1 ? 'those layers' : 'that layer'} first`);
    const outer = [...new Set(chosen.filter(layer => !inside.has(layer.parent)).map(layer => layer.parent ?? null))];
    if (outer.length > 1) fail('These layers have different parents outside them; give them the same parent first');
    const shown = graph.edges.filter(edge => chosen.some(layer => contentOf(edge, layer.id)));
    if (!shown.length) fail(`${many ? 'These layers show' : `${label} shows`} nothing on any edge yet, so there is nothing to put in a subgraph`);
    const id = nextGraphId(d);
    if (id > MAX_GRAPH_ID) fail('This animation has used all subgraph ids; duplicate the file to start numbering again');
    if (d.nextEdgeId + shown.length - 1 > MAX_EDGE_ID) fail('This animation has used all edge ids; duplicate the file to start numbering again');
    const top = chosen.at(-1), name = graphName(d, layerLabel(graph, top)), nodes = new Set(shown.flatMap(edge => [edge.from, edge.to]));
    const edgeIds = new Map(shown.map((edge, at) => [edge.id, d.nextEdgeId + at]));
    const sub = {
      id, name, parameters: [],
      layers: chosen.map(layer => ({...structuredClone(layer), parent: inside.has(layer.parent) ? layer.parent : null})),
      nodes: graph.nodes.filter(node => nodes.has(node.id)).map(({id: node, name: nodeName, x, y}) => ({id: node, name: nodeName, x, y})),
      edges: shown.map(edge => ({id: edgeIds.get(edge.id), name: edge.name, from: edge.from, to: edge.to, bidirectional: edge.bidirectional,
        cancelable: edge.cancelable, steps: edge.steps, content: chosen.filter(layer => contentOf(edge, layer.id)).map(layer => structuredClone(contentOf(edge, layer.id)))})),
      nextNodeId: Math.max(0, ...[...nodes].map(node => node + 1)), nextLayerId: Math.max(...chosen.map(layer => layer.id)) + 1, origin: null,
    };
    const clip = {...clipLayer(nextLayerId(graph), top.name || name, id), parent: outer[0]};
    return {edges: null, apply: () => {
      d.graphs = [...(d.graphs ?? []), sub];
      d.nextGraphId = id + 1;
      d.nextEdgeId += shown.length;
      graph.layers.splice(index, chosen.length, clip);
      graph.nextLayerId = clip.id + 1;
      nameLayers(graph);
      for (const edge of shown) {
        const at = edge.content.findIndex(entry => inside.has(entry.layer));
        edge.content = edge.content.filter(entry => !inside.has(entry.layer));
        edge.content.splice(at, 0, {layer: clip.id, hidden: false, tracks: {}, cels: Array.from({length: edge.steps}, (_, step) => step),
          edge: edgeIds.get(edge.id), generator: loopGenerator(edge.steps)});
      }
      return {layer: clip.id, index, graph: id};
    }};
  });
}

// Which edge of its subgraph clip layer `layerId` plays on edge `edgeId`,
// looped from its first step; null shows nothing there and keeps the keys.
// Scoped to the one edge.
export function setClipEdge(doc, edgeId, layerId, childEdgeId) {
  return documentEdit(doc, 'Clip plays', d => {
    const edge = edgeById(d, edgeId) ?? fail(`Edge ${edgeId} does not exist`), graph = allGraphs(d).find(other => other.edges.includes(edge));
    const layer = layerById(graph, layerId);
    if (layer?.kind !== 'clip') fail('Only a clip layer plays a subgraph');
    const child = graphById(d, layer.graph) ?? fail(`The subgraph of ${layerLabel(graph, layer)} is gone`);
    const played = childEdgeId === null ? null : child.edges.find(other => other.id === childEdgeId) ?? fail(`${child.name} has no edge ${childEdgeId}`);
    const entry = contentOf(edge, layer.id);
    if (!played && !entry) fail(`${layerLabel(graph, layer)} shows nothing on this edge already`);
    return {edges: [edge.id], apply: () => {
      const target = contentOf(edge, layer.id, 'clip');
      if (played) Object.assign(target, {cels: loopCels(edge.steps, played.steps), edge: played.id, generator: loopGenerator(edge.steps)});
      else Object.assign(target, {cels: Array(edge.steps).fill(null), generator: null});
      return {layer: layer.id, edge: target.edge};
    }};
  });
}

// The clip layer of graph `graphId` that the stage enters (6.6): the
// subgraph it shows, the edge it plays on `edgeId` (else the subgraph's
// first loop) and the step it shows at `step` there. null for a layer that
// is not a clip.
export function clipTarget(doc, graphId, layerId, edgeId, step) {
  const graph = graphById(doc, graphId), layer = graph && layerById(graph, layerId);
  if (layer?.kind !== 'clip') return null;
  const child = graphById(doc, layer.graph);
  if (!child) return null;
  const entry = edgeId === null ? null : contentOf(edgeById(doc, edgeId) ?? {content: []}, layer.id);
  const played = child.edges.find(other => other.id === entry?.edge) ?? defaultClipEdge(child);
  const cel = entry?.cels?.[step];
  return {graph: child.id, edge: played?.id ?? null, step: played && Number.isInteger(cel) && cel < played.steps ? cel : 0};
}


// Clip settings ---------------------------------------------------------------

// The clip settings (6.6): Mode, Rate from 0.25 to 4 and the child step it
// starts at.
export const CLIP_MODE_NAMES = Object.freeze({loop: 'Loop', once: 'Once then empty', hold: 'Once then hold', 'ping-pong': 'Ping-pong'});
export const CLIP_RATE = Object.freeze({min: 0.25, max: 4, step: 0.25});

// The entry of clip layer `layerId` on edge `edgeId` with its graph, layer,
// subgraph and the edge of it that it plays, or a refusal.
function clipEntry(d, edgeId, layerId) {
  const edge = edgeById(d, edgeId) ?? fail(`Edge ${edgeId} does not exist`), graph = allGraphs(d).find(other => other.edges.includes(edge));
  const layer = layerById(graph, layerId);
  if (layer?.kind !== 'clip') fail('Only a clip layer plays a subgraph');
  const child = graphById(d, layer.graph) ?? fail(`The subgraph of ${layerLabel(graph, layer)} is gone`);
  const entry = contentOf(edge, layer.id), played = entry && child.edges.find(other => other.id === entry.edge);
  if (!played || (!CLIP_MODES.includes(entry.generator?.mode) && !entry.cels.some(cel => cel !== null))) {
    fail(`${layerLabel(graph, layer)} plays nothing on this edge; choose what it plays first`);
  }
  return {edge, graph, layer, child, entry, played};
}

// How clip layer `layerId` plays on edge `edgeId`: {start, mode, rate, from,
// to} of its generator, or a loop from the first step over the whole edge
// for a clip another tool wrote; null where it plays nothing.
export function clipTiming(doc, edgeId, layerId) {
  try {
    const {edge, entry} = clipEntry(doc, edgeId, layerId);
    return CLIP_MODES.includes(entry.generator?.mode) ? {...entry.generator} : loopGenerator(edge.steps);
  } catch { return null; }
}

// What the clip row says about a timing other than a loop from the first
// step at its own speed, as "once · ×2 · from 3", or ''.
export function clipTimingLabel(timing) {
  if (!timing) return '';
  const parts = [];
  if (timing.mode !== 'loop') parts.push({once: 'once', hold: 'once, hold', 'ping-pong': 'ping-pong'}[timing.mode] ?? timing.mode);
  if (timing.rate !== 1) parts.push(`×${timing.rate}`);
  if (timing.start !== 0) parts.push(`from ${timing.start + 1}`);
  return parts.join(' · ');
}

// Clip settings… (6.6, Retime clip): how clip layer `layerId` plays on edge
// `edgeId`. `mode` is loop, once (then empty), hold (once, then the last
// step) or ping-pong, `rate` the child steps per step (0.25 to 4) and
// `start` the child step it starts at; each one left out stays. Its cels
// over the steps its generator covers are made again (generatedCel), and the
// generator is kept, so the clip still follows when its edge changes. One
// undo step, scoped to the edge.
export function setClipTiming(doc, edgeId, layerId, {mode, rate, start} = {}) {
  return documentEdit(doc, 'Clip settings', d => {
    const {edge, entry, child, played} = clipEntry(d, edgeId, layerId);
    const old = CLIP_MODES.includes(entry.generator?.mode) ? entry.generator : loopGenerator(edge.steps);
    const next = {start: start ?? old.start, mode: mode ?? old.mode, rate: rate ?? old.rate, from: Math.max(0, Math.min(old.from, edge.steps - 1)),
      to: Math.max(0, Math.min(old.to, edge.steps - 1))};
    if (!CLIP_MODES.includes(next.mode)) fail('A clip plays as a loop, once then empty, once then hold, or ping-pong');
    if (!Number.isFinite(next.rate) || next.rate < CLIP_RATE.min || next.rate > CLIP_RATE.max) fail(`A clip plays at ${CLIP_RATE.min} to ${CLIP_RATE.max} times its speed`);
    if (!Number.isInteger(next.start) || next.start < 0 || next.start >= played.steps) {
      fail(`A clip starts at step 1 to ${played.steps} of ${child.name} › ${clipEdgeLabel(child, played)}`);
    }
    const cels = entry.cels.map((cel, s) => s >= next.from && s <= next.to ? generatedCel(next, s, played.steps) : cel);
    return {edges: [edge.id], apply: () => {
      const target = contentOf(edge, layerId);
      Object.assign(target, {cels, generator: next});
      return {timing: {...next}};
    }};
  });
}

// The subgraph list (6.6, the switcher) ---------------------------------------

// The layers that show subgraph `id`, as clips or live layers, as "main:
// layer walk".
export function graphUses(doc, id) {
  const uses = [];
  for (const graph of allGraphs(doc)) {
    for (const layer of graph.layers ?? []) {
      if ((layer.kind === 'clip' || layer.kind === 'live') && layer.graph === id) uses.push(`${graph === doc ? 'main' : graph.name}: layer ${layerLabel(graph, layer)}`);
    }
  }
  return uses;
}

function needSubgraph(doc, id) {
  if (isVectorDocument(doc)) fail('A vector animation has no subgraphs');
  const graph = id === 0 ? null : graphById(doc, id);
  return graph ?? fail(id === 0 ? 'The main graph is not a subgraph' : `Subgraph ${id} does not exist`);
}

// A subgraph name the user gave: trimmed, following the node-name rule and
// unused by every other graph.
function chosenName(doc, name, self = null) {
  const value = String(name ?? '').trim();
  if (!value || !validNodeName(value)) fail('A subgraph name uses up to 64 letters, digits, spaces, _ or -');
  if ((doc.graphs ?? []).some(graph => graph !== self && graph.name === value)) fail(`Another subgraph is called ${value} already`);
  return value;
}

// A free name for a new subgraph: "Subgraph", else "Subgraph 2" and so on.
export const newSubgraphName = doc => graphName(doc, 'Subgraph');

// Renames subgraph `id`. Clip rows and the breadcrumb name it by its graph.
export function renameSubgraph(doc, id, name) {
  return documentEdit(doc, 'Rename subgraph', d => {
    const graph = needSubgraph(d, id), value = chosenName(d, name, graph);
    if (value === graph.name) return {edges: [], apply: () => ({graph: id})};
    return {edges: null, apply: () => { graph.name = value;return {graph: id}; }};
  });
}

// Duplicate: a copy of subgraph `id` named "<name> copy", with a new id and
// new file-wide edge ids, sharing its drawings. Nothing plays it yet.
export function duplicateSubgraph(doc, id) {
  return documentEdit(doc, 'Duplicate subgraph', d => {
    const graph = needSubgraph(d, id), copyId = nextGraphId(d);
    if (copyId > MAX_GRAPH_ID) fail('This animation has used all subgraph ids; duplicate the file to start numbering again');
    if (d.nextEdgeId + graph.edges.length - 1 > MAX_EDGE_ID) fail('This animation has used all edge ids; duplicate the file to start numbering again');
    const copy = {...structuredClone(graph), id: copyId, name: graphName(d, `${graph.name} copy`), origin: null};
    copy.edges.forEach((edge, index) => { edge.id = d.nextEdgeId + index; });
    return {edges: null, apply: () => {
      d.graphs = [...d.graphs, copy];
      d.nextGraphId = copyId + 1;
      d.nextEdgeId += copy.edges.length;
      return {graph: copyId};
    }};
  });
}

// Deletes subgraph `id` with the drawings only it shows. Refused while a
// clip or live layer shows it, naming them. Subgraphs only it showed stay,
// unused.
export function deleteSubgraph(doc, id) {
  return documentEdit(doc, 'Delete subgraph', d => {
    const graph = needSubgraph(d, id), uses = graphUses(d, id);
    if (uses.length) fail(`${graph.name} is played by ${uses.join(', ')}; delete ${uses.length > 1 ? 'those layers' : 'that layer'} or let ${uses.length > 1 ? 'them' : 'it'} play something else first`);
    const drawings = [...drawingUses(d)].filter(([, list]) => list.every(use => use.graph === id)).map(([drawing]) => drawing);
    return {edges: null, frames: drawings, apply: () => {
      d.graphs = d.graphs.filter(other => other !== graph);
      for (const drawing of drawings) d.pixels.delete(drawing);
      return {graph: id};
    }};
  });
}

// New subgraph (6.6): one drawing layer, a state "start" and a 1-step loop
// with a blank drawing, named `name`, and a clip layer of graph `graphId`
// that plays that loop on each of its edges, put in at `at` (default: on
// top). Returns {layer, index, graph}.
export function newSubgraph(doc, graphId = 0, {name, at} = {}) {
  return documentEdit(doc, 'New subgraph', d => {
    const graph = needGraph(d, graphId), value = name === undefined ? graphName(d, 'Subgraph') : chosenName(d, name);
    const id = nextGraphId(d), index = at ?? graph.layers.length;
    if (id > MAX_GRAPH_ID) fail('This animation has used all subgraph ids; duplicate the file to start numbering again');
    if (d.nextEdgeId > MAX_EDGE_ID) fail('This animation has used all edge ids; duplicate the file to start numbering again');
    if (!Number.isInteger(index) || index < 0 || index > graph.layers.length) fail(`A layer goes in at 0 to ${graph.layers.length}`);
    if (poolSize(d) + 1 > MAX_FRAMES) fail(`An animation can hold at most ${MAX_FRAMES} drawings`);
    if ((poolSize(d) + 1) * framePixels(d) > MAX_PIXEL_BYTES) fail('The drawings of this animation would exceed 32 MiB');
    const frame = newFrameId(d), layer = nextLayerId(graph);
    const loop = {id: d.nextEdgeId, name: '', from: 0, to: 0, bidirectional: false, cancelable: false, steps: 1, content: [{layer: 0, hidden: false, tracks: {}, cels: [frame]}]};
    const sub = {id, name: value, parameters: [], layers: [drawingLayer(0, '')], nodes: [{id: 0, name: 'start', x: 0, y: 0}], edges: [loop], nextNodeId: 1, nextLayerId: 1, origin: null};
    return {edges: null, frames: [frame], apply: () => {
      d.pixels.set(frame, blankFrame(d));
      d.graphs = [...(d.graphs ?? []), sub];
      d.nextGraphId = id + 1;
      d.nextEdgeId += 1;
      graph.layers.splice(index, 0, clipLayer(layer, value, id));
      graph.nextLayerId = layer + 1;
      nameLayers(graph);
      for (const edge of graph.edges) edge.content.push(clipContent(layer, edge, loop));
      return {layer, index, graph: id};
    }};
  });
}
