// The drawing canvas of the animation editor (docs/animation-graph-plan.md
// 6.6): the selected frame of the selected edge, the tools, the brush and
// colour controls, zoom and pan, and the onion skin. Pixels are changed with
// the functions in anim-paint.js and recorded through `session.edit`, one undo
// step per stroke, so a stroke is painted into the frame as the pointer moves
// and recorded at pointer up with the copy taken at pointer down.
//
// With layers (docs/animation-suite.md 6.3) the stage shows the exact
// composite of the step, the session's cached one, with guides at 50 % and
// the light table around the active layer, and the tools paint the active
// layer's drawing at the step (the frame). A pointer maps through the
// quantised inverse of the layer's world matrix while it is integral;
// otherwise the stage shows the layer untransformed and says so. A stroke on
// an empty cel paints a pending drawing that the composite shows, recorded
// with the cel as one undo step, or dropped when it stays blank.

import {surface, createStroke, resetStroke, stamp, stampBrush, BRUSH_TYPES, brushType, findCorner, findEdges, stampBlur, stampDisplace, strokeLine, strokeRect,
  strokeEllipse, shapeBox, drawGradient, floodFill, pick, rectFrom, paste, shift, flip, rotate, canRotate, toRGBA, addGhost,
  footprint, inside, paintTargets, MIN_BRUSH, MAX_BRUSH, VALUE_MODES, TWEEN_MODES, toHex, decodeValue,
  SELECTION_MODES, createMask, rectMask, invertMask, combineMasks, maskBounds, maskOutline, lassoMask, addPolygonPoint, wandMask,
  copyMasked, clearMasked, pastedMask, moveMasked, replaceColour, REPLACE_SCOPES, replaceTargets, CHANNELS} from './anim-paint.js';
import {quantizedInverse, transformSurface, transformMask} from './anim-compose.js';
import {HANDLES, MIN_SCALE, MAX_SCALE, hitRadius, startTransform, transformMatrix, handlePositions, hitHandle, onPivot, beginDrag, dragTransform,
  flipTransform, turnTransform, mapPoint, unmapPoint} from './anim-handles.js';
import {createColourPicker} from './anim-colour.js';
import {poolOrder} from './anim-format.js';
import {edgeById, celsOf, blankFrame, tweenSpan, tweenEdge, graphOfEdge, graphIdOf, graphById, layerById, layerLabel, contentOf} from './anim-model.js';
import {drawingUses, makeUnique} from './anim-cels.js';
import {compositeOf} from './anim-composite.js';
import {worldMatrix, transformLayer, movePivot as moveLayerPivot, opaqueCentre, liftToLayer, keyedValue, toggleKeys, TRANSFORM_PROPERTIES} from './anim-motion.js';
import {layerValue, simulateEdge} from './anim-layers.js';
import {LIVE_STATUS} from './anim-live.js';
import {icon} from './icons.js';

export const ZOOM_MIN = 0.1;
export const ZOOM_MAX = 64;
export const ZOOM_STEPS = [0.25, 0.5, 1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64];
// Grid lines appear from this many screen pixels per frame pixel.
const GRID_SCALE = 8;
// One notch of a mouse wheel reports a delta of about 100, a trackpad a few
// units per event. Limiting each event keeps a notch to a modest zoom step.
const WHEEL_ZOOM_LIMIT = 30;
// The frame is drawn through an enlarged copy at fractional zooms (see
// drawPixels); the copy is skipped when it would hold more pixels than this.
const SHARP_PIXELS_MAX = 4_000_000;
// The size slider is exponential: equal travel multiplies the size by the
// same factor, so the small sizes pixel work needs take most of the track.
const SIZE_SLIDER_MAX = 1000;
const sizeFromSlider = value => Math.round(MIN_BRUSH * (MAX_BRUSH / MIN_BRUSH) ** (clamp(Number(value) || 0, 0, SIZE_SLIDER_MAX) / SIZE_SLIDER_MAX));
const sliderFromSize = size => Math.round(Math.log(size / MIN_BRUSH) / Math.log(MAX_BRUSH / MIN_BRUSH) * SIZE_SLIDER_MAX);
// Touch and pen handling, as in the asset editor.
export const TOUCH_DRAW_THRESHOLD = 6;
export const PEN_PALM_REJECTION_MS = 800;
const FIT_PADDING = 16;
// Used while the stage is hidden or measured without layout (tests).
const FALLBACK_SIZE = {width: 480, height: 360};
const ONION_TINTS = {previous: [217, 45, 32], next: [39, 90, 210], pinned: [24, 150, 84]};
const ONION_STRENGTH = [0.45, 0.3, 0.2];
const isMac = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '');
const shortcut = key => (isMac ? '⌘' : 'Ctrl+') + key;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const TEXT_TARGETS = 'input,textarea,select,[contenteditable],dialog';

// The tools in toolbar order, in the groups the toolbar shows. `kind` decides
// how pointer input drives them:
// - stroke: stamps along the pointer path; `stamp(stroke, x, y, size,
//   strength)` defaults to the brush stamp of anim-paint.js.
// - drag: `draw(stroke, from, to, outline)` is redrawn from the frame as it
//   was at pointer down on every move, so the shape previews in place. `box`
//   shapes draw in the box between the two corners, which Constrain and From
//   centre reshape; `outline` is their Filled or Outline choice.
// - fill, replace and wand act on a tap; pick, select, lasso, transform,
//   layer, shift and action have their own handling below.
// `paint` tools erase with the right button (unless `noErase`) and pick a
// colour with Alt. `mirror` tools paint again across the mirror axes.
// `options` lists the controls shown in the options bar: type, size, shape,
// opacity, density (dither), pixel-perfect, lock (lock transparency),
// fill-style, box, tolerance, contiguous, replace-scope, lasso, selection
// (modes, all, none, invert), clipboard, transform, layer (Move layer) and
// tween.
export const TOOL_GROUPS = [
  {id: 'brushes', label: 'Brushes'},
  {id: 'shapes', label: 'Shapes and fill'},
  {id: 'retouch', label: 'Retouch'},
  {id: 'frame', label: 'Selection and frames'},
];
const BRUSH_OPTIONS = ['size', 'shape', 'opacity', 'lock'];
// The pen and the eraser choose a brush type instead of a shape; the type's
// own options (density) are added when it has them.
const TYPED_OPTIONS = ['type', 'size', 'opacity'];
const SHAPE_OPTIONS = ['fill-style', 'size', 'opacity', 'box', 'lock'];
const SELECTION_OPTIONS = ['selection', 'clipboard'];
export const TOOLS = [
  {id: 'pen', group: 'brushes', label: 'Pen', key: 'B', icon: 'pen', kind: 'stroke', paint: true, mirror: true, stamp: stampBrush, options: [...TYPED_OPTIONS, 'pixel-perfect', 'lock']},
  {id: 'eraser', group: 'brushes', label: 'Eraser', key: 'E', icon: 'eraser', kind: 'stroke', paint: true, mirror: true, erase: true, stamp: stampBrush, options: TYPED_OPTIONS},
  {id: 'line', group: 'shapes', label: 'Line', key: 'L', icon: 'line', kind: 'drag', paint: true, mirror: true, options: ['size', 'shape', 'opacity', 'lock'],
    draw: (stroke, from, to) => { stroke.gradient = {from, to};strokeLine(stroke, from, to); }},
  {id: 'rectangle', group: 'shapes', label: 'Rectangle', key: 'R', icon: 'rectangle', kind: 'drag', paint: true, mirror: true, box: true, options: SHAPE_OPTIONS,
    draw: (stroke, from, to, outline) => strokeRect(stroke, from, to, {outline})},
  {id: 'ellipse', group: 'shapes', label: 'Ellipse', key: 'U', icon: 'circle', kind: 'drag', paint: true, mirror: true, box: true, options: SHAPE_OPTIONS,
    draw: (stroke, from, to, outline) => strokeEllipse(stroke, from, to, {filled: !outline})},
  {id: 'gradient', group: 'shapes', label: 'Gradient', icon: 'gradient', kind: 'drag', paint: true, noErase: true, options: ['opacity', 'lock'],
    draw: (stroke, from, to) => drawGradient(stroke, from, to), hint: 'Drag from where the first colour starts to where the second colour ends.'},
  {id: 'fill', group: 'shapes', label: 'Fill', key: 'G', icon: 'bucket', kind: 'fill', paint: true, options: ['tolerance', 'contiguous', 'opacity', 'lock']},
  {id: 'blur', group: 'retouch', label: 'Blur and smudge', icon: 'blur', kind: 'stroke', mirror: true, stamp: stampBlur, options: BRUSH_OPTIONS,
    hint: 'Softens what is under the brush; opacity sets how far each pixel moves towards its neighbours.'},
  {id: 'displace', group: 'retouch', label: 'Soft displace', icon: 'displace', kind: 'stroke', mirror: true, stamp: stampDisplace, options: BRUSH_OPTIONS,
    hint: 'Drag to push pixels along the stroke; the push fades towards the brush edge.'},
  {id: 'replace', group: 'retouch', label: 'Replace colour', icon: 'paint-roller', kind: 'replace', options: ['tolerance', 'replace-scope', 'lock'],
    hint: 'Tap a colour: the pixels within the tolerance become the first colour.'},
  {id: 'eyedropper', group: 'frame', label: 'Eyedropper', key: 'I', icon: 'eyedropper', kind: 'pick', options: ['sample']},
  {id: 'select', group: 'frame', label: 'Rectangle select', key: 'M', icon: 'selection', kind: 'select', options: SELECTION_OPTIONS},
  {id: 'lasso', group: 'frame', label: 'Lasso', key: 'Q', icon: 'lasso', kind: 'lasso', options: ['lasso', ...SELECTION_OPTIONS]},
  {id: 'wand', group: 'frame', label: 'Magic wand', key: 'W', icon: 'magic-wand', kind: 'wand', options: ['tolerance', 'contiguous', ...SELECTION_OPTIONS]},
  {id: 'move-layer', group: 'frame', label: 'Move layer', key: 'V', icon: 'cursor', kind: 'layer', options: ['layer'],
    hint: 'Drag to move the layer at this step; corners scale, the round handle turns, the crosshair is the pivot. The fields key a value here; ◆ keys or unkeys it.'},
  {id: 'transform', group: 'frame', label: 'Transform selection', key: 'T', icon: 'bounding-box', kind: 'transform', options: ['transform']},
  {id: 'shift', group: 'frame', label: 'Shift the frame', icon: 'arrows-move', kind: 'shift', options: []},
  {id: 'tween', group: 'frame', label: 'Tween', icon: 'tween', kind: 'action', options: ['tween']},
];
// The Move layer tool's number fields (6.5): the active layer's keyed
// values at the step, scales and opacity in percent. Scale sets both axes
// (keeping their ratio) unless Free scale is on, which shows Scale X and Y.
const LAYER_FIELDS = {
  x: {name: 'X', symbol: 'X', unit: 'pixels', properties: ['x']},
  y: {name: 'Y', symbol: 'Y', unit: 'pixels', properties: ['y']},
  rotation: {name: 'Angle', symbol: '∠', unit: 'degrees, clockwise', properties: ['rotation']},
  scale: {name: 'Scale', symbol: '⤢', unit: 'percent', percent: true, properties: ['scale_x', 'scale_y']},
  scale_x: {name: 'Scale X', symbol: '↔', unit: 'percent', percent: true, properties: ['scale_x']},
  scale_y: {name: 'Scale Y', symbol: '↕', unit: 'percent', percent: true, properties: ['scale_y']},
  opacity: {name: 'Opacity', symbol: '◐', unit: 'percent', percent: true, range: [0, 100], properties: ['opacity']},
};
const layerFields = free => ['x', 'y', 'rotation', ...(free ? ['scale_x', 'scale_y'] : ['scale']), 'opacity'];

// Tools that act where a tap lands. A finger waits for its release, so a
// second finger can still pan.
const TAP_KINDS = new Set(['fill', 'wand', 'replace']);
// Tools that start the drawing of an empty cel (6.3); the selection tools
// work on an empty cel as on a blank drawing, the others need a drawing.
const CREATING_KINDS = new Set(['stroke', 'drag', 'fill']);
const EMPTY_KINDS = new Set([...CREATING_KINDS, 'select', 'lasso', 'pick']);
// The eyedropper takes the colour of the active layer's drawing, or of all
// layers as the animation shows them (6.3).
export const SAMPLES = ['layer', 'all'];
const IDENTITY = [1, 0, 0, 1, 0, 0];
const isIdentityMatrix = m => m.every((value, index) => value === IDENTITY[index]);
// One untinted item at full strength through the identity: the stage draws
// that drawing itself, as S13.4 does, so one layer paints as fast as before.
const plainItem = entry => entry?.[0] === 'item' && entry[8] === 255 && entry[9] === null && IDENTITY.every((value, index) => entry[2 + index] === value);
// How close, in screen pixels, a tap must come to the first corner of a
// polygon lasso to close it: a fine pointer, and a finger.
const CLOSE_REACH = {fine: 10, coarse: 22};
// A tap of two fingers undoes and one of three redoes (6.11) when every finger
// lands within TAP_LAND_MS and lifts within TAP_LIFT_MS of the first and none
// moves more than TAP_TRAVEL screen pixels.
const TAP_LAND_MS = 150, TAP_LIFT_MS = 300, TAP_TRAVEL = 10;
// A press held this long on the crosshair of a transform box, moving less
// than TOUCH_DRAW_THRESHOLD, grabs the pivot even where the box is too small
// on screen for a plain press to (anim-handles.js pivotGrabbable).
export const PIVOT_HOLD_MS = 500;
// Two taps on the Move layer tool's crosshair within this many milliseconds
// centre the pivot on the drawing.
const PIVOT_DOUBLE_TAP_MS = 300;
// The marching ants step every this many milliseconds while a selection
// shows. An outline of more segments than ANTS_MAX_SEGMENTS would slow every
// paint of a tablet (some 50 ms each at 5000), so it is drawn as a tint.
const ANTS_MS = 160, ANTS_MAX_SEGMENTS = 4000;
// The arrows over the ends of a scrolling row are this wide (anim-view.css);
// a tap on one scrolls the row by its width less both arrows, at least
// ROW_SCROLL_MIN pixels.
const ROW_ARROW_WIDTH = 40, ROW_SCROLL_MIN = 80;
// The status line while an erase meets lock transparency, which keeps alpha.
const LOCKED_ERASE = 'Lock transparency keeps alpha, so nothing is erased while it is on.';
export const SCOPES = [
  ['frame', 'This frame'],
  ['nearby', 'Nearby frames'],
  ['edge', 'Whole edge'],
];
export const MAX_SCOPE_RADIUS = 16;
// Guides: a coarse grid, centre lines and snapping for the shape tools. They
// are settings of the editor, kept in local storage and never written into
// an animation.
const GUIDES_KEY = 'studio-anim-guides', GRID_STEP_MIN = 2, GRID_STEP_MAX = 512;
export function normalizeGuides(source) {
  const input = source && typeof source === 'object' ? source : {};
  const step = value => clamp(Math.round(Number(value)) || 8, GRID_STEP_MIN, GRID_STEP_MAX);
  return {grid: input.grid === true, gridW: step(input.gridW), gridH: step(input.gridH), centre: input.centre === true, snap: input.snap === true,
    corners: input.corners === true};
}
// Snapping works per axis on pixel edges: edge 0 is the left side of pixel 0,
// edge `size` the right side of the last pixel. The targets are the grid
// lines, the frame's sides and, with centre lines on, the middle.
export function snapEdges(size, step, centre) {
  const edges = new Set([0, size]);
  for (let edge = step; edge < size; edge += step) edges.add(edge);
  if (centre) { edges.add(Math.floor(size / 2));edges.add(Math.ceil(size / 2)); }
  return [...edges].sort((a, b) => a - b);
}
const nearest = (values, position) => values.reduce((best, value) => Math.abs(value - position) < Math.abs(best - position) ? value : best);
// The end of a line snaps to the nearest target. Of the two pixels at that
// target it takes the one on the pointer's side, so a line can end left of
// (above) a grid line as well as right of (below) it. On an odd size the
// centre target is the middle pixel. Returns that pixel and where the marker
// goes.
export function snapPixel(position, size, step, centre) {
  let best = null;
  const consider = (pixel, mark) => { if (!best || Math.abs(mark - position) < Math.abs(best.mark - position)) best = {pixel, mark}; };
  const beside = edge => clamp(position >= edge ? edge : edge - 1, 0, size - 1);
  for (let edge = 0; edge < size; edge += step) consider(beside(edge), edge);
  consider(size - 1, size);
  if (centre) consider(size % 2 ? (size - 1) / 2 : beside(size / 2), size / 2);
  return best;
}
// One axis of a snapped rectangle that starts on the edge `corner`: it ends
// on the nearest edge on the pointer's side, so it covers whole pixels up to
// a target and is never empty. Returns the first and the last pixel.
export function snapSpan(corner, position, edges) {
  const side = forward => edges.filter(edge => forward ? edge > corner : edge < corner);
  let candidates = side(position >= corner);
  if (!candidates.length) candidates = side(position < corner);
  const mark = nearest(candidates, position);
  return mark > corner ? {from: corner, to: mark - 1, mark} : {from: mark, to: corner - 1, mark};
}

const toolById = id => TOOLS.find(tool => tool.id === id) ?? TOOLS[0];

