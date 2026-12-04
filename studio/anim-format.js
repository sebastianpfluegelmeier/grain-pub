// Encode and decode .grainanim files (docs/animation-graph-plan.md section 3,
// and docs/vector-animation-design.md section 9 for vector animations).
// Validation matches parse_header, parse_metadata and parse_vector_metadata in
// src/animgraph.rs; the shared cases in tests/fixtures/animgraph/validation
// keep the two in step.

import {checkParameters, checkShape, trackNames, sliderRange, MIN_EDGE_LENGTH, MAX_EDGE_LENGTH, MAX_SHAPES, MAX_PARAMETERS} from './anim-vector.js';
import {validateLayeredMetadata, MAX_LAYERED_METADATA_BYTES, MAX_LAYERS, MAX_GRAPHS, MAX_GRAPH_DEPTH, MAX_LAYER_VISITS, MAX_PIXEL_VISITS,
  MAX_MACHINES, MAX_KEYFRAMES, MAX_ASSIGNMENTS, MAX_COORDINATE, MAX_SCALE, MAX_ROTATION_VALUE, PROPERTIES} from './anim-layers.js';

export const MAGIC = 'TGAG';
// Format 1, and format 2 (docs/animation-suite.md 3.1), which this build
// writes when a pixel document needs it (3.2).
export const VERSION = 1;
export const LAYERED_VERSION = 2;
export const HEADER_LEN = 20;
export const MAX_SIDE = 512;
export const MAX_FRAMES = 4096;
export const MAX_PIXEL_BYTES = 32 * 1024 * 1024;
export const MAX_METADATA_BYTES = 1024 * 1024;
// A vector animation keeps all its content in the metadata.
export const MAX_VECTOR_METADATA_BYTES = 8 * 1024 * 1024;
export const MAX_NODES = 256;
export const MAX_EDGES = 1024;
export const MAX_NODE_ID = 65535;
export const MAX_EDGE_FRAMES = 1024;
export const MAX_NAME_LEN = 64;
// The header's format byte: bytes per pixel, or 0 for a vector animation,
// which has no pixel frames.
export const FORMAT_BYTES = {vector: 0, field: 1, matte: 2, image: 4};
const FORMAT_NAMES = {0: 'vector', 1: 'field', 2: 'matte', 4: 'image'};
export const metadataLimit = (format, version = VERSION) => format === 'vector' ? MAX_VECTOR_METADATA_BYTES
  : version === LAYERED_VERSION ? MAX_LAYERED_METADATA_BYTES : MAX_METADATA_BYTES;
const NAME_PATTERN = /^[A-Za-z0-9 _-]*$/;

const fail = message => { throw new Error(message); };
// Any integral number is accepted, so 12 and 12.0 read the same here and in
// Rust, where serde_json keeps them apart.
const integerIn = (value, min, max) => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Arrays and objects nest at most this deep in metadata, the root counting
// as 1: serde_json refuses one level more (docs/animation-suite.md 3.1).
export const MAX_METADATA_DEPTH = 127;
export const METADATA_TOO_DEEP = `animation metadata is not valid JSON: arrays and objects nest more than ${MAX_METADATA_DEPTH} deep`;
export const METADATA_NUMBER_OVERFLOW = 'animation metadata is not valid JSON: a number is too large for a 64-bit float';
export const METADATA_LONE_SURROGATE = 'animation metadata is not valid JSON: a \\u escape is an unpaired surrogate';

// Parses metadata text as every port does (3.1): the text checks, then
// JSON.parse, whose own message a syntax error keeps.
export function parseMetadataText(text) {
  checkMetadataText(text);
  try {
    return JSON.parse(text);
  } catch (error) {
    return fail(`animation metadata is not valid JSON: ${error.message}`);
  }
}

// The metadata text checks of 3.1, as check_metadata_text in
// src/animgraph.rs: serde_json refuses deep nesting, numbers that overflow
// f64 and unpaired surrogate escapes, which JSON.parse takes. Over the whole
// text, nesting fails first, then numbers, then escapes. Outside strings, a
// number is a maximal run of -+.0123456789eE, and one that parses to an
// infinite value overflows (a run that does not parse is left to
// JSON.parse). Inside strings, a \u escape of D800-DBFF must be followed at
// once by one of DC00-DFFF, and one of DC00-DFFF may not stand alone.
function checkMetadataText(text) {
  let depth = 0, overflow = false;
  const string = {lone: false};
  for (let index = 0; index < text.length;) {
    const code = text.charCodeAt(index);
    if (code === 0x22) {
      index = skipString(text, index + 1, string);
      continue;
    }
    if (code === 0x5B || code === 0x7B) {
      if (++depth > MAX_METADATA_DEPTH) fail(METADATA_TOO_DEEP);
    } else if (code === 0x5D || code === 0x7D) {
      depth--;
    } else if (isNumberCode(code)) {
      const start = index;
      while (index < text.length && isNumberCode(text.charCodeAt(index))) index++;
      const token = text.slice(start, index);
      // Without an exponent, fewer than 309 characters stay below 1e308.
      if ((token.length >= 309 || /[eE]/.test(token)) && Math.abs(Number(token)) === Infinity) overflow = true;
      continue;
    }
    index++;
  }
  if (overflow) fail(METADATA_NUMBER_OVERFLOW);
  if (string.lone) fail(METADATA_LONE_SURROGATE);
}

// - + . 0-9 e E
const isNumberCode = code => code === 0x2D || code === 0x2B || code === 0x2E || (code >= 0x30 && code <= 0x39) || code === 0x65 || code === 0x45;

// Skips a string from just after its opening quote to just after its
// closing one (or the end of the text), noting an unpaired surrogate escape.
function skipString(text, index, string) {
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code === 0x22) return index + 1;
    if (code !== 0x5C) {
      index++;
      continue;
    }
    const unit = unicodeEscape(text, index);
    if (unit === null) {
      index += 2;
    } else if (unit >= 0xD800 && unit <= 0xDBFF) {
      const next = unicodeEscape(text, index + 6);
      const low = next !== null && next >= 0xDC00 && next <= 0xDFFF;
      if (!low) string.lone = true;
      index += low ? 12 : 6;
    } else {
      if (unit >= 0xDC00 && unit <= 0xDFFF) string.lone = true;
      index += 6;
    }
  }
  return index;
}

// The code unit of a \uXXXX escape at `index`, or null.
function unicodeEscape(text, index) {
  const escape = text.slice(index, index + 6);
  return /^\\u[0-9A-Fa-f]{4}$/.test(escape) ? parseInt(escape.slice(2), 16) : null;
}

// A name is optional: the empty string is a node without one.
export function validNodeName(name) {
  return typeof name === 'string' && name.length <= MAX_NAME_LEN
    && NAME_PATTERN.test(name) && !name.startsWith(' ') && !name.endsWith(' ');
}

