/**
 * The detection feature: what the player's sensors have found.
 *
 *   map      emitter markers and link lines (render/emitterMarkers.ts)
 *   sidebar  the "Detections" section: summary line, one row per shown emitter
 *            (label, best sensor, SNR, Pd) and the ground-truth toggle
 *
 * Everything is drawn from `buildEmitterViews`, which returns the SHOWN emitters
 * only (detected, or all while ground truth is on): a hidden emitter has no marker,
 * no row and no other trace here. The detection state itself is kept up to date by
 * the detection controller; this module only renders `context.state`.
 *
 *   marker or row click -> state.inspectEmitter(id): selects the emitter and, when no
 *                          sensor is selected, its best sensor, so the link inspector
 *                          opens at once (Escape clears it, see sensorPanel)
 *   link line click     -> state.inspectPair(sensorId, emitterId): both ends
 *   marker or row hover -> highlight on the map and in the list (view state only)
 *
 * The pair the inspector shows (`state.selectedPair`) is drawn as a strong white
 * line on top of the link lines, also when that sensor does not detect the emitter.
 */
import { EmitterMarkerLayer } from '../render/emitterMarkers';
import type { EmitterMarkerSnapshot, InspectedLinkSpec, LinkLineSpec } from '../render/emitterMarkers';
import type { AppContext } from './appContext';
import { buildEmitterViews, detectionLinks, detectionSummaryText, emitterReadout } from './emitterViews';
import type { EmitterView } from './emitterViews';

function create<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

/** A click this close to a link line (screen px) selects the link. */
const LINK_HIT_TOLERANCE_PX = 6;

/** The elements of one list row, rewritten in place while the numbers change. */
interface DetectionRow {
  readonly item: HTMLLIElement;
  readonly label: HTMLElement;
  readonly tag: HTMLElement;
  readonly sensor: HTMLElement;
  readonly snr: HTMLElement;
  readonly pd: HTMLElement;
  readonly margin: HTMLElement;
  readonly note: HTMLElement;
}

/** What the 'emitterMarkers' debug probe returns. */
export interface EmitterMarkerProbe {
  /** The emitter markers on the map right now. */
  readonly shown: readonly EmitterMarkerSnapshot[];
  /** The link lines on the map right now. */
  readonly links: readonly LinkLineSpec[];
  /** The inspected link drawn on top of them, or null. */
  readonly inspectedLink: InspectedLinkSpec | null;
  /** Emitter ids of the list rows, in order. */
  readonly rowIds: readonly string[];
  readonly selectedId: string | null;
  readonly highlightedId: string | null;
  readonly groundTruthEnabled: boolean;
}