// `onInteract()` runs before the canvas changes a frame (the timeline stops
// playback); `onTogglePlay()` when Space is tapped without panning; `ghosts()`
// returns the onion ghosts to show as [{id, side, distance}], and
// `ghostStyle()` how to draw them: {opacity} in percent scales the strengths
// and {colour: 'true'} draws them untinted (docs/animation-suite.md 6.2).
export function createAnimationCanvas({parent, session, onInteract = () => {}, onTogglePlay = () => {}, ghosts = () => [],
  ghostStyle = () => ({}), storage = null}) {
  parent.classList.add('anim-canvas');
  // An arrow over each end of a row, shown while the row has more that way (updateRows).
  const arrows = what => [[-1, 'caret-left', 'left'], [1, 'caret-right', 'right']].map(([direction, name, side]) =>
    `<button class="anim-more" data-more="${direction}" tabindex="-1" hidden aria-label="Scroll the ${what} ${side}" title="Scroll the ${what} ${side}">${icon(name)}</button>`).join('');
  parent.innerHTML = `
    <div class="anim-row">
      <div class="anim-tools" role="toolbar" aria-label="Tools" aria-orientation="horizontal">
        ${TOOL_GROUPS.map(group => `<div class="anim-tool-group" role="group" aria-label="${group.label}">
          ${TOOLS.filter(tool => tool.group === group.id).map(tool => `<button data-tool="${tool.id}" aria-pressed="false" aria-label="${tool.label}" title="${tool.label}${tool.key ? ` (${tool.key})` : ''}">${icon(tool.icon)}</button>`).join('')}
        </div>`).join('')}
        <div class="anim-tool-group" role="group" aria-label="Transform the frame">
          <button data-transform="flip-x" aria-label="Flip the frame horizontally" title="Flip the frame horizontally">${icon('flip-horizontal')}</button>
          <button data-transform="flip-y" aria-label="Flip the frame vertically" title="Flip the frame vertically">${icon('flip-vertical')}</button>
          <button data-transform="rotate" aria-label="Rotate the frame 90° clockwise" title="Rotate the frame 90° clockwise">${icon('rotate-clockwise')}</button>
        </div>
      </div>
      ${arrows('tools')}
    </div>
    <div class="anim-row">
      <div class="anim-settings">
        <div class="anim-tool-group anim-guides" role="group" aria-label="Guides">
          <button data-guide="grid" aria-pressed="false" aria-label="Grid" title="Show the grid">${icon('grid')}</button>
          <span class="anim-grid-step"><input type="number" data-grid-step min="${GRID_STEP_MIN}" max="${GRID_STEP_MAX}" step="1" inputmode="numeric" aria-label="Grid size in pixels" title="Grid size in pixels"></span>
          <button data-guide="centre" aria-pressed="false" aria-label="Centre lines" title="Show the centre lines">${icon('centre-lines')}</button>
          <button data-guide="snap" aria-pressed="false" aria-label="Snap the shapes and the gradient" title="Snap line, rectangle, ellipse and gradient to the grid, the sides and the centre lines">${icon('magnet')}</button>
          <button data-guide="corners" aria-pressed="false" aria-label="Snap to drawn corners" title="Snap line, rectangle, ellipse and gradient to the corners of what is drawn">${icon('corner-snap')}</button>
          <button data-mirror="x" aria-pressed="false" aria-label="Mirror left and right" title="Mirror: paint again on the other side of the vertical centre line">${icon('arrows-out-line-horizontal')}</button>
          <button data-mirror="y" aria-pressed="false" aria-label="Mirror top and bottom" title="Mirror: paint again on the other side of the horizontal centre line">${icon('arrows-out-line-vertical')}</button>
        </div>
        <div class="anim-options" data-options></div>
      </div>
      ${arrows('options')}
    </div>
    <div class="anim-stage-column">
      <div class="anim-stage" data-stage>
        <canvas class="anim-display" tabindex="0" role="application" aria-label="Drawing canvas. B pen, E eraser, L line, R rectangle, U ellipse, G fill, I eyedropper, M select, Q lasso, W magic wand, T transform selection, V move layer. Right-click erases, Alt-click takes a colour, Shift adds to a selection and Alt subtracts, hold Space and drag to pan."></canvas>
        <p class="anim-stage-empty" hidden></p>
        <p class="anim-stage-notice" data-stage-notice role="status" hidden><span data-notice-text></span><button type="button" data-make-unique hidden title="Give this hold its own copy of the drawing">Make unique</button><button type="button" data-enter-clip hidden title="Open the subgraph this clip plays, to draw in it">Enter</button></p>
      </div>
      <div class="anim-stage-footer">
        <span class="anim-history" role="group" aria-label="History">
          <button data-undo aria-label="Undo" title="Undo (${shortcut('Z')})">${icon('arrow-u-up-left')}</button>
          <button data-redo aria-label="Redo" title="Redo (${isMac ? '⇧⌘Z' : 'Ctrl+Shift+Z'})">${icon('arrow-u-up-right')}</button>
        </span>
        <span class="anim-position" data-position aria-live="off"></span>
        <p class="anim-canvas-status" role="status" aria-live="polite"></p>
        <span class="anim-zoom">
          <button data-zoom-out aria-label="Zoom out" title="Zoom out (−)">${icon('minus')}</button>
          <span data-zoom-level></span>
          <button data-zoom-in aria-label="Zoom in" title="Zoom in (+)">${icon('plus')}</button>
          <button class="anim-icon-button" data-canvas-fit aria-label="Fit frame" title="Fit the frame into view">${icon('arrows-out-simple')}</button>
        </span>
      </div>
    </div>
    <div class="anim-colour-panel" data-colour></div>`;
  const $ = selector => parent.querySelector(selector);
  const display = $('.anim-display'), stage = $('[data-stage]'), emptyLine = $('.anim-stage-empty');
  const statusLine = $('.anim-canvas-status'), positionLine = $('[data-position]'), notice = $('[data-stage-notice]');

  let toolId = 'pen', previousTool = 'pen';
  const brush = {size: 1, shape: 'square', opacity: 1, pressure: 'off', density: 50, modes: {colour: 'fixed', alpha: 'fixed'}, seed: null,
    // The brush type of the pen and of the eraser, each kept on its own.
    types: {pen: 'square', eraser: 'square'}};
  // The brush type of a tool that has one, else null, and the tip shape a tool paints with.
  const typeOf = t => t.options.includes('type') ? brushType(brush.types[t.id]) : null;
  const shapeOf = t => typeOf(t)?.shape ?? brush.shape;
  // Which frames of the edge a stroke, fill, shift or flip reaches (6.6).
  const scope = {kind: 'frame', radius: 1, fade: true};
  let tweenMode = 'dissolve';
  // The pixel selection, a mask of the document's size (see anim-paint.js)
  // made `selectionWidth` wide, and the clipboard (a surface with its own
  // mask). Both are kept across frames, edges and animations, so a selection
  // can be copied from one frame and pasted into another.
  let selection = null, selectionWidth = 0, clipboard = null, selectionMode = 'replace';
  // The corners of a polygon lasso being tapped in, {points, mode}, or null.
  let polygon = null;
  // Settings of the tools beyond the brush. Tolerance and Contiguous are kept
  // per tool; mirror lives in the guides group and applies to every tool
  // that paints along the pointer.
  const settings = {
    tolerance: {wand: 0, fill: 0, replace: 0},
    contiguous: {wand: true, fill: true},
    lasso: 'free',
    shapeFill: {rectangle: 'filled', ellipse: 'outline'},
    constrain: false, fromCentre: false,
    replaceScope: 'drawing',
    lockAlpha: false,
    pixelPerfect: false,
    // Transform selection: rotation in steps of 15°, and corners that scale
    // width and height separately.
    snapAngle: false, freeScale: false,
    // The eyedropper's Sample: the active layer or all layers (SAMPLES).
    sample: 'layer',
  };
  const mirror = {x: false, y: false};
  let antPhase = 0, antsTimer = null, outlineCache = {mask: null, segments: []};
  // False while the view hides the canvas (setVisible), which stops the ants.
  let visible = true;
  // The canvas transform: frame pixel (px, py) is drawn at (px * k + x, py * k + y) CSS pixels.
  let view = {x: 0, y: 0, k: 1}, autoFit = true;
  let width = FALLBACK_SIZE.width, height = FALLBACK_SIZE.height;
  let gesture = null, hover = null, preview = null, drawPending = false, drawFallback = null, destroyed = false;
  const DRAW_FALLBACK_MS = 200, SETTLE_MS = 50;
  let settlePending = false;
  let spaceHeld = false, spaceUsed = false, penUntil = 0;
  // True while the size slider is dragged: the footprint is then shown in the
  // middle of the stage, because a finger has no hover position to show it at.
  let sizing = false;
  let guides = normalizeGuides(null);
  try { guides = normalizeGuides(JSON.parse(storage?.getItem(GUIDES_KEY) ?? 'null')); } catch {}
  // Where the snap marker is shown, in pixel-edge coordinates, or null.
  let snapMark = null;
  // `maxPointers`, `startedAt`, `landedAt` (when the last finger came down)
  // and `travel` (the farthest any finger moved) decide a multi-finger tap.
  const touch = {mode: 'idle', pointers: new Map(), primaryId: null, start: null, centroid: null, spread: null, blockDrawing: false,
    maxPointers: 0, startedAt: 0, landedAt: 0, travel: 0, before: null, hold: null};

  const picker = createColourPicker({parent: $('[data-colour]'), session, onChange: () => requestDraw(), onMessage: message});

  // Offscreen buffers at frame size: the frame itself and the onion ghosts.
  const frameCanvas = document.createElement('canvas'), ghostCanvas = document.createElement('canvas');
  let frameContext = null, ghostContext = null, frameImage = null, ghostImage = null, ghostKey = '', paintVersion = 0;
  const identities = new WeakMap();
  let nextIdentity = 1;
  const identity = data => { if (!identities.has(data)) identities.set(data, nextIdentity++);return identities.get(data); };

  const doc = () => session.doc;
  const tool = () => toolById(toolId);
  // The frame on show: the preview's while one runs, else the active
  // layer's drawing at the selected step (session.frame.id, 6.4), which is
  // null on an empty cel. A preview frame of null is the empty output of a
  // resting machine.
  const frameId = () => preview ? preview.frame : session.frame?.id ?? null;
  // Play graph names the step it plays, {graph, edge, step}, whose composite
  // the stage shows; without one it shows the frame alone.
  const previewPlace = () => preview && Number.isInteger(preview.step) ? preview : null;
  const previewEmpty = () => Boolean(preview) && !previewPlace() && (preview.frame === null || !doc()?.pixels.has(preview.frame));
  // An edge's step is on show and the document may change.
  const ready = () => Boolean(doc()) && !session.readOnly && !preview && Boolean(session.frame);
  // The drawing a tool changes: the frame, when it exists.
  const drawingOnShow = () => { const id = frameId();return id !== null && doc()?.pixels.has(id) ? id : null; };
  // The frame exists and its layer takes paint (6.3: not locked, not hidden
  // on this edge, a drawing layer).
  const editable = () => ready() && drawingOnShow() !== null && !session.paintRefusal();
  // A stroke can start: on the frame, or on an empty cel of a layer that takes paint.
  const paintable = () => ready() && !session.paintRefusal();
  // A paste goes into the frame, or starts the drawing of an empty cel.
  const canPaste = () => Boolean(clipboard) && (editable() || (paintable() && drawingOnShow() === null));
  const surfaceOf = id => { const d = doc(), data = d?.pixels.get(id);return data ? surface(d.format, d.width, d.height, data) : null; };
  // A status line belongs to the place it was given in: another graph,
  // edge or layer clears it (renderChrome).
  let messageContext = '';
  const contextKey = () => [session.graph, session.frame?.edge, session.frame?.layer].join('|');
  function message(value = '') { statusLine.textContent = value;messageContext = contextKey(); }

  // Layers on the stage (6.3) -------------------------------------------------------

  // How the stage maps the active layer, worked out once per document
  // version, step, layer and parameters: 'identity'; 'mapped' while every
  // entry of its world matrix W(L) is an integer (whole-pixel moves, flips,
  // quarter turns) and its quantised inverse is valid, where the pointer
  // maps through the inverse and the overlays through W(L); otherwise
  // 'untransformed', where the stage shows the layer alone at identity.
  let docVersion = 0, stageMemo = {key: null, value: null};
  const IDENTITY_STAGE = Object.freeze({kind: 'identity'});
  function stageMode() {
    const d = doc(), f = session.frame;
    if (!d || !f || preview) return IDENTITY_STAGE;
    const graph = graphOfEdge(d, f.edge), layer = graph && layerById(graph, f.layer);
    if (!layer) return IDENTITY_STAGE;
    const parameters = session.graphParameters?.(graphIdOf(d, graph)) ?? {};
    const key = `${docVersion}|${f.edge}|${f.index}|${f.layer}|${JSON.stringify(Object.entries(parameters))}`;
    if (stageMemo.key === key) return stageMemo.value;
    const matrix = worldMatrix(d, graph, layer, edgeById(d, f.edge), f.index, parameters), inverse = quantizedInverse(matrix);
    const value = isIdentityMatrix(matrix) ? IDENTITY_STAGE : inverse && matrix.every(Number.isInteger) ? {kind: 'mapped', matrix, inverse}
      : {kind: 'untransformed', label: layerLabel(graph, layer)};
    stageMemo = {key, value};
    return value;
  }
  // Every run of each drawing in the file, kept for the document version.
  let usesMemo = {version: -1, map: null};
  function places(id) {
    if (usesMemo.version !== docVersion) usesMemo = {version: docVersion, map: drawingUses(doc())};
    return Math.max(0, (usesMemo.map.get(id)?.length ?? 1) - 1);
  }
  // The Move layer tool (6.5) shows the composite, so the active layer's
  // drawing is never shown untransformed for it.
  const movingLayer = () => tool().kind === 'layer';
  // The kind of the active layer on the active edge, or null.
  const activeKind = () => { const f = session.frame, d = doc();return f && d ? layerById(graphOfEdge(d, f.edge), f.layer)?.kind ?? null : null; };
  // What the active layer is to the Move layer tool at the step: its
  // transform `t` as anim-handles.js takes it (the values shown, shares
  // included, and the pivot), the box its handles go around (the opaque
  // bounds of its drawing, else the canvas) and the world matrix of its
  // parent, which `t` lives in (null without one). Kept like stageMode.
  let layerMemo = {key: null, value: null};
  function layerState() {
    const d = doc(), f = session.frame;
    if (!d || !f || preview) return null;
    const graph = graphOfEdge(d, f.edge), layer = graph && layerById(graph, f.layer), edge = edgeById(d, f.edge);
    if (!layer || !edge) return null;
    const graphId = graphIdOf(d, graph), parameters = session.graphParameters?.(graphId) ?? {};
    const key = `${docVersion}|${f.edge}|${f.index}|${f.layer}|${JSON.stringify(Object.entries(parameters))}`;
    if (layerMemo.key === key) return layerMemo.value;
    const value = property => layerValue(d, layer, property, edge, f.index, parameters);
    const t = {x: value('x'), y: value('y'), rotation: value('rotation'), scale_x: value('scale_x'), scale_y: value('scale_y'),
      pivot: layer.pivot ? [...layer.pivot] : [d.width / 2, d.height / 2]};
    const outer = layer.parent === null || layer.parent === undefined ? null : layerById(graph, layer.parent);
    const bounds = data => { const mask = data && drawnMask(surface(d.format, d.width, d.height, data));return mask && maskBounds(mask, d.width); };
    const union = boxes => {
      const found = boxes.filter(Boolean);
      if (!found.length) return null;
      const x = Math.min(...found.map(b => b.x)), y = Math.min(...found.map(b => b.y));
      return {x, y, w: Math.max(...found.map(b => b.x + b.w)) - x, h: Math.max(...found.map(b => b.y + b.h)) - y};
    };
    // The box goes around what the layer shows at this step: its drawing,
    // or what a clip's subgraph shows. Where that is nothing, it goes around
    // all the layer shows on this edge (a clip: its whole loop), else the
    // canvas, so it is never larger than the canvas.
    let box;
    if (layer.kind === 'live') {
      // What simulateEdge's child shows at this step, as the dope sheet's row does.
      const child = simulateEdge(d, graphId, edge.id, parameters)[f.index]?.get(layer.id), position = child?.state.position;
      const sub = graphById(d, layer.graph), played = position?.kind === 'edge' ? sub?.edges[position.edge] : null;
      const shown = (id, step) => bounds(session.composite({graph: layer.graph, edge: id, step})?.data ?? null);
      box = played ? shown(played.id, position.reversed ? played.steps - 1 - position.step : position.step) ?? union(Array.from({length: played.steps}, (_, step) => shown(played.id, step))) : null;
    } else if (layer.kind === 'clip') {
      const entry = contentOf(edge, layer.id), cel = entry?.cels[f.index], child = entry && edgeById(d, entry.edge);
      const shown = step => bounds(session.composite({graph: layer.graph, edge: entry.edge, step})?.data ?? null);
      box = (Number.isInteger(cel) ? shown(cel) : null) ?? (child ? union(Array.from({length: child.steps}, (_, step) => shown(step))) : null);
    } else {
      box = (f.id === null ? null : bounds(d.pixels.get(f.id))) ?? union([...new Set(celsOf(edge, layer.id) ?? [])].map(id => id === null ? null : bounds(d.pixels.get(id))));
    }
    box ??= {x: 0, y: 0, w: d.width, h: d.height};
    layerMemo = {key, value: {graphId, layer: layer.id, kind: layer.kind, label: layerLabel(graph, layer), edge: edge.id, step: f.index, parameters, t, box,
      parent: outer ? worldMatrix(d, graph, outer, edge, f.index, parameters) : null}};
    return layerMemo.value;
  }
  // A pointer position in the space the layer's transform lives in (its
  // parent's), or null under a parent scaled to nothing; and the screen
  // pixels per pixel of that space, for the hit radii.
  function layerPoint(p, s) {
    const cx = (p.sx - view.x) / view.k, cy = (p.sy - view.y) / view.k;
    return s.parent ? unmapPoint(s.parent, cx, cy) : {x: cx, y: cy};
  }
  const layerZoom = s => view.k * (s.parent ? Math.sqrt(Math.abs(s.parent[0] * s.parent[3] - s.parent[1] * s.parent[2])) : 1);
  // What the stage says about the active layer (6.3): that it is drawn
  // untransformed, why it takes no paint, or that its drawing is shown at
  // other places too, with Make unique. Shown over the stage's top edge.
  function renderNotice() {
    const parts = [];
    let shared = false;
    if (ready()) {
      const mode = stageMode(), refused = movingLayer() ? null : session.paintRefusal(), id = drawingOnShow();
      if (mode.kind === 'untransformed' && !movingLayer()) parts.push(`Drawing ${mode.label} untransformed: it is rotated or scaled at this step.`);
      if (refused) parts.push(refused);
      else if (id !== null && session.frame.layer !== null) {
        const count = places(id);
        if (count > 0) { parts.push(`This drawing is also shown at ${count} other place${count === 1 ? '' : 's'}.`);shared = true; }
      }
    }
    const text = parts.join(' ');
    if (notice.querySelector('[data-notice-text]').textContent !== text) notice.querySelector('[data-notice-text]').textContent = text;
    notice.hidden = !text;
    notice.querySelector('[data-make-unique]').hidden = !shared;
    notice.querySelector('[data-enter-clip]').hidden = !(ready() && !movingLayer() && ['clip', 'live'].includes(activeKind()));
  }
  // Make unique from the notice: the run at the step gets its own copy.
  function uniqueHere() {
    const f = session.frame;
    if (!f || !editable()) return;
    onInteract();
    try {
      const edit = makeUnique(doc(), f.edge, f.index, {layer: f.layer});
      session.edit(edit.change, edit);
      message('');
    } catch (error) { message(error.message || String(error)); }
  }
  // Play graph's picture (6.9) from the entries of the machine tree: one
  // plain item is its drawing, and the last composite is kept while the
  // entries stay the same.
  let previewMemo = {key: null, surface: null};
  function previewSurface(d, entries) {
    if (!entries.length) return blankSurface(d);
    if (entries.length === 1 && plainItem(entries[0])) return surfaceOf(entries[0][1]) ?? blankSurface(d);
    const key = `${docVersion}|${JSON.stringify(entries)}`;
    if (previewMemo.key !== key) previewMemo = {key, surface: compositeOf(d, entries)};
    return previewMemo.surface;
  }
  // The stage's picture: the composite with the active layer as it is being
  // painted. A pending transform is drawn into a copy of the document's
  // pixels; one plain item is drawn as it is.
  function stagePixels() {
    const d = doc(), f = floatPending() ? currentFloat() : null;
    if (preview?.entries) return previewSurface(d, preview.entries);
    if (previewEmpty()) return blankSurface(d);
    if (previewPlace()) {
      const {graph, edge, step} = preview, request = {graph, edge, step}, entries = session.compositeEntries(request);
      if (!entries) return surfaceOf(frameId()) ?? blankSurface(d);
      if (entries.length === 1 && plainItem(entries[0])) return surfaceOf(entries[0][1]) ?? blankSurface(d);
      return entries.length ? session.composite(request) : blankSurface(d);
    }
    if (preview) return surfaceOf(frameId());
    if (gesture?.type === 'layer') { const moved = layerPreview(gesture);if (moved) return moved; }
    if (fieldPreview?.version === docVersion) return fieldPreview.surface;
    const floating = f ? surface(d.format, d.width, d.height, floatView(f).data) : null;
    if (stageMode().kind === 'untransformed' && !movingLayer()) {
      const id = session.pending?.id ?? drawingOnShow();
      return floating ?? (id !== null ? surfaceOf(id) : null) ?? blankSurface(d);
    }
    const entries = session.compositeEntries({stage: true}) ?? [];
    if (entries.length === 1 && plainItem(entries[0])) {
      if (floating && f.id === entries[0][1]) return floating;
      return surfaceOf(entries[0][1]) ?? blankSurface(d);
    }
    if (!entries.length) return blankSurface(d);
    if (floating) return compositeOf({...d, pixels: new Map(d.pixels).set(f.id, floating.data)}, entries);
    return session.composite({stage: true}) ?? blankSurface(d);
  }
  // A gesture that paints in place tells the session as it goes, so the
  // composites that draw its drawings are made again.
  function touched(g) {
    if (g?.entries?.length) session.painted(g.entries.map(entry => entry.id));
  }

  // Edits ---------------------------------------------------------------------------

  // The frames an operation reaches: the selected frame first, then the
  // others of the scope, as [{id, weight}] with each id once.
  function targets() {
    const d = doc(), f = session.frame, edge = f && edgeById(d, f.edge), cels = edge && celsOf(edge, f.layer);
    if (!cels) return [];
    const list = new Map();
    for (const {index, weight} of paintTargets(edge.steps, f.index, {scope: scope.kind, radius: scope.radius, fade: scope.fade})) {
      const id = cels[index];
      if (d.pixels.has(id)) list.set(id, Math.max(list.get(id) ?? 0, weight));
    }
    return [...list].map(([id, weight]) => ({id, weight}));
  }

  // Records a change of one or more frames as one undo step. `change` gets a
  // surface and the frame's weight for each frame of `ids`. Errors are shown
  // in the status line, as the graph does.
  function editFrames(ids, change) {
    try {
      const weights = new Map(targets().map(t => [t.id, t.weight]));
      const result = session.edit(d => {
        let changed;
        for (const id of ids) changed = change(surface(d.format, d.width, d.height, d.pixels.get(id)), weights.get(id) ?? 1) || changed;
        return changed;
      }, {frames: ids, edge: session.frame?.edge});
      if (result !== undefined) paintVersion++;
      message('');
      return result;
    } catch (error) {
      message(error.message || String(error));
      return undefined;
    }
  }
  function editFrame(id, change) {
    return editFrames([id], change);
  }
  // A gesture that painted into its frames as the pointer moved is recorded
  // once, at its end, with the copies taken when it started: one undo step
  // scoped to no edge (6.4). One that painted a pending drawing on an empty
  // cel records the drawing and the cel, or nothing when it stayed blank.
  function commitInPlace(g) {
    if (g.pending) { commitPending();return; }
    const entries = g.entries.filter(entry => doc()?.pixels.get(entry.id) === entry.data);
    if (!entries.length) return;
    try {
      if (session.commitInPlace(entries, {edge: g.edge}) !== undefined) paintVersion++;
    } catch (error) {
      for (const entry of entries) entry.data.set(entry.base);
      session.painted(entries.map(entry => entry.id));
      message(error.message || String(error));
    }
  }
  function commitPending() {
    const pending = session.pending;
    if (!pending) return;
    try {
      if (session.commitCel() !== undefined) paintVersion++;
    } catch (error) {
      // Nothing was recorded, so the drawing shows nowhere: it goes.
      if (!poolOrder(doc()).includes(pending.id)) doc().pixels.delete(pending.id);
      message(error.message || String(error));
    }
  }
  function restoreInPlace(g) {
    if (g.pending) { session.cancelCel();return; }
    for (const entry of g.entries) if (entry.base && doc()?.pixels.get(entry.id) === entry.data) entry.data.set(entry.base);
    touched(g);
  }

  // Rendering -----------------------------------------------------------------------

  function measure() {
    const rect = display.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) { width = display.clientWidth || rect.width;height = display.clientHeight || rect.height; }
    else { width = FALLBACK_SIZE.width;height = FALLBACK_SIZE.height; }
  }
  function fitView() {
    const d = doc();
    if (!d) return;
    // The frame fills the stage, whatever scale that takes.
    const k = clamp(Math.min((width - 2 * FIT_PADDING) / d.width, (height - 2 * FIT_PADDING) / d.height), ZOOM_MIN, ZOOM_MAX);
    view = {k, x: Math.round((width - d.width * k) / 2), y: Math.round((height - d.height * k) / 2)};
  }
  // Pans back when the frame would leave the stage entirely, so it can
  // always be found again.
  function keepInView() {
    const d = doc(), margin = 24;
    view.x = clamp(view.x, margin - d.width * view.k, width - margin);
    view.y = clamp(view.y, margin - d.height * view.k, height - margin);
  }
  // Applies the fit as soon as the document or the stage changes, so pointer
  // input never uses a stale transform.
  function syncView() {
    if (!doc() || !autoFit) return;
    measure();
    fitView();
  }
  function zoomAt(sx, sy, k) {
    k = clamp(k, ZOOM_MIN, ZOOM_MAX);
    view = {k, x: sx - (sx - view.x) * k / view.k, y: sy - (sy - view.y) * k / view.k};
    autoFit = false;
    requestDraw();
  }
  function zoomStep(direction) {
    measure();
    const next = direction > 0 ? ZOOM_STEPS.find(step => step > view.k * 1.001) ?? ZOOM_MAX : [...ZOOM_STEPS].reverse().find(step => step < view.k / 1.001) ?? ZOOM_MIN;
    zoomAt(width / 2, height / 2, next);
  }
  function fit() { autoFit = true;requestDraw(); }

  function ensureBuffers(d) {
    if (frameCanvas.width !== d.width || frameCanvas.height !== d.height || !frameImage) {
      frameCanvas.width = ghostCanvas.width = d.width;frameCanvas.height = ghostCanvas.height = d.height;
      frameContext = frameCanvas.getContext?.('2d') ?? null;ghostContext = ghostCanvas.getContext?.('2d') ?? null;
      frameImage = frameContext?.createImageData(d.width, d.height) ?? null;
      ghostImage = ghostContext?.createImageData(d.width, d.height) ?? null;
      ghostKey = '';
    }
    return Boolean(frameImage);
  }
  // Converts the frame to RGBA. Cheap enough to run on every pointer move at
  // the largest size; the scaling is left to drawImage.
  // The runtime's empty output: transparent in Matte and Image, 0 in a Field.
  let blank = null;
  function blankSurface(d) {
    if (!blank || blank.format !== d.format || blank.width !== d.width || blank.height !== d.height) blank = surface(d.format, d.width, d.height, blankFrame(d));
    return blank;
  }
  // A moved float shows the frame as Apply would leave it (stagePixels).
  function refreshFrame() {
    const d = doc(), s = d && stagePixels();
    if (!d || !s || !ensureBuffers(d)) return;
    toRGBA(s, frameImage.data);
    frameContext.putImageData(frameImage, 0, 0);
  }
  // The onion's ghosts are what the stage shows at the ghosts' steps: the
  // composite of the layers on show there, from the session's cache, so
  // unchanged steps are never composited again. A stage that shows the
  // active drawing untransformed ghosts its drawings alone, and a ghost
  // without a step (a pin the active layer no longer shows) is its drawing.
  function currentGhosts() {
    if (preview || !doc() || !session.frame) return [];
    // A one-frame loop is its own neighbour; a ghost of the frame on show
    // would only tint it.
    const id = frameId();
    return ghosts().filter(ghost => ghost.id !== id && doc().pixels.has(ghost.id));
  }
  function ghostSurface(ghost, composite) {
    if (!composite || !Number.isInteger(ghost.step)) return surfaceOf(ghost.id);
    const request = {edge: ghost.edge, step: ghost.step, stage: true}, entries = session.compositeEntries(request);
    if (!entries) return surfaceOf(ghost.id);
    if (entries.length === 1 && plainItem(entries[0])) return surfaceOf(entries[0][1]) ?? blankSurface(doc());
    return entries.length ? session.composite(request) : blankSurface(doc());
  }
  // Whether the ghosts are composites, drawn on the canvas rather than
  // through the active layer's mapping.
  let ghostsComposite = false;
  // The ghosts change only when the frame, the onion settings or a ghost's
  // pixels change, so they are composed once and cached.
  function refreshGhosts(list) {
    const d = doc();
    if (!list.length || !ensureBuffers(d)) return false;
    const style = ghostStyle() ?? {}, scale = Math.max(0, Math.min(100, style.opacity ?? 100)) / 100, mode = style.colour === 'true' ? 'true' : 'tinted';
    ghostsComposite = stageMode().kind !== 'untransformed' || movingLayer();
    const shown = list.map(ghost => ({ghost, surface: ghostSurface(ghost, ghostsComposite)})).filter(item => item.surface);
    const key = d.format + d.width + 'x' + d.height + ':' + paintVersion + ':' + scale + mode + ghostsComposite + ':' + shown.map(({ghost: g, surface: from}) => `${g.id}/${identity(from.data)}/${g.side}/${g.distance}`).join(',');
    if (key === ghostKey) return true;
    ghostKey = key;
    ghostImage.data.fill(0);
    // Farther ghosts first, so nearer ones lie on top.
    for (const {ghost, surface: from} of [...shown].sort((a, b) => b.ghost.distance - a.ghost.distance)) {
      addGhost(ghostImage.data, from, ONION_TINTS[ghost.side], (ONION_STRENGTH[ghost.distance - 1] ?? 0.15) * scale, mode);
    }
    ghostContext.putImageData(ghostImage, 0, 0);
    return true;
  }
  // Inside a subgraph entered through a clip, the parent's picture lies
  // faded behind the stage (6.6), mapped by the inverse of the clip's world
  // matrix so it lines up with the subgraph's canvas, and kept to the
  // canvas. Its pixels are converted once per composite the session gives.
  const contextCanvas = document.createElement('canvas');
  let contextFor = null, contextShown = false;
  function drawParentContext(ctx, d) {
    const context = preview ? null : session.parentContext?.() ?? null;
    contextShown = false;
    if (!context) return;
    const [a, b, c, e, tx, ty] = context.matrix, det = a * e - b * c;
    if (contextFor !== context.surface) {
      contextCanvas.width = d.width;contextCanvas.height = d.height;
      const contextContext = contextCanvas.getContext?.('2d');
      if (!contextContext) return;
      const image = contextContext.createImageData(d.width, d.height);
      toRGBA(context.surface, image.data);
      contextContext.putImageData(image, 0, 0);
      contextFor = context.surface;
    }
    const {x, y, k} = view;
    ctx.save();
    ctx.beginPath();ctx.rect(x, y, d.width * k, d.height * k);ctx.clip();
    ctx.translate(x, y);ctx.scale(k, k);
    ctx.transform(e / det, -c / det, -b / det, a / det, (b * ty - e * tx) / det, (c * tx - a * ty) / det);
    ctx.globalAlpha = context.opacity;ctx.imageSmoothingEnabled = false;
    ctx.drawImage(contextCanvas, 0, 0, d.width, d.height);
    ctx.restore();
    contextShown = true;
  }
  // Draws a frame-sized canvas at the view's scale. With a whole number of
  // screen pixels per frame pixel, nearest-neighbour scaling is exact. In
  // between it would give frame pixels of unequal size, so the frame is first
  // enlarged by the next whole factor and then scaled down smoothly: every
  // pixel keeps the same size and gets a soft edge instead.
  const sharpCanvas = document.createElement('canvas');
  function drawPixels(ctx, source, x, y, w, h, scale) {
    const whole = Math.max(1, Math.ceil(scale - 1e-6));
    const sharpContext = Math.abs(scale - Math.round(scale)) < 1e-6 || source.width * whole * source.height * whole > SHARP_PIXELS_MAX ? null : sharpCanvas.getContext?.('2d') ?? null;
    if (!sharpContext) { ctx.imageSmoothingEnabled = false;ctx.drawImage(source, x, y, w, h);return; }
    let from = source;
    if (whole > 1) {
      const sharpWidth = source.width * whole, sharpHeight = source.height * whole;
      if (sharpCanvas.width !== sharpWidth || sharpCanvas.height !== sharpHeight) { sharpCanvas.width = sharpWidth;sharpCanvas.height = sharpHeight; }
      else sharpContext.clearRect(0, 0, sharpWidth, sharpHeight);
      sharpContext.imageSmoothingEnabled = false;
      sharpContext.drawImage(source, 0, 0, sharpWidth, sharpHeight);
      from = sharpCanvas;
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = scale < 1 ? 'high' : 'low';
    ctx.drawImage(from, x, y, w, h);
    ctx.imageSmoothingEnabled = false;
  }
  function requestDraw() {
    if (drawPending) return;
    drawPending = true;
    (globalThis.requestAnimationFrame ?? (callback => setTimeout(callback, 16)))(() => { if (drawPending) draw(); });
    // A browser can hold animation frames back (a hidden page, a web app
    // resumed from the background). Without this timer the request would stay
    // pending and the canvas would keep its old picture.
    drawFallback = setTimeout(() => { if (drawPending) draw(); }, DRAW_FALLBACK_MS);
  }
  let checker = {key: '', pattern: null};
  function checkerPattern(ctx, light, dark) {
    const key = light + dark;
    if (checker.key === key) return checker.pattern;
    const tile = document.createElement('canvas');
    tile.width = tile.height = 16;
    const tileContext = tile.getContext?.('2d');
    if (!tileContext) return null;
    tileContext.fillStyle = light;tileContext.fillRect(0, 0, 16, 16);
    tileContext.fillStyle = dark;tileContext.fillRect(8, 0, 8, 8);tileContext.fillRect(0, 8, 8, 8);
    checker = {key, pattern: ctx.createPattern?.(tile, 'repeat') ?? null};
    return checker.pattern;
  }
  function token(name, fallback) {
    return getComputedStyle(parent).getPropertyValue(name).trim() || fallback;
  }
  // Draws the stage: checkerboard, ghosts, frame, grid, selection and the
  // brush footprint under the pointer.
  function draw() {
    paint();
    // Safari on iOS can show the picture of the draw before: the frame goes
    // through a buffer canvas, and a copy from that canvas may still hold
    // its previous content. With a mouse the next pointer move repaints; a
    // touch screen has none, so one more paint follows each draw.
    if (destroyed || settlePending) return;
    settlePending = true;
    setTimeout(() => { settlePending = false;if (!destroyed) paint(); }, SETTLE_MS);
  }
  function paint() {
    drawPending = false;
    clearTimeout(drawFallback);
    if (destroyed) return;
    const d = doc();
    renderChrome();
    renderNotice();
    measure();
    if (d && autoFit) fitView();
    else if (d) keepInView();
    $('[data-zoom-level]').textContent = Math.round(view.k * 100) + '%';
    const dpr = globalThis.devicePixelRatio || 1;
    const backingWidth = Math.max(1, Math.round(width * dpr)), backingHeight = Math.max(1, Math.round(height * dpr));
    if (display.width !== backingWidth || display.height !== backingHeight) { display.width = backingWidth;display.height = backingHeight; }
    const ctx = display.getContext?.('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (!d || (preview ? !previewEmpty() && !previewPlace() && !d.pixels.has(frameId()) : !session.frame)) return;
    refreshFrame();
    const list = currentGhosts(), hasGhosts = refreshGhosts(list);
    const {x, y, k} = view, w = d.width * k, h = d.height * k;
    // A mapped layer's drawing space is drawn through W(L): what is drawn in
    // it afterwards (ghosts, mirror axes, the selection, the footprint and
    // the handles) lands where the composite shows the layer's pixels.
    const mapped = stageMode().kind === 'mapped' ? stageMode().matrix : null;
    const layerSpace = () => {
      ctx.save();
      if (mapped) { ctx.translate(x, y);ctx.scale(k, k);ctx.transform(mapped[0], mapped[2], mapped[1], mapped[3], mapped[4], mapped[5]);ctx.scale(1 / k, 1 / k);ctx.translate(-x, -y); }
    };
    ctx.imageSmoothingEnabled = false;
    // A checkerboard of fixed screen size under transparent pixels, aligned
    // with the frame's corner.
    const pattern = checkerPattern(ctx, token('--anim-checker-a', '#d7d5cb'), token('--anim-checker-b', '#c8c6bb'));
    ctx.save();
    ctx.translate(x, y);
    ctx.fillStyle = pattern ?? token('--anim-checker-a', '#d7d5cb');
    ctx.fillRect(Math.max(0, -x), Math.max(0, -y), Math.min(w, width - x) - Math.max(0, -x), Math.min(h, height - y) - Math.max(0, -y));
    ctx.restore();
    // A Field is opaque everywhere, so its ghosts go over the frame; in the
    // other formats they show through the transparent parts, under it.
    const ghostsOnTop = d.format === 'field';
    drawParentContext(ctx, d);
    const ghostSpace = () => ghostsComposite ? ctx.save() : layerSpace();
    if (hasGhosts && !ghostsOnTop) { ghostSpace();drawPixels(ctx, ghostCanvas, x, y, w, h, k * dpr);ctx.restore(); }
    drawPixels(ctx, frameCanvas, x, y, w, h, k * dpr);
    if (hasGhosts && ghostsOnTop) { ghostSpace();ctx.globalAlpha = 0.8;drawPixels(ctx, ghostCanvas, x, y, w, h, k * dpr);ctx.globalAlpha = 1;ctx.restore(); }
    const hairline = 1 / dpr;
    if (k >= GRID_SCALE) {
      ctx.fillStyle = token('--anim-grid', 'rgba(128, 128, 128, 0.35)');
      // Each line sits on a whole screen pixel, so the grid stays one crisp
      // hairline at fractional zooms.
      const snap = value => Math.round(value * dpr) / dpr;
      for (let column = 1; column < d.width; column++) { const gx = snap(x + column * k);if (gx >= 0 && gx <= width) ctx.fillRect(gx, Math.max(y, 0), hairline, Math.min(h, height)); }
      for (let row = 1; row < d.height; row++) { const gy = snap(y + row * k);if (gy >= 0 && gy <= height) ctx.fillRect(Math.max(x, 0), gy, Math.min(w, width), hairline); }
    }
    ctx.strokeStyle = token('--line', '#343a3b');ctx.lineWidth = 1;
    ctx.strokeRect(x - 0.5, y - 0.5, w + 1, h + 1);
    if (!preview) {
      const snap = value => Math.round(value * dpr) / dpr, thick = Math.max(1, Math.round(dpr)) / dpr;
      const vertical = at => ctx.fillRect(snap(x + at * k - thick / 2), y, thick, h), horizontal = at => ctx.fillRect(x, snap(y + at * k - thick / 2), w, thick);
      if (guides.grid) {
        ctx.fillStyle = token('--anim-guide', 'rgba(128, 128, 128, 0.6)');
        for (let column = guides.gridW; column < d.width; column += guides.gridW) vertical(column);
        for (let row = guides.gridH; row < d.height; row += guides.gridH) horizontal(row);
      }
      if (guides.centre) { ctx.fillStyle = token('--anim-centre', 'rgb(214, 51, 132)');vertical(d.width / 2);horizontal(d.height / 2); }
    }
    layerSpace();
    if (!preview && (mirror.x || mirror.y)) {
      // The mirror axes, dashed so they differ from the centre lines.
      ctx.save();
      ctx.beginPath();
      if (mirror.x) { ctx.moveTo(x + w / 2, y);ctx.lineTo(x + w / 2, y + h); }
      if (mirror.y) { ctx.moveTo(x, y + h / 2);ctx.lineTo(x + w, y + h / 2); }
      ctx.setLineDash?.([6, 4]);ctx.lineWidth = 1;ctx.strokeStyle = token('--anim-centre', 'rgb(214, 51, 132)');ctx.stroke();
      ctx.restore();
    }
    // The selection marches; while a new one is drawn in Replace mode the old
    // one is hidden, and a floated selection marches where the float shows it.
    const g = gesture, drawingNew = (g?.type === 'marquee' || g?.type === 'lasso') && g.mode === 'replace', f = preview ? null : currentFloat();
    const shown = f ? (f.selected ? (f.t === f.start ? f.mask : floatView(f).mask) : null) : g?.type === 'move' ? g.shown : drawingNew ? null : selection;
    const shownMask = shown && shown.length === d.width * d.height ? shown : null;
    const ants = shownMask && outlineOf(shownMask, d).length <= ANTS_MAX_SEGMENTS;
    if (ants) marchingAnts(ctx, outlineOf(shownMask, d));
    else if (shownMask) drawTint(ctx, shownMask, d, x, y, w, h);
    if (f) drawHandles(ctx, f.t, f.box, {grabbed: gesture?.type === 'handle' && gesture.drag?.handle === 'pivot'});
    if (g?.type === 'marquee' && g.rect) outline(ctx, [[g.rect.x, g.rect.y, g.rect.x + g.rect.w, g.rect.y + g.rect.h]], true);
    if (g?.type === 'lasso') pathOverlay(ctx, g.points, true, []);
    if (polygon || g?.type === 'corner') {
      const points = polygon?.points ?? [];
      const next = g?.type === 'corner' ? g.point : hover?.fx !== undefined && tool().kind === 'lasso' ? cornerOf(hover) : null;
      const corners = next ? [...points, next] : points;
      pathOverlay(ctx, corners, false, corners);
    }
    const marked = snapMark && snapActive();
    if (hover && !sizing && !gesture?.type?.match?.(/pan|marquee|move/) && paintable() && !(marked && tool().box) && !['lasso', 'transform', 'layer'].includes(tool().kind)) {
      const t = tool();
      const cells = t.kind === 'stroke' || (t.kind === 'drag' && t.id === 'line') ? footprint(brushSize(), shapeOf(t)) : footprint(1);
      outline(ctx, footprintEdges(cells, hover.x, hover.y), false);
    }
    if (sizing && paintable()) outline(ctx, footprintEdges(footprint(brushSize(), shapeOf(tool())), Math.floor((width / 2 - x) / k), Math.floor((height / 2 - y) / k)), false);
    if (marked && !sizing) {
      // A cross in a circle on the target the shape snaps to.
      const mx = x + snapMark.x * k, my = y + snapMark.y * k;
      ctx.beginPath();
      ctx.arc(mx, my, 5, 0, Math.PI * 2);
      ctx.moveTo(mx - 9, my);ctx.lineTo(mx + 9, my);ctx.moveTo(mx, my - 9);ctx.lineTo(mx, my + 9);
      ctx.lineWidth = 3.5;ctx.strokeStyle = '#121210';ctx.stroke();
      ctx.lineWidth = 1.5;ctx.strokeStyle = '#f4f2e8';ctx.stroke();
    }
    ctx.restore();
    // The Move layer tool's handles, where the composite shows the layer.
    const moving = !preview && movingLayer() && ready() ? layerState() : null;
    if (moving) {
      const g = gesture?.type === 'layer' ? gesture : null;
      drawHandles(ctx, g ? g.now : moving.t, moving.box, {matrix: moving.parent, zoom: layerZoom(moving), grabbed: g?.drag.handle === 'pivot'});
    }
    if (ants) marchAnts();
  }
  // The outline of a selection mask, kept for the mask it was made from:
  // masks are replaced, never changed in place.
  function outlineOf(mask, d) {
    if (outlineCache.mask !== mask) outlineCache = {mask, segments: maskOutline(mask, d.width, d.height)};
    return outlineCache.segments;
  }
  // A selection too ragged for ants (a wand over noise or dither) is shown
  // as a blue tint over its pixels, which costs one image per paint.
  const tintCanvas = document.createElement('canvas');
  let tintFor = null;
  function drawTint(ctx, mask, d, x, y, w, h) {
    if (tintFor !== mask) {
      tintCanvas.width = d.width;tintCanvas.height = d.height;
      const tintContext = tintCanvas.getContext?.('2d');
      if (!tintContext) return;
      const image = tintContext.createImageData(d.width, d.height);
      for (let index = 0; index < mask.length; index++) if (mask[index]) image.data.set([64, 156, 255, 120], index * 4);
      tintContext.putImageData(image, 0, 0);
      tintFor = mask;
    }
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tintCanvas, x, y, w, h);
  }
  // Pixel edges as a white line under black dashes that move along it.
  function marchingAnts(ctx, segments) {
    const {x, y, k} = view;
    ctx.save();
    ctx.beginPath();
    for (const [x0, y0, x1, y1] of segments) { ctx.moveTo(x + x0 * k, y + y0 * k);ctx.lineTo(x + x1 * k, y + y1 * k); }
    ctx.lineWidth = 1;ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';ctx.stroke();
    ctx.setLineDash?.([4, 4]);ctx.lineDashOffset = -antPhase;ctx.strokeStyle = 'rgba(0, 0, 0, 0.9)';ctx.stroke();
    ctx.restore();
  }
  // Moves the ants on while a selection shows. A hidden page skips the
  // paint; a hidden canvas stops them until its next paint.
  function marchAnts() {
    if (antsTimer || destroyed || !visible) return;
    antsTimer = setTimeout(() => {
      antsTimer = null;
      if (destroyed || !selection || !visible) return;
      if (globalThis.document?.hidden) { marchAnts();return; }
      antPhase = (antPhase + 2) % 8;
      paint();
    }, ANTS_MS);
  }
  // A lasso or polygon in progress, in canvas units: the path, closed back to
  // its start with a dashed line while it is open, and a marker on each of
  // `corners` (the first one larger, as it closes the polygon).
  function pathOverlay(ctx, points, closing, corners) {
    if (!points.length) return;
    const {x, y, k} = view, at = point => [x + point.x * k, y + point.y * k];
    ctx.save();
    ctx.beginPath();
    points.forEach((point, index) => (index ? ctx.lineTo : ctx.moveTo).call(ctx, ...at(point)));
    ctx.lineWidth = 3;ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';ctx.stroke();
    ctx.lineWidth = 1;ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';ctx.stroke();
    if (closing && points.length > 2) {
      ctx.beginPath();ctx.moveTo(...at(points.at(-1)));ctx.lineTo(...at(points[0]));
      ctx.setLineDash?.([3, 3]);ctx.stroke();ctx.setLineDash?.([]);
    }
    corners.forEach((point, index) => {
      const [cx, cy] = at(point), r = index ? 3 : 5;
      ctx.beginPath();ctx.rect(cx - r, cy - r, 2 * r, 2 * r);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';ctx.fill();
      ctx.lineWidth = 1;ctx.strokeStyle = 'rgba(0, 0, 0, 0.9)';ctx.stroke();
    });
    ctx.restore();
  }
  // Draws rectangles or edge segments (in frame pixels) as a dark and a light
  // line, visible on any colour.
  function outline(ctx, items, rectangles) {
    const {x, y, k} = view;
    ctx.save();
    ctx.beginPath();
    for (const [x0, y0, x1, y1] of items) {
      if (rectangles) ctx.rect(x + x0 * k + 0.5, y + y0 * k + 0.5, (x1 - x0) * k - 1, (y1 - y0) * k - 1);
      else { ctx.moveTo(x + x0 * k, y + y0 * k);ctx.lineTo(x + x1 * k, y + y1 * k); }
    }
    ctx.lineWidth = 3;ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';ctx.stroke();
    ctx.lineWidth = 1;ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    if (rectangles) ctx.setLineDash?.([4, 3]);
    ctx.stroke();
    ctx.restore();
  }
  const edgeCache = new Map();
  // The outline of a brush footprint as unit edge segments, placed at (px, py).
  function footprintEdges(cells, px, py) {
    let edges = edgeCache.get(cells);
    if (!edges) {
      const set = new Set();
      for (let index = 0; index < cells.length; index += 2) set.add(cells[index] + ',' + cells[index + 1]);
      edges = [];
      for (let index = 0; index < cells.length; index += 2) {
        const cx = cells[index], cy = cells[index + 1];
        if (!set.has(cx + ',' + (cy - 1))) edges.push([cx, cy, cx + 1, cy]);
        if (!set.has(cx + ',' + (cy + 1))) edges.push([cx, cy + 1, cx + 1, cy + 1]);
        if (!set.has((cx - 1) + ',' + cy)) edges.push([cx, cy, cx, cy + 1]);
        if (!set.has((cx + 1) + ',' + cy)) edges.push([cx + 1, cy, cx + 1, cy + 1]);
      }
      edgeCache.set(cells, edges);
    }
    return edges.map(([x0, y0, x1, y1]) => [x0 + px, y0 + py, x1 + px, y1 + py]);
  }

  // Toolbar, options and the empty state ----------------------------------------------

  let renderedOptions = '', renderedTool = null;
  function renderChrome() {
    const d = doc(), canEdit = editable(), shown = Boolean(preview) || Boolean(session.frame);
    if (statusLine.textContent && contextKey() !== messageContext) statusLine.textContent = '';
    // A live layer's picture is simulateEdge's (S12); Play graph runs it.
    // Play graph shows how it really plays.
    if (!statusLine.textContent && !preview && activeKind() === 'live') message(LIVE_STATUS);
    else if (preview && statusLine.textContent === LIVE_STATUS) statusLine.textContent = '';
    // The preview hides the tools and the colour panel; the stage takes their room.
    parent.classList.toggle('previewing', Boolean(preview));
    display.classList.toggle('drawing', ['stroke', 'drag', 'move', 'shift'].includes(gesture?.type));
    // A tool can be chosen whenever a step is on show; a layer that takes
    // no paint says why when it is pressed (renderNotice).
    for (const button of parent.querySelectorAll('[data-tool]')) {
      button.setAttribute('aria-pressed', String(button.dataset.tool === toolId));
      button.disabled = !ready();
    }
    for (const button of parent.querySelectorAll('[data-transform]')) button.disabled = !canEdit || (button.dataset.transform === 'rotate' && !canRotate(d));
    const rotateButton = $('[data-transform="rotate"]');
    rotateButton.title = d && !canRotate(d) ? 'Rotate needs a square canvas' : 'Rotate the frame 90° clockwise';
    for (const button of parent.querySelectorAll('[data-guide]')) button.setAttribute('aria-pressed', String(guides[button.dataset.guide]));
    for (const button of parent.querySelectorAll('[data-mirror]')) button.setAttribute('aria-pressed', String(mirror[button.dataset.mirror]));
    // The grid size only matters while the grid is shown or snapped to.
    $('.anim-grid-step').hidden = !(guides.grid || guides.snap);
    for (const input of parent.querySelectorAll('[data-grid-step]')) if (document.activeElement !== input) input.value = String(guides.gridW);
    for (const button of parent.querySelectorAll('.anim-zoom button')) button.disabled = !d;
    // Undo also cancels a pending transform, and nothing is redone past one.
    $('[data-undo]').disabled = !session.canUndo && !floatPending();
    $('[data-redo]').disabled = !session.canRedo || floatPending();
    let empty = '';
    if (!d) empty = '';
    else if (!d.edges.length) empty = 'Add states and an edge in the graph, then draw its frames here.';
    else if (!shown) empty = 'Select an edge in the graph to draw its frames.';
    emptyLine.textContent = empty;emptyLine.hidden = !empty;
    display.hidden = !d || !shown;
    renderOptions();
  }
  // The options bar is rebuilt only when the tool, the format or the scope
  // changes, so a dragged slider keeps its pointer.
  function renderOptions() {
    const t = tool(), d = doc(), type = typeOf(t);
    // A filled shape ignores the brush size, and a Field has no transparency to lock.
    const shown = option => !(option === 'size' && t.box && settings.shapeFill[t.id] !== 'outline') && !(option === 'lock' && d?.format === 'field');
    const options = (preview || !d ? [] : type?.density ? [...t.options, 'density'] : t.options).filter(shown);
    const f = options.includes('transform') ? currentFloat() : null;
    const key = [t.id, options.join(), Boolean(selection), Boolean(clipboard), editable(), canPaste(), d?.format, scope.kind, Boolean(preview), session.frame?.count,
      settings.lasso, polygon ? polygon.points.length >= 3 : 'none', Boolean(f), options.includes('layer') && settings.freeScale].join(':');
    const host = $('[data-options]');
    if (key !== renderedOptions) {
      renderedOptions = key;
      // The brush settings stay usable without a frame to draw on, so a brush
      // can be set up before an edge is selected. What acts on a frame is off.
      const disabled = editable() ? '' : 'disabled';
      const parts = [];
      if (options.includes('sample')) {
        parts.push(`<span class="anim-option anim-choices" role="group" aria-label="Sample"><button data-sample="layer" title="Take the colour of the active layer's drawing">Layer</button><button data-sample="all" title="Take the colour the animation shows here, all layers together">All layers</button></span>`);
      }
      if (options.includes('lasso')) {
        parts.push(`<span class="anim-option anim-choices" role="group" aria-label="Lasso shape"><button data-lasso="free" title="Draw around the pixels to select">Freehand</button><button data-lasso="polygon" title="Tap the corners of a polygon">Polygon</button></span>`);
        if (polygon) parts.push(`<span class="anim-option anim-actions"><button data-polygon="done" title="Close the polygon and select inside it (Enter)" ${polygon.points.length >= 3 ? '' : 'disabled'}>Done</button><button data-polygon="cancel" title="Drop the polygon (Escape)">Cancel</button></span>`);
      }
      // The selection mode comes first: without Shift and Alt it is changed for many gestures.
      if (options.includes('selection')) {
        const modifier = name => isMac ? {Shift: '⇧', Alt: '⌥'}[name] : name;
        parts.push(`<span class="anim-option anim-choices" role="group" aria-label="Selection mode"><button data-selection-mode="replace" title="A new selection replaces the old one">Replace</button><button data-selection-mode="add" title="Add to the selection (hold ${modifier('Shift')})">Add</button><button data-selection-mode="subtract" title="Subtract from the selection (hold ${modifier('Alt')})">Subtract</button></span>`);
      }
      if (options.includes('fill-style')) parts.push(`<span class="anim-option anim-choices" role="group" aria-label="${t.label} style"><button data-shape-fill="filled" title="Filled ${t.label.toLowerCase()}">Filled</button><button data-shape-fill="outline" title="An outline inside the box, as wide as the brush size">Outline</button></span>`);
      if (options.includes('type')) parts.push(`<label class="anim-option" title="Brush type: the shape of the tip and how it paints"><select data-brush-type aria-label="Brush type">${BRUSH_TYPES.filter(item => !(item.pen && t.erase)).map(item => `<option value="${item.id}" data-preview="${typePreview(item.id)}">${item.label}</option>`).join('')}</select><span class="anim-brush-preview" data-brush-preview aria-hidden="true"></span></label>`);
      if (options.includes('size')) parts.push(`<label class="anim-option" title="Brush size, ${MIN_BRUSH} to ${MAX_BRUSH} pixels ([ and ])"><span class="anim-option-name" data-symbol="⌀">Size</span><input type="range" data-size min="0" max="${SIZE_SLIDER_MAX}" step="1"><output data-size-value></output></label>`);
      if (options.includes('shape')) parts.push(`<span class="anim-option anim-segmented" role="group" aria-label="Brush shape"><button class="anim-icon-button" data-shape="square" aria-label="Square brush" title="Square brush">${icon('shape-square')}</button><button class="anim-icon-button" data-shape="round" aria-label="Round brush" title="Round brush">${icon('shape-round')}</button></span>`);
      if (options.includes('opacity')) parts.push(`<label class="anim-option" title="Brush opacity, multiplies the colour's alpha"><span class="anim-option-name" data-symbol="◐">Opacity</span><input type="range" data-opacity min="1" max="100" step="1"><output data-opacity-value></output></label>`);
      if (options.includes('density')) parts.push(`<label class="anim-option" title="How dense the pattern of the brush type is"><span class="anim-option-name" data-symbol="▦">Density</span><input type="range" data-density min="1" max="100" step="1"><output data-density-value></output></label>`);
      // The slider is short for 256 values, so a field with − and + (added by the view) sits beside it.
      if (options.includes('tolerance')) parts.push(`<label class="anim-option" title="Tolerance, 0 to 255: how far a colour may lie from the one tapped, by its largest channel difference, alpha included"><span class="anim-option-name" data-symbol="≈">Tolerance</span><input type="range" data-tolerance min="0" max="255" step="1" aria-label="Tolerance"><input type="number" data-tolerance-number min="0" max="255" step="1" inputmode="numeric" aria-label="Tolerance value"></label>`);
      if (options.includes('contiguous')) parts.push(`<span class="anim-option anim-choices" role="group" aria-label="Which pixels"><button data-contiguous="true" title="Only the pixels joined to the one tapped">Contiguous</button><button data-contiguous="false" title="Every matching pixel of the frame">All matching</button></span>`);
      if (options.includes('replace-scope')) parts.push(`<span class="anim-option anim-choices" role="group" aria-label="Replace in"><button data-replace-scope="drawing" title="Replace in this drawing">This drawing</button><button data-replace-scope="edge" title="Replace in every drawing of this edge">This edge</button><button data-replace-scope="all" title="Replace in every drawing of the animation">All drawings</button></span>`);
      if (options.includes('box')) parts.push(`<span class="anim-option anim-choices" role="group" aria-label="Shape box"><button data-box="constrain" title="Constrain: a square box, so a square or a circle">Constrain</button><button data-box="fromCentre" title="From centre: the first point is the middle of the shape">From centre</button></span>`);
      if (options.includes('pixel-perfect')) parts.push(`<span class="anim-option"><button data-pixel-perfect title="Pixel-perfect: a one-pixel pen leaves out the corner pixel of each step, so its lines stay one pixel thin">Pixel-perfect</button></span>`);
      if (options.includes('lock')) parts.push(`<span class="anim-option"><button class="anim-icon-button anim-icon-toggle" data-lock-alpha aria-label="Lock transparency" title="Lock transparency: paint only over drawn pixels and keep their alpha; erasing does nothing while it is on">${icon('lock-simple-open')}${icon('lock-simple')}</button></span>`);
      if (options.includes('selection')) parts.push(`<span class="anim-option anim-actions"><button data-select="all" title="Select the whole frame">All</button><button data-select="none" title="Select nothing (Escape)" ${selection ? '' : 'disabled'}>None</button><button data-select="invert" title="Select what is not selected">Invert</button></span>`);
      if (options.includes('clipboard')) {
        parts.push(`<span class="anim-option anim-actions">
          <button data-copy title="Copy the selection (${shortcut('C')})" ${selection && editable() ? '' : 'disabled'}>Copy</button>
          <button data-cut title="Cut the selection (${shortcut('X')})" ${selection && editable() ? '' : 'disabled'}>Cut</button>
          <button data-paste title="Paste into this frame (${shortcut('V')})" ${canPaste() ? '' : 'disabled'}>Paste</button>
          <button data-clear title="Clear the selected pixels (Delete)" ${selection && editable() ? '' : 'disabled'}>Clear</button>
          <button data-lift title="Lift to layer: move the selected pixels into a new layer above this one, which carries it, so the part can move on its own" ${selection && editable() ? '' : 'disabled'}>Lift to layer</button>
        </span>`);
      }
      if (options.includes('transform')) {
        // Apply and Cancel come first, then the angle, flips and turn, then
        // the scale fields, so the actions show without swiping a row that
        // scrolls on a touch screen. They are enabled below, so typing a
        // value does not rebuild the bar under the field.
        const off = f ? '' : 'disabled';
        parts.push(`<span class="anim-option anim-actions"><button data-float="apply" title="Apply the transform as one undo step (Enter)">Apply</button><button data-float="cancel" title="Put the selection back (Escape)">Cancel</button></span>`);
        parts.push(`<label class="anim-option" title="Angle in degrees, clockwise"><span class="anim-option-name" data-symbol="∠">Angle</span><input type="number" data-float-angle step="1" inputmode="decimal" aria-label="Angle in degrees" ${off}></label>`);
        parts.push(`<span class="anim-option anim-segmented" role="group" aria-label="Flip and turn the selection">
          <button class="anim-icon-button" data-float="flip-x" aria-label="Flip the selection horizontally" title="Flip the selection horizontally" ${off}>${icon('flip-horizontal')}</button>
          <button class="anim-icon-button" data-float="flip-y" aria-label="Flip the selection vertically" title="Flip the selection vertically" ${off}>${icon('flip-vertical')}</button>
          <button class="anim-icon-button" data-float="turn" aria-label="Rotate the selection 90° clockwise" title="Rotate the selection 90° clockwise" ${off}>${icon('rotate-clockwise')}</button>
        </span>`);
        for (const [axis, name, symbol] of [['x', 'Width', '↔'], ['y', 'Height', '↕']]) {
          parts.push(`<label class="anim-option" title="${name} as a percentage of the original"><span class="anim-option-name" data-symbol="${symbol}">${name}</span><input type="number" data-float-scale="${axis}" step="1" inputmode="decimal" aria-label="${name} in percent" ${off}>%</label>`);
        }
        parts.push(`<span class="anim-option anim-choices" role="group" aria-label="Transform options"><button data-float-option="snapAngle" title="Turn in steps of 15°">Snap 15°</button><button data-float-option="freeScale" title="Free scale: the corners scale width and height separately">Free scale</button></span>`);
      }
      if (options.includes('layer')) {
        // Each field has − and + (added by the view) and a key toggle.
        parts.push(`<span class="anim-option anim-layer-fields" role="group" aria-label="The active layer at this step">${layerFields(settings.freeScale).map(id => {
          const field = LAYER_FIELDS[id], range = field.range ? `min="${field.range[0]}" max="${field.range[1]}"` : '';
          return `<span class="anim-layer-field"><label title="${field.name} in ${field.unit}; a value typed or stepped is keyed at this step"><span class="anim-option-name" data-symbol="${field.symbol}">${field.name}</span><input type="number" data-layer-value="${id}" step="1" ${range} inputmode="decimal" aria-label="${field.name} in ${field.unit}"></label><button type="button" class="anim-key-toggle" data-layer-key="${id}" aria-pressed="false" aria-label="Key ${field.name} at this step" title="Key ${field.name} at this step, or remove its key here; the value stays"></button></span>`;
        }).join('')}</span>`);
        parts.push(`<span class="anim-option anim-choices" role="group" aria-label="Move layer options"><button data-float-option="snapAngle" title="Turn in steps of 15°">Snap 15°</button><button data-float-option="freeScale" title="Free scale: the corners scale width and height separately">Free scale</button></span>`);
      }
      if (options.includes('tween')) {
        parts.push(`<label class="anim-option" title="Dissolve flips whole pixels from one drawing to the other; blend mixes every channel">Tween<select data-tween-mode ${disabled}>${TWEEN_MODES.map(mode => `<option value="${mode}">${mode}</option>`).join('')}</select></label>
          <span class="anim-option anim-actions"><button data-tween-run title="Fill the blank drawings after this hold, up to the next drawn one" ${disabled}>Fill blank drawings</button></span>`);
      }
      if (t.hint && !preview && d) parts.push(`<span class="anim-option-hint">${t.hint}</span>`);
      if (t.kind === 'shift' && !preview && d) parts.push('<span class="anim-option-hint">Drag to move the whole frame.</span>');
      if (t.kind === 'pick' && !preview && d) parts.push('<span class="anim-option-hint">Click to take a colour. Alt-click does the same with any paint tool.</span>');
      if (t.kind === 'action' && t.id === 'tween' && !preview && d) parts.push('<span class="anim-option-hint">Between this frame and the next drawn one.</span>');
      if (t.kind === 'lasso' && settings.lasso === 'polygon' && !preview && d) parts.push('<span class="anim-option-hint">Tap the corners; tap the first one or Done to close.</span>');
      if (t.kind === 'transform' && editable()) {
        parts.push(`<span class="anim-option-hint">${f ? 'Drag inside to move; the corners and sides scale, the round handle turns, the crosshair moves the pivot. On a small box, hold the crosshair still for a moment, then drag.' : 'Select pixels or draw something to transform them.'}</span>`);
      }
      host.innerHTML = parts.join('');
      // Another tool's options start at the start of the row.
      if (t.id !== renderedTool) { renderedTool = t.id;host.parentElement.scrollLeft = 0; }
    }
    const pressed = (selector, on) => { for (const button of host.querySelectorAll(selector)) button.setAttribute('aria-pressed', String(on(button.dataset))); };
    pressed('[data-lasso]', data => data.lasso === settings.lasso);
    pressed('[data-sample]', data => data.sample === settings.sample);
    pressed('[data-shape-fill]', data => data.shapeFill === settings.shapeFill[t.id]);
    pressed('[data-contiguous]', data => (data.contiguous === 'true') === settings.contiguous[t.id]);
    pressed('[data-replace-scope]', data => data.replaceScope === settings.replaceScope);
    pressed('[data-box]', data => settings[data.box]);
    pressed('[data-pixel-perfect]', () => settings.pixelPerfect);
    pressed('[data-lock-alpha]', () => settings.lockAlpha);
    pressed('[data-selection-mode]', data => data.selectionMode === selectionMode);
    pressed('[data-float-option]', data => settings[data.floatOption]);
    // The layer fields follow the step and the layer, except one being typed in or stepped.
    if (host.querySelector('[data-layer-value]')) {
      const state = layerFieldState(), focused = document.activeElement;
      for (const input of host.querySelectorAll('[data-layer-value]')) {
        input.disabled = !state;
        if (input !== focused && input.dataset.layerValue !== editingField) input.value = state ? String(state.shown[input.dataset.layerValue]) : '';
      }
      for (const button of host.querySelectorAll('[data-layer-key]')) { button.disabled = !state;button.setAttribute('aria-pressed', String(Boolean(state?.keyed[button.dataset.layerKey]))); }
    }
    for (const button of host.querySelectorAll('[data-float="apply"], [data-float="cancel"]')) button.disabled = !(f && floatPending());
    const active = document.activeElement;
    // The fields follow the handles, except the one being typed in.
    const angle = host.querySelector('[data-float-angle]');
    if (angle && angle !== active) angle.value = f ? String(f.t.rotation) : '';
    for (const input of host.querySelectorAll('[data-float-scale]')) if (input !== active) input.value = f ? String(Math.round(f.t['scale_' + input.dataset.floatScale] * 10000) / 100) : '';
    // The thumb is moved only when it does not already stand for the size:
    // many positions give the same size, and a dragged thumb must stay under
    // the finger.
    const size = host.querySelector('[data-size]');
    if (size && sizeFromSlider(size.value) !== brush.size) size.value = String(sliderFromSize(brush.size));
    if (size) size.setAttribute('aria-valuetext', `${brush.size} ${brush.size === 1 ? 'pixel' : 'pixels'}`);
    const sizeValue = host.querySelector('[data-size-value]');
    if (sizeValue) sizeValue.textContent = String(brush.size);
    const typeSelect = host.querySelector('[data-brush-type]');
    if (typeSelect && type) typeSelect.value = type.id;
    const typeSample = host.querySelector('[data-brush-preview]');
    if (typeSample && type) { const url = typePreview(type.id);typeSample.hidden = !url;typeSample.style.maskImage = typeSample.style.webkitMaskImage = `url("${url}")`; }
    for (const button of host.querySelectorAll('[data-shape]')) button.setAttribute('aria-pressed', String(button.dataset.shape === brush.shape));
    const opacity = host.querySelector('[data-opacity]');
    if (opacity && opacity !== active) opacity.value = String(Math.round(brush.opacity * 100));
    const opacityValue = host.querySelector('[data-opacity-value]');
    if (opacityValue) opacityValue.textContent = Math.round(brush.opacity * 100) + '%';
    const density = host.querySelector('[data-density]');
    if (density && density !== active) density.value = String(brush.density);
    const densityValue = host.querySelector('[data-density-value]');
    if (densityValue) densityValue.textContent = brush.density + '%';
    for (const input of host.querySelectorAll('[data-tolerance], [data-tolerance-number]')) if (input !== active) input.value = String(settings.tolerance[t.id] ?? 0);
    const tweenSelect = host.querySelector('[data-tween-mode]');
    if (tweenSelect) tweenSelect.value = tweenMode;
  }
  // On a touch screen the rows of tools and options scroll sideways without a
  // scrollbar (anim-view.css), so an arrow shows over each end that has more,
  // following the scroll and the sizes, and a tap on it scrolls the row by
  // most of its width.
  const rows = [...parent.querySelectorAll('.anim-row')];
  function updateRows() {
    for (const row of rows) {
      const scroller = row.firstElementChild, end = scroller.scrollWidth - scroller.clientWidth, [before, after] = row.querySelectorAll('[data-more]');
      before.hidden = !(scroller.scrollLeft > 1);
      after.hidden = !(scroller.scrollLeft < end - 1);
    }
  }
  function scrollRow(scroller, direction) {
    const by = direction * Math.max(ROW_SCROLL_MIN, scroller.clientWidth - 2 * ROW_ARROW_WIDTH);
    if (scroller.scrollBy) scroller.scrollBy({left: by, behavior: 'smooth'});
    else { scroller.scrollLeft += by;updateRows(); }
  }
  for (const row of rows) row.firstElementChild.addEventListener('scroll', updateRows, {passive: true});
  const rowObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(updateRows) : null;
  for (const row of rows) for (const element of [row.firstElementChild, ...row.firstElementChild.children]) rowObserver?.observe(element);

  function setTool(id) {
    const next = toolById(id);
    if (next.id === toolId) return;
    cancelGesture();
    // Leaving the transform tool applies what it moved.
    if (tool().kind === 'transform') { settleFloat();float = null; }
    if (next.kind !== 'lasso') polygon = null;
    display.style.cursor = '';
    if (next.kind === 'pick' && tool().kind !== 'pick') previousTool = toolId;
    toolId = next.id;
    requestDraw();renderChrome();
  }
  // `seed` fixes the random brushes (spray, noise, random values) so a
  // stroke can be reproduced; null seeds every stroke freshly.
  function setBrush(next) {
    if (next.size !== undefined) brush.size = clamp(Math.round(next.size), MIN_BRUSH, MAX_BRUSH);
    if (next.shape !== undefined && ['square', 'round'].includes(next.shape)) brush.shape = next.shape;
    // `type` sets the brush type of the selected tool, when it is the pen or the eraser.
    if (next.type !== undefined) setBrushType(next.type);
    if (next.opacity !== undefined) brush.opacity = clamp(next.opacity, 0.01, 1);
    if (next.pressure !== undefined && ['off', 'size', 'opacity'].includes(next.pressure)) brush.pressure = next.pressure;
    if (next.density !== undefined) brush.density = clamp(Math.round(next.density) || 1, 1, 100);
    if (next.seed !== undefined) brush.seed = next.seed === null ? null : next.seed >>> 0;
    for (const channel of ['colour', 'alpha']) if (next.modes?.[channel] && VALUE_MODES.includes(next.modes[channel])) brush.modes[channel] = next.modes[channel];
    renderOptions();requestDraw();
  }
  // A sample stroke of a brush type as an image URL: a short line drawn with
  // the real brush on a small frame. It is used as a mask, so only its alpha
  // counts and it takes the colour of the text around it.
  const previews = new Map();
  function typePreview(id) {
    if (previews.has(id)) return previews.get(id);
    const w = 40, h = 16, s = surface('image', w, h, new Uint8Array(w * h * 4));
    const stroke = createStroke(s, {colour: [255, 255, 255, 255], colour2: [255, 255, 255, 255], size: 5, type: id, seed: 7});
    stroke.gradient = {from: {x: 6, y: 10}, to: {x: 33, y: 5}};
    strokeLine(stroke, {x: 6, y: 10}, {x: 20, y: 6}, stampBrush);
    strokeLine(stroke, {x: 20, y: 6}, {x: 33, y: 9}, stampBrush);
    const canvas = document.createElement('canvas');
    canvas.width = w;canvas.height = h;
    let url = '';
    try {
      const ctx = canvas.getContext('2d');
      ctx.putImageData(new ImageData(new Uint8ClampedArray(s.data.buffer), w, h), 0, 0);
      url = canvas.toDataURL();
    } catch {}
    previews.set(id, url);
    return url;
  }
  function setBrushType(id) {
    const t = tool(), type = BRUSH_TYPES.find(item => item.id === id);
    if (!type || !t.options.includes('type') || (type.pen && t.erase)) return;
    brush.types[t.id] = type.id;
  }
  function setScope(next) {
    if (['frame', 'nearby', 'edge'].includes(next.kind)) scope.kind = next.kind;
    if (next.radius !== undefined) scope.radius = clamp(Math.round(next.radius) || 1, 1, MAX_SCOPE_RADIUS);
    if (next.fade !== undefined) scope.fade = Boolean(next.fade);
    renderOptions();requestDraw();
  }
  function setBrushSize(value) {
    brush.size = clamp(Math.round(Number(value)) || brush.size, MIN_BRUSH, MAX_BRUSH);
    renderOptions();requestDraw();
  }
  // Takes any part of `settings`; tolerance, contiguous and shapeFill by tool id.
  function setToolOptions(next = {}) {
    for (const id of Object.keys(settings.tolerance)) if (next.tolerance?.[id] !== undefined) settings.tolerance[id] = clamp(Math.round(Number(next.tolerance[id])) || 0, 0, 255);
    for (const id of Object.keys(settings.contiguous)) if (next.contiguous?.[id] !== undefined) settings.contiguous[id] = Boolean(next.contiguous[id]);
    for (const id of Object.keys(settings.shapeFill)) if (['filled', 'outline'].includes(next.shapeFill?.[id])) settings.shapeFill[id] = next.shapeFill[id];
    if (['free', 'polygon'].includes(next.lasso) && next.lasso !== settings.lasso) { settings.lasso = next.lasso;polygon = null; }
    if (REPLACE_SCOPES.includes(next.replaceScope)) settings.replaceScope = next.replaceScope;
    if (SAMPLES.includes(next.sample)) settings.sample = next.sample;
    for (const name of ['constrain', 'fromCentre', 'lockAlpha', 'pixelPerfect', 'snapAngle', 'freeScale']) if (next[name] !== undefined) settings[name] = Boolean(next[name]);
    renderOptions();requestDraw();
  }
  function setMirror(next = {}) {
    for (const axis of ['x', 'y']) if (next[axis] !== undefined) mirror[axis] = Boolean(next[axis]);
    renderChrome();requestDraw();
  }

  // Selection ---------------------------------------------------------------------------

  // The selection when it fits the document, for the operations that take a mask.
  const currentMask = () => selection && doc() && selection.length === doc().width * doc().height ? selection : null;
  function setMask(mask) {
    selection = mask && mask.some(Boolean) ? mask : null;
    if (selection) selectionWidth = doc().width;
    renderOptions();requestDraw();
  }
  // Combines a new selection with the current one by `mode`.
  function applySelection(next, mode = selectionMode) {
    setMask(combineMasks(currentMask(), next, mode));
  }
  // The selection mode of a press: Alt subtracts and Shift adds on a
  // desktop; otherwise the mode buttons decide.
  const modeOf = event => event.altKey ? 'subtract' : event.shiftKey ? 'add' : selectionMode;
  function setSelectionMode(mode) {
    if (SELECTION_MODES.includes(mode)) selectionMode = mode;
    renderOptions();
  }
  function selectAll() {
    const d = doc();
    if (!d) return false;
    settleFloat();
    setMask(createMask(d.width, d.height, true));
    return true;
  }
  function invertSelection() {
    settleFloat();
    const d = doc(), mask = currentMask();
    if (!d) return false;
    setMask(mask ? invertMask(mask) : createMask(d.width, d.height, true));
    return true;
  }
  // A polygon lasso corner sits on a pixel corner, inside the frame, so a
  // tapped polygon selects whole pixels the way it is drawn.
  function cornerOf(p) {
    const d = doc();
    return {x: clamp(Math.round(p.fx), 0, d.width), y: clamp(Math.round(p.fy), 0, d.height)};
  }
  // One tapped corner of the polygon lasso; a tap on the first corner closes it.
  function addCorner(point, mode, pointerType) {
    const reach = (pointerType === 'touch' ? CLOSE_REACH.coarse : CLOSE_REACH.fine) / view.k;
    const result = addPolygonPoint(polygon?.points ?? [], point, reach);
    if (result.closed) return closePolygon();
    polygon = {points: result.points, mode: polygon?.mode ?? mode};
    renderOptions();requestDraw();
    return true;
  }
  function closePolygon() {
    const d = doc();
    if (!d || !polygon || polygon.points.length < 3) return false;
    const {points, mode} = polygon;
    polygon = null;
    applySelection(lassoMask(d.width, d.height, points), mode);
    return true;
  }
  function cancelPolygon() {
    if (!polygon) return false;
    polygon = null;
    renderOptions();requestDraw();
    return true;
  }
  // The selection kept at the same pixel positions when the document is
  // resized: cropped or padded at the right and bottom.
  function refitSelection(width, height) {
    const oldHeight = selection.length / selectionWidth, next = createMask(width, height);
    for (let y = 0; y < Math.min(height, oldHeight); y++) {
      for (let x = 0; x < Math.min(width, selectionWidth); x++) next[y * width + x] = selection[y * selectionWidth + x];
    }
    selection = next.some(Boolean) ? next : null;
    selectionWidth = width;
  }

  // Transform selection -------------------------------------------------------------------

  // The selected pixels, or without a selection the bounds of everything
  // drawn, float as a frame-sized drawing under a transform of
  // anim-handles.js (7.1). The stage shows the frame cleared under the mask
  // with the float composited through the runtime's quantised mapping, so it
  // shows exactly what Apply records; nothing is written before Apply. A
  // float nobody has changed is only a cache, rebuilt when the frame or the
  // selection changes.
  let float = null, floatMiss = null, holdTimer = null;
  // Undo and redo of an Apply take a floated selection with the pixels: the
  // selection before and after each Apply, {before, after}, by the history
  // entry the Apply recorded (the `entry` of session events), however many
  // edits came after it. `lastEntry` is the entry of the newest edit event.
  const selectionSteps = new WeakMap();
  let lastEntry = null;
  const floatKey = () => [frameId(), identity(doc().pixels.get(frameId())), paintVersion, selection ? identity(selection) : 0].join(':');
  // True once the transform was changed, so the float holds work to apply or cancel.
  const floatPending = () => Boolean(float) && float.t !== float.start;
  const sameTransform = (a, b) => a.x === b.x && a.y === b.y && a.rotation === b.rotation && a.scale_x === b.scale_x && a.scale_y === b.scale_y &&
    a.pivot[0] === b.pivot[0] && a.pivot[1] === b.pivot[1];
  const isIdentity = inverse => Boolean(inverse) && inverse.every((value, index) => value === [1, 0, 0, 1, 0, 0][index]);
  // Rotation between −180° and 180°, so the angle field stays readable after turns and flips.
  function wrapRotation(t) {
    let rotation = t.rotation % 360;
    if (rotation > 180) rotation -= 360;
    else if (rotation <= -180) rotation += 360;
    return {...t, rotation: Math.round(rotation * 10) / 10 || 0};
  }
  // The float of the frame on show while the transform tool is active, made
  // when needed, or null when there is nothing to transform.
  function currentFloat() {
    if (tool().kind !== 'transform' || !editable()) return null;
    const key = floatKey();
    if (float && !floatPending() && float.key !== key) float = null;
    if (!float && floatMiss !== key) { float = makeFloat(key);floatMiss = float ? null : key; }
    return float?.id === frameId() ? float : null;
  }
  function makeFloat(key) {
    const d = doc(), id = frameId(), data = d.pixels.get(id), selected = currentMask();
    const mask = selected ?? drawnMask(surface(d.format, d.width, d.height, data)), box = mask && maskBounds(mask, d.width);
    if (!box) return null;
    const source = surface(d.format, d.width, d.height, data.slice());
    clearMasked(source, invertMask(mask));
    const t = startTransform(box);
    return {id, edge: session.frame.edge, data, key, mask, box, source, selected: Boolean(selected), t, start: t, view: null};
  }
  // The bounds of everything drawn (alpha above 0, or a value above 0 in a Field) as a mask, or null.
  function drawnMask(s) {
    const n = CHANNELS[s.format], drawn = createMask(s.width, s.height);
    for (let index = 0; index < drawn.length; index++) if (s.data[index * n + n - 1]) drawn[index] = 1;
    const bounds = maskBounds(drawn, s.width);
    return bounds && rectMask(s.width, s.height, bounds);
  }
  // Draws the float into the frame surface `s` as Apply records it: the
  // source cleared under its mask, then the float composited (S8) through
  // `inverse`, the quantised inverse of its transform.
  function composeFloat(f, s, inverse) {
    clearMasked(s, f.mask);
    transformSurface(s, f.source, inverse);
  }
  // The frame and the selection as the float shows them, kept for the transform they were made for.
  function floatView(f) {
    const d = doc(), key = paintVersion + JSON.stringify(f.t);
    if (f.view?.key !== key) {
      const data = f.view?.data ?? new Uint8Array(f.data.length), inverse = quantizedInverse(transformMatrix(f.t));
      data.set(f.data);
      composeFloat(f, surface(d.format, d.width, d.height, data), inverse);
      f.view = {key, data, mask: f.selected ? transformMask(f.mask, d.width, d.height, inverse, d.width, d.height) : null};
    }
    return f.view;
  }
  // Records a pending transform as one undo step; a selection follows the
  // pixels. A transform that maps every pixel onto itself records nothing.
  function applyFloat() {
    const f = float, d = doc();
    if (!f) return false;
    if (gesture?.type === 'handle') commitGesture();
    float = null;
    const inverse = quantizedInverse(transformMatrix(f.t));
    if (f.t === f.start || isIdentity(inverse) || d?.pixels.get(f.id) !== f.data) { requestDraw();renderChrome();return false; }
    let result;
    try {
      lastEntry = null;
      result = session.edit(edited => composeFloat(f, surface(edited.format, edited.width, edited.height, edited.pixels.get(f.id)), inverse), {frames: [f.id], edge: f.edge});
      if (result !== undefined) paintVersion++;
      message('');
    } catch (error) {
      // The frame is unchanged, so the transform stays pending.
      float = f;
      message(error.message || String(error));
      return false;
    }
    if (f.selected && result !== undefined) {
      setMask(transformMask(f.mask, d.width, d.height, inverse, d.width, d.height));
      if (lastEntry) selectionSteps.set(lastEntry, {before: f.mask, after: selection});
    }
    requestDraw();renderOptions();
    return result !== undefined;
  }
  // Puts a pending transform back to where the float started.
  function cancelFloat() {
    if (!floatPending()) return false;
    if (gesture?.type === 'handle') cancelGesture();
    float.t = float.start;
    requestDraw();renderChrome();
    return true;
  }
  // Before something else changes the frame or the selection, a pending
  // transform is applied. The view calls this (`settle`) before every edit
  // and save, so an edit made elsewhere sees the frame as the stage shows it
  // and lands after the Apply in the history. applyFloat drops the float
  // before it records, so the edit it makes settles nothing.
  function settleFloat() {
    if (floatPending()) applyFloat();
  }
  function updateFloat(f, next) {
    if (!sameTransform(next, f.t)) f.t = sameTransform(next, f.start) ? f.start : next;
    // The history buttons follow too: undo cancels a pending transform.
    requestDraw();renderChrome();
    return true;
  }
  // Sets parts of the transform as the fields do: rotation in degrees (to
  // 0.1°), scale_x and scale_y as factors (to 0.01, keeping their sign), and
  // x and y in whole pixels.
  function setFloatTransform(patch = {}) {
    const f = currentFloat();
    if (!f) return false;
    const next = {...f.t};
    if (Number.isFinite(patch.rotation)) next.rotation = Math.round(patch.rotation * 10) / 10 || 0;
    for (const axis of ['scale_x', 'scale_y']) {
      const value = patch[axis];
      if (Number.isFinite(value) && value !== 0) next[axis] = Math.sign(value) * clamp(Math.round(Math.abs(value) * 100) / 100, MIN_SCALE, MAX_SCALE);
    }
    for (const axis of ['x', 'y']) if (Number.isFinite(patch[axis])) next[axis] = Math.round(patch[axis]);
    return updateFloat(f, next);
  }
  function flipFloat(axis) {
    const f = currentFloat();
    return Boolean(f) && updateFloat(f, wrapRotation(flipTransform(f.t, axis)));
  }
  function turnFloat() {
    const f = currentFloat();
    return Boolean(f) && updateFloat(f, wrapRotation(turnTransform(f.t, 1)));
  }
  // On a box too small on screen for a press to grab the crosshair, a press
  // held still on it grabs the pivot (7.1): true for a press at `point` that
  // lands on the crosshair and on no handle.
  function holdsPivot(f, point, pointerType) {
    const reach = {zoom: view.k, radius: hitRadius(pointerType)}, handle = hitHandle(f.t, f.box, point, reach);
    return (handle === 'move' || handle === null) && onPivot(f.t, point, reach);
  }
  // A mouse or Pencil press, which began moving the box at once, turns into
  // a pivot drag when it is still held there after PIVOT_HOLD_MS.
  function holdPivot(g) {
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      holdTimer = null;
      if (gesture !== g || !g.hold) return;
      g.hold = false;
      g.float.t = g.before;
      g.drag = beginDrag(g.before, g.float.box, 'pivot', g.point);
      requestDraw();renderOptions();
    }, PIVOT_HOLD_MS);
  }
  // The end of a handle drag: a drag that changed nothing leaves the float as it was.
  function endHandleDrag(g) {
    const f = g.float, t = wrapRotation(f.t);
    f.t = sameTransform(t, g.before) ? g.before : sameTransform(t, f.start) ? f.start : t;
  }
  // Move layer (6.5): a press inside the box (or away from every handle)
  // moves the active layer, the round handle turns it, the corners scale it
  // and the sides scale one axis, about its pivot; the crosshair moves the
  // pivot. Nothing changes during the drag, which the stage previews from a
  // scratch copy of the document; the release records one undo step. A
  // press on the crosshair inside a box too small to grab it there moves the
  // layer, unless it is held still for PIVOT_HOLD_MS.
  function beginLayer(event, p) {
    const s = layerState(), point = s && layerPoint(p, s);
    if (!s || event.button === 2) return false;
    if (!point) { message(`The parent of ${s.label} is scaled to nothing here, so ${s.label} cannot be moved`);requestDraw();return false; }
    if (session.layerView(s.layer, s.graphId).locked) { message('The layer is locked.');requestDraw();return false; }
    onInteract();
    const reach = {zoom: layerZoom(s), radius: hitRadius(event.pointerType)}, onCross = onPivot(s.t, point, reach);
    const handle = event.pivot ? 'pivot' : hitHandle(s.t, s.box, point, reach) ?? (onCross ? 'pivot' : 'move');
    gesture = {type: 'layer', pointerId: event.pointerId, pointerType: event.pointerType, state: s, before: s.t, now: s.t, point, onCross,
      origin: {x: event.clientX, y: event.clientY}, hold: handle === 'move' && onCross && !event.pivot, drag: beginDrag(s.t, s.box, handle, point)};
    if (gesture.hold && event.pointerType !== 'touch') {
      const g = gesture;
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => {
        holdTimer = null;
        if (gesture !== g || !g.hold) return;
        g.hold = false;g.now = g.before;g.drag = beginDrag(g.before, s.box, 'pivot', g.point);
        requestDraw();
      }, PIVOT_HOLD_MS);
    }
    requestDraw();
    return true;
  }
  // The edit a Move layer drag makes, or null for one that changed nothing:
  // the changed values keyed at the step by their change (transformLayer),
  // or the pivot moved keeping the pose (movePivot).
  function layerEdit(g, d = doc()) {
    const s = g.state, {before, now} = g;
    if (g.drag.handle === 'pivot') {
      return now.pivot[0] === before.pivot[0] && now.pivot[1] === before.pivot[1] ? null : moveLayerPivot(d, s.graphId, s.layer, now.pivot);
    }
    const by = {};
    for (const property of ['x', 'y', 'rotation', 'scale_x', 'scale_y']) if (now[property] !== before[property]) by[property] = now[property] - before[property];
    if (!Object.keys(by).length) return null;
    const label = g.drag.handle === 'move' ? 'Move layer' : g.drag.handle === 'rotate' ? 'Turn layer' : 'Scale layer';
    return transformLayer(d, s.edge, s.layer, s.step, {by}, {parameters: s.parameters, snap: settings.snapAngle, label});
  }
  // The composite of a copy of the document with `edit` made, which shares
  // the drawings.
  function editedComposite(edit) {
    const {pixels, ...meta} = doc(), scratch = structuredClone(meta);
    scratch.pixels = pixels;
    edit.change(scratch);
    return session.composite({stage: true, doc: scratch});
  }
  // The stage during a drag: the edit's composite. Null when nothing moved.
  function layerPreview(g) {
    const key = JSON.stringify(g.now);
    if (g.preview?.key === key) return g.preview.surface;
    let shown = null;
    try {
      const edit = g.drag.handle === 'pivot' ? null : layerEdit(g);
      if (edit) shown = editedComposite(edit);
    } catch { shown = null; }
    g.preview = {key, surface: shown};
    return shown;
  }

  // The Move layer fields (6.5) ------------------------------------------------------

  // The field being typed in or stepped, which the bar leaves alone, and the
  // stage while it is: the composite with its value keyed, for the
  // document version it was made for.
  let editingField = null, fieldPreview = null;
  // What the fields show: the keyed values of the active layer at the step
  // (without parameter shares), and which have a key there.
  function layerFieldState() {
    if (!ready()) return null;
    const d = doc(), f = session.frame, graph = graphOfEdge(d, f.edge), layer = graph && layerById(graph, f.layer), edge = edgeById(d, f.edge);
    if (!layer || !edge) return null;
    const values = Object.fromEntries(TRANSFORM_PROPERTIES.map(property => [property, keyedValue(d, layer, property, edge, f.index)]));
    const tracks = contentOf(edge, layer.id)?.tracks ?? {}, keyedHere = property => (tracks[property] ?? []).some(key => key.t === f.index);
    const shown = {}, keyed = {};
    for (const [id, field] of Object.entries(LAYER_FIELDS)) {
      shown[id] = Math.round(values[field.properties[0]] * (field.percent ? 100 : 1) * 100) / 100;
      keyed[id] = field.properties.every(keyedHere);
    }
    return {shown, keyed, values, layer, edge, step: f.index, graphId: graphIdOf(d, graph)};
  }
  // The edit a field's value makes: that value keyed at the step
  // (transformLayer snaps it as a drag does), or null for no number.
  function layerFieldEdit(input) {
    const state = layerFieldState(), id = input.dataset.layerValue, field = LAYER_FIELDS[id], typed = Number(input.value);
    if (!state || !field || input.value.trim() === '' || !Number.isFinite(typed)) return null;
    const value = field.percent ? typed / 100 : typed, to = {};
    if (id === 'scale') {
      const {scale_x: sx, scale_y: sy} = state.values;
      Object.assign(to, {scale_x: value, scale_y: sx ? sy * value / sx : value});
    } else to[field.properties[0]] = value;
    return transformLayer(doc(), state.edge.id, state.layer.id, state.step, {to},
      {parameters: session.graphParameters?.(state.graphId) ?? {}, label: `Set ${field.name.toLowerCase()}`});
  }
  // A held − or + steps the field: the stage shows the value until the press ends.
  function previewLayerField(input) {
    // A press that panned away puts the value back: the field follows again.
    if (input.value !== '' && Number(input.value) === layerFieldState()?.shown[input.dataset.layerValue]) { endLayerField();return; }
    editingField = input.dataset.layerValue;
    let shown = null;
    try { const edit = layerFieldEdit(input);shown = edit ? editedComposite(edit) : null; } catch { shown = null; }
    fieldPreview = shown && {version: docVersion, surface: shown};
    requestDraw();
  }
  function endLayerField() { editingField = null;fieldPreview = null;renderOptions();requestDraw(); }
  // A typed value or the end of a press on − or +: one undo step.
  function commitLayerField(input) {
    const state = layerFieldState();
    editingField = null;fieldPreview = null;
    try {
      if (state && session.layerView(state.layer.id, state.graphId).locked) throw new Error('The layer is locked.');
      const edit = layerFieldEdit(input);
      if (edit) { session.edit(edit.change, edit);message(edit.status ?? ''); }
    } catch (error) { message(error.message || String(error)); }
    const now = layerFieldState();
    input.value = now ? String(now.shown[input.dataset.layerValue]) : '';
    renderOptions();requestDraw();
  }
  // A field's diamond: keys the value it shows at the step, or removes the key there (toggleKeys).
  function toggleLayerKey(id) {
    const state = layerFieldState(), field = LAYER_FIELDS[id];
    if (!state || !field) return;
    try {
      if (session.layerView(state.layer.id, state.graphId).locked) throw new Error('The layer is locked.');
      const edit = toggleKeys(doc(), state.edge.id, state.layer.id, state.step, field.properties);
      session.edit(edit.change, edit);
      message('');
    } catch (error) { message(error.message || String(error)); }
    renderOptions();requestDraw();
  }
  // The end of a Move layer drag, released at `time` (the release event's
  // timeStamp). A tap on the crosshair, twice within PIVOT_DOUBLE_TAP_MS,
  // centres the pivot on the drawing's opaque bounds. The taps are timed by
  // their events, not by when they are handled, so a stage still drawing
  // after the first tap does not make a quick second one too late.
  let pivotTap = -Infinity, clipTap = -Infinity;
  function commitLayer(g, time = performance.now()) {
    clearTimeout(holdTimer);
    const s = g.state;
    try {
      let edit = layerEdit(g);
      // A double-tap on a clip, off its crosshair, enters it (6.6).
      if (!edit && !g.onCross && (s.kind === 'clip' || s.kind === 'live')) {
        if (time - clipTap > PIVOT_DOUBLE_TAP_MS) { clipTap = time;return; }
        clipTap = -Infinity;
        session.enterClip?.(s.layer);
        return;
      }
      if (!edit && g.onCross) {
        if (time - pivotTap > PIVOT_DOUBLE_TAP_MS) { pivotTap = time;return; }
        pivotTap = -Infinity;
        const centre = opaqueCentre(doc(), s.edge, s.layer, s.step);
        if (!centre) { message('This cel is empty: there is nothing to centre the pivot on.');return; }
        edit = moveLayerPivot(doc(), s.graphId, s.layer, centre);
      }
      if (!edit) return;
      session.edit(edit.change, edit);
      message(edit.status ?? '');
    } catch (error) { message(error.message || String(error)); }
  }
  // The box, the handles and the pivot of transform `t` around `box`, in
  // screen pixels of a fixed size: squares on the corners and sides, a
  // circle on its stalk above the top side, and a ring with a cross on the
  // pivot. `matrix` maps the space `t` lives in to the canvas (a parent's
  // world matrix for the Move layer tool).
  function drawHandles(ctx, t, box, {matrix = null, zoom = view.k, grabbed = false} = {}) {
    const {x, y, k} = view, at = handlePositions(t, box, zoom);
    const screen = point => { const q = matrix ? mapPoint(matrix, point.x, point.y) : point;return [x + q.x * k, y + q.y * k]; };
    const coarse = Boolean(globalThis.matchMedia?.('(pointer: coarse)').matches), half = coarse ? 7 : 4;
    let ring = coarse ? 10 : 7;
    const marker = () => { ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';ctx.fill();ctx.lineWidth = 1;ctx.strokeStyle = 'rgba(0, 0, 0, 0.9)';ctx.stroke(); };
    ctx.save();
    ctx.beginPath();
    ['nw', 'ne', 'se', 'sw'].forEach((name, index) => (index ? ctx.lineTo : ctx.moveTo).call(ctx, ...screen(at[name])));
    ctx.closePath();
    ctx.moveTo(...screen(at.rotateFrom));ctx.lineTo(...screen(at.rotate));
    ctx.lineWidth = 3;ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';ctx.stroke();
    ctx.lineWidth = 1;ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';ctx.stroke();
    for (const name of Object.keys(HANDLES)) {
      const [hx, hy] = screen(at[name]);
      ctx.beginPath();ctx.rect(hx - half, hy - half, 2 * half, 2 * half);marker();
    }
    const [rx, ry] = screen(at.rotate);
    ctx.beginPath();ctx.arc(rx, ry, half + 1, 0, Math.PI * 2);marker();
    // A grabbed crosshair grows, so it shows around a fingertip.
    const [px, py] = screen(at.pivot);
    if (grabbed) ring = Math.round(ring * 1.8);
    ctx.beginPath();
    ctx.arc(px, py, ring, 0, Math.PI * 2);
    ctx.moveTo(px - ring - 4, py);ctx.lineTo(px + ring + 4, py);ctx.moveTo(px, py - ring - 4);ctx.lineTo(px, py + ring + 4);
    ctx.lineWidth = 3;ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';ctx.stroke();
    ctx.lineWidth = 1;ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';ctx.stroke();
    ctx.restore();
  }
  // The mouse cursor over a handle. A scale handle's resize arrows follow its
  // direction from the centre, so they stay right on a turned box.
  const RESIZE_CURSORS = ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'];
  function handleCursor(p, pointerType) {
    const s = movingLayer() && ready() ? layerState() : null, f = s ? null : currentFloat();
    const box = s ? {t: s.t, box: s.box, point: layerPoint(p, s), zoom: layerZoom(s)} : f && {t: f.t, box: f.box, point: {x: p.fx, y: p.fy}, zoom: view.k};
    const handle = box?.point && hitHandle(box.t, box.box, box.point, {zoom: box.zoom, radius: hitRadius(pointerType)});
    if (!handle) return s ? 'move' : '';
    if (handle === 'move' || handle === 'pivot') return 'move';
    if (handle === 'rotate') return 'grab';
    const at = handlePositions(box.t, box.box, box.zoom), angle = Math.atan2(at[handle].y - at.centre.y, at[handle].x - at.centre.x);
    return RESIZE_CURSORS[((Math.round(angle / (Math.PI / 4)) % 4) + 4) % 4];
  }

  // Pointer input ----------------------------------------------------------------------

  function locate(event) {
    const rect = display.getBoundingClientRect();
    // Studio's View zoom scales the page, so client pixels are converted back to canvas pixels.
    const scale = rect.width > 0 && display.clientWidth > 0 ? display.clientWidth / rect.width : 1;
    const sx = (event.clientX - rect.left) * scale, sy = (event.clientY - rect.top) * scale;
    const cx = (sx - view.x) / view.k, cy = (sy - view.y) / view.k;
    // fx and fy are in the active layer's drawing; cx and cy on the canvas.
    // A mapped layer goes through the quantised inverse, as S6 samples, so
    // floor(fx) is the drawing pixel the composite shows at the pointer.
    const m = stageMode().kind === 'mapped' ? stageMode().inverse : null;
    const fx = m ? m[0] * cx + m[1] * cy + m[4] : cx, fy = m ? m[2] * cx + m[3] * cy + m[5] : cy;
    return {sx, sy, fx, fy, x: Math.floor(fx), y: Math.floor(fy), cx: Math.floor(cx), cy: Math.floor(cy)};
  }
  function setGuides(patch) {
    guides = normalizeGuides({...guides, ...patch});
    try { storage?.setItem(GUIDES_KEY, JSON.stringify(guides)); } catch {}
    if (!guides.snap && !guides.corners) snapMark = null;
    renderChrome();requestDraw();
  }
  // Constrain and From centre reshape the box from the pointer, so a shape using them does not snap.
  const boxOptions = () => Boolean(tool().box) && (settings.constrain || settings.fromCentre);
  const snapActive = () => (guides.snap || guides.corners) && tool().kind === 'drag' && paintable() && !boxOptions();
  // What is drawn near the pointer to snap to, when corner snapping is on,
  // as {x, y} on pixel edges; an axis without a target is null. A corner
  // gives both. Without one, a straight edge under the pointer gives the
  // axis across it, so a shape can end on a line anywhere along it.
  //
  // The frame being drawn is searched first, then the onion skin frames that
  // are shown. A corner of an onion frame counts for less, so it wins only
  // when the drawing has none that is about as close; its edges are used only
  // when the drawing has none in reach. During a drag the frame from before
  // the drag is searched, so the shape being drawn does not catch itself.
  // The reach is a fixed distance on screen and does not grow when zoomed out.
  const ONION_WEIGHT = 0.6;
  function drawnNear(p) {
    const d = doc();
    if (!guides.corners || !d) return null;
    const current = gesture?.type === 'drag' ? gesture.entries[0]?.base : d.pixels.get(frameId());
    const frames = [current, ...currentGhosts().map(ghost => d.pixels.get(ghost.id))].filter(Boolean).map(data => surface(d.format, d.width, d.height, data));
    const radius = clamp(14 / view.k, 1.5, 12);
    let best = null;
    frames.forEach((frame, index) => {
      const corner = findCorner(frame, p.fx, p.fy, radius), score = corner ? corner.score * (index ? ONION_WEIGHT : 1) : 0;
      if (corner && (!best || score > best.score)) best = {x: corner.x, y: corner.y, score};
    });
    // A corner close to the pointer (8 pixels on screen) always wins. One
    // further away gives way to a straight edge that is in reach, so aiming at
    // the middle of a short side does not jump to its ends.
    const corner = best && {x: best.x, y: best.y};
    if (corner && Math.hypot(corner.x - p.fx, corner.y - p.fy) * view.k <= 8) return corner;
    for (const frame of frames) {
      const edges = findEdges(frame, p.fx, p.fy, Math.max(1, radius * 0.6));
      if (edges.x !== null || edges.y !== null) return edges;
    }
    return corner;
  }
  // One axis of a rectangle between its first corner and the pointer, as the
  // first and last pixel. Each end is a pixel edge when it is snapped
  // (`anchorEdge`, `mark`) and a pixel otherwise (`anchorCell`, `cell`).
  function rectSpan(anchorEdge, anchorCell, mark, cell) {
    if (anchorEdge !== null) {
      if (mark !== null && mark !== anchorEdge) return mark > anchorEdge ? [anchorEdge, mark - 1] : [mark, anchorEdge - 1];
      return cell >= anchorEdge ? [anchorEdge, cell] : [cell, anchorEdge - 1];
    }
    if (mark !== null) return mark > anchorCell ? [anchorCell, Math.max(anchorCell, mark - 1)] : [Math.min(mark, anchorCell), anchorCell];
    return [Math.min(anchorCell, cell), Math.max(anchorCell, cell)];
  }
  // The two ends of a shape for the pointer at `p`, and the snap marker.
  // `start` is the result from the press: a line and a gradient keep their
  // first pixel, a rectangle or an ellipse keeps its first corner. Each axis snaps on its
  // own: to something drawn when there is a target, else to the grid when
  // the grid snap is on, else not at all.
  function shapeEnds(p, start) {
    const d = doc();
    if (!snapActive()) { const point = {x: p.x, y: p.y};return {from: start?.from ?? point, to: point, mark: null}; }
    const found = drawnNear(p) ?? {x: null, y: null};
    const axes = [['x', p.fx, p.x, d.width, guides.gridW], ['y', p.fy, p.y, d.height, guides.gridH]];
    // The marker stands on the targets; on an axis without one it follows the pointer.
    const markOf = marks => marks.x === null && marks.y === null ? null : {x: marks.x ?? p.fx, y: marks.y ?? p.fy};
    if (tool().box) {
      // The first corner, per axis: a pixel edge when snapped, and the pixel under the pointer.
      const anchor = start?.anchor ?? Object.fromEntries(axes.map(([key, position, cell, size, step]) =>
        [key, {edge: found[key] ?? (guides.snap ? nearest(snapEdges(size, step, guides.centre), position) : null), cell}]));
      // Before the press the marker shows where the first corner would go.
      if (!start && !p.pressed) return {anchor, from: null, to: null, mark: markOf({x: anchor.x.edge, y: anchor.y.edge})};
      const spans = {}, marks = {};
      for (const [key, position, cell, size, step] of axes) {
        const {edge, cell: anchorCell} = anchor[key];
        let mark = found[key] !== null && found[key] !== edge ? found[key] : null;
        if (mark === null && guides.snap && edge !== null) mark = snapSpan(edge, position, snapEdges(size, step, guides.centre)).mark;
        spans[key] = rectSpan(edge, anchorCell, mark, cell);marks[key] = mark;
      }
      return {anchor, from: {x: spans.x[0], y: spans.y[0]}, to: {x: spans.x[1], y: spans.y[1]}, mark: markOf(marks)};
    }
    const point = {}, marks = {};
    for (const [key, position, cell, size, step] of axes) {
      if (found[key] !== null) {
        // Of the two pixels at the target, the one on the pointer's side.
        point[key] = clamp(position >= found[key] ? found[key] : found[key] - 1, 0, size - 1);marks[key] = found[key];
      } else if (guides.snap) {
        const snapped = snapPixel(position, size, step, guides.centre);
        point[key] = snapped.pixel;marks[key] = snapped.mark;
      } else { point[key] = cell;marks[key] = null; }
    }
    return {from: start?.from ?? point, to: point, mark: markOf(marks)};
  }
  // Draws a drag tool's shape between two ends. A box shape takes its box
  // through Constrain and From centre, and its Filled or Outline choice.
  function drawShape(t, stroke, from, to) {
    if (boxOptions()) ({from, to} = shapeBox(from, to, {constrain: settings.constrain, fromCentre: settings.fromCentre}));
    t.draw(stroke, from, to, settings.shapeFill[t.id] === 'outline');
  }
  const brushSize = () => brush.size;
  // Pen pressure changes size or opacity when the brush asks for it; a mouse
  // reports a fixed pressure and is ignored.
  function pointOf(p, event) {
    const pressure = event.pointerType === 'pen' && brush.pressure !== 'off' ? clamp(event.pressure || 0, 0, 1) : 1;
    return {x: p.x, y: p.y,
      size: brush.pressure === 'size' && event.pointerType === 'pen' ? Math.max(1, Math.round(brush.size * pressure)) : brush.size,
      strength: brush.opacity * (brush.pressure === 'opacity' && event.pointerType === 'pen' ? pressure : 1)};
  }
  function snapshot(event) {
    return {clientX: event.clientX, clientY: event.clientY, button: event.button === 2 ? 2 : event.button === 1 ? 1 : 0, pointerId: event.pointerId,
      pointerType: event.pointerType || 'mouse', altKey: event.altKey, shiftKey: event.shiftKey, pressure: event.pressure};
  }
  // The eyedropper: the active layer's drawing under the pointer, or with
  // Sample: All layers the exact composite (S12) at that canvas pixel.
  function pickAt(p) {
    const all = settings.sample === 'all' && !preview;
    const source = all ? session.composite() : surfaceOf(drawingOnShow() ?? frameId());
    const colour = source && pick(source, all ? p.cx : p.x, all ? p.cy : p.y);
    if (!colour) return false;
    picker.set(colour);picker.refresh();
    message(`Took ${doc().format === 'field' ? `value ${decodeValue(colour[0]).toFixed(3)} (byte ${colour[0]})` : toHex(colour)}`);
    return true;
  }

  // Starts a gesture. Returns true when the pointer should be captured.
  function begin(event) {
    if (gesture) return false;
    const p = locate(event);
    if (spaceHeld || event.button === 1) {
      if (spaceHeld) spaceUsed = true;
      gesture = {type: 'pan', pointerId: event.pointerId, pointerType: event.pointerType, origin: p, view: {...view}};
      return true;
    }
    if (!ready()) return false;
    if (event.pointerType === 'mouse' && event.button !== 0 && event.button !== 2) return false;
    const t = tool(), edge = session.frame.edge;
    if (event.altKey && t.paint) { pickAt(p);requestDraw();return false; }
    const erase = Boolean(t.erase) || event.button === 2;
    if (erase && t.noErase) return false;
    if (t.kind === 'action') return false;
    if (t.kind === 'layer') return beginLayer(event, p);
    // The eyedropper takes colours from any layer; the other tools need a
    // layer that takes paint (6.3), and most of them a drawing.
    const refused = t.kind === 'pick' ? null : session.paintRefusal();
    if (refused) { message(refused);requestDraw();return false; }
    let id = drawingOnShow(), pending = null;
    if (id === null && !EMPTY_KINDS.has(t.kind)) { message('This cel is empty: draw something on it first.');requestDraw();return false; }
    onInteract();
    // A stroke, a shape or a fill on an empty cel paints a new drawing that
    // the stage shows in its place; the end of the gesture records both.
    if (id === null && CREATING_KINDS.has(t.kind)) {
      try { pending = session.beginCel(); } catch (error) { message(error.message || String(error));return false; }
      id = pending.id;
    }
    const s = id === null ? blankSurface(doc()) : surfaceOf(id);
    const base = {pointerId: event.pointerId, pointerType: event.pointerType, id, edge, data: id === null ? null : s.data, entries: [], pending};
    const seed = brush.seed ?? Math.floor(Math.random() * 0x100000000);
    const modes = doc().format === 'field' ? {colour: brush.modes.colour} : brush.modes;
    // The selection and lock transparency limit every stroke. The lock keeps
    // alpha, so an erase under it changes nothing (7.1); the status line says why.
    const mask = currentMask(), lockAlpha = settings.lockAlpha, lockedErase = erase && lockAlpha && doc().format !== 'field';
    if (lockedErase) message(LOCKED_ERASE);
    else if (statusLine.textContent === LOCKED_ERASE) message('');
    const options = {colour: picker.colour, colour2: picker.colour2, modes, erase, size: brush.size, shape: brush.shape, opacity: brush.opacity,
      density: brush.density, type: typeOf(t)?.id ?? null, mask, lockAlpha, mirror: t.mirror ? {...mirror} : null,
      pixelPerfect: t.id === 'pen' && settings.pixelPerfect};
    // One stroke per frame of the scope, each with its own copy of the frame
    // from before the stroke and its weight; they are recorded together.
    const strokes = () => (pending ? [{id, weight: 1}] : targets()).map((target, index) => {
      const surf = surfaceOf(target.id), stroke = createStroke(surf, {...options, weight: target.weight, seed: seed + index * 7919});
      return {id: target.id, data: surf.data, base: stroke.base, stroke};
    });
    if (t.kind === 'stroke') {
      const entries = strokes(), point = pointOf(p, event), stampFn = t.stamp ?? stamp;
      for (const entry of entries) {
        entry.stroke.gradient = {from: point, to: point};
        stampFn(entry.stroke, p.x, p.y, point.size, point.strength);
      }
      gesture = {...base, type: 'stroke', entries, base: entries[0].base, last: point, path: [point]};
      touched(gesture);
    } else if (t.kind === 'drag') {
      const entries = strokes(), ends = shapeEnds({...p, pressed: true});
      for (const entry of entries) drawShape(t, entry.stroke, ends.from, ends.to);
      gesture = {...base, type: 'drag', entries, base: entries[0].base, ends, from: ends.from, to: ends.to};
      snapMark = ends.mark;
      touched(gesture);
    } else if (t.kind === 'fill') {
      const fill = {colour: options.colour, erase, tolerance: settings.tolerance.fill, contiguous: settings.contiguous.fill, mask, lockAlpha};
      if (pending) {
        if (inside(s, p.x, p.y)) floodFill(s, p.x, p.y, {...fill, opacity: brush.opacity});
        commitPending();
      } else if (inside(s, p.x, p.y)) {
        editFrames(targets().map(target => target.id), (target, weight) => floodFill(target, p.x, p.y, {...fill, opacity: brush.opacity * weight}) || undefined);
      }
      requestDraw();
      return false;
    } else if (t.kind === 'replace') {
      replaceAt(p);
      requestDraw();
      return false;
    } else if (t.kind === 'wand') {
      if (inside(s, p.x, p.y)) applySelection(wandMask(s, p.x, p.y, {tolerance: settings.tolerance.wand, contiguous: settings.contiguous.wand}), modeOf(event));
      requestDraw();
      return false;
    } else if (t.kind === 'pick') {
      pickAt(p);
      gesture = {...base, type: 'pick'};
    } else if (t.kind === 'select') {
      // A press inside the selection moves its pixels; elsewhere, or while
      // adding or subtracting, it draws a rectangle.
      const mode = modeOf(event), within = id !== null && mask && inside(s, p.x, p.y) && mask[p.y * s.width + p.x] && mode === 'replace';
      if (within) {
        const entry = {id, data: s.data, base: s.data.slice()};
        gesture = {...base, type: 'move', entries: [entry], base: entry.base, from: p, mask, shown: mask};
      } else gesture = {...base, type: 'marquee', from: p, rect: rectFrom(s, p, p), moved: false, mode};
    } else if (t.kind === 'lasso') {
      if (settings.lasso === 'polygon') gesture = {...base, type: 'corner', point: cornerOf(p), mode: modeOf(event)};
      else gesture = {...base, type: 'lasso', points: [{x: p.fx, y: p.fy}], mode: modeOf(event)};
    } else if (t.kind === 'shift') {
      const entries = targets().map(target => { const data = doc().pixels.get(target.id);return {id: target.id, data, base: data.slice()}; });
      gesture = {...base, type: 'shift', entries, base: entries[0].base, from: p};
    } else if (t.kind === 'transform') {
      // A drag on a handle changes the float only; Apply records it. A
      // finger held on the crosshair begins with `pivot` (see holdTouch).
      const f = currentFloat(), point = {x: p.fx, y: p.fy};
      if (!f) { message('Nothing to transform: select pixels or draw something first.');return false; }
      const handle = event.button === 2 ? null : event.pivot ? 'pivot' : hitHandle(f.t, f.box, point, {zoom: view.k, radius: hitRadius(event.pointerType)});
      const hold = event.button !== 2 && !event.pivot && holdsPivot(f, point, event.pointerType);
      if (!handle && !hold) return false;
      gesture = {...base, type: 'handle', float: f, before: f.t, point, origin: {x: event.clientX, y: event.clientY}, hold,
        drag: handle && beginDrag(f.t, f.box, handle, point)};
      if (hold && event.pointerType !== 'touch') holdPivot(gesture);
    }
    requestDraw();
    return Boolean(gesture);
  }
  function move(event) {
    const g = gesture;
    if (!g || event.pointerId !== g.pointerId) return;
    const events = event.getCoalescedEvents?.()?.length ? event.getCoalescedEvents() : [event];
    for (const item of events) {
      const p = locate(item);
      if (g.type === 'pan') {
        view = {...g.view, x: g.view.x + p.sx - g.origin.sx, y: g.view.y + p.sy - g.origin.sy};
        autoFit = false;
      } else if (g.type === 'stroke') {
        const point = pointOf(p, item);
        if (point.x !== g.last.x || point.y !== g.last.y) {
          g.path.push(point);
          if (alongMode()) g.replay = true;
          else for (const entry of g.entries) strokeLine(entry.stroke, g.last, point, tool().stamp ?? stamp);
        }
        g.last = point;
      } else if (g.type === 'drag') {
        g.ends = shapeEnds({...p, pressed: true}, g.ends);g.from = g.ends.from;g.to = g.ends.to;snapMark = g.ends.mark;
      } else if (g.type === 'pick') {
        pickAt(p);
      } else if (g.type === 'marquee') {
        g.moved ||= p.x !== g.from.x || p.y !== g.from.y;
        g.rect = rectFrom(surfaceOf(g.id), g.from, p);
      } else if (g.type === 'move' || g.type === 'shift') {
        g.delta = {x: p.x - g.from.x, y: p.y - g.from.y};
      } else if (g.type === 'lasso') {
        // A point per screen pixel travelled keeps the path short at any zoom.
        const last = g.points.at(-1);
        if (Math.hypot(p.fx - last.x, p.fy - last.y) * view.k >= 1) g.points.push({x: p.fx, y: p.fy});
      } else if (g.type === 'corner') {
        g.point = cornerOf(p);
      } else if (g.type === 'handle') {
        if (g.hold && Math.hypot(item.clientX - g.origin.x, item.clientY - g.origin.y) >= TOUCH_DRAW_THRESHOLD) g.hold = false;
        if (g.drag) g.float.t = dragTransform(g.drag, {x: p.fx, y: p.fy}, {snap: settings.snapAngle, free: settings.freeScale});
      } else if (g.type === 'layer') {
        if (g.hold && Math.hypot(item.clientX - g.origin.x, item.clientY - g.origin.y) >= TOUCH_DRAW_THRESHOLD) g.hold = false;
        const point = layerPoint(p, g.state);
        if (point) g.now = dragTransform(g.drag, point, {snap: settings.snapAngle, free: settings.freeScale});
      }
      hover = {x: p.x, y: p.y, fx: p.fx, fy: p.fy};
    }
    // Shapes, moves and shifts are redrawn once per event from the copy taken at pointer down.
    if (g.type === 'stroke' && g.replay) replayStroke(g);
    else if (g.type === 'drag') for (const entry of g.entries) { resetStroke(entry.stroke);drawShape(tool(), entry.stroke, g.from, g.to); }
    else if (g.type === 'move' && g.delta) {
      g.data.set(g.base);
      g.shown = moveMasked(surfaceOf(g.id), g.mask, g.delta.x, g.delta.y);
    } else if (g.type === 'shift' && g.delta) {
      for (const entry of g.entries) if (doc().pixels.get(entry.id) === entry.data) shift(surfaceOf(entry.id), g.delta.x, g.delta.y, entry.base);
    } else if (g.type === 'handle') renderOptions();
    if (['stroke', 'drag', 'move', 'shift'].includes(g.type)) touched(g);
    requestDraw();
  }
  // With 'along stroke' values the colour of every pixel depends on where the
  // stroke started and where the pointer is now, so the stroke is painted
  // again from the copy taken at pointer down on every move.
  const alongMode = () => (brush.modes.colour === 'along' || (brush.modes.alpha === 'along' && doc()?.format !== 'field'));
  function replayStroke(g) {
    g.replay = false;
    const stampFn = tool().stamp ?? stamp, first = g.path[0], last = g.path.at(-1);
    for (const entry of g.entries) {
      resetStroke(entry.stroke);
      entry.stroke.gradient = {from: first, to: last};
      stampFn(entry.stroke, first.x, first.y, first.size, first.strength);
      for (let index = 1; index < g.path.length; index++) strokeLine(entry.stroke, g.path[index - 1], g.path[index], stampFn);
    }
  }
  function finish(event) {
    const g = gesture;
    if (!g || event.pointerId !== g.pointerId) return;
    move(event);
    gesture = null;
    release(g.pointerId);
    if (g.type === 'stroke' || g.type === 'drag' || g.type === 'shift') commitInPlace(g);
    else if (g.type === 'move') {
      commitInPlace(g);
      setMask(g.shown);
    } else if (g.type === 'marquee') {
      // A click without a drag selects nothing in Replace mode and leaves the selection otherwise.
      const d = doc();
      if (g.moved && g.rect) applySelection(rectMask(d.width, d.height, g.rect), g.mode);
      else if (g.mode === 'replace') setMask(null);
    } else if (g.type === 'lasso') applySelection(lassoMask(doc().width, doc().height, g.points), g.mode);
    else if (g.type === 'corner') addCorner(g.point, g.mode, g.pointerType);
    else if (g.type === 'handle') endHandleDrag(g);
    else if (g.type === 'layer') commitLayer(g, Number.isFinite(event.timeStamp) ? event.timeStamp : undefined);
    else if (g.type === 'pick' && tool().kind === 'pick') setTool(previousTool);
    requestDraw();renderOptions();
  }
  // Drops the gesture and puts the frame back as it was at pointer down; a
  // drawing begun on an empty cel goes.
  function cancelGesture() {
    const g = gesture;
    if (!g) return false;
    gesture = null;
    release(g.pointerId);
    if (g.type === 'pan') view = g.view;
    else if (g.type === 'handle') { g.float.t = g.before;renderOptions(); }
    else if (g.entries) restoreInPlace(g);
    requestDraw();
    return true;
  }
  // Ends a stroke early, for example when undo is pressed while drawing, so
  // the stroke becomes its own undo step first.
  function commitGesture() {
    const g = gesture;
    if (!g) return;
    gesture = null;release(g.pointerId);
    if (['stroke', 'drag', 'shift', 'move'].includes(g.type)) commitInPlace(g);
    if (g.type === 'move') setMask(g.shown);
    if (g.type === 'handle') endHandleDrag(g);
    requestDraw();
  }
  // Undo and redo from the buttons, the keys and the finger taps. A stroke in
  // progress is recorded first, so undo takes it back as a whole. A pending
  // transform is the newest change: undo cancels it, and nothing is redone
  // past it.
  function undoStep() {
    if (cancelFloat()) return true;
    commitGesture();
    return session.undo();
  }
  function redoStep() {
    if (floatPending()) return false;
    commitGesture();
    return session.redo();
  }
  const capture = id => { try { display.setPointerCapture?.(id); } catch {} };
  const release = id => { try { if (display.hasPointerCapture?.(id)) display.releasePointerCapture(id); } catch {} };

  // Touch: one finger draws once it has moved 6 pixels, a second finger
  // cancels the stroke and pans (and pinches to zoom), a quick tap of two
  // fingers undoes and of three redoes, and touches within 800 ms of pen
  // input are palm contacts and do nothing.
  function resetTouch() {
    clearTimeout(touch.hold);
    Object.assign(touch, {mode: 'idle', primaryId: null, start: null, centroid: null, spread: null, blockDrawing: false,
      maxPointers: 0, startedAt: 0, landedAt: 0, travel: 0, before: null, hold: null});
    touch.pointers.clear();
  }
  // A finger waits before it draws (touchMove), so one held still on the
  // crosshair of a transform box that a press cannot grab begins a pivot
  // drag when PIVOT_HOLD_MS have passed, unless more fingers came or it moved.
  function holdTouch() {
    const start = touch.start, f = tool().kind === 'transform' && !touch.blockDrawing ? currentFloat() : null;
    const p = f && locate(start), s = movingLayer() && !touch.blockDrawing && ready() ? layerState() : null, point = s && layerPoint(locate(start), s);
    const held = f ? holdsPivot(f, {x: p.fx, y: p.fy}, 'touch') : Boolean(point) && onPivot(s.t, point, {zoom: layerZoom(s), radius: hitRadius('touch')});
    if (!held) return;
    touch.hold = setTimeout(() => {
      touch.hold = null;
      if (touch.mode !== 'pending' || touch.start !== start || gesture) return;
      if (begin({...start, pivot: true})) { touch.mode = 'drawing';requestDraw(); }
    }, PIVOT_HOLD_MS);
  }
  // 2 or 3 when the touches that just ended were a multi-finger tap, else 0.
  function fingerTap() {
    const now = Date.now(), count = touch.maxPointers;
    if (count < 2 || count > 3 || touch.blockDrawing || now < penUntil || touch.travel > TAP_TRAVEL) return 0;
    return touch.landedAt - touch.startedAt <= TAP_LAND_MS && now - touch.startedAt <= TAP_LIFT_MS ? count : 0;
  }
  function touchShape() {
    const points = [...touch.pointers.values()];
    if (!points.length) return {centroid: null, spread: null};
    const centroid = {x: points.reduce((sum, p) => sum + p.x, 0) / points.length, y: points.reduce((sum, p) => sum + p.y, 0) / points.length};
    const spread = points.length >= 2 ? Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y) : null;
    return {centroid, spread};
  }
  function beginTouchPan() {
    touch.mode = 'panning';
    // A tap puts back the little pan and zoom its fingers made.
    touch.before = {view: {...view}, autoFit};
    Object.assign(touch, touchShape());
  }
  function cancelTouchForPen() {
    if (touch.mode === 'drawing' || gesture?.pointerType === 'touch') cancelGesture();
    resetTouch();
  }
  function touchDown(event) {
    event.preventDefault();
    capture(event.pointerId);
    const now = Date.now();
    touch.pointers.set(event.pointerId, {x: event.clientX, y: event.clientY, fromX: event.clientX, fromY: event.clientY});
    touch.maxPointers = Math.max(touch.maxPointers, touch.pointers.size);
    touch.landedAt = now;
    if (touch.mode === 'panning') { Object.assign(touch, touchShape());return; }
    if (touch.mode === 'idle') {
      Object.assign(touch, {mode: 'pending', primaryId: event.pointerId, start: snapshot(event), blockDrawing: now < penUntil, startedAt: now});
      holdTouch();
      return;
    }
    if (touch.pointers.size >= 2) {
      if (touch.mode === 'drawing') cancelGesture();
      beginTouchPan();
    }
  }
  function touchMove(event) {
    const point = touch.pointers.get(event.pointerId);
    if (!point) return;
    event.preventDefault();
    point.x = event.clientX;point.y = event.clientY;
    touch.travel = Math.max(touch.travel, Math.hypot(point.x - point.fromX, point.y - point.fromY));
    if (touch.mode === 'panning') {
      const {centroid, spread} = touchShape();
      if (centroid && touch.centroid) {
        const rect = display.getBoundingClientRect();
        const scale = rect.width > 0 && display.clientWidth > 0 ? display.clientWidth / rect.width : 1;
        view = {...view, x: view.x + (centroid.x - touch.centroid.x) * scale, y: view.y + (centroid.y - touch.centroid.y) * scale};
        if (spread && touch.spread) {
          const p = locate({clientX: centroid.x, clientY: centroid.y});
          zoomAt(p.sx, p.sy, view.k * spread / touch.spread);
        }
        autoFit = false;
      }
      Object.assign(touch, {centroid, spread});
      requestDraw();
      return;
    }
    if (event.pointerId !== touch.primaryId) return;
    if (touch.mode === 'pending') {
      const distance = Math.hypot(event.clientX - touch.start.clientX, event.clientY - touch.start.clientY);
      // A fill, a wand and a replace are taps; they wait for release so a second finger can still pan.
      if (touch.blockDrawing || distance < TOUCH_DRAW_THRESHOLD || TAP_KINDS.has(tool().kind)) return;
      touch.mode = 'drawing';
      begin(touch.start);
      move(event);
      return;
    }
    if (touch.mode === 'drawing') move(event);
  }
  function touchUp(event) {
    event.preventDefault();
    if (touch.mode === 'panning') {
      touch.pointers.delete(event.pointerId);
      if (touch.pointers.size) { Object.assign(touch, touchShape());return; }
      const taps = fingerTap(), before = touch.before;
      resetTouch();
      // The first finger's stroke was dropped when the second landed, so the tap records nothing of its own.
      if (taps) {
        if (before) { view = before.view;autoFit = before.autoFit; }
        if (taps === 2) undoStep();else redoStep();
        requestDraw();
      }
      return;
    }
    if (event.pointerId !== touch.primaryId) { touch.pointers.delete(event.pointerId);return; }
    if (touch.mode === 'pending') {
      const start = touch.start, blocked = touch.blockDrawing;
      resetTouch();
      if (blocked) return;
      if (begin(start)) finish(event);
      return;
    }
    if (touch.mode === 'drawing') { finish(event);resetTouch(); }
  }
  function touchCancel(event) {
    event.preventDefault();
    if (touch.mode === 'drawing') cancelGesture();
    touch.pointers.delete(event.pointerId);
    if (!touch.pointers.size || (touch.mode !== 'panning' && event.pointerId === touch.primaryId)) resetTouch();
    else {
      if (event.pointerId === touch.primaryId) touch.primaryId = touch.pointers.keys().next().value;
      Object.assign(touch, touchShape());
    }
  }

  display.addEventListener('pointerdown', event => {
    if (event.pointerType === 'pen') { penUntil = Date.now() + PEN_PALM_REJECTION_MS;cancelTouchForPen(); }
    if (event.pointerType === 'touch' && gesture && gesture.pointerType !== 'touch') { event.preventDefault();return; }
    if (event.pointerType !== 'touch' && touch.mode !== 'idle') { event.preventDefault();return; }
    // Focus moves to the canvas, so a colour typed into a field is committed
    // and the tool keys work at once.
    if (document.activeElement !== display) display.focus({preventScroll: true});
    if (event.pointerType === 'touch') { touchDown(event);return; }
    if (begin(snapshot(event))) { event.preventDefault();capture(event.pointerId); }
  });
  display.addEventListener('pointermove', event => {
    if (event.pointerType === 'pen' && (event.pointerId === gesture?.pointerId || event.buttons > 0 || event.pressure > 0)) penUntil = Date.now() + PEN_PALM_REJECTION_MS;
    if (event.pointerType === 'touch' && touch.mode !== 'idle') { touchMove(event);return; }
    if (gesture) { move(event);return; }
    const p = locate(event), ends = snapActive() ? shapeEnds(p) : null;
    hover = ends?.to ?? {x: p.x, y: p.y, fx: p.fx, fy: p.fy};
    snapMark = ends?.mark ?? null;
    if (tool().kind === 'transform' || movingLayer()) display.style.cursor = spaceHeld ? '' : handleCursor(p, event.pointerType);
    showPosition(p);
    requestDraw();
  });
  display.addEventListener('pointerup', event => {
    if (event.pointerType === 'pen') penUntil = Date.now() + PEN_PALM_REJECTION_MS;
    if (event.pointerType === 'touch' && touch.mode !== 'idle') { touchUp(event);return; }
    finish(event);
  });
  display.addEventListener('pointercancel', event => {
    if (event.pointerType === 'pen') penUntil = Date.now() + PEN_PALM_REJECTION_MS;
    if (event.pointerType === 'touch' && touch.mode !== 'idle') { touchCancel(event);return; }
    if (gesture?.pointerId === event.pointerId) cancelGesture();
  });
  display.addEventListener('lostpointercapture', event => {
    if (gesture?.pointerId === event.pointerId && gesture.pointerType !== 'touch') finish(event);
  });
  display.addEventListener('pointerleave', () => { if (!gesture) { hover = null;snapMark = null;positionLine.textContent = '';requestDraw(); } });
  // Right-click erases, so the context menu never opens on the canvas.
  display.addEventListener('contextmenu', event => event.preventDefault());
  // Ctrl or Cmd with the wheel (and trackpad pinch, which arrives as a
  // Ctrl-wheel) zooms at the pointer; plain scrolling pans.
  display.addEventListener('wheel', event => {
    if (!doc()) return;
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1;
    const p = locate(event);
    if (event.ctrlKey || event.metaKey) zoomAt(p.sx, p.sy, view.k * Math.exp(-clamp(event.deltaY * unit, -WHEEL_ZOOM_LIMIT, WHEEL_ZOOM_LIMIT) * 0.01));
    else {
      let dx = event.deltaX * unit, dy = event.deltaY * unit;
      if (event.shiftKey && !dx) { dx = dy;dy = 0; }
      view = {...view, x: view.x - dx, y: view.y - dy};
      autoFit = false;
      requestDraw();
    }
  }, {passive: false});
  // Safari and the desktop app report a trackpad pinch as gesture events
  // instead of a Ctrl-wheel. A touch screen sends them for two fingers too,
  // which are handled through their pointers above, so they are left alone there.
  let pinchFrom = null;
  const trackpadPinch = () => Boolean(doc()) && !(globalThis.navigator?.maxTouchPoints > 0);
  display.addEventListener('gesturestart', event => { event.preventDefault();pinchFrom = trackpadPinch() ? view.k : null; }, {passive: false});
  display.addEventListener('gesturechange', event => {
    event.preventDefault();
    if (pinchFrom === null || !(event.scale > 0)) return;
    const p = locate(event);
    zoomAt(p.sx, p.sy, pinchFrom * event.scale);
  }, {passive: false});
  display.addEventListener('gestureend', event => { event.preventDefault();pinchFrom = null; }, {passive: false});
  function showPosition(p) {
    const s = surfaceOf(frameId());
    if (!s || !inside(s, p.x, p.y)) { positionLine.textContent = '';return; }
    const colour = pick(s, p.x, p.y);
    const value = s.format === 'field' ? `value ${decodeValue(colour[0]).toFixed(3)}` : s.format === 'matte' ? `grey ${colour[0]} alpha ${colour[3]}` : toHex(colour);
    positionLine.textContent = `${p.x}, ${p.y} · ${value}`;
  }

  // Toolbar and option events -----------------------------------------------------------

  parent.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    if (button.dataset.tool) setTool(button.dataset.tool);
    else if (button.dataset.more) scrollRow(button.parentElement.firstElementChild, Number(button.dataset.more));
    else if (button.dataset.transform) transform(button.dataset.transform);
    else if (button.dataset.guide) setGuides({[button.dataset.guide]: !guides[button.dataset.guide]});
    else if (button.dataset.mirror) setMirror({[button.dataset.mirror]: !mirror[button.dataset.mirror]});
    else if (button.dataset.shape) { brush.shape = button.dataset.shape;renderOptions();requestDraw(); }
    else if (button.dataset.lasso) setToolOptions({lasso: button.dataset.lasso});
    else if (button.dataset.sample) setToolOptions({sample: button.dataset.sample});
    else if (button.matches('[data-make-unique]')) uniqueHere();
    else if (button.matches('[data-enter-clip]')) session.enterClip?.();
    else if (button.dataset.polygon) { if (button.dataset.polygon === 'done') closePolygon();else cancelPolygon(); }
    else if (button.dataset.shapeFill) setToolOptions({shapeFill: {[toolId]: button.dataset.shapeFill}});
    else if (button.dataset.contiguous) setToolOptions({contiguous: {[toolId]: button.dataset.contiguous === 'true'}});
    else if (button.dataset.replaceScope) setToolOptions({replaceScope: button.dataset.replaceScope});
    else if (button.dataset.box) setToolOptions({[button.dataset.box]: !settings[button.dataset.box]});
    else if (button.matches('[data-pixel-perfect]')) setToolOptions({pixelPerfect: !settings.pixelPerfect});
    else if (button.matches('[data-lock-alpha]')) setToolOptions({lockAlpha: !settings.lockAlpha});
    else if (button.dataset.selectionMode) setSelectionMode(button.dataset.selectionMode);
    else if (button.dataset.select === 'all') selectAll();
    else if (button.dataset.select === 'none') deselect();
    else if (button.dataset.select === 'invert') invertSelection();
    else if (button.matches('[data-copy]')) copySelection();
    else if (button.matches('[data-cut]')) cutSelection();
    else if (button.matches('[data-paste]')) pasteClipboard();
    else if (button.matches('[data-clear]')) clearSelection();
    else if (button.matches('[data-lift]')) liftSelection();
    else if (button.matches('[data-tween-run]')) tween();
    else if (button.dataset.float === 'apply') applyFloat();
    else if (button.dataset.float === 'cancel') cancelFloat();
    else if (button.dataset.float === 'turn') turnFloat();
    else if (button.dataset.float) flipFloat(button.dataset.float === 'flip-y' ? 'y' : 'x');
    else if (button.dataset.layerKey) toggleLayerKey(button.dataset.layerKey);
    else if (button.dataset.floatOption) setToolOptions({[button.dataset.floatOption]: !settings[button.dataset.floatOption]});
    else if (button.matches('[data-undo]')) undoStep();
    else if (button.matches('[data-redo]')) redoStep();
    else if (button.matches('[data-zoom-in]')) zoomStep(1);
    else if (button.matches('[data-zoom-out]')) zoomStep(-1);
    else if (button.matches('[data-canvas-fit]')) fit();
  });
  // A held − or + button sends input events; the grid follows them at once.
  // A half-typed number below the limit waits for the change event.
  parent.querySelector('.anim-guides').addEventListener('input', event => {
    const input = event.target, value = Number(input.value);
    if (input.matches('[data-grid-step]') && value >= GRID_STEP_MIN && value <= GRID_STEP_MAX) setGuides({gridW: value, gridH: value});
  });
  parent.querySelector('.anim-guides').addEventListener('change', event => {
    const input = event.target;
    if (input.matches('[data-grid-step]')) { setGuides({gridW: input.value, gridH: input.value});input.value = String(guides.gridW); }
  });
  $('[data-options]').addEventListener('input', event => {
    const input = event.target;
    if (input.matches('[data-size]')) { sizing = true;setBrushSize(sizeFromSlider(input.value)); }
    else if (input.matches('[data-opacity]')) { brush.opacity = clamp(Number(input.value) / 100, 0.01, 1);renderOptions(); }
    else if (input.matches('[data-density]')) { brush.density = clamp(Math.round(Number(input.value)) || brush.density, 1, 100);renderOptions(); }
    else if (input.matches('[data-tolerance]') || (input.matches('[data-tolerance-number]') && input.value !== '')) setToolOptions({tolerance: {[toolId]: input.value}});
    // An emptied field waits for a number.
    else if (input.matches('[data-float-angle]') && input.value !== '') setFloatTransform({rotation: Number(input.value)});
    else if (input.matches('[data-float-scale]') && input.value !== '') setFloatTransform({['scale_' + input.dataset.floatScale]: Number(input.value) / 100});
    else if (input.matches('[data-layer-value]')) previewLayerField(input);
  });
  // A layer field left without a change (typed back to its value) follows the step again.
  $('[data-options]').addEventListener('focusout', event => { if (event.target.matches?.('[data-layer-value]') && editingField) endLayerField(); });
  // The slider's own arrow keys would move it a thousandth of the track;
  // they step the size by one pixel instead.
  $('[data-options]').addEventListener('keydown', event => {
    const step = event.target.matches?.('[data-size]') && {ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1}[event.key];
    if (!step) return;
    event.preventDefault();
    setBrushSize(brush.size + step);
  });
  // A thumb put back where it started sends no change event, so the end of
  // the press and the loss of focus also end the size preview.
  for (const type of ['pointerup', 'pointercancel', 'focusout']) $('[data-options]').addEventListener(type, () => { if (sizing) { sizing = false;requestDraw(); } });
  $('[data-options]').addEventListener('change', event => {
    const input = event.target;
    if (input.matches('[data-size]')) { sizing = false;requestDraw(); }
    else if (input.matches('[data-brush-type]')) { setBrushType(input.value);renderOptions();requestDraw(); }
    else if (input.matches('[data-tween-mode]')) { tweenMode = TWEEN_MODES.includes(input.value) ? input.value : 'dissolve'; }
    // A value typed out of range shows as the one kept.
    else if (input.matches('[data-tolerance-number]')) input.value = String(settings.tolerance[toolId] ?? 0);
    else if (input.matches('[data-layer-value]')) commitLayerField(input);
  });

  function transform(kind) {
    if (!editable()) return;
    onInteract();
    settleFloat();
    editFrames(targets().map(target => target.id), s => {
      if (kind === 'flip-x') flip(s, 'x');
      else if (kind === 'flip-y') flip(s, 'y');
      else rotate(s);
      return true;
    });
    requestDraw();
  }
  // Fills the blank frames after the selected frame's hold, up to the next
  // drawn frame of the edge, as one undo step, in the tool's mode or `mode`
  // (the dope sheet's cel menu names one).
  function tween(mode = tweenMode) {
    const f = session.frame;
    if (!editable() || !f) return false;
    onInteract();
    settleFloat();
    try {
      // With a selection only its pixels are tweened; the rest of each frame stays.
      const span = tweenSpan(doc(), f.edge, f.index, {layer: f.layer}), mask = currentMask(), how = TWEEN_MODES.includes(mode) ? mode : tweenMode;
      session.edit(d => tweenEdge(d, f.edge, f.index, how, {mask, layer: f.layer}), {frames: span.ids, edge: f.edge});
      paintVersion++;
      message(`Tweened ${span.ids.length} drawing${span.ids.length === 1 ? '' : 's'}`);
      requestDraw();
      return true;
    } catch (error) {
      message(error.message || String(error));
      return false;
    }
  }
  function copySelection() {
    settleFloat();
    const s = surfaceOf(frameId()), mask = currentMask();
    if (!s || !mask) return false;
    clipboard = copyMasked(s, mask);
    message(`Copied ${clipboard.width} × ${clipboard.height}`);
    renderOptions();
    return true;
  }
  function clearSelection() {
    settleFloat();
    const mask = currentMask();
    if (!editable() || !mask) return false;
    onInteract();
    editFrame(frameId(), s => clearMasked(s, mask));
    requestDraw();
    return true;
  }
  // Lift to layer (7.3): the selected pixels of the drawing go into a new
  // layer directly above, parented to this one, as one undo step, and the
  // new layer becomes active. The selection goes: what it held now moves
  // as a layer, and left in place it would keep painting on the new layer
  // inside its outline.
  function liftSelection() {
    settleFloat();
    const f = session.frame, mask = currentMask();
    if (!editable() || !mask || !f) return false;
    onInteract();
    try {
      const edit = liftToLayer(doc(), f.edge, f.layer, f.index, mask);
      const result = session.edit(edit.change, edit);
      if (result === undefined) return false;
      paintVersion++;
      setMask(null);
      session.selectLayer(result.layer);
      const graph = graphOfEdge(doc(), f.edge), others = edit.places ? `; the drawing changed at its ${edit.places} other place${edit.places === 1 ? '' : 's'} too` : '';
      message(`Lifted into ${layerLabel(graph, layerById(graph, result.layer))}${others}.`);
      requestDraw();renderOptions();
      return true;
    } catch (error) {
      message(error.message || String(error));
      return false;
    }
  }
  function cutSelection() {
    if (!editable() || !copySelection()) return false;
    clearSelection();
    message(`Cut ${clipboard.width} × ${clipboard.height}`);
    return true;
  }
  // Pastes at the corner of the selection's bounds, or the frame's top-left,
  // into the selected pixels only, and selects the pasted pixels so they can
  // be moved at once.
  function pasteClipboard() {
    if (!canPaste()) return false;
    onInteract();
    settleFloat();
    const d = doc(), mask = currentMask(), bounds = mask && maskBounds(mask, d.width), clip = clipboard;
    const x = bounds?.x ?? 0, y = bounds?.y ?? 0;
    // On an empty cel the paste is the cel's new drawing, one undo step.
    if (drawingOnShow() === null) {
      try { const pending = session.beginCel();paste(surfaceOf(pending.id), clip, x, y, mask); } catch (error) { message(error.message || String(error));return false; }
      commitPending();
    } else editFrame(frameId(), s => { paste(s, clip, x, y, mask); });
    const pasted = pastedMask(d.width, d.height, clip, x, y);
    if (mask) for (let index = 0; index < pasted.length; index++) if (!mask[index]) pasted[index] = 0;
    if (pasted.some(Boolean)) { setMask(pasted);if (toolId !== 'select') setTool('select'); }
    message('Pasted');
    requestDraw();renderOptions();
    return true;
  }
  function deselect() {
    settleFloat();
    if (!selection) return false;
    setMask(null);
    return true;
  }
  // Replace colour at a tap: the tapped colour, within the tolerance, becomes
  // the first colour in the drawings of the chosen scope, as one undo step.
  function replaceAt(p) {
    const d = doc(), f = session.frame, from = pick(surfaceOf(frameId()), p.x, p.y);
    if (!from || !f) return false;
    onInteract();
    // This edge means the active layer's drawings on it; all drawings are the
    // ones any drawing cel of any graph refers to.
    const edgeIds = (celsOf(edgeById(d, f.edge), f.layer) ?? []).filter(id => id !== null), allIds = poolOrder(d);
    const ids = replaceTargets(settings.replaceScope, frameId(), edgeIds, allIds).filter(id => d.pixels.has(id));
    const options = {tolerance: settings.tolerance.replace, mask: currentMask(), lockAlpha: settings.lockAlpha}, to = picker.colour;
    let pixels = 0, drawings = 0;
    const result = editFrames(ids, target => {
      const changed = replaceColour(target, from, to, options);
      if (changed) { pixels += changed;drawings++; }
      return changed > 0 || undefined;
    });
    if (result !== undefined) message(`Replaced ${pixels} pixel${pixels === 1 ? '' : 's'}${drawings > 1 ? ` in ${drawings} drawings` : ''}`);
    else if (!pixels) message('No pixel changed: the colour is already the first colour, or nothing matched.');
    return result !== undefined;
  }

  // Keys (6.9). Space pans while held and plays or pauses when tapped.
  const keyTools = Object.fromEntries(TOOLS.filter(t => t.key).map(t => [t.key.toLowerCase(), t.id]));
  function handleKey(event) {
    if (!doc() || event.defaultPrevented) return false;
    const target = event.target;
    if (target?.closest?.(TEXT_TARGETS)) return false;
    const key = event.key, lower = key.length === 1 ? key.toLowerCase() : key, command = event.metaKey || event.ctrlKey;
    if (command && !event.altKey) {
      // Undo while drawing first records the stroke, so it is undone as a
      // whole. A pending transform is undone by cancelling it (see undoStep).
      if (lower === 'z' || lower === 'y') {
        if (!floatPending()) { commitGesture();return false; }
        event.preventDefault();
        if (lower === 'z' && !event.shiftKey) cancelFloat();
        return true;
      }
      if (lower === 'c' && selection) { event.preventDefault();return copySelection(); }
      if (lower === 'x' && selection && editable()) { event.preventDefault();return cutSelection(); }
      if (lower === 'v' && canPaste()) { event.preventDefault();return pasteClipboard(); }
      return false;
    }
    if (event.altKey) return false;
    if (key === ' ') {
      if (target?.closest?.('button,a,summary,[role="separator"]')) return false;
      event.preventDefault();
      if (!event.repeat && !spaceHeld) { spaceHeld = true;spaceUsed = false;stage.classList.add('panning'); }
      return true;
    }
    if (key === 'Escape') {
      if (gesture) { event.preventDefault();cancelGesture();return true; }
      if (floatPending()) { event.preventDefault();return cancelFloat(); }
      if (polygon) { event.preventDefault();return cancelPolygon(); }
      if (selection) { event.preventDefault();return deselect(); }
      return false;
    }
    if (key === 'Enter' && polygon && !target?.closest?.('button')) { event.preventDefault();closePolygon();return true; }
    if (key === 'Enter' && floatPending() && !target?.closest?.('button')) { event.preventDefault();applyFloat();return true; }
    if ((key === 'Delete' || key === 'Backspace') && selection && editable()) { event.preventDefault();return clearSelection(); }
    if (key === '+' || key === '=') { event.preventDefault();zoomStep(1);return true; }
    if (key === '-' || key === '_' || key === '−') { event.preventDefault();zoomStep(-1);return true; }
    if (event.shiftKey) return false;
    if (key === '[' || key === ']') { event.preventDefault();setBrushSize(brush.size + (key === ']' ? 1 : -1));return true; }
    if (keyTools[lower] && ready()) { event.preventDefault();setTool(keyTools[lower]);return true; }
    return false;
  }
  function onKeyUp(event) {
    if (event.key !== ' ' || !spaceHeld) return;
    spaceHeld = false;stage.classList.remove('panning');
    if (!spaceUsed) onTogglePlay();
  }
  window.addEventListener('keyup', onKeyUp);
  // Leaving the window while Space is down would otherwise keep it held.
  const onBlur = () => { spaceHeld = false;stage.classList.remove('panning'); };
  window.addEventListener('blur', onBlur);

  function update(event) {
    if (['open', 'close', 'reload', 'edit', 'undo', 'redo'].includes(event.reason)) docVersion++;
    if (['open', 'close', 'reload'].includes(event.reason)) {
      cancelGesture();
      selection = null;polygon = null;float = null;lastEntry = null;autoFit = true;preview = null;message('');
    } else if (gesture && ['undo', 'redo'].includes(event.reason) && !gesture.pending && gesture.data && doc()?.pixels.get(gesture.id) !== gesture.data) {
      // The frame was replaced under the stroke.
      release(gesture.pointerId);
      gesture = null;
    } else if (gesture && ['select', 'frame', 'layer', 'graph'].includes(event.reason) && (gesture.pending || frameId() !== gesture.id)) {
      // Another frame shows: the stroke is recorded where it was painted.
      commitGesture();
    }
    // A pending transform belongs to its frame: it is applied when another
    // frame shows, and dropped when its frame was replaced (by an undo, a
    // resize or a reload). Edits settle it before they are recorded.
    if (float && doc()?.pixels.get(float.id) !== float.data) { if (gesture?.type === 'handle') cancelGesture();float = null; }
    else if (floatPending() && frameId() !== float.id) applyFloat();
    if (event.reason === 'edit') lastEntry = event.entry ?? null;
    const step = (event.reason === 'undo' || event.reason === 'redo') && event.entry ? selectionSteps.get(event.entry) : null;
    if (step && doc()) {
      // Only a selection nobody has changed since is moved back or forth.
      const [from, to] = event.reason === 'undo' ? [step.after, step.before] : [step.before, step.after];
      if (selection === from && to.length === doc().width * doc().height) { selection = to;selectionWidth = doc().width; }
    }
    if (selection && doc() && selection.length !== doc().width * doc().height) refitSelection(doc().width, doc().height);
    picker.update();
    renderChrome();
    syncView();
    requestDraw();
  }
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => requestDraw()) : null;
  observer?.observe(stage);
  // The checkerboard and grid colours come from the theme.
  const themeObserver = typeof MutationObserver === 'function' ? new MutationObserver(() => requestDraw()) : null;
  themeObserver?.observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme', 'style', 'class']});
  draw();

  return {
    update,
    handleKey,
    fit,
    get display() { return display; },
    // {x, y, k}: frame pixel (px, py) is drawn at (px * k + x, py * k + y) inside the canvas.
    get view() { syncView();return {...view}; },
    get tool() { return toolId; },
    get guides() { return {...guides}; },
    setGuides,
    setTool,
    get brush() { return {...brush, modes: {...brush.modes}, types: {...brush.types}}; },
    setBrush,
    // Which frames of the edge strokes, fills, shifts and flips change:
    // {kind: 'frame' | 'nearby' | 'edge', radius, fade}.
    get scope() { return {...scope}; },
    setScope,
    get tweenMode() { return tweenMode; },
    setTweenMode(mode) { if (TWEEN_MODES.includes(mode)) { tweenMode = mode;renderOptions(); } },
    tween,
    get colour() { return picker.colour; },
    setColour(colour) { picker.set(colour, 'first');picker.refresh(); },
    // The second colour of the value modes, noise and the gradient.
    get colour2() { return picker.colour2; },
    setColour2(colour) { picker.set(colour, 'second');picker.refresh(); },
    // The bounds {x, y, w, h} of the selected pixels, or null.
    get selection() { return selection && maskBounds(selection, selectionWidth); },
    // The selection as a mask (see anim-paint.js), or null.
    get mask() { return selection && selection.slice(); },
    // Selects a rectangle {x, y, w, h}, a mask of the document's size, or nothing (null).
    setSelection(value) {
      settleFloat();
      const d = doc();
      if (!value || !d) return setMask(null);
      if (!ArrayBuffer.isView(value)) return setMask(rectMask(d.width, d.height, value));
      if (value.length !== d.width * d.height) throw new Error('The selection mask does not match the frame size');
      setMask(Uint8Array.from(value, byte => byte ? 1 : 0));
    },
    get selectionMode() { return selectionMode; },
    setSelectionMode,
    selectAll,
    selectNone: deselect,
    invertSelection,
    // The polygon lasso's corners so far, or null when none is open.
    get polygon() { return polygon && polygon.points.map(point => ({...point})); },
    closePolygon,
    // Tolerance, contiguous, lasso, shapeFill, constrain, fromCentre,
    // replaceScope, lockAlpha and pixelPerfect; see `settings`.
    get toolOptions() { return JSON.parse(JSON.stringify(settings)); },
    setToolOptions,
    // {x, y}: which mirror axes are on.
    get mirror() { return {...mirror}; },
    setMirror,
    // Transform selection, while its tool is active: the floated box {x, y,
    // w, h}, the transform {x, y, rotation, scale_x, scale_y, pivot} (see
    // anim-handles.js) and whether it is pending (changed, not applied), or
    // null when nothing floats.
    get floating() {
      const f = currentFloat();
      return f && {box: {...f.box}, ...f.t, pivot: [...f.t.pivot], pending: floatPending()};
    },
    setFloating: setFloatTransform,
    // Move layer, while its tool is active: the active layer's transform at
    // the step as its handles use it, {x, y, rotation, scale_x, scale_y,
    // pivot}, the box they go around and the world matrix of its parent
    // (null without one), or null.
    get layerHandles() {
      const s = movingLayer() && ready() ? layerState() : null;
      return s && {...s.t, pivot: [...s.t.pivot], box: {...s.box}, parent: s.parent && [...s.parent]};
    },
    flipFloating: flipFloat,
    turnFloating: turnFloat,
    applyFloating: applyFloat,
    cancelFloating: cancelFloat,
    // Applies a pending transform, as its own undo step, before something
    // else edits the document, reads its pixels or saves it.
    settle: settleFloat,
    // Whether the view shows the canvas. While hidden the marching ants stop;
    // showing it paints again, which starts them.
    setVisible(value) {
      visible = Boolean(value);
      if (!visible) { clearTimeout(antsTimer);antsTimer = null; }
      else requestDraw();
    },
    get clipboard() { return clipboard; },
    copy: copySelection,
    cut: cutSelection,
    paste: pasteClipboard,
    clear: clearSelection,
    lift: liftSelection,
    transform,
    // Shows a frame read-only, without onion skin, for the playback preview
    // (6.7): a frame id, or `{frame}` where a frame of null shows the empty
    // output. `null` returns to the selected frame.
    setPreview(frame) {
      cancelGesture();
      settleFloat();
      preview = frame === null || frame === undefined ? null : typeof frame === 'object'
        ? {frame: frame.frame ?? null, ...(Number.isInteger(frame.step) ? {graph: frame.graph ?? 0, edge: frame.edge, step: frame.step} : {}),
          ...(Array.isArray(frame.entries) ? {entries: frame.entries} : {})} : {frame};
      renderedOptions = '';
      draw();
    },
    get previewing() { return Boolean(preview); },
    // A line in the stage's status, cleared when the graph, edge or layer changes.
    message,
    // True while a gesture is changing pixels that are not recorded yet.
    get drawing() { return Boolean(gesture) && !['pan', 'marquee', 'pick', 'lasso', 'corner', 'handle', 'layer'].includes(gesture.type); },
    // The frame id on show, or null for nothing or the empty output.
    get shownFrame() { return previewEmpty() ? null : frameId(); },
    // What the stage shows (6.3): {mode, pixels, notice, context, onion},
    // where `mode` is 'identity', 'mapped' or 'untransformed' (how the active
    // layer maps), `pixels` the surface drawn under the overlays, `notice`
    // the line shown over the stage, `context` whether the last paint drew
    // the parent graph behind a subgraph and `onion` the ghosts' RGBA pixels
    // (null without ghosts); null without a step on show.
    get stage() {
      const d = doc();
      if (!d || (!preview && !session.frame)) return null;
      renderNotice();
      return {mode: stageMode().kind, pixels: stagePixels(), notice: notice.hidden ? '' : notice.querySelector('[data-notice-text]').textContent, context: contextShown,
        onion: refreshGhosts(currentGhosts()) && ghostImage ? ghostImage.data.slice() : null};
    },
    draw,
    destroy() {
      destroyed = true;
      clearTimeout(drawFallback);clearTimeout(antsTimer);clearTimeout(holdTimer);clearTimeout(touch.hold);
      observer?.disconnect();themeObserver?.disconnect();rowObserver?.disconnect();
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      cancelGesture();
      picker.destroy();
      parent.replaceChildren();
    },
  };
}
