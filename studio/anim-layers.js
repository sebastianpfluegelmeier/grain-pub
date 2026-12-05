// Format 2 of .grainanim (docs/animation-suite.md sections 3 and 4): the
// limits of 3.10, the metadata validator of 3.17, and playback: sampling and
// values (S2, S3), draw entries (S7), the tick tree of child machines (S9 to
// S11) and the static view (S12). Rust (src/animlayers.rs) and Python
// (_validate_layered_metadata in animations.py) run the same checks in the
// same order and give the same messages; the "v2: " cases of
// tests/fixtures/animgraph/validation/metadata.json compare them exactly, and
// the layer-tracks/, layers/ and static/ fixtures pin playback, so change the
// ports together. S15's lint reads this file: the names it forbids appear
// nowhere in it, not even in comments.

import {validParameterName, MAX_PARAMETERS, ease} from './anim-vector.js';
import {buildGraph, tick, createMachineState, currentStep, graphHash, xorshift32, ZERO_SEED_REPLACEMENT, MAX_RATE} from './anim-machine.js';
import {localMatrix, compose, quantizedInverse, IDENTITY} from './anim-compose.js';

export {INVERSE_GRID, MAX_INVERSE_LINEAR, MAX_INVERSE_OFFSET} from './anim-compose.js';

export const MAX_LAYERED_METADATA_BYTES = 8 * 1024 * 1024;
export const MAX_LAYERS = 64;
export const MAX_GRAPHS = 64;
export const MAX_GRAPH_DEPTH = 8;
export const MAX_LAYER_VISITS = 4096;
// R5 on pixels: layer visits times canvas pixels, 4096 visits at 64 x 64.
export const MAX_PIXEL_VISITS = 1 << 24;
export const MAX_MACHINES = 64;
// The steps of a format 2 edge.
export const MAX_EDGE_FRAMES = 1024;
export const MAX_KEYFRAMES = 1024;
export const MAX_ASSIGNMENTS = 64;
export const MAX_COORDINATE = 4096;
export const MAX_SCALE = 256;
export const MIN_DRAWN_SCALE = 1 / 256;
export const MAX_ROTATION_VALUE = 1e6;
export const LAYER_KINDS = Object.freeze(['drawing', 'clip', 'live', 'copy']);
// The properties of 3.8 before the `param.<name>` ones, in property order.
export const PROPERTIES = Object.freeze(['x', 'y', 'rotation', 'scale_x', 'scale_y', 'opacity', 'state', 'rate']);

const MAX_NODES = 256;
const MAX_EDGES = 1024;
const MAX_ID = 65535;
const MAX_GRAPH_ID = 65535;
const MAX_EDGE_ID = 0xFFFFFFFF;
const MAX_FPS = 60;
const PARAM = 'param.';
// The node-name rule of anim-format.js (validNodeName), kept here because
// anim-format.js imports this module.
const NAME_PATTERN = /^[A-Za-z0-9 _-]*$/;
const MAX_NAME_LEN = 64;

// Every message is "animation metadata", the path in backticks when there is
// one, and a fixed reason, with no value read from the file (3.17).
const fail = (path, reason) => {
  throw new Error(path ? `animation metadata \`${path}\` ${reason}` : `animation metadata ${reason}`);
};
const member = (path, name) => path ? `${path}.${name}` : name;
const at = (path, index) => `${path}[${index}]`;
const has = (object, key) => Object.hasOwn(object, key);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// Booleans are never numbers (R7), and integral floats are integers.
const numberIn = (value, min, max) => typeof value === 'number' && value >= min && value <= max;
const integerIn = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const isName = value => typeof value === 'string' && value.length <= MAX_NAME_LEN && NAME_PATTERN.test(value)
  && !value.startsWith(' ') && !value.endsWith(' ');

const INTEGER_ID = `must be an integer from 0 to ${MAX_ID}`;
const BOOLEAN = 'must be true or false';
const FINITE = 'must be a finite number';
const OBJECT = 'must be an object';
const STRING = 'must be a string';
const TWICE = 'is used twice';
const NAME = 'is not an allowed name';
// Rest-value ranges of 3.8; state and `param.<name>` have their own rules.
const RANGES = {
  x: [-MAX_COORDINATE, MAX_COORDINATE], y: [-MAX_COORDINATE, MAX_COORDINATE],
  rotation: [-MAX_ROTATION_VALUE, MAX_ROTATION_VALUE],
  scale_x: [-MAX_SCALE, MAX_SCALE], scale_y: [-MAX_SCALE, MAX_SCALE],
  opacity: [0, 1], rate: [0, MAX_RATE],
};

// Checks a key of `object` (at `path`): an absent required key fails at the
// object, an absent optional one is skipped, and a present one, null
// included, goes to `check(value, keyPath)`.
function key(object, path, name, required, check) {
  if (!has(object, name)) {
    if (required) fail(path, `is missing \`${name}\``);
    return;
  }
  check(object[name], member(path, name));
}

function arrayKey(object, path, name, required, limit) {
  key(object, path, name, required, (value, keyPath) => {
    if (!Array.isArray(value)) fail(keyPath, 'must be an array');
    if (limit !== undefined && value.length > limit) fail(keyPath, `has more than ${limit} entries`);
  });
}

