/**
 * The game state store (src/ui/gameState.ts) and the overlay colour conversion
 * (src/render/overlayColors.ts): pure logic behind the sensor and overlay panels.
 */
import { describe, expect, it } from 'vitest';
import type { SensorType, ThreatType } from '../src/data/types';
import { VIEWSHED_HIDDEN_RGBA, countVisibleCells, premultipliedRgba, viewshedToRgba } from '../src/render/overlayColors';
import type { GameStateEventName } from '../src/ui/gameState';
import { DEFAULT_TARGET_HEIGHT_M, GameState, normalizeAzimuthDeg } from '../src/ui/gameState';

const SENSOR_TYPES: readonly SensorType[] = [
  {
    id: 'SENTRY-O',
    description: 'Omni receiver',
    freqMinMhz: 20,
    freqMaxMhz: 3000,
    antenna: { kind: 'omni', gainDbi: 0 },
    noiseFigureDb: 8,
    snrReqDb: 10,
    antennaHeightM: 3,
    rotatable: false,
  },
  {
    id: 'SENTRY-D',
    description: 'Directional receiver',
    freqMinMhz: 20,
    freqMaxMhz: 3000,
    antenna: { kind: 'directional', gainDbi: 10, beamwidthDeg: 30, frontToBackDb: 20 },
    noiseFigureDb: 6,
    snrReqDb: 8,
    antennaHeightM: 3,
    rotatable: true,
  },
];

const MAP_SIZE_M = 15360;

function threatType(id: string, nominalFreqMhz: number): ThreatType {
  return {
    id,
    description: `${id} test profile`,
    freqMinMhz: nominalFreqMhz - 10,
    freqMaxMhz: nominalFreqMhz + 10,
    nominalFreqMhz,
    txPowerDbm: 37,
    antennaGainDbi: 0,
    antennaHeightM: 2,
    airborne: false,
    bandwidthHz: 25000,
    hopping: null,
  };
}

const THREAT_TYPES: readonly ThreatType[] = [
  threatType('KESTREL-7', 59),
  threatType('MAGPIE-3', 350),
  threatType('HERON-12', 1300),
];

function createThreatState(defaultThreatId?: string, threatTypes: readonly ThreatType[] = THREAT_TYPES): GameState {
  return new GameState({
    sensorTypes: SENSOR_TYPES,
    maxSensors: 4,
    mapWidthM: MAP_SIZE_M,
    mapHeightM: MAP_SIZE_M,
    threatTypes,
    defaultThreatId,
  });
}

function createState(maxSensors = 4): GameState {
  return new GameState({ sensorTypes: SENSOR_TYPES, maxSensors, mapWidthM: MAP_SIZE_M, mapHeightM: MAP_SIZE_M });
}

/** Records the names of all events the store emits. */
function recordEvents(state: GameState): GameStateEventName[] {
  const events: GameStateEventName[] = [];
  state.onAnyChange((event) => events.push(event));
  return events;
}

describe('GameState: defaults', () => {
  it('starts empty, unarmed, overlay off, target height 2 m', () => {
    const state = createState();
    expect(state.sensors).toEqual([]);
    expect(state.selectedSensorId).toBeNull();
    expect(state.selectedSensor).toBeNull();
    expect(state.armedTypeId).toBeNull();
    expect(state.overlayMode).toBe('none');
    expect(state.targetHeightM).toBe(DEFAULT_TARGET_HEIGHT_M);
    expect(DEFAULT_TARGET_HEIGHT_M).toBe(2);
    expect(state.maxSensors).toBe(4);
    expect(state.canAddSensor).toBe(true);
  });
});

