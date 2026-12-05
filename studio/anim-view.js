// The animation view (docs/animation-graph-plan.md section 6): the list of
// .grainanim files, the open document, autosave, conflicts and undo. The
// canvas, graph and dope sheet are separate components mounted into the
// regions created here; they read the document through `session` and change
// it only through `session.edit`, which records undo and schedules the save.
//
// A vector animation (docs/vector-animation-design.md) shows the vector
// canvas, its shapes panel and the keyframe timeline in place of the pixel
// canvas and the dope sheet. They are mounted when the first vector
// animation opens; from then on every component sees every event and shows
// nothing for the other kind of animation, while keys and the preview go only
// to the components on show.

import {decodeAnimation, encodeAnimation, editRefusal, formatNotice, isV1Representable, MAX_SIDE} from './anim-format.js';
import {newAnimation, createHistory, recordEdit, undo, redo, groupByFolder, uniqueName,
  checkAnimationName, nodeById, edgeById, celsOf, resizeAnimation, isVectorDocument, ANCHORS, FORMATS, VECTOR, MAX_FPS, EXTENSION,
  allGraphs, graphById, graphIdOf, graphOfEdge, layerById, layerLabel, defaultLayerId, paintRefusal, beginNewCel, cancelNewCel, newCelEdit,
  inPlaceEdit} from './anim-model.js';
import {createCompositeCache, flatten, stepComposite, LIGHT_TABLE} from './anim-composite.js';
import {createAnimationGraph} from './anim-graph.js';
import {createAnimationCanvas} from './anim-canvas.js';
import {createAnimationTimeline} from './anim-timeline.js';
import {sheetSizes, MIN_FULL_HEIGHT} from './anim-dopesheet.js';
import {changeDrawingRate, RATE_FACTORS} from './anim-cels.js';
import {insertAnimation, clipFault, clipTarget, graphUses, renameSubgraph, duplicateSubgraph, deleteSubgraph, newSubgraph, newSubgraphName} from './anim-subgraphs.js';
import {worldMatrix, PROPERTY_NAMES} from './anim-motion.js';
import {liveTarget, addGraphParameter, setGraphParameter, renameGraphParameter, deleteGraphParameter, checkGraphParameterName, parameterUses,
  assignableProperties, addLayerAssignment, setLayerAssignmentFactor, removeLayerAssignment, compositionDocument, COMPOSITION_HINT} from './anim-live.js';
import {createParameterPanel} from './anim-vector-parameters.js';
// Format 2, which the editor only validates (through anim-format.js) until
// it opens such files in M6.
import './anim-layers.js';
import {createAnimationPreview} from './anim-preview.js';
import {createVectorCanvas} from './anim-vector-canvas.js';
import {createVectorPanel} from './anim-vector-panel.js';
import {createVectorTimeline} from './anim-vector-timeline.js';
import {icon} from './icons.js';

// Matches source editing (6.8).
export const AUTOSAVE_DELAY = 750;
// Browsers refuse keepalive request bodies above 64 KiB in total.
const KEEPALIVE_LIMIT = 60 * 1024;
export const PLACE_KEY = 'studio-anim-place';
// How the stage shows the layers other than the active one (6.3).
export const LIGHT_TABLE_KEY = 'studio-anim-light-table';
// Whether a subgraph shows the picture of the graph it was entered from
// behind it (6.6), and how strongly.
export const PARENT_CONTEXT_KEY = 'studio-anim-parent-context';
export const PARENT_OPACITY = 0.35;
// A press on the − or + of a number field: how far it may move and still
// change the field, and how long a finger or the Pencil holds it before it
// steps without being released.
export const STEPPER_SLOP = 10;
export const STEPPER_HOLD_MS = 400;
const FORMAT_LABELS = {image: 'Image · colour with alpha', matte: 'Matte · grey with alpha', field: 'Field · one value per pixel',
  vector: 'Vector · shapes with keyframes'};
const text = value => String(value).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const keyOf = item => JSON.stringify([item.folder, item.path]);
const query = values => new URLSearchParams(values).toString();

// Studio's host moves a deleted file into the project's trash folder.
export const STUDIO_DELETE_NOTE = "Studio keeps a copy in the project's .cache/deleted-animations folder for 48 hours.";