function checkBoolean(object, path, name, required) {
  key(object, path, name, required, (value, keyPath) => { if (typeof value !== 'boolean') fail(keyPath, BOOLEAN); });
}

// Whether a layer of `kind` has `property` (3.8).
function kindHas(kind, property) {
  if (property === 'state' || property === 'rate') return kind === 'live';
  if (property.startsWith(PARAM)) return kind === 'clip' || kind === 'live';
  return true;
}

// The property-key rules of 3.17 over every key at once, so no key order is
// involved. `one` words them for the single property of an assignment.
// Returns the reason, or null when the keys pass.
function propertyKeyFault(keys, kind, instance, one) {
  if (keys.some(name => !PROPERTIES.includes(name) && !name.startsWith(PARAM))) return one ? 'is an unknown property' : 'has an unknown property';
  if (keys.some(name => !kindHas(kind, name))) return `${one ? 'is' : 'has'} a property that a ${kind} layer does not have`;
  if (keys.some(name => name.startsWith(PARAM) && !instance.parameters.includes(name.slice(PARAM.length)))) {
    return 'names a parameter that the instance graph does not have';
  }
  return null;
}

// The present keys of a `values` or `tracks` object in property order.
function inPropertyOrder(object, instance) {
  const order = [...PROPERTIES, ...(instance?.parameters ?? []).map(name => PARAM + name)];
  return order.filter(name => has(object, name));
}

function checkRestValue(property, value, path) {
  if (property.startsWith(PARAM)) {
    if (!Number.isFinite(value)) fail(path, FINITE);
  } else if (property === 'state') {
    if (!integerIn(value, 0, MAX_ID)) fail(path, `must be an integer from 0 to ${MAX_ID}`);
  } else {
    const [min, max] = RANGES[property];
    if (!numberIn(value, min, max)) fail(path, `must be a number from ${min} to ${max}`);
  }
}

// Checks parsed format 2 metadata (3.3 to 3.9) in the order of 3.17, throwing
// the message of the first check that fails. `frameCount` is the header's
// pool size and `format` its pixel format: 'image', 'matte' or 'field'.
export function validateLayeredMetadata(meta, frameCount, format = 'image', canvas = {width: 1, height: 1}) {
  const graphs = checkHeaders(meta);
  const subgraphs = new Map(graphs.slice(1).map(graph => [graph.id, graph]));
  const edgeIds = new Set();
  for (const graph of graphs) checkBody(graph, subgraphs, edgeIds, format);
  for (const graph of graphs) checkContent(graph, subgraphs, frameCount);
  checkReferenceGraph(graphs, subgraphs, canvas.width * canvas.height);
}

// Phase 1: the root and every graph's header. Returns the graphs, main first,
// as {id, path, source, parameters: names}, with `path` the prefix of the
// graph's keys ('' for the main graph).
function checkHeaders(meta) {
  if (!isObject(meta)) fail('', 'must be a JSON object');
  key(meta, '', 'fps', true, (value, path) => { if (!integerIn(value, 1, MAX_FPS)) fail(path, `must be an integer from 1 to ${MAX_FPS}`); });
  checkGraphArrays(meta, '');
  arrayKey(meta, '', 'graphs', false, MAX_GRAPHS);
  const main = {id: 0, path: '', source: meta, parameters: checkParameters(meta, '')};
  const graphs = [main], ids = new Set(), names = new Set();
  (meta.graphs ?? []).forEach((graph, index) => {
    const path = at('graphs', index);
    if (!isObject(graph)) fail(path, OBJECT);
    key(graph, path, 'id', true, (value, keyPath) => {
      if (!integerIn(value, 1, MAX_GRAPH_ID)) fail(keyPath, `must be an integer from 1 to ${MAX_GRAPH_ID}`);
      if (ids.has(value)) fail(keyPath, TWICE);
    });
    ids.add(graph.id);
    key(graph, path, 'name', true, (value, keyPath) => {
      if (typeof value !== 'string') fail(keyPath, STRING);
      if (value === '' || !isName(value)) fail(keyPath, NAME);
      if (names.has(value)) fail(keyPath, TWICE);
    });
    names.add(graph.name);
    checkGraphArrays(graph, path);
    graphs.push({id: graph.id, path, source: graph, parameters: checkParameters(graph, path)});
  });
  return graphs;
}

function checkGraphArrays(graph, path) {
  arrayKey(graph, path, 'parameters', false, MAX_PARAMETERS);
  arrayKey(graph, path, 'layers', true, MAX_LAYERS);
  arrayKey(graph, path, 'nodes', true, MAX_NODES);
  arrayKey(graph, path, 'edges', true, MAX_EDGES);
}

// A graph's parameters (3.5); returns their names in order.
function checkParameters(graph, path) {
  const names = [];
  (graph.parameters ?? []).forEach((parameter, index) => {
    const parameterPath = at(member(path, 'parameters'), index);
    if (!isObject(parameter)) fail(parameterPath, OBJECT);
    key(parameter, parameterPath, 'name', true, (value, keyPath) => {
      if (typeof value !== 'string') fail(keyPath, STRING);
      if (!validParameterName(value)) fail(keyPath, 'is not an allowed parameter name');
      if (names.includes(value)) fail(keyPath, TWICE);
    });
    names.push(parameter.name);
    key(parameter, parameterPath, 'default', true, (value, keyPath) => { if (!Number.isFinite(value)) fail(keyPath, FINITE); });
  });
  return names;
}

