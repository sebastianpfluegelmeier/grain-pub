// Encode and decode .grainanim files (docs/animation-graph-plan.md section 3,
// and docs/vector-animation-design.md section 9 for vector animations).
// Validation matches parse_header, parse_metadata and parse_vector_metadata in
// src/animgraph.rs; the shared cases in tests/fixtures/animgraph/validation
// keep the two in step.

import {checkParameters, checkShape, trackNames, sliderRange, MIN_EDGE_LENGTH, MAX_EDGE_LENGTH, MAX_SHAPES} from './anim-vector.js';
import {validateLayeredMetadata, MAX_LAYERED_METADATA_BYTES} from './anim-layers.js';

export const MAGIC = 'TGAG';
// The version this build writes, and format 2 (docs/animation-suite.md 3.1),
// which it validates but does not open yet.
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
const nextId = (value, items) => Math.max(Number.isInteger(value) ? value : 0, ...items.map(item => item.id + 1));
const paletteOf = palette => Array.isArray(palette) ? palette.filter(color => typeof color === 'string') : [];

// Runs every check on a whole file, as parse_file in Rust and validate in
// animations.py do, and returns its header and parsed metadata. Format 2
// files pass when valid; only decodeAnimation refuses them.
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

export const LAYERED_REFUSAL = 'This animation uses format 2, which this editor cannot open yet.';

// Decodes a file into the editor document. Frame ids are the pool indices;
// every pool frame is kept, referenced or not. Image frames are
// Uint8ClampedArray so they can back an ImageData directly. A pixel file
// decodes through docFromV1Metadata. A vector file decodes to {format:
// 'vector', width, height, parameters, nodes, edges with length and shapes,
// nextNodeId, nextEdgeId, palette, pixels: empty Map}. A valid format 2 file
// is refused (M4); an invalid one gives its own error first.
export function decodeAnimation(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const {header, meta} = readAnimation(bytes);
  if (header.version === LAYERED_VERSION) fail(LAYERED_REFUSAL);
  const size = frameBytes(header);
  const Pixels = header.format === 'image' ? Uint8ClampedArray : Uint8Array;
  const pixels = new Map();
  const start = HEADER_LEN + header.metadataLength;
  for (let index = 0; index < header.frameCount; index++) {
    pixels.set(index, new Pixels(bytes.slice(start + index * size, start + (index + 1) * size).buffer));
  }
  const {format, width, height} = header;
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
// vector document has no frames and keeps `doc.pixels` empty. This build
// writes format 1 only, so a pixel document must be v1-representable.
export function encodeAnimation(doc) {
  const formatByte = FORMAT_BYTES[doc.format] ?? fail(`unknown animation pixel format ${doc.format}`);
  for (const label of ['width', 'height']) {
    if (!integerIn(doc[label], 1, MAX_SIDE)) fail(`animation ${label} ${doc[label]} is outside 1..${MAX_SIDE}`);
  }
  if (doc.format === 'vector') return encodeVector(doc);
  if (!isV1Representable(doc)) fail('This animation uses layers, which this build cannot save.');
  const layer = doc.layers[0].id;
  const framesOf = edge => {
    const cels = edge.content.find(entry => entry.layer === layer).cels;
    if (cels.length !== edge.steps) fail(`animation edge ${edge.id} has ${cels.length} cels for ${edge.steps} steps`);
    return cels;
  };
  const pool = new Map(poolOrder(doc).map((frame, index) => [frame, index]));
  const meta = v1Metadata(doc, edge => framesOf(edge).map(frame => pool.get(frame)));
  if (pool.size > MAX_FRAMES) fail(`animation has ${pool.size} frames, more than ${MAX_FRAMES}`);
  validateMetadata(meta, pool.size);
  const size = frameBytes(doc);
  if (size * pool.size > MAX_PIXEL_BYTES) fail('animation pixels exceed 32 MiB');
  const metaBytes = metadataBytes(meta);
  if (metaBytes.length > MAX_METADATA_BYTES) fail('animation metadata exceeds 1 MiB');
  const out = container(doc, formatByte, pool.size, metaBytes, size * pool.size);
  const start = HEADER_LEN + metaBytes.length;
  for (const [frame, index] of pool) {
    const data = doc.pixels.get(frame);
    if (!data) fail(`animation frame ${frame} has no pixels`);
    if (data.length !== size) fail(`animation frame ${frame} has ${data.length} bytes, expected ${size}`);
    out.set(data, start + index * size);
  }
  return out;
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
  return container(doc, FORMAT_BYTES.vector, 0, metaBytes, 0);
}

// The metadata text of a file, which passes the text checks every reader
// runs (3.1): JSON.stringify writes an unpaired surrogate of an editor-only
// string as an escape that no port reads back.
function metadataBytes(meta) {
  const text = JSON.stringify(meta);
  checkMetadataText(text);
  return new TextEncoder().encode(text);
}

// The header and metadata, followed by `pixelBytes` zero bytes for the caller
// to fill.
function container(doc, formatByte, frameCount, metaBytes, pixelBytes) {
  const out = new Uint8Array(HEADER_LEN + metaBytes.length + pixelBytes);
  const view = new DataView(out.buffer);
  out.set([...MAGIC].map(char => char.charCodeAt(0)), 0);
  view.setUint16(4, VERSION, true);
  out[6] = formatByte;
  out[7] = 0;
  view.setUint16(8, doc.width, true);
  view.setUint16(10, doc.height, true);
  view.setUint32(12, frameCount, true);
  view.setUint32(16, metaBytes.length, true);
  out.set(metaBytes, HEADER_LEN);
  return out;
}
