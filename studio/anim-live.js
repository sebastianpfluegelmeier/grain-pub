// Live subgraphs and parameters of pixel animations (docs/animation-suite.md
// 6.7 and 6.8, M9): pure functions on the layer document of anim-model.js,
// without a DOM.
//
// A live layer runs its subgraph's own state machine (S9): it keeps playing
// across the parent's transitions and answers the state it is asked for, its
// rate and its loop flag. Add live subgraph puts one in, Live settings
// changes it, and Play as live subgraph turns a clip layer into one. A live
// layer may not go where a clip shows it (R4), nor close a cycle of
// subgraphs (R2). The dope sheet draws a live row from simulateEdge (S12),
// as if the subgraph started with the edge; Play graph shows what it really
// does, with a status line per child.
//
// Parameters are named numbers of a graph with a default and a slider
// range. A layer adds factor × parameter to a property (3.8): its transform,
// the state and rate of a live layer and the `param.<name>` values a clip or
// live layer passes to its subgraph. The main graph's parameters are the
// named arguments of animation_graph (5.1).
//
// The edits return {label, edges, frames, change} like those of
// anim-cels.js (documentEdit), so undo, redo and the limits of 3.10 apply.

import {drawingLayer} from './anim-format.js';
import {PROPERTIES, layerValue, simulateEdge} from './anim-layers.js';
import {graphById, allGraphs, edgeById, layerById, layerLabel, contentOf, nodeById, nodeLabel, isLoop, isVectorDocument, newAnimation, addNode,
  addEdge} from './anim-model.js';
import {documentEdit, nameLayers} from './anim-cels.js';
import {clipShows, liveInClipMessage} from './anim-subgraphs.js';
import {validParameterName, sliderRange, RESERVED_PARAMETER_NAMES, MAX_PARAMETERS} from './anim-vector.js';

const fail = message => { throw new Error(message); };
const MAX_LAYER_ID = 65535;
const PARAM = 'param.';
export const TRANSFORM = Object.freeze(['x', 'y', 'rotation', 'scale_x', 'scale_y', 'opacity']);
// The live settings a dialog offers (6.7): rate as the layer's rest value,
// urgency 0..1 and loop.
export const LIVE_RATE = Object.freeze({min: 0, max: 64, step: 0.25});
export const LIVE_STATUS = 'Shown as if the subgraph started with this edge.';
export const COMPOSITION_HINT = 'Add live subgraphs for the parts and give each its own parameter.';

const listOf = names => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
const placeOf = (doc, graph, layer) => `${graph === doc ? 'main' : graph.name}: layer ${layerLabel(graph, layer)}`;

function needPixelGraph(doc, id) {
  if (isVectorDocument(doc)) fail('A vector animation has no layers or subgraphs');
  return graphById(doc, id) ?? fail(`Graph ${id} does not exist`);
}
const needLayer = (graph, id) => layerById(graph, id) ?? fail(`Layer ${id} does not exist`);
function nextLayerId(graph) {
  const id = Math.max(graph.nextLayerId ?? 0, ...graph.layers.map(layer => layer.id + 1));
  if (id > MAX_LAYER_ID) fail('This graph has used all 65536 layer ids; duplicate the file to start numbering again');
  return id;
}

// Subgraphs -------------------------------------------------------------------

// The ids of the graphs graph `id` shows, through clip and live layers, `id` included.
function reach(doc, id) {
  const seen = new Set(), todo = [id];
  while (todo.length) {
    const next = todo.pop();
    if (seen.has(next)) continue;
    seen.add(next);
    for (const layer of graphById(doc, next)?.layers ?? []) if (layer.kind === 'clip' || layer.kind === 'live') todo.push(layer.graph);
  }
  return seen;
}

