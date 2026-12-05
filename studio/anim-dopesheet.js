// The dope sheet of the animation editor (docs/animation-suite.md 6.1 and
// 6.2): a row per layer, top layer first, each run of equal cels one block,
// a ruler that scrubs, the selection of rows × steps, the exposure handle,
// and the input of 6.2 for the mouse, the Pencil and fingers. A row's header
// holds the layer's kind icon, its name, the eye and the lock, and is the
// grip that moves the layer up or down; the active layer is the session's
// (6.4). A diamond marks each cel where the layer has a key (6.5); a tap on
// it opens the key menu. The timeline part
// (anim-timeline.js) mounts it under its bar and keeps playback, the onion
// skin, copy and paste and the menus. Every edit is an anim-cels.js edit
// recorded with session.edit, so undo and redo work.
//
// The sheet has touch-action: none and scrolls itself for a finger, without
// momentum, so a finger scrolls and the Pencil and the mouse edit cells
// without the browser panning. A finger while the Pencil is down or within
// PEN_PALM_REJECTION_MS of it is a palm and is ignored, as on the stage, and
// so is a finger while a mouse or Pencil press is in progress. It keeps no
// scrollbars, so Compact stays as tall as 6.1 says.

import {edgeById, graphOfEdge, graphIdOf, graphById, layerById, layerLabel, defaultLayerId, contentOf} from './anim-model.js';
import {clipEdgeLabel, clipTimingLabel} from './anim-subgraphs.js';
import {liveRows, LIVE_STATUS} from './anim-live.js';
import {MAX_EDGE_FRAMES} from './anim-format.js';
import {celRuns, drawingUses, runAt, holdBy, moveSteps, moveCels, deleteSteps, moveLayer, CLIP_MODES} from './anim-cels.js';
import {surface, toRGBA, shrinkRGBA, checksum} from './anim-paint.js';
import {PEN_PALM_REJECTION_MS} from './anim-canvas.js';
import {PROPERTY_NAMES, keysAtStep, keyMoveFor, moveKeysBy} from './anim-motion.js';
import {icon} from './icons.js';

// The sizes of 6.1 in px, for a fine and a coarse pointer. `zoom` limits the
// cell width, `compact` is the height of Compact (bar, ruler and one row),
// `full` the default height cap of Full and `drawing` the least height the
// drawing row keeps.
export const SHEET_SIZES = {
  fine: {bar: 32, ruler: 20, row: 28, lane: 16, header: 168, cell: 20, zoom: [10, 64], handle: 10, key: 6, compact: 80, full: 200, drawing: 160},
  coarse: {bar: 44, ruler: 28, row: 44, lane: 28, header: 200, cell: 32, zoom: [20, 96], handle: 28, key: 16, compact: 116, full: 240, drawing: 200},
};
export const MIN_FULL_HEIGHT = 120;
// The middle this many px of every cell belong to the cell: the exposure
// handle's hit area, centred on the run's right edge, narrows on narrow
// cells so that it never reaches them (6.2).
export const CELL_MIDDLE = 4;
// The user's choice of Compact ('true') or Full ('false'); without one the
// mode follows the screen (defaultCompact).
export const COMPACT_KEY = 'studio-anim-dopesheet-compact';
// Ripple (6.2): 'false' when the user turned it off; on by default.
export const RIPPLE_KEY = 'studio-anim-ripple';
// A long press holds still this long, within HOLD_SLOP px.
export const TOUCH_HOLD_MS = 350;
export const HOLD_SLOP = 10;
export const DOUBLE_TAP_MS = 300;
// Multi-finger taps (6.11): every finger lands within TAP_LAND_MS and lifts
// within TAP_LIFT_MS of the first one, none moving more than HOLD_SLOP px.
const TAP_LAND_MS = 150, TAP_LIFT_MS = 300;
const ZOOM_STEP = 1.25;
// The longest side of a thumbnail's backing canvas; larger drawings are
// scaled down when the thumbnail is drawn.
const THUMB_PIXELS = 96;
// Up to this many bytes of drawings in an edge, every rebuild compares each
// thumbnail with a checksum of its drawing's pixels.
const THUMB_CHECK_BYTES = 8 << 20;
const KINDS = {drawing: ['pen', 'Drawing layer'], clip: ['film-strip', 'Clip layer'], live: ['play', 'Live layer'], copy: ['copy', 'Copy layer']};

const text = value => String(value).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const media = query => Boolean(globalThis.matchMedia?.(query).matches);
const now = () => globalThis.performance?.now() ?? Date.now();

export const coarsePointer = () => media('(pointer: coarse)');
export const sheetSizes = () => SHEET_SIZES[coarsePointer() ? 'coarse' : 'fine'];
// Compact for a coarse pointer in landscape on a screen under 900 px tall
// (an iPad on its side), Full otherwise (6.1).
export const defaultCompact = () => coarsePointer() && media('(orientation: landscape)') && (globalThis.innerHeight ?? Infinity) < 900;

const layerName = layerLabel;
// A guide's pen is dashed (anim-view.css).
function kindIcon(layer) {
  const guide = layer.kind === 'drawing' && layer.guide, [name, label] = guide ? ['pen', 'Guide layer'] : KINDS[layer.kind] ?? KINDS.drawing;
  return `<span class="anim-kind${guide ? ' guide' : ''}" role="img" aria-label="${label}" title="${label}">${icon(name)}</span>`;
}