/** Adds the "Detections" section, the emitter markers and the link lines. */
export function addDetectionFeature(context: AppContext): void {
  const { state } = context;

  // --- sidebar ----------------------------------------------------------------
  const section = context.sidebar.addSection('detections', 'Detections');
  const summary = section.addElement(create('div', 'detection-summary'));
  summary.id = 'detection-summary';
  const list = section.addElement(create('ul', 'detection-list'));
  list.id = 'detection-list';
  const emptyNote = section.addNote('');
  emptyNote.id = 'detection-empty';
  const groundTruth = section.addCheckbox({
    id: 'ground-truth-toggle',
    label: 'Reveal all emitters (ground truth, debug)',
    title: 'Shows every emitter of the scenario; the ones no sensor detects are drawn dimmed',
    checked: state.groundTruthEnabled,
    onChange: (checked) => state.setGroundTruthEnabled(checked),
  });

  // --- map --------------------------------------------------------------------
  /** Emitter under the pointer on the map / in the list (view state, not game state). */
  let hoveredMarkerId: string | null = null;
  let hoveredRowId: string | null = null;
  const rows = new Map<string, DetectionRow>();

  const applyHighlight = (): void => {
    const highlightedId = hoveredRowId ?? hoveredMarkerId;
    layer.setHighlighted(highlightedId);
    for (const [emitterId, row] of rows) row.item.classList.toggle('is-highlighted', emitterId === highlightedId);
  };

  const layer = new EmitterMarkerLayer({
    parent: context.scene.markers,
    camera: context.camera,
    callbacks: {
      onSelect: (id) => state.inspectEmitter(id),
      onHover: (id) => {
        hoveredMarkerId = id;
        applyHighlight();
      },
    },
  });

  // --- list -------------------------------------------------------------------
  const createRow = (emitterId: string): DetectionRow => {
    const item = create('li', 'detection-item');
    item.dataset.emitterId = emitterId;
    item.tabIndex = 0;

    const head = create('div', 'detection-item-head');
    const label = create('span', 'detection-item-label');
    const tag = create('span', 'detection-item-tag');
    head.append(label, tag);

    const detail = create('div', 'detection-item-detail');
    const value = (field: string): HTMLElement => {
      const node = create('span', 'detection-item-value');
      node.dataset.field = field;
      detail.append(node);
      return node;
    };
    const sensor = value('sensor');
    const snr = value('snr');
    const pd = value('pd');
    const margin = value('margin');
    const note = create('div', 'detection-item-note');
    note.dataset.field = 'note';
    item.append(head, detail, note);

    item.addEventListener('click', () => state.inspectEmitter(emitterId));
    item.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        state.inspectEmitter(emitterId);
      }
    });
    item.addEventListener('pointerenter', () => {
      hoveredRowId = emitterId;
      applyHighlight();
    });
    item.addEventListener('pointerleave', () => {
      if (hoveredRowId !== emitterId) return;
      hoveredRowId = null;
      applyHighlight();
    });
    return { item, label, tag, sensor, snr, pd, margin, note };
  };

  const fillRow = (row: DetectionRow, view: EmitterView): void => {
    const readout = emitterReadout(view);
    const hasLink = view.bestSensorId !== null;
    row.item.classList.toggle('is-undetected', !view.detected);
    row.item.dataset.detected = view.detected ? 'true' : 'false';
    setText(row.label, readout.title);
    setText(row.tag, view.detected ? '' : 'undetected');
    row.tag.hidden = view.detected;
    setText(row.sensor, hasLink ? readout.sensorText : '');
    setText(row.snr, hasLink ? `SNR ${readout.snrText}` : '');
    setText(row.pd, hasLink ? `Pd ${readout.pdText}` : '');
    // The margin to the required SNR says how far an undetected emitter is from being heard.
    setText(row.margin, hasLink && !view.detected ? `margin ${readout.marginText}` : '');
    const notes: string[] = [];
    if (!hasLink) notes.push(view.sensorCount === 0 ? 'no sensors placed' : 'no sensor in band');
    if (readout.airborneText !== '') notes.push(readout.airborneText);
    setText(row.note, notes.join(' · '));
    row.note.hidden = notes.length === 0;
    row.item.title = view.detected
      ? `${readout.title}: best sensor ${readout.sensorText}, margin ${readout.marginText} over the required SNR`
      : `${readout.title}: not detected by any sensor (shown by the ground-truth toggle)`;
  };

  /** The inspected pair as a line on the map; positions and the detected flag follow the state. */
  const renderInspectedLink = (): void => {
    const pair = state.selectedPair;
    layer.setInspectedLink(
      pair === null
        ? null
        : {
            sensorId: pair.sensor.id,
            emitterId: pair.emitter.id,
            sensorXM: pair.sensor.xM,
            sensorYM: pair.sensor.yM,
            emitterXM: pair.emitter.xM,
            emitterYM: pair.emitter.yM,
            detected: pair.detection?.detected === true,
          },
    );
  };

  const renderSelection = (): void => {
    const selectedId = state.selectedEmitterId;
    layer.setSelected(selectedId);
    renderInspectedLink();
    for (const [emitterId, row] of rows) {
      const selected = emitterId === selectedId;
      row.item.classList.toggle('is-selected', selected);
      row.item.setAttribute('aria-current', selected ? 'true' : 'false');
    }
  };

  /** Brings the markers, the link lines and the list in line with the state. */
  const render = (): void => {
    // Without automatic detection nothing is revealed by Pd alone: only the ground-truth toggle shows emitters.
    const views =
      state.autoDetectEnabled || state.groundTruthEnabled
        ? buildEmitterViews(state.emitters, state.threatTypes, state.detections, state.groundTruthEnabled)
        : [];

    layer.setMarkers(
      views.map((view) => {
        const readout = emitterReadout(view);
        return {
          id: view.emitter.id,
          xM: view.emitter.xM,
          yM: view.emitter.yM,
          title: readout.title,
          detailLines: readout.detailLines,
          airborne: view.airborne,
          detected: view.detected,
        };
      }),
    );

    const links: LinkLineSpec[] = [];
    for (const link of detectionLinks(views)) {
      const sensor = state.getSensor(link.sensorId);
      const emitter = state.getEmitter(link.emitterId);
      if (sensor === undefined || emitter === undefined) continue;
      links.push({
        sensorId: link.sensorId,
        emitterId: link.emitterId,
        sensorXM: sensor.xM,
        sensorYM: sensor.yM,
        emitterXM: emitter.xM,
        emitterYM: emitter.yM,
        best: link.best,
      });
    }
    layer.setLinks(links);
    // Sensor markers are drawn above the emitter labels: the labels step aside.
    layer.setAvoidPoints(state.sensors);

    // Rows are kept by emitter id, so a row under the pointer survives an update.
    const shownIds = new Set(views.map((view) => view.emitter.id));
    for (const [emitterId, row] of rows) {
      if (shownIds.has(emitterId)) continue;
      row.item.remove();
      rows.delete(emitterId);
      if (hoveredRowId === emitterId) hoveredRowId = null;
    }
    views.forEach((view, index) => {
      let row = rows.get(view.emitter.id);
      if (row === undefined) {
        row = createRow(view.emitter.id);
        rows.set(view.emitter.id, row);
      }
      fillRow(row, view);
      if (list.children[index] !== row.item) list.insertBefore(row.item, list.children[index] ?? null);
    });
    list.hidden = views.length === 0;

    setText(summary, detectionSummaryText(state.detectedEmitterCount, state.emitters.length));
    emptyNote.hidden = views.length !== 0;
    setText(
      emptyNote,
      state.sensorCount === 0
        ? 'Nothing detected. Place sensors to listen for emitters.'
        : 'Nothing detected from the current sensor positions.',
    );

    renderSelection();
    applyHighlight();
  };

  state.on('detectionsChanged', render);
  state.on('groundTruthChanged', (enabled) => {
    groundTruth.value = enabled;
    render();
  });
  // Without automatic detection (the mission game) the list has nothing to show:
  // signals are found on the spectrum display instead.
  const applyAutoDetect = (): void => {
    section.setVisible(state.autoDetectEnabled);
    render();
  };
  state.on('autoDetectChanged', applyAutoDetect);
  section.setVisible(state.autoDetectEnabled);
  state.on('emitterSelectionChanged', renderSelection);
  state.on('selectionChanged', renderInspectedLink);

  // A click on a link line selects both of its ends; the cursor says so. A click that
  // placed a sensor is not a link click as well: the placement disarms within the same
  // click, before this listener runs, so the disarming is remembered until the click is over.
  let placementClick = false;
  state.on('armedTypeChanged', () => {
    placementClick = true;
    queueMicrotask(() => {
      placementClick = false;
    });
  });
  context.camera.onClick((event) => {
    if (state.armedTypeId !== null || placementClick) return;
    const link = layer.linkAt(event.xM, event.yM, LINK_HIT_TOLERANCE_PX);
    if (link !== null) state.inspectPair(link.sensorId, link.emitterId);
  });
  context.camera.onHover((event) => {
    if (state.armedTypeId !== null) return; // the placement crosshair stays
    const overLink = event !== null && layer.linkAt(event.xM, event.yM, LINK_HIT_TOLERANCE_PX) !== null;
    context.camera.idleCursor = overLink ? 'pointer' : 'grab';
  });
  // While a sensor type is armed a click places the sensor, also on top of a marker.
  state.on('armedTypeChanged', (typeId) => {
    layer.interactive = typeId === null;
  });

  render();

  context.addDebugProbe('emitterMarkers', (): EmitterMarkerProbe => ({
    shown: layer.shown,
    links: layer.shownLinks,
    inspectedLink: layer.inspectedLink,
    rowIds: [...list.children].map((item) => (item instanceof HTMLElement ? (item.dataset.emitterId ?? '') : '')),
    selectedId: state.selectedEmitterId,
    highlightedId: hoveredRowId ?? hoveredMarkerId,
    groundTruthEnabled: state.groundTruthEnabled,
  }));
}