describe('GameState: adding and removing sensors', () => {
  it('adds sensors with ids S1, S2, ... and notifies', () => {
    const state = createState();
    const added: string[] = [];
    state.on('sensorAdded', (sensor) => added.push(sensor.id));

    const first = state.addSensor('SENTRY-O', 1000, 2000);
    const second = state.addSensor('SENTRY-D', 3000, 4000, 90);
    expect(first).toEqual({ id: 'S1', typeId: 'SENTRY-O', xM: 1000, yM: 2000, azimuthDeg: 0 });
    expect(second).toEqual({ id: 'S2', typeId: 'SENTRY-D', xM: 3000, yM: 4000, azimuthDeg: 90 });
    expect(added).toEqual(['S1', 'S2']);
    expect(state.sensorCount).toBe(2);
    expect(state.sensorTypeOf('S2').id).toBe('SENTRY-D');
    // Adding does not select.
    expect(state.selectedSensorId).toBeNull();
  });

  it('refuses a fifth sensor and an unknown type without emitting', () => {
    const state = createState();
    for (let i = 0; i < 4; i += 1) expect(state.addSensor('SENTRY-O', 100 * i, 100)).not.toBeNull();
    const events = recordEvents(state);
    expect(state.canAddSensor).toBe(false);
    expect(state.addSensor('SENTRY-O', 500, 500)).toBeNull();
    expect(state.sensorCount).toBe(4);

    const other = createState();
    const otherEvents = recordEvents(other);
    expect(other.addSensor('NO-SUCH-TYPE', 500, 500)).toBeNull();
    expect(events).toEqual([]);
    expect(otherEvents).toEqual([]);
  });

  it('reuses the lowest free number and keeps the list ordered by id', () => {
    const state = createState();
    state.addSensor('SENTRY-O', 100, 100);
    state.addSensor('SENTRY-O', 200, 100);
    state.addSensor('SENTRY-O', 300, 100);
    expect(state.removeSensor('S2')).toBe(true);
    expect(state.sensors.map((sensor) => sensor.id)).toEqual(['S1', 'S3']);
    expect(state.addSensor('SENTRY-D', 400, 100)?.id).toBe('S2');
    expect(state.addSensor('SENTRY-D', 500, 100)?.id).toBe('S4');
    expect(state.sensors.map((sensor) => sensor.id)).toEqual(['S1', 'S2', 'S3', 'S4']);
    state.removeSensor('S1');
    expect(state.addSensor('SENTRY-O', 600, 100)?.id).toBe('S1');
  });

  it('clamps the position of a new sensor to the map', () => {
    const state = createState();
    const sensor = state.addSensor('SENTRY-O', -50, MAP_SIZE_M + 900);
    expect(sensor?.xM).toBe(0);
    expect(sensor?.yM).toBe(MAP_SIZE_M);
  });

  it('removing the selected sensor clears the selection after the removal event', () => {
    const state = createState();
    state.addSensor('SENTRY-O', 100, 100);
    state.addSensor('SENTRY-O', 200, 100);
    state.selectSensor('S1');
    const events = recordEvents(state);
    const selections: Array<string | null> = [];
    state.on('selectionChanged', (id) => selections.push(id));

    expect(state.removeSensor('S2')).toBe(true);
    expect(state.selectedSensorId).toBe('S1');
    expect(state.removeSensor('S1')).toBe(true);
    expect(state.selectedSensorId).toBeNull();
    expect(selections).toEqual([null]);
    expect(events).toEqual(['sensorRemoved', 'sensorRemoved', 'selectionChanged']);
    expect(state.removeSensor('S1')).toBe(false);
  });
});