// `editable()` says whether the document may change now; `playing()` whether
// the edge plays (thumbnails then skip their checksum); `pinned()` gives the
// set of pinned drawing ids. `onMenu({x, y})` opens the cel menu at a client
// point, `onLayerMenu({x, y, layer})` the layer menu of a layer and
// `onKeyMenu({x, y, layer, step})` the key menu of a layer's keys at a step, `onStop()`
// stops playback, `onChange()` reports a change the bar shows (zoom, mode,
// Range, Ripple) and `onError(error)` an edit the document refused.
export function createDopeSheet({parent, session, storage = null, editable = () => true, playing = () => false, pinned = () => new Set(),
  onMenu = () => {}, onLayerMenu = () => {}, onKeyMenu = () => {}, onStop = () => {}, onChange = () => {}, onError = () => {}}) {
  parent.innerHTML = `<div class="anim-sheet" data-sheet tabindex="0" role="application" aria-roledescription="dope sheet" hidden
    aria-label="Dope sheet. Arrow keys select steps and layers, Shift extends the selection, Alt with an arrow moves the selected steps, Delete removes them, Enter opens the cel menu."><div class="anim-sheet-grid" data-sheet-grid></div></div>`;
  const sheet = parent.querySelector('[data-sheet]'), grid = parent.querySelector('[data-sheet-grid]');

  // The cell width the user zoomed to, or null for the size of 6.1.
  let zoom = null;
  // The stored choice of Compact or Full, or null; and the mode shown last.
  let compactChoice = null, shownCompact = null;
  try { const stored = storage?.getItem(COMPACT_KEY);if (stored === 'true' || stored === 'false') compactChoice = stored === 'true'; } catch {}
  // Range: a tap extends the selection from its anchor, as Shift does.
  let rangeMode = false;
  // Ripple (6.2): the exposure handle and picked-up cels insert and delete
  // steps when on, and overwrite and empty cels within the rows when off.
  let ripple = true;
  try { ripple = storage?.getItem(RIPPLE_KEY) !== 'false'; } catch {}
  // The selection: two corners of a block of rows × steps, {edge, anchor:
  // {layer, step}, focus: {layer, step}}. The active layer is the session's;
  // `quiet` is set while the sheet changes the session's layer and step
  // itself, so their events wait for the one render that follows.
  let selection = null, quiet = false;
  // The press in progress (one pointer), the multi-finger gesture, the last
  // tap (for double taps) and the touches down, by pointer id.
  let gesture = null, multi = null, lastTap = null;
  const touches = new Map();
  // Pencil contact anywhere on the page: the Pencils down and the time until
  // which a finger counts as a palm.
  const pens = new Set();
  let penUntil = 0;
  // `version` counts document changes; the rows are worked out again when it
  // or what they show changes, and only the marks move on other events.
  // `drawn` holds the markup in the grid, {skeleton, lanes}, so that an edit
  // which changes no cels (a stroke) leaves the rows' elements alone and a
  // cel edit replaces only the lanes it changed.
  let version = 0, built = null, drawn = null, followed = null, uses = null, listening = false;
  // Thumbnails by drawing id, {data, sum, canvas}: a backing canvas that the
  // canvas of each run showing the drawing copies (`copied` maps a run's
  // canvas to the entry it copied). Redrawn when the pixel array is replaced
  // (undo, redo, reload), when an edit lists the drawing or, unless the edge
  // is very large or playing, when its checksum differs.
  const thumbs = new Map(), dirty = new Set(), copied = new WeakMap();

  const doc = () => session.doc;
  const frame = () => session.frame;
  const edge = () => frame() && edgeById(doc(), frame().edge);
  const graph = () => edge() && graphOfEdge(doc(), edge().id);
  const compact = () => compactChoice ?? defaultCompact();
  const cellSize = () => { const [low, high] = sheetSizes().zoom;return clamp(zoom ?? sheetSizes().cell, low, high); };
  // The exposure handle's hit width: 10 / 28 px, less on cells under 14 / 32 px.
  const handleWidth = () => Math.min(sheetSizes().handle, cellSize() - CELL_MIDDLE);
  // Rows, top layer first; Compact shows only the active layer's.
  const layers = () => [...(graph()?.layers ?? [])].reverse();
  const rows = () => compact() ? [activeLayer()].filter(Boolean) : layers();
  // The session's active layer (6.4), which is the graph's default layer
  // until one is chosen.
  function activeLayer() {
    const g = graph();
    if (!g) return null;
    return layerById(g, session.layer) ?? layerById(g, defaultLayerId(g)) ?? layers()[0] ?? null;
  }
  const activeId = () => activeLayer()?.id ?? null;
  const graphId = () => graphIdOf(doc(), graph());

  // Selection -------------------------------------------------------------------------

  function collapse() {
    const f = frame(), layer = activeId();
    selection = layer === null ? null : {edge: f.edge, anchor: {layer, step: f.index}, focus: {layer, step: f.index}};
  }
  // The selection always holds the current step and the active layer: when
  // either changes elsewhere (the step buttons, playback leaving a range,
  // undo, the layer select), it collapses to that cell.
  function normalize() {
    const f = frame(), ids = layers().map(layer => layer.id);
    if (!selection || selection.edge !== f.edge || !ids.includes(selection.anchor.layer) || !ids.includes(selection.focus.layer)) { collapse();return; }
    for (const corner of [selection.anchor, selection.focus]) corner.step = Math.min(corner.step, f.count - 1);
    const box = bounds();
    if (f.index < box.start || f.index > box.end || !box.layers.includes(activeId())) collapse();
  }
  // The selection as the layers it covers, top first, and its steps.
  function bounds() {
    if (!selection) return {layers: [], start: 0, end: 0};
    const ids = layers().map(layer => layer.id), a = ids.indexOf(selection.anchor.layer), b = ids.indexOf(selection.focus.layer);
    return {layers: ids.slice(Math.min(a, b), Math.max(a, b) + 1), start: Math.min(selection.anchor.step, selection.focus.step),
      end: Math.max(selection.anchor.step, selection.focus.step)};
  }
  const inSelection = place => { const box = bounds();return box.layers.includes(place.layer) && place.step >= box.start && place.step <= box.end; };
  const isGroup = () => { const box = bounds();return box.layers.length > 1 || box.end > box.start; };
  // The run the exposure handle belongs to: the selection lies in one run of
  // one drawing row.
  function selectedRun() {
    const box = bounds(), layer = box.layers.length === 1 ? layerById(graph(), box.layers[0]) : null;
    if (layer?.kind !== 'drawing') return null;
    const run = runAt(doc(), edge().id, box.start, {layer: layer.id});
    return run.id !== null && box.end <= run.end ? {...run, layer: layer.id} : null;
  }
  // The run whose exposure handle a press lands on, or null. The handle's
  // hit area is worked out here rather than taken from the element under
  // the press, so a press on the middle of a cell is always the cell's.
  function handleAt(event) {
    const run = editable() ? selectedRun() : null;
    if (!run || !rows().some(layer => layer.id === run.layer) || locate(event).layer !== run.layer) return null;
    const x = event.clientX - sheet.getBoundingClientRect().left - sheetSizes().header + sheet.scrollLeft;
    return Math.abs(x - (run.end + 1) * cellSize()) <= handleWidth() / 2 ? run : null;
  }
  function runAround(layerId, step) {
    return layerById(graph(), layerId)?.kind === 'drawing' ? runAt(doc(), edge().id, step, {layer: layerId}) : {start: step, end: step, id: null};
  }

  // Makes `step` current. A new step sends a frame event, which renders;
  // otherwise the marks are drawn here.
  function setCurrent(step) {
    const f = frame();
    if (f && step !== f.index) session.selectFrame(step);
    else render();
  }
  // Makes `layer` active and `step` current, then renders once with the
  // selection as it was set before.
  function place(layer, step) {
    quiet = true;
    try {
      if (layer !== null && layer !== session.layer) session.selectLayer(layer);
      if (frame() && step !== frame().index) session.selectFrame(step);
    } finally { quiet = false; }
    render();
  }
  // A press on a cell: the layer becomes active and the step current. With
  // `extend` (Range or Shift) the selection grows from its anchor instead.
  function selectCell(layer, step, {extend = false} = {}) {
    normalize();
    const cell = {layer, step};
    selection = extend && selection ? {...selection, focus: cell} : {edge: frame().edge, anchor: {...cell}, focus: cell};
    place(layer, step);
  }
  function selectRun(cell) {
    const run = runAround(cell.layer, cell.step);
    selection = {edge: frame().edge, anchor: {layer: cell.layer, step: run.start}, focus: {layer: cell.layer, step: run.end}};
    place(cell.layer, cell.step);
  }
  // With `keep` the selection stays (a layer menu opened on a selected row,
  // for Make subgraph of the selected layers).
  function activate(layer, {keep = false} = {}) {
    if (!layerById(graph(), layer)) return;
    quiet = true;
    try { session.selectLayer(layer); } finally { quiet = false; }
    if (!keep) collapse();
    render();onChange();
  }
  // Records an edit `make()` returns (anim-cels.js) as one undo step, and
  // selects the steps it reports on the rows selected before. `current`
  // names the step to make current; by default the current step stays when
  // the result holds it and moves to the result's first step otherwise.
  function record(make, {current} = {}) {
    const f = frame();
    if (!f || !editable()) return undefined;
    onStop();
    // An edit that copies pixels reads them while it is planned.
    session.settle();
    const corners = selection && {anchor: selection.anchor.layer, focus: selection.focus.layer};
    let result;
    try {
      const edit = make();
      result = session.edit(edit.change, edit);
    } catch (error) {
      onError(error);
      return undefined;
    }
    if (result && Number.isInteger(result.start) && corners && frame()?.edge === f.edge) {
      selection = {edge: f.edge, anchor: {layer: corners.anchor, step: result.start}, focus: {layer: corners.focus, step: result.end ?? result.start}};
      const index = frame().index;
      setCurrent(current ?? (index >= result.start && index <= (result.end ?? result.start) ? index : result.start));
    }
    return result;
  }
  // The exposure handle (6.2): k steps more or fewer for the run. With
  // Ripple the edge gains or loses steps; without it the cels after the run
  // are overwritten, or the run's last cels emptied.
  const resize = (run, k) => record(() => holdBy(doc(), edge().id, run.start, k, {layer: run.layer, ripple}));
  // Picked-up cels with Ripple on move whole steps; without it they move
  // within their rows. The current step moves along.
  function moveTo(at) {
    const box = bounds(), offset = frame().index - box.start;
    const rows = box.layers.filter(id => layerById(graph(), id)?.kind === 'drawing');
    return record(() => ripple ? moveSteps(doc(), edge().id, box.start, box.end, at) : moveCels(doc(), edge().id, box.start, box.end, at, {layers: rows}),
      {current: at + offset});
  }
  // Where picked-up cels go when dropped on `step`. With Ripple they go
  // before it when it lies before them and after it otherwise: `at` counts
  // in the edge without them and `gap` is the step the drop line stands
  // before. Without Ripple the block lands where the pointer holds the step
  // it was picked up by (`grab` steps into it), within the edge: `at` is its
  // first step and `gap` null. null where nothing would move.
  function dropAt(step, grab = 0) {
    const box = bounds(), count = box.end - box.start + 1;
    if (!ripple) {
      const at = clamp(step - grab, 0, edge().steps - count);
      return at === box.start ? null : {at, gap: null};
    }
    if (step >= box.start && step <= box.end) return null;
    return step < box.start ? {at: step, gap: step} : {at: step - count + 1, gap: step + 1};
  }
  const removeSelected = () => { const box = bounds();return record(() => deleteSteps(doc(), edge().id, box.start, box.end)); };
  const nudge = by => {
    const box = bounds(), at = box.start + by;
    if (at < 0 || box.end + by >= edge().steps) return undefined;
    return moveTo(at);
  };

  // Zoom ----------------------------------------------------------------------------------

  function setCell(px) {
    const [low, high] = sheetSizes().zoom;
    zoom = clamp(px, low, high);
    sheet.style.setProperty('--cell', cellSize() + 'px');
    sheet.style.setProperty('--handle', handleWidth() + 'px');
  }
  // One step of the zoom buttons, keeping the current step in view.
  function zoomBy(direction) {
    setCell(cellSize() * (direction > 0 ? ZOOM_STEP : 1 / ZOOM_STEP));
    followed = null;
    render();onChange();
  }

  // Rendering ---------------------------------------------------------------------------

  function render() {
    const e = edge();
    sheet.hidden = !e;
    shownCompact = e ? compact() : null;
    if (!e) { if (built !== null) { grid.replaceChildren();built = null;drawn = null; }return; }
    normalize();
    const s = sheetSizes(), shown = rows();
    for (const [name, value] of [['cell', cellSize()], ['row', s.row], ['ruler', s.ruler], ['header', s.header], ['handle', handleWidth()], ['key', s.key]]) sheet.style.setProperty('--' + name, value + 'px');
    sheet.style.setProperty('--steps', String(e.steps));
    const pins = pinned(), mode = compact(), views = shown.map(layer => { const view = session.layerView(layer.id, graphId());return `${layer.id}${view.shown ? '' : 'h'}${view.locked ? 'l' : ''}`; });
    // Live rows follow the parameter sliders (6.8).
    const live = shown.some(layer => layer.kind === 'live') ? JSON.stringify(Object.entries(session.graphParameters?.(graphId()) ?? {})) : '';
    const key = [version, e.id, e.steps, mode, views.join(','), mode ? activeId() : '', [...pins].join(','), live].join('|');
    if (key !== built) { build(e, shown, pins, mode);built = key; }
    mark();
    follow();
  }
  function build(e, shown, pins, mode) {
    const d = doc(), g = graph();
    if (uses?.version !== version || uses.doc !== d) uses = {version, doc: d, map: drawingUses(d)};
    const numbers = [1];
    for (let n = 5; n <= e.steps; n += 5) numbers.push(n);
    const ruler = `<div class="anim-sheet-ruler" data-sheet-ruler aria-hidden="true">${numbers.map(n => `<span style="--s:${n - 1}">${n}</span>`).join('')}</div>`;
    const select = `<select data-layer-select aria-label="Active layer">${layers().map(layer => `<option value="${layer.id}" ${layer.id === activeId() ? 'selected' : ''}>${text(layerName(g, layer))}</option>`).join('')}</select>`;
    const lines = shown.map((layer, index) => {
      const name = text(layerName(g, layer)), hiddenHere = Boolean(contentOf(e, layer.id)?.hidden);
      const head = mode ? `${select}${menuButton(name)}` : `${grip(layer, name)}<button type="button" class="anim-layer-name" data-layer-name
        title="${name}${hiddenHere ? ', hidden on this edge' : ''}: a tap makes it active, and on the active layer opens the layer menu (so does a long press); drag to move the layer up or down">${name}</button>${toggles(layer, name)}`;
      return `<div class="anim-sheet-header${hiddenHere ? ' hidden-here' : ''}" data-sheet-header data-layer="${layer.id}" style="grid-row:${index + 2}">${head}</div>
        <div class="anim-sheet-lane${hiddenHere ? ' hidden-here' : ''}" data-sheet-lane data-layer="${layer.id}" style="grid-row:${index + 2}"></div>`;
    }).join('');
    const skeleton = `<div class="anim-sheet-corner"></div>${ruler}${lines}
      <div class="anim-sheet-playhead" data-sheet-playhead></div>
      <div class="anim-sheet-selection" data-selection-box></div>
      <div class="anim-sheet-preview" data-sheet-preview hidden></div>
      <div class="anim-sheet-drop" data-sheet-drop hidden></div>
      <div class="anim-sheet-row-drop" data-sheet-row-drop hidden></div>
      <div class="anim-sheet-handle" data-exposure-handle hidden title="Drag to show this drawing for more or fewer steps"></div>`;
    if (drawn?.skeleton !== skeleton) { grid.innerHTML = skeleton;drawn = {skeleton, lanes: []}; }
    const lanes = grid.querySelectorAll('[data-sheet-lane]');
    const live = shown.some(layer => layer.kind === 'live') ? liveRows(d, graphId(), e.id, session.graphParameters?.(graphId()) ?? {}) : null;
    shown.forEach((layer, index) => {
      const html = (layer.kind === 'drawing' ? blocks(d, e, layer, pins) : layer.kind === 'clip' ? clipBars(d, e, layer)
        : layer.kind === 'live' ? liveBars(live.get(layer.id) ?? []) : '') + keys(e, layer);
      if (drawn.lanes[index] !== html) { lanes[index].innerHTML = html;drawn.lanes[index] = html; }
    });
    fillThumbs(e);
  }
  // The kind icon. The whole header is the reorder grip: a mouse or the
  // Pencil drags it, a finger holds it first, as fingers scroll the sheet.
  const grip = (layer, name) => `<span class="anim-layer-grip" data-layer-grip title="Drag to move ${name} up or down (a finger holds it first)">${kindIcon(layer)}</span>`;
  // The eye and the lock are view state (6.2), never saved.
  function toggles(layer, name) {
    const view = session.layerView(layer.id, graphId());
    return `<button type="button" class="anim-icon-button anim-layer-toggle" data-layer-eye aria-pressed="${!view.shown}" aria-label="Hide ${name} on the stage"
        title="${view.shown ? `Hide ${name} on the stage while you draw; the animation is unchanged` : `${name} is hidden on the stage; tap to show it`}">${icon(view.shown ? 'eye' : 'eye-slash')}</button>
      <button type="button" class="anim-icon-button anim-layer-toggle" data-layer-lock aria-pressed="${view.locked}" aria-label="Lock ${name}"
        title="${view.locked ? `${name} is locked; tap to paint on it again` : `Lock ${name}, so nothing paints on it`}">${icon(view.locked ? 'lock-simple' : 'lock-simple-open')}</button>`;
  }
  const menuButton = name => `<button type="button" class="anim-icon-button" data-layer-menu aria-haspopup="true" aria-label="Layer menu of ${name}" title="Layer menu: name, eye and lock, guide, hide on this edge, order, duplicate, delete">${icon('dots-three-vertical')}</button>`;
  // Gives every run's thumbnail slot its own canvas, a copy of the backing
  // canvas of what the stage shows at the run's first step (the composite of
  // the layers whose eye is on, from the session's cache, so unchanged steps
  // cost a lookup), and copies it again where that was redrawn since.
  function fillThumbs(e) {
    const d = doc(), entries = new Map();
    for (const slot of grid.querySelectorAll('[data-thumb]')) {
      const step = Number(slot.dataset.step), shown = stepSurface(e, step);
      const key = shown ?? Number(slot.dataset.thumb);
      if (!entries.has(key)) entries.set(key, shown ? compositeThumb(shown, d) : thumbEntry(key, !playing() && e.steps * (d.width * d.height * 4) <= THUMB_CHECK_BYTES));
      const entry = entries.get(key), canvas = slot.firstElementChild ?? slot.appendChild(document.createElement('canvas'));
      if (copied.get(canvas) === entry) continue;
      canvas.width = entry.canvas.width;canvas.height = entry.canvas.height;
      try { canvas.getContext?.('2d')?.drawImage(entry.canvas, 0, 0); } catch {}
      copied.set(canvas, entry);
    }
  }
  // A run is a block: a thumbnail and the drawing number when it is two
  // cells wide or more, the number alone otherwise. The number is underlined
  // when the drawing is shown elsewhere too (celRuns' `shared`).
  function blocks(d, e, layer, pins) {
    return celRuns(d, e.id, {layer: layer.id, uses: uses.map}).map(run => {
      const count = run.end - run.start + 1, place = `style="--s:${run.start};--n:${count}" data-run data-start="${run.start}" data-end="${run.end}"`;
      const steps = count === 1 ? `step ${run.start + 1}` : `steps ${run.start + 1} to ${run.end + 1}`;
      if (run.id === null) return `<div class="anim-run empty" ${place} title="Empty, ${steps}"></div>`;
      const pin = pins.has(run.id);
      const title = `Drawing ${run.number}, ${steps}${run.shared ? `, also shown at ${run.places} other place${run.places === 1 ? '' : 's'}` : ''}${pin ? ', pinned' : ''}`;
      const thumb = count >= 2 ? `<span class="anim-run-thumb anim-checker" data-thumb="${run.id}" data-step="${run.start}" style="aspect-ratio:${d.width} / ${d.height}"></span>` : '';
      return `<div class="anim-run${run.shared ? ' shared' : ''}${pin ? ' pinned' : ''}" ${place} data-id="${run.id}" title="${title}">${thumb}<span class="anim-run-number">${run.number}</span></div>`;
    }).join('');
  }
  // A clip's row (6.6): a bar over each stretch of steps it plays, named
  // after the edge of its subgraph, with a tick where that edge starts again.
  function clipBars(d, e, layer) {
    const entry = contentOf(e, layer.id), child = graphById(d, layer.graph), played = child?.edges.find(other => other.id === entry?.edge);
    if (!entry || !played) return '';
    const timing = clipTimingLabel(CLIP_MODES.includes(entry.generator?.mode) ? entry.generator : null);
    const label = text(`${child.name} › ${clipEdgeLabel(child, played)}${timing ? ` · ${timing}` : ''}`), bars = [];
    entry.cels.forEach((cel, step) => {
      if (cel === null) return;
      const last = bars.at(-1);
      if (last && last.end === step - 1) last.end = step;else bars.push({start: step, end: step});
    });
    return bars.map(({start, end}) => {
      const ticks = entry.cels.slice(start + 1, end + 1).flatMap((cel, index) => cel === 0 ? [`<i class="anim-clip-tick" style="--t:${index + 1}"></i>`] : []).join('');
      return `<div class="anim-run anim-clip-run" style="--s:${start};--n:${end - start + 1}" data-clip-run title="Plays ${label}, ${start === end ? `step ${start + 1}` : `steps ${start + 1} to ${end + 1}`}. Enter it from the layer menu to draw in it">${icon('film-strip')}<span class="anim-run-number">${label}</span>${ticks}</div>`;
    }).join('');
  }
  // A live layer's row (6.7): a bar over each stretch of steps over which
  // its subgraph plays one edge, as simulateEdge shows it (as if the
  // subgraph started with this edge), with a tick where that edge starts
  // again. State keys show as diamonds; they hold until the next one.
  function liveBars(runs) {
    return runs.map(({start, end, label, ticks}) => {
      const steps = start === end ? `step ${start + 1}` : `steps ${start + 1} to ${end + 1}`;
      return `<div class="anim-run anim-clip-run anim-live-run" style="--s:${start};--n:${end - start + 1}" data-live-run title="${text(`${label}, ${steps}. ${LIVE_STATUS} Play graph shows how it really plays.`)}">${icon('play')}<span class="anim-run-number">${text(label)}</span>${
        ticks.map(t => `<i class="anim-clip-tick" style="--t:${t}"></i>`).join('')}</div>`;
    }).join('');
  }
  // A diamond on each cel where the layer has a key on this edge, naming the
  // properties keyed there.
  function keys(e, layer) {
    const steps = new Map();
    for (const [property, track] of Object.entries(contentOf(e, layer.id)?.tracks ?? {})) {
      for (const key of track) steps.set(key.t, [...steps.get(key.t) ?? [], PROPERTY_NAMES[property] ?? property]);
    }
    return [...steps].sort((a, b) => a[0] - b[0]).map(([t, names]) =>
      `<span class="anim-sheet-key" data-sheet-key data-step="${t}" style="--s:${t}" title="Key at step ${t + 1}: ${text(names.join(', '))}. Tap for the key menu; drag to move it (a finger holds it first)"></span>`).join('');
  }
  // The marks over the rows: the current step, the selection, the outlines
  // of the selected run's drawing elsewhere, the exposure handle, and what a
  // drag of the handle or of picked-up cels would do.
  function mark() {
    const f = frame(), shown = rows().map(layer => layer.id), box = bounds(), $ = selector => grid.querySelector(selector);
    const set = (element, values) => { for (const [name, value] of Object.entries(values)) element.style.setProperty('--' + name, String(value)); };
    set($('[data-sheet-playhead]'), {s: f.index});
    const visible = box.layers.filter(id => shown.includes(id)), selected = $('[data-selection-box]');
    selected.hidden = !visible.length;
    set(selected, {s: box.start, n: box.end - box.start + 1, r: shown.indexOf(visible[0]), rn: visible.length});
    const run = selectedRun(), g = gesture;
    for (const block of grid.querySelectorAll('[data-run]')) {
      const lane = block.parentElement.dataset.layer;
      block.classList.toggle('outlined', Boolean(run) && block.dataset.id === String(run.id) && !(lane === String(run.layer) && Number(block.dataset.start) === run.start));
    }
    const handle = $('[data-exposure-handle]'), k = g?.kind === 'handle' ? g.k : 0;
    handle.hidden = !run || !editable() || !shown.includes(run.layer) || g?.mode === 'pick';
    if (run) set(handle, {e: run.end + 1 + k, r: shown.indexOf(run.layer)});
    const preview = $('[data-sheet-preview]');
    preview.hidden = !k;
    if (k) set(preview, {s: run.start, n: run.end - run.start + 1 + k, r: shown.indexOf(run.layer), rn: 1});
    // A drop with Ripple shows a line before the step it goes in at; one
    // without shows where the block lands, over the rows it covers.
    const drop = $('[data-sheet-drop]'), target = g?.mode === 'pick' ? g.drop : null;
    drop.hidden = !target || target.gap === null;
    if (target && target.gap !== null) set(drop, {s: target.gap});
    if (target && target.gap === null) {
      const rows = box.layers.filter(id => shown.includes(id));
      preview.hidden = false;
      set(preview, {s: target.at, n: box.end - box.start + 1, r: shown.indexOf(rows[0]), rn: rows.length});
    } else if (!k) set(preview, {rn: 1});
    // A dragged grip shows the gap between rows the layer would move to.
    const rowDrop = $('[data-sheet-row-drop]'), gap = g?.mode === 'reorder' ? g.gap : null;
    rowDrop.hidden = gap === null || gap === undefined;
    if (!rowDrop.hidden) set(rowDrop, {r: gap});
    const current = activeId();
    for (const header of grid.querySelectorAll('[data-sheet-header]')) {
      const on = header.dataset.layer === String(current);
      header.classList.toggle('active', on);
      if (on) header.setAttribute('aria-current', 'true');else header.removeAttribute('aria-current');
      header.classList.toggle('moving', g?.mode === 'reorder' && header.dataset.layer === String(g.layer));
    }
    sheet.classList.toggle('held', Boolean(g?.held));
  }
  // Keeps the current step and the active row in view when they change, but
  // not while a finger scrolls.
  function follow() {
    const f = frame(), active = activeId(), key = `${f.edge}:${f.index}:${active}`;
    if (followed === key) return;
    if (followed?.split(':')[0] !== String(f.edge)) { sheet.scrollLeft = 0;sheet.scrollTop = 0; }
    followed = key;
    if (multi || gesture?.mode === 'scroll') return;
    const s = sheetSizes(), cell = cellSize(), width = sheet.clientWidth - s.header, height = sheet.clientHeight - s.ruler;
    if (width > 0) {
      const left = f.index * cell;
      if (left < sheet.scrollLeft) sheet.scrollLeft = left;
      else if (left + cell > sheet.scrollLeft + width) sheet.scrollLeft = left + cell - width;
    }
    const row = rows().findIndex(layer => layer.id === active);
    if (height > 0 && row >= 0) {
      const top = row * s.row;
      if (top < sheet.scrollTop) sheet.scrollTop = top;
      else if (top + s.row > sheet.scrollTop + height) sheet.scrollTop = top + s.row - height;
    }
  }

  // The composite a thumbnail shows at a step: every layer whose eye is on,
  // guides at half strength, without the light table; null when the session
  // gives none (a single drawing then shows alone).
  function stepSurface(e, step) {
    if (!Number.isInteger(step) || !session.composite || (graph()?.layers.length ?? 1) < 2) return null;
    const hidden = layers().filter(layer => !session.layerView(layer.id, graphId()).shown).map(layer => layer.id);
    return session.composite({edge: e.id, step, view: {active: null, others: 'shown', guides: true, hidden}}) ?? null;
  }
  // The backing canvas of a composite's thumbnail, kept while the cache
  // gives the same surface (it never changes a surface it gave).
  const composed = new WeakMap();
  function compositeThumb(shown, d) {
    let entry = composed.get(shown);
    if (!entry) {
      const scale = Math.min(1, THUMB_PIXELS / Math.max(d.width, d.height)), canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(d.width * scale));canvas.height = Math.max(1, Math.round(d.height * scale));
      entry = {canvas};
      if (drawThumb(canvas, d, shown.data)) composed.set(shown, entry);
    }
    return entry;
  }
  // The backing canvas of a drawing's thumbnail, redrawn when it is stale.
  function thumbEntry(id, check) {
    const d = doc(), data = d.pixels.get(id);
    let entry = thumbs.get(id);
    const scale = Math.min(1, THUMB_PIXELS / Math.max(d.width, d.height));
    const w = Math.max(1, Math.round(d.width * scale)), h = Math.max(1, Math.round(d.height * scale));
    const sum = check && data ? checksum(data) : null;
    if (!entry || entry.data !== data || dirty.has(id) || (sum !== null && entry.sum !== sum) || entry.canvas.width !== w || entry.canvas.height !== h) {
      const canvas = entry?.canvas ?? document.createElement('canvas');
      canvas.width = w;canvas.height = h;
      // A thumbnail that could not be drawn stays marked, so the next
      // rebuild tries again instead of keeping the old picture.
      const ok = drawThumb(canvas, d, data);
      entry = {data: ok ? data : null, sum: data ? sum ?? checksum(data) : null, canvas};
      thumbs.set(id, entry);
      if (ok) dirty.delete(id);
    }
    return entry;
  }
  // Returns false when the browser gave no drawing context or drawing failed.
  function drawThumb(canvas, d, data) {
    try {
      const ctx = canvas.getContext?.('2d');
      if (!data) return true;
      if (!ctx) return false;
      // Scaled straight into the thumbnail, with no copy between canvases.
      const image = ctx.createImageData(canvas.width, canvas.height);
      const rgba = toRGBA(surface(d.format, d.width, d.height, data));
      if (canvas.width === d.width && canvas.height === d.height) image.data.set(rgba);
      else shrinkRGBA(rgba, d.width, d.height, canvas.width, canvas.height, image.data);
      ctx.putImageData(image, 0, 0);
      return true;
    } catch {
      return false;
    }
  }

  // Input (6.2) ---------------------------------------------------------------------------

  // The cell under a client point. The header column and the ruler take
  // their 6.1 sizes, as the grid lays them out from the same numbers.
  function locate(event) {
    const s = sheetSizes(), box = sheet.getBoundingClientRect(), shown = rows();
    const x = event.clientX - box.left - s.header + sheet.scrollLeft, y = event.clientY - box.top - s.ruler + sheet.scrollTop;
    const row = clamp(Math.floor(y / s.row), 0, Math.max(0, shown.length - 1));
    return {step: clamp(Math.floor(x / cellSize()), 0, edge().steps - 1), layer: shown[row]?.id ?? null};
  }
  // The cel menu opens above the row under the pointer, so it leaves the cells in view.
  function openMenu(event, open = onMenu, extra = {}) {
    const s = sheetSizes(), box = sheet.getBoundingClientRect(), shown = rows(), row = shown.findIndex(layer => layer.id === locate(event).layer);
    open({x: event.clientX, y: Math.min(event.clientY, box.top + s.ruler + Math.max(0, row) * s.row - sheet.scrollTop), ...extra});
  }
  // A tap on a key's diamond selects its cel and opens the key menu there.
  function keyMenu(g, event) {
    const layer = g.place.layer, step = clamp(g.key, 0, edge().steps - 1);
    onStop();
    selectCell(layer, step);
    openMenu(event, onKeyMenu, {layer, step});
  }
  function listen() {
    if (listening) return;
    listening = true;
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  }
  function unlisten() {
    if (!listening || gesture || multi || touches.size) return;
    listening = false;
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', up);
    document.removeEventListener('pointercancel', up);
  }

  function down(event) {
    // The eye, the lock and the layer menu's button act on their click.
    if (!edge() || event.target.closest?.('select,input,button:not([data-layer-name])')) return;
    const touch = event.pointerType === 'touch';
    if (touch) {
      if (pens.size || Date.now() < penUntil || (gesture && !gesture.touch)) { event.preventDefault();return; }
      touches.set(event.pointerId, {x0: event.clientX, y0: event.clientY, x: event.clientX, y: event.clientY, t0: now()});
      listen();
      if (touches.size > 1 || multi) { startMulti();return; }
    } else if (event.button !== 0 || multi) return;
    const target = event.target;
    let next = null;
    if (target.closest?.('[data-sheet-ruler]')) next = {kind: 'scrub'};
    else if (target.closest?.('[data-sheet-header]')) {
      const layer = Number(target.closest('[data-sheet-header]').dataset.layer);
      next = {kind: 'header', layer, wasActive: layer === activeId(), onName: Boolean(target.closest('[data-layer-name]'))};
    }
    else if (target.closest?.('[data-exposure-handle],[data-sheet-lane]')) {
      const run = handleAt(event), key = target.closest?.('[data-sheet-key]');
      next = key ? {kind: 'cell', key: Number(key.dataset.step)} : run ? {kind: 'handle', run, k: 0} : {kind: 'cell'};
    }
    if (!next) { unlisten();return; }
    event.preventDefault();
    // Keys work from here on; a press is no reason to show the focus ring.
    if (!touch) sheet.focus?.({preventScroll: true, focusVisible: false});
    gesture = {...next, pointerId: event.pointerId, touch, x0: event.clientX, y0: event.clientY, left: sheet.scrollLeft, top: sheet.scrollTop,
      held: false, mode: null, place: locate(event), timer: null};
    listen();
    if (gesture.kind === 'scrub') { onStop();setCurrent(gesture.place.step); }
    else if (gesture.kind === 'handle') onStop();
    else if (gesture.kind === 'header') {
      const g = gesture;
      g.timer = setTimeout(() => { if (gesture === g && !g.mode) { g.held = true;onStop();mark(); } }, TOUCH_HOLD_MS);
      if (!touch) activate(g.layer, {keep: keepsSelection(g)});
    }
    else if (gesture.kind === 'cell') startCell(event);
  }
  // A mouse or Pencil press selects at once; a finger selects when it lifts
  // without having scrolled. A press inside a selection of several cells
  // keeps it until the release, so a long press can pick all of it up.
  function startCell(event) {
    const g = gesture;
    if (g.place.layer === null) { gesture = null;unlisten();return; }
    g.timer = setTimeout(() => hold(g), TOUCH_HOLD_MS);
    if (g.touch) return;
    onStop();
    const extend = event.shiftKey || rangeMode;
    if (!extend && inSelection(g.place) && isGroup()) g.deferred = true;
    else selectCell(g.place.layer, g.place.step, {extend});
  }
  // A long press: a release now opens the cel menu, a drag picks the
  // selected cels up.
  function hold(g) {
    if (gesture !== g || g.mode) return;
    g.held = true;g.deferred = false;
    onStop();
    pressCell(g.place);
  }
  // The cell a long press or a right-click lands on. Outside the selection
  // it is selected; inside, the selection stays and the cell becomes the
  // current one, so the cel menu acts where the press was.
  function pressCell(cell) {
    if (!inSelection(cell)) { selectCell(cell.layer, cell.step);return; }
    place(cell.layer, cell.step);
  }
  function move(event) {
    const point = touches.get(event.pointerId);
    if (point) { point.x = event.clientX;point.y = event.clientY; }
    if (multi) { if (point) moveMulti();return; }
    const g = gesture;
    if (!g || event.pointerId !== g.pointerId) return;
    const dx = event.clientX - g.x0, dy = event.clientY - g.y0, far = Math.hypot(dx, dy) > HOLD_SLOP;
    if (g.kind === 'scrub') { setCurrent(locate(event).step);return; }
    if (g.kind === 'handle') {
      const k = clamp(Math.round(dx / cellSize()), g.run.start - g.run.end, MAX_EDGE_FRAMES - edge().steps);
      if (k !== g.k) { g.k = k;mark(); }
      return;
    }
    // A header is its layer's grip: a drag moves the layer up or down, at
    // once with a mouse or the Pencil, after a long press with a finger.
    if (g.kind === 'header' && (g.held || !g.touch) && editable() && !compact() && layers().length > 1) {
      if (!g.mode && far) { g.mode = 'reorder';clearTimeout(g.timer); }
      if (g.mode === 'reorder') { g.gap = rowGap(event);mark(); }
      return;
    }
    if (g.held) {
      // A long press on a key's diamond, then a drag, moves the key.
      if (!g.mode && far && g.key !== undefined && editable()) startKeyDrag(g);
      if (g.mode === 'key') { dragKey(g, event);return; }
      if (!g.mode && far && g.kind === 'cell' && editable()) { g.mode = 'pick';g.grab = clamp(g.place.step - bounds().start, 0, bounds().end - bounds().start); }
      // A long press on a header that then moves away opens nothing.
      if (!g.mode && far && g.kind !== 'cell') g.mode = 'away';
      if (g.mode === 'pick') { g.drop = dropAt(locate(event).step, g.grab);g.aimed ||= Boolean(g.drop);mark(); }
      return;
    }
    if (g.touch) {
      if (!g.mode && far) { g.mode = 'scroll';clearTimeout(g.timer); }
      if (g.mode === 'scroll') { sheet.scrollLeft = Math.max(0, g.left - dx);sheet.scrollTop = Math.max(0, g.top - dy); }
      return;
    }
    if (g.kind !== 'cell') return;
    const place = locate(event);
    // The mouse and the Pencil drag a key's diamond at once.
    if (g.key !== undefined && editable() && !g.mode && (far || place.step !== g.place.step)) startKeyDrag(g);
    if (g.mode === 'key') { dragKey(g, event);return; }
    if (!g.mode && (far || place.step !== g.place.step || place.layer !== g.place.layer)) {
      g.mode = 'select';clearTimeout(g.timer);
      if (g.deferred) { g.deferred = false;selectCell(g.place.layer, g.place.step); }
    }
    if (g.mode === 'select' && (place.step !== selection.focus.step || place.layer !== selection.focus.layer)) selectCell(place.layer, place.step, {extend: true});
  }
  function up(event) {
    if (touches.has(event.pointerId)) {
      touches.delete(event.pointerId);
      if (multi) { liftMulti(event.type === 'pointercancel');return; }
    }
    const g = gesture;
    if (!g || event.pointerId !== g.pointerId) { unlisten();return; }
    clearTimeout(g.timer);
    gesture = null;
    unlisten();
    // A cancelled key drag puts the diamond back.
    if (event.type === 'pointercancel') { if (g.mode === 'key') { g.delta = 0;dropKey(g); } else mark();return; }
    if (g.kind === 'handle') {
      // The handle's hit area reaches into the cells on either side of the
      // edge, so a press on it that neither moved nor changed the hold is a
      // tap on the cell under it.
      if (g.k) resize(g.run, g.k);
      else if (Math.hypot(event.clientX - g.x0, event.clientY - g.y0) <= HOLD_SLOP) tap({...g, place: locate(event), deferred: true}, event);
      else mark();
      return;
    }
    if (g.kind === 'header') { releaseHeader(g, event);return; }
    if (g.kind !== 'cell') { mark();return; }
    if (g.mode === 'key') { dropKey(g);return; }
    // A long press released over the picked-up cels, without having shown a
    // place to drop them, is a long press: the cel menu opens.
    if (g.mode === 'pick') { if (g.drop) moveTo(g.drop.at);else if (g.aimed) mark();else { mark();openMenu(event); }return; }
    if (g.held) { mark();openMenu(event);return; }
    if (g.mode) { mark();return; }
    if (g.key !== undefined) { keyMenu(g, event);return; }
    tap(g, event);
  }
  // Key drags (6.2): the keys a diamond stands for move by whole steps, as
  // far as the edge's ends and the neighbouring keys allow (keyMoveFor), and
  // the release makes the move one undo step.
  const diamondOf = g => grid.querySelector(`[data-sheet-lane][data-layer="${g.place.layer}"] [data-sheet-key][data-step="${g.key}"]`);
  function startKeyDrag(g) {
    clearTimeout(g.timer);
    g.selection = keysAtStep(doc(), edge().id, g.place.layer, g.key);
    g.mode = g.selection ? 'key' : 'away';g.delta = 0;
    if (g.selection) { onStop();diamondOf(g)?.classList.add('moving'); }
  }
  function dragKey(g, event) {
    const wanted = Math.round((event.clientX - g.x0 + sheet.scrollLeft - g.left) / cellSize());
    let delta = 0;
    try { delta = keyMoveFor(doc(), edge().id, g.place.layer, g.selection, wanted); } catch { delta = 0; }
    if (delta === g.delta) return;
    g.delta = delta;
    diamondOf(g)?.style.setProperty('--s', String(g.key + delta));
  }
  function dropKey(g) {
    const diamond = diamondOf(g);
    if (!g.delta) { diamond?.classList.remove('moving');diamond?.style.setProperty('--s', String(g.key));mark();return; }
    const layer = g.place.layer, to = g.key + g.delta;
    if (record(() => moveKeysBy(doc(), edge().id, layer, g.selection, g.delta)) !== undefined) selectCell(layer, to);
    else { diamond?.classList.remove('moving');diamond?.style.setProperty('--s', String(g.key)); }
    mark();
  }
  // The end of a press on a row's header (6.2): a tap or a click makes the
  // layer active, and one on the active layer's name opens its layer menu,
  // as a long press does; a drag moves the layer.
  function releaseHeader(g, event) {
    if (g.mode === 'reorder') { reorder(g.layer, g.gap);return; }
    if (g.mode) { mark();return; }
    if (g.held) { layerMenu(g.layer);return; }
    if (g.touch) activate(g.layer, {keep: keepsSelection(g)});
    if (g.wasActive && g.onName) layerMenu(g.layer);
    else mark();
  }
  // A press on the active row's header leaves a selection of several rows
  // that holds it, so the layer menu it opens can make a subgraph of them.
  const keepsSelection = g => g.wasActive && bounds().layers.length > 1 && bounds().layers.includes(g.layer);
  // The gap between rows nearest a client point, 0 above the top row.
  function rowGap(event) {
    const s = sheetSizes(), box = sheet.getBoundingClientRect(), y = event.clientY - box.top - s.ruler + sheet.scrollTop;
    return clamp(Math.round(y / s.row), 0, rows().length);
  }
  // Moves a layer to the gap `gap` between the rows, top first.
  function reorder(layer, gap) {
    const shown = rows(), from = shown.findIndex(row => row.id === layer), to = gap > from ? gap - 1 : gap;
    if (from < 0 || gap === null || gap === undefined || to === from) { mark();return; }
    onStop();
    try {
      const edit = moveLayer(doc(), graphId(), layer, shown.length - 1 - to);
      session.edit(edit.change, edit);
    } catch (error) { onError(error); }
    mark();
  }
  // Opens the layer menu of a layer, which becomes active, beside its header.
  function layerMenu(layer) {
    onStop();
    if (layer !== activeId()) activate(layer, {keep: bounds().layers.includes(layer)});
    const header = grid.querySelector(`[data-sheet-header][data-layer="${layer}"]`), box = header?.getBoundingClientRect();
    mark();
    onLayerMenu({x: box?.left ?? 0, y: box?.top ?? 0, layer});
  }
  // A tap or a click that did not drag. A second one on the same run within
  // DOUBLE_TAP_MS selects the run. A finger selects now, as the mouse and the
  // Pencil did when they pressed, and stops playback as they did.
  function tap(g, event) {
    const place = g.place, run = runAround(place.layer, place.step);
    const double = lastTap && now() - lastTap.time <= DOUBLE_TAP_MS && lastTap.layer === place.layer && lastTap.step >= run.start && lastTap.step <= run.end;
    lastTap = double ? null : {time: now(), layer: place.layer, step: place.step};
    if (g.touch || g.deferred || double) onStop();
    if (double) selectRun(place);
    else if (g.touch) selectCell(place.layer, place.step, {extend: rangeMode});
    else if (g.deferred) selectCell(place.layer, place.step, {extend: rangeMode || event.shiftKey});
    else mark();
  }

  // Two fingers pinch to zoom the columns and pan to scroll; a quick tap of
  // two undoes and of three redoes. The first finger's press ends unused.
  function startMulti() {
    if (gesture) { clearTimeout(gesture.timer);gesture = null; }
    const first = Math.min(...[...touches.values()].map(point => point.t0));
    multi ??= {t0: first, count: 0, tap: true, moved: false, base: null};
    multi.count = Math.max(multi.count, touches.size);
    if (now() - multi.t0 > TAP_LAND_MS) multi.tap = false;
    travelled();
    multi.base = touches.size > 1 ? pinchBase() : null;
    mark();
  }
  // A finger that moved more than HOLD_SLOP px, before the others landed too, makes it no tap.
  function travelled() {
    if ([...touches.values()].some(point => Math.hypot(point.x - point.x0, point.y - point.y0) > HOLD_SLOP)) { multi.tap = false;multi.moved = true; }
  }
  function pinchBase() {
    const [a, b] = touches.values(), box = sheet.getBoundingClientRect(), mid = {x: (a.x + b.x) / 2, y: (a.y + b.y) / 2};
    return {distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), mid, cell: cellSize(), top: sheet.scrollTop,
      step: (mid.x - box.left - sheetSizes().header + sheet.scrollLeft) / cellSize()};
  }
  function moveMulti() {
    travelled();
    const base = multi.base;
    if (!multi.moved || !base || touches.size < 2) return;
    const [a, b] = touches.values(), box = sheet.getBoundingClientRect(), mid = {x: (a.x + b.x) / 2, y: (a.y + b.y) / 2};
    // The step under the fingers' midpoint stays under it.
    setCell(base.cell * Math.hypot(a.x - b.x, a.y - b.y) / base.distance);
    sheet.scrollLeft = Math.max(0, base.step * cellSize() - (mid.x - box.left - sheetSizes().header));
    sheet.scrollTop = Math.max(0, base.top - (mid.y - base.mid.y));
  }
  function liftMulti(cancelled) {
    if (cancelled || now() - multi.t0 > TAP_LIFT_MS) multi.tap = false;
    if (touches.size) { multi.base = touches.size > 1 ? pinchBase() : null;return; }
    const {tap, count, moved} = multi;
    multi = null;
    unlisten();
    if (tap && count === 2) session.undo();
    else if (tap && count >= 3) session.redo();
    if (moved) { followed = `${frame()?.edge}:${frame()?.index}:${activeId()}`;onChange(); }
    if (edge()) mark();
  }

  // Without a stored choice the mode follows the screen (defaultCompact), so
  // a rotation or a resize that changes it shows the other mode at once.
  const screenChanged = () => {
    if (compactChoice !== null || shownCompact === null || compact() === shownCompact) return;
    followed = null;
    render();onChange();
  };
  const orientation = globalThis.matchMedia?.('(orientation: landscape)');
  orientation?.addEventListener?.('change', screenChanged);
  globalThis.addEventListener?.('resize', screenChanged);

  // The Pencil on the page takes back what fingers on the sheet are doing,
  // since a palm may have landed first, and makes later touches palms.
  // A Pencil counts as down from its press until it lifts or hovers, and
  // a press forgets any other, so a lift the page missed cannot keep it down.
  function onPen(event) {
    if (event.pointerType !== 'pen') return;
    const touching = event.type === 'pointerdown' || (event.type === 'pointermove' && (event.buttons > 0 || event.pressure > 0));
    if (event.type === 'pointerdown') pens.clear();
    if (touching) pens.add(event.pointerId);
    else pens.delete(event.pointerId);
    if (event.type === 'pointermove' && !touching) return;
    penUntil = Date.now() + PEN_PALM_REJECTION_MS;
    if (event.type === 'pointerdown' && (touches.size || multi)) dropTouches();
  }
  function dropTouches() {
    if (gesture?.touch) { clearTimeout(gesture.timer);gesture = null; }
    multi = null;touches.clear();
    unlisten();
    if (edge()) mark();
  }
  const PEN_EVENTS = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'];
  for (const type of PEN_EVENTS) globalThis.addEventListener?.(type, onPen, true);

  sheet.addEventListener('pointerdown', down);
  // Right-click opens the cel menu; a long press of a finger or the Pencil
  // does it through the press, so the browser's own menu is ignored then.
  sheet.addEventListener('contextmenu', event => {
    event.preventDefault();
    if (!edge() || gesture || multi || touches.size) return;
    const header = event.target.closest?.('[data-sheet-header]');
    if (header) { layerMenu(Number(header.dataset.layer));return; }
    if (!event.target.closest?.('[data-sheet-lane]')) return;
    pressCell(locate(event));
    openMenu(event);
  });
  // The eye and the lock of a row, the layer menu's button of Compact, and
  // the keyboard's click on a layer's name (a pointer's press is a gesture).
  sheet.addEventListener('click', event => {
    const button = event.target.closest?.('button'), header = button?.closest('[data-sheet-header]');
    if (!header || button.disabled || !edge()) return;
    const layer = Number(header.dataset.layer), view = session.layerView(layer, graphId());
    if (button.matches('[data-layer-eye]')) session.setLayerView(layer, {shown: !view.shown}, graphId());
    else if (button.matches('[data-layer-lock]')) session.setLayerView(layer, {locked: !view.locked}, graphId());
    else if (button.matches('[data-layer-menu]')) layerMenu(layer);
    else if (button.matches('[data-layer-name]') && event.detail === 0) { if (layer === activeId()) layerMenu(layer);else activate(layer); }
  });
  // Ctrl or Cmd with the wheel zooms about the pointer; otherwise the wheel
  // scrolls, vertically only when there are rows to scroll.
  sheet.addEventListener('wheel', event => {
    if (!edge()) return;
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
      const box = sheet.getBoundingClientRect(), x = event.clientX - box.left - sheetSizes().header, step = (x + sheet.scrollLeft) / cellSize();
      setCell(cellSize() * Math.exp(-event.deltaY * 0.003));
      sheet.scrollLeft = Math.max(0, step * cellSize() - x);
      onChange();
      return;
    }
    const tall = sheet.scrollHeight > sheet.clientHeight;
    const across = event.deltaX || (event.shiftKey || !tall ? event.deltaY : 0);
    sheet.scrollLeft = Math.max(0, sheet.scrollLeft + across);
    if (tall && !event.shiftKey) sheet.scrollTop = Math.max(0, sheet.scrollTop + event.deltaY);
  }, {passive: false});
  sheet.addEventListener('change', event => {
    if (event.target.matches('[data-layer-select]')) activate(Number(event.target.value));
  });
  // Keys are optional (6.11): arrows select, Shift extends, Alt moves the
  // selected steps, Delete removes them and Enter opens the cel menu.
  sheet.addEventListener('keydown', event => {
    const f = frame(), e = edge();
    if (!f || !e || event.target !== sheet || event.metaKey || event.ctrlKey) return;
    const across = {ArrowLeft: -1, ArrowRight: 1}[event.key], upDown = {ArrowUp: -1, ArrowDown: 1}[event.key];
    const ids = rows().map(layer => layer.id), row = id => ids[clamp(ids.indexOf(id) + (upDown ?? 0), 0, ids.length - 1)];
    const handled = () => { event.preventDefault();event.stopPropagation(); };
    if (across && event.altKey) { handled();nudge(across); }
    else if ((across || upDown) && event.shiftKey) { handled();selectCell(row(selection.focus.layer), clamp(selection.focus.step + (across ?? 0), 0, e.steps - 1), {extend: true}); }
    else if (across) { handled();selectCell(activeId(), clamp(f.index + across, 0, e.steps - 1)); }
    else if (upDown) { handled();selectCell(row(activeId()), f.index); }
    else if (event.key === 'Home' || event.key === 'End') { handled();selectCell(activeId(), event.key === 'Home' ? 0 : e.steps - 1); }
    else if ((event.key === 'Delete' || event.key === 'Backspace') && !event.altKey) { handled();removeSelected(); }
    else if (event.key === 'Enter' || event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      handled();
      const box = grid.querySelector('[data-selection-box]').getBoundingClientRect();
      onMenu({x: box.left, y: box.top});
    }
  });

  function update(event) {
    // The sheet's own change of the layer or the step renders once it is done.
    if (quiet && (event.reason === 'layer' || event.reason === 'frame')) return;
    if (['open', 'close', 'reload'].includes(event.reason)) {
      thumbs.clear();dirty.clear();
      selection = null;followed = null;
      clearTimeout(gesture?.timer);gesture = null;
    }
    if (['open', 'close', 'reload', 'edit', 'undo', 'redo'].includes(event.reason)) version++;
    if (event.reason === 'edit') for (const id of event.frames ?? []) dirty.add(id);
    render();
  }
  render();

  return {
    element: sheet,
    update,
    render,
    record,
    removeSelected,
    // The thumbnail canvas of a drawing, as the runs show it, for Use drawing….
    thumbnail: id => doc()?.pixels.has(id) ? thumbEntry(id, !playing()).canvas : null,
    // The selection: {edge, layers (top first), start, end}, or null
    // without an active edge.
    get selection() {
      if (!edge()) return null;
      normalize();
      const box = bounds();
      return selection && {edge: frame().edge, layers: box.layers, start: box.start, end: box.end};
    },
    // The active layer's id.
    get layer() { return edge() ? activeLayer()?.id ?? null : null; },
    get compact() { return compact(); },
    // The number of rows Full shows, one per layer; 0 without an active edge.
    get rowCount() { return edge() ? layers().length : 0; },
    // true or false stores the user's choice; null returns to the default.
    setCompact(value) {
      compactChoice = value === null ? null : Boolean(value);
      try { if (value === null) storage?.removeItem(COMPACT_KEY);else storage?.setItem(COMPACT_KEY, String(compactChoice)); } catch {}
      followed = null;
      render();onChange();
    },
    get cell() { return cellSize(); },
    get zoomLimits() { return sheetSizes().zoom; },
    zoomBy,
    get range() { return rangeMode; },
    setRange(value) { rangeMode = Boolean(value);onChange(); },
    // Ripple (6.2), stored per browser.
    get ripple() { return ripple; },
    setRipple(value) {
      ripple = Boolean(value);
      try { storage?.setItem(RIPPLE_KEY, String(ripple)); } catch {}
      onChange();
    },
    // Opens the layer menu of a layer, as a long press on its header does.
    openLayerMenu: layer => layerMenu(layer ?? activeId()),
    destroy() {
      clearTimeout(gesture?.timer);
      gesture = null;multi = null;touches.clear();
      unlisten();
      orientation?.removeEventListener?.('change', screenChanged);
      for (const type of PEN_EVENTS) globalThis.removeEventListener?.(type, onPen, true);
      globalThis.removeEventListener?.('resize', screenChanged);
      parent.replaceChildren();
    },
  };
}