// Reads the fixed header, in the order of docs/animation-suite.md 3.1, with
// the messages every port shares. The total length is checked by readAnimation.
export function parseHeader(bytes) {
  if (bytes.length < HEADER_LEN) fail('animation file is shorter than its 20-byte header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== MAGIC) fail('not an animation graph file (magic is not TGAG)');
  const version = view.getUint16(4, true);
  if (version !== VERSION && version !== LAYERED_VERSION) {
    fail(`unsupported animation format version ${version}${version > LAYERED_VERSION ? '; it was saved by a newer TinyGrain' : ''}`);
  }
  const format = FORMAT_NAMES[bytes[6]] ?? fail(`unknown animation pixel format ${bytes[6]}`);
  if (version === LAYERED_VERSION && format === 'vector') fail('vector animations are version 1');
  if (bytes[7] !== 0) fail('animation header reserved byte is not 0');
  const header = {
    version,
    format,
    width: view.getUint16(8, true),
    height: view.getUint16(10, true),
    frameCount: view.getUint32(12, true),
    metadataLength: view.getUint32(16, true),
  };
  for (const label of ['width', 'height']) {
    if (header[label] < 1 || header[label] > MAX_SIDE) fail(`animation ${label} ${header[label]} is outside 1..${MAX_SIDE}`);
  }
  if (header.frameCount > MAX_FRAMES) fail(`animation has ${header.frameCount} frames, more than ${MAX_FRAMES}`);
  if (format === 'vector' && header.frameCount !== 0) fail(`a vector animation has no pixel frames, but its header counts ${header.frameCount}`);
  if (frameBytes(header) * header.frameCount > MAX_PIXEL_BYTES) fail('animation pixels exceed 32 MiB');
  const limit = metadataLimit(format, version);
  if (header.metadataLength > limit) fail(`animation metadata exceeds ${limit / (1024 * 1024)} MiB`);
  return header;
}

export function frameBytes({format, width, height}) {
  return width * height * FORMAT_BYTES[format];
}

// Checks parsed metadata against section 3.3. `frameCount` is the pool size;
// `format` is the header's format, and 'vector' checks vector metadata.
// Version 2 is format 2 metadata (anim-layers.js), whose work bound (R5)
// needs the canvas: the header's `{width, height}`.
export function validateMetadata(meta, frameCount, format = 'image', version = VERSION, canvas = {width: 1, height: 1}) {
  if (version === LAYERED_VERSION) {
    if (format === 'vector') fail('vector animations are version 1');
    validateLayeredMetadata(meta, frameCount, format, canvas);
    return;
  }
  if (format === 'vector') {
    validateVectorMetadata(meta);
    return;
  }
  if (!isObject(meta)) fail('animation metadata must be a JSON object');
  for (const key of ['fps', 'nodes', 'edges']) if (!(key in meta)) fail(`animation metadata is missing \`${key}\``);
  if (!integerIn(meta.fps, 1, 60)) fail('animation fps must be an integer from 1 to 60');
  if (!Array.isArray(meta.nodes)) fail('animation metadata `nodes` must be an array');
  if (!Array.isArray(meta.edges)) fail('animation metadata `edges` must be an array');
  checkNodes(meta.nodes);
  for (const edge of meta.edges) {
    checkEdgeFields(edge, ['frames']);
    if (!Array.isArray(edge.frames)) fail(`animation edge ${edge.id} \`frames\` must be an array`);
    for (const frame of edge.frames) {
      if (!integerIn(frame, 0, frameCount - 1)) fail(`animation edge ${edge.id} refers to a frame outside the ${frameCount}-frame pool`);
    }
    checkFlags(edge);
  }
  checkGraph(meta, edge => {
    if (edge.frames.length < 1 || edge.frames.length > MAX_EDGE_FRAMES) fail(`animation edge ${edge.id} must have 1 to ${MAX_EDGE_FRAMES} frames`);
  });
}

function checkNodes(nodes) {
  for (const node of nodes) {
    if (!isObject(node)) fail('animation node must be an object');
    if (!('id' in node)) fail('animation metadata is missing `id`');
    if (!integerIn(node.id, 0, MAX_NODE_ID)) fail('animation node id must be an integer from 0 to 65535');
    if (!('name' in node)) fail('animation metadata is missing `name`');
    if (typeof node.name !== 'string') fail('animation node name must be a string');
  }
}

function checkEdgeFields(edge, keys) {
  if (!isObject(edge)) fail('animation edge must be an object');
  for (const key of ['id', 'from', 'to', ...keys, 'bidirectional', 'cancelable']) {
    if (!(key in edge)) fail(`animation metadata is missing \`${key}\``);
  }
  if (!integerIn(edge.id, 0, 0xFFFFFFFF)) fail('animation edge id must be a non-negative 32-bit integer');
  for (const key of ['from', 'to']) {
    if (!integerIn(edge[key], 0, MAX_NODE_ID)) fail(`animation edge ${edge.id} \`${key}\` is not a node id`);
  }
}

function checkFlags(edge) {
  for (const key of ['bidirectional', 'cancelable']) {
    if (typeof edge[key] !== 'boolean') fail(`animation edge \`${key}\` must be true or false`);
  }
}

// The cross-references shared by both kinds; `checkContent(edge)` adds the
// rules for what an edge holds.
function checkGraph(meta, checkContent) {
  if (meta.nodes.length > MAX_NODES) fail(`animation has more than ${MAX_NODES} nodes`);
  if (meta.edges.length > MAX_EDGES) fail(`animation has more than ${MAX_EDGES} edges`);
  const ids = new Set(), names = new Set();
  for (const node of meta.nodes) {
    if (!validNodeName(node.name)) fail(`animation node name \`${node.name}\` is not allowed`);
    if (ids.has(node.id)) fail(`animation node id ${node.id} is used twice`);
    if (node.name !== '' && names.has(node.name)) fail(`animation node name \`${node.name}\` is used twice`);
    ids.add(node.id); names.add(node.name);
  }
  const edgeIds = new Set();
  for (const edge of meta.edges) {
    if (edgeIds.has(edge.id)) fail(`animation edge id ${edge.id} is used twice`);
    edgeIds.add(edge.id);
    checkContent(edge);
    if (!ids.has(edge.from)) fail(`animation edge ${edge.id} starts at a missing node`);
    if (!ids.has(edge.to)) fail(`animation edge ${edge.id} ends at a missing node`);
  }
}

// Vector metadata: parameters, nodes, and edges with a length and shapes in
// place of frames (section 11 of docs/vector-animation-design.md).
export function validateVectorMetadata(meta) {
  if (!isObject(meta)) fail('animation metadata must be a JSON object');
  for (const key of ['parameters', 'nodes', 'edges']) if (!(key in meta)) fail(`animation metadata is missing \`${key}\``);
  checkParameters(meta.parameters);
  if (!Array.isArray(meta.nodes)) fail('animation metadata `nodes` must be an array');
  if (!Array.isArray(meta.edges)) fail('animation metadata `edges` must be an array');
  checkNodes(meta.nodes);
  const parameters = new Set(meta.parameters.map(parameter => parameter.name));
  for (const edge of meta.edges) {
    checkEdgeFields(edge, ['length', 'shapes']);
    if (typeof edge.length !== 'number') fail(`animation edge ${edge.id} \`length\` must be a number`);
    if (!(edge.length >= MIN_EDGE_LENGTH && edge.length <= MAX_EDGE_LENGTH)) {
      fail(`animation edge ${edge.id} length must be from ${MIN_EDGE_LENGTH} to ${MAX_EDGE_LENGTH} seconds`);
    }
    if (!Array.isArray(edge.shapes)) fail(`animation edge ${edge.id} \`shapes\` must be an array`);
    for (const shape of edge.shapes) checkShape(edge.id, shape, edge.length, parameters);
    checkFlags(edge);
  }
  checkGraph(meta, edge => {
    if (edge.shapes.length > MAX_SHAPES) fail(`animation edge ${edge.id} has more than ${MAX_SHAPES} shapes`);
  });
}

// Copies of vector content with exactly the fields of the file, tracks in
// the order of trackNames and colours in lowercase. Used for decoding and
// encoding, so a decoded file encodes to the same bytes.
function copyShape(shape) {
  const points = shape.kind === 'polygon' ? shape.points : 0;
  const keyframe = ({t, v, curve}) => ({t, v: typeof v === 'string' ? v.toLowerCase() : v, ...(curve ? {curve: curve.slice()} : {})});
  return {
    kind: shape.kind,
    ...(shape.kind === 'polygon' ? {points} : {}),
    tracks: Object.fromEntries(trackNames(shape.kind, points).map(name => [name, shape.tracks[name].map(keyframe)])),
    assignments: shape.assignments.map(({property, parameter, factor}) => ({property, parameter, factor})),
  };
}

// The slider range is editor-only and ignored by the runtime, so a missing or
// unusable one gets a default instead of rejecting the file.
const copyParameter = parameter => ({name: parameter.name, default: parameter.default, ...sliderRange(parameter.default, parameter.min, parameter.max)});

// The layer a format 1 file holds implicitly, and the one a new document
// starts with (docs/animation-suite.md 3.13).
export function drawingLayer(id = 0, name = '') {
  return {id, name, kind: 'drawing', guide: false, pivot: null, parent: null, values: {}, assignments: []};
}

// The editor document (docs/animation-suite.md 3.13) of format 1 pixel
// metadata: one unnamed drawing layer whose cels are each edge's frames.
// Frame ids are kept as they are, so they may be pool indices or any other
// keys of `pixels`. Editor-only fields are ignored by the runtime, so missing
// or malformed values get defaults here instead of rejecting a file Rust
// accepts. The metadata is not validated; decodeAnimation does that first.
export function docFromV1Metadata(meta, {format = 'image', width = 1, height = 1, pixels = new Map()} = {}) {
  const nodes = nodesOf(meta);
  const edges = meta.edges.map(edge => ({
    id: edge.id, name: '', from: edge.from, to: edge.to,
    bidirectional: edge.bidirectional, cancelable: edge.cancelable,
    steps: edge.frames.length, content: [{layer: 0, hidden: false, tracks: {}, cels: edge.frames.slice()}],
  }));
  return {
    format, width, height, fps: meta.fps,
    parameters: [], layers: [drawingLayer(0)], nodes, edges, graphs: [],
    nextNodeId: nextId(meta.next_node_id, nodes),
    nextEdgeId: nextId(meta.next_edge_id, edges),
    nextLayerId: 1, nextGraphId: 1,
    palette: paletteOf(meta.palette),
    pixels,
  };
}

const coordinate = value => typeof value === 'number' && Number.isFinite(value) ? value : 0;
const nodesOf = meta => meta.nodes.map(node => ({id: node.id, name: node.name, x: coordinate(node.x), y: coordinate(node.y)}));
// One above every id in `items`, or the file's own counter when it is
// higher; never below `least`. A loop, not a spread: a format 2 file holds
// up to 65 × 1024 edges.
function nextId(value, items, least = 0) {
  let next = Number.isInteger(value) && value > least ? value : least;
  for (const item of items) if (item.id + 1 > next) next = item.id + 1;
  return next;
}
const paletteOf = palette => Array.isArray(palette) ? palette.filter(color => typeof color === 'string') : [];

// Runs every check on a whole file, as parse_file in Rust and validate in
// animations.py do, and returns its header and parsed metadata.
export function readAnimation(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const header = parseHeader(bytes);
  const expected = HEADER_LEN + header.metadataLength + frameBytes(header) * header.frameCount;
  if (bytes.length !== expected) fail(`animation file is ${bytes.length} bytes, expected ${expected}`);
  let text;
  try {
    // ignoreBOM keeps a leading byte order mark in the text so JSON.parse
    // rejects it, as serde_json does.
    text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes.subarray(HEADER_LEN, HEADER_LEN + header.metadataLength));
  } catch (error) {
    fail(`animation metadata is not valid JSON: ${error.message}`);
  }
  const meta = parseMetadataText(text);
  validateMetadata(meta, header.frameCount, header.format, header.version, header);
  return {header, meta};
}

