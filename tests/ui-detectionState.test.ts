/**
 * Milestone 5 pure logic: the emitter / detection part of the game state store
 * (src/ui/gameState.ts) and the emitter view model (src/ui/emitterViews.ts).
 * The detection states are written by hand: nothing here runs the link budget.
 */
import { describe, expect, it } from 'vitest';
import type { Emitter, LinkResult, SensorType, ThreatType } from '../src/data/types';
import type { DetectionState, PairDetection } from '../src/sim/detection';
import {
  buildEmitterViews,
  detectionLinks,
  detectionSummaryText,
  emitterReadout,
  formatMarginDb,
} from '../src/ui/emitterViews';
import type { GameStateEventName } from '../src/ui/gameState';
import { GameState } from '../src/ui/gameState';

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
];

function threatType(id: string, airborne: boolean, antennaHeightM: number): ThreatType {
  return {
    id,
    description: `${id} test profile`,
    freqMinMhz: 300,
    freqMaxMhz: 400,
    nominalFreqMhz: 350,
    txPowerDbm: 43,
    antennaGainDbi: 3,
    antennaHeightM,
    airborne,
    bandwidthHz: 200000,
    hopping: null,
  };
}

const THREATS: readonly ThreatType[] = [threatType('MAGPIE-3', false, 8), threatType('HERON-12', true, 120)];

const EMITTERS: readonly Emitter[] = [
  { id: 'E1', threatId: 'MAGPIE-3', label: 'MAGPIE-3 / E1', xM: 1000, yM: 2000, freqMhz: 350 },
  { id: 'E2', threatId: 'MAGPIE-3', label: 'MAGPIE-3 / E2', xM: 5000, yM: 6000, freqMhz: 350 },
  { id: 'E3', threatId: 'HERON-12', label: 'HERON-12 / E3', xM: 9000, yM: 3000, freqMhz: 1300 },
];

/** A link result with the given SNR; the other terms are placeholders. */
function link(snrDb: number, snrReqDb: number): LinkResult {
  return {
    freqMhz: 350,
    distM: 1000,
    slantDistM: 1000,
    bearingTxToRxDeg: 0,
    bearingRxToTxDeg: 180,
    txPowerDbm: 43,
    txGainDbi: 3,
    rxGainDbi: 0,
    fsplDb: 83,
    diffractionDb: 0,
    diffractionEdges: [],
    vegetationDb: 0,
    vegDistM: 0,
    vegLightDistM: 0,
    vegDenseDistM: 0,
    shadowDb: 0,
    miscLossDb: 0,
    prDbm: snrDb - 113,
    noiseDbm: -113,
    bandwidthHz: 200000,
    snrDb,
    snrReqDb,
    pd: 1 / (1 + Math.exp(-(snrDb - snrReqDb) / 1.5)),
    losClear: true,
    geometricLos: true,
    minFresnelRatio: 2,
    minFresnelDistM: 500,
  };
}

function pair(sensorId: string, emitterId: string, snrDb: number | null, snrReqDb = 10): PairDetection {
  if (snrDb === null) return { sensorId, emitterId, inBand: false, link: null, detected: false };
  const result = link(snrDb, snrReqDb);
  return { sensorId, emitterId, inBand: true, link: result, detected: result.pd > 0.5 };
}

/**
 * Two sensors against the three emitters:
 *   E1  S1 hears it at 14 dB, S2 at 24 dB (both detect; S2 is best)
 *   E2  S1 at 4 dB, S2 at 7 dB (nobody detects; S2 is best, 3 dB short)
 *   E3  out of band for both
 */
function twoSensorDetections(): DetectionState {
  const pairs = [
    pair('S1', 'E1', 14),
    pair('S2', 'E1', 24),
    pair('S1', 'E2', 4),
    pair('S2', 'E2', 7),
    pair('S1', 'E3', null),
    pair('S2', 'E3', null),
  ];
  const e1 = pairs[1].link;
  const e2 = pairs[3].link;
  if (e1 === null || e2 === null) throw new Error('test set-up: missing link');
  return {
    pairs,
    emitters: [
      { emitterId: 'E1', detected: true, bestSensorId: 'S2', bestSnrDb: e1.snrDb, bestPd: e1.pd },
      { emitterId: 'E2', detected: false, bestSensorId: 'S2', bestSnrDb: e2.snrDb, bestPd: e2.pd },
      { emitterId: 'E3', detected: false, bestSensorId: null, bestSnrDb: -Infinity, bestPd: 0 },
    ],
  };
}