// Phase 2: one graph's layers, their references, parent cycles, nodes and
// edges. Fills in graph.layers (id → layer), graph.nodes (ids) and
// graph.steps (edge id → steps) for the later phases. `edgeIds` holds every
// edge id checked so far, in any graph (R1).
function checkBody(graph, subgraphs, edgeIds, format) {
  const {source, path} = graph;
  const layersPath = member(path, 'layers');
  graph.layers = new Map();
  source.layers.forEach((layer, index) => checkLayer(layer, at(layersPath, index), graph, subgraphs, format));
  source.layers.forEach((layer, index) => checkReferences(layer, at(layersPath, index), graph.layers));
  source.layers.forEach((layer, index) => {
    let parent = layer.parent ?? null;
    // A chain that comes back to the layer does so within one step per layer.
    for (let count = 0; parent !== null && count < source.layers.length; count++) {
      if (parent === layer.id) fail(member(at(layersPath, index), 'parent'), 'makes a cycle of parents');
      parent = graph.layers.get(parent).parent ?? null;
    }
  });
  graph.nodes = new Set();
  const nodeNames = new Set();
  source.nodes.forEach((node, index) => {
    const nodePath = at(member(path, 'nodes'), index);
    if (!isObject(node)) fail(nodePath, OBJECT);
    key(node, nodePath, 'id', true, (value, keyPath) => {
      if (!integerIn(value, 0, MAX_ID)) fail(keyPath, INTEGER_ID);
      if (graph.nodes.has(value)) fail(keyPath, TWICE);
    });
    graph.nodes.add(node.id);
    key(node, nodePath, 'name', true, (value, keyPath) => {
      if (typeof value !== 'string') fail(keyPath, STRING);
      if (!isName(value)) fail(keyPath, NAME);
      if (value !== '' && nodeNames.has(value)) fail(keyPath, TWICE);
    });
    nodeNames.add(node.name);
  });
  graph.steps = new Map();
  const edgeNames = new Set();
  source.edges.forEach((edge, index) => {
    const edgePath = at(member(path, 'edges'), index);
    if (!isObject(edge)) fail(edgePath, OBJECT);
    key(edge, edgePath, 'id', true, (value, keyPath) => {
      if (!integerIn(value, 0, MAX_EDGE_ID)) fail(keyPath, `must be an integer from 0 to ${MAX_EDGE_ID}`);
      if (edgeIds.has(value)) fail(keyPath, TWICE);
    });
    edgeIds.add(edge.id);
    key(edge, edgePath, 'name', false, (value, keyPath) => {
      if (typeof value !== 'string') fail(keyPath, STRING);
      if (!isName(value)) fail(keyPath, NAME);
      if (value !== '' && edgeNames.has(value)) fail(keyPath, TWICE);
    });
    if (has(edge, 'name')) edgeNames.add(edge.name);
    for (const end of ['from', 'to']) {
      key(edge, edgePath, end, true, (value, keyPath) => {
        if (typeof value !== 'number' || !graph.nodes.has(value)) fail(keyPath, 'must be the id of a node of the graph');
      });
    }
    checkBoolean(edge, edgePath, 'bidirectional', true);
    checkBoolean(edge, edgePath, 'cancelable', true);
    key(edge, edgePath, 'steps', true, (value, keyPath) => {
      if (!integerIn(value, 1, MAX_EDGE_FRAMES)) fail(keyPath, `must be an integer from 1 to ${MAX_EDGE_FRAMES}`);
    });
    arrayKey(edge, edgePath, 'content', false);
    graph.steps.set(edge.id, edge.steps);
  });
}