// The details a host lists for a file (docs/animation-suite.md 3.14), as
// _info in animations.py gives them: the header's, the main graph's fps and
// nodes, the subgraphs, and the parameters of a vector or format 2 file.
// `meta` is the file's metadata or its editor document, whose fields read the
// same. Only format 2 has subgraphs: in a format 1 or vector file `graphs` is
// an unknown key (3.1), which is never read, whatever it holds.
export function animationInfo(header, meta) {
  const layered = header.version === LAYERED_VERSION;
  const info = {format: header.format, width: header.width, height: header.height, frames: header.frameCount, version: header.version};
  if (header.format !== 'vector') info.fps = meta.fps;
  info.nodes = meta.nodes.map(({id, name}) => ({id, name}));
  info.graphs = layered ? (meta.graphs ?? []).map(({id, name}) => ({id, name})) : [];
  if (header.format === 'vector' || layered) {
    info.parameters = (meta.parameters ?? []).map(parameter => ({name: parameter.name, default: parameter.default}));
  }
  return info;
}

// Decodes a file into the editor document (docs/animation-suite.md 3.13).
// Frame ids are the pool indices; every pool frame is kept, referenced or
// not. Image frames are Uint8ClampedArray so they can back an ImageData
// directly. A format 1 pixel file decodes through docFromV1Metadata, a format
// 2 file through docFromV2Metadata. A vector file decodes to {format:
// 'vector', width, height, parameters, nodes, edges with length and shapes,
// nextNodeId, nextEdgeId, palette, pixels: empty Map}. Every file is read
// through readAnimation first, so an invalid one gives its own error.
// Whether the editor can edit what it decoded is editRefusal's question.
export function decodeAnimation(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const {header, meta} = readAnimation(bytes);
  const size = frameBytes(header);
  const Pixels = header.format === 'image' ? Uint8ClampedArray : Uint8Array;
  const pixels = new Map();
  const start = HEADER_LEN + header.metadataLength;
  for (let index = 0; index < header.frameCount; index++) {
    pixels.set(index, new Pixels(bytes.slice(start + index * size, start + (index + 1) * size).buffer));
  }
  const {format, width, height} = header;
  if (header.version === LAYERED_VERSION) return docFromV2Metadata(meta, {format, width, height, pixels});
  if (format !== 'vector') return docFromV1Metadata(meta, {format, width, height, pixels});
  const nodes = nodesOf(meta);
  const edges = meta.edges.map(edge => ({
    id: edge.id, from: edge.from, to: edge.to,
    bidirectional: edge.bidirectional, cancelable: edge.cancelable,
    length: edge.length, shapes: edge.shapes.map(copyShape),
  }));
  return {
    format, width, height,
    parameters: meta.parameters.map(copyParameter),
    nodes,
    edges,
    nextNodeId: nextId(meta.next_node_id, nodes),
    nextEdgeId: nextId(meta.next_edge_id, edges),
    palette: paletteOf(meta.palette),
    pixels,
  };
}

