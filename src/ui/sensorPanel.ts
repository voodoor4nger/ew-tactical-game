/**
 * The sensor feature: the sidebar "Sensors" section (place buttons, count, list of
 * placed sensors), placement by clicking the map, the markers on the map and the
 * keyboard shortcuts. All of it is a view of `context.state`:
 *
 *   place button     -> state.toggleArmed(typeId)         (Escape disarms)
 *   map click, armed -> state.placeArmedSensor(xM, yM)    (adds, selects, disarms)
 *   marker drag      -> state.moveSensor / rotateSensor
 *   right-click, list "x", Delete / Backspace -> state.removeSensor
 */
import type { PlacedSensor, SensorType } from '../data/types';
import { SensorMarkerLayer } from '../render/sprites';
import { sampleElevationM } from '../terrain/sample';
import type { AppContext } from './appContext';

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

/** "omni" or "directional 30°". */
export function antennaSummary(sensorType: SensorType): string {
  return sensorType.antenna.kind === 'omni' ? 'omni' : `directional ${sensorType.antenna.beamwidthDeg}°`;
}

/** Bearing as three digits: 7.4 -> "007°". */
export function formatAzimuthDeg(azimuthDeg: number): string {
  const roundedDeg = Math.round(azimuthDeg) % 360;
  return `${String(roundedDeg).padStart(3, '0')}°`;
}

/** True when a key press belongs to a text field and must not act on the map. */
function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLInputElement) {
    // Check boxes, radio buttons and buttons do not take text.
    return !['checkbox', 'radio', 'button', 'range'].includes(target.type);
  }
  return false;
}

/** Adds the markers in scene.markers and keeps them in sync with the state. */
function addSensorMarkers(context: AppContext): void {
  const { state } = context;
  const layer = new SensorMarkerLayer({
    parent: context.scene.markers,
    stage: context.pixi.stage,
    camera: context.camera,
    callbacks: {
      onSelect: (id) => state.selectSensor(id),
      onMove: (id, xM, yM) => state.moveSensor(id, xM, yM),
      onRotate: (id, azimuthDeg) => state.rotateSensor(id, azimuthDeg),
      onRemove: (id) => state.removeSensor(id),
    },
  });

  state.on('sensorAdded', (sensor) => {
    const sensorType = state.sensorTypeOf(sensor.id);
    const antenna = sensorType.antenna;
    layer.add({
      id: sensor.id,
      xM: sensor.xM,
      yM: sensor.yM,
      azimuthDeg: sensor.azimuthDeg,
      antennaKind: antenna.kind,
      beamwidthDeg: antenna.kind === 'directional' ? antenna.beamwidthDeg : 360,
      rotatable: sensorType.rotatable,
    });
  });
  state.on('sensorRemoved', (sensor) => layer.remove(sensor.id));
  state.on('sensorChanged', ({ sensor }) => layer.update(sensor.id, sensor.xM, sensor.yM, sensor.azimuthDeg));
  state.on('selectionChanged', (id) => layer.setSelected(id));

  context.addDebugProbe('markers', () => ({ count: layer.count, draggedId: layer.draggedId }));
}

/** Placement by map click, the crosshair while armed, and the keyboard shortcuts. */
function addSensorInput(context: AppContext): void {
  const { state, camera } = context;

  camera.onClick((event) => {
    if (state.armedTypeId === null || !event.insideMap) return;
    state.placeArmedSensor(event.xM, event.yM);
  });

  state.on('armedTypeChanged', (typeId) => {
    camera.idleCursor = typeId === null ? 'grab' : 'crosshair';
  });

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'Escape') {
      // One step per press: leave placement mode; else clear the emitter selection,
      // which closes the link inspector (the sensor and its overlay stay); else
      // clear the sensor selection.
      if (state.armedTypeId !== null) state.disarmPlacement();
      else if (!isTypingTarget(event.target)) {
        if (state.selectedEmitterId !== null) state.selectEmitter(null);
        else state.selectSensor(null);
      }
      return;
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && !isTypingTarget(event.target)) {
      const selectedId = state.selectedSensorId;
      if (selectedId === null) return;
      event.preventDefault();
      state.removeSensor(selectedId);
    }
  });
}