function checkLayer(layer, path, graph, subgraphs, format) {
  if (!isObject(layer)) fail(path, OBJECT);
  key(layer, path, 'id', true, (value, keyPath) => {
    if (!integerIn(value, 0, MAX_ID)) fail(keyPath, INTEGER_ID);
    if (graph.layers.has(value)) fail(keyPath, TWICE);
  });
  graph.layers.set(layer.id, layer);
  key(layer, path, 'name', false, (value, keyPath) => {
    if (typeof value !== 'string') fail(keyPath, STRING);
    if (!isName(value)) fail(keyPath, NAME);
  });
  key(layer, path, 'kind', true, (value, keyPath) => { if (!LAYER_KINDS.includes(value)) fail(keyPath, 'must be drawing, clip, live or copy'); });
  const {kind} = layer;
  if (kind === 'clip' || kind === 'live') {
    key(layer, path, 'graph', true, (value, keyPath) => {
      if (typeof value !== 'number' || !subgraphs.has(value)) fail(keyPath, 'must be the id of a subgraph');
    });
  }
  if (kind === 'live') {
    key(layer, path, 'urgency', false, (value, keyPath) => { if (!numberIn(value, 0, 1)) fail(keyPath, 'must be a number from 0 to 1'); });
    checkBoolean(layer, path, 'loop', false);
  }
  if (kind === 'copy') {
    key(layer, path, 'source', true, (value, keyPath) => { if (!integerIn(value, 0, MAX_ID)) fail(keyPath, INTEGER_ID); });
    key(layer, path, 'tint', false, (value, keyPath) => {
      if (format === 'field') fail(keyPath, 'is not allowed in a Field animation');
      const channels = format === 'matte' ? 1 : 3;
      if (!Array.isArray(value) || value.length !== channels || !value.every(channel => integerIn(channel, 0, 255))) {
        fail(keyPath, `must be ${channels === 1 ? 'one integer' : 'three integers'} from 0 to 255`);
      }
    });
  }
  key(layer, path, 'guide', false, (value, keyPath) => {
    if (typeof value !== 'boolean') fail(keyPath, BOOLEAN);
    if (value && kind !== 'drawing') fail(keyPath, 'can be true only on a drawing layer');
  });
  key(layer, path, 'pivot', false, (value, keyPath) => {
    if (value !== null && !(Array.isArray(value) && value.length === 2 && value.every(v => numberIn(v, -MAX_COORDINATE, MAX_COORDINATE)))) {
      fail(keyPath, `must be null or two numbers from -${MAX_COORDINATE} to ${MAX_COORDINATE}`);
    }
  });
  key(layer, path, 'parent', false, (value, keyPath) => {
    if (value !== null && !integerIn(value, 0, MAX_ID)) fail(keyPath, `must be null or an integer from 0 to ${MAX_ID}`);
  });
  const instance = kind === 'clip' || kind === 'live' ? subgraphs.get(layer.graph) : null;
  key(layer, path, 'values', false, (values, valuesPath) => {
    if (!isObject(values)) fail(valuesPath, OBJECT);
    const fault = propertyKeyFault(Object.keys(values), kind, instance, false);
    if (fault) fail(valuesPath, fault);
    for (const property of inPropertyOrder(values, instance)) checkRestValue(property, values[property], member(valuesPath, property));
  });
  arrayKey(layer, path, 'assignments', false, MAX_ASSIGNMENTS);
  const pairs = new Set();
  (layer.assignments ?? []).forEach((assignment, index) => {
    const assignmentPath = at(member(path, 'assignments'), index);
    if (!isObject(assignment)) fail(assignmentPath, OBJECT);
    key(assignment, assignmentPath, 'property', true, (value, keyPath) => {
      if (typeof value !== 'string') fail(keyPath, STRING);
      const fault = propertyKeyFault([value], kind, instance, true);
      if (fault) fail(keyPath, fault);
    });
    key(assignment, assignmentPath, 'parameter', true, (value, keyPath) => {
      if (typeof value !== 'string') fail(keyPath, STRING);
      if (!graph.parameters.includes(value)) fail(keyPath, 'is not a parameter of the graph');
    });
    key(assignment, assignmentPath, 'factor', true, (value, keyPath) => { if (!Number.isFinite(value)) fail(keyPath, FINITE); });
    const pair = JSON.stringify([assignment.property, assignment.parameter]);
    if (pairs.has(pair)) fail(assignmentPath, 'repeats an earlier property and parameter');
    pairs.add(pair);
  });
}

// A layer's parent and source, once every layer of its graph has passed.
function checkReferences(layer, path, layers) {
  const parent = layer.parent ?? null;
  if (layer.kind === 'copy') {
    if (parent !== null) fail(member(path, 'parent'), 'must be null on a copy layer');
  } else if (parent !== null) {
    checkTarget(parent, layer, member(path, 'parent'), layers);
  }
  if (layer.kind === 'copy') {
    const source = checkTarget(layer.source, layer, member(path, 'source'), layers);
    if (source.guide === true) fail(member(path, 'source'), 'is a guide layer');
  }
}

function checkTarget(id, layer, path, layers) {
  if (id === layer.id) fail(path, 'is the layer itself');
  const target = layers.get(id);
  if (!target) fail(path, 'is not a layer of the graph');
  if (target.kind === 'copy') fail(path, 'is a copy layer');
  return target;
}

// Phase 3: the content entries of one graph's edges.
function checkContent(graph, subgraphs, frameCount) {
  graph.source.edges.forEach((edge, edgeIndex) => {
    const steps = edge.steps;
    const layers = new Set();
    (edge.content ?? []).forEach((entry, index) => {
      const path = at(member(at(member(graph.path, 'edges'), edgeIndex), 'content'), index);
      if (!isObject(entry)) fail(path, OBJECT);
      key(entry, path, 'layer', true, (value, keyPath) => {
        if (typeof value !== 'number' || !graph.layers.has(value)) fail(keyPath, 'must be the id of a layer of the graph');
        if (layers.has(value)) fail(keyPath, TWICE);
      });
      layers.add(entry.layer);
      const layer = graph.layers.get(entry.layer), {kind} = layer;
      const instance = kind === 'clip' || kind === 'live' ? subgraphs.get(layer.graph) : null;
      if (kind === 'clip') {
        key(entry, path, 'edge', true, (value, keyPath) => {
          if (typeof value !== 'number' || !instance.steps.has(value)) fail(keyPath, 'must be the id of an edge of the instance graph');
        });
      }
      if (kind === 'drawing' || kind === 'clip') {
        key(entry, path, 'cels', true, (cels, celsPath) => {
          if (!Array.isArray(cels)) fail(celsPath, 'must be an array');
          if (cels.length !== steps) fail(celsPath, 'must have one cel per step');
          const [last, reason] = kind === 'drawing'
            ? [frameCount - 1, 'must be null or a drawing of the pool']
            : [instance.steps.get(entry.edge) - 1, 'must be null or a step of the clip edge'];
          cels.forEach((cel, step) => { if (cel !== null && !integerIn(cel, 0, last)) fail(at(celsPath, step), reason); });
        });
      }
      if (kind === 'live') checkBoolean(entry, path, 'restart', false);
      checkBoolean(entry, path, 'hidden', false);
      key(entry, path, 'tracks', false, (tracks, tracksPath) => {
        if (!isObject(tracks)) fail(tracksPath, OBJECT);
        const fault = propertyKeyFault(Object.keys(tracks), kind, instance, false);
        if (fault) fail(tracksPath, fault);
        for (const property of inPropertyOrder(tracks, instance)) checkTrack(tracks[property], member(tracksPath, property), property, steps);
      });
    });
  });
}