/** No sensors placed: no pairs, nothing detected. */
function noSensorDetections(): DetectionState {
  return {
    pairs: [],
    emitters: EMITTERS.map((emitter) => ({
      emitterId: emitter.id,
      detected: false,
      bestSensorId: null,
      bestSnrDb: -Infinity,
      bestPd: 0,
    })),
  };
}

function createState(): { state: GameState; events: GameStateEventName[] } {
  const state = new GameState({
    sensorTypes: SENSOR_TYPES,
    maxSensors: 4,
    mapWidthM: 15360,
    mapHeightM: 15360,
    threatTypes: THREATS,
  });
  const events: GameStateEventName[] = [];
  state.onAnyChange((event) => events.push(event));
  return { state, events };
}

describe('GameState: emitters and detections', () => {
  it('starts with no emitters, an empty detection state, ground truth off and nothing selected', () => {
    const { state } = createState();
    expect(state.emitters).toEqual([]);
    expect(state.detections).toEqual({ pairs: [], emitters: [] });
    expect(state.groundTruthEnabled).toBe(false);
    expect(state.visibleEmitters).toEqual([]);
    expect(state.detectedEmitterCount).toBe(0);
    expect(state.selectedEmitterId).toBeNull();
    expect(state.selectedPair).toBeNull();
  });

  it('setEmitters stores emitters and detections in one step and announces both', () => {
    const { state, events } = createState();
    const seen: string[] = [];
    state.on('emittersChanged', (emitters) => {
      // The detections of the same step are already in the store.
      seen.push(`${emitters.length} emitters, ${state.detections.emitters.length} summaries`);
    });
    const detections = twoSensorDetections();
    state.setEmitters(EMITTERS, detections);
    expect(seen).toEqual(['3 emitters, 3 summaries']);
    expect(events).toEqual(['emittersChanged', 'detectionsChanged']);
    expect(state.emitters).toEqual(EMITTERS);
    expect(state.detections).toBe(detections);
    expect(state.getEmitter('E2')).toEqual(EMITTERS[1]);
    expect(state.getEmitter('E9')).toBeUndefined();
  });

  it('shows only detected emitters by default', () => {
    const { state } = createState();
    state.setEmitters(EMITTERS, twoSensorDetections());
    expect(state.visibleEmitters.map((emitter) => emitter.id)).toEqual(['E1']);
    expect(state.detectedEmitterCount).toBe(1);
    expect(state.isEmitterVisible('E1')).toBe(true);
    expect(state.isEmitterVisible('E2')).toBe(false);
    expect(state.isEmitterVisible('E3')).toBe(false);
    expect(state.isEmitterVisible('nope')).toBe(false);
  });

  it('ground truth shows every emitter and emits only on a change', () => {
    const { state, events } = createState();
    state.setEmitters(EMITTERS, twoSensorDetections());
    events.length = 0;
    state.setGroundTruthEnabled(true);
    state.setGroundTruthEnabled(true);
    expect(events).toEqual(['groundTruthChanged']);
    expect(state.visibleEmitters.map((emitter) => emitter.id)).toEqual(['E1', 'E2', 'E3']);
    // The count of detected emitters does not depend on the toggle.
    expect(state.detectedEmitterCount).toBe(1);
    state.setGroundTruthEnabled(false);
    expect(state.visibleEmitters.map((emitter) => emitter.id)).toEqual(['E1']);
  });

  it('refuses to select a hidden or unknown emitter', () => {
    const { state, events } = createState();
    state.setEmitters(EMITTERS, twoSensorDetections());
    events.length = 0;
    expect(state.selectEmitter('E2')).toBe(false);
    expect(state.selectEmitter('nope')).toBe(false);
    expect(state.selectedEmitterId).toBeNull();
    expect(events).toEqual([]);

    expect(state.selectEmitter('E1')).toBe(true);
    expect(state.selectEmitter('E1')).toBe(true);
    expect(state.selectedEmitterId).toBe('E1');
    expect(state.selectedEmitter).toEqual(EMITTERS[0]);
    expect(events).toEqual(['emitterSelectionChanged']);

    expect(state.selectEmitter(null)).toBe(true);
    expect(state.selectedEmitterId).toBeNull();
    expect(events).toEqual(['emitterSelectionChanged', 'emitterSelectionChanged']);
  });

  it('deselects an emitter that new detections hide', () => {
    const { state, events } = createState();
    state.setEmitters(EMITTERS, twoSensorDetections());
    state.selectEmitter('E1');
    events.length = 0;
    const selections: (string | null)[] = [];
    state.on('emitterSelectionChanged', (id) => selections.push(id));

    state.setDetections(noSensorDetections());
    expect(state.selectedEmitterId).toBeNull();
    expect(selections).toEqual([null]);
    expect(events).toEqual(['detectionsChanged', 'emitterSelectionChanged']);
  });

  it('keeps a still-detected emitter selected across new detections and new emitters', () => {
    const { state, events } = createState();
    state.setEmitters(EMITTERS, twoSensorDetections());
    state.selectEmitter('E1');
    events.length = 0;
    state.setDetections(twoSensorDetections());
    const moved = EMITTERS.map((emitter) => ({ ...emitter, xM: emitter.xM + 30 }));
    state.setEmitters(moved, twoSensorDetections());
    expect(state.selectedEmitterId).toBe('E1');
    expect(state.selectedEmitter?.xM).toBe(1030);
    expect(events).toEqual(['detectionsChanged', 'emittersChanged', 'detectionsChanged']);
  });

  it('deselects an undetected emitter when ground truth is switched off, and one that no longer exists', () => {
    const { state } = createState();
    state.setEmitters(EMITTERS, twoSensorDetections());
    state.setGroundTruthEnabled(true);
    expect(state.selectEmitter('E2')).toBe(true);
    state.setGroundTruthEnabled(false);
    expect(state.selectedEmitterId).toBeNull();

    state.setGroundTruthEnabled(true);
    state.selectEmitter('E3');
    state.setEmitters(EMITTERS.slice(0, 2), twoSensorDetections());
    expect(state.selectedEmitterId).toBeNull();
  });

  it('selectedPair is the selected sensor, the selected emitter and their detection entry', () => {
    const { state } = createState();
    const s1 = state.addSensor('SENTRY-O', 100, 100);
    state.addSensor('SENTRY-O', 200, 200);
    const detections = twoSensorDetections();
    state.setEmitters(EMITTERS, detections);
    expect(s1?.id).toBe('S1');

    state.selectEmitter('E1');
    expect(state.selectedPair).toBeNull(); // no sensor selected yet
    state.selectSensor('S1');
    const selected = state.selectedPair;
    expect(selected?.sensor.id).toBe('S1');
    expect(selected?.emitter.id).toBe('E1');
    expect(selected?.detection).toBe(detections.pairs[0]);
    expect(state.pairDetection('S2', 'E2')).toBe(detections.pairs[3]);
    expect(state.emitterDetection('E2')?.bestSensorId).toBe('S2');

    state.selectEmitter(null);
    expect(state.selectedPair).toBeNull();
  });
});