// Format 2 (docs/animation-suite.md 3.3 to 3.13) -------------------------------

const isInstance = layer => layer?.kind === 'clip' || layer?.kind === 'live';
const PARAM = 'param.';

// `names` in the property order of 3.12: the properties of 3.8, then
// `param.<name>` in the order of the instance graph's `parameters`. Names
// outside that order follow in their own order, so the validator still sees
// (and refuses) them.
function propertyOrder(names, instanceParameters = []) {
  const order = [...PROPERTIES, ...instanceParameters.map(parameter => PARAM + parameter.name)];
  const known = order.filter(name => names.includes(name));
  return [...known, ...names.filter(name => !order.includes(name))];
}

// A copy of a `values` or `tracks` object in property order, each value
// copied by `copy`.
function inPropertyOrder(object, instance, copy) {
  return Object.fromEntries(propertyOrder(Object.keys(object ?? {}), instance?.parameters).map(name => [name, copy(object[name])]));
}

// Keyframes as the format writes them: t, v and a curve only when one is
// set, so a linear key has no `curve` key in the document either.
const copyKey = ({t, v, curve}) => curve === undefined || curve === null ? {t, v} : {t, v, curve: Array.isArray(curve) ? curve.slice() : curve};
const copyTrack = track => Array.isArray(track) ? track.map(copyKey) : track;

// A clip's generator (6.6, editor-only): {start, mode, rate, from, to} with
// a string mode and finite numbers, or null when the file holds anything else.
function generatorOf(value) {
  if (!isObject(value) || typeof value.mode !== 'string') return null;
  if (!['start', 'rate', 'from', 'to'].every(name => Number.isFinite(value[name]))) return null;
  return {start: value.start, mode: value.mode, rate: value.rate, from: value.from, to: value.to};
}

// A subgraph's origin (6.6, editor-only): {folder, path, revision, edges:
// [[src, local]], graphs: [[src, local]]}, or null.
function originOf(value) {
  const pairs = list => Array.isArray(list) && list.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(Number.isInteger));
  if (!isObject(value) || !['folder', 'path', 'revision'].every(name => typeof value[name] === 'string')) return null;
  if (!pairs(value.edges) || !pairs(value.graphs)) return null;
  const copy = list => list.map(pair => pair.slice());
  return {folder: value.folder, path: value.path, revision: value.revision, edges: copy(value.edges), graphs: copy(value.graphs)};
}

// The editor document of valid format 2 metadata (3.13). Optional keys take
// their defaults and editor-only ones are kept only when well formed, so
// a file the encoder wrote decodes to a document that encodes back to the
// same bytes. Content stays sparse and in the file's order.
export function docFromV2Metadata(meta, {format = 'image', width = 1, height = 1, pixels = new Map()} = {}) {
  const graphs = (meta.graphs ?? []).map(graph => {
    const body = graphBodyOf(graph, meta.graphs);
    return {id: graph.id, name: graph.name, parameters: (graph.parameters ?? []).map(copyParameter), ...body,
      nextNodeId: nextId(graph.next_node_id, body.nodes), nextLayerId: nextId(graph.next_layer_id, body.layers), origin: originOf(graph.origin)};
  });
  const main = graphBodyOf(meta, meta.graphs ?? []);
  const edges = [main, ...graphs].flatMap(graph => graph.edges);
  return {
    format, width, height, fps: meta.fps,
    parameters: (meta.parameters ?? []).map(copyParameter),
    ...main,
    graphs,
    nextNodeId: nextId(meta.next_node_id, main.nodes),
    nextEdgeId: nextId(meta.next_edge_id, edges),
    nextLayerId: nextId(meta.next_layer_id, main.layers),
    nextGraphId: nextId(meta.next_graph_id, graphs, 1),
    palette: paletteOf(meta.palette),
    pixels,
  };
}

// The layers, nodes and edges of one graph of the file; `subgraphs` are the
// file's, for the parameter order of instance layers.
function graphBodyOf(graph, subgraphs = []) {
  const instanceOf = layer => isInstance(layer) ? subgraphs.find(other => other.id === layer.graph) : null;
  const layers = graph.layers.map(layer => layerOf(layer, instanceOf(layer)));
  const byId = new Map(graph.layers.map(layer => [layer.id, layer]));
  const edges = graph.edges.map(edge => ({
    id: edge.id, name: edge.name ?? '', from: edge.from, to: edge.to,
    bidirectional: edge.bidirectional, cancelable: edge.cancelable, steps: edge.steps,
    content: (edge.content ?? []).map(entry => contentEntryOf(entry, byId.get(entry.layer), instanceOf(byId.get(entry.layer)))),
  }));
  return {layers, nodes: nodesOf(graph), edges};
}

function layerOf(layer, instance) {
  const out = {
    id: layer.id, name: layer.name ?? '', kind: layer.kind, guide: layer.guide ?? false,
    pivot: layer.pivot == null ? null : layer.pivot.slice(), parent: layer.parent ?? null,
    values: inPropertyOrder(layer.values, instance, value => value),
    assignments: (layer.assignments ?? []).map(({property, parameter, factor}) => ({property, parameter, factor})),
  };
  if (isInstance(layer)) out.graph = layer.graph;
  if (layer.kind === 'live') Object.assign(out, {urgency: layer.urgency ?? 1, loop: layer.loop ?? true});
  if (layer.kind === 'copy') Object.assign(out, {source: layer.source, tint: layer.tint == null ? null : layer.tint.slice()});
  return out;
}

// The keys of 3.13's Content for the layer's kind.
function contentEntryOf(entry, layer, instance) {
  const out = {layer: entry.layer, hidden: entry.hidden ?? false, tracks: inPropertyOrder(entry.tracks, instance, copyTrack)};
  if (layer.kind === 'drawing' || layer.kind === 'clip') out.cels = entry.cels.slice();
  if (layer.kind === 'clip') Object.assign(out, {edge: entry.edge, generator: generatorOf(entry.generator)});
  if (layer.kind === 'live') out.restart = entry.restart ?? false;
  return out;
}

// What the editor cannot edit yet (docs/animation-suite.md 6.10): M6 and M7
// open format 2 documents without subgraphs, clip or live layers and main
// parameters. The codec reads and writes them all; only opening one for
// editing is refused. The features in the message's order.
export const EDIT_REFUSALS = ['subgraphs', 'clip layers', 'live layers', 'parameters'];