function checkTrack(track, path, property, steps) {
  if (!Array.isArray(track)) fail(path, 'must be an array');
  if (track.length < 1 || track.length > MAX_KEYFRAMES) fail(path, `must have 1 to ${MAX_KEYFRAMES} keyframes`);
  const state = property === 'state';
  let previous = -1;
  track.forEach((keyframe, index) => {
    const keyPath = at(path, index);
    if (!isObject(keyframe)) fail(keyPath, OBJECT);
    key(keyframe, keyPath, 't', true, (value, tPath) => {
      if (!integerIn(value, 0, steps - 1)) fail(tPath, 'must be a step of the edge');
      if (value <= previous) fail(tPath, 'must be after the previous keyframe');
    });
    previous = keyframe.t;
    key(keyframe, keyPath, 'v', true, (value, vPath) => {
      if (state ? !integerIn(value, 0, MAX_ID) : !Number.isFinite(value)) fail(vPath, state ? `must be an integer from 0 to ${MAX_ID}` : FINITE);
    });
    key(keyframe, keyPath, 'curve', false, (value, curvePath) => {
      if (value === 'hold') return;
      if (state) fail(curvePath, 'must be "hold" on a state track');
      if (!Array.isArray(value) || value.length !== 4 || !value.every(Number.isFinite)) fail(curvePath, 'must be "hold" or four numbers');
      if (!numberIn(value[0], 0, 1) || !numberIn(value[2], 0, 1)) fail(curvePath, 'has an x value outside 0 to 1');
    });
  });
}

// Phase 4: R2 to R6 on the reference graph, walked depth first from the main
// graph, then from each subgraph not reached yet, in file order. A graph's
// children are all visited before its own rules run, so every value read
// from a child is already within its bound. `pixels` is the canvas's width
// times its height.
function checkReferenceGraph(graphs, subgraphs, pixels) {
  const visited = new Map();
  const instancesOf = graph => graph.source.layers
    .map((layer, index) => ({layer, index, child: subgraphs.get(layer.graph)}))
    .filter(({layer}) => layer.kind === 'clip' || layer.kind === 'live');
  const visit = graph => {
    visited.set(graph, 'open');
    const layersPath = member(graph.path, 'layers');
    const instances = instancesOf(graph);
    for (const {index, child} of instances) {
      if (visited.get(child) === 'open') fail(member(at(layersPath, index), 'graph'), 'makes a cycle of subgraphs');
      if (!visited.has(child)) visit(child);
    }
    graph.depth = 0;
    graph.live = false;
    for (const {layer, index, child} of instances) {
      const graphPath = member(at(layersPath, index), 'graph');
      if (1 + child.depth > MAX_GRAPH_DEPTH) fail(graphPath, `nests subgraphs more than ${MAX_GRAPH_DEPTH} deep`);
      if (layer.kind === 'clip' && child.live) fail(graphPath, 'clips a graph with a live layer, directly or through clips');
      if (1 + child.depth > graph.depth) graph.depth = 1 + child.depth;
      if (layer.kind === 'live' || child.live) graph.live = true;
    }
    // R5 and R6: a copy costs one more than its source, an instance one more
    // than its graph.
    const visits = layer => layer.kind === 'drawing' ? 1
      : layer.kind === 'copy' ? 1 + visits(graph.layers.get(layer.source))
        : 1 + subgraphs.get(layer.graph).cost;
    graph.cost = graph.source.layers.reduce((sum, layer) => sum + visits(layer), 0);
    graph.machines = instances.reduce((sum, {layer, child}) => sum + (layer.kind === 'live' ? 1 + child.machines : 0), 0);
    if (graph.cost > MAX_LAYER_VISITS) fail(layersPath, `needs more than ${MAX_LAYER_VISITS} layer visits`);
    if (graph.cost * pixels > MAX_PIXEL_VISITS) fail(layersPath, 'needs more layer visits than the canvas size allows');
    if (graph.machines > MAX_MACHINES) fail(layersPath, `needs more than ${MAX_MACHINES} machines`);
    visited.set(graph, 'visited');
  };
  for (const graph of graphs) if (!visited.has(graph)) visit(graph);
}

// Playback --------------------------------------------------------------------
//
// `anim` is format 2 metadata with the header's `width` and `height` added,
// or an editor document (3.13), whose fields read the same; optional keys
// take their defaults. It is valid: anim-format.js checks files. A graph is
// named by its id, 0 for the main graph. Parameter values `P` are a Map or an
// object from name to number for the graph in hand; a parameter it lacks
// takes its default, and a value it has is used as it is, so values passed
// down to a subgraph (S3 params) arrive unchanged even when not finite.