/** Adds the "Sensors" sidebar section. */
function addSensorSection(context: AppContext): void {
  const { state } = context;
  const section = context.sidebar.addSection('sensors', 'Sensors');

  // --- place buttons --------------------------------------------------------
  const placeRow = section.addElement(create('div', 'sensor-place-row'));
  const placeButtons = new Map<string, HTMLButtonElement>();
  for (const sensorType of state.sensorTypes) {
    const button = create('button', 'btn sensor-place-btn');
    button.type = 'button';
    button.id = `place-${sensorType.id}`;
    button.dataset.sensorType = sensorType.id;
    button.title = `${sensorType.description}: click, then click the map to place it`;
    button.append(
      create('span', 'sensor-place-name', sensorType.id),
      create(
        'span',
        'sensor-place-kind',
        state.budgetPoints === null ? antennaSummary(sensorType) : `${antennaSummary(sensorType)} · ${state.costOf(sensorType.id)} pts`,
      ),
    );
    button.addEventListener('click', () => state.toggleArmed(sensorType.id));
    placeButtons.set(sensorType.id, button);
    placeRow.append(button);
  }

  const summary = section.addElement(create('div', 'sensor-summary'));
  const hint = create('span', 'sensor-hint');
  const count = create('span', 'sensor-count');
  count.id = 'sensor-count';
  summary.append(hint, count);

  // --- list of placed sensors -------------------------------------------------
  const list = section.addElement(create('ul', 'sensor-list'));
  list.id = 'sensor-list';
  const emptyNote = section.addNote('No sensors placed.');
  section.addNote('Drag a marker to move it. Right-click or Delete removes it. Drag the round handle to turn a directional antenna.');

  const renderButtons = (): void => {
    const armedTypeId = state.armedTypeId;
    for (const [typeId, button] of placeButtons) {
      const armed = typeId === armedTypeId;
      button.classList.toggle('is-armed', armed);
      button.setAttribute('aria-pressed', armed ? 'true' : 'false');
      button.disabled = !state.canAddSensor || !state.canAfford(typeId);
    }
    count.textContent = `${state.sensorCount} / ${state.maxSensors}`;
    if (armedTypeId !== null) hint.textContent = `Click the map to place ${armedTypeId} (Esc cancels)`;
    else if (state.placementLocked) hint.textContent = 'Mission running: teams are in place';
    else if (!state.canAddSensor) hint.textContent = 'Maximum number of sensors placed';
    else hint.textContent = 'Choose a type, then click the map';
    hint.classList.toggle('is-armed', armedTypeId !== null);
  };

  const describe = (sensor: Readonly<PlacedSensor>): string[] => {
    const sensorType = state.sensorTypeOf(sensor.id);
    const elevationM = sampleElevationM(context.terrain, sensor.xM, sensor.yM);
    const parts = [`x ${Math.round(sensor.xM)} m`, `y ${Math.round(sensor.yM)} m`, `elev ${Math.round(elevationM)} m`];
    if (sensorType.antenna.kind === 'directional') parts.push(`az ${formatAzimuthDeg(sensor.azimuthDeg)}`);
    return parts;
  };

  /** Fills a row's detail line: one span per value, so the values wrap as units. */
  const fillDetail = (detail: HTMLElement, sensor: Readonly<PlacedSensor>): void => {
    detail.replaceChildren(...describe(sensor).map((part) => create('span', 'sensor-item-value', part)));
  };

  /** The detail line of each row, by sensor id (rewritten in place while a marker is dragged). */
  const detailElements = new Map<string, HTMLElement>();

  const renderList = (): void => {
    detailElements.clear();
    const selectedId = state.selectedSensorId;
    list.replaceChildren(
      ...state.sensors.map((sensor) => {
        const item = create('li', 'sensor-item');
        item.dataset.sensorId = sensor.id;
        item.tabIndex = 0;
        item.classList.toggle('is-selected', sensor.id === selectedId);
        item.setAttribute('aria-current', sensor.id === selectedId ? 'true' : 'false');

        const head = create('div', 'sensor-item-head');
        head.append(create('span', 'sensor-item-id', sensor.id), create('span', 'sensor-item-type', sensor.typeId));
        const detail = create('div', 'sensor-item-detail');
        fillDetail(detail, sensor);
        detailElements.set(sensor.id, detail);
        const text = create('div', 'sensor-item-text');
        text.append(head, detail);

        const remove = create('button', 'btn sensor-item-remove', '×');
        remove.type = 'button';
        remove.title = `Remove ${sensor.id}`;
        remove.setAttribute('aria-label', `Remove ${sensor.id}`);
        remove.dataset.action = 'remove';
        remove.addEventListener('click', (event) => {
          event.stopPropagation();
          state.removeSensor(sensor.id);
        });

        item.addEventListener('click', () => state.selectSensor(sensor.id));
        item.addEventListener('keydown', (event) => {
          if (event.target === item && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            state.selectSensor(sensor.id);
          }
        });
        item.append(text, remove);
        return item;
      }),
    );
    list.hidden = state.sensorCount === 0;
    emptyNote.hidden = state.sensorCount !== 0;
  };

  const renderDetails = (): void => {
    for (const sensor of state.sensors) {
      const detail = detailElements.get(sensor.id);
      if (detail) fillDetail(detail, sensor);
    }
  };

  state.on('sensorAdded', () => {
    renderList();
    renderButtons();
  });
  state.on('sensorRemoved', () => {
    renderList();
    renderButtons();
  });
  state.on('selectionChanged', (selectedId) => {
    // Classes only: the row under the pointer must survive its own click.
    for (const item of list.children) {
      if (!(item instanceof HTMLElement)) continue;
      const selected = item.dataset.sensorId === selectedId;
      item.classList.toggle('is-selected', selected);
      item.setAttribute('aria-current', selected ? 'true' : 'false');
    }
  });
  state.on('sensorChanged', ({ sensor }) => {
    const detail = detailElements.get(sensor.id);
    if (detail) fillDetail(detail, sensor);
  });
  state.on('armedTypeChanged', renderButtons);
  state.on('placementLockChanged', renderButtons);
  state.on('sensorChanged', ({ change }) => {
    if (change === 'kit') renderButtons();
  });
  // Ground elevations change with the terrain.
  context.onTerrainChanged(renderDetails);

  renderList();
  renderButtons();
}

/** Adds everything about sensors: sidebar section, markers, placement and shortcuts. */
export function addSensorFeature(context: AppContext): void {
  addSensorSection(context);
  addSensorMarkers(context);
  addSensorInput(context);
}