// Why graph `graphId` cannot get a live layer of subgraph `childId`, or
// null: the subgraph is gone or is the main graph, it would show itself (R2),
// or a clip shows `graphId` (R4).
export function liveRefusal(doc, graphId, childId) {
  const child = childId === 0 ? null : graphById(doc, childId);
  if (!child) return childId === 0 ? 'The main graph is the animation itself; choose a subgraph' : `Subgraph ${childId} does not exist`;
  if (reach(doc, childId).has(graphId)) return `${child.name} ${childId === graphId ? 'is the graph on show' : 'shows this graph'}, so it cannot play inside it`;
  const uses = clipShows(doc, graphId);
  if (uses.length) return liveInClipMessage(doc, graphId, uses);
  return null;
}

// The subgraphs a live layer of graph `graphId` can play, each {id, name,
// refused}: those that would show the graph itself are left out (6.6), and
// the others carry the reason when a clip shows the graph.
export function liveChoices(doc, graphId) {
  return (doc.graphs ?? []).filter(graph => !reach(doc, graph.id).has(graphId)).map(graph => ({id: graph.id, name: graph.name, refused: liveRefusal(doc, graphId, graph.id)}));
}

// The state a new live layer of `graph` asks for: the lowest id with a
// loop, else the lowest id, else null (as Play graph's first request).
export function defaultState(graph) {
  const ids = (graph?.nodes ?? []).map(node => node.id).sort((a, b) => a - b);
  const looped = new Set((graph?.edges ?? []).filter(isLoop).map(edge => edge.from));
  return ids.find(id => looped.has(id)) ?? ids[0] ?? null;
}

// An edge of a subgraph as the live row and the status lines name it: its
// name, else its state's for a loop, else "<from> → <to>".
export function liveEdgeLabel(graph, edge) {
  const node = id => nodeLabel(nodeById(graph, id)) || '#' + id;
  return edge.name || (isLoop(edge) ? node(edge.from) : `${node(edge.from)} → ${node(edge.to)}`);
}

// The settings of a live layer (6.7): {graph, state, rate, urgency, loop},
// state null when it asks for none.
export function liveSettings(doc, graphId, layerId) {
  const layer = layerById(graphById(doc, graphId) ?? {layers: []}, layerId);
  if (layer?.kind !== 'live') return null;
  const values = layer.values ?? {};
  return {graph: layer.graph, state: Object.hasOwn(values, 'state') ? values.state : null, rate: values.rate ?? 1, urgency: layer.urgency ?? 1, loop: layer.loop ?? true};
}

function checkSettings({state, rate, urgency, loop}) {
  if (state !== undefined && state !== null && !(Number.isInteger(state) && state >= 0 && state <= 65535)) fail('A state is a whole number from 0 to 65535');
  if (rate !== undefined && !(Number.isFinite(rate) && rate >= LIVE_RATE.min && rate <= LIVE_RATE.max)) fail(`A live subgraph plays at a rate from ${LIVE_RATE.min} to ${LIVE_RATE.max}`);
  if (urgency !== undefined && !(Number.isFinite(urgency) && urgency >= 0 && urgency <= 1)) fail('Urgency is a number from 0 to 1');
  if (loop !== undefined && typeof loop !== 'boolean') fail('A live subgraph loops or not');
}

// Rest values with `state` and `rate` set as given: null asks for no state,
// and rate 1 is the default, so neither is written then.
function liveValues(values, state, rate) {
  const next = {...values};
  if (state !== undefined) { if (state === null) delete next.state;else next.state = state; }
  if (rate !== undefined) { if (rate === 1) delete next.rate;else next.rate = rate; }
  const rank = name => PROPERTIES.includes(name) ? PROPERTIES.indexOf(name) : PROPERTIES.length;
  return Object.fromEntries(Object.keys(next).sort((a, b) => rank(a) - rank(b)).map(name => [name, next[name]]));
}