// The message for a document the editor cannot edit yet, naming every
// feature that stops it, or null.
export function editRefusal(doc) {
  if (doc.format === 'vector') return null;
  const layers = [doc, ...(doc.graphs ?? [])].flatMap(graph => graph.layers ?? []);
  const found = {
    'subgraphs': (doc.graphs ?? []).length > 0,
    'clip layers': layers.some(layer => layer.kind === 'clip'),
    'live layers': layers.some(layer => layer.kind === 'live'),
    'parameters': (doc.parameters ?? []).length > 0,
  };
  const features = EDIT_REFUSALS.filter(feature => found[feature]);
  return features.length ? `This animation uses ${listOf(features)}, which this editor cannot edit yet.` : null;
}

// "a", "a and b", "a, b and c".
const listOf = items => items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

// What keeps a pixel document from format 1 (docs/animation-suite.md 3.2),
// in the order the save notice lists them, with the notice's text.
export const V2_REASONS = {
  'layers': 'a second layer',
  'layer-name': 'a layer name',
  'guide': 'a guide layer',
  'pivot': 'a pivot',
  'parent': 'a parent layer',
  'rest-values': 'rest values',
  'assignments': 'parameter assignments',
  'motion': 'motion keys',
  'empty-cels': 'empty cels',
  'hidden': 'a layer hidden on an edge',
  'edge-name': 'an edge name',
  'parameters': 'parameters',
  'subgraphs': 'subgraphs',
};

// The codes of V2_REASONS that apply to `doc`, in that order. Layers and
// edges are those of the main graph; anything in a subgraph is covered by
// `subgraphs`. `layers` also covers a single layer that is not a drawing
// layer, and content for a layer other than the single one. `empty-cels`
// covers a drawing layer without content on an edge, which shows nothing.
// A vector document has none: it is always format 1.
export function v2Reasons(doc) {
  if (doc.format === 'vector') return [];
  const layers = doc.layers ?? [], edges = doc.edges ?? [];
  const entries = edges.flatMap(edge => edge.content ?? []);
  const known = new Set(layers.map(layer => layer.id));
  const drawing = layers.filter(layer => layer.kind === 'drawing');
  const filled = edge => layer => {
    const cels = (edge.content ?? []).find(entry => entry.layer === layer.id)?.cels;
    return Array.isArray(cels) && !cels.includes(null);
  };
  const found = {
    'layers': layers.length !== 1 || layers[0].kind !== 'drawing' || entries.some(entry => !known.has(entry.layer)),
    'layer-name': layers.some(layer => layer.name !== ''),
    'guide': layers.some(layer => layer.guide),
    'pivot': layers.some(layer => layer.pivot != null),
    'parent': layers.some(layer => layer.parent != null),
    'rest-values': layers.some(layer => Object.keys(layer.values ?? {}).length > 0),
    'assignments': layers.some(layer => (layer.assignments ?? []).length > 0),
    'motion': entries.some(entry => Object.keys(entry.tracks ?? {}).length > 0),
    'empty-cels': edges.some(edge => !drawing.every(filled(edge))),
    'hidden': entries.some(entry => entry.hidden),
    'edge-name': edges.some(edge => (edge.name ?? '') !== ''),
    'parameters': (doc.parameters ?? []).length > 0,
    'subgraphs': (doc.graphs ?? []).length > 0,
  };
  return Object.keys(V2_REASONS).filter(code => found[code]);
}

// Whether format 1 holds the pixel document exactly (3.2), so it is saved as
// today's bytes.
export function isV1Representable(doc) {
  return FORMAT_BYTES[doc.format] > 0 && v2Reasons(doc).length === 0;
}

// The notice of 6.10 for a save that writes `doc` in format 2, naming its
// reasons in the order of V2_REASONS, or null when it is written in format
// 1. The editor shows it on the first such save of a document that was
// format 1 in the session.
export function formatNotice(doc) {
  const reasons = v2Reasons(doc).map(code => V2_REASONS[code]);
  if (!reasons.length || doc.format === 'vector') return null;
  return `This animation now uses ${listOf(reasons)} and is saved in format 2. Studio and Animator builds from before this update cannot open it. `
    + 'Undo returns it to format 1, or use Duplicate as flattened for older builds.';
}

// The drawings of a pixel document in pool order (3.12): graphs (main, then
// subgraphs in order), their edges in order, the content of their drawing
// layers in layer order, and cels in step order, each drawing once. Clip
// cels are child steps, not drawings, and are skipped like empty cels.
export function poolOrder(doc) {
  const pool = new Set();
  for (const graph of [doc, ...(doc.graphs ?? [])]) {
    const drawing = (graph.layers ?? []).filter(layer => layer.kind === 'drawing').map(layer => layer.id);
    for (const edge of graph.edges) {
      for (const layer of drawing) {
        const cels = edge.content?.find(entry => entry.layer === layer)?.cels ?? [];
        for (const id of cels) if (id !== null) pool.add(id);
      }
    }
  }
  return [...pool];
}

// Encodes an editor document. Pool indices follow first use (poolOrder), so
// a frame id used twice is stored once; unreferenced frames are dropped. A
// vector document has no frames and keeps `doc.pixels` empty. A pixel
// document is written as format 1 exactly when format 1 holds it
// (isV1Representable, docs/animation-suite.md 3.2), and as format 2
// otherwise, in the write order of 3.12.
export function encodeAnimation(doc) {
  const formatByte = FORMAT_BYTES[doc.format] ?? fail(`unknown animation pixel format ${doc.format}`);
  for (const label of ['width', 'height']) {
    if (!integerIn(doc[label], 1, MAX_SIDE)) fail(`animation ${label} ${doc[label]} is outside 1..${MAX_SIDE}`);
  }
  if (doc.format === 'vector') return encodeVector(doc);
  const pool = new Map(poolOrder(doc).map((frame, index) => [frame, index]));
  if (pool.size > MAX_FRAMES) fail(`animation has ${pool.size} frames, more than ${MAX_FRAMES}`);
  const size = frameBytes(doc);
  if (size * pool.size > MAX_PIXEL_BYTES) fail('animation pixels exceed 32 MiB');
  let version, metaBytes;
  if (isV1Representable(doc)) {
    const layer = doc.layers[0].id;
    const framesOf = edge => {
      const entries = edge.content.filter(entry => entry.layer === layer);
      if (entries.length > 1) fail(`animation edge ${edge.id} has ${entries.length} content entries for one layer`);
      const cels = entries[0].cels;
      if (cels.length !== edge.steps) fail(`animation edge ${edge.id} has ${cels.length} cels for ${edge.steps} steps`);
      return cels;
    };
    const meta = v1Metadata(doc, edge => framesOf(edge).map(frame => pool.get(frame)));
    validateMetadata(meta, pool.size);
    metaBytes = metadataBytes(meta);
    if (metaBytes.length > MAX_METADATA_BYTES) fail('animation metadata exceeds 1 MiB');
    version = VERSION;
  } else {
    const meta = layeredMetadata(doc, pool);
    validateMetadata(meta, pool.size, doc.format, LAYERED_VERSION, doc);
    metaBytes = metadataBytes(meta);
    if (metaBytes.length > MAX_LAYERED_METADATA_BYTES) fail(`animation metadata exceeds ${MAX_LAYERED_METADATA_BYTES / (1024 * 1024)} MiB`);
    version = LAYERED_VERSION;
  }
  const out = container(doc, version, formatByte, pool.size, metaBytes, size * pool.size);
  const start = HEADER_LEN + metaBytes.length;
  for (const [frame, index] of pool) {
    const data = doc.pixels.get(frame);
    if (!data) fail(`animation frame ${frame} has no pixels`);
    if (data.length !== size) fail(`animation frame ${frame} has ${data.length} bytes, expected ${size}`);
    out.set(data, start + index * size);
  }
  return out;
}

