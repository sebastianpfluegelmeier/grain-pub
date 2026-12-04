// Combining animations (docs/animation-suite.md 6.6, the first part of M8):
// pure functions on the layer document of anim-model.js, without a DOM.
//
// Insert animation copies another animation into this one as subgraphs and
// adds a clip layer that plays its main graph. Make subgraph moves a drawing
// layer, with its content on every edge of its graph, into a new subgraph
// and puts a clip layer that plays it in its place, so every step looks the
// same. A clip layer plays one edge of its subgraph on each edge of its own
// graph, looped from the first step (setClipEdge); its generator lets it
// follow when that edge gets longer or shorter (anim-cels.js).
//
// The edits return {label, edges, frames, change} like those of
// anim-cels.js, and are checked against the limits of 3.10 once applied
// (documentEdit), so a recorded document always encodes.

import {MAX_FRAMES, poolOrder, validNodeName} from './anim-format.js';
import {graphById, allGraphs, edgeById, layerById, layerLabel, contentOf, nodeById, nodeLabel, isLoop, isVectorDocument, newFrameId,
  MAX_EDGE_ID} from './anim-model.js';
import {documentEdit} from './anim-cels.js';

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

// What makes a clip of the document unplayable, in the user's words, or
// null: its subgraph or the edge it plays is gone, or a cel is past that
// edge's end. The session checks every edit with it, so deleting a state or
// an edge a clip plays is refused.
export function clipFault(doc) {
  if (isVectorDocument(doc)) return null;
  for (const graph of allGraphs(doc)) {
    for (const layer of graph.layers ?? []) {
      if (layer.kind !== 'clip') continue;
      const child = graphById(doc, layer.graph), where = `${graph === doc ? 'main' : graph.name}: layer ${layerLabel(graph, layer)}`;
      if (!child) return `The subgraph of ${where} is gone`;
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

const clipLayer = (id, name, graph) => ({id, name, kind: 'clip', guide: false, pivot: null, parent: null, values: {}, assignments: [], graph});
const clipContent = (layer, edge, played) => ({layer, hidden: false, tracks: {}, cels: loopCels(edge.steps, played.steps), edge: played.id,
  generator: loopGenerator(edge.steps)});

// Insert animation (6.6, Import animation as subgraph): `other`, a decoded
// pixel document of the same format and size (its name `name`), goes into
// this one. Its main graph becomes a subgraph named after it and its
// subgraphs follow, with new graph and edge ids; its drawings are copied in
// with new ids. A clip layer named like it goes into graph `graph` at `at`
// (default: on top) and plays the new subgraph's first loop on every edge of
// that graph. Refused for another format or size, for live layers and
// parameters (which a clip cannot show yet), and past the limits of 3.10.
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
    const features = [];
    if (sources.some(source => source.layers.some(layer => layer.kind === 'live'))) features.push('live layers');
    if (sources.some(source => (source.parameters ?? []).length)) features.push('parameters');
    if (features.length) fail(`${name} uses ${features.join(' and ')}, which a clip cannot show yet`);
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
        id: graphIds.get(source === other ? 0 : source.id), name: names.get(source), parameters: [],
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
      for (const edge of graph.edges) edge.content.push(clipContent(id, edge, played));
      return {layer: id, index, graph: child.id};
    }};
  });
}

// Make subgraph (6.6) for one drawing layer, or several next to each other
// (`layerId` a list): a new subgraph gets the layers, the states their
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
    if (chosen.some(layer => layer.kind !== 'drawing' || layer.guide)) fail(many ? 'Make subgraph works on drawing layers that are not guides' : 'Make subgraph works on a drawing layer that is not a guide');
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
    const clip = {...clipLayer(nextLayerId(graph), top.name, id), parent: outer[0]};
    return {edges: null, apply: () => {
      d.graphs = [...(d.graphs ?? []), sub];
      d.nextGraphId = id + 1;
      d.nextEdgeId += shown.length;
      graph.layers.splice(index, chosen.length, clip);
      graph.nextLayerId = clip.id + 1;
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