// Add live subgraph… (6.7): a live layer of graph `graphId` at `at`
// (default: on top) that runs subgraph `graph`, asking for `state` (default
// the subgraph's first state with a loop) at `rate`, `urgency` and `loop`.
// It has no content on any edge, so it shows with its rest values
// everywhere (3.7). Returns {layer, index, graph}.
export function addLiveLayer(doc, graphId, {graph: childId, at, name, state, rate = 1, urgency = 1, loop = true} = {}) {
  return documentEdit(doc, 'Add live subgraph', d => {
    const graph = needPixelGraph(d, graphId), refused = liveRefusal(d, graphId, childId);
    if (refused) fail(refused);
    const child = graphById(d, childId), chosen = state === undefined ? defaultState(child) : state;
    checkSettings({state: chosen, rate, urgency, loop});
    const index = at ?? graph.layers.length;
    if (!Number.isInteger(index) || index < 0 || index > graph.layers.length) fail(`A layer goes in at 0 to ${graph.layers.length}`);
    const id = nextLayerId(graph), taken = new Set(graph.layers.map(layer => layer.name));
    let label = name ?? child.name;
    for (let n = 2; taken.has(label); n++) label = `${name ?? child.name} ${n}`;
    const layer = {...drawingLayer(id, label), kind: 'live', values: liveValues({}, chosen, rate), graph: childId, urgency, loop};
    return {edges: [], apply: () => {
      graph.layers.splice(index, 0, layer);
      graph.nextLayerId = id + 1;
      nameLayers(graph);
      return {layer: id, index, graph: childId};
    }};
  });
}

// Live settings… (6.7): the subgraph, the state it asks for at rest, its
// rate, urgency and loop; each left out stays. Another subgraph starts with
// its first state, and the `param.*` values, assignments and keys of
// parameters it lacks go. One undo step.
export function setLiveSettings(doc, graphId, layerId, {graph: childId, state, rate, urgency, loop} = {}) {
  return documentEdit(doc, 'Live settings', d => {
    const graph = needPixelGraph(d, graphId), layer = needLayer(graph, layerId);
    if (layer.kind !== 'live') fail('Only a live layer runs a subgraph');
    const swap = childId !== undefined && childId !== layer.graph;
    if (swap) { const refused = liveRefusal(d, graphId, childId);if (refused) fail(refused); }
    const child = graphById(d, swap ? childId : layer.graph);
    const nextState = swap && state === undefined ? defaultState(child) : state;
    checkSettings({state: nextState, rate, urgency, loop});
    const kept = new Set((child?.parameters ?? []).map(parameter => PARAM + parameter.name));
    const stays = property => !property.startsWith(PARAM) || kept.has(property);
    return {edges: swap ? null : [], apply: () => {
      layer.values = Object.fromEntries(Object.entries(liveValues(layer.values ?? {}, nextState, rate)).filter(([property]) => stays(property)));
      if (urgency !== undefined) layer.urgency = urgency;
      if (loop !== undefined) layer.loop = loop;
      if (swap) {
        layer.graph = childId;
        layer.assignments = layer.assignments.filter(assignment => stays(assignment.property));
        for (const edge of graph.edges) {
          const entry = contentOf(edge, layer.id);
          if (entry) entry.tracks = Object.fromEntries(Object.entries(entry.tracks ?? {}).filter(([property]) => stays(property)));
        }
      }
      return {layer: layerId, settings: liveSettings(d, graphId, layerId)};
    }};
  });
}

// Play as live subgraph (6.7): clip layer `layerId` becomes a live layer of
// the same subgraph. Its rest state is the start state of the edge it plays
// on edge `edgeId` (else on the first edge where it plays one); its values,
// assignments, keys and hidden flags stay, and its cels and edges go.
// Refused where a clip shows the graph (R4).
export function playAsLive(doc, graphId, layerId, edgeId = null) {
  return documentEdit(doc, 'Play as live subgraph', d => {
    const graph = needPixelGraph(d, graphId), layer = needLayer(graph, layerId);
    if (layer.kind !== 'clip') fail('Only a clip layer can play as a live subgraph');
    const uses = clipShows(d, graphId);
    if (uses.length) fail(liveInClipMessage(d, graphId, uses));
    const child = graphById(d, layer.graph) ?? fail(`The subgraph of ${layerLabel(graph, layer)} is gone`);
    const here = edgeId === null ? null : graph.edges.find(edge => edge.id === edgeId);
    const entries = [here, ...graph.edges].map(edge => edge && contentOf(edge, layer.id)).filter(entry => entry?.cels?.some(cel => cel !== null));
    const played = entries.map(entry => child.edges.find(edge => edge.id === entry.edge)).find(Boolean);
    const state = played?.from ?? defaultState(child);
    return {edges: null, apply: () => {
      layer.kind = 'live';
      layer.values = liveValues(layer.values ?? {}, state, undefined);
      layer.urgency = 1;layer.loop = true;
      for (const edge of graph.edges) {
        const entry = contentOf(edge, layer.id);
        if (!entry) continue;
        delete entry.cels;delete entry.edge;delete entry.generator;
        entry.restart = false;
      }
      return {layer: layerId, state};
    }};
  });
}