// The format 2 metadata of a pixel document (3.3 to 3.9) in the key order
// of 3.12, with `pool` mapping frame ids to pool indices (default: the
// document's pool order). Entries equal to no entry are left out, and the
// editor-only keys are written as decoding reads them (counters at least one
// above every id, finite node positions, string swatches), so every file
// written here decodes to a document that writes the same bytes again. Not
// validated: encodeAnimation does that.
export function layeredMetadata(doc, pool = new Map(poolOrder(doc).map((frame, index) => [frame, index]))) {
  const subgraphs = doc.graphs ?? [];
  const meta = {fps: doc.fps};
  if (doc.parameters?.length) meta.parameters = doc.parameters.map(copyParameter);
  Object.assign(meta, graphBodyMetadata(doc, subgraphs, pool));
  if (subgraphs.length) {
    meta.graphs = subgraphs.map(graph => {
      const out = {id: graph.id, name: graph.name};
      if (graph.parameters?.length) out.parameters = graph.parameters.map(copyParameter);
      Object.assign(out, graphBodyMetadata(graph, subgraphs, pool),
        {next_node_id: nextId(graph.nextNodeId, graph.nodes), next_layer_id: nextId(graph.nextLayerId, graph.layers)});
      const origin = originOf(graph.origin);
      if (origin) out.origin = origin;
      return out;
    });
  }
  return Object.assign(meta, {
    next_node_id: nextId(doc.nextNodeId, doc.nodes),
    next_edge_id: nextId(doc.nextEdgeId, [doc, ...subgraphs].flatMap(graph => graph.edges)),
    next_layer_id: nextId(doc.nextLayerId, doc.layers),
    next_graph_id: nextId(doc.nextGraphId, subgraphs, 1),
    palette: paletteOf(doc.palette),
  });
}

const hasKeys = object => object !== null && typeof object === 'object' && Object.keys(object).length > 0;

function graphBodyMetadata(graph, subgraphs, pool) {
  const instanceOf = layer => isInstance(layer) ? subgraphs.find(other => other.id === layer.graph) : null;
  const byId = new Map(graph.layers.map(layer => [layer.id, layer]));
  const order = new Map(graph.layers.map((layer, index) => [layer.id, index]));
  // Layer order; an entry for a layer the graph lacks goes last, where the
  // validator finds it.
  const rank = entry => order.get(entry.layer) ?? graph.layers.length;
  return {
    layers: graph.layers.map(layer => layerMetadata(layer, instanceOf(layer))),
    nodes: graph.nodes.map(node => ({id: node.id, name: node.name, x: coordinate(node.x), y: coordinate(node.y)})),
    edges: graph.edges.map(edge => {
      const out = {id: edge.id};
      if (edge.name) out.name = edge.name;
      Object.assign(out, {from: edge.from, to: edge.to, bidirectional: edge.bidirectional, cancelable: edge.cancelable, steps: edge.steps});
      const entries = (edge.content ?? []).filter(entry => !isNoEntry(entry, byId.get(entry.layer)))
        .sort((a, b) => rank(a) - rank(b));
      out.content = entries.map(entry => {
        const layer = byId.get(entry.layer);
        return contentMetadata(entry, layer, instanceOf(layer), pool);
      });
      return out;
    }),
  };
}

function layerMetadata(layer, instance) {
  const out = {id: layer.id, name: layer.name ?? '', kind: layer.kind};
  if (isInstance(layer)) out.graph = layer.graph;
  if (layer.kind === 'live') {
    if ((layer.urgency ?? 1) !== 1) out.urgency = layer.urgency;
    if (layer.loop === false) out.loop = false;
  }
  if (layer.kind === 'copy') {
    out.source = layer.source;
    if (layer.tint != null) out.tint = Array.isArray(layer.tint) ? layer.tint.slice() : layer.tint;
  }
  if (layer.guide === true) out.guide = true;
  if (layer.pivot != null) out.pivot = Array.isArray(layer.pivot) ? layer.pivot.slice() : layer.pivot;
  if (layer.parent != null) out.parent = layer.parent;
  if (hasKeys(layer.values)) out.values = inPropertyOrder(layer.values, instance, value => value);
  if (layer.assignments?.length) out.assignments = layer.assignments.map(({property, parameter, factor}) => ({property, parameter, factor}));
  return out;
}

// An entry that shows what no entry shows (3.12): a drawing or clip entry
// without a cel, a track or `hidden`, or a live or copy entry without a
// track, `hidden` or `restart`. An entry of an unknown layer is kept for
// the validator.
function isNoEntry(entry, layer) {
  if (hasKeys(entry.tracks) || entry.hidden === true) return false;
  switch (layer?.kind) {
    case 'drawing':
    case 'clip': return Array.isArray(entry.cels) && entry.cels.every(cel => cel === null);
    case 'live': return entry.restart !== true;
    case 'copy': return true;
    default: return false;
  }
}

function contentMetadata(entry, layer, instance, pool) {
  const out = {layer: entry.layer};
  const kind = layer?.kind;
  if (kind === 'clip') out.edge = entry.edge;
  if (kind === 'drawing') out.cels = Array.isArray(entry.cels) ? entry.cels.map(id => id === null ? null : pool.get(id) ?? id) : entry.cels;
  else if (kind === 'clip' || (kind === undefined && entry.cels !== undefined)) out.cels = Array.isArray(entry.cels) ? entry.cels.slice() : entry.cels;
  if (kind === 'live' && entry.restart === true) out.restart = true;
  if (entry.hidden === true) out.hidden = true;
  if (hasKeys(entry.tracks)) out.tracks = inPropertyOrder(entry.tracks, instance, copyTrack);
  const generator = kind === 'clip' ? generatorOf(entry.generator) : null;
  if (generator) out.generator = generator;
  return out;
}

// Limits (docs/animation-suite.md 3.10) ------------------------------------------
//
// limitFault(doc) answers, cheaply, whether encodeAnimation would refuse a
// pixel document for a limit, and names it for the user; checkLimits throws
// that message. Edits call it on their result before recording it, so a
// recorded document always stays within the limits a file holds: the 3.10
// counts and value ranges, the work bounds R3, R5 (with the canvas: cost ×
// width × height ≤ 2^24) and R6, the pool, and the metadata size. It does not
// check the other rules of 3.3 to 3.9, which the edits keep by construction
// and encodeAnimation checks in full.

export const METADATA_LIMIT_MESSAGE = limit => `The file would exceed ${limit / (1024 * 1024)} MiB of metadata, the most a saved animation holds`;