describe('emitter view model', () => {
  it('returns views for detected emitters only while ground truth is off', () => {
    const views = buildEmitterViews(EMITTERS, THREATS, twoSensorDetections(), false);
    expect(views.map((view) => view.emitter.id)).toEqual(['E1']);
    expect(views[0]).toMatchObject({
      detected: true,
      airborne: false,
      antennaHeightM: 8,
      bestSensorId: 'S2',
      bestSnrDb: 24,
      marginDb: 14,
      detectingSensorIds: ['S1', 'S2'],
      sensorCount: 2,
    });
  });

  it('returns nothing without sensors, and nothing for an empty detection state', () => {
    expect(buildEmitterViews(EMITTERS, THREATS, noSensorDetections(), false)).toEqual([]);
    expect(buildEmitterViews(EMITTERS, THREATS, { pairs: [], emitters: [] }, false)).toEqual([]);
  });

  it('with ground truth on, returns every emitter and marks the undetected ones', () => {
    const views = buildEmitterViews(EMITTERS, THREATS, twoSensorDetections(), true);
    expect(views.map((view) => [view.emitter.id, view.detected])).toEqual([
      ['E1', true],
      ['E2', false],
      ['E3', false],
    ]);
    expect(views[1]).toMatchObject({ bestSensorId: 'S2', bestSnrDb: 7, marginDb: -3, detectingSensorIds: [] });
    expect(views[2]).toMatchObject({ airborne: true, antennaHeightM: 120, bestSensorId: null, sensorCount: 2 });
    expect(views[2].marginDb).toBeNaN();

    const bare = buildEmitterViews(EMITTERS, THREATS, noSensorDetections(), true);
    expect(bare.map((view) => view.sensorCount)).toEqual([0, 0, 0]);
    expect(bare.every((view) => !view.detected && view.bestSensorId === null)).toBe(true);
  });

  it('link lines connect exactly the detecting pairs and flag the best sensor', () => {
    const views = buildEmitterViews(EMITTERS, THREATS, twoSensorDetections(), true);
    expect(detectionLinks(views)).toEqual([
      { sensorId: 'S1', emitterId: 'E1', best: false },
      { sensorId: 'S2', emitterId: 'E1', best: true },
    ]);
    expect(detectionLinks(buildEmitterViews(EMITTERS, THREATS, noSensorDetections(), true))).toEqual([]);
  });

  it('read-out of a detected emitter: label, best sensor, SNR, Pd', () => {
    const [view] = buildEmitterViews(EMITTERS, THREATS, twoSensorDetections(), false);
    expect(emitterReadout(view)).toMatchObject({
      title: 'MAGPIE-3 / E1',
      sensorText: 'S2',
      snrText: '24.0 dB',
      pdText: '1.00',
      marginText: '+14.0 dB',
      airborneText: '',
      statusText: '',
      detailLines: ['S2 · 24.0 dB'],
    });
  });

  it('read-out of undetected emitters: margin to the required SNR, or why there is no link', () => {
    const views = buildEmitterViews(EMITTERS, THREATS, twoSensorDetections(), true);
    expect(emitterReadout(views[1])).toMatchObject({
      statusText: 'undetected',
      marginText: '-3.0 dB',
      detailLines: ['undetected', 'S2 · 7.0 dB (margin -3.0 dB)'],
    });
    expect(emitterReadout(views[2])).toMatchObject({
      sensorText: '–',
      snrText: '–',
      pdText: '–',
      marginText: '–',
      airborneText: 'airborne 120 m AGL',
      detailLines: ['undetected, no sensor in band', 'airborne 120 m AGL'],
    });
    const bare = buildEmitterViews(EMITTERS, THREATS, noSensorDetections(), true);
    expect(emitterReadout(bare[0]).detailLines).toEqual(['undetected, no sensors']);
  });

  it('formats margins with a sign and the summary line', () => {
    expect(formatMarginDb(4.24)).toBe('+4.2 dB');
    expect(formatMarginDb(-13.06)).toBe('-13.1 dB');
    expect(formatMarginDb(-0.01)).toBe('+0.0 dB');
    expect(formatMarginDb(Number.NaN)).toBe('–');
    expect(formatMarginDb(-Infinity)).toBe('–');
    expect(detectionSummaryText(3, 6)).toBe('3 of 6 emitters detected');
    expect(detectionSummaryText(0, 0)).toBe('No emitters in this scenario');
  });
});

/** Raw sources through Vite's import.meta.glob (as tests/rf-purity.test.ts does). */
const UI_SOURCES = import.meta.glob<string>(['../src/ui/gameState.ts', '../src/ui/emitterViews.ts'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

describe('purity', () => {
  it('the state store and the view model import the sim as types only, and no PixiJS', () => {
    const sources = Object.values(UI_SOURCES);
    expect(sources).toHaveLength(2);
    for (const source of sources) {
      const simImports = source.split('\n').filter((line) => /from '\.\.\/sim\//.test(line));
      expect(simImports.length).toBeGreaterThan(0);
      for (const line of simImports) expect(line.startsWith('import type ')).toBe(true);
      expect(source).not.toMatch(/from 'pixi\.js'/);
    }
  });
});