// Restart on this edge (3.7 `restart`, S9 step 5.2): whether live layer
// `layerId` starts its subgraph afresh each time edge `edgeId` starts. The
// static view starts every child afresh anyway (S12). Scoped to the edge.
export function setLiveRestart(doc, edgeId, layerId, restart) {
  return documentEdit(doc, restart ? 'Restart on this edge' : 'Run on across this edge', d => {
    const edge = edgeById(d, edgeId) ?? fail(`Edge ${edgeId} does not exist`), graph = allGraphs(d).find(other => other.edges.includes(edge));
    const layer = needLayer(graph, layerId);
    if (layer.kind !== 'live') fail('Only a live layer runs a subgraph to restart');
    if (typeof restart !== 'boolean') fail('A live layer restarts on an edge or not');
    return {edges: [edge.id], apply: () => {
      const entry = contentOf(edge, layerId, 'live');
      entry.restart = restart;
      return {layer: layerId, restart};
    }};
  });
}

// What Enter opens for live layer `layerId` at step `step` of edge `edgeId`
// (6.6): the subgraph on the loop of the state it asks for there (the loop
// with the lowest id), else the first edge from that state, else its first
// edge, at step 0. null for a layer that is not live.
export function liveTarget(doc, graphId, layerId, edgeId, step, parameters = {}) {
  const graph = graphById(doc, graphId), layer = graph && layerById(graph, layerId);
  if (layer?.kind !== 'live') return null;
  const child = graphById(doc, layer.graph);
  if (!child) return null;
  const edge = edgeId === null ? null : graph.edges.find(other => other.id === edgeId) ?? null;
  const asked = layerValue(doc, layer, 'state', edge, step, parameters);
  const state = asked === null ? defaultState(child) : Math.round(asked);
  const byId = (a, b) => a.id - b.id;
  const played = [...child.edges].sort(byId).find(other => isLoop(other) && other.from === state)
    ?? [...child.edges].sort(byId).find(other => other.from === state) ?? child.edges[0] ?? null;
  return {graph: child.id, edge: played?.id ?? null, step: 0};
}

// The live rows of graph `graphId` on edge `edgeId` (6.7), by layer id: the
// stretches of steps over which each child plays one edge of its subgraph,
// {start, end, edge, label, ticks}, where `ticks` are the steps (from the
// stretch's start) at which that edge starts again. simulateEdge's view, as
// if the subgraph started with this edge; steps where the child plays no
// edge have none.
export function liveRows(doc, graphId, edgeId, parameters = {}, simulation = null) {
  const graph = graphById(doc, graphId), rows = new Map();
  const live = (graph?.layers ?? []).filter(layer => layer.kind === 'live');
  if (!live.length) return rows;
  const steps = simulation ?? simulateEdge(doc, graphId, edgeId, parameters);
  for (const layer of live) {
    const child = graphById(doc, layer.graph), runs = [];
    // A machine counts the edges it starts (S1.4), so a change of `starts`
    // on the same edge is that edge starting again.
    steps.forEach((children, s) => {
      const state = children.get(layer.id)?.state, position = state?.position, played = position?.kind === 'edge' ? child?.edges[position.edge] : null;
      if (!played) return;
      const last = runs.at(-1);
      if (last && last.end === s - 1 && last.edge === played.id) {
        if (state.starts !== last.starts) last.ticks.push(s - last.start);
        last.end = s;last.starts = state.starts;
      } else runs.push({start: s, end: s, edge: played.id, label: `${child.name} › ${liveEdgeLabel(child, played)}`, ticks: [], starts: state.starts});
    });
    rows.set(layer.id, runs.map(({starts, ...run}) => run));
  }
  return rows;
}

