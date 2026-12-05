// The dope sheet part of the animation editor (docs/animation-suite.md 6.1
// and 6.2): the bar with playback of the edge alone, the step readout, the
// drawings-per-second field, the onion skin settings with pins and the
// ghosts from neighbouring edges, Loop range, Range, Ripple, the light table,
// Add layer, zoom and Compact/Full, the cel menu with Use drawing… and
// Repeat…, the layer menu of M6 with the motion items of M7 (Parent, Bake,
// Simplify keys) and the key menu of a key's diamond. The grid itself is anim-dopesheet.js;
// every cel and layer edit is an anim-cels.js edit recorded through it or
// the session, except Tween, which the canvas runs.

import {setFps, neighbourEdges, onionGhosts, edgeById, celsOf, nodeById, nodeLabel, isLoop, layerById, layerLabel, graphOfEdge, graphIdOf, graphById, contentOf,
  tweenSpan, MAX_FPS} from './anim-model.js';
import {newDrawingAt, useDrawing, makeUnique, linkToPrevious, holdBy, splitHold, insertSteps, deleteSteps, copyCels, pasteCels, clearCels, repeatBlock, retimeSteps,
  reverseSteps, runAt, drawingUses, drawingNumbers, drawingChoices, addLayer, renameLayer, moveLayer, setLayerGuide, setLayerHidden, duplicateLayer, deleteLayer,
  REPEAT_MODES, CLIP_MODES} from './anim-cels.js';
import {LIGHT_TABLE} from './anim-composite.js';
import {setParent, bakeTransform, simplifyKeys, setKeyCurves, deleteKeys, setKeyValue, CURVE_PRESETS, PROPERTY_NAMES} from './anim-motion.js';
import {liveChoices, liveSettings, addLiveLayer, setLiveSettings, setLiveRestart, playAsLive, requestedState, defaultState, LIVE_RATE} from './anim-live.js';
import {createDopeSheet, TOUCH_HOLD_MS} from './anim-dopesheet.js';
import {makeSubgraph, setClipEdge, clipEdgeLabel, clipUses, clipTiming, setClipTiming, CLIP_MODE_NAMES, CLIP_RATE} from './anim-subgraphs.js';
import {GHOST_MODES, TWEEN_MODES} from './anim-paint.js';
import {icon} from './icons.js';

export {TOUCH_HOLD_MS};
export const MAX_GHOSTS = 3;
// The onion skin's opacity in percent scales the ghosts' strengths (6.2).
export const ONION_OPACITY = {min: 10, max: 100, step: 10};
const text = value => String(value).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const TEXT_TARGETS = 'input,textarea,select,[contenteditable],dialog';
// A refused menu item is disabled with the reason as its title. A touch
// screen shows no titles: there a tap on the item (which takes no pointer
// events, anim-view.css) writes data-reason out under it (explainRefusal).
const reasonOf = refused => refused ? ` data-reason="${text(refused)}"` : '';
const now = () => globalThis.performance?.now() ?? Date.now();
// The buttons that open a popover toggle it, so a press on them is not a
// press outside it.
const POPOVER_BUTTONS = '[data-cel-menu],[data-more-menu],[data-onion-menu],[data-light-menu],[data-layer-menu],[data-layer-name]';
// The light table's choices (6.3), as the bar and its popover name them.
const LIGHT_LABELS = {shown: ['Shown', 'Other layers shown in full'], faded: ['Faded', 'Other layers faded to 35 %'], hidden: ['Hidden', 'Other layers hidden']};

// Brings the children of `node` in line with those of `next`, keeping the
// nodes that stay: the same tag and data-focus, in the same place. The bar
// re-renders between a press and its click (a popover closing, a playback
// step), and a button that was replaced in between gets no click. Fields
// are always replaced, so they show the value they are rendered with. A
// number field keeps the − and + buttons the view gave it (anim-view.js):
// only the field inside them is replaced, so the bar never shows for a
// moment without them, one row instead of two, while a popover is placed.
function patch(node, next) {
  const fresh = [...next.childNodes];
  fresh.forEach((child, index) => {
    const current = node.childNodes[index], field = current?.matches?.('.anim-stepper') && current.querySelector('input');
    if (!current) node.append(child);
    else if (field && child.nodeName === 'INPUT' && field.getAttribute('data-focus') === child.getAttribute('data-focus')) { child.dataset.stepped = '';field.replaceWith(child); }
    else if (!keeps(current, child)) current.replaceWith(child);
    else if (child.nodeType !== 1) { if (current.nodeValue !== child.nodeValue) current.nodeValue = child.nodeValue; }
    else {
      for (const name of current.getAttributeNames()) if (!child.hasAttribute(name)) current.removeAttribute(name);
      for (const name of child.getAttributeNames()) if (current.getAttribute(name) !== child.getAttribute(name)) current.setAttribute(name, child.getAttribute(name));
      patch(current, child);
    }
  });
  while (node.childNodes.length > fresh.length) node.lastChild.remove();
}
const keeps = (a, b) => a.nodeType === b.nodeType && a.nodeName === b.nodeName
  && (a.nodeType !== 1 || (a.getAttribute('data-focus') === b.getAttribute('data-focus') && !/^(INPUT|SELECT|TEXTAREA)$/.test(a.nodeName)));