const DEFAULT_VALUES = {x: 0, y: 0, rotation: 0, scale_x: 1, scale_y: 1, opacity: 1, rate: 1};
// The clamps of 3.8 after assignments; rotation, state and `param.<name>`
// have none.
const CLAMPS = {
  x: [-MAX_COORDINATE, MAX_COORDINATE], y: [-MAX_COORDINATE, MAX_COORDINATE],
  scale_x: [-MAX_SCALE, MAX_SCALE], scale_y: [-MAX_SCALE, MAX_SCALE],
  opacity: [0, 1], rate: [0, MAX_RATE],
};

// NaN goes to the low end, as the machine's inputs do.
const clamp = (value, min, max) => !(value >= min) ? min : value > max ? max : value;
const graphOf = (anim, id) => id === 0 ? anim : (anim.graphs ?? []).find(graph => graph.id === id);
const entryOf = (edge, layer) => edge ? (edge.content ?? []).find(entry => entry.layer === layer.id) ?? null : null;
const own = (object, name) => object !== null && typeof object === 'object' && Object.hasOwn(object, name);

// Every parameter of `graph` with its value from `given`, or its default.
function completeParameters(graph, given) {
  const values = Object.create(null);
  for (const {name, default: fallback} of graph.parameters ?? []) {
    const value = given instanceof Map ? given.get(name) : own(given, name) ? given[name] : undefined;
    values[name] = value === undefined ? fallback : value;
  }
  return values;
}

// S2: a track's value at shown step `step`. Keys before the first and after
// the last hold their value; between keys a state track and a "hold" key
// keep the earlier value, and others move along the earlier key's curve.
export function sampleLayerTrack(keys, step, property) {
  // Keys are at increasing steps: `next` counts those at or before `step`.
  let next = 0, high = keys.length;
  while (next < high) {
    const middle = (next + high) >>> 1;
    if (keys[middle].t <= step) next = middle + 1;
    else high = middle;
  }
  if (next === 0) return keys[0].v;
  if (next === keys.length) return keys[next - 1].v;
  const from = keys[next - 1], to = keys[next];
  if (property === 'state' || from.curve === 'hold') return from.v;
  return from.v + (to.v - from.v) * ease(from.curve ?? null, (step - from.t) / (to.t - from.t));
}

// S3 value(L, p, E, s, P): property `property` of `layer` at shown step
// `step` of `edge` (null when its graph plays no edge), with `P` the values
// of the layer's own graph's parameters. Returns a number, or null for a
// state with no request.
export function layerValue(anim, layer, property, edge, step, P) {
  const tracks = entryOf(edge, layer)?.tracks;
  const assignments = (layer.assignments ?? []).filter(assignment => assignment.property === property);
  let base;
  if (own(tracks, property)) base = sampleLayerTrack(tracks[property], step, property);
  else if (own(layer.values, property)) base = layer.values[property];
  else if (property === 'state') {
    if (assignments.length === 0) return null;
    base = 0;
  } else if (property.startsWith(PARAM)) {
    const name = property.slice(PARAM.length);
    base = graphOf(anim, layer.graph).parameters.find(parameter => parameter.name === name).default;
  } else base = DEFAULT_VALUES[property];
  const parameterValue = name => P instanceof Map ? P.get(name) : own(P, name) ? P[name] : undefined;
  let sum = base;
  for (const {parameter, factor} of assignments) sum = sum + factor * parameterValue(parameter);
  const value = Number.isFinite(sum) ? sum : base;
  const range = CLAMPS[property];
  return range ? clamp(value, range[0], range[1]) : value;
}

// S3 params(L, E, s, P): the values a clip or live layer passes to its
// instance graph's parameters, by name.
export function layerParameters(anim, layer, edge, step, P) {
  const values = Object.create(null);
  for (const {name} of graphOf(anim, layer.graph).parameters ?? []) values[name] = layerValue(anim, layer, PARAM + name, edge, step, P);
  return values;
}

// S10: the seed of the child machine of live layer `id`, from its parent's
// `seed` field.
export function childSeed(seed, id) {
  return xorshift32((seed ^ Math.imul(id + 1, ZERO_SEED_REPLACEMENT)) >>> 0);
}

// The machine graph and graph_hash of each graph, built once per tick: a
// subgraph has no fps of its own and plays at the file's.
function playback(anim) {
  const built = new Map();
  return {
    anim,
    graph(id) {
      let found = built.get(id);
      if (!found) {
        const source = graphOf(anim, id);
        found = {source, machine: buildGraph({fps: anim.fps, nodes: source.nodes, edges: source.edges}), hash: graphHash(anim, id)};
        built.set(id, found);
      }
      return found;
    },
  };
}

// The edge a machine plays in `source` and its shown step (S1), or
// [null, 0] while it plays none.
function playing(source, state) {
  const position = state.position;
  if (position.kind !== 'edge') return [null, 0];
  const edge = source.edges[position.edge];
  return [edge, position.reversed ? edge.steps - 1 - position.step : position.step];
}