// Play graph's status lines (6.9) for the children of machine state
// `state` of graph `graphId`: one per live layer, top layer first, such as
// "head: playing blink, step 2 of 3", with the children of each child after
// it one level deeper. Returns [{depth, text}].
export function childStatus(doc, graphId, state, depth = 0, lines = []) {
  const graph = graphById(doc, graphId);
  for (const layer of [...(graph?.layers ?? [])].reverse()) {
    if (layer.kind !== 'live') continue;
    const child = state?.children?.get(layer.id), sub = graphById(doc, layer.graph);
    lines.push({depth, text: `${layerLabel(graph, layer)}: ${childDoing(sub, child?.graph === layer.graph ? child.state : null)}`});
    if (sub && child?.graph === layer.graph) childStatus(doc, layer.graph, child.state, depth + 1, lines);
  }
  return lines;
}
function childDoing(graph, state) {
  const position = state?.position;
  if (!graph || !position || position.kind === 'unplaced') return 'waiting for a state';
  if (position.kind === 'resting') return `resting at ${nodeLabel(graph.nodes[position.node]) || 'a state'}`;
  const edge = graph.edges[position.edge];
  if (!edge) return 'waiting for a state';
  return `playing ${liveEdgeLabel(graph, edge)}${position.reversed && !isLoop(edge) ? ' backwards' : ''}, step ${position.step + 1} of ${edge.steps}`;
}

// The state a live layer asks for at step `step` of edge `edgeId` (S3,
// before the child rounds it): a key there, else its rest state. null for
// no request.
export function requestedState(doc, graphId, layerId, edgeId, step, parameters = {}) {
  const graph = graphById(doc, graphId), layer = graph && layerById(graph, layerId);
  if (layer?.kind !== 'live') return null;
  return layerValue(doc, layer, 'state', edgeById(doc, edgeId), step, parameters);
}

// Parameters (6.8) ------------------------------------------------------------

export function checkGraphParameterName(graph, name, except = null) {
  if (!validParameterName(name)) {
    fail(`Parameter names start with a letter or _, continue with letters, digits or _, have at most 64 characters, and are not ${RESERVED_PARAMETER_NAMES.join(', ')}`);
  }
  if (name !== except && (graph.parameters ?? []).some(parameter => parameter.name === name)) fail(`A parameter named ${name} already exists in this graph`);
  return name;
}
const needParameter = (graph, name) => (graph.parameters ?? []).find(parameter => parameter.name === name) ?? fail(`There is no parameter named ${name}`);
function checkRange(value, min, max) {
  if (min === undefined && max === undefined) return sliderRange(value);
  if (!Number.isFinite(min) || !Number.isFinite(max) || !(min < max)) fail('A parameter slider runs from a smaller to a larger number');
  return {min, max};
}

// The instance layers of the document that show graph `graphId`, with their graph.
function instancesOf(doc, graphId) {
  const found = [];
  for (const graph of allGraphs(doc)) for (const layer of graph.layers ?? []) if ((layer.kind === 'clip' || layer.kind === 'live') && layer.graph === graphId) found.push({graph, layer});
  return found;
}

// What uses parameter `name` of graph `graphId`, as "main: layer head
// (rotation)": the layers of the graph assigned to it, and the clip and
// live layers that pass it a value, keyed or at rest.
export function parameterUses(doc, graphId, name) {
  const graph = graphById(doc, graphId), uses = [];
  for (const layer of graph?.layers ?? []) {
    const properties = (layer.assignments ?? []).filter(assignment => assignment.parameter === name).map(assignment => assignment.property);
    if (properties.length) uses.push(`${placeOf(doc, graph, layer)} (${properties.join(', ')})`);
  }
  const property = PARAM + name;
  for (const {graph: owner, layer} of instancesOf(doc, graphId)) {
    const keyed = owner.edges.some(edge => contentOf(edge, layer.id)?.tracks?.[property]);
    if (keyed || Object.hasOwn(layer.values ?? {}, property) || (layer.assignments ?? []).some(assignment => assignment.property === property)) {
      uses.push(`${placeOf(doc, owner, layer)} (${property})`);
    }
  }
  return uses;
}