describe('GameState: moving, rotating, selecting', () => {
  it('moves a sensor, clamped to the map, and notifies with the change kind', () => {
    const state = createState();
    state.addSensor('SENTRY-O', 1000, 1000);
    const changes: string[] = [];
    state.on('sensorChanged', ({ sensor, change }) => changes.push(`${change} ${sensor.id} ${sensor.xM},${sensor.yM}`));

    expect(state.moveSensor('S1', 2500.5, 3000)).toBe(true);
    expect(state.getSensor('S1')).toMatchObject({ xM: 2500.5, yM: 3000 });
    expect(state.moveSensor('S1', MAP_SIZE_M + 1, -20)).toBe(true);
    expect(state.getSensor('S1')).toMatchObject({ xM: MAP_SIZE_M, yM: 0 });
    // Same position again: no event.
    expect(state.moveSensor('S1', MAP_SIZE_M + 500, -1)).toBe(true);
    expect(state.moveSensor('S9', 0, 0)).toBe(false);
    expect(changes).toEqual(['move S1 2500.5,3000', `move S1 ${MAP_SIZE_M},0`]);
  });

  it('normalises the azimuth to [0, 360)', () => {
    const state = createState();
    state.addSensor('SENTRY-D', 1000, 1000);
    const kinds: string[] = [];
    state.on('sensorChanged', ({ change }) => kinds.push(change));

    state.rotateSensor('S1', 370);
    expect(state.getSensor('S1')?.azimuthDeg).toBeCloseTo(10, 10);
    state.rotateSensor('S1', -90);
    expect(state.getSensor('S1')?.azimuthDeg).toBe(270);
    state.rotateSensor('S1', 360);
    expect(state.getSensor('S1')?.azimuthDeg).toBe(0);
    state.rotateSensor('S1', 720); // still 0: no event
    expect(kinds).toEqual(['rotate', 'rotate', 'rotate']);
    expect(state.rotateSensor('S7', 10)).toBe(false);
  });

  it('normalizeAzimuthDeg handles edge values', () => {
    expect(normalizeAzimuthDeg(0)).toBe(0);
    expect(Object.is(normalizeAzimuthDeg(-0), 0)).toBe(true);
    expect(normalizeAzimuthDeg(359.5)).toBe(359.5);
    expect(normalizeAzimuthDeg(-1e-15)).toBe(0);
    expect(normalizeAzimuthDeg(-450)).toBe(270);
    expect(normalizeAzimuthDeg(Number.NaN)).toBe(0);
    expect(normalizeAzimuthDeg(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it('selects placed sensors only and notifies once per change', () => {
    const state = createState();
    state.addSensor('SENTRY-O', 100, 100);
    state.addSensor('SENTRY-D', 200, 100);
    const selections: Array<string | null> = [];
    state.on('selectionChanged', (id) => selections.push(id));

    expect(state.selectSensor('S2')).toBe(true);
    expect(state.selectSensor('S2')).toBe(true);
    expect(state.selectedSensor?.typeId).toBe('SENTRY-D');
    expect(state.selectSensor('S3')).toBe(false);
    expect(state.selectedSensorId).toBe('S2');
    expect(state.selectSensor(null)).toBe(true);
    expect(selections).toEqual(['S2', null]);
  });

  it('unsubscribing stops the notifications', () => {
    const state = createState();
    let calls = 0;
    const unsubscribe = state.on('sensorAdded', () => {
      calls += 1;
    });
    state.addSensor('SENTRY-O', 100, 100);
    unsubscribe();
    state.addSensor('SENTRY-O', 200, 100);
    expect(calls).toBe(1);
  });
});

describe('GameState: placement mode', () => {
  it('arms, toggles and disarms', () => {
    const state = createState();
    const armed: Array<string | null> = [];
    state.on('armedTypeChanged', (typeId) => armed.push(typeId));

    expect(state.armPlacement('SENTRY-O')).toBe(true);
    expect(state.armPlacement('SENTRY-O')).toBe(true);
    state.toggleArmed('SENTRY-D');
    expect(state.armedTypeId).toBe('SENTRY-D');
    state.toggleArmed('SENTRY-D');
    expect(state.armedTypeId).toBeNull();
    state.disarmPlacement();
    expect(state.armPlacement('NO-SUCH-TYPE')).toBe(false);
    expect(armed).toEqual(['SENTRY-O', 'SENTRY-D', null]);
  });

  it('placeArmedSensor adds the armed type, disarms and selects, in that order', () => {
    const state = createState();
    state.armPlacement('SENTRY-D');
    const events = recordEvents(state);

    const sensor = state.placeArmedSensor(4000, 5000);
    expect(sensor).toMatchObject({ id: 'S1', typeId: 'SENTRY-D', xM: 4000, yM: 5000 });
    expect(state.armedTypeId).toBeNull();
    expect(state.selectedSensorId).toBe('S1');
    expect(events).toEqual(['sensorAdded', 'armedTypeChanged', 'selectionChanged']);
    // Not armed any more: nothing happens.
    expect(state.placeArmedSensor(100, 100)).toBeNull();
    expect(state.sensorCount).toBe(1);
  });

  it('cannot arm at the maximum, and reaching the maximum disarms', () => {
    const state = createState(2);
    state.addSensor('SENTRY-O', 100, 100);
    state.armPlacement('SENTRY-O');
    state.addSensor('SENTRY-O', 200, 100);
    expect(state.armedTypeId).toBeNull();
    expect(state.armPlacement('SENTRY-O')).toBe(false);
    state.removeSensor('S1');
    expect(state.armPlacement('SENTRY-O')).toBe(true);
  });
});

describe('GameState: overlay settings and map size', () => {
  it('sets the overlay mode and notifies on change only', () => {
    const state = createState();
    const modes: string[] = [];
    state.on('overlayModeChanged', (mode) => modes.push(mode));
    state.setOverlayMode('viewshed');
    state.setOverlayMode('viewshed');
    state.setOverlayMode('none');
    expect(modes).toEqual(['viewshed', 'none']);
  });

  it('clamps the target height to [0, 500] m and ignores non-finite values', () => {
    const state = createState();
    const heights: number[] = [];
    state.on('targetHeightChanged', (heightM) => heights.push(heightM));
    state.setTargetHeightM(30);
    state.setTargetHeightM(-5);
    state.setTargetHeightM(9999);
    state.setTargetHeightM(Number.NaN);
    state.setTargetHeightM(500);
    expect(state.targetHeightM).toBe(500);
    expect(heights).toEqual([30, 0, 500]);
  });

  it('keeps sensors on a map of the same size and pulls them inside a smaller one', () => {
    const state = createState();
    state.addSensor('SENTRY-O', 12000, 9000);
    const events = recordEvents(state);
    state.setMapSize(MAP_SIZE_M, MAP_SIZE_M);
    expect(events).toEqual([]);
    state.setMapSize(10000, 8000);
    expect(state.getSensor('S1')).toMatchObject({ xM: 10000, yM: 8000 });
    expect(events).toEqual(['sensorChanged']);
    expect(state.mapWidthM).toBe(10000);
  });
});

describe('viewshed overlay colours', () => {
  it('premultiplies the colour by its alpha', () => {
    expect(premultipliedRgba(200, 100, 50, 0.5)).toEqual([100, 50, 25, 128]);
    expect(premultipliedRgba(200, 100, 50, 2)).toEqual([200, 100, 50, 255]);
    expect(premultipliedRgba(200, 100, 50, 0)).toEqual([0, 0, 0, 0]);
  });

  it('leaves visible cells clear and veils hidden ones, only in the requested rows', () => {
    const widthCells = 3;
    // Rows: [1 0 1], [0 0 1], [1 1 1]
    const raster = Uint8Array.from([1, 0, 1, 0, 0, 1, 1, 1, 1]);
    const rgba = new Uint8Array(raster.length * 4).fill(77);
    viewshedToRgba(raster, rgba, widthCells, 0, 2);

    const pixel = (index: number): number[] => Array.from(rgba.subarray(index * 4, index * 4 + 4));
    const hidden = Array.from(VIEWSHED_HIDDEN_RGBA);
    expect(pixel(0)).toEqual([0, 0, 0, 0]);
    expect(pixel(1)).toEqual(hidden);
    expect(pixel(3)).toEqual(hidden);
    expect(pixel(5)).toEqual([0, 0, 0, 0]);
    // Row 2 was not asked for.
    expect(pixel(6)).toEqual([77, 77, 77, 77]);
    // The veil is semi-transparent and premultiplied: colour <= alpha.
    expect(hidden[3]).toBeGreaterThan(100);
    expect(hidden[3]).toBeLessThan(230);
    expect(Math.max(hidden[0], hidden[1], hidden[2])).toBeLessThanOrEqual(hidden[3]);
    expect(countVisibleCells(raster)).toBe(6);
  });
});

describe('GameState: threat profile and shadowing', () => {
  it('starts with the scenario default profile, else with the first threat', () => {
    expect(createThreatState('MAGPIE-3').threatProfileId).toBe('MAGPIE-3');
    expect(createThreatState('MAGPIE-3').threatProfile).toBe(THREAT_TYPES[1]);
    expect(createThreatState().threatProfileId).toBe('KESTREL-7');
    // An id that is not in the catalogue falls back to the first threat.
    expect(createThreatState('OSPREY-9').threatProfileId).toBe('KESTREL-7');
    expect(createThreatState('MAGPIE-3').threatTypes).toBe(THREAT_TYPES);
  });

  it('has no profile without a catalogue', () => {
    const state = createState();
    expect(state.threatTypes).toEqual([]);
    expect(state.threatProfileId).toBeNull();
    expect(state.threatProfile).toBeNull();
    expect(state.setThreatProfile('MAGPIE-3')).toBe(false);
  });

  it('changes the profile and emits once per real change', () => {
    const state = createThreatState('MAGPIE-3');
    const events = recordEvents(state);
    const ids: string[] = [];
    state.on('threatProfileChanged', (id) => ids.push(id));
    expect(state.setThreatProfile('HERON-12')).toBe(true);
    expect(state.threatProfile).toBe(THREAT_TYPES[2]);
    expect(state.setThreatProfile('HERON-12')).toBe(true); // unchanged: no event
    expect(state.setThreatProfile('OSPREY-9')).toBe(false); // unknown: no change, no event
    expect(state.threatProfileId).toBe('HERON-12');
    expect(ids).toEqual(['HERON-12']);
    expect(events).toEqual(['threatProfileChanged']);
  });

  it('has shadowing off by default and emits when it is toggled', () => {
    const state = createThreatState();
    const events = recordEvents(state);
    const values: boolean[] = [];
    state.on('shadowingChanged', (enabled) => values.push(enabled));
    expect(state.shadowingEnabled).toBe(false);
    state.setShadowingEnabled(false);
    state.setShadowingEnabled(true);
    state.setShadowingEnabled(true);
    expect(state.shadowingEnabled).toBe(true);
    state.setShadowingEnabled(false);
    expect(values).toEqual([true, false]);
    expect(events).toEqual(['shadowingChanged', 'shadowingChanged']);
  });

  it('keeps sensors, selection and overlay settings when the profile or shadowing changes', () => {
    const state = createThreatState('MAGPIE-3');
    const sensor = state.addSensor('SENTRY-D', 100, 200, 45);
    state.selectSensor(sensor!.id);
    state.setOverlayMode('coverage');
    state.setThreatProfile('KESTREL-7');
    state.setShadowingEnabled(true);
    expect(state.selectedSensor).toMatchObject({ id: 'S1', xM: 100, yM: 200, azimuthDeg: 45 });
    expect(state.overlayMode).toBe('coverage');
  });
});