export function checkLimits(doc) {
  const fault = limitFault(doc);
  if (fault) fail(fault);
}

export function limitFault(doc) {
  if (doc.format === 'vector') return null;
  return countFault(doc) ?? workFault(doc) ?? poolFault(doc) ?? metadataFault(doc);
}

const graphLabel = (doc, graph, start = true) => graph === doc ? `${start ? 'T' : 't'}he main graph` : `${start ? 'S' : 's'}ubgraph ${graph.name}`;

// The counts of 3.10 and 3.3 and the rest value ranges of 3.6 and 3.8.
function countFault(doc) {
  const subgraphs = doc.graphs ?? [];
  if (subgraphs.length > MAX_GRAPHS) return `An animation can have at most ${MAX_GRAPHS} subgraphs`;
  const within = (value, limit) => typeof value !== 'number' || (value >= -limit && value <= limit);
  const ranges = {x: MAX_COORDINATE, y: MAX_COORDINATE, rotation: MAX_ROTATION_VALUE, scale_x: MAX_SCALE, scale_y: MAX_SCALE};
  for (const graph of [doc, ...subgraphs]) {
    const label = graphLabel(doc, graph);
    if (graph.layers.length > MAX_LAYERS) return `${label} would have ${graph.layers.length} layers; a graph has at most ${MAX_LAYERS}`;
    if ((graph.parameters ?? []).length > MAX_PARAMETERS) return `A graph can have at most ${MAX_PARAMETERS} parameters`;
    if (graph.nodes.length > MAX_NODES) return `An animation can have at most ${MAX_NODES} states`;
    if (graph.edges.length > MAX_EDGES) return `An animation can have at most ${MAX_EDGES} edges`;
    for (const layer of graph.layers) {
      if ((layer.assignments ?? []).length > MAX_ASSIGNMENTS) return `A layer can have at most ${MAX_ASSIGNMENTS} parameter assignments`;
      if (Array.isArray(layer.pivot) && !layer.pivot.every(value => within(value, MAX_COORDINATE))) {
        return `A pivot stays within ${MAX_COORDINATE} pixels of the canvas origin`;
      }
      for (const [property, limit] of Object.entries(ranges)) {
        if (!within(layer.values?.[property], limit)) return restRangeMessage(property, limit);
      }
      const {opacity, rate} = layer.values ?? {};
      if (typeof opacity === 'number' && !(opacity >= 0 && opacity <= 1)) return 'An opacity stays within 0 and 1';
      if (typeof rate === 'number' && !(rate >= 0 && rate <= 64)) return 'A rate stays within 0 and 64';
    }
    for (const edge of graph.edges) {
      if (edge.steps > MAX_EDGE_FRAMES) return `An edge can have at most ${MAX_EDGE_FRAMES} steps`;
      for (const entry of edge.content ?? []) {
        for (const track of Object.values(entry.tracks ?? {})) {
          if (Array.isArray(track) && track.length > MAX_KEYFRAMES) return `A track can have at most ${MAX_KEYFRAMES} keys`;
        }
      }
    }
  }
  return null;
}

function restRangeMessage(property, limit) {
  if (property === 'rotation') return `A rotation stays within ${limit} degrees either way`;
  if (property.startsWith('scale')) return `A scale stays within ${limit} either way`;
  return `A position stays within ${limit} pixels either way`;
}

// R3, R5 and R6 (3.9) over the subgraphs a graph shows, children first. A
// copy costs one more than its source, an instance one more than its graph;
// a reference to a missing layer or graph counts as a drawing, and a cycle
// of subgraphs (R2) is reported rather than followed.
function workFault(doc) {
  const subgraphs = new Map((doc.graphs ?? []).map(graph => [graph.id, graph]));
  const pixels = doc.width * doc.height;
  const most = Math.min(MAX_LAYER_VISITS, Math.floor(MAX_PIXEL_VISITS / pixels));
  const measured = new Map(), OPEN = 'open';
  let fault = null;
  const measure = graph => {
    if (measured.get(graph) === OPEN) {
      fault ??= 'A subgraph cannot show itself, directly or through other subgraphs';
      return {cost: 1, machines: 0, depth: 0};
    }
    if (measured.has(graph)) return measured.get(graph);
    measured.set(graph, OPEN);
    const byId = new Map(graph.layers.map(layer => [layer.id, layer]));
    const visits = (layer, depth = 0) => {
      if (layer?.kind === 'copy' && depth === 0) return 1 + visits(byId.get(layer.source), 1);
      const child = isInstance(layer) ? subgraphs.get(layer.graph) : null;
      return child ? 1 + measure(child).cost : 1;
    };
    let cost = 0, machines = 0, depth = 0;
    for (const layer of graph.layers) {
      cost += visits(layer);
      const child = isInstance(layer) ? subgraphs.get(layer.graph) : null;
      if (!child) continue;
      const inner = measure(child);
      depth = Math.max(depth, 1 + inner.depth);
      if (layer.kind === 'live') machines += 1 + inner.machines;
    }
    const result = {cost, machines, depth};
    measured.set(graph, result);
    const label = graphLabel(doc, graph);
    if (depth > MAX_GRAPH_DEPTH) fault ??= `Subgraphs can be nested at most ${MAX_GRAPH_DEPTH} deep; ${graphLabel(doc, graph, false)} would nest ${depth}`;
    if (cost > most) {
      fault ??= most === MAX_LAYER_VISITS
        ? `${label} would draw ${cost} layers; a graph draws at most ${MAX_LAYER_VISITS}, counting copies and the layers of subgraphs`
        : `${label} would draw ${cost} layers; at ${doc.width} × ${doc.height} a graph draws at most ${most}, counting copies and the layers of subgraphs`;
    }
    if (machines > MAX_MACHINES) fault ??= `${label} would run ${machines} live subgraphs; a graph runs at most ${MAX_MACHINES}, counting those inside them`;
    return result;
  };
  measure(doc);
  for (const graph of subgraphs.values()) measure(graph);
  return fault;
}

function poolFault(doc) {
  const drawings = poolOrder(doc).length;
  if (drawings > MAX_FRAMES) return `An animation can hold at most ${MAX_FRAMES} drawings`;
  if (drawings * frameBytes(doc) > MAX_PIXEL_BYTES) return 'The drawings of this animation would exceed 32 MiB';
  return null;
}

// The metadata limit of the version the document is written in: 1 MiB for
// format 1, 8 MiB for format 2. Format 2 is first bounded without writing
// the cels and keys out (layeredMetadataBound), and written only when the
// bound is over the limit.
export function metadataFault(doc) {
  if (isV1Representable(doc)) return v1MetadataFits(doc) ? null : METADATA_LIMIT_MESSAGE(MAX_METADATA_BYTES);
  if (layeredMetadataBound(doc) <= MAX_LAYERED_METADATA_BYTES) return null;
  const bytes = new TextEncoder().encode(JSON.stringify(layeredMetadata(doc))).length;
  return bytes <= MAX_LAYERED_METADATA_BYTES ? null : METADATA_LIMIT_MESSAGE(MAX_LAYERED_METADATA_BYTES);
}