// Adds a parameter to graph `graphId`: `name` (default param, param_2, ...),
// `default` and the slider's range (default around the default value).
// Returns {parameter}.
export function addGraphParameter(doc, graphId, {name, default: value = 0, min, max} = {}) {
  return documentEdit(doc, 'Add parameter', d => {
    const graph = needPixelGraph(d, graphId), parameters = graph.parameters ?? [];
    if (parameters.length >= MAX_PARAMETERS) fail(`A graph can have at most ${MAX_PARAMETERS} parameters`);
    let chosen = name;
    for (let index = 1; chosen === undefined; index++) {
      const candidate = index === 1 ? 'param' : `param_${index}`;
      if (!parameters.some(parameter => parameter.name === candidate)) chosen = candidate;
    }
    checkGraphParameterName(graph, chosen);
    if (!Number.isFinite(value)) fail('A parameter default is a finite number');
    const parameter = {name: chosen, default: value, ...checkRange(value, min, max)};
    return {edges: [], apply: () => {
      graph.parameters = [...(graph.parameters ?? []), parameter];
      return {parameter: {...parameter}};
    }};
  });
}

// The default and the slider's range; fields left out stay.
export function setGraphParameter(doc, graphId, name, {default: value, min, max} = {}) {
  return documentEdit(doc, 'Parameter', d => {
    const graph = needPixelGraph(d, graphId), parameter = needParameter(graph, name);
    const next = {default: value ?? parameter.default, min: min ?? parameter.min, max: max ?? parameter.max};
    if (!Number.isFinite(next.default)) fail('A parameter default is a finite number');
    const range = checkRange(next.default, next.min, next.max);
    return {edges: [], apply: () => { Object.assign(parameter, {default: next.default, ...range});return {parameter: {...parameter}}; }};
  });
}

// Renames parameter `name` of graph `graphId` (6.6, Parameters): its
// assignments in the graph, and the `param.*` values, assignments and keys
// of every clip and live layer that shows the graph, carry the new name.
export function renameGraphParameter(doc, graphId, name, next) {
  return documentEdit(doc, 'Rename parameter', d => {
    const graph = needPixelGraph(d, graphId), parameter = needParameter(graph, name);
    checkGraphParameterName(graph, next, name);
    const from = PARAM + name, to = PARAM + next, rename = key => key === from ? to : key;
    const renamed = object => Object.fromEntries(Object.entries(object ?? {}).map(([key, value]) => [rename(key), value]));
    return {edges: null, apply: () => {
      parameter.name = next;
      for (const layer of graph.layers) for (const assignment of layer.assignments ?? []) if (assignment.parameter === name) assignment.parameter = next;
      for (const {graph: owner, layer} of instancesOf(d, graphId)) {
        layer.values = renamed(layer.values);
        for (const assignment of layer.assignments ?? []) assignment.property = rename(assignment.property);
        for (const edge of owner.edges) { const entry = contentOf(edge, layer.id);if (entry?.tracks) entry.tracks = renamed(entry.tracks); }
      }
      return {parameter: {...parameter}};
    }};
  });
}