// `onGhostsChange()` runs when the onion skin settings change, so the canvas
// redraws; `onError(error)` reports an edit the document refused;
// `onTween(mode)` runs the canvas's tween from the current step, and without
// it the cel menu offers no Tween.
export function createAnimationTimeline({parent, session, storage = null, onGhostsChange = () => {}, onError = () => {}, onTween = null}) {
  parent.classList.add('anim-timeline-part');
  parent.innerHTML = `
    <div class="anim-timeline-bar" data-bar></div>
    <div class="anim-sheet-host" data-sheet-host></div>
    <p class="anim-timeline-empty" data-empty hidden></p>
    <div class="anim-popover" data-popover hidden></div>`;
  const $ = selector => parent.querySelector(selector);
  const bar = $('[data-bar]'), emptyLine = $('[data-empty]'), pop = $('[data-popover]');

  // Opacity in percent; colour 'tinted' or 'true' (addGhost's modes).
  const onion = {on: false, count: 1, opacity: 100, colour: 'tinted'};
  // The neighbouring edges picked for the onion skin, per edge: {before, after},
  // each an edge id, 'all', or null for none. Missing means automatic.
  const choices = new Map();
  // Drawings pinned for the onion skin, by id: they stay ghosted whichever
  // step or edge is selected. Like the other onion settings they belong to
  // the editor and are not written into the animation.
  const pinned = new Set();
  let playing = null, playEdge = null, loopRange = false;
  // While the graph preview runs, the document cannot be changed and the
  // edge does not play on its own; the drawings-per-second field stays
  // editable, because the preview follows it without restarting.
  let previewing = false;
  // Copied cels, {cels (a copyCels clip), layers}; kept across documents,
  // where a paste copies the drawings.
  let clip = null;
  // The open popover, {kind: 'cel' | 'use' | 'repeat' | 'onion' | 'more', x,
  // y, anchor}, where `anchor` names the bar button (its data-focus) it opens
  // from; and whether the readout shows its field. Use drawing… and Repeat…
  // open where the cel menu was.
  let popover = null, readoutOpen = false;
  // The choices of Use drawing… and Repeat…, kept while the editor is open.
  // `until` is a step (from 0) or null for the rest of the edge.
  const use = {mode: 'replace'}, repeat = {mode: 'loop', until: null};

  const doc = () => session.doc;
  const frame = () => session.frame;
  const activeEdge = () => frame() && edgeById(doc(), frame().edge);
  const editable = () => Boolean(doc()) && !session.readOnly && !previewing;

  const sheet = createDopeSheet({parent: $('[data-sheet-host]'), session, storage, editable, playing: () => Boolean(playing),
    pinned: () => pinned, onMenu: ({x, y}) => openPopover('cel', {x, y}), onLayerMenu: ({x, y, layer}) => openPopover('layer', {x, y, layer}),
    onKeyMenu: ({x, y, layer, step}) => openPopover('key', {x, y, layer, step}),
    onStop: () => stop(), onChange: () => { renderBar();renderPopover(); }, onError});

  // Onion skin ------------------------------------------------------------------------

  // The ghosts follow the active layer when it is a drawing layer.
  function onionLayer() {
    const edge = activeEdge(), layer = edge && layerById(graphOfEdge(doc(), edge.id), sheet.layer);
    return layer?.kind === 'drawing' ? layer.id : undefined;
  }
  function neighbours() {
    const edge = activeEdge();
    return edge ? neighbourEdges(doc(), edge.id, {layer: onionLayer()}) : {before: [], after: []};
  }
  // The neighbours ghosted on one side, as a list. Automatically these are
  // the loops on that state, which hold its resting pose, and every other
  // edge there only when the state has no loop. The user can pick all of
  // them, one (while it still exists) or none instead. Several edges meet in
  // the same pose, so together they show where the drawings disagree, and the
  // ghosts do not change with what was edited last.
  const loopsIn = list => list.filter(entry => isLoop(edgeById(doc(), entry.edge)));
  function automatic(list) {
    const loops = loopsIn(list);
    return loops.length ? loops : list;
  }
  function chosen(side, list = neighbours()[side]) {
    const edge = activeEdge();
    if (!edge) return [];
    const stored = choices.get(edge.id)?.[side];
    if (stored === null) return [];
    if (stored === 'all') return list;
    const found = stored !== undefined && list.find(entry => entry.edge === stored);
    return found ? [found] : automatic(list);
  }
  // With `places` each ghost also names the edge and step it lies at, so
  // the canvas can show the composite there (a pin: where the active layer
  // first shows it in this graph, the active edge first).
  function ghosts({places = false} = {}) {
    const f = frame();
    if (!onion.on || !f || !activeEdge()) return [];
    // A pinned drawing is shown as pinned, not also as a neighbour.
    const near = onionGhosts(doc(), f.edge, f.index, {count: onion.count, before: chosen('before'), after: chosen('after'), layer: onionLayer(), places}).filter(ghost => !pinned.has(ghost.id));
    return [...near, ...[...pinned].filter(id => doc().pixels.has(id)).map(id => ({id, side: 'pinned', distance: 1, ...(places ? pinPlace(id) : {})}))];
  }
  function pinPlace(id) {
    const edge = activeEdge(), layer = onionLayer() ?? sheet.layer;
    for (const other of [edge, ...graphOfEdge(doc(), edge.id).edges.filter(candidate => candidate !== edge)]) {
      const step = (celsOf(other, layer) ?? []).indexOf(id);
      if (step >= 0) return {edge: other.id, step};
    }
    return {};
  }
  // The drawings of the selected steps on the active layer.
  function selectedDrawings() {
    const edge = activeEdge(), selection = sheet.selection;
    if (!edge || !selection) return [];
    return [...new Set(celsOf(edge, sheet.layer).slice(selection.start, selection.end + 1).filter(id => id !== null))];
  }
  // Pins the selected drawings, or unpins them when all of them are pinned.
  // Pinning switches the onion skin on, because a pin shows only with it.
  function togglePin() {
    const ids = selectedDrawings(), all = ids.every(id => pinned.has(id));
    if (!ids.length) return;
    for (const id of ids) if (all) pinned.delete(id);else pinned.add(id);
    if (!all) onion.on = true;
    render();onGhostsChange();
  }
  function clearPins() {
    pinned.clear();
    render();onGhostsChange();
  }
  function setOnion(next) {
    Object.assign(onion, next);
    onion.count = Math.max(1, Math.min(MAX_GHOSTS, Math.round(onion.count) || 1));
    const {min, max, step} = ONION_OPACITY, opacity = Math.round(Number(onion.opacity) / step) * step;
    onion.opacity = Number.isFinite(opacity) ? Math.max(min, Math.min(max, opacity)) : max;
    if (!GHOST_MODES.includes(onion.colour)) onion.colour = 'tinted';
    render();onGhostsChange();
  }
  function choose(side, value) {
    const edge = activeEdge();
    if (!edge) return;
    choices.set(edge.id, {...choices.get(edge.id), [side]: value});
    render();onGhostsChange();
  }

  // Playback of the edge alone ---------------------------------------------------------

  // With Loop range on and several steps selected, only those play, over
  // and over; otherwise the whole edge loops. The steps keep to a clock, so
  // the time a step takes to show comes off the wait for the next one
  // instead of adding to it, and when it takes longer than the interval the
  // next step follows at once. A step whose timer comes more than an
  // interval late (the page was in the background) starts the clock again,
  // so the steps never catch up in a burst. None is skipped.
  function play() {
    const edge = activeEdge();
    if (!edge || playing || previewing) return;
    playEdge = edge.id;
    let due = now() + 1000 / doc().fps;
    const step = () => {
      const current = activeEdge();
      if (!current || current.id !== playEdge) { stop();return; }
      const interval = 1000 / doc().fps;
      if (now() - due > interval) due = now();
      const range = loopRange ? sheet.selection : null, index = frame().index;
      if (range && range.end > range.start) session.selectFrame(index < range.start || index >= range.end ? range.start : index + 1);
      else session.selectFrame((index + 1) % current.steps);
      const time = now();
      due = Math.max(due + interval, time);
      playing = setTimeout(step, due - time);
    };
    playing = setTimeout(step, due - now());
    render();
  }
  function stop() {
    if (!playing) return;
    clearTimeout(playing);
    playing = null;playEdge = null;
    render();
  }
  const togglePlay = () => playing ? stop() : play();
  function select(index) {
    const edge = activeEdge();
    if (!edge) return;
    session.selectFrame(Math.max(0, Math.min(edge.steps - 1, index)));
  }

  // Cel edits (anim-cels.js) -----------------------------------------------------------
  //
  // The cel menu of M3 (6.2). Cel edits act on the active layer at the
  // current step; step edits on the selected steps of every layer; Repeat,
  // Copy and Paste on the selected drawing rows.

  const drawingLayers = ids => { const graph = graphOfEdge(doc(), frame().edge);return ids.filter(id => layerById(graph, id)?.kind === 'drawing'); };
  const cel = (make, options) => sheet.record(() => make(doc(), frame().edge, frame().index, {layer: sheet.layer}), options);
  // A new blank drawing from this step to the end of its hold, or on a new step after the hold (N).
  const newDrawing = (mode = 'insert') => cel((d, edge, step, options) => newDrawingAt(d, edge, step, {...options, mode}));
  const hold = k => cel((d, edge, step, options) => holdBy(d, edge, step, k, {...options, ripple: sheet.ripple}));
  const split = () => cel(splitHold);
  const unique = () => cel(makeUnique);
  const link = () => cel(linkToPrevious);
  function useChosen(id) {
    cel((d, edge, step, options) => useDrawing(d, edge, step, id, {...options, mode: use.mode}));
  }
  // The steps the block edits act on: the selected ones, or every step of
  // the edge when one is selected.
  function block() {
    const selection = sheet.selection, edge = activeEdge();
    return selection.end > selection.start ? [selection.start, selection.end] : [0, edge.steps - 1];
  }
  // As many steps as are selected, after them; every layer holds its cel there.
  function insert() {
    const {start, end} = sheet.selection;
    sheet.record(() => insertSteps(doc(), frame().edge, end + 1, end - start + 1));
  }
  function copy() {
    const selection = sheet.selection;
    if (!selection) return;
    // A transform pending on the canvas lands first, so the copy has the drawing as the stage shows it.
    session.settle();
    const layers = drawingLayers(selection.layers);
    try {
      clip = {cels: copyCels(doc(), selection.edge, selection.start, selection.end, {layers}), layers};
    } catch (error) { onError(error); }
    render();
  }
  // After the selection, on the selected rows when there are as many as the
  // clip has, otherwise on the rows it was copied from. In another
  // animation the drawings are copied into it.
  const pasteLayers = selection => { const rows = drawingLayers(selection.layers);return rows.length === clip.layers.length ? rows : clip.layers; };
  const pasteEdit = selection => pasteCels(doc(), selection.edge, selection.end + 1, clip.cels, {layers: pasteLayers(selection)});
  function paste() {
    const selection = sheet.selection;
    if (!selection || !clip) return;
    sheet.record(() => pasteEdit(selection));
  }
  function reverse() {
    const [a, b] = block();
    sheet.record(() => reverseSteps(doc(), frame().edge, a, b), {current: a + b - frame().index});
  }
  // ×2 shows each step twice, ×½ keeps every other step; the current step
  // follows its cels.
  function retime(factor) {
    const [a, b] = block(), index = frame().index, inside = index >= a && index <= b;
    const current = !inside ? undefined : factor === 2 ? a + 2 * (index - a) : a + Math.floor((index - a) / 2);
    sheet.record(() => retimeSteps(doc(), frame().edge, a, b, factor), {current});
  }
  // The selected steps of the selected drawing rows over the steps after
  // them, up to `until` (default `repeat.until`, null for the end of the edge).
  function repeatEdit(selection, until = repeat.until) {
    const {start, end, layers} = selection, edge = activeEdge();
    const last = until === null ? edge.steps - 1 : Math.max(end + 1, Math.min(edge.steps - 1, until));
    return repeatBlock(doc(), edge.id, start, end, {mode: repeat.mode, until: last, layers: drawingLayers(layers)});
  }
  const repeatSelected = () => sheet.record(() => repeatEdit(sheet.selection));
  // Clear (6.2): the selected cels of the selected drawing rows show nothing.
  const clearEdit = selection => clearCels(doc(), selection.edge, selection.start, selection.end, {layers: drawingLayers(selection.layers)});
  const clearSelected = () => sheet.record(() => clearEdit(sheet.selection));

  // Layer edits (6.2) -------------------------------------------------------------------
  //
  // Each is an anim-cels.js layer edit recorded as one undo step; the layer
  // it adds becomes active.

  const shownGraph = () => graphOfEdge(doc(), activeEdge().id);
  function layerEdit(make, {select = false} = {}) {
    if (!editable() || !activeEdge()) return undefined;
    stop();
    try {
      const edit = make(doc(), graphIdOf(doc(), shownGraph()));
      const result = session.edit(edit.change, edit);
      if (select && result) session.selectLayer(result.layer);
      return result;
    } catch (error) {
      onError(error);
      return undefined;
    }
  }
  // A new layer's name: "Layer N" with the first N no layer of the graph is
  // called, so it keeps its name when layers move (an unnamed layer is
  // labelled by its place).
  function newLayerName(graph) {
    const taken = new Set(graph.layers.map(layer => layerLabel(graph, layer)));
    let n = graph.layers.length + 1;
    while (taken.has(`Layer ${n}`)) n++;
    return `Layer ${n}`;
  }
  // Add layer: a drawing layer directly above the active one.
  const addLayerEdit = (d, graphId) => {
    const graph = shownGraph(), active = layerById(graph, sheet.layer);
    return addLayer(d, {graph: graphId, at: active ? graph.layers.indexOf(active) + 1 : graph.layers.length, name: newLayerName(graph)});
  };
  const addDrawingLayer = () => layerEdit(addLayerEdit, {select: true});
  // Tween is the canvas's: it reads the selection mask and reports there.
  function tween(mode) {
    stop();
    onTween?.(mode);
  }

  // Rendering ---------------------------------------------------------------------------

  function edgeLabel(entry) {
    const d = doc(), edge = edgeById(d, entry.edge), name = id => text(nodeLabel(nodeById(d, id)));
    if (!edge) return '';
    if (isLoop(edge)) return `loop on ${name(edge.from)}`;
    if (entry.shares) return `${name(edge.from)} → ${name(edge.to)}, its ${entry.shares}`;
    return entry.reversed ? `${name(edge.to)} → ${name(edge.from)}, backwards` : `${name(edge.from)} → ${name(edge.to)}`;
  }
  // Option labels are plain text. Parallel edges get their id to tell them apart.
  function optionLabels(list) {
    const plain = list.map(entry => edgeLabel(entry).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'"));
    return plain.map((label, index) => plain.indexOf(label) !== plain.lastIndexOf(label) ? `${label} (edge ${list[index].edge})` : label);
  }
  function menu(side, list) {
    const labels = optionLabels(list), stored = choices.get(activeEdge()?.id)?.[side];
    const title = side === 'before' ? 'The edges at the start state whose nearest drawings are ghosted before the first step. Loops: the loops on the state, or every edge there when it has none.' : 'The edges at the end state whose nearest drawings are ghosted after the last step. Loops: the loops on the state, or every edge there when it has none.';
    // "loops" is offered only where it differs from "all" and from a single edge.
    const loops = loopsIn(list), offerLoops = loops.length > 1 && loops.length < list.length;
    const found = typeof stored === 'number' && list.some(entry => entry.edge === stored) ? stored : null;
    const auto = automatic(list);
    let value = stored === null ? 'none' : found !== null ? String(found) : stored === 'all' ? 'all' : offerLoops ? 'loops' : auto.length === list.length ? 'all' : String(auto[0]?.edge);
    if (value === 'all' && list.length === 1) value = String(list[0].edge);
    if (!list.length) value = 'none';
    const option = (key, label) => `<option value="${key}" ${value === key ? 'selected' : ''}>${label}</option>`;
    return `<label class="anim-onion-choice" title="${title}">${side === 'before' ? 'Before' : 'After'}<select data-onion-${side} ${list.length ? '' : 'disabled'}>
      ${option('none', 'none')}
      ${offerLoops ? option('loops', 'loops') : ''}
      ${list.length > 1 ? option('all', 'all') : ''}
      ${list.map((entry, index) => option(String(entry.edge), text(labels[index]))).join('')}
    </select></label>`;
  }
  const fpsField = () => `<label class="anim-fps" title="Drawings per second at rate 1">Drawings / s<input data-fps data-focus="fps" type="number" min="1" max="${MAX_FPS}" step="1" value="${doc().fps}" ${session.readOnly ? 'disabled' : ''}></label>`;
  const toggle = (data, on, symbol, label, title) => `<button class="anim-icon-button" data-${data} data-focus="${data}" aria-pressed="${on}" aria-label="${label}" title="${title}">${icon(symbol)}</button>`;
  const opener = (data, kind, symbol, label, title, enabled = true, extra = '') => `<button class="anim-icon-button" data-${data} data-focus="${data}" aria-haspopup="${kind === 'cel' ? 'menu' : 'true'}" aria-expanded="${popover?.kind === kind}" aria-label="${label}" title="${title}" ${enabled ? '' : 'disabled'} ${extra}>${icon(symbol)}</button>`;
  // Add layer, refused (and disabled, with the reason as its title) when the
  // document cannot take another layer. Trying it checks the limits of the
  // whole document, so the answer is kept until the document changes: the
  // bar renders on every step of playback.
  let docChanges = 0, addLayerMemo = {key: null, refused: null};
  function addLayerButton() {
    const key = `${docChanges}|${graphIdOf(doc(), shownGraph())}`;
    if (addLayerMemo.key !== key) {
      let refused = null;
      try { addLayerEdit(doc(), graphIdOf(doc(), shownGraph())); } catch (error) { refused = error.message; }
      addLayerMemo = {key, refused};
    }
    const refused = editable() ? addLayerMemo.refused : 'The animation cannot be changed now';
    return `<button class="anim-icon-button" data-add-layer data-focus="add-layer" aria-label="Add layer" title="${text(refused ?? 'Add layer: a new drawing layer above the active one (Shift+N)')}" ${refused ? 'disabled' : ''}>${icon('stack-plus')}</button>`;
  }
  // The light table's three choices, for its popover and for More.
  const lightChoices = () => `<span class="anim-popover-row anim-light-choices" role="group" aria-label="Other layers on the stage"><span class="anim-light-label" aria-hidden="true">Other layers</span>${LIGHT_TABLE.map(value =>
    choice('light-table', value, session.lightTable === value, LIGHT_LABELS[value][0], null, `${LIGHT_LABELS[value][1]} while you draw; the animation is unchanged`)).join('')}</span>${parentChoice()}`;
  // Inside a subgraph: whether the parent's picture shows faded behind it.
  const parentChoice = () => session.path?.length > 1 && session.setParentShown ? `<span class="anim-popover-row anim-light-choices" role="group" aria-label="The parent graph behind this subgraph"><span class="anim-light-label" aria-hidden="true">Parent</span>${
    choice('parent-context', 'toggle', session.parentShown, 'Behind', null, session.parentShown ? 'The parent graph shows faded behind this subgraph; tap to hide it' : 'Show the parent graph faded behind this subgraph, where the clip puts it')}</span>` : '';
  // The controls that Compact moves into More, by name.
  function moreControls() {
    const [low, high] = sheet.zoomLimits, cell = sheet.cell, light = session.lightTable;
    return {
      fps: fpsField(),
      loop: toggle('loop-range', loopRange, 'repeat', 'Loop range', 'Loop range: play the selected steps over and over'),
      range: toggle('range', sheet.range, 'selection-plus', 'Range', 'Range: a tap extends the selection from where it started (Shift with a mouse)'),
      ripple: toggle('ripple', sheet.ripple, 'arrows-horizontal', 'Ripple', sheet.ripple
        ? 'Ripple on: a longer or shorter hold and moved cels insert and delete steps on every layer'
        : 'Ripple off: a longer hold overwrites the next cels, a shorter one empties its last cels, moved cels stay in their rows'),
      light: opener('light-menu', 'light', 'stack', `Light table: other layers ${LIGHT_LABELS[light][0].toLowerCase()}`,
        `Light table: how the other layers show while you draw (now ${LIGHT_LABELS[light][0].toLowerCase()})`, true, light === 'shown' ? '' : 'data-on'),
      add: addLayerButton(),
      zoom: `<span class="anim-sheet-zoom"><button class="anim-icon-button" data-sheet-zoom="-1" data-focus="zoom-out" aria-label="Narrower steps" title="Narrower steps (pinch with two fingers, or Ctrl and the wheel)" ${cell <= low ? 'disabled' : ''}>${icon('magnifying-glass-minus')}</button><button class="anim-icon-button" data-sheet-zoom="1" data-focus="zoom-in" aria-label="Wider steps" title="Wider steps" ${cell >= high ? 'disabled' : ''}>${icon('magnifying-glass-plus')}</button></span>`,
      mode: toggle('sheet-mode', !sheet.compact, 'rows', 'Full dope sheet', sheet.compact ? 'Full: show every layer' : 'Compact: the active layer only, so the drawing keeps its height'),
    };
  }
  function renderBar() {
    const d = doc(), edge = activeEdge(), f = frame();
    const focus = parent.contains(document.activeElement) && !sheet.element.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
    const compact = Boolean(edge) && sheet.compact;
    parent.classList.toggle('compact', compact);parent.classList.toggle('full', !compact);
    if (!d) { bar.innerHTML = '';emptyLine.hidden = true;return; }
    if (!edge) {
      bar.innerHTML = fpsField();
      emptyLine.hidden = false;
      emptyLine.textContent = d.edges.length ? 'Select an edge in the graph to see its steps.' : 'Drawings live on edges. Add states and an edge in the graph.';
      return;
    }
    emptyLine.hidden = true;
    const count = edge.steps;
    const transport = `<span class="anim-transport">
      <button class="anim-step" data-step-frame="-1" data-focus="previous" aria-label="Previous step" title="Previous step (,)" ${f.index > 0 ? '' : 'disabled'}>${icon('caret-left')}</button>
      <button class="anim-play" data-play data-focus="play" ${previewing ? 'disabled' : ''} aria-pressed="${Boolean(playing)}" aria-label="${playing ? 'Pause' : 'Play'} this edge" title="${playing ? 'Pause' : 'Play'} this edge (Space)">${icon(playing ? 'pause' : 'play')}</button>
      <button class="anim-step" data-step-frame="1" data-focus="next" aria-label="Next step" title="Next step (.)" ${f.index < count - 1 ? '' : 'disabled'}>${icon('caret-right')}</button>
    </span>`;
    const readout = readoutOpen
      ? `<label class="anim-readout-field" title="The step to show">Step<input data-readout-field data-focus="readout-field" type="number" min="1" max="${count}" step="1" value="${f.index + 1}"></label>`
      : `<button class="anim-readout" data-readout data-focus="readout" aria-label="Step ${f.index + 1} of ${count}" title="Go to a step">${f.index + 1} / ${count}</button>`;
    const onionGroup = `<span class="anim-onion">${toggle('onion', onion.on, 'onion', 'Onion skin', 'Onion skin: show ghosts of neighbouring drawings (O)')}${opener('onion-menu', 'onion', 'sliders-horizontal', 'Onion skin settings', 'Ghosts, neighbouring edges and pins')}</span>`;
    const cel = opener('cel-menu', 'cel', 'dots-three-vertical', 'Cel menu', 'Cel menu: edits of the selected cels (also a long press or a right-click on them)', editable());
    let items;
    if (compact) {
      // Range and Loop range stay on until turned off, and Ripple once it
      // is off, so More is marked while one of them is: they change what a
      // tap, Play and a drag of a hold do.
      const on = [loopRange && 'Loop range', sheet.range && 'Range'].filter(Boolean).join(' and ');
      const marked = [on && `${on} on`, !sheet.ripple && 'Ripple off'].filter(Boolean).join(', ');
      const more = opener('more-menu', 'more', 'dots-three', marked ? `More, ${marked}` : 'More',
        `Drawings per second, Loop range, Range, Ripple, the light table, Add layer, zoom and Full${marked ? ` (${marked})` : ''}`, true, marked ? 'data-on' : '');
      items = [transport, readout, onionGroup, cel, more];
    }
    else {
      const {fps, loop, range, ripple, light, add, zoom, mode} = moreControls();
      items = [transport, readout, fps, onionGroup, loop, range, ripple, `<span class="anim-layer-tools">${light}${add}</span>`, cel, zoom, mode];
    }
    const next = document.createElement('div');
    next.innerHTML = items.join('');
    patch(bar, next);
    if (focus && !bar.contains(document.activeElement)) bar.querySelector(`[data-focus="${focus}"]`)?.focus({preventScroll: true});
  }
  function render() {
    sheet.render();
    renderBar();
  }

  // Popovers: the cel menu, the onion skin settings and More ---------------------------

  function popoverContent(kind) {
    const edge = activeEdge(), f = frame(), selection = sheet.selection ?? {layers: [], start: f.index, end: f.index};
    if (kind === 'more') {
      const {fps, loop, range, ripple, add, zoom, mode} = moreControls();
      return `<div class="anim-popover-row">${[fps, loop, range, ripple, add, zoom, mode].join('')}</div>${lightChoices()}`;
    }
    if (kind === 'onion') return onionContent();
    if (kind === 'light') return lightChoices();
    if (kind === 'layer') return layerContent(edge);
    if (kind === 'key') return keyContent(edge);
    if (kind === 'insert') return insertContent();
    if (kind === 'clip') return clipContent(edge);
    if (kind === 'live') return liveContent(edge);
    if (kind === 'use') return useContent(edge, f);
    if (kind === 'repeat') return repeatContent(edge, selection);
    const can = editable(), d = doc(), layer = sheet.layer, drawing = layerById(graphOfEdge(d, edge.id), layer)?.kind === 'drawing';
    const run = drawing ? runAt(d, edge.id, f.index, {layer}) : null, places = run?.id != null ? (drawingUses(d).get(run.id)?.length ?? 1) - 1 : 0;
    const steps = selection.end - selection.start + 1, count = steps === 1 ? 'step' : `${steps} steps`, rows = drawingLayers(selection.layers);
    const whole = steps === 1, [a, b] = whole ? [0, edge.steps - 1] : [selection.start, selection.end], which = whole ? 'every step of the edge' : 'the selected steps';
    // Each item makes its edit, which the document refuses up front when it
    // would, so a refused item is disabled with the reason as its title.
    // Nothing is planned while the document cannot change.
    const refusal = make => {
      if (!can) return null;
      try { make();return null; } catch (error) { return error.message; }
    };
    const item = (data, label, refused, title) => `<button role="menuitem" data-${data} title="${text(refused ?? title)}"${reasonOf(can && refused)} ${can && refused === null ? '' : 'disabled'}>${label}</button>`;
    const here = (make, options = {}) => refusal(() => make(d, edge.id, f.index, {layer, ...options}));
    return [
      item('new-drawing', 'New drawing here', here(newDrawingAt), 'A new blank drawing from this step to the end of the hold'),
      item('add-frame', 'New drawing after', here(newDrawingAt, {mode: 'insert'}), 'A new blank drawing on a new step after the hold; the other layers hold (N)'),
      item('use-drawing-menu', 'Use drawing…', refusal(() => drawingChoices(d, edge.id, {layer})), 'Show a drawing of this animation here, picked from thumbnails'),
      item('make-unique', 'Make unique', here(makeUnique), `Give this hold its own copy of the drawing, which is also shown at ${places} other place${places === 1 ? '' : 's'}`),
      item('split-hold', 'Split hold', here(splitHold), 'A copy of this drawing from this step to the end of the hold'),
      item('link-previous', 'Link to previous', here(linkToPrevious), 'Show the drawing before this hold here too, so the two holds become one'),
      item('hold="1"', 'Hold +1', refusal(() => holdBy(d, edge.id, f.index, 1, {layer, ripple: sheet.ripple})),
        sheet.ripple ? 'Show this drawing one step longer; the other layers hold' : 'Show this drawing one step longer, over the next cel (Ripple is off)'),
      item('hold="-1"', 'Hold −1', refusal(() => holdBy(d, edge.id, f.index, -1, {layer, ripple: sheet.ripple})),
        sheet.ripple ? 'Show this drawing one step shorter' : 'Show this drawing one step shorter, leaving its last cel empty (Ripple is off)'),
      item('insert-steps', `Insert ${count}`, refusal(() => insertSteps(d, edge.id, selection.end + 1, steps)), `Insert ${count} after the selection on every layer; each layer holds its cel there`),
      item('delete-frame', `Delete ${count}`, refusal(() => deleteSteps(d, edge.id, selection.start, selection.end)), 'Delete the selected steps from every layer'),
      item('copy-frames', 'Copy', refusal(() => copyCels(d, edge.id, selection.start, selection.end, {layers: rows})), 'Copy the selected cels'),
      item('paste-frames', 'Paste', clip ? refusal(() => pasteEdit(selection)) : 'Nothing copied yet', 'Paste the copied cels after the selection; the other layers hold'),
      item('repeat', 'Repeat…', refusal(() => repeatEdit(selection, null)), 'Repeat the selected steps over the steps after them, as a loop or back and forth'),
      item('reverse-frames', 'Reverse', refusal(() => reverseSteps(d, edge.id, a, b)), `Play ${which} backwards`),
      item('retime="2"', 'Retime ×2', refusal(() => retimeSteps(d, edge.id, a, b, 2)), `Show ${which} twice as long, on every layer`),
      item('retime="0.5"', 'Retime ×½', refusal(() => retimeSteps(d, edge.id, a, b, 1 / 2)), `Keep every other one of ${which}, on every layer`),
      ...(onTween ? TWEEN_MODES.map(mode => item(`tween="${mode}"`, `Tween: ${mode}`, refusal(() => tweenSpan(d, edge.id, f.index, {layer})),
        `Fill the blank drawings after this hold up to the next drawn one, ${mode === 'dissolve' ? 'flipping whole pixels' : 'mixing every channel'}`)) : []),
      item('clear-cels', 'Clear', refusal(() => clearEdit(selection)), 'Empty the selected cels; the steps, their keys and the other layers stay'),
    ].join('');
  }
  function onionContent() {
    const {before, after} = neighbours(), ids = selectedDrawings(), allPinned = ids.length > 0 && ids.every(id => pinned.has(id)), {min, max, step} = ONION_OPACITY;
    return `<label class="anim-onion-choice" title="Ghosts on each side, where the drawing changes">Ghosts<select data-onion-count>${[1, 2, 3].map(value => `<option ${value === onion.count ? 'selected' : ''}>${value}</option>`).join('')}</select></label>
      <label class="anim-onion-choice anim-onion-opacity" title="How strongly the ghosts show">Opacity<input type="range" data-onion-opacity min="${min}" max="${max}" step="${step}" value="${onion.opacity}" aria-valuetext="${onion.opacity}%"><output data-onion-opacity-value>${onion.opacity}%</output></label>
      <label class="anim-onion-choice" title="Tinted: earlier drawings red, later ones blue and pins green. True colour: the drawings' own colours">Colour<select data-onion-colour>
        <option value="tinted" ${onion.colour === 'tinted' ? 'selected' : ''}>Tinted</option><option value="true" ${onion.colour === 'true' ? 'selected' : ''}>True colour</option></select></label>
      ${menu('before', before)}${menu('after', after)}
      <div class="anim-popover-row">
        <button class="anim-icon-button" data-pin aria-pressed="${allPinned}" aria-label="${allPinned ? 'Unpin' : 'Pin'} the selected drawings" title="${allPinned ? 'Unpin: stop showing the selected drawings as ghosts' : 'Pin: keep the selected drawings as ghosts on every step'}" ${ids.length ? '' : 'disabled'}>${icon('pin')}</button>
        ${pinned.size ? `<button class="anim-icon-button" data-unpin-all aria-label="Unpin all drawings" title="Unpin all ${pinned.size} pinned drawings">${icon('x')}</button>` : ''}
      </div>`;
  }
  const choice = (data, value, on, label, symbol, title) => `<button class="anim-choice" data-${data}="${value}" aria-pressed="${on}" title="${title}">${symbol ? icon(symbol) : ''}<span>${label}</span></button>`;
  // Use drawing…: Replace or Insert after, and a 48 px thumbnail per drawing,
  // the active layer's in first-use order (numbered) and then the others.
  function useContent(edge, f) {
    const layer = sheet.layer, run = runAt(doc(), edge.id, f.index, {layer}), numbers = drawingNumbers(doc(), edge.id, {layer});
    const tiles = drawingChoices(doc(), edge.id, {layer}).map(id => {
      const number = numbers.get(id), here = id === run.id, same = here && use.mode === 'replace';
      const name = number ? `Drawing ${number}` : 'A drawing of another layer';
      return `<button class="anim-use-tile${number ? '' : ' other'}" data-use-drawing="${id}" aria-label="${name}" title="${name}${here ? ', shown here' : ''}" ${here ? 'aria-current="true"' : ''} ${same ? 'disabled' : ''}>
        <canvas class="anim-checker" data-use-thumb="${id}"></canvas><span>${number ?? ''}</span></button>`;
    });
    return `<div class="anim-popover-row" role="group" aria-label="Where the drawing goes">
        ${choice('use-mode', 'replace', use.mode === 'replace', 'Replace', 'replace', 'Show the drawing from this step to the end of the hold')}
        ${choice('use-mode', 'insert', use.mode === 'insert', 'Insert after', 'arrow-line-right', 'Show the drawing on a new step after the hold; the other layers hold')}
      </div>
      <div class="anim-use-grid">${tiles.join('')}</div>`;
  }
  // The layer menu of M6 (6.2) for the layer it was opened for: its name,
  // the eye and the lock (view state), Guide and Hide on this edge, then the
  // edits of its place and its copies. Each edit is tried as the menu
  // renders, so a refused one is disabled with the reason as its title.
  function layerContent(edge) {
    const d = doc(), graph = graphOfEdge(d, edge.id), graphId = graphIdOf(d, graph), layer = layerById(graph, popover.layer);
    if (!layer) return '';
    const can = editable(), label = layerLabel(graph, layer), index = graph.layers.indexOf(layer), view = session.layerView(layer.id, graphId);
    const hiddenHere = Boolean(contentOf(edge, layer.id)?.hidden);
    const refusal = make => {
      if (!can) return 'The animation cannot be changed now';
      try { make();return null; } catch (error) { return error.message; }
    };
    const toggleItem = (data, on, label, refused, title) => `<button class="anim-choice" data-${data} aria-pressed="${on}" title="${text(refused ?? title)}"${reasonOf(refused)} ${refused ? 'disabled' : ''}>${label}</button>`;
    const item = (data, label, refused, title) => `<button role="menuitem" data-${data} title="${text(refused ?? title)}"${reasonOf(refused)} ${refused ? 'disabled' : ''}>${label}</button>`;
    return `<label class="anim-layer-rename">Name<input data-layer-rename maxlength="64" autocomplete="off" value="${text(layer.name)}" placeholder="${text(label)}" ${can ? '' : 'disabled'}></label>
      <div class="anim-popover-row" role="group" aria-label="${text(label)} while you draw">
        ${toggleItem('layer-shown', view.shown, `${icon(view.shown ? 'eye' : 'eye-slash')}<span>Shown</span>`, null, 'Shown on the stage while you draw; hiding it leaves the animation unchanged')}
        ${toggleItem('layer-locked', view.locked, `${icon(view.locked ? 'lock-simple' : 'lock-simple-open')}<span>Locked</span>`, null, 'Locked: nothing paints on it; the animation is unchanged')}
      </div>
      <div class="anim-popover-row" role="group" aria-label="${text(label)} in the animation">
        ${toggleItem('layer-guide', layer.guide, 'Guide', layer.kind === 'drawing' ? refusal(() => setLayerGuide(d, graphId, layer.id, !layer.guide)) : 'Only a drawing layer can be a guide',
          'Rough layer: shown while drawing, never in the animation')}
        ${toggleItem('layer-hide', hiddenHere, 'Hide on this edge', refusal(() => setLayerHidden(d, edge.id, layer.id, !hiddenHere)), 'Hidden on this edge in the animation; other edges still show it')}
      </div>
      <div class="anim-layer-items" role="group" aria-label="Edit ${text(label)}">
        ${item('layer-up', 'Move up', refusal(() => moveLayer(d, graphId, layer.id, index + 1)), 'Draw this layer over the one above it')}
        ${item('layer-down', 'Move down', refusal(() => moveLayer(d, graphId, layer.id, index - 1)), 'Draw this layer under the one below it')}
        ${item('layer-duplicate="share"', 'Duplicate', refusal(() => duplicateLayer(d, graphId, layer.id, {drawings: 'share'})), 'A copy of this layer above it that shows the same drawings')}
        ${item('layer-duplicate="copy"', 'Duplicate drawings', refusal(() => duplicateLayer(d, graphId, layer.id, {drawings: 'copy'})), 'A copy of this layer above it with copies of its drawings, to change on their own')}
        ${item('layer-delete', 'Delete', refusal(() => deleteLayer(d, graphId, layer.id)), layer.kind === 'clip' && clipUses(d, layer.graph).length === 1
    ? `Delete this layer and its subgraph ${graphById(d, layer.graph)?.name ?? ''}, which no other layer shows (undo brings them back)` : 'Delete this layer and what it shows on every edge (undo brings it back)')}
        ${item('layer-add-live', 'Add live subgraph…', can ? (d.graphs ?? []).length ? null : 'There is no subgraph yet: make one with New subgraph in the list under the graph\'s name' : 'The animation cannot be changed now',
    'A layer above this one that runs a subgraph\'s own states, which keep playing across this graph\'s edges')}
      </div>
      <div class="anim-layer-items" role="group" aria-label="Motion of ${text(label)}">
        <label class="anim-layer-rename" title="Parent: this layer follows the moves, turns and scales of the layer chosen">Parent to<select data-layer-parent ${can ? '' : 'disabled'}>
          <option value="">None</option>${graph.layers.filter(other => other !== layer).map(other => `<option value="${other.id}" ${layer.parent === other.id ? 'selected' : ''}>${text(layerLabel(graph, other))}</option>`).join('')}
        </select></label>
        ${item('layer-simplify', 'Simplify keys', refusal(() => simplifyKeys(d, edge.id, layer.id)), 'Remove the keys on this edge that the motion does not need (one undo step)')}
        ${item('layer-bake', 'Bake motion into drawings', refusal(() => bakeTransform(d, edge.id, layer.id)), 'Draw each cel of this edge where the layer is moved, turned and scaled, then remove those keys (one undo step)')}
      </div>
      <div class="anim-layer-items" role="group" aria-label="Combine animations">
        ${layer.kind === 'clip' ? clipControls(d, edge, layer, can) : ''}
        ${layer.kind === 'live' ? liveControls(d, edge, layer, can) : ''}
        ${item('layer-insert', 'Insert animation…', can ? null : 'The animation cannot be changed now', 'Copy another animation into this one as a subgraph, played by a new clip layer above this one')}
        ${layer.kind === 'drawing' || layer.kind === 'clip' ? (() => {
          const rows = subgraphLayers(layer.id), many = rows.length > 1;
          return item('layer-make-subgraph', many ? `Make subgraph of ${rows.length} layers` : 'Make subgraph', refusal(() => makeSubgraph(d, graphId, rows)),
            many ? `Move the ${rows.length} selected layers into one subgraph, played by a clip layer in their place; the animation looks the same`
              : 'Move this layer into a subgraph of its own, played by a clip layer in its place; the animation looks the same');
        })() : ''}
      </div>`;
  }
  // The layers Make subgraph takes from the layer menu of `id`: the rows the
  // dope sheet has selected when they are several and hold `id`, else `id`.
  function subgraphLayers(id) {
    const rows = sheet.selection?.layers ?? [];
    return rows.length > 1 && rows.includes(id) ? rows : [id];
  }
  // A clip layer's controls (6.6): the edge of its subgraph it plays on this
  // edge, looped from its first step, or nothing; and Enter.
  function clipControls(d, edge, layer, can) {
    const child = graphById(d, layer.graph);
    if (!child) return '';
    const entry = contentOf(edge, layer.id), current = entry?.cels.some(cel => cel !== null) ? entry.edge : null;
    return `<label class="anim-layer-rename" title="The edge of ${text(child.name)} this clip plays on this edge, over and over">Plays<select data-clip-edge ${can ? '' : 'disabled'}>
        <option value="">Nothing here</option>${child.edges.map(other => `<option value="${other.id}" ${other.id === current ? 'selected' : ''}>${text(clipEdgeLabel(child, other))} · ${other.steps} ${other.steps === 1 ? 'step' : 'steps'}</option>`).join('')}
      </select></label>
      <button role="menuitem" data-layer-clip-timing title="How it plays here: loop, once or ping-pong, its speed and the step it starts at" ${can && current !== null ? '' : 'disabled'}>Clip settings…</button>
      <button role="menuitem" data-layer-enter title="Open ${text(child.name)} to draw in it; the breadcrumb above the drawing leads back">Enter ${text(child.name)}</button>`;
  }
  // A live layer's controls (6.7): the state it asks for from this step on,
  // written as a key that holds until the next one; Live settings…; Enter.
  function liveControls(d, edge, layer, can) {
    const child = graphById(d, layer.graph);
    if (!child) return '';
    const step = frame().index, asked = requestedState(d, graphIdOf(d, shownGraph()), layer.id, edge.id, step, session.graphParameters?.() ?? {});
    const current = asked === null ? null : Math.round(asked), nodes = [...child.nodes].sort((a, b) => a.id - b.id);
    return `<label class="anim-layer-rename" title="The state ${text(child.name)} is asked for from step ${step + 1} on: a key that holds until the next one">Asks for<select data-live-key ${can ? '' : 'disabled'}>
        ${current === null ? '<option value="" selected>No state</option>' : ''}${nodes.map(node => `<option value="${node.id}" ${node.id === current ? 'selected' : ''}>${text(nodeLabel(node))}</option>`).join('')}
      </select></label>
      <button class="anim-choice" data-live-restart aria-pressed="${contentOf(edge, layer.id)?.restart === true}" title="Start ${text(child.name)} afresh each time this edge starts; otherwise it runs on from the edge before" ${can ? '' : 'disabled'}>Restart on this edge</button>
      <button role="menuitem" data-layer-live-settings title="Its subgraph, the state it asks for at rest, its rate, urgency and loop">Live settings…</button>
      <button role="menuitem" data-layer-enter title="Open ${text(child.name)} to draw in it; the breadcrumb above the drawing leads back">Enter ${text(child.name)}</button>`;
  }
  // Add live subgraph… and Live settings… (6.7): the subgraph, the state it
  // asks for at rest, its rate, urgency and loop. Settings apply at once,
  // each one undo step; Add puts the layer in above the one the menu was
  // opened for.
  let liveDraft = null;
  function liveContent(edge) {
    const d = doc(), graph = graphOfEdge(d, edge.id), graphId = graphIdOf(d, graph), can = editable() ? '' : 'disabled';
    const adding = popover.mode === 'add', layer = layerById(graph, popover.layer);
    const choices = liveChoices(d, graphId);
    if (adding && !choices.length) return '<p class="anim-popover-note">There is no subgraph to run yet. Make one with New subgraph in the list under the graph\'s name, or with Insert animation….</p>';
    let settings = adding ? liveDraft : layer && liveSettings(d, graphId, layer.id);
    if (adding && (!settings || !choices.some(choice => choice.id === settings.graph && !choice.refused))) {
      const first = choices.find(choice => !choice.refused) ?? choices[0];
      settings = liveDraft = {graph: first.id, state: defaultState(graphById(d, first.id)), rate: 1, urgency: 1, loop: true};
    }
    if (!settings) return '<p class="anim-popover-note">This layer runs no subgraph.</p>';
    const child = graphById(d, settings.graph), nodes = [...(child?.nodes ?? [])].sort((a, b) => a.id - b.id);
    const listed = adding || choices.some(choice => choice.id === settings.graph) ? choices : [...choices, {id: settings.graph, name: child?.name ?? '?', refused: null}];
    const reasons = listed.filter(choice => choice.refused).map(choice => `<p class="anim-popover-note" data-live-refusal>${text(choice.name)}: ${text(choice.refused)}</p>`);
    const refusedAll = adding && listed.every(choice => choice.refused);
    return `<p class="anim-popover-note">${adding ? 'A live layer runs the states of a subgraph, which keep playing across this graph\'s edges.' : `${text(layerLabel(graph, layer))} runs ${text(child?.name ?? '?')}:`}</p>
      <label class="anim-layer-rename">Subgraph<select data-live-graph data-focus="live-graph" ${can}>${listed.map(choice => `<option value="${choice.id}" ${choice.id === settings.graph ? 'selected' : ''} ${choice.refused ? 'disabled' : ''}>${text(choice.name)}</option>`).join('')}</select></label>
      <label class="anim-layer-rename" title="The state it asks for where no key says otherwise">Asks for<select data-live-state data-focus="live-state" ${can}>
        <option value="" ${settings.state === null ? 'selected' : ''}>No state</option>${nodes.map(node => `<option value="${node.id}" ${node.id === settings.state ? 'selected' : ''}>${text(nodeLabel(node))}</option>`).join('')}</select></label>
      <div class="anim-popover-row">
        <label class="anim-clip-field" title="Its speed: 2 plays it twice as fast, 0 holds it">Rate<input type="number" data-live-rate data-focus="live-rate" min="${LIVE_RATE.min}" max="${LIVE_RATE.max}" step="${LIVE_RATE.step}" value="${settings.rate}" inputmode="decimal" ${can}></label>
        <label class="anim-clip-field" title="Picks between parallel transitions: 1 takes the shortest, 0 the longest">Urgency<input type="number" data-live-urgency data-focus="live-urgency" min="0" max="1" step="0.05" value="${settings.urgency}" inputmode="decimal" ${can}></label>
        <button class="anim-choice" data-live-loop aria-pressed="${settings.loop}" title="Play the loop of the state it rests at" ${can}>Loop</button>
      </div>
      ${reasons.join('')}
      ${adding ? `<button class="anim-popover-action" data-live-add data-focus="live-add" title="Add the live layer above ${text(layer ? layerLabel(graph, layer) : 'the active layer')}" ${can} ${refusedAll ? 'disabled' : ''}>Add live layer</button>` : ''}`;
  }
  // A change in the live dialog: kept for Add, applied at once in Live settings….
  function liveChange(change) {
    if (!popover || popover.kind !== 'live') return;
    if (popover.mode === 'add') {
      if (change.graph !== undefined && change.graph !== liveDraft?.graph) change.state = defaultState(graphById(doc(), change.graph));
      liveDraft = {...liveDraft, ...change};
      return;
    }
    const layer = popover.layer;
    layerEdit((d, g) => setLiveSettings(d, g, layer, change));
  }
  function addLiveHere(from) {
    const graph = shownGraph(), below = layerById(graph, from?.layer), at = below ? graph.layers.indexOf(below) + 1 : graph.layers.length, draft = liveDraft;
    closePopover();
    if (!draft) return;
    layerEdit((d, g) => addLiveLayer(d, g, {graph: draft.graph, at, state: draft.state, rate: draft.rate, urgency: draft.urgency, loop: draft.loop}), {select: true});
  }
  // Clip settings… (6.6, Retime clip): how the clip plays its edge here, as
  // a loop, once then empty, once then hold or ping-pong, at 0.25 to 4 times
  // its speed, from a step of its own. Each change is one undo step and the
  // settings stay open.
  function clipContent(edge) {
    const d = doc(), graph = graphOfEdge(d, edge.id), layer = layerById(graph, popover.layer), timing = layer && clipTiming(d, edge.id, layer.id);
    if (!timing) return '<p class="anim-popover-note">This clip plays nothing on this edge; choose what it plays in its layer menu first.</p>';
    const child = graphById(d, layer.graph), played = child.edges.find(other => other.id === contentOf(edge, layer.id).edge), can = editable() ? '' : 'disabled';
    const titles = {loop: 'Again and again', once: 'Once, then nothing until the edge ends', hold: 'Once, then its last step until the edge ends', 'ping-pong': 'Forwards, then backwards, and again'};
    return `<p class="anim-popover-note">${text(layerLabel(graph, layer))} plays ${text(child.name)} › ${text(clipEdgeLabel(child, played))} (${played.steps} ${played.steps === 1 ? 'step' : 'steps'}) on this edge:</p>
      <div class="anim-popover-row" role="group" aria-label="Mode">${CLIP_MODES.map(mode => choice('clip-mode', mode, timing.mode === mode, CLIP_MODE_NAMES[mode], null, titles[mode])).join('')}</div>
      <div class="anim-popover-row" data-clip-fields>
        <label class="anim-clip-field" title="Child steps per step: 2 plays it twice as fast, 0.5 half as fast">Speed ×<input type="number" data-clip-rate data-focus="clip-rate" min="${CLIP_RATE.min}" max="${CLIP_RATE.max}" step="${CLIP_RATE.step}" value="${timing.rate}" inputmode="decimal" aria-label="Speed" ${can}></label>
        <label class="anim-clip-field" title="The step of ${text(clipEdgeLabel(child, played))} it starts at">Start at<input type="number" data-clip-start data-focus="clip-start" min="1" max="${played.steps}" step="1" value="${timing.start + 1}" inputmode="numeric" aria-label="Start step" ${can}></label>
      </div>
      ${playLiveItem(d, graph, layer)}`;
  }
  // Play as live subgraph (6.7), in Clip settings… (the clip's layer menu
  // has no room left in landscape): refused by R4, with the reason written
  // under it, as a touch screen shows no title.
  function playLiveItem(d, graph, layer) {
    let refused = editable() ? null : 'The animation cannot be changed now';
    if (!refused) try { playAsLive(d, graphIdOf(d, graph), layer.id, activeEdge().id); } catch (error) { refused = error.message; }
    return `<button role="menuitem" class="anim-popover-action" data-layer-play-live title="${text(refused ?? 'Run the subgraph\'s own states instead: it keeps playing across this graph\'s edges and is asked for a state')}" ${refused ? 'disabled' : ''}>Play as live subgraph</button>
      ${refused ? `<p class="anim-popover-note" data-play-live-refusal>${text(refused)}</p>` : ''}`;
  }
  function clipSettings(change) {
    const edge = activeEdge(), layer = popover?.layer;
    if (edge && layer !== null && layer !== undefined) layerEdit(d => setClipTiming(d, edge.id, layer, change));
  }
  // Insert animation…: the other animations of this kind; one of another
  // size is listed but refused, with the reason written under the list, as a
  // touch screen shows no title.
  function insertContent() {
    const choices = session.insertChoices?.() ?? [];
    if (!choices.length) return '<p class="anim-popover-note">No other animation of this kind to insert yet.</p>';
    const reasons = choices.filter(choice => choice.refused).map(choice => `<p class="anim-popover-note" data-insert-refusal>${text(choice.refused)}.</p>`);
    return `<p class="anim-popover-note">Insert as a clip layer:</p><div class="anim-layer-items" role="group" aria-label="Animations to insert">${choices.map(choice =>
      `<button role="menuitem" data-insert-animation="${text(choice.key)}" title="${text(choice.refused ?? `Copy ${choice.name} into this animation as a subgraph played by a new clip layer`)}" ${choice.refused ? 'disabled' : ''}>${text(choice.name)}</button>`).join('')}</div>${reasons.join('')}`;
  }
  async function insertChosen(key, from) {
    if (!editable() || !activeEdge()) return;
    stop();
    const graph = shownGraph(), layer = layerById(graph, from?.layer), at = layer ? graph.layers.indexOf(layer) + 1 : graph.layers.length;
    try {
      const result = await session.insertAnimation(key, {at});
      if (result) session.selectLayer(result.layer);
    } catch (error) { onError(error); }
  }
  // The key menu (6.5) of the keys a layer has at one step: their speed
  // curve and Delete key, each one undo step. The curve the keys share is
  // marked.
  function keysAt(edge, layer, step) {
    const tracks = contentOf(edge, layer)?.tracks ?? {}, selection = {};
    for (const [property, track] of Object.entries(tracks)) if (track.some(key => key.t === step)) selection[property] = [step];
    return Object.keys(selection).length ? selection : null;
  }
  function keyContent(edge) {
    const {layer, step} = popover, selection = keysAt(edge, layer, step), d = doc();
    if (!selection) return '<p class="anim-popover-note">No key at this step.</p>';
    const tracks = contentOf(edge, layer).tracks, curves = new Set(Object.keys(selection).map(property => JSON.stringify(tracks[property].find(key => key.t === step).curve ?? null)));
    const refusal = make => { try { make();return null; } catch (error) { return error.message; } };
    const item = (data, label, refused, title, current = false) => `<button role="menuitem" data-${data} ${current ? 'aria-current="true"' : ''} title="${text(refused ?? title)}"${reasonOf(refused)} ${refused ? 'disabled' : ''}>${current ? '✓ ' : ''}${label}</button>`;
    const curve = (name, label, title) => item(`sheet-key-curve="${name}"`, label, refusal(() => setKeyCurves(d, edge.id, layer, selection, CURVE_PRESETS[name])), title,
      curves.size === 1 && curves.has(JSON.stringify(CURVE_PRESETS[name])));
    const names = Object.keys(selection).map(property => PROPERTY_NAMES[property] ?? property).join(', ');
    return `<p class="anim-popover-note">Step ${step + 1}: ${text(names)}</p>
      ${curve('hold', 'Hold', 'Keep this value until the next key, then jump')}
      ${curve('linear', 'Linear', 'Move to the next key at an even speed')}
      ${curve('ease-in-out', 'Ease in/out', 'Start slowly and slow down into the next key')}
      ${item('sheet-key-delete', 'Delete key', refusal(() => deleteKeys(d, edge.id, layer, selection)), 'Remove the keys at this step')}`;
  }
  // Repeat…: Loop or Ping-pong, over the rest of the edge or up to a step.
  function repeatContent(edge, selection) {
    const {start, end} = selection, last = edge.steps - 1, rest = repeat.until === null;
    const until = rest ? last : Math.max(end + 1, Math.min(last, repeat.until)), steps = (a, b) => a === b ? `step ${a + 1}` : `steps ${a + 1} to ${b + 1}`;
    return `<div class="anim-popover-row" role="group" aria-label="Repeat as">
        ${choice('repeat-mode', 'loop', repeat.mode === 'loop', 'Loop', 'repeat', 'Again and again: 1 2 3 1 2 3')}
        ${choice('repeat-mode', 'ping-pong', repeat.mode === 'ping-pong', 'Ping-pong', 'arrows-left-right', 'Back and forth: 1 2 3 2 1 2 3')}
      </div>
      <div class="anim-popover-row" role="group" aria-label="Steps to fill">
        ${choice('repeat-over', 'rest', rest, 'Rest of the edge', null, 'Fill every step after the selection')}
        ${choice('repeat-over', 'range', !rest, 'Up to step', null, 'Fill the steps after the selection up to a step')}
        <input type="number" data-repeat-until aria-label="Last step to fill" min="${end + 2}" max="${last + 1}" step="1" value="${until + 1}" ${rest ? 'disabled' : ''}>
      </div>
      <button class="anim-popover-action" data-repeat-run title="One undo step">Repeat ${steps(start, end)} over ${steps(end + 1, until)}</button>`;
  }
  // The popovers that edit the document.
  const EDITS = ['cel', 'use', 'repeat', 'key', 'insert', 'clip', 'live'];
  function openPopover(kind, {x = 0, y = 0, anchor = null, layer = null, step = null, mode = null} = {}) {
    if (!activeEdge() || (EDITS.includes(kind) && !editable())) return;
    // The layer menu's header or button closes the menu it opened.
    if (kind === 'layer' && popover?.kind === 'layer' && popover.layer === layer) { closePopover();return; }
    stop();
    popover = {kind, x, y, anchor, layer, step, mode};
    if (kind === 'live' && mode === 'add') liveDraft = null;
    renderPopover();
    renderBar();
  }
  function closePopover() {
    if (!popover) return;
    popover = null;
    pop.hidden = true;pop.replaceChildren();delete pop.dataset.kind;
    renderBar();
  }
  const togglePopover = (kind, anchor) => popover?.kind === kind ? closePopover() : openPopover(kind, {anchor});
  // Opens upwards from the bar button or the point it was asked at, inside
  // the part's width.
  function renderPopover() {
    if (!popover) return;
    if (!activeEdge()) { closePopover();return; }
    const {kind} = popover;
    pop.hidden = false;pop.dataset.kind = kind;
    pop.setAttribute('role', kind === 'cel' || kind === 'key' ? 'menu' : 'group');
    pop.setAttribute('aria-label', {cel: 'Cel menu', use: 'Use drawing', repeat: 'Repeat', onion: 'Onion skin settings', more: 'More', light: 'Light table', layer: 'Layer menu', key: 'Key menu', insert: 'Insert animation', clip: 'Clip settings', live: 'Live subgraph'}[kind]);
    pop.innerHTML = popoverContent(kind);
    showRefusal();
    if (kind === 'use') for (const canvas of pop.querySelectorAll('[data-use-thumb]')) copyThumbnail(canvas, sheet.thumbnail(Number(canvas.dataset.useThumb)));
    const button = popover.anchor && bar.querySelector(`[data-focus="${popover.anchor}"]`);
    // The bar button it opened from is gone (Full has no More), so it closes.
    if (popover.anchor && !button) { closePopover();return; }
    const part = parent.getBoundingClientRect(), anchor = button?.getBoundingClientRect();
    // A bar popover opens above the whole bar, so that on a wrapped bar it
    // never covers the buttons of the row above its own.
    const x = anchor ? anchor.left : popover.x, y = anchor ? Math.min(anchor.top, bar.getBoundingClientRect().top) : popover.y;
    // It may take the room above that point, so a long menu (a clip's layer
    // menu in landscape) shows whole instead of scrolling items out of sight.
    pop.style.maxHeight = Math.max(120, Math.floor(y - 8)) + 'px';
    pop.style.left = Math.max(0, Math.min(x - part.left, part.width - pop.offsetWidth)) + 'px';
    pop.style.bottom = Math.max(0, part.bottom - y + 4) + 'px';
  }
  // The dope sheet's thumbnail, copied at its size; CSS shows it at 48 px.
  function copyThumbnail(canvas, source) {
    if (!source) return;
    canvas.width = source.width;canvas.height = source.height;
    try { canvas.getContext?.('2d')?.drawImage(source, 0, 0); } catch {}
  }
  // A press outside closes the open popover. On the stage it does nothing
  // else, so the tap that dismisses a menu never paints, fills or selects.
  // A press outside the readout's field closes it too; one in the bar does
  // that with its click, as the field is wider than the readout and the
  // buttons after it would move away under the press. The menu of a select
  // in the popover (dropdowns.js) opens outside it, so a press there is the
  // popover's: closing it would remove the select before the choice lands.
  const inSelectMenu = target => {
    const menu = target.closest?.('.studio-dropdown');
    return Boolean(menu) && [...pop.querySelectorAll('select')].some(select => select.getAttribute('aria-controls') === menu.id);
  };
  const outside = event => {
    if (popover && !pop.contains(event.target) && !event.target.closest?.(POPOVER_BUTTONS) && !inSelectMenu(event.target)) {
      closePopover();
      if (event.target.closest?.('[data-stage]')) { event.preventDefault();event.stopPropagation(); }
    }
    if (readoutOpen && !event.target.closest?.('.anim-readout-field') && !bar.contains(event.target)) { readoutOpen = false;renderBar(); }
  };
  document.addEventListener('pointerdown', outside, true);

  // Events ---------------------------------------------------------------------------------

  // While an edge plays, a press acts at once, so Pause stops on the step
  // that showed when it was pressed and a step button acts even if the steps
  // reach the end of the edge (which disables it) before the release; the
  // click that may follow is dropped. Keyboard clicks (detail 0) always go
  // through.
  let pressed = false;
  bar.addEventListener('pointerdown', event => {
    pressed = false;
    const button = event.target.closest('button');
    if (!playing || event.button !== 0 || !button || button.disabled) return;
    pressed = true;
    act(button);
  });
  bar.addEventListener('click', event => {
    const button = event.target.closest('button');
    // The readout's field closes first, so a popover that the click opens
    // finds its bar button where it stays; the patched bar keeps the button.
    if (readoutOpen && !event.target.closest('.anim-readout-field')) { readoutOpen = false;renderBar(); }
    if (pressed && event.detail) pressed = false;
    else if (button && !button.disabled) act(button);
  });
  pop.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();event.stopPropagation();
    closePopover();
  });
  pop.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (button && !button.disabled && !button.closest('.anim-stepper')) { if (popover) popover.why = null;act(button); }
    else if (!button) explainRefusal(event);
  });
  // A tap on a refused item of a menu, on a touch screen, lands on the menu
  // under it: its reason is written out under the item until the menu closes
  // or another item acts. The item is found by its first data attribute,
  // so the note survives the menu's re-rendering.
  function explainRefusal(event) {
    const inside = box => event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
    const item = [...pop.querySelectorAll('button:disabled[data-reason]')].find(button => inside(button.getBoundingClientRect()));
    if (!item || !popover) return;
    const name = item.getAttributeNames().find(attribute => attribute.startsWith('data-') && attribute !== 'data-reason');
    popover.why = {selector: `[${name}="${item.getAttribute(name).replace(/["\\]/g, '\\$&')}"]`, text: item.dataset.reason};
    showRefusal();
  }
  function showRefusal() {
    pop.querySelector('[data-menu-why]')?.remove();
    const item = popover?.why && pop.querySelector(popover.why.selector);
    if (!item) return;
    const note = document.createElement('p');
    note.className = 'anim-popover-note anim-menu-why';note.dataset.menuWhy = '';note.setAttribute('role', 'status');
    note.textContent = popover.why.text;
    item.after(note);
  }
  function act(button) {
    const is = selector => button.matches(selector), from = popover;
    // Cel menu items close the menu first, so the edit's events find it gone.
    // Use drawing… and Repeat… open where it was.
    if (button.getAttribute('role') === 'menuitem' || is('[data-use-drawing],[data-repeat-run]')) closePopover();
    const reopen = kind => openPopover(kind, {x: from?.x, y: from?.y, anchor: from?.anchor});
    if (is('[data-play]')) togglePlay();
    else if (is('[data-step-frame]')) { stop();select(frame().index + Number(button.dataset.stepFrame)); }
    else if (is('[data-readout]')) openReadout();
    else if (is('[data-onion]')) setOnion({on: !onion.on});
    else if (is('[data-onion-menu]')) togglePopover('onion', 'onion-menu');
    else if (is('[data-pin]')) togglePin();
    else if (is('[data-unpin-all]')) clearPins();
    else if (is('[data-loop-range]')) { loopRange = !loopRange;render(); }
    else if (is('[data-range]')) sheet.setRange(!sheet.range);
    else if (is('[data-ripple]')) sheet.setRipple(!sheet.ripple);
    else if (is('[data-light-menu]')) togglePopover('light', 'light-menu');
    else if (is('[data-light-table]')) session.setLightTable(button.dataset.lightTable);
    else if (is('[data-parent-context]')) session.setParentShown(!session.parentShown);
    else if (is('[data-add-layer]')) { if (popover?.kind === 'more') closePopover();addDrawingLayer(); }
    else if (is('[data-clear-cels]')) clearSelected();
    else if (is('[data-layer-shown],[data-layer-locked],[data-layer-guide],[data-layer-hide],[data-layer-up],[data-layer-down],[data-layer-duplicate],[data-layer-delete],[data-layer-simplify],[data-layer-bake],[data-layer-make-subgraph],[data-layer-enter],[data-layer-clip-timing],[data-layer-play-live],[data-layer-live-settings],[data-layer-add-live]')) layerAction(button, from);
    else if (is('[data-live-loop]')) liveChange({loop: button.getAttribute('aria-pressed') !== 'true'});
    else if (is('[data-live-restart]') && from?.layer !== undefined) { const edge = activeEdge(), id = from.layer;layerEdit(d => setLiveRestart(d, edge.id, id, button.getAttribute('aria-pressed') !== 'true')); }
    else if (is('[data-live-add]')) addLiveHere(from);
    else if (is('[data-clip-mode]')) clipSettings({mode: button.dataset.clipMode});
    else if (is('[data-layer-insert]')) openPopover('insert', {x: from?.x, y: from?.y, layer: from?.layer});
    else if (is('[data-insert-animation]')) insertChosen(button.dataset.insertAnimation, from);
    else if (is('[data-sheet-key-curve],[data-sheet-key-delete]')) keyAction(button, from);
    else if (is('[data-sheet-zoom]')) sheet.zoomBy(Number(button.dataset.sheetZoom));
    else if (is('[data-sheet-mode]')) sheet.setCompact(!sheet.compact);
    else if (is('[data-cel-menu]')) togglePopover('cel', 'cel-menu');
    else if (is('[data-more-menu]')) togglePopover('more', 'more-menu');
    else if (is('[data-new-drawing]')) newDrawing('replace');
    else if (is('[data-add-frame]')) newDrawing('insert');
    else if (is('[data-use-drawing]')) useChosen(Number(button.dataset.useDrawing));
    else if (is('[data-use-mode]')) use.mode = button.dataset.useMode;
    else if (is('[data-use-drawing-menu]')) reopen('use');
    else if (is('[data-make-unique]')) unique();
    else if (is('[data-split-hold]')) split();
    else if (is('[data-link-previous]')) link();
    else if (is('[data-hold]')) hold(Number(button.dataset.hold));
    else if (is('[data-insert-steps]')) insert();
    else if (is('[data-delete-frame]')) sheet.removeSelected();
    else if (is('[data-copy-frames]')) copy();
    else if (is('[data-paste-frames]')) paste();
    else if (is('[data-repeat]')) { repeat.until = null;reopen('repeat'); }
    else if (is('[data-repeat-mode]')) repeat.mode = REPEAT_MODES.includes(button.dataset.repeatMode) ? button.dataset.repeatMode : 'loop';
    else if (is('[data-repeat-over]')) repeat.until = button.dataset.repeatOver === 'rest' ? null : activeEdge().steps - 1;
    else if (is('[data-repeat-run]')) repeatSelected();
    else if (is('[data-reverse-frames]')) reverse();
    else if (is('[data-retime]')) retime(Number(button.dataset.retime));
    else if (is('[data-tween]')) tween(button.dataset.tween);
    if (popover && popover.kind !== 'cel') renderPopover();
  }
  // An item of the layer menu, for the layer the menu was opened for. Moves
  // open the menu again where it was, so a layer can be moved step by step.
  function layerAction(button, from) {
    const is = selector => button.matches(selector), d = doc(), edge = activeEdge(), graph = shownGraph(), id = from?.layer, layer = layerById(graph, id);
    if (!layer) return;
    const graphId = graphIdOf(d, graph), view = session.layerView(id, graphId), index = graph.layers.indexOf(layer);
    if (is('[data-layer-shown]')) session.setLayerView(id, {shown: !view.shown}, graphId);
    else if (is('[data-layer-locked]')) session.setLayerView(id, {locked: !view.locked}, graphId);
    else if (is('[data-layer-guide]')) layerEdit((doc, g) => setLayerGuide(doc, g, id, !layer.guide));
    else if (is('[data-layer-hide]')) layerEdit(doc => setLayerHidden(doc, edge.id, id, !contentOf(edge, id)?.hidden));
    else if (is('[data-layer-duplicate]')) layerEdit((doc, g) => duplicateLayer(doc, g, id, {drawings: button.dataset.layerDuplicate}), {select: true});
    else if (is('[data-layer-delete]')) {
      // The row that takes the deleted active row's place stays active: the
      // one under it, or above it for the bottom row.
      const active = session.layer === id, next = graph.layers[index === 0 ? 1 : index - 1];
      if (layerEdit((doc, g) => deleteLayer(doc, g, id)) !== undefined && active && next) session.selectLayer(next.id);
    }
    else if (is('[data-layer-simplify]')) layerEdit(doc => simplifyKeys(doc, edge.id, id));
    else if (is('[data-layer-bake]')) layerEdit(doc => bakeTransform(doc, edge.id, id));
    else if (is('[data-layer-make-subgraph]')) layerEdit((doc, g) => makeSubgraph(doc, g, subgraphLayers(id)), {select: true});
    else if (is('[data-layer-enter]')) session.enterClip?.(id);
    else if (is('[data-layer-clip-timing]')) openPopover('clip', {x: from.x, y: from.y, layer: id});
    else if (is('[data-layer-play-live]')) layerEdit((doc, g) => playAsLive(doc, g, id, edge.id));
    else if (is('[data-layer-live-settings]')) openPopover('live', {x: from.x, y: from.y, layer: id, mode: 'settings'});
    else if (is('[data-layer-add-live]')) openPopover('live', {x: from.x, y: from.y, layer: id, mode: 'add'});
    else {
      layerEdit((doc, g) => moveLayer(doc, g, id, index + (is('[data-layer-up]') ? 1 : -1)));
      openPopover('layer', {x: from.x, y: from.y, layer: id});
    }
  }
  // An item of the key menu, for the keys at the step it was opened for.
  function keyAction(button, from) {
    const edge = activeEdge(), selection = edge && from && keysAt(edge, from.layer, from.step);
    if (!selection) return;
    if (button.matches('[data-sheet-key-delete]')) layerEdit(doc => deleteKeys(doc, edge.id, from.layer, selection));
    else layerEdit(doc => setKeyCurves(doc, edge.id, from.layer, selection, CURVE_PRESETS[button.dataset.sheetKeyCurve]));
  }
  function openReadout() {
    stop();
    readoutOpen = true;
    renderBar();
    const field = bar.querySelector('[data-readout-field]');
    field?.focus({preventScroll: true});field?.select?.();
  }
  parent.addEventListener('change', event => {
    const input = event.target;
    if (input.matches('[data-fps]')) {
      try { session.edit(d => setFps(d, Number(input.value))); } catch (error) { input.value = String(doc().fps);onError(error); }
    } else if (input.matches('[data-readout-field]')) {
      const value = Math.round(Number(input.value));
      if (Number.isFinite(value)) select(value - 1);
    } else if (input.matches('[data-onion-count]')) setOnion({count: Number(input.value)});
    else if (input.matches('[data-onion-opacity]')) setOnion({opacity: Number(input.value)});
    else if (input.matches('[data-onion-colour]')) setOnion({colour: input.value});
    else if (input.matches('[data-repeat-until]')) { const value = Math.round(Number(input.value));if (Number.isFinite(value)) repeat.until = value - 1; }
    else if (input.matches('[data-layer-rename]') && popover?.kind === 'layer') {
      const id = popover.layer, name = input.value.trim();
      if (name !== layerById(shownGraph(), id)?.name) layerEdit((d, g) => renameLayer(d, g, id, name));
    }
    else if (input.matches('[data-clip-edge]') && popover?.kind === 'layer') {
      const id = popover.layer, edge = activeEdge();
      layerEdit(d => setClipEdge(d, edge.id, id, input.value === '' ? null : Number(input.value)));
    }
    else if (input.matches('[data-clip-rate]') && popover?.kind === 'clip') clipSettings({rate: Number(input.value)});
    else if (input.matches('[data-live-key]') && popover?.kind === 'layer' && input.value !== '') {
      const id = popover.layer, edge = activeEdge(), step = frame().index, value = Number(input.value);
      layerEdit(d => setKeyValue(d, edge.id, id, 'state', step, value));
    }
    else if (input.matches('[data-live-graph]')) liveChange({graph: Number(input.value)});
    else if (input.matches('[data-live-state]')) liveChange({state: input.value === '' ? null : Number(input.value)});
    else if (input.matches('[data-live-rate]') && input.value !== '') liveChange({rate: Math.max(LIVE_RATE.min, Math.min(LIVE_RATE.max, Number(input.value)))});
    else if (input.matches('[data-live-urgency]') && input.value !== '') liveChange({urgency: Math.max(0, Math.min(1, Number(input.value)))});
    else if (input.matches('[data-clip-start]') && popover?.kind === 'clip') clipSettings({start: Math.round(Number(input.value)) - 1});
    else if (input.matches('[data-layer-parent]') && popover?.kind === 'layer') {
      const id = popover.layer;
      layerEdit((d, g) => setParent(d, g, id, input.value === '' ? null : Number(input.value)));
    }
    else if (input.matches('[data-onion-before],[data-onion-after]')) choose(input.matches('[data-onion-before]') ? 'before' : 'after', input.value === 'none' ? null : input.value === 'loops' ? undefined : input.value === 'all' ? 'all' : Number(input.value));
    if (popover && popover.kind !== 'cel' && pop.contains(input)) renderPopover();
  });
  // The opacity slider shows each value as it is dragged; the popover is not
  // rebuilt until the slider is let go.
  pop.addEventListener('input', event => {
    if (!event.target.matches('[data-onion-opacity]')) return;
    setOnion({opacity: Number(event.target.value)});
    const output = pop.querySelector('[data-onion-opacity-value]');
    if (output) output.textContent = onion.opacity + '%';
    event.target.setAttribute('aria-valuetext', onion.opacity + '%');
  });
  bar.addEventListener('keydown', event => {
    if (!event.target.matches?.('[data-readout-field]') || (event.key !== 'Enter' && event.key !== 'Escape')) return;
    event.preventDefault();event.stopPropagation();
    if (event.key === 'Enter') { const value = Math.round(Number(event.target.value));if (Number.isFinite(value)) select(value - 1); }
    readoutOpen = false;
    renderBar();
  });

  // Keys of 6.9 that belong to the timeline: , and . step through the edge,
  // N adds a new drawing after the hold, Shift+N a drawing layer (6.11), O
  // switches the onion skin, and Escape closes an open popover.
  function handleKey(event) {
    if (!doc() || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return false;
    if (event.key === 'Escape' && popover) { event.preventDefault();closePopover();return true; }
    if (event.target?.closest?.(TEXT_TARGETS)) return false;
    const f = frame(), key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    if ((key === ',' || key === '.') && f) { event.preventDefault();stop();select(f.index + (key === '.' ? 1 : -1));return true; }
    if (key === 'n' && event.shiftKey && f && editable()) { event.preventDefault();addDrawingLayer();return true; }
    if (key === 'n' && f && editable()) { event.preventDefault();newDrawing();return true; }
    if (key === 'o' && f) { event.preventDefault();setOnion({on: !onion.on});return true; }
    return false;
  }

  function update(event) {
    if (['open', 'close', 'reload', 'edit', 'undo', 'redo'].includes(event.reason)) docChanges++;
    if (['open', 'close', 'reload'].includes(event.reason)) { stop();choices.clear();readoutOpen = false;closePopover(); }
    // A reload keeps the pins whose drawings still exist; another animation starts without any.
    if (event.reason === 'open' || event.reason === 'close') pinned.clear();
    else if (doc()) for (const id of [...pinned]) if (!doc().pixels.has(id)) pinned.delete(id);
    if (playing && activeEdge()?.id !== playEdge) stop();
    // The layer menu belongs to its layer: it closes when another becomes
    // active, or when its layer is gone.
    if (['layer', 'clip'].includes(popover?.kind) && popover.layer !== sheet.layer && !['frame', 'parameters', 'layers'].includes(event.reason)) closePopover();
    sheet.update(event);
    renderBar();
    // Playback rebuilds the bar on every step; an open popover is left alone then.
    if (popover && !(playing && event.reason === 'frame')) renderPopover();
  }
  render();

  return {
    update,
    handleKey,
    ghosts,
    togglePlay,
    play,
    stop,
    get playing() { return Boolean(playing); },
    // The graph preview starts (true) or ends (false).
    setPreview(value) {
      previewing = Boolean(value);
      if (previewing) { stop();closePopover(); }
      render();
    },
    get onion() { return {...onion}; },
    setOnion,
    get pinned() { return [...pinned]; },
    togglePin,
    clearPins,
    // The neighbour entries for the selected edge and the ones in use.
    get neighbours() { const list = neighbours();return {...list, before: list.before, after: list.after, chosen: {before: chosen('before', list.before), after: chosen('after', list.after)}}; },
    choose,
    // The dope sheet (anim-dopesheet.js).
    sheet,
    get loopRange() { return loopRange; },
    // Opens the cel menu at a client point, as a long press does.
    openMenu: (x = 0, y = 0) => openPopover('cel', {x, y}),
    closePopover,
    destroy() {
      stop();
      document.removeEventListener('pointerdown', outside, true);
      sheet.destroy();
      parent.replaceChildren();
    },
  };
}