// The inputs of a live layer's child machine at (edge, step) (S9 step 5.3).
function childInputs(anim, layer, edge, step, P, parentRate, randomize) {
  return {
    state: layerValue(anim, layer, 'state', edge, step, P) ?? '',
    urgency: layer.urgency ?? 1,
    rate: clamp(parentRate * layerValue(anim, layer, 'rate', edge, step, P), 0, MAX_RATE),
    loop: layer.loop ?? true,
    randomize,
  };
}

// S9 tickTree: advances the machine of graph `g` and, under it, one child
// machine per live layer, all by the same dt. Returns the new state; the
// input state is not modified.
export function tickTree(anim, g, state, inputs, dt, P) {
  return tickGraph(playback(anim), g, state, inputs, dt, P);
}

function tickGraph(context, g, state, inputs, dt, P) {
  const {anim} = context, {source, machine} = context.graph(g);
  const values = completeParameters(source, P);
  const next = tick(machine, state, inputs, dt).state;
  const [edge, step] = playing(source, next);
  const parentRate = clamp(inputs.rate ?? 1, 0, MAX_RATE);
  const randomize = inputs.randomize ?? false;
  const children = [];
  // Bottom to top; the child of a layer that is gone, or no longer live,
  // is dropped.
  for (const layer of source.layers) {
    if (layer.kind !== 'live') continue;
    const {hash} = context.graph(layer.graph);
    let child = next.children.get(layer.id);
    if (!child || child.graph !== layer.graph || child.hash !== hash) {
      child = {graph: layer.graph, hash, started: next.starts, state: createMachineState(childSeed(next.seed, layer.id))};
    }
    if (entryOf(edge, layer)?.restart === true && child.started !== next.starts) {
      child.state = createMachineState(childSeed(next.seed, layer.id));
    }
    child.started = next.starts;
    const childValues = layerParameters(anim, layer, edge, step, values);
    child.state = tickGraph(context, layer.graph, child.state, childInputs(anim, layer, edge, step, values, parentRate, randomize), dt, childValues);
    children.push([layer.id, child]);
  }
  // In layer id order, as Rust's BTreeMap keeps them.
  next.children = new Map(children.sort((a, b) => a[0] - b[0]));
  return next;
}

// The call-site state of a format 2 animation (S13): the root machine with
// its children, the seed it started from, and graph_hash(main) of the
// metadata it plays, which rule 11 compares.
export function createAnimationState(anim, seed) {
  return {seed: seed >>> 0, hash: graphHash(anim, 0), state: createMachineState(seed)};
}

// One rendered frame at the call site: `anim` may be an edited copy of the
// metadata the state played (a hot reload, or an edit in the editor). Rule
// 11 restarts the whole tree when graph_hash(main) changed; otherwise every
// child keeps its state, and tickTree resets a child alone when its layer's
// graph or that graph's structure changed (S11). Returns the new state.
export function advanceAnimation(animation, anim, inputs, dt, P) {
  const hash = graphHash(anim, 0);
  const state = hash === animation.hash ? animation.state : createMachineState(animation.seed);
  return {seed: animation.seed, hash, state: tickTree(anim, 0, state, inputs, dt, P)};
}

const opacityByte = opacity => Math.floor(clamp(opacity, 0, 1) * 255 + 0.5);
const tooSmall = scale => scale > -MIN_DRAWN_SCALE && scale < MIN_DRAWN_SCALE;

// S7 for the main graph: the entries the root machine of `state` shows, or
// none while it plays no edge. P holds the main graph's parameter values.
// With `g`, a subgraph's id, the same for a machine that plays that graph
// at the root, as the editor's Play graph does inside a subgraph (6.9).
export function drawEntries(anim, state, P, g = 0) {
  const source = graphOf(anim, g);
  const [edge, step] = playing(source, state);
  if (!edge) return [];
  const out = [];
  visit(anim, source, edge, step, completeParameters(source, P), IDENTITY, 1, null, state, out);
  return out;
}

// S12: the entries of step `step` of edge `edgeId` of graph `g` as if the
// edge had just started, with live layers shown by simulateEdge. Pass the
// simulation when drawing several steps of one edge.
export function edgeEntries(anim, g, edgeId, step, P, simulation = simulateEdge(anim, g, edgeId, P)) {
  const source = graphOf(anim, g);
  const edge = source.edges.find(candidate => candidate.id === edgeId);
  const out = [];
  visit(anim, source, edge, step, completeParameters(source, P), IDENTITY, 1, null, {children: simulation[step]}, out);
  return out;
}

// S12 steps 1 to 3: the child machines of graph `g`'s live layers through
// edge `edgeId`, each started fresh and ticked once per step with the
// inputs of that step. Returns one child map per step, as tickTree keeps
// them. Only inputs carry over from S9: restart has no effect here.
export function simulateEdge(anim, g, edgeId, P) {
  const context = playback(anim), source = graphOf(anim, g);
  const edge = source.edges.find(candidate => candidate.id === edgeId);
  const values = completeParameters(source, P);
  const live = source.layers.filter(layer => layer.kind === 'live');
  const children = new Map(live.map(layer => [layer.id, {
    graph: layer.graph, hash: context.graph(layer.graph).hash, started: 0,
    state: createMachineState(childSeed(ZERO_SEED_REPLACEMENT, layer.id)),
  }]).sort((a, b) => a[0] - b[0]));
  const steps = [];
  for (let step = 0; step < edge.steps; step++) {
    const dt = step === 0 ? 0 : 1 / anim.fps;
    for (const layer of live) {
      const child = children.get(layer.id);
      const childValues = layerParameters(anim, layer, edge, step, values);
      child.state = tickGraph(context, layer.graph, child.state, childInputs(anim, layer, edge, step, values, 1, false), dt, childValues);
    }
    steps.push(new Map([...children].map(([id, child]) => [id, {...child}])));
  }
  return steps;
}