// Deletes parameter `name` of graph `graphId` with what uses it (its
// assignments, and the `param.*` values, assignments and keys of the layers
// that show the graph). The status lists what went.
export function deleteGraphParameter(doc, graphId, name) {
  return documentEdit(doc, 'Delete parameter', d => {
    const graph = needPixelGraph(d, graphId);
    needParameter(graph, name);
    const uses = parameterUses(d, graphId, name), property = PARAM + name;
    const status = uses.length ? `Deleted ${name} and what used it: ${listOf(uses)}.` : `Deleted ${name}.`;
    return {edges: null, status, apply: () => {
      graph.parameters = graph.parameters.filter(parameter => parameter.name !== name);
      for (const layer of graph.layers) layer.assignments = (layer.assignments ?? []).filter(assignment => assignment.parameter !== name);
      for (const {graph: owner, layer} of instancesOf(d, graphId)) {
        layer.values = Object.fromEntries(Object.entries(layer.values ?? {}).filter(([key]) => key !== property));
        layer.assignments = (layer.assignments ?? []).filter(assignment => assignment.property !== property);
        for (const edge of owner.edges) {
          const entry = contentOf(edge, layer.id);
          if (entry?.tracks) entry.tracks = Object.fromEntries(Object.entries(entry.tracks).filter(([key]) => key !== property));
        }
      }
      return {uses, status};
    }};
  });
}

// The properties of `layer` that take a parameter (3.8): its transform, the
// state and rate of a live layer, and `param.<name>` for each parameter of a
// clip's or live layer's subgraph.
export function assignableProperties(doc, layer) {
  const properties = [...TRANSFORM];
  if (layer?.kind === 'live') properties.push('state', 'rate');
  if (layer?.kind === 'clip' || layer?.kind === 'live') for (const parameter of graphById(doc, layer.graph)?.parameters ?? []) properties.push(PARAM + parameter.name);
  return properties;
}

function assignmentTarget(d, graphId, layerId, property, parameter) {
  const graph = needPixelGraph(d, graphId), layer = needLayer(graph, layerId);
  if (!assignableProperties(d, layer).includes(property)) fail(`A ${layer.kind} layer has no property ${property}`);
  needParameter(graph, parameter);
  const index = (layer.assignments ?? []).findIndex(assignment => assignment.property === property && assignment.parameter === parameter);
  return {graph, layer, index};
}

// Adds factor × parameter `parameter` of the layer's graph to `property` of
// layer `layerId` (3.6 assignments). One undo step.
export function addLayerAssignment(doc, graphId, layerId, property, parameter, factor = 1) {
  return documentEdit(doc, 'Assign parameter', d => {
    const {layer, index} = assignmentTarget(d, graphId, layerId, property, parameter);
    if (!Number.isFinite(factor)) fail('A factor is a finite number');
    if (index >= 0) fail(`${parameter} is already assigned to ${property}`);
    return {edges: [], apply: () => {
      layer.assignments = [...(layer.assignments ?? []), {property, parameter, factor}];
      return {property, parameter, factor};
    }};
  });
}

export function setLayerAssignmentFactor(doc, graphId, layerId, property, parameter, factor) {
  return documentEdit(doc, 'Assignment factor', d => {
    const {layer, index} = assignmentTarget(d, graphId, layerId, property, parameter);
    if (index < 0) fail(`${parameter} is not assigned to ${property}`);
    if (!Number.isFinite(factor)) fail('A factor is a finite number');
    return {edges: [], apply: () => { layer.assignments[index].factor = factor;return {property, parameter, factor}; }};
  });
}

export function removeLayerAssignment(doc, graphId, layerId, property, parameter) {
  return documentEdit(doc, 'Remove assignment', d => {
    const {layer, index} = assignmentTarget(d, graphId, layerId, property, parameter);
    if (index < 0) fail(`${parameter} is not assigned to ${property}`);
    return {edges: [], apply: () => { layer.assignments = layer.assignments.filter((_, at) => at !== index);return {property, parameter}; }};
  });
}

// Templates (6.7) -------------------------------------------------------------

// New composition: one state "main", a 1-step loop with a blank drawing and
// a drawing layer "background" to draw the backdrop on. The parts come as
// live subgraphs, each with its own parameter (COMPOSITION_HINT).
export function compositionDocument(options = {}) {
  const doc = newAnimation(options);
  if (isVectorDocument(doc)) fail('A composition is a pixel animation: choose image, matte or field');
  addNode(doc, {name: 'main'});
  addEdge(doc, 0, 0).cancelable = true;
  doc.layers[0].name = 'background';
  return doc;
}