// `onUseInTimeline(item)` and `onExport(item)` each add an action to the
// selected list item when given. `deleteNote` is added to the delete
// confirmation. `collapsible` adds buttons that hide the list and the graph
// column while an animation is open, for small screens. `verifyHistory`
// makes a scoped edit that changes edges outside its scope throw (tests).
export function createAnimationView({parent, api, onError = () => {}, onSaved = () => {}, onStatus = () => {},
  onUseInTimeline = null, onExport = null, deleteNote = STUDIO_DELETE_NOTE, collapsible = false,
  storage = globalThis.localStorage, clock, verifyHistory = false}) {
  const newHistory = () => createHistory({verify: verifyHistory});
  parent.classList.add('animation-view');
  parent.innerHTML = `
    <aside class="anim-list" aria-label="Animations">
      <header class="anim-list-header"><h2>Animations</h2><button data-new aria-label="New animation" title="New animation">${icon('plus')}</button></header>
      <div class="anim-list-items" data-items></div>
    </aside>
    <section class="anim-canvas-area" aria-label="Drawing">
      <header class="anim-document" data-document></header>
      <div class="anim-popover anim-graph-menu" data-graph-menu-panel role="dialog" aria-label="Subgraphs" hidden></div>
      <div class="anim-popover anim-graph-menu anim-parameters-menu" data-parameters-panel role="dialog" aria-label="Parameters" hidden>
        <button class="anim-icon-button anim-parameters-close" data-parameters-close aria-label="Close the parameters" title="Close">${icon('x')}</button>
        <section class="anim-parameters-graph" data-pixel-parameters></section>
        <p class="anim-popover-note" data-parameters-message role="status"></p>
        <section class="anim-assignments" data-pixel-assignments></section>
      </div>
      <div class="anim-format-notice" data-format-notice role="status" hidden>
        <div class="anim-format-notice-line"><p data-notice-summary>Saved in format 2 — older builds can't open it.</p><button data-notice-details aria-expanded="false" title="The whole notice: why it is format 2 and how to undo it">details</button><button data-notice-flat>Duplicate as flattened</button><button class="anim-icon-button" data-notice-dismiss aria-label="Dismiss" title="Dismiss">${icon('x')}</button></div>
        <p class="anim-format-notice-details" data-notice-text hidden></p></div>
      <div id="anim-canvas" class="anim-region"></div>
      <div id="anim-vector-canvas" class="anim-region" hidden></div>
    </section>
    <div class="divider anim-divider" data-resize="graph" role="separator" tabindex="0" aria-orientation="vertical" aria-label="Resize drawing and graph"></div>
    <section class="anim-graph-area" aria-label="Graph">
      <div id="anim-graph" class="anim-region"></div>
      <div id="anim-details" class="anim-details"></div>
    </section>
    <div class="anim-divider" data-resize="timeline" role="separator" tabindex="0" aria-orientation="horizontal" aria-label="Resize dope sheet" title="Drag to set the most height the full dope sheet takes"></div>
    <section id="anim-timeline" class="anim-region anim-timeline" aria-label="Dope sheet"></section>
    <section id="anim-vector-timeline" class="anim-region anim-timeline" aria-label="Keyframe timeline" hidden></section>
    <dialog class="anim-dialog" data-new-dialog>
      <form method="dialog" data-new-form>
        <h2>New animation</h2>
        <label>Name<input name="name" required maxlength="64" autocomplete="off"></label>
        <label data-folder-field>Folder<select name="folder"></select></label>
        <label>Format<select name="format">${[...FORMATS, VECTOR].map(format => `<option value="${format}">${FORMAT_LABELS[format]}</option>`).join('')}</select></label>
        <label data-template-field title="A composition starts with one state, main, and a background layer; its parts come as live subgraphs">Start with<select name="template">
          <option value="empty">An empty animation</option><option value="composition">A composition</option></select></label>
        <div class="field-grid">
          <label>Width · px<input name="width" type="number" min="1" max="${MAX_SIDE}" step="1" value="64" required></label>
          <label>Height · px<input name="height" type="number" min="1" max="${MAX_SIDE}" step="1" value="64" required></label>
          <label data-fps-field>Drawings / s<input name="fps" type="number" min="1" max="${MAX_FPS}" step="1" value="12" required></label>
        </div>
        <p class="anim-dialog-note" data-vector-note hidden>Shapes are placed on a canvas of this size. A vector animation has no drawings per second: the program that plays it draws it as often as it renders.</p>
        <p class="field-error" role="alert" data-new-error></p>
        <div class="dialog-actions"><button type="button" value="cancel" data-cancel>Cancel</button><button class="primary" value="create">Create</button></div>
      </form>
    </dialog>
    <dialog class="anim-dialog" data-resize-dialog>
      <form method="dialog" data-resize-form>
        <h2>Resize canvas</h2>
        <p class="anim-dialog-note" data-resize-note>Pads or crops every frame. The drawings stay at the anchor.</p>
        <div class="field-grid">
          <label>Width · px<input name="width" type="number" min="1" max="${MAX_SIDE}" step="1" required></label>
          <label>Height · px<input name="height" type="number" min="1" max="${MAX_SIDE}" step="1" required></label>
        </div>
        <fieldset class="anim-anchors">
          <legend>Anchor</legend>
          <div class="anim-anchor-grid" role="radiogroup" aria-label="Anchor">
            ${ANCHORS.map(anchor => `<label title="${anchor.replace('-', ' ')}"><input type="radio" name="anchor" value="${anchor}" ${anchor === 'center' ? 'checked' : ''} aria-label="Anchor ${anchor.replace('-', ' ')}"><span></span></label>`).join('')}
          </div>
        </fieldset>
        <p class="field-error" role="alert" data-resize-error></p>
        <div class="dialog-actions"><button type="button" value="cancel" data-resize-cancel>Cancel</button><button class="primary" value="resize">Resize</button></div>
      </form>
    </dialog>
    <dialog class="anim-dialog" data-rate-dialog>
      <form method="dialog" data-rate-form>
        <h2>Change drawings per second, keep timing</h2>
        <p class="anim-dialog-note" data-rate-note></p>
        <div class="anim-rate-choices" data-rate-choices></div>
        <p class="field-error" role="alert" data-rate-error></p>
        <div class="dialog-actions"><button type="button" value="cancel" data-rate-cancel>Cancel</button></div>
      </form>
    </dialog>`;
  const $ = selector => parent.querySelector(selector);
  // Number fields get a − and a + button, so a value can be changed without
  // the on-screen keyboard. The parts rebuild their markup, so new fields are
  // picked up as they appear. The colour fields already sit beside sliders.
  const addSteppers = () => {
    for (const input of parent.querySelectorAll('input[type=number]:not([data-stepped])')) {
      input.dataset.stepped = '';
      if (input.closest('.anim-colour-panel')) continue;
      const what = input.getAttribute('aria-label') || input.closest('label')?.textContent.trim() || 'value';
      const wrap = document.createElement('span'), focused = input === document.activeElement;
      wrap.className = 'anim-stepper';
      input.replaceWith(wrap);
      wrap.innerHTML = `<button type="button" data-step="-1" aria-label="Decrease ${what}" title="Decrease ${what}">${icon('minus')}</button><button type="button" data-step="1" aria-label="Increase ${what}" title="Increase ${what}">${icon('plus')}</button>`;
      wrap.firstChild.after(input);
      // Taking a field out of the page blurs it, so one that was focused as
      // it appeared (the step readout's field) gets the focus back, with
      // the text it had selected.
      if (focused) input.focus({preventScroll: true});
    }
  };
  // A press on − or + steps the field at once with a mouse. With a finger or
  // the Pencil it steps when the press is released, or once it has been held
  // for STEPPER_HOLD_MS, as the press may turn into a pan of the row the
  // field sits in. A held button repeats, and steps in fives after a while.
  // The field reports the change once, when the press is released within
  // STEPPER_SLOP px of where it began, so a held button is one edit; a press
  // that moves further, or that the browser cancels to pan, puts the field
  // back and changes nothing.
  let stepping = null;
  const stepField = (button, input, count = 1) => {
    if (!input || input.disabled) return null;
    const before = input.value;
    if (input.value === '') input.value = input.min || '0';
    else if (button.dataset.step === '1') input.stepUp(count);
    else input.stepDown(count);
    if (input.value !== before) input.dispatchEvent(new Event('input', {bubbles: true}));
    return input;
  };
  // The field of a press. A part that re-renders during it (the bar does on
  // each step of playback) replaces the field, and the new one takes the
  // value the press has reached.
  const fieldOf = press => {
    const input = press.button.parentElement?.querySelector('input');
    if (input && input !== press.input) { input.value = press.input.value;press.input = input; }
    return press.input;
  };
  const endStepping = keep => {
    const press = stepping;
    if (!press) return;
    stepping = null;
    clearTimeout(press.timer);
    const input = fieldOf(press);
    if (keep && !press.steps) stepField(press.button, input);
    if (input.value === press.before) return;
    if (keep) input.dispatchEvent(new Event('change', {bubbles: true}));
    else { input.value = press.before;input.dispatchEvent(new Event('input', {bubbles: true})); }
  };
  parent.addEventListener('pointerdown', event => {
    const button = event.target.closest?.('.anim-stepper [data-step]');
    if (!button || button.disabled) return;
    endStepping(true);
    const input = button.parentElement.querySelector('input');
    if (!input || input.disabled) return;
    const press = stepping = {button, input, before: input.value, pointerId: event.pointerId, x: event.clientX, y: event.clientY, steps: 0, timer: 0};
    const step = count => { press.steps++;stepField(button, fieldOf(press), count); };
    if (event.pointerType !== 'touch' && event.pointerType !== 'pen') step(1);
    let repeats = 0;
    const repeat = () => { step(++repeats > 12 ? 5 : 1);press.timer = setTimeout(repeat, 70); };
    press.timer = setTimeout(repeat, STEPPER_HOLD_MS);
  });
  const stepperMove = event => {
    if (stepping?.pointerId === event.pointerId && Math.hypot(event.clientX - stepping.x, event.clientY - stepping.y) > STEPPER_SLOP) endStepping(false);
  };
  // A finger or the Pencil changes the field on release, and the edit can
  // move what is under it (the format notice appears above the tools), so
  // the click the browser sends after the release goes nowhere; a new press
  // ends that.
  let swallowClick = 0;
  const stepperEnd = event => {
    if (stepping?.pointerId !== event.pointerId) return;
    if (event.type === 'pointerup' && (event.pointerType === 'touch' || event.pointerType === 'pen')) swallowClick = performance.now() + 600;
    endStepping(event.type === 'pointerup');
  };
  const stepperClick = event => {
    if (!swallowClick) return;
    const late = performance.now() > swallowClick;
    swallowClick = 0;
    if (!late) { event.preventDefault();event.stopPropagation(); }
  };
  const stepperPress = () => { swallowClick = 0; };
  window.addEventListener('pointermove', stepperMove);
  for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, stepperEnd);
  window.addEventListener('click', stepperClick, true);
  window.addEventListener('pointerdown', stepperPress, true);
  // The keyboard and assistive tools press the button without a pointer.
  parent.addEventListener('click', event => {
    const button = event.target.closest?.('.anim-stepper [data-step]');
    if (!button || event.detail !== 0) return;
    stepField(button, button.parentElement.querySelector('input'))?.dispatchEvent(new Event('change', {bubbles: true}));
  });
  const stepperObserver = typeof MutationObserver === 'function' ? new MutationObserver(addSteppers) : null;
  stepperObserver?.observe(parent, {childList: true, subtree: true});
  addSteppers();

  const regions = {list: $('.anim-list'), canvas: $('#anim-canvas'), graph: $('#anim-graph'), details: $('#anim-details'), timeline: $('#anim-timeline'),
    vectorCanvas: $('#anim-vector-canvas'), vectorTimeline: $('#anim-vector-timeline')};

  let items = [], folders = [], selectedKey = null, listVersion = 0, openVersion = 0, visible = false;
  // Hidden panels (collapsible only). The list starts hidden: it is needed
  // to pick an animation, and is always shown while none is open.
  const hidden = {list: true, graph: false};
  for (const kind of Object.keys(hidden)) {
    try { const stored = storage?.getItem(`studio-anim-${kind}-hidden`);if (stored === 'true' || stored === 'false') hidden[kind] = stored === 'true'; } catch {}
  }
  // The open asset: {folder, path, name, revision, doc, history}.
  let open = null;
  // The keys of documents whose format notice (6.10) this session showed,
  // and the one it shows now.
  const noticed = new Set(), noticeBox = parent.querySelector('[data-format-notice]');
  let noticeKey = null;
  // The selected state or edge, {kind: 'node' | 'edge', id}, or null. It is
  // view state, not part of the document or the undo history.
  let selection = null;
  // The edge shown in the canvas and the timeline, and the position of the
  // selected frame in its play order. Selecting an edge makes it active;
  // selecting a state keeps the active edge, so drawing is not interrupted.
  // On a vector edge the playhead (seconds) and the selected shape (its index
  // in the drawing order, or null) take the selected frame's place.
  let activeEdge = null, frameIndex = 0, playhead = 0, shapeIndex = null;
  // Where the last animation open in this browser was left, {folder, path,
  // edge, step}: the active edge (or null) and the step on it. That
  // animation opens there again, after a reload of the page too, while the
  // edge exists. View state, stored per browser.
  let place = null;
  try { const stored = JSON.parse(storage?.getItem(PLACE_KEY) ?? 'null');if (stored && typeof stored === 'object') place = stored; } catch {}
  // The preview values of parameters whose slider was moved: by name in a
  // vector animation, by "<graph>:<name>" in a pixel one. Editor state, never
  // saved; a parameter without an entry shows its default.
  const parameterValues = new Map();
  // The graph on show (its id; 0 is the main graph) and the breadcrumb that
  // leads to it, [{graph, layer}] from the main graph, each entered through
  // `layer` of the graph before it or chosen directly (null). `places` keeps
  // the edge and step each graph was left at. View state.
  let shownGraph = 0, path = [{graph: 0, layer: null}];
  const places = new Map();
  // The graph on show when each undo entry was recorded, so undo and redo
  // show the graph they change.
  const graphOfEntry = new WeakMap();
  // The active layer of each graph, by graph id, and the eye and lock of
  // layers by "<graph>:<layer>" as {hidden, locked}. View state (6.2).
  const activeLayers = new Map(), layerViews = new Map();
  // How the stage shows the layers other than the active one: one of
  // LIGHT_TABLE, kept per browser.
  let lightTable = 'shown';
  try { const stored = storage?.getItem(LIGHT_TABLE_KEY);if (LIGHT_TABLE.includes(stored)) lightTable = stored; } catch {}
  let parentShown = true;
  try { parentShown = storage?.getItem(PARENT_CONTEXT_KEY) !== 'false'; } catch {}
  // The cel a stroke is painting into while it shows nothing in the
  // document (6.3), {edge, layer, step, id}, or null.
  let pending = null;
  // Composites of the open document (M6), keyed under `editVersion`.
  const composites = createCompositeCache();
  let dirty = false, editVersion = 0, saveTimer = null, savePromise = null, saveAgain = false, saveError = null, conflict = null;
  const listeners = new Set();
  const activeVectorEdge = () => {
    const edge = activeEdge === null || !open || !isVectorDocument(open.doc) ? null : edgeById(open.doc, activeEdge);
    return edge && Array.isArray(edge.shapes) ? edge : null;
  };

  // The document interface for the canvas, graph and timeline components.
  const session = {
    get doc() { return open?.doc ?? null; },
    get asset() { return open && {folder: open.folder, path: open.path, name: open.name}; },
    get readOnly() { return !open || Boolean(conflict); },
    // Runs an edit from anim-model.js, records it for undo and schedules the
    // autosave. See recordEdit for `options`. Returns the edit's result.
    //
    // Beyond recordEdit's options, `edge` names the edge the edit worked on
    // (edges holding one of `frames` count too), `frameIndex` selects a frame
    // of the active edge once the edit is recorded, and `shape` selects a
    // shape of the active vector edge: an index, null, or a function that
    // gets the edit's result and returns one.
    //
    // A transform pending on the canvas is applied first, as its own undo
    // step, so the edit sees the frame as the stage shows it.
    edit(change, options = {}) {
      if (!open) throw new Error('Open an animation first.');
      if (conflict) throw new Error('Reload or overwrite the animation before editing it.');
      session.settle();
      // Every clip must still play (6.6): deleting a state or an edge a
      // clip plays is refused here, and the edit rolled back.
      const checked = d => {
        const value = change(d), fault = clipFault(d);
        if (fault) throw new Error(fault);
        return value;
      };
      const result = recordEdit(open.history, open.doc, checked, options);
      if (result !== undefined) {
        graphOfEntry.set(open.history.undo.at(-1), shownGraph);
        const frames = new Set(options.frames ?? []);
        composites.painted(frames);
        if (Number.isInteger(options.frameIndex)) frameIndex = options.frameIndex;
        if (options.shape !== undefined) shapeIndex = typeof options.shape === 'function' ? options.shape(result) ?? null : options.shape;
        changed('edit', {frames: [...frames], entry: open.history.undo.at(-1)});
      }
      return result;
    },
    // Applies work a component holds outside the document, a transform
    // pending on the canvas (7.1), so what is read, edited or saved next is
    // what the stage shows. Edits and saves call it themselves; a component
    // calls it before it reads pixels to copy them.
    settle() { canvas.settle(); },
    undo: () => historyStep(undo, 'undo'),
    redo: () => historyStep(redo, 'redo'),
    get canUndo() { return Boolean(open && !conflict && open.history.undo.length); },
    get canRedo() { return Boolean(open && !conflict && open.history.redo.length); },
    get selection() { return selection && {...selection}; },
    // Selects a state ({kind: 'node', id}), an edge ({kind: 'edge', id}) or
    // nothing (null). Sends a `select` event when the selection changes.
    // Selecting is never an undo step.
    select(next) {
      const value = next && exists(next) ? {kind: next.kind, id: next.id} : null;
      if (value?.kind === selection?.kind && value?.id === selection?.id) return;
      selection = value;
      notify('select');
    },
    // The selected frame: {edge, index, id, count, layer} for the active
    // edge, or null when no edge is active or the active edge is a vector
    // edge. The index is a step, `layer` the active layer and `id` its cel
    // there when it is a drawing layer, else null.
    get frame() {
      const edge = activeEdge === null || !open ? null : edgeById(open.doc, activeEdge);
      if (!edge || !Array.isArray(edge.content)) return null;
      const index = Math.max(0, Math.min(edge.steps - 1, frameIndex)), layer = session.layer;
      const drawing = layerById(graphOfEdge(open.doc, edge.id), layer)?.kind === 'drawing';
      return {edge: edge.id, index, id: drawing ? celsOf(edge, layer)[index] : null, count: edge.steps, layer};
    },
    // The id of the active edge: the one the canvas and the timeline show,
    // or null.
    get edge() {
      return activeEdge !== null && open && edgeById(open.doc, activeEdge) ? activeEdge : null;
    },
    // The playhead on the active vector edge in seconds, from 0 to its
    // length, or null without one.
    get time() {
      const edge = activeVectorEdge();
      return edge ? Math.max(0, Math.min(edge.length, playhead)) : null;
    },
    // Moves the playhead of the active vector edge. Sends a `time` event when
    // it changes. Never an undo step.
    setTime(t) {
      const edge = activeVectorEdge();
      if (!edge || typeof t !== 'number' || !Number.isFinite(t)) return;
      const next = Math.max(0, Math.min(edge.length, t));
      if (next === session.time) return;
      playhead = next;
      notify('time');
    },
    // The index of the selected shape on the active vector edge, or null.
    get shape() {
      const edge = activeVectorEdge();
      return edge && Number.isInteger(shapeIndex) && shapeIndex >= 0 && shapeIndex < edge.shapes.length ? shapeIndex : null;
    },
    // Selects a shape of the active vector edge by index, or none (null).
    // Sends a `shape` event when it changes. Never an undo step.
    selectShape(index) {
      const edge = activeVectorEdge();
      const next = edge && Number.isInteger(index) && index >= 0 && index < edge.shapes.length ? index : null;
      if (next === session.shape) return;
      shapeIndex = next;
      notify('shape');
    },
    // The preview value of every parameter, as an object without a
    // prototype, so a parameter may be called `constructor`: by name in a
    // vector animation, by "<graph>:<name>" for every graph of a pixel one
    // (6.4). The canvas, its keyframe ghosts, the composites and the graph
    // preview draw with these values.
    get parameterValues() {
      const values = Object.create(null);
      for (const [key, parameter] of parameterEntries()) values[key] = parameterValues.get(key) ?? parameter.default;
      return values;
    },
    // The values of one graph's parameters by name, for its composites.
    graphParameters(id = session.graph) {
      const values = Object.create(null), vector = open && isVectorDocument(open.doc);
      for (const parameter of (open && graphById(open.doc, id))?.parameters ?? []) {
        values[parameter.name] = parameterValues.get(vector ? parameter.name : `${id}:${parameter.name}`) ?? parameter.default;
      }
      return values;
    },
    // Sets the preview value of a parameter, of the graph on show or of
    // `graph` in a pixel animation; null returns it to the default, which it
    // then follows. Sends a `parameters` event when the value changes. Never
    // an undo step.
    setParameterValue(name, value, {graph = session.graph} = {}) {
      const key = open && !isVectorDocument(open.doc) ? `${graph}:${name}` : name, parameter = parameterEntries().get(key);
      if (!parameter || (value !== null && (typeof value !== 'number' || !Number.isFinite(value)))) return;
      const before = parameterValues.get(key) ?? parameter.default;
      if (value === null) parameterValues.delete(key);else parameterValues.set(key, value);
      if ((value ?? parameter.default) !== before) notify('parameters');
    },
    // The graph on show: its id, 0 for the main graph (6.4).
    get graph() { return open && graphById(open.doc, shownGraph) ? shownGraph : 0; },
    // The breadcrumb, [{graph, layer}] from the main graph to the graph on
    // show; `layer` is the layer of the graph before it that it was entered
    // through, or null.
    get path() { return path.map(step => ({...step})); },
    // Shows graph `id` (a `graph` event): on `edge` at `step` when given,
    // else where it was left. With `via`, a layer of the graph on show, the
    // graph is entered through it and the breadcrumb grows; otherwise it is
    // cut back to the graph, or leads to it from the main graph. Never an
    // undo step.
    setGraph(id, {edge, step, via = null} = {}) {
      const graph = open && graphById(open.doc, id);
      if (!graph) return;
      places.set(session.graph, {edge: session.edge, step: session.frame?.index ?? 0});
      const left = places.get(id);
      // Only an instance of `id` on the graph on show enters it.
      const through = via !== null && layerById(graphById(open.doc, session.graph), via)?.graph === id;
      if (through) path = [...path, {graph: id, layer: via}];
      else {
        const at = path.findIndex(item => item.graph === id);
        path = at >= 0 ? path.slice(0, at + 1) : [{graph: 0, layer: null}, ...(id === 0 ? [] : [{graph: id, layer: null}])];
      }
      shownGraph = id;
      const target = [edge, left?.edge].find(candidate => candidate !== undefined && candidate !== null && graph.edges.some(other => other.id === candidate)) ?? null;
      selection = target === null ? null : {kind: 'edge', id: target};
      activeEdge = target;playhead = 0;shapeIndex = null;
      frameIndex = Number.isInteger(step) ? step : target !== null && target === left?.edge ? left.step : 0;
      renderDocument();
      notify('graph');
    },
    // Enters clip layer `layer` (default the active one) of the graph on
    // show (6.6): its subgraph opens on the edge the clip plays here, at the
    // step it shows now, and the breadcrumb grows. False when it is no clip.
    // A live layer opens the loop of the state it asks for here (6.6).
    enterClip(layer = session.layer) {
      const f = session.frame, at = [session.graph, layer, f?.edge ?? null, f?.index ?? 0];
      const target = open && (clipTarget(open.doc, ...at) ?? liveTarget(open.doc, ...at, session.graphParameters()));
      if (!target) return false;
      session.setGraph(target.graph, {edge: target.edge ?? undefined, step: target.step, via: layer});
      return true;
    },
    // Goes up one level of the breadcrumb; false on the main graph.
    leaveGraph() {
      if (path.length < 2) return false;
      session.setGraph(path.at(-2).graph);
      return true;
    },
    // The animations Insert animation… offers (6.6): the others of this
    // pixel format, {key, name, refused}, where `refused` says why one of
    // another size cannot go in.
    insertChoices() {
      if (!open || isVectorDocument(open.doc)) return [];
      const d = open.doc;
      return items.filter(item => keyOf(item) !== keyOf(open) && !item.error && (item.format ?? d.format) === d.format).map(item => ({
        key: keyOf(item), name: item.name,
        refused: Number.isInteger(item.width) && (item.width !== d.width || item.height !== d.height)
          ? `${item.name} is ${item.width} × ${item.height} and this animation is ${d.width} × ${d.height}; resize one of them (Resize canvas…) to combine them` : null,
      }));
    },
    // Insert animation (6.6): reads the listed animation `key` and copies it
    // into the graph on show as a subgraph played by a new clip layer at
    // `at`. One undo step; returns {layer, index, graph}.
    async insertAnimation(key, {at} = {}) {
      const item = items.find(entry => keyOf(entry) === key), target = open;
      if (!target || !item) throw new Error('That animation is no longer in the list.');
      const result = await api('animation?' + query({folder: item.folder, path: item.path}));
      if (open !== target) return undefined;
      const edit = insertAnimation(target.doc, decodeAnimation(result.bytes),
        {graph: session.graph, at, name: item.name, origin: {folder: item.folder, path: item.path, revision: result.revision}});
      return session.edit(edit.change, edit);
    },
    // The active layer of the graph on show (6.4): the one chosen last, else
    // the bottom drawing layer, else the top layer; null without layers.
    get layer() {
      const graph = open && !isVectorDocument(open.doc) ? graphById(open.doc, session.graph) : null;
      if (!graph) return null;
      return layerById(graph, activeLayers.get(session.graph))?.id ?? defaultLayerId(graph) ?? graph.layers.at(-1)?.id ?? null;
    },
    // Makes a layer of the graph on show active (a `layer` event). Never an
    // undo step.
    selectLayer(id) {
      const graph = open && graphById(open.doc, session.graph);
      if (!graph || !layerById(graph, id) || id === session.layer) return;
      activeLayers.set(session.graph, id);
      notify('layer');
    },
    // The eye and the lock of a layer, {shown, locked}: view state, never
    // saved (6.2). Hiding a layer on an edge is a document edit instead
    // (setLayerHidden in anim-cels.js).
    layerView(id, graph = session.graph) {
      const value = layerViews.get(`${graph}:${id}`);
      return {shown: !value?.hidden, locked: Boolean(value?.locked)};
    },
    // Changes the eye (`shown`) or the lock of a layer; a `layers` event.
    setLayerView(id, {shown, locked} = {}, graph = session.graph) {
      if (!open || !layerById(graphById(open.doc, graph) ?? {}, id)) return;
      const before = session.layerView(id, graph);
      const next = {hidden: !(shown ?? before.shown), locked: Boolean(locked ?? before.locked)};
      if (next.hidden === !before.shown && next.locked === before.locked) return;
      layerViews.set(`${graph}:${id}`, next);
      notify('layers');
    },
    // How the stage shows the layers other than the active one: 'shown',
    // 'faded' (35 %) or 'hidden' (LIGHT_TABLE), kept per browser.
    get lightTable() { return lightTable; },
    setLightTable(value) {
      if (!LIGHT_TABLE.includes(value) || value === lightTable) return;
      lightTable = value;
      try { storage?.setItem(LIGHT_TABLE_KEY, value); } catch {}
      notify('layers');
    },
    // Whether a subgraph entered through a clip shows the parent's picture
    // behind it, kept per browser.
    get parentShown() { return parentShown; },
    setParentShown(value) {
      if (Boolean(value) === parentShown) return;
      parentShown = Boolean(value);
      try { storage?.setItem(PARENT_CONTEXT_KEY, String(parentShown)); } catch {}
      notify('layers');
    },
    // The parent's picture behind a subgraph entered through a clip layer
    // (6.6), {surface, matrix, opacity}, or null: the composite of the graph
    // it was entered from at the step it was left at, without that clip and
    // the layers whose eye is off, and the clip's world matrix there, which
    // maps the subgraph's canvas onto the parent's. Null at the main graph,
    // when turned off, or when the clip's matrix cannot be inverted.
    parentContext() {
      if (!open || !parentShown || path.length < 2) return null;
      const {graph: id, layer: via} = path.at(-1), parentId = path.at(-2).graph, place = places.get(parentId);
      const parent = graphById(open.doc, parentId), layer = parent && layerById(parent, via), edge = place && edgeById(open.doc, place.edge);
      if (id !== session.graph || !layer || !edge || !parent.edges.includes(edge)) return null;
      const step = Math.max(0, Math.min(edge.steps - 1, place.step)), parameters = session.graphParameters(parentId);
      const matrix = worldMatrix(open.doc, parent, layer, edge, step, parameters);
      if (!(Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]) > 1e-9)) return null;
      const hidden = [via, ...parent.layers.filter(other => !session.layerView(other.id, parentId).shown).map(other => other.id)];
      const surface = session.composite({graph: parentId, edge: edge.id, step, view: {active: null, others: 'shown', guides: false, hidden}});
      return surface && {surface, matrix, opacity: PARENT_OPACITY};
    },
    // The exact composite (S12, S8) of a step as a surface, or null: of
    // `step` (default the selected one) of `edge` (default the active edge)
    // of `graph` (default the graph on show) at `parameters` (default the
    // sliders' values), with a cel being painted shown. With `stage` it is
    // what the stage shows (6.3): guides at 50 %, the light table around the
    // active layer, and no layer whose eye is off. Composites are cached
    // within 64 MiB; the surface is shared, so never change it. With `doc`,
    // a scratch copy of the open document (a drag's preview), it is made
    // from that, uncached.
    composite(request = {}) {
      const complete = compositeRequest(request);
      if (complete && request.doc) return stepComposite(request.doc, complete);
      return complete && composites.composite(open.doc, complete, editVersion);
    },
    // The S7 entries of the same request, or null.
    compositeEntries(request = {}) {
      const complete = compositeRequest(request);
      return complete && composites.entries(open.doc, complete, editVersion);
    },
    // The composite cache: {bytes, size, budget, stats}.
    get composites() { return {bytes: composites.bytes, size: composites.size, budget: composites.budget, stats: composites.stats}; },
    // Pixels of these drawings changed outside an edit (a stroke painting as
    // the pointer moves, or Escape putting them back): composites that draw
    // them are dropped. Edits, undo and redo do this themselves.
    painted(ids) { composites.painted(ids); },
    // Why the stage cannot paint `layer` on `edge` (6.3), or null. A layer
    // whose eye is off is not on the stage, so a stroke there would not
    // show: that is refused too.
    paintRefusal({edge = session.edge, layer = session.layer} = {}) {
      if (!open || edge === null || isVectorDocument(open.doc)) return 'Open a pixel animation and select an edge first.';
      const graph = graphOfEdge(open.doc, edge), view = graph ? session.layerView(layer, graphIdOf(open.doc, graph)) : {shown: true, locked: false};
      return paintRefusal(open.doc, edge, layer, {locked: view.locked}) ?? (view.shown ? null : 'The layer is hidden on the stage: its eye is off.');
    },
    // The cel a stroke paints into while it shows nothing in the document,
    // {edge, layer, step, id}, or null.
    get pending() { return pending && {...pending}; },
    // Starts painting an empty cel (6.3): a blank drawing goes into
    // `doc.pixels`, outside the history, and composites show it at the cel.
    // Returns the pending cel. Throws when the layer cannot be painted or
    // the cel shows a drawing.
    beginCel({edge = session.edge, layer = session.layer, step = session.frame?.index} = {}) {
      if (!open) throw new Error('Open an animation first.');
      if (conflict) throw new Error('Reload or overwrite the animation before editing it.');
      if (pending) throw new Error('A cel is being painted already.');
      const refusal = session.paintRefusal({edge, layer});
      if (refusal) throw new Error(refusal);
      pending = beginNewCel(open.doc, {edge, layer, step});
      composites.painted([pending.id]);
      return {...pending};
    },
    // Ends the stroke on the pending cel: a blank drawing is deleted and
    // nothing is recorded (undefined); otherwise the drawing and the cel are
    // one undo step, scoped to the cel's edge.
    commitCel() {
      const cel = pending;
      if (!cel || !open) return undefined;
      pending = null;
      const edit = newCelEdit(open.doc, cel);
      if (!edit) { composites.painted([cel.id]);return undefined; }
      return session.edit(edit.change, {...edit, edge: cel.edge});
    },
    // Drops the pending cel and its drawing.
    cancelCel() {
      if (!pending || !open) return;
      cancelNewCel(open.doc, pending);
      composites.painted([pending.id]);
      pending = null;
    },
    // Records a stroke that painted into drawings as the pointer moved
    // (6.3): `entries` [{id, data, base}] hold each pixel array it painted
    // and a copy from before it. One undo step scoped to no edge, or
    // undefined when nothing is left to record.
    commitInPlace(entries, options = {}) {
      if (!open) return undefined;
      const edit = inPlaceEdit(open.doc, entries, options);
      return edit ? session.edit(edit.change, {...edit, edge: options.edge}) : undefined;
    },
    // Selects the frame at `index` of the active edge. Sends a `frame` event
    // when it changes. Never an undo step.
    selectFrame(index) {
      const current = session.frame;
      if (!current || !Number.isInteger(index)) return;
      const next = Math.max(0, Math.min(current.count - 1, index));
      if (next === current.index) return;
      frameIndex = next;
      notify('frame');
    },
    // `listener({reason, doc, asset, selection, frame, time, shape})` runs
    // after open, close, edit, undo, redo, reload, rename, select, frame,
    // time, shape and parameters. Edit events also carry `frames`, the frame
    // ids the edit listed. Edit, undo and redo events carry `entry`, the
    // history entry recorded, undone or redone: an object to keep state per
    // undo step by (a WeakMap key), never to change. Returns a function that
    // removes the listener.
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
  // The open asset's path as code names it, as the host's import writes it:
  // "<folder name>/<path>", without .grainanim when the name has no other dot.
  function assetReference() {
    if (!open) return null;
    const item = items.find(entry => keyOf(entry) === keyOf(open));
    const library = item?.library ?? folders.find(folder => folder.id === open.folder)?.name ?? open.folder;
    let path = open.path;
    const file = path.split('/').at(-1);
    if (file.endsWith(EXTENSION) && !file.slice(0, -EXTENSION.length).includes('.')) path = path.slice(0, -EXTENSION.length);
    return library + '/' + path;
  }
  // Whether a node or an edge of the graph on show exists.
  function exists({kind, id} = {}) {
    const graph = open && graphById(open.doc, session.graph);
    if (!graph) return false;
    return kind === 'node' ? Boolean(nodeById(graph, id)) : kind === 'edge' ? graph.edges.some(edge => edge.id === id) : false;
  }
  // Every parameter that can have a preview value, by its key (see
  // parameterValues).
  function parameterEntries() {
    const entries = new Map();
    if (!open) return entries;
    if (isVectorDocument(open.doc)) for (const parameter of open.doc.parameters ?? []) entries.set(parameter.name, parameter);
    else for (const graph of allGraphs(open.doc)) for (const parameter of graph.parameters ?? []) entries.set(`${graphIdOf(open.doc, graph)}:${parameter.name}`, parameter);
    return entries;
  }
  // A composite request with its defaults (session.composite), or null when
  // it names no step of a pixel edge.
  function compositeRequest({graph = session.graph, edge, step, parameters, view = null, stage = false} = {}) {
    if (!open || isVectorDocument(open.doc)) return null;
    const source = graphById(open.doc, graph), edgeId = edge ?? (graph === session.graph ? session.edge : null);
    const shown = source?.edges.find(other => other.id === edgeId);
    if (!shown) return null;
    const index = step ?? (edgeId === session.edge ? session.frame.index : 0);
    if (!Number.isInteger(index) || index < 0 || index >= shown.steps) return null;
    const hidden = source.layers.filter(layer => !session.layerView(layer.id, graph).shown).map(layer => layer.id);
    return {graph, edge: edgeId, step: index, parameters: parameters ?? session.graphParameters(graph),
      pending: pending?.edge === edgeId ? pending : null,
      view: stage ? {active: graph === session.graph ? session.layer : null, others: lightTable, guides: true, hidden} : view};
  }
  // Components mounted into `regions`; each may implement update(event),
  // handleKey(event) and destroy().
  const parts = [];
  // Play graph plays the graph on show: the main graph or a subgraph.
  const graph = createAnimationGraph({parent: regions.graph, details: regions.details, session,
    onPlayGraph: () => preview.toggle()});
  // The timeline asks before the canvas, so its keys (, . N O) are not tool keys.
  const timeline = createAnimationTimeline({parent: regions.timeline, session, storage, onGhostsChange: () => canvas.draw(), onError,
    onTween: mode => canvas.tween(mode)});
  // A tap on Space pauses the graph preview while it runs, otherwise it plays
  // the selected edge.
  const canvas = createAnimationCanvas({parent: regions.canvas, session, onInteract: () => timeline.stop(),
    onTogglePlay: () => preview.active ? preview.togglePause() : timeline.togglePlay(), ghosts: () => timeline.ghosts({places: true}),
    ghostStyle: () => timeline.onion, storage});
  // The vector components, {canvas, panel, timeline}, once a vector
  // animation has been opened.
  let vector = null;
  const vectorShown = () => Boolean(vector && open && isVectorDocument(open.doc));
  const shownCanvas = () => vectorShown() ? vector.canvas : canvas;
  const shownTimeline = () => vectorShown() ? vector.timeline : timeline;
  // The preview drives whichever canvas and timeline are on show. Ending it
  // reaches both kinds, so switching between a pixel and a vector animation
  // while it runs leaves neither of them in preview mode. While it runs the
  // shapes panel keeps only the parameter sliders, which it draws with.
  const previewCanvas = {
    setPreview(value) {
      const shown = shownCanvas(), ending = value === null || value === undefined;
      shown.setPreview(value);
      if (ending) for (const other of [canvas, vector?.canvas]) if (other && other !== shown && other.previewing) other.setPreview(null);
      vector?.panel.setPreview(!ending && shown === vector.canvas);
    },
  };
  // A vector timeline also follows the preview's edge and time: `value` is
  // then {edge, time}.
  const previewTimeline = {
    stop() { timeline.stop();vector?.timeline.stop(); },
    setPreview(value) {
      if (value) shownTimeline().setPreview(value);
      else for (const part of [timeline, vector?.timeline]) part?.setPreview(false);
    },
  };
  const preview = createAnimationPreview({session, graph, canvas: previewCanvas, timeline: previewTimeline, clock, reference: assetReference});
  // The preview comes right after the graph, so its Escape is seen before the
  // canvas would use Escape to drop its pixel selection.
  parts.push(graph, preview, timeline, canvas);

  function mountVector() {
    if (vector) return;
    const vectorTimeline = createVectorTimeline({parent: regions.vectorTimeline, session, clock, onMessage: line => vector?.canvas.message(line),
      onGhostsChange: () => vector?.canvas.draw()});
    const vectorCanvas = createVectorCanvas({parent: regions.vectorCanvas, session,
      onInteract: () => vectorTimeline.stop(),
      onTogglePlay: () => preview.active ? preview.togglePause() : vectorTimeline.togglePlay(),
      ghosts: () => vectorTimeline.ghosts()});
    const panel = createVectorPanel({parent: vectorCanvas.panelHost, session, onInteract: () => vectorTimeline.stop(), onMessage: vectorCanvas.message});
    vector = {canvas: vectorCanvas, panel, timeline: vectorTimeline};
    // The timeline asks first, so Delete removes its selected keyframe while
    // it has focus; the canvas next, for the point of a polygon; the panel
    // last, for the selected shape.
    parts.push(vectorTimeline, vectorCanvas, panel);
  }
  // The components that take keys: the graph, the preview and those on show.
  function activeParts() {
    const shown = vectorShown() ? [vector.timeline, vector.canvas, vector.panel] : [timeline, canvas];
    const kinds = new Set([timeline, canvas, ...(vector ? [vector.timeline, vector.canvas, vector.panel] : [])]);
    return parts.filter(part => !kinds.has(part) || shown.includes(part));
  }
  function applyKind() {
    const vectorKind = vectorShown();
    regions.canvas.hidden = vectorKind;regions.timeline.hidden = vectorKind;
    regions.vectorCanvas.hidden = !vectorKind;regions.vectorTimeline.hidden = !vectorKind;
  }

  // In a vector animation the playhead, the selected shape and the
  // parameter sliders concern the vector components only (and the preview,
  // which draws with the sliders), and the playhead moves on every
  // animation frame while an edge plays. In a pixel animation the sliders
  // change every composite, so every part hears of them.
  const VECTOR_REASONS = new Set(['time', 'shape', 'parameters']);
  function notify(reason, extra = {}) {
    // An undo can remove the graph on show, or one the breadcrumb passes.
    const gone = path.findIndex(item => !(open && graphById(open.doc, item.graph)));
    if (gone >= 0) { path = path.slice(0, Math.max(1, gone));shownGraph = path.at(-1).graph; }
    if (!open || !graphById(open.doc, shownGraph)) { shownGraph = 0;path = [{graph: 0, layer: null}]; }
    // An edit, undo or reload can remove the selected item.
    if (selection && !exists(selection)) selection = null;
    if (selection?.kind === 'edge' && selection.id !== activeEdge) { activeEdge = selection.id;frameIndex = 0;playhead = 0;shapeIndex = null; }
    if (activeEdge !== null && !exists({kind: 'edge', id: activeEdge})) { activeEdge = null;frameIndex = 0;playhead = 0;shapeIndex = null; }
    if (session.shape === null) shapeIndex = null;
    // A value outlives its parameter only until the next event, so a new
    // parameter of the same name starts at its default.
    const known = parameterEntries();
    for (const key of [...parameterValues.keys()]) if (!known.has(key)) parameterValues.delete(key);
    const event = {reason, doc: session.doc, asset: session.asset, selection: session.selection, frame: session.frame,
      time: session.time, shape: session.shape, graph: session.graph, layer: session.layer, ...extra};
    const vectorParts = vector ? [vector.timeline, vector.canvas, vector.panel] : [];
    if (reason === 'parameters') vectorParts.push(preview);
    const routed = VECTOR_REASONS.has(reason) && !(reason === 'parameters' && open && !isVectorDocument(open.doc));
    for (const part of parts) if (!routed || vectorParts.includes(part)) part.update?.(event);
    for (const listener of listeners) listener(event);
    remember();
  }
  // Stores where the open animation is, when that changed.
  function remember() {
    if (!open) return;
    const next = {folder: open.folder, path: open.path, edge: session.edge, step: session.frame?.index ?? 0};
    if (place && Object.keys(next).every(key => place[key] === next[key])) return;
    place = next;
    try { storage?.setItem(PLACE_KEY, JSON.stringify(place)); } catch {}
  }
  function status() {
    onStatus({dirty, saving: Boolean(savePromise), conflict: Boolean(conflict), error: conflict || saveError?.message || null});
  }
  function changed(reason, extra) {
    editVersion++;dirty = true;
    renderDocument();notify(reason, extra);status();
    noticeFormat();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => save(), AUTOSAVE_DELAY);
  }
  function historyStep(apply, reason) {
    if (!open || conflict) return false;
    const entry = apply(open.history, open.doc);
    if (!entry) return false;
    composites.painted(entry.frames.keys());
    // A step made in another graph shows that graph, where it was left.
    const where = graphOfEntry.get(entry);
    if (where !== undefined && where !== session.graph && graphById(open.doc, where)) session.setGraph(where);
    changed(reason, {entry});
    return true;
  }

  // The notice of 6.10 shows with the first edit in the session that takes a
  // document opened in format 1 to format 2, which the save after it writes.
  // Shown with the edit, it moves the editor down as the result of that tap
  // or drag; shown when the save landed, it moved the tools and the stage
  // under the next one. An undo back to format 1 closes it.
  function noticeFormat() {
    if (!open?.v1) return;
    const key = keyOf(open);
    if (noticeKey === key && isV1Representable(open.doc)) { showNotice(null);return; }
    if (noticed.has(key)) return;
    const notice = formatNotice(open.doc);
    if (notice) { noticed.add(key);showNotice(notice, open); }
  }

  // Saving -----------------------------------------------------------------

  // Posts the whole file with the last known revision. Only one request runs
  // at a time; an edit made while it runs is saved by a second request.
  function save({keepalive = false} = {}) {
    clearTimeout(saveTimer);saveTimer = null;
    // A stroke paints into the frame before it is recorded. Saving now would
    // write pixels that Escape can still take back, so the save waits for the
    // gesture to end. An unload cannot wait.
    if (!keepalive && canvas.drawing) { saveTimer = setTimeout(() => save(), AUTOSAVE_DELAY); return savePromise ?? Promise.resolve(); }
    if (savePromise) { saveAgain = true; return savePromise; }
    if (!open || !dirty || conflict) return Promise.resolve();
    const target = open, version = editVersion;
    savePromise = (async () => {
      try {
        const bytes = encodeAnimation(target.doc);
        const init = keepalive && bytes.length <= KEEPALIVE_LIMIT ? {keepalive: true} : {};
        const result = await api('animation?' + query({folder: target.folder, path: target.path, revision: target.revision}), bytes, true, init);
        target.revision = result.revision;
        if (open === target && editVersion === version) dirty = false;
        saveError = null;
        const item = items.find(entry => keyOf(entry) === keyOf(target));
        if (item) item.revision = result.revision;
        onSaved({folder: target.folder, path: target.path, revision: result.revision});
      } catch (error) {
        if (error.status === 409) conflict = error.message;
        else { saveError = error; onError(error); }
      }
    })().finally(() => {
      savePromise = null;
      renderDocument();status();offerFlatten();
      if (saveAgain) { saveAgain = false; if (dirty && !conflict && !saveError) return save(); }
    });
    status();
    return savePromise;
  }
  // Saves now and waits for every request in flight. With `settle`, a
  // transform pending on the canvas is applied first: when the animation is
  // left, copied or the app may be closing. A background save (the
  // animator's sync) leaves it pending.
  async function flush({settle = false, ...options} = {}) {
    if (settle) session.settle();
    await save(options);
    while (savePromise) await savePromise;
  }
  // Before the open document is replaced. Returns false when the user keeps a
  // document that could not be saved.
  async function leaveOpen() {
    if (!open) return true;
    await flush({settle: true});
    if (!dirty) return true;
    const reason = conflict ? 'changed on disk' : 'could not be saved';
    return confirm(`${open.name} ${reason}. Discard its unsaved changes?`);
  }
  function setOpen(next, reason = next ? 'open' : 'close') {
    clearTimeout(saveTimer);saveTimer = null;
    open = next;dirty = false;conflict = null;saveError = null;editVersion++;selection = null;
    activeEdge = null;frameIndex = 0;playhead = 0;shapeIndex = null;
    shownGraph = 0;path = [{graph: 0, layer: null}];places.clear();pending = null;composites.clear();
    // The animation opens on the edge and step it was left at, in its graph.
    if (next && place?.folder === next.folder && place.path === next.path && edgeById(next.doc, place.edge)) {
      shownGraph = graphIdOf(next.doc, graphOfEdge(next.doc, place.edge));
      if (shownGraph !== 0) path.push({graph: shownGraph, layer: null});
      selection = {kind: 'edge', id: place.edge};activeEdge = place.edge;
      frameIndex = Number.isInteger(place.step) ? place.step : 0;
    }
    // A reload keeps the sliders of the parameters that are still there,
    // the active layers and the eyes and locks.
    if (reason !== 'reload') { parameterValues.clear();activeLayers.clear();layerViews.clear(); }
    if (next) selectedKey = keyOf(next);
    if (next && next.v1 === undefined) next.v1 = !isVectorDocument(next.doc) && isV1Representable(next.doc);
    if (!next || keyOf(next) !== noticeKey) showNotice(null);
    if (next && isVectorDocument(next.doc)) mountVector();
    applyKind();
    renderList();renderDocument();notify(reason);status();
  }
  // A format 2 file decodes in full, but this editor cannot edit all of it
  // yet (docs/animation-suite.md 6.10): opening one then fails with the
  // refusal and leaves the file as it is.
  async function load(item) {
    const result = await api('animation?' + query({folder: item.folder, path: item.path}));
    const doc = decodeAnimation(result.bytes), refusal = editRefusal(doc);
    if (refusal) throw new Error(refusal);
    return {doc, revision: result.revision};
  }
  async function reload() {
    if (!open) return;
    const target = open, {doc, revision} = await load(target);
    if (open !== target) return;
    setOpen({...target, doc, revision, history: newHistory()}, 'reload');
  }
  // Writes the open document over whatever is on disk now, or as a new file
  // when it was deleted.
  async function overwrite() {
    if (!open) return;
    const target = open;
    let revision = 'new';
    try { revision = (await api('animation?' + query({folder: target.folder, path: target.path}))).revision; } catch {}
    if (open !== target) return;
    target.revision = revision;conflict = null;dirty = true;
    await flush();
  }

  // The list -----------------------------------------------------------------

  async function refresh() {
    const version = ++listVersion;
    const result = await api('animations');
    if (version !== listVersion) return;
    items = result.items;folders = result.folders?.length ? result.folders : [{id: 'project', name: 'project'}];
    renderList();if (!open) renderDocument();
  }
  function selectedItem() {
    return items.find(item => keyOf(item) === selectedKey) ?? null;
  }
  async function openItem(item) {
    selectedKey = keyOf(item);renderList();
    if (item.error || (open && keyOf(open) === keyOf(item))) return;
    if (!await leaveOpen()) { selectedKey = open && keyOf(open);renderList();return; }
    const version = ++openVersion;
    const {doc, revision} = await load(item);
    if (version !== openVersion) return;
    // The old document stayed editable while the file loaded.
    if (dirty && !await leaveOpen()) { selectedKey = open && keyOf(open);renderList();return; }
    if (version !== openVersion) return;
    setOpen({folder: item.folder, path: item.path, name: item.name, revision, doc, history: newHistory()});
  }
  async function create({name, folder, format, width, height, fps, template = 'empty'}) {
    checkAnimationName(name);
    const composition = template === 'composition' && format !== VECTOR;
    const doc = composition ? compositionDocument({format, width, height, fps}) : newAnimation({format, width, height, fps});
    if (!await leaveOpen()) return false;
    const path = name + EXTENSION;
    const result = await api('animation?' + query({folder, path, revision: 'new'}), encodeAnimation(doc), true);
    setOpen({folder, path, name, revision: result.revision, doc, history: newHistory()});
    if (composition) {
      session.select({kind: 'edge', id: doc.edges[0].id});
      canvas.message(COMPOSITION_HINT);
    }
    await refresh();
    return true;
  }
  async function rename(item, name) {
    if (name === item.name) return;
    const isOpen = open && keyOf(open) === keyOf(item);
    if (isOpen) await flush();
    const renamed = await api('animation-rename', {folder: item.folder, path: item.path, name});
    if (isOpen && open && keyOf(open) === keyOf(item)) Object.assign(open, {path: renamed.path, name: renamed.name});
    if (selectedKey === keyOf(item)) selectedKey = keyOf(renamed);
    await refresh();renderDocument();notify('rename');
  }
  async function duplicate(item) {
    if (open && keyOf(open) === keyOf(item)) await flush({settle: true});
    const directory = item.path.slice(0, item.path.lastIndexOf('/') + 1);
    const siblings = items.filter(entry => entry.folder === item.folder && entry.path.startsWith(directory) && !entry.path.slice(directory.length).includes('/'));
    const name = uniqueName(item.name + ' copy', siblings.map(entry => entry.name));
    const copy = await api('animation-duplicate', {folder: item.folder, path: item.path, name});
    await refresh();
    await openItem(items.find(entry => keyOf(entry) === keyOf(copy)) ?? copy);
  }
  // The format notice (6.10) under the document header, with a button for
  // Duplicate as flattened; `text` null hides it.
  // One line; "details" shows the whole text below it.
  function showNotice(text, target = null) {
    noticeKey = text ? keyOf(target) : null;
    noticeBox.hidden = !text;
    noticeBox.querySelector('[data-notice-text]').textContent = text ?? '';
    showNoticeDetails(false);
  }
  function showNoticeDetails(shown) {
    noticeBox.querySelector('[data-notice-text]').hidden = !shown;
    noticeBox.querySelector('[data-notice-details]').setAttribute('aria-expanded', String(shown));
  }
  noticeBox.querySelector('[data-notice-details]').onclick = () => showNoticeDetails(noticeBox.querySelector('[data-notice-text]').hidden);
  noticeBox.querySelector('[data-notice-dismiss]').onclick = () => showNotice(null);
  noticeBox.querySelector('[data-notice-flat]').onclick = async () => {
    const item = open && items.find(entry => keyOf(entry) === keyOf(open));
    if (!item) return;
    try { await duplicateFlattened(item);showNotice(null); } catch (error) { onError(error); }
  };
  // Duplicate as flattened (6.10): "<name> flat", a format 1 file beside the
  // item in which every step of every main edge is one drawing, the step's
  // composite at the default parameters, for builds that cannot open
  // format 2. The open document is flattened as the stage shows it, unsaved
  // edits included. Returns the new list item; the open animation stays.
  // The list offers Duplicate as flattened for the open animation once
  // format 1 no longer holds it. Checked after each save rather than each
  // edit, which keeps strokes cheap.
  let offered = false;
  function offerFlatten() {
    const offer = Boolean(open) && flattenable({folder: open.folder, path: open.path});
    if (offer !== offered) { offered = offer;renderList(); }
  }
  // Whether an item offers Duplicate as flattened: a format 2 file, or the
  // open animation once format 1 no longer holds it.
  function flattenable(item) {
    if (item.error) return false;
    if (open && keyOf(open) === keyOf(item) && !isVectorDocument(open.doc)) return !isV1Representable(open.doc);
    return item.version === 2;
  }
  async function duplicateFlattened(item) {
    const isOpen = open && keyOf(open) === keyOf(item);
    if (isOpen) session.settle();
    const bytes = encodeAnimation(flatten(isOpen ? open.doc : (await load(item)).doc));
    const directory = item.path.slice(0, item.path.lastIndexOf('/') + 1);
    const siblings = items.filter(entry => entry.folder === item.folder && entry.path.startsWith(directory) && !entry.path.slice(directory.length).includes('/'));
    const name = uniqueName(item.name + ' flat', siblings.map(entry => entry.name)), path = directory + name + EXTENSION;
    await api('animation?' + query({folder: item.folder, path, revision: 'new'}), bytes, true);
    await refresh();
    return items.find(entry => entry.folder === item.folder && entry.path === path) ?? {folder: item.folder, path, name};
  }
  async function remove(item) {
    if (!confirm([`Delete ${item.name}?`, deleteNote].filter(Boolean).join(' '))) return;
    const isOpen = open && keyOf(open) === keyOf(item);
    if (isOpen) {
      // The file is going away, so pending edits are not saved first.
      clearTimeout(saveTimer);saveTimer = null;
      while (savePromise) await savePromise;
    }
    try {
      await api('animation-delete', {folder: item.folder, path: item.path});
    } catch (error) {
      // The file is still there, so its pending edits are saved after all.
      if (isOpen && open && keyOf(open) === keyOf(item) && dirty) saveTimer = setTimeout(() => save(), AUTOSAVE_DELAY);
      throw error;
    }
    if (isOpen && open && keyOf(open) === keyOf(item)) setOpen(null);
    if (selectedKey === keyOf(item)) selectedKey = null;
    await refresh();
  }
  async function useInTimeline(item) {
    if (open && keyOf(open) === keyOf(item)) await flush({settle: true});
    await onUseInTimeline?.(item);
  }
  // The file is saved first, so the export has the latest edits.
  async function exportItem(item) {
    if (open && keyOf(open) === keyOf(item)) await flush({settle: true});
    await onExport?.(item);
  }

  function renderList() {
    const host = $('[data-items]'), focused = host.contains(document.activeElement);
    const groups = groupByFolder(items, folders);
    const headings = groups.length > 1;
    host.innerHTML = groups.map(({folder, items: entries}) => `<section class="anim-folder">
      ${headings ? `<h3>${text(folder.name)}</h3>` : ''}
      ${entries.map(item => {
        const selected = keyOf(item) === selectedKey;
        return `<div class="anim-item" data-key="${text(keyOf(item))}">
          <button class="anim-item-name" data-open aria-pressed="${selected}" title="${text(item.library + '/' + item.path)}">${text(item.name)}</button>
          ${item.error ? `<p class="anim-item-error">${text(item.error)}</p>` : ''}
          ${selected ? `<div class="anim-item-actions"><button class="anim-icon-button" data-rename aria-label="Rename" title="Rename">${icon('pen')}</button><button class="anim-icon-button" data-duplicate aria-label="Duplicate" title="Duplicate">${icon('copy')}</button>${flattenable(item) ? `<button class="anim-icon-button" data-duplicate-flat aria-label="Duplicate as flattened" title="Duplicate as flattened: every step becomes one drawing, in format 1 for older builds">${icon('stacked-frames')}</button>` : ''}${onExport ? `<button class="anim-icon-button" data-export aria-label="Export" title="Export as a .grainanim file">${icon('upload-simple')}</button>` : ''}<button class="anim-icon-button danger" data-delete aria-label="Delete" title="Delete">${icon('trash')}</button>${onUseInTimeline ? `<button data-use ${item.error ? 'disabled' : ''}>Use in timeline</button>` : ''}</div>` : ''}
        </div>`;
      }).join('')}
    </section>`).join('') || '';
    if (!items.length) host.insertAdjacentHTML('beforeend', '<p class="anim-empty">No animations yet.</p>');
    if (focused) host.querySelector('.anim-item-name[aria-pressed="true"]')?.focus({preventScroll: true});
  }
  function renderDocument() {
    const host = $('[data-document]');
    applyPanels();
    if (!open) {
      host.innerHTML = `<p class="anim-empty">${items.length ? 'Select an animation to open it.' : 'Create an animation to start drawing.'}</p>`;
      return;
    }
    const {doc} = open;
    const toggle = (kind, label) => `<button class="anim-icon-button anim-panel-toggle" data-toggle-panel="${kind}" aria-pressed="${!hidden[kind]}" aria-label="${label}" title="${hidden[kind] ? 'Show' : 'Hide'} the ${label.toLowerCase()}">${icon(kind === 'list' ? 'list' : 'animation-graph')}</button>`;
    const resizeTitle = isVectorDocument(doc) ? 'Change the canvas size around an anchor; the shapes keep their place there' : 'Pad or crop every frame around an anchor';
    const rate = isVectorDocument(doc) ? '' : `<button data-rate-change title="Change drawings per second, keep timing: every drawing stays on screen as long as before" ${conflict ? 'disabled' : ''}>Drawing rate…</button>`;
    host.innerHTML = `${collapsible ? toggle('list', 'Animations') : ''}<div class="anim-document-title"><h2>${text(open.name)}</h2><span class="anim-document-size">${doc.width} × ${doc.height} ${doc.format}</span>
      <button data-resize-canvas title="${resizeTitle}" ${conflict ? 'disabled' : ''}>Resize canvas…</button>${rate}</div>
      ${breadcrumb()}
      ${parametersButton()}
      ${collapsible ? toggle('graph', 'Graph') : ''}
      ${conflict ? `<div class="anim-conflict" role="alert"><p>${text(conflict)}</p><button data-reload>Reload</button><button data-overwrite>Overwrite</button></div>` : ''}`;
    if (graphMenu.open) renderGraphMenu();
    if (parametersMenu.open) placeParametersMenu();
  }
  // The breadcrumb of the graph on show (6.6), "Main › walk": each part but
  // the last goes back to its graph, and the last, the graph on show, opens
  // the subgraph list (the switcher). A vector animation has no subgraphs.
  function breadcrumb() {
    if (!open || isVectorDocument(open.doc)) return '';
    const names = path.map(step => step.graph === 0 ? 'Main' : graphById(open.doc, step.graph)?.name ?? '?');
    return `<nav class="anim-breadcrumb" aria-label="Graph on show">${names.map((name, index) => index === names.length - 1
      ? `<button data-graph-menu aria-current="page" aria-haspopup="dialog" aria-expanded="${graphMenu.open}" title="All subgraphs: open, rename, duplicate or delete one, or make a new one">${text(name)} <span aria-hidden="true">▾</span></button>`
      : `<button data-graph-crumb="${path[index].graph}" title="Back to ${text(name)}">${text(name)}</button><span aria-hidden="true">›</span>`).join('')}</nav>`;
  }

  // The subgraph list (6.6, the switcher): Main and every subgraph, with how
  // often it is used; a subgraph's "…" opens Rename, Duplicate and Delete,
  // which is refused, with the uses written out, while a layer plays it.
  // New subgraph adds one with a clip layer for it in the graph on show.
  // `expanded` is the subgraph whose actions show; `message` the last
  // refusal or result.
  const graphMenu = {open: false, expanded: null, message: '', doc: null};
  const graphPanel = $('[data-graph-menu-panel]');
  function graphMenuContent() {
    const d = open.doc, can = !conflict, uses = id => graphUses(d, id).length;
    const used = id => uses(id) ? `used ${uses(id) === 1 ? 'once' : `${uses(id)} times`}` : 'not used';
    const refusal = make => { try { make();return null; } catch (error) { return error.message; } };
    const rows = (d.graphs ?? []).map(graph => {
      const expanded = graphMenu.expanded === graph.id, refused = refusal(() => deleteSubgraph(d, graph.id));
      return `<div class="anim-graph-row"><button class="anim-graph-open" data-graph-open="${graph.id}" ${shownGraph === graph.id ? 'aria-current="true"' : ''} title="Open ${text(graph.name)}">${text(graph.name)}</button>
        <span class="anim-graph-uses">${used(graph.id)}</span>
        <button class="anim-icon-button" data-graph-more="${graph.id}" aria-expanded="${expanded}" aria-label="Rename, duplicate or delete ${text(graph.name)}" title="Rename, duplicate or delete ${text(graph.name)}">${icon('dots-three')}</button></div>
        ${expanded ? `<div class="anim-graph-actions">
          <label class="anim-layer-rename">Name<input data-graph-rename="${graph.id}" maxlength="64" autocomplete="off" value="${text(graph.name)}" ${can ? '' : 'disabled'}></label>
          <div class="anim-popover-row"><button class="anim-choice" data-graph-duplicate="${graph.id}" title="A copy of ${text(graph.name)} that shares its drawings; nothing plays it yet" ${can ? '' : 'disabled'}>Duplicate</button>
          <button class="anim-choice" data-graph-delete="${graph.id}" title="${text(refused ?? `Delete ${graph.name} and the drawings only it shows (undo brings it back)`)}" ${can && !refused ? '' : 'disabled'}>Delete</button></div>
          ${refused ? `<p class="anim-popover-note" data-graph-refusal>${text(refused)}</p>` : ''}</div>` : ''}`;
    });
    return `${graphMenu.message ? `<p class="anim-popover-note anim-graph-message" role="status" data-graph-message>${text(graphMenu.message)}</p>` : ''}
      <div class="anim-graph-list">
        <div class="anim-graph-row"><button class="anim-graph-open" data-graph-open="0" ${shownGraph === 0 ? 'aria-current="true"' : ''} title="Open the main graph">Main</button><span class="anim-graph-uses">the animation</span></div>
        ${rows.join('') || '<p class="anim-popover-note">No subgraphs yet.</p>'}
      </div>
      <div class="anim-popover-row anim-graph-new"><label class="anim-layer-rename">New<input data-graph-new-name maxlength="64" autocomplete="off" value="${text(newSubgraphName(d))}" aria-label="Name of the new subgraph" ${can ? '' : 'disabled'}></label>
        <button class="anim-choice" data-graph-new title="A subgraph with a state start, a 1-step loop and a blank drawing, played by a new clip layer of the graph on show" ${can ? '' : 'disabled'}>New subgraph</button></div>`;
  }
  function renderGraphMenu() {
    // It belongs to the animation it was opened in.
    const button = $('[data-graph-menu]');
    if (!graphMenu.open || !open || !button || graphMenu.doc !== open.doc) { graphPanel.hidden = true;graphPanel.replaceChildren();graphMenu.open = false;return; }
    graphPanel.innerHTML = graphMenuContent();
    graphPanel.hidden = false;
    const box = button.getBoundingClientRect(), top = Math.round(box.bottom + 4);
    graphPanel.style.top = top + 'px';
    graphPanel.style.maxHeight = Math.max(160, (globalThis.innerHeight ?? 800) - top - 8) + 'px';
    graphPanel.style.left = Math.max(8, Math.min(Math.round(box.left), (globalThis.innerWidth ?? 1024) - graphPanel.offsetWidth - 8)) + 'px';
  }
  function setGraphMenu(next) {
    graphMenu.open = next;graphMenu.expanded = null;graphMenu.message = '';graphMenu.doc = open?.doc ?? null;
    $('[data-graph-menu]')?.setAttribute('aria-expanded', String(next));
    renderGraphMenu();
  }
  // A subgraph edit from the list: one undo step; a refusal is written in the list.
  function graphEdit(make, done = () => {}) {
    try {
      const edit = make(open.doc), result = session.edit(edit.change, edit);
      graphMenu.message = '';
      if (result) done(result);
    } catch (error) { graphMenu.message = error.message || String(error); }
    renderGraphMenu();
  }
  function newSubgraphHere() {
    const name = graphPanel.querySelector('[data-graph-new-name]')?.value.trim() ?? '', graph = graphById(open.doc, session.graph);
    const active = graph && layerById(graph, session.layer), at = active ? graph.layers.indexOf(active) + 1 : undefined;
    graphEdit(d => newSubgraph(d, session.graph, {name: name || undefined, at}), result => {
      setGraphMenu(false);
      session.selectLayer(result.layer);
    });
  }
  graphPanel.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button || button.disabled || !open) return;
    const id = name => Number(button.dataset[name]);
    if (button.dataset.graphOpen !== undefined) { setGraphMenu(false);session.setGraph(id('graphOpen')); }
    else if (button.dataset.graphMore !== undefined) { graphMenu.expanded = graphMenu.expanded === id('graphMore') ? null : id('graphMore');graphMenu.message = '';renderGraphMenu(); }
    else if (button.dataset.graphDuplicate !== undefined) graphEdit(d => duplicateSubgraph(d, id('graphDuplicate')), result => {
      graphMenu.expanded = result.graph;graphMenu.message = `Duplicated as ${graphById(open.doc, result.graph)?.name}; nothing plays it yet.`;
    });
    else if (button.dataset.graphDelete !== undefined) {
      const name = graphById(open.doc, id('graphDelete'))?.name;
      graphEdit(d => deleteSubgraph(d, id('graphDelete')), () => { graphMenu.expanded = null;graphMenu.message = `Deleted ${name}; undo brings it back.`; });
    }
    else if (button.matches('[data-graph-new]')) newSubgraphHere();
  });
  graphPanel.addEventListener('change', event => {
    const input = event.target;
    if (!open || input.dataset.graphRename === undefined) return;
    const graph = graphById(open.doc, Number(input.dataset.graphRename));
    if (graph && input.value.trim() !== graph.name) graphEdit(d => renameSubgraph(d, graph.id, input.value));
  });
  graphPanel.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault();event.stopPropagation();setGraphMenu(false);$('[data-graph-menu]')?.focus({preventScroll: true});return; }
    if (event.key !== 'Enter') return;
    if (event.target.matches?.('[data-graph-new-name]')) { event.preventDefault();newSubgraphHere(); }
    else if (event.target.matches?.('[data-graph-rename]')) { event.preventDefault();event.target.blur(); }
  });
  // A press outside the list closes it; the switcher's own press toggles it.
  const outsideGraphMenu = event => {
    if (graphMenu.open && !graphPanel.contains(event.target) && !event.target.closest?.('[data-graph-menu]') && !event.target.closest?.('.studio-dropdown')) setGraphMenu(false);
  };
  document.addEventListener('pointerdown', outsideGraphMenu, true);

  // Parameters (6.8): the header's Parameters button opens a panel with the
  // parameters of the graph on show, each with a preview slider, and the
  // assignments of the active layer. It stays open while the stage, the dope
  // sheet and Play graph are used, so a slider shows what it does there.
  const parametersMenu = {open: false};
  const parametersPanel = $('[data-parameters-panel]');
  const shownPixelGraph = () => open && !isVectorDocument(open.doc) ? graphById(open.doc, session.graph) : null;
  function parametersButton() {
    const graph = shownPixelGraph();
    if (!graph) return '';
    const count = (graph.parameters ?? []).length;
    // An icon with the count, so the header keeps to one line on an iPad on its side.
    return `<button class="anim-icon-button anim-parameters-open" data-parameters-open aria-haspopup="dialog" aria-expanded="${parametersMenu.open}" aria-label="Parameters"
      title="Parameters of ${graph === open.doc ? 'the animation' : text(graph.name)}: numbers the program passes, and what the active layer does with them">${icon('sliders-horizontal')}${count ? `<span class="anim-parameters-count">${count}</span>` : ''}</button>`;
  }
  function placeParametersMenu() {
    const button = $('[data-parameters-open]');
    if (!parametersMenu.open || !button) { parametersPanel.hidden = true;parametersMenu.open = false;return; }
    parametersPanel.hidden = false;
    const box = button.getBoundingClientRect(), top = Math.round(box.bottom + 4), width = globalThis.innerWidth ?? 1024;
    parametersPanel.style.top = top + 'px';
    parametersPanel.style.maxHeight = Math.max(160, (globalThis.innerHeight ?? 800) - top - 8) + 'px';
    parametersPanel.style.left = Math.max(8, Math.min(Math.round(box.left), width - parametersPanel.offsetWidth - 8)) + 'px';
  }
  function setParametersMenu(next) {
    parametersMenu.open = Boolean(next) && Boolean(shownPixelGraph());
    $('[data-parameters-open]')?.setAttribute('aria-expanded', String(parametersMenu.open));
    parametersPanel.querySelector('[data-parameters-message]').textContent = '';
    if (parametersMenu.open) pixelParameters.update({reason: 'open-panel'});
    placeParametersMenu();
  }
  // A layer property as the assignment list names it: "X", "State", or
  // "gaze of head" for a parameter of its subgraph.
  function propertyLabel(property) {
    if (!property.startsWith('param.')) return PROPERTY_NAMES[property] ?? property;
    const layer = layerById(shownPixelGraph() ?? {layers: []}, session.layer), child = layer && graphById(open.doc, layer.graph);
    return `${property.slice(6)} of ${child?.name ?? 'its subgraph'}`;
  }
  const runEdit = make => { const edit = make(open.doc);return session.edit(edit.change, edit); };
  const activeLayer = () => { const graph = shownPixelGraph();return graph ? layerById(graph, session.layer) : null; };
  const pixelAdapter = {
    graph: () => { const graph = shownPixelGraph();return graph && {parameters: graph.parameters ?? []}; },
    value: name => session.graphParameters()[name],
    setValue: (name, value) => session.setParameterValue(name, value),
    add: () => runEdit(d => addGraphParameter(d, session.graph))?.parameter,
    set: (name, changes) => runEdit(d => setGraphParameter(d, session.graph, name, changes)),
    rename: (name, next) => runEdit(d => renameGraphParameter(d, session.graph, name, next)),
    remove: name => runEdit(d => deleteGraphParameter(d, session.graph, name)),
    check: (name, except) => checkGraphParameterName(shownPixelGraph(), name, except),
    removeQuestion(name) {
      const uses = parameterUses(open.doc, session.graph, name);
      return uses.length ? `Delete ${name}? ${uses.join(', ')} ${uses.length === 1 ? 'uses' : 'use'} it, and ${uses.length === 1 ? 'that goes' : 'those go'} with it.` : null;
    },
    target: activeLayer,
    properties: () => assignableProperties(open.doc, activeLayer()),
    assign: (property, parameter, factor) => runEdit(d => addLayerAssignment(d, session.graph, session.layer, property, parameter, factor)),
    setFactor: (property, parameter, factor) => runEdit(d => setLayerAssignmentFactor(d, session.graph, session.layer, property, parameter, factor)),
    unassign: (property, parameter) => runEdit(d => removeLayerAssignment(d, session.graph, session.layer, property, parameter)),
    emptyNote: 'A parameter is a number the program passes when it plays the animation (the main graph\'s), or that a clip or live layer passes to its subgraph. Assign it to a property of a layer, then move its slider here to see what it does on the stage, in the dope sheet and in Play graph.',
    assignNote: 'Add a parameter above to assign it to a property of this layer.',
  };
  const parameterPanel = createParameterPanel({parameters: parametersPanel.querySelector('[data-pixel-parameters]'), assignments: parametersPanel.querySelector('[data-pixel-assignments]'),
    session, adapter: pixelAdapter, propertyName: propertyLabel, assignHeading: 'Active layer',
    onMessage: line => { parametersPanel.querySelector('[data-parameters-message]').textContent = line; }});
  // The panel follows the view's events like a component, while it is open.
  const pixelParameters = {
    update(event) {
      if (['open', 'close', 'reload'].includes(event.reason)) parametersPanel.querySelector('[data-parameters-message]').textContent = '';
      if (!parametersMenu.open) { if (['open', 'close'].includes(event.reason)) parameterPanel.update(event);return; }
      if (!shownPixelGraph()) { setParametersMenu(false);return; }
      const layer = activeLayer(), heading = parametersPanel.querySelector('[data-assignment-heading]');
      if (heading) heading.textContent = layer ? `Layer ${layerLabel(shownPixelGraph(), layer)}: assigned parameters` : 'Active layer';
      parameterPanel.update(event.reason === 'open-panel' ? {reason: 'edit'} : event);
      placeParametersMenu();
    },
  };
  parts.push(pixelParameters);
  parametersPanel.addEventListener('click', event => {
    if (event.target.closest('[data-parameters-close]')) { setParametersMenu(false);$('[data-parameters-open]')?.focus({preventScroll: true}); }
  });
  parametersPanel.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.target.matches?.('[data-parameter-name]')) { event.preventDefault();event.stopPropagation();setParametersMenu(false); }
  });
  function applyPanels() {
    parent.classList.toggle('anim-list-hidden', collapsible && Boolean(open) && hidden.list);
    parent.classList.toggle('anim-graph-hidden', collapsible && Boolean(open) && hidden.graph);
  }
  function togglePanel(kind) {
    hidden[kind] = !hidden[kind];
    try { storage?.setItem(`studio-anim-${kind}-hidden`, String(hidden[kind])); } catch {}
    renderDocument();
    // The canvas and the graph measure their regions on the next frame.
    shownCanvas().draw();
  }

  // Events -------------------------------------------------------------------

  const guard = fn => (...args) => Promise.resolve().then(() => fn(...args)).catch(error => onError(error));
  function startRename(item, node) {
    const button = node.querySelector('[data-open]');
    const input = document.createElement('input');
    input.className = 'anim-rename';input.value = item.name;input.maxLength = 64;input.setAttribute('aria-label', 'Animation name');
    button.replaceWith(input);input.focus();input.select();
    let finished = false;
    const finish = guard(async cancel => {
      if (finished) return;
      finished = true;
      const name = input.value.trim();
      try {
        if (!cancel && name && name !== item.name) await rename(item, name);
      } finally { renderList();parent.querySelector('.anim-item-name[aria-pressed="true"]')?.focus({preventScroll: true}); }
    });
    input.onkeydown = event => {
      if (event.key === 'Enter' || event.key === 'Escape') { event.preventDefault();finish(event.key === 'Escape'); }
    };
    input.onblur = () => finish(false);
  }
  $('[data-items]').onclick = guard(async event => {
    const node = event.target.closest('.anim-item');
    const item = node && items.find(entry => keyOf(entry) === node.dataset.key);
    if (!item) return;
    if (event.target.closest('[data-open]')) {
      await openItem(item);
      // Where the list lies over the drawing (stacked layouts), picking an
      // animation puts it away again.
      if (collapsible && open && !hidden.list && globalThis.getComputedStyle?.(regions.list).position === 'absolute') togglePanel('list');
    }
    else if (event.target.closest('[data-rename]')) startRename(item, node);
    else if (event.target.closest('[data-duplicate]')) await duplicate(item);
    else if (event.target.closest('[data-duplicate-flat]')) await duplicateFlattened(item);
    else if (event.target.closest('[data-use]')) await useInTimeline(item);
    else if (event.target.closest('[data-export]')) await exportItem(item);
    else if (event.target.closest('[data-delete]')) await remove(item);
  });
  $('[data-document]').onclick = guard(async event => {
    const panel = event.target.closest('[data-toggle-panel]');
    if (panel) togglePanel(panel.dataset.togglePanel);
    else if (event.target.closest('[data-resize-canvas]')) openResizeDialog();
    else if (event.target.closest('[data-rate-change]')) openRateDialog();
    else if (event.target.closest('[data-graph-crumb]')) session.setGraph(Number(event.target.closest('[data-graph-crumb]').dataset.graphCrumb));
    else if (event.target.closest('[data-graph-menu]')) setGraphMenu(!graphMenu.open);
    else if (event.target.closest('[data-parameters-open]')) setParametersMenu(!parametersMenu.open);
    else if (event.target.closest('[data-reload]')) await reload();
    else if (event.target.closest('[data-overwrite]')) await overwrite();
  });

  const dialog = $('[data-new-dialog]'), form = $('[data-new-form]');
  function openNewDialog() {
    const select = form.elements.folder;
    select.innerHTML = folders.map(folder => `<option value="${text(folder.id)}">${text(folder.name)}</option>`).join('');
    select.value = open?.folder ?? folders[0]?.id ?? 'project';
    // A single folder needs no choice.
    $('[data-folder-field]').hidden = folders.length <= 1;
    const taken = items.filter(item => item.folder === select.value).map(item => item.name);
    form.elements.name.value = uniqueName('animation', taken);
    $('[data-new-error]').textContent = '';
    applyFormatChoice();
    dialog.showModal?.();
    form.elements.name.focus();form.elements.name.select();
  }
  // A vector animation has no drawings per second; its field is left out,
  // and disabled so its limits do not block the form.
  function applyFormatChoice() {
    const vectorKind = form.elements.format.value === VECTOR;
    $('[data-fps-field]').hidden = vectorKind;
    $('[data-template-field]').hidden = vectorKind;
    form.elements.fps.disabled = vectorKind;
    $('[data-vector-note]').hidden = !vectorKind;
  }
  form.elements.format.addEventListener('change', applyFormatChoice);
  $('[data-new]').onclick = guard(async () => { if (!items.length && !folders.length) await refresh();openNewDialog(); });
  $('[data-cancel]').onclick = () => dialog.close?.();
  // preventDefault must run during dispatch, or the method="dialog" form closes the dialog itself.
  form.onsubmit = event => { event.preventDefault();submitNew(); };
  const submitNew = guard(async () => {
    const values = form.elements, error = $('[data-new-error]');
    error.textContent = '';
    try {
      const created = await create({name: values.name.value.trim(), folder: values.folder.value, format: values.format.value,
        width: Number(values.width.value), height: Number(values.height.value), fps: Number(values.fps.value), template: values.template.value});
      if (created) dialog.close?.();
    } catch (failure) {
      error.textContent = failure.message || String(failure);
    }
  });

  // Resize (6.3): every frame is padded or cropped around an anchor, as one
  // undo step. Frames kept only for undo are resized too.
  function resizeCanvas({width, height, anchor = 'center'}) {
    if (!open) throw new Error('Open an animation first.');
    return session.edit(d => resizeAnimation(d, width, height, anchor), {frames: [...open.doc.pixels.keys()]});
  }
  const resizeDialog = $('[data-resize-dialog]'), resizeForm = $('[data-resize-form]');
  function openResizeDialog() {
    if (!open || conflict) return;
    resizeForm.elements.width.value = String(open.doc.width);
    resizeForm.elements.height.value = String(open.doc.height);
    resizeForm.elements.anchor.value = 'center';
    $('[data-resize-note]').textContent = isVectorDocument(open.doc) ? 'Changes the size of the canvas the shapes are placed on. The shapes stay at the anchor.'
      : 'Pads or crops every frame. The drawings stay at the anchor.';
    $('[data-resize-error]').textContent = '';
    resizeDialog.showModal?.();
    // On a touch screen focusing the field would bring up the keyboard.
    if (!globalThis.matchMedia?.('(pointer: coarse)').matches) { resizeForm.elements.width.focus();resizeForm.elements.width.select(); }
  }
  $('[data-resize-cancel]').onclick = () => resizeDialog.close?.();
  resizeForm.onsubmit = event => {
    event.preventDefault();
    const values = resizeForm.elements, error = $('[data-resize-error]');
    error.textContent = '';
    try {
      resizeCanvas({width: Number(values.width.value), height: Number(values.height.value), anchor: values.anchor.value});
      resizeDialog.close?.();
    } catch (failure) {
      error.textContent = failure.message || String(failure);
    }
  };

  // Change drawings per second, keep timing (docs/animation-suite.md 7.2):
  // ×2 and ×3 show every cel two or three times, ÷2 and ÷3 keep every second
  // or third step. One undo step over every edge; the current step keeps its
  // place in time. A refusal names its reason and leaves the dialog open.
  function changeRate(factor) {
    if (!open) throw new Error('Open an animation first.');
    const index = session.frame?.index ?? 0, k = factor > 1 ? factor : Math.round(1 / factor);
    const edit = changeDrawingRate(open.doc, factor);
    return session.edit(edit.change, {...edit, frameIndex: factor > 1 ? index * k : Math.floor(index / k)});
  }
  const rateDialog = $('[data-rate-dialog]');
  const rateLabel = factor => factor > 1 ? `×${factor}` : `÷${Math.round(1 / factor)}`;
  function openRateDialog() {
    if (!open || conflict || isVectorDocument(open.doc)) return;
    const fps = open.doc.fps;
    $('[data-rate-note]').textContent = `Now ${fps} drawings per second. Each step is shown more or fewer times, so every drawing stays on screen as long as before and motion gets finer or coarser.`;
    $('[data-rate-choices]').innerHTML = RATE_FACTORS.map((factor, index) => {
      const next = factor > 1 ? fps * factor : fps / Math.round(1 / factor);
      return `<button type="button" data-rate="${index}" title="${Number.isInteger(next) ? `${next} drawings per second` : ''}">${rateLabel(factor)}${Number.isInteger(next) ? ` · ${next} / s` : ''}</button>`;
    }).join('');
    $('[data-rate-error]').textContent = '';
    rateDialog.showModal?.();
  }
  $('[data-rate-cancel]').onclick = () => rateDialog.close?.();
  $('[data-rate-choices]').onclick = event => {
    const button = event.target.closest('[data-rate]');
    if (!button) return;
    try {
      changeRate(RATE_FACTORS[Number(button.dataset.rate)]);
      rateDialog.close?.();
    } catch (failure) {
      $('[data-rate-error]').textContent = failure.message || String(failure);
    }
  };

  // Undo and redo while focus is outside text fields. Returns true when the
  // key was handled.
  function handleKey(event) {
    if (event.defaultPrevented) return false;
    for (const part of activeParts()) if (part.handleKey?.(event)) return true;
    if (event.target?.closest?.('input,textarea,select,[contenteditable],dialog')) return false;
    const key = event.key.toLowerCase();
    if ((event.metaKey || event.ctrlKey) && !event.altKey && (key === 'z' || key === 'y')) {
      event.preventDefault();
      if (event.shiftKey || key === 'y') session.redo();else session.undo();
      return true;
    }
    return false;
  }
  // Keys typed inside the view never reach the timeline's global handler.
  parent.addEventListener('keydown', event => { handleKey(event);event.stopPropagation(); });

  // Draggable borders, as in the workspace dividers. Sizes are kept per browser.
  // Each is [custom property, smallest size, room left for the rest].
  const sizes = {graph: ['--anim-graph-width', 220, 480], graphHeight: ['--anim-graph-height', 140, 420]};
  function setSize(kind, value) {
    const [property, minimum, rest] = sizes[kind], box = parent.getBoundingClientRect();
    const maximum = (kind === 'graph' ? box.width : box.height) - rest;
    const size = Math.round(Math.max(minimum, Math.min(Math.max(minimum, maximum), value)));
    parent.style.setProperty(property, size + 'px');
    try { storage?.setItem('studio-' + property.slice(2), String(size)); } catch {}
  }
  for (const [property] of Object.values(sizes)) {
    try { const stored = Number(storage?.getItem('studio-' + property.slice(2)));if (stored > 0) parent.style.setProperty(property, stored + 'px'); } catch {}
  }
  for (const handle of parent.querySelectorAll('[data-resize="graph"]')) {
    // A stacked layout (portrait) puts the graph below the frames; its border
    // then lies flat and sets the graph's height instead of its width.
    const target = () => {
      const rect = handle.getBoundingClientRect();
      return rect.width > rect.height ? 'graphHeight' : 'graph';
    };
    const measure = kind => $('.anim-graph-area').getBoundingClientRect()[kind === 'graph' ? 'width' : 'height'];
    handle.onpointerdown = event => {
      if (event.button !== 0) return;
      event.preventDefault();
      const kind = target(), box = parent.getBoundingClientRect();
      const move = e => setSize(kind, kind === 'graph' ? box.right - e.clientX : box.bottom - e.clientY);
      const end = () => { document.removeEventListener('pointermove', move);document.removeEventListener('pointerup', end);document.removeEventListener('pointercancel', end); };
      document.addEventListener('pointermove', move);document.addEventListener('pointerup', end);document.addEventListener('pointercancel', end);
    };
    handle.onkeydown = event => {
      const kind = target(), keys = kind === 'graph' ? {ArrowLeft: 20, ArrowRight: -20} : {ArrowUp: 20, ArrowDown: -20};
      if (!(event.key in keys)) return;
      event.preventDefault();setSize(kind, measure(kind) + keys[event.key]);
    };
  }

  // The full dope sheet is as tall as its rows, up to a cap that its border
  // sets (6.1): at least MIN_FULL_HEIGHT and the bar (one or two rows), the
  // ruler and one row, and never so tall that the drawing row keeps less
  // than its least height. `timelineCap` is the cap the user set, stored per
  // browser; the one in use is clamped again whenever the bar or the screen
  // changes size, without changing the stored one.
  let timelineCap = null;
  try { const stored = Number(storage?.getItem('studio-anim-timeline-height'));if (stored > 0) timelineCap = stored; } catch {}
  const timelineHandle = $('[data-resize="timeline"]');
  const barHeight = () => regions.timeline.querySelector('[data-bar]')?.getBoundingClientRect().height ?? 0;
  const leastTimelineHeight = bar => { const s = sheetSizes();return Math.max(MIN_FULL_HEIGHT, Math.ceil(bar + s.ruler + s.row)); };
  function setTimelineHeight(value, {store = true} = {}) {
    const s = sheetSizes(), minimum = leastTimelineHeight(barHeight()), part = regions.timeline.getBoundingClientRect().height;
    const room = $('.anim-canvas-area').getBoundingClientRect().height - s.drawing;
    const size = Math.round(Math.max(minimum, Math.min(Math.max(minimum, part + room), value)));
    parent.style.setProperty('--anim-timeline-height', size + 'px');
    if (store) {
      timelineCap = size;
      try { storage?.setItem('studio-anim-timeline-height', String(size)); } catch {}
    }
    return size;
  }
  // Applies the stored cap within the limits the layout gives now; nothing
  // while the view is not laid out.
  const fitTimelineHeight = () => {
    timelineBar = barHeight();
    showTimelineHandle();
    if (timelineCap !== null && regions.timeline.getBoundingClientRect().height > 0) setTimelineHeight(timelineCap, {store: false});
  };
  // The border shows only while the rows of Full are taller than its least
  // cap, so that a drag changes its height. With one row (one drawing layer,
  // as in every format 1 file) the part keeps the height of its content
  // whatever the cap, and the border would seem to do nothing. `timelineBar`
  // is the bar's height as last laid out, so a document change reads no
  // layout.
  let timelineBar = 0;
  function showTimelineHandle() {
    const s = sheetSizes();
    timelineHandle.hidden = Math.ceil(timelineBar + s.ruler + timeline.sheet.rowCount * s.row) <= leastTimelineHeight(timelineBar);
  }
  session.subscribe(({reason}) => { if (['open', 'close', 'reload', 'edit', 'undo', 'redo', 'select'].includes(reason)) showTimelineHandle(); });
  showTimelineHandle();
  if (timelineCap !== null) parent.style.setProperty('--anim-timeline-height', timelineCap + 'px');
  const barObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(fitTimelineHeight) : null;
  barObserver?.observe(regions.timeline.querySelector('[data-bar]'));
  window.addEventListener('resize', fitTimelineHeight);
  const timelineHeight = () => regions.timeline.getBoundingClientRect().height;
  timelineHandle.onpointerdown = event => {
    if (event.button !== 0) return;
    event.preventDefault();
    const from = event.clientY, height = timelineHeight();
    const move = e => setTimelineHeight(height + from - e.clientY);
    const end = () => { document.removeEventListener('pointermove', move);document.removeEventListener('pointerup', end);document.removeEventListener('pointercancel', end); };
    document.addEventListener('pointermove', move);document.addEventListener('pointerup', end);document.addEventListener('pointercancel', end);
  };
  timelineHandle.onkeydown = event => {
    const keys = {ArrowUp: 20, ArrowDown: -20};
    if (!(event.key in keys)) return;
    event.preventDefault();setTimelineHeight(timelineHeight() + keys[event.key]);
  };

  // Quitting the desktop app does not ask the page about unsaved work, so the
  // view saves whenever it might be closed, with a pending transform applied.
  const saveOnBlur = () => { flush({settle: true}).catch(() => {}); };
  const saveOnUnload = () => { session.settle();save({keepalive: true}).catch(() => {}); };
  window.addEventListener('blur', saveOnBlur);
  window.addEventListener('beforeunload', saveOnUnload);
  window.addEventListener('pagehide', saveOnUnload);

  renderList();renderDocument();status();

  return {
    session,
    regions,
    parts,
    graph,
    canvas,
    timeline,
    preview,
    // The vector components, {canvas, panel, timeline}, or null until a
    // vector animation has been opened.
    get vector() { return vector && {...vector}; },
    handleKey,
    refresh,
    flush,
    async show() { visible = true;preview.setVisible(true);canvas.setVisible(true);await refresh(); },
    async hide() { visible = false;timeline.stop();vector?.timeline.stop();preview.setVisible(false);canvas.setVisible(false);await flush({settle: true}); },
    get visible() { return visible; },
    get items() { return items; },
    get selected() { return selectedItem(); },
    open: openItem,
    create,
    resize: resizeCanvas,
    changeRate,
    rename,
    duplicate,
    duplicateFlattened,
    remove,
    reload,
    overwrite,
    // Closes the open animation, saving it first; false when the user keeps
    // edits that could not be saved. Used when the file was deleted elsewhere.
    async close() {
      if (!await leaveOpen()) return false;
      setOpen(null);
      return true;
    },
    status: () => ({dirty, saving: Boolean(savePromise), conflict, error: saveError}),
    destroy() {
      clearTimeout(saveTimer);
      document.removeEventListener('pointerdown', outsideGraphMenu, true);
      window.removeEventListener('blur', saveOnBlur);
      window.removeEventListener('beforeunload', saveOnUnload);
      window.removeEventListener('pagehide', saveOnUnload);
      window.removeEventListener('pointermove', stepperMove);
      window.removeEventListener('click', stepperClick, true);
      window.removeEventListener('pointerdown', stepperPress, true);
      for (const type of ['pointerup', 'pointercancel']) window.removeEventListener(type, stepperEnd);
      stepperObserver?.disconnect();
      barObserver?.disconnect();
      window.removeEventListener('resize', fitTimelineHeight);
      clearTimeout(stepping?.timer);
      for (const part of parts) part.destroy?.();
      parent.replaceChildren();
    },
  };
}