// S7 visit(G, E, s, P, C, op, tint, mstate): appends the entries of graph
// `source` at shown step `step` of `edge` to `out`, its world matrices in
// container `container`. `mstate` is the machine state whose children show
// the live layers (null inside a clip, which has none).
function visit(anim, source, edge, step, P, container, op, tint, mstate, out) {
  const locals = localsOf(anim, edge, step, P);
  const world = worlds(source, locals, container);
  for (const layer of source.layers) {
    if (layer.guide !== true) emit(anim, source, layer, edge, step, P, world, op, tint, mstate, out);
  }
}

// W_C(L) for the layers of `source`, memoised for one container: a layer's
// local matrix under its parent's world matrix, or under the container at
// the root of its chain. Parents carry transform only.
function worlds(source, locals, container) {
  const memo = new Map();
  const world = layer => {
    let matrix = memo.get(layer.id);
    if (!matrix) {
      const parent = layer.parent ?? null;
      const outer = parent === null ? container : world(source.layers.find(candidate => candidate.id === parent));
      matrix = compose(outer, locals(layer));
      memo.set(layer.id, matrix);
    }
    return matrix;
  };
  world.container = container;
  world.locals = locals;
  return world;
}

// S5 local(L) at (E, s) for the layers of one graph, memoised. It does not
// depend on the container, so every copy that re-roots a parent chain
// composes the same values again rather than sampling them again.
function localsOf(anim, edge, step, P) {
  const memo = new Map();
  return layer => {
    let matrix = memo.get(layer.id);
    if (!matrix) {
      const value = property => layerValue(anim, layer, property, edge, step, P);
      const pivot = layer.pivot ?? [anim.width / 2, anim.height / 2];
      matrix = localMatrix({x: value('x'), y: value('y'), rotation: value('rotation'), scale_x: value('scale_x'), scale_y: value('scale_y')}, pivot);
      memo.set(layer.id, matrix);
    }
    return matrix;
  };
}

// S7 steps 1 to 3 for one layer, with `world` giving W_C of the container in
// force. A copy emits its source here too, under its own container.
function emit(anim, source, layer, edge, step, P, world, op, tint, mstate, out) {
  const entry = entryOf(edge, layer);
  if (entry?.hidden === true) return;
  const value = property => layerValue(anim, layer, property, edge, step, P);
  if (tooSmall(value('scale_x')) || tooSmall(value('scale_y'))) return;
  const opacity = op * value('opacity');
  switch (layer.kind) {
    case 'drawing': {
      const cel = entry ? entry.cels[step] : null;
      if (cel !== null) item(cel, world(layer), opacity, tint, out);
      return;
    }
    case 'clip': {
      const cel = entry ? entry.cels[step] : null;
      if (cel === null) return;
      const instance = graphOf(anim, layer.graph);
      const clipEdge = instance.edges.find(candidate => candidate.id === entry.edge);
      const values = layerParameters(anim, layer, edge, step, P);
      group(opacity, (inner, body) => visit(anim, instance, clipEdge, cel, values, world(layer), inner, tint, null, body), out);
      return;
    }
    case 'live': {
      const child = mstate?.children.get(layer.id);
      if (!child || child.graph !== layer.graph) return;
      const instance = graphOf(anim, layer.graph);
      const [childEdge, childStep] = playing(instance, child.state);
      if (!childEdge) return;
      const values = layerParameters(anim, layer, edge, step, P);
      group(opacity, (inner, body) => visit(anim, instance, childEdge, childStep, values, world(layer), inner, tint, child.state, body), out);
      return;
    }
    case 'copy': {
      // The source keeps its own parent chain, re-rooted at the copy's
      // container; the outermost tint wins.
      const container = compose(world.container, world.locals(layer));
      const sourceLayer = source.layers.find(candidate => candidate.id === layer.source);
      const sourceWorld = worlds(source, world.locals, container);
      const copyTint = tint ?? layer.tint ?? null;
      group(opacity, (inner, body) => emit(anim, source, sourceLayer, edge, step, P, sourceWorld, inner, copyTint, mstate, body), out);
      return;
    }
  }
}

function item(cel, matrix, opacity, tint, out) {
  const op8 = opacityByte(opacity);
  const inverse = op8 === 0 ? null : quantizedInverse(matrix);
  if (inverse) out.push(['item', cel, ...inverse, op8, tint ?? null]);
}

// S7 group(o, body): nothing at op8 0, the body inline at 255, and otherwise
// a group of the body drawn at full opacity, when it shows anything.
function group(opacity, body, out) {
  const op8 = opacityByte(opacity);
  if (op8 === 0) return;
  if (op8 === 255) {
    body(opacity, out);
    return;
  }
  const inner = [];
  body(1, inner);
  if (inner.length) out.push(['group', op8, inner]);
}
