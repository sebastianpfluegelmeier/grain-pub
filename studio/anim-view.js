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

import {decodeAnimation, encodeAnimation, MAX_SIDE} from './anim-format.js';
import {newAnimation, createHistory, recordEdit, undo, redo, groupByFolder, uniqueName,
  checkAnimationName, nodeById, edgeById, celsOf, resizeAnimation, isVectorDocument, ANCHORS, FORMATS, VECTOR, MAX_FPS, EXTENSION} from './anim-model.js';
import {createAnimationGraph} from './anim-graph.js';
import {createAnimationCanvas} from './anim-canvas.js';
import {createAnimationTimeline} from './anim-timeline.js';
import {sheetSizes, MIN_FULL_HEIGHT} from './anim-dopesheet.js';
import {changeDrawingRate, RATE_FACTORS} from './anim-cels.js';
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
// column while an animation is open, for small screens.
export function createAnimationView({parent, api, onError = () => {}, onSaved = () => {}, onStatus = () => {},
  onUseInTimeline = null, onExport = null, deleteNote = STUDIO_DELETE_NOTE, collapsible = false,
  storage = globalThis.localStorage, clock}) {
  parent.classList.add('animation-view');
  parent.innerHTML = `
    <aside class="anim-list" aria-label="Animations">
      <header class="anim-list-header"><h2>Animations</h2><button data-new aria-label="New animation" title="New animation">${icon('plus')}</button></header>
      <div class="anim-list-items" data-items></div>
    </aside>
    <section class="anim-canvas-area" aria-label="Drawing">
      <header class="anim-document" data-document></header>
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
  const stepperEnd = event => { if (stepping?.pointerId === event.pointerId) endStepping(event.type === 'pointerup'); };
  window.addEventListener('pointermove', stepperMove);
  for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, stepperEnd);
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
  // The preview values of the parameters of a vector animation, by name: the
  // ones whose slider was moved. Editor state, never saved; a parameter
  // without an entry shows its default.
  const parameterValues = new Map();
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
      const result = recordEdit(open.history, open.doc, change, options);
      if (result !== undefined) {
        const frames = new Set(options.frames ?? []);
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
    // The selected frame: {edge, index, id, count} for the active edge, or
    // null when no edge is active or the active edge is a vector edge. The
    // index is a step and `id` the cel of layer 0 there.
    get frame() {
      const edge = activeEdge === null || !open ? null : edgeById(open.doc, activeEdge);
      const cels = edge && celsOf(edge);
      if (!cels) return null;
      const index = Math.max(0, Math.min(edge.steps - 1, frameIndex));
      return {edge: edge.id, index, id: cels[index], count: edge.steps};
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
    // The preview value of every parameter of the open vector animation, as
    // {name: value} without a prototype, so a parameter may be called
    // `constructor`. The canvas, its keyframe ghosts and the graph preview
    // draw with these values.
    get parameterValues() {
      const values = Object.create(null);
      for (const parameter of open?.doc.parameters ?? []) values[parameter.name] = parameterValues.get(parameter.name) ?? parameter.default;
      return values;
    },
    // Sets the preview value of a parameter; null returns it to the default,
    // which it then follows. Sends a `parameters` event when the value
    // changes. Never an undo step.
    setParameterValue(name, value) {
      const parameter = open?.doc.parameters?.find(other => other.name === name);
      if (!parameter || (value !== null && (typeof value !== 'number' || !Number.isFinite(value)))) return;
      const before = parameterValues.get(name) ?? parameter.default;
      if (value === null) parameterValues.delete(name);else parameterValues.set(name, value);
      if ((value ?? parameter.default) !== before) notify('parameters');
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
  function exists({kind, id} = {}) {
    if (!open) return false;
    return kind === 'node' ? Boolean(nodeById(open.doc, id)) : kind === 'edge' ? Boolean(edgeById(open.doc, id)) : false;
  }
  // Components mounted into `regions`; each may implement update(event),
  // handleKey(event) and destroy().
  const parts = [];
  const graph = createAnimationGraph({parent: regions.graph, details: regions.details, session, onPlayGraph: () => preview.toggle()});
  // The timeline asks before the canvas, so its keys (, . N O) are not tool keys.
  const timeline = createAnimationTimeline({parent: regions.timeline, session, storage, onGhostsChange: () => canvas.draw(), onError,
    onTween: mode => canvas.tween(mode)});
  // A tap on Space pauses the graph preview while it runs, otherwise it plays
  // the selected edge.
  const canvas = createAnimationCanvas({parent: regions.canvas, session, onInteract: () => timeline.stop(),
    onTogglePlay: () => preview.active ? preview.togglePause() : timeline.togglePlay(), ghosts: () => timeline.ghosts(),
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

  // The playhead, the selected shape and the parameter sliders concern the
  // vector components only (and the preview, which draws with the sliders),
  // and the playhead moves on every animation frame while an edge plays.
  const VECTOR_REASONS = new Set(['time', 'shape', 'parameters']);
  function notify(reason, extra = {}) {
    // An edit, undo or reload can remove the selected item.
    if (selection && !exists(selection)) selection = null;
    if (selection?.kind === 'edge' && selection.id !== activeEdge) { activeEdge = selection.id;frameIndex = 0;playhead = 0;shapeIndex = null; }
    if (activeEdge !== null && !(open && edgeById(open.doc, activeEdge))) { activeEdge = null;frameIndex = 0;playhead = 0;shapeIndex = null; }
    if (session.shape === null) shapeIndex = null;
    // A value outlives its parameter only until the next event, so a new
    // parameter of the same name starts at its default.
    for (const name of [...parameterValues.keys()]) if (!open?.doc.parameters?.some(parameter => parameter.name === name)) parameterValues.delete(name);
    const event = {reason, doc: session.doc, asset: session.asset, selection: session.selection, frame: session.frame,
      time: session.time, shape: session.shape, ...extra};
    const vectorParts = vector ? [vector.timeline, vector.canvas, vector.panel] : [];
    if (reason === 'parameters') vectorParts.push(preview);
    for (const part of parts) if (!VECTOR_REASONS.has(reason) || vectorParts.includes(part)) part.update?.(event);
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
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => save(), AUTOSAVE_DELAY);
  }
  function historyStep(apply, reason) {
    if (!open || conflict) return false;
    const entry = apply(open.history, open.doc);
    if (!entry) return false;
    changed(reason, {entry});
    return true;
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
      renderDocument();status();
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
    // The animation opens on the edge and step it was left at.
    if (next && place?.folder === next.folder && place.path === next.path && edgeById(next.doc, place.edge)) {
      selection = {kind: 'edge', id: place.edge};activeEdge = place.edge;
      frameIndex = Number.isInteger(place.step) ? place.step : 0;
    }
    // A reload keeps the sliders of the parameters that are still there.
    if (reason !== 'reload') parameterValues.clear();
    if (next) selectedKey = keyOf(next);
    if (next && isVectorDocument(next.doc)) mountVector();
    applyKind();
    renderList();renderDocument();notify(reason);status();
  }
  async function load(item) {
    const result = await api('animation?' + query({folder: item.folder, path: item.path}));
    return {doc: decodeAnimation(result.bytes), revision: result.revision};
  }
  async function reload() {
    if (!open) return;
    const target = open, {doc, revision} = await load(target);
    if (open !== target) return;
    setOpen({...target, doc, revision, history: createHistory()}, 'reload');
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
    setOpen({folder: item.folder, path: item.path, name: item.name, revision, doc, history: createHistory()});
  }
  async function create({name, folder, format, width, height, fps}) {
    checkAnimationName(name);
    const doc = newAnimation({format, width, height, fps});
    if (!await leaveOpen()) return false;
    const path = name + EXTENSION;
    const result = await api('animation?' + query({folder, path, revision: 'new'}), encodeAnimation(doc), true);
    setOpen({folder, path, name, revision: result.revision, doc, history: createHistory()});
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
          ${selected ? `<div class="anim-item-actions"><button class="anim-icon-button" data-rename aria-label="Rename" title="Rename">${icon('pen')}</button><button class="anim-icon-button" data-duplicate aria-label="Duplicate" title="Duplicate">${icon('copy')}</button>${onExport ? `<button class="anim-icon-button" data-export aria-label="Export" title="Export as a .grainanim file">${icon('upload-simple')}</button>` : ''}<button class="anim-icon-button danger" data-delete aria-label="Delete" title="Delete">${icon('trash')}</button>${onUseInTimeline ? `<button data-use ${item.error ? 'disabled' : ''}>Use in timeline</button>` : ''}</div>` : ''}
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
      ${collapsible ? toggle('graph', 'Graph') : ''}
      ${conflict ? `<div class="anim-conflict" role="alert"><p>${text(conflict)}</p><button data-reload>Reload</button><button data-overwrite>Overwrite</button></div>` : ''}`;
  }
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
    else if (event.target.closest('[data-use]')) await useInTimeline(item);
    else if (event.target.closest('[data-export]')) await exportItem(item);
    else if (event.target.closest('[data-delete]')) await remove(item);
  });
  $('[data-document]').onclick = guard(async event => {
    const panel = event.target.closest('[data-toggle-panel]');
    if (panel) togglePanel(panel.dataset.togglePanel);
    else if (event.target.closest('[data-resize-canvas]')) openResizeDialog();
    else if (event.target.closest('[data-rate-change]')) openRateDialog();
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
        width: Number(values.width.value), height: Number(values.height.value), fps: Number(values.fps.value)});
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
      window.removeEventListener('blur', saveOnBlur);
      window.removeEventListener('beforeunload', saveOnUnload);
      window.removeEventListener('pagehide', saveOnUnload);
      window.removeEventListener('pointermove', stepperMove);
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