// An upper bound of the bytes layeredMetadata writes for a document whose
// pool fits (at most 4096 drawings, so a cel takes at most 4 digits, as a
// clip cel of at most 1024 steps does) and whose keys lie on steps below
// 1024. It looks at each cel list and track by its length only.
// JSON.stringify writes a number in at most 25 characters
// ("-0.0000012345678901234567"), and a UTF-16 unit of a string in at most 6
// bytes (an escape).
const NUMBER = 25;
const CEL = 5;
// {"t":1023,"v":N,"curve":[N,N,N,N]} and a comma.
const KEY = 30 + 5 * NUMBER;
const text = value => typeof value === 'string' ? 2 + 6 * value.length : jsonBound(value);

function jsonBound(value) {
  if (typeof value === 'number') return NUMBER;
  if (typeof value === 'string') return text(value);
  if (value === null || typeof value !== 'object') return 5;
  let bytes = 2;
  if (Array.isArray(value)) for (const item of value) bytes += jsonBound(item) + 1;
  else for (const [name, item] of Object.entries(value)) bytes += text(name) + jsonBound(item) + 2;
  return bytes;
}

export function layeredMetadataBound(doc) {
  const parameters = list => (list ?? []).reduce((sum, parameter) => sum + 40 + text(parameter.name) + 3 * NUMBER, 2);
  const graphBody = graph => {
    let bytes = 64 + parameters(graph.parameters);
    for (const layer of graph.layers) {
      bytes += 160 + text(layer.name) + 6 * NUMBER;
      for (const name of Object.keys(layer.values ?? {})) bytes += text(name) + NUMBER + 2;
      for (const assignment of layer.assignments ?? []) bytes += 48 + text(assignment.property) + text(assignment.parameter) + NUMBER;
    }
    for (const node of graph.nodes) bytes += 32 + text(node.name) + 3 * NUMBER;
    for (const edge of graph.edges) {
      bytes += 120 + text(edge.name ?? '') + 4 * NUMBER;
      for (const entry of edge.content ?? []) {
        bytes += 80 + 2 * NUMBER + (Array.isArray(entry.cels) ? CEL * entry.cels.length : jsonBound(entry.cels));
        for (const [name, track] of Object.entries(entry.tracks ?? {})) bytes += text(name) + 4 + (Array.isArray(track) ? KEY * track.length : jsonBound(track));
        if (entry.generator != null) bytes += jsonBound(generatorOf(entry.generator));
      }
    }
    return bytes;
  };
  let bytes = 200 + 5 * NUMBER + graphBody(doc) + jsonBound(doc.palette ?? []);
  for (const graph of doc.graphs ?? []) bytes += 80 + text(graph.name) + 3 * NUMBER + graphBody(graph) + jsonBound(originOf(graph.origin));
  return bytes;
}

// The format 1 metadata of a pixel document, with `frames(edge)` giving
// each edge's pool indices.
function v1Metadata(doc, frames) {
  return {
    fps: doc.fps,
    nodes: doc.nodes.map(node => ({id: node.id, name: node.name, x: node.x ?? 0, y: node.y ?? 0})),
    edges: doc.edges.map(edge => ({
      id: edge.id, from: edge.from, to: edge.to,
      bidirectional: edge.bidirectional, cancelable: edge.cancelable,
      frames: frames(edge),
    })),
    next_node_id: doc.nextNodeId,
    next_edge_id: doc.nextEdgeId,
    palette: doc.palette ?? [],
  };
}

// The bytes of the metadata encodeAnimation writes for a v1-representable
// pixel document (MAX_METADATA_BYTES at most), counted without writing out
// the step lists, so an edit can check its result cheaply.
export function v1MetadataBytes(doc) {
  const pool = new Map(poolOrder(doc).map((frame, index) => [frame, index]));
  const digits = n => n < 10 ? 1 : n < 100 ? 2 : n < 1000 ? 3 : String(n).length;
  let bytes = v1OutlineBytes(doc);
  for (const cels of v1Cels(doc)) {
    // Each index and the comma after it, one comma fewer than indices.
    for (const frame of cels) bytes += (pool.has(frame) ? digits(pool.get(frame)) : 4) + 1;
    if (cels.length) bytes -= 1;
  }
  return bytes;
}

// Whether that metadata fits in MAX_METADATA_BYTES. No pool index reaches
// the number of cels, which bounds each index's digits, so most documents
// fit without working out the pool.
export function v1MetadataFits(doc) {
  const cels = v1Cels(doc).reduce((sum, list) => sum + list.length, 0);
  if (v1OutlineBytes(doc) + (String(Math.max(0, cels - 1)).length + 1) * cels <= MAX_METADATA_BYTES) return true;
  return v1MetadataBytes(doc) <= MAX_METADATA_BYTES;
}

const v1Cels = doc => doc.edges.map(edge => edge.content.find(entry => entry.layer === doc.layers[0].id)?.cels ?? []);
// The metadata with empty step lists.
const v1OutlineBytes = doc => new TextEncoder().encode(JSON.stringify(v1Metadata(doc, () => []))).length;

function encodeVector(doc) {
  const meta = {
    parameters: doc.parameters.map(copyParameter),
    nodes: doc.nodes.map(node => ({id: node.id, name: node.name, x: node.x ?? 0, y: node.y ?? 0})),
    edges: doc.edges.map(edge => ({
      id: edge.id, from: edge.from, to: edge.to,
      bidirectional: edge.bidirectional, cancelable: edge.cancelable,
      length: edge.length, shapes: edge.shapes.map(copyShape),
    })),
    next_node_id: doc.nextNodeId,
    next_edge_id: doc.nextEdgeId,
    palette: doc.palette ?? [],
  };
  validateMetadata(meta, 0, 'vector');
  const metaBytes = metadataBytes(meta);
  if (metaBytes.length > MAX_VECTOR_METADATA_BYTES) fail('animation metadata exceeds 8 MiB');
  return container(doc, VERSION, FORMAT_BYTES.vector, 0, metaBytes, 0);
}

// The metadata text of a file, which passes the text checks every reader
// runs (3.1): JSON.stringify writes an unpaired surrogate of an editor-only
// string as an escape that no port reads back.
function metadataBytes(meta) {
  const text = JSON.stringify(meta);
  checkMetadataText(text);
  return new TextEncoder().encode(text);
}

// The header of `version` and the metadata, followed by `pixelBytes` zero
// bytes for the caller to fill.
function container(doc, version, formatByte, frameCount, metaBytes, pixelBytes) {
  const out = new Uint8Array(HEADER_LEN + metaBytes.length + pixelBytes);
  const view = new DataView(out.buffer);
  out.set([...MAGIC].map(char => char.charCodeAt(0)), 0);
  view.setUint16(4, version, true);
  out[6] = formatByte;
  out[7] = 0;
  view.setUint16(8, doc.width, true);
  view.setUint16(10, doc.height, true);
  view.setUint32(12, frameCount, true);
  view.setUint32(16, metaBytes.length, true);
  out.set(metaBytes, HEADER_LEN);
  return out;
}
