/**
 * Detection logic (src/sim/detection.ts) on flat synthetic terrain with a small
 * hand-made catalogue, so every expected value follows from the link budget.
 */
import { describe, expect, it } from 'vitest';
import { emitterStation, linkOptionsFor, sensorStation } from '../src/data/stations';
import type {
  Emitter,
  GameData,
  LinkResult,
  PlacedSensor,
  SensorType,
  ThreatType,
} from '../src/data/types';
import { computeLink } from '../src/rf/linkBudget';
import {
  DETECTION_PD_THRESHOLD,
  computeSensorEmitterLink,
  evaluateDetections,
  findPairDetection,
  isDetectedPd,
} from '../src/sim/detection';
import { cellCenterM, flatTerrain, specVegetationTable } from './helpers/syntheticTerrain';

// 400 x 100 cells of 30 m: a flat, open 12 km x 3 km strip.
const terrain = flatTerrain(400, 100, 100);
const ROW_YM = cellCenterM(50);

const RADIO: ThreatType = {
  id: 'RADIO',
  description: 'test VHF radio',
  freqMinMhz: 30,
  freqMaxMhz: 88,
  nominalFreqMhz: 60,
  txPowerDbm: 30,
  antennaGainDbi: 0,
  antennaHeightM: 10,
  airborne: false,
  bandwidthHz: 25_000,
  hopping: null,
};

const DRONE: ThreatType = {
  id: 'DRONE',
  description: 'test L-band link',
  freqMinMhz: 1200,
  freqMaxMhz: 1400,
  nominalFreqMhz: 1300,
  txPowerDbm: 30,
  antennaGainDbi: 2,
  antennaHeightM: 120,
  airborne: true,
  bandwidthHz: 2_000_000,
  hopping: null,
};

function omniType(id: string, overrides: Partial<SensorType> = {}): SensorType {
  return {
    id,
    description: 'test omni receiver',
    freqMinMhz: 20,
    freqMaxMhz: 3000,
    antenna: { kind: 'omni', gainDbi: 0 },
    noiseFigureDb: 8,
    snrReqDb: 10,
    antennaHeightM: 10,
    rotatable: false,
    ...overrides,
  };
}

const OMNI = omniType('OMNI');
const DIRECTIONAL: SensorType = {
  id: 'DIR',
  description: 'test directional receiver',
  freqMinMhz: 20,
  freqMaxMhz: 3000,
  antenna: { kind: 'directional', gainDbi: 10, beamwidthDeg: 30, frontToBackDb: 20 },
  noiseFigureDb: 8,
  snrReqDb: 10,
  antennaHeightM: 10,
  rotatable: true,
};

function gameData(sensors: SensorType[], miscLossDb: number = 0): GameData {
  return {
    threats: [RADIO, DRONE],
    sensors,
    vegetation: specVegetationTable(),
    scenario: { name: 'test', defaultSeed: 1, maxSensors: 4, miscLossDb, emitters: [] },
  };
}

function emitterAt(id: string, threat: ThreatType, col: number): Emitter {
  return {
    id,
    threatId: threat.id,
    label: `${threat.id} / ${id}`,
    xM: cellCenterM(col),
    yM: ROW_YM,
    freqMhz: threat.nominalFreqMhz,
  };
}

function sensorAt(id: string, type: SensorType, col: number, azimuthDeg: number = 0): PlacedSensor {
  return { id, typeId: type.id, xM: cellCenterM(col), yM: ROW_YM, azimuthDeg };
}

describe('detection threshold', () => {
  it('is Pd > 0.5, strictly', () => {
    expect(DETECTION_PD_THRESHOLD).toBe(0.5);
    expect(isDetectedPd(0.5)).toBe(false);
    expect(isDetectedPd(0.5 + 1e-12)).toBe(true);
    expect(isDetectedPd(0.4999)).toBe(false);
    expect(isDetectedPd(1)).toBe(true);
  });

  it('does not detect a link exactly at Pd = 0.5 and detects one just above it', () => {
    const emitter = emitterAt('E1', RADIO, 20);
    const probe = sensorAt('S1', OMNI, 220);
    // The link's SNR with the reference sensor; a sensor requiring exactly that SNR sits at Pd = 0.5.
    const snrDb = evaluateDetections([probe], [emitter], gameData([OMNI]), terrain, false).pairs[0].link
      ?.snrDb as number;
    expect(Number.isFinite(snrDb)).toBe(true);

    const exact = omniType('EXACT', { snrReqDb: snrDb });
    const atThreshold = evaluateDetections(
      [sensorAt('S1', exact, 220)],
      [emitter],
      gameData([exact]),
      terrain,
      false,
    );
    expect(atThreshold.pairs[0].link?.pd).toBe(0.5);
    expect(atThreshold.pairs[0].detected).toBe(false);
    expect(atThreshold.emitters[0]).toEqual({
      emitterId: 'E1',
      detected: false,
      bestSensorId: 'S1',
      bestSnrDb: snrDb,
      bestPd: 0.5,
    });

    const justBelowReq = omniType('EASIER', { snrReqDb: snrDb - 0.01 });
    const above = evaluateDetections(
      [sensorAt('S1', justBelowReq, 220)],
      [emitter],
      gameData([justBelowReq]),
      terrain,
      false,
    );
    expect(above.pairs[0].link?.pd).toBeGreaterThan(0.5);
    expect(above.pairs[0].link?.pd).toBeLessThan(0.51);
    expect(above.pairs[0].detected).toBe(true);
    expect(above.emitters[0].detected).toBe(true);

    const justAboveReq = omniType('HARDER', { snrReqDb: snrDb + 0.01 });
    const below = evaluateDetections(
      [sensorAt('S1', justAboveReq, 220)],
      [emitter],
      gameData([justAboveReq]),
      terrain,
      false,
    );
    expect(below.pairs[0].detected).toBe(false);
    expect(below.emitters[0].detected).toBe(false);
  });
});

describe('evaluateDetections', () => {
  it('reports every sensor / emitter pair, emitters in the outer loop, with the computeLink result', () => {
    const data = gameData([OMNI, DIRECTIONAL], 2);
    const emitters = [emitterAt('E1', RADIO, 20), emitterAt('E2', DRONE, 380)];
    const sensors = [sensorAt('S1', OMNI, 100), sensorAt('S2', DIRECTIONAL, 300, 270)];
    const state = evaluateDetections(sensors, emitters, data, terrain, false);

    expect(state.pairs.map((pair) => `${pair.emitterId}/${pair.sensorId}`)).toEqual([
      'E1/S1',
      'E1/S2',
      'E2/S1',
      'E2/S2',
    ]);
    expect(state.emitters.map((entry) => entry.emitterId)).toEqual(['E1', 'E2']);

    // Each link is exactly what computeLink gives with the station helpers.
    const expected = computeLink(
      emitterStation(emitters[1], DRONE),
      sensorStation(DIRECTIONAL, sensors[1]),
      1300,
      terrain,
      linkOptionsFor(DRONE, data, false),
    );
    const pair = findPairDetection(state, 'S2', 'E2');
    expect(pair?.inBand).toBe(true);
    expect(pair?.link).toEqual(expected);
    expect(pair?.detected).toBe(expected.pd > 0.5);
    // The catalogue's bandwidth and L_misc reach the link.
    expect(pair?.link?.bandwidthHz).toBe(DRONE.bandwidthHz);
    expect(pair?.link?.miscLossDb).toBe(2);
    expect(pair?.link?.freqMhz).toBe(1300);
    expect(findPairDetection(state, 'S9', 'E2')).toBeUndefined();

    // Deterministic.
    expect(evaluateDetections(sensors, emitters, data, terrain, false)).toEqual(state);
  });

  it('never detects with an out-of-band sensor and computes no link for it', () => {
    const uhfOnly = omniType('UHF-ONLY', { freqMinMhz: 225, freqMaxMhz: 400 });
    const data = gameData([uhfOnly, OMNI]);
    const emitter = emitterAt('E1', RADIO, 100);
    // Very close: an in-band sensor here detects it easily.
    const outOfBand = evaluateDetections([sensorAt('S1', uhfOnly, 102)], [emitter], data, terrain, false);
    expect(outOfBand.pairs).toEqual([
      { sensorId: 'S1', emitterId: 'E1', inBand: false, link: null, detected: false },
    ]);
    expect(outOfBand.emitters).toEqual([
      { emitterId: 'E1', detected: false, bestSensorId: null, bestSnrDb: -Infinity, bestPd: 0 },
    ]);

    // With an in-band sensor farther away, that one is the best sensor.
    const mixed = evaluateDetections(
      [sensorAt('S1', uhfOnly, 102), sensorAt('S2', OMNI, 160)],
      [emitter],
      data,
      terrain,
      false,
    );
    expect(mixed.pairs[0].link).toBeNull();
    expect(mixed.pairs[1].detected).toBe(true);
    expect(mixed.emitters[0].detected).toBe(true);
    expect(mixed.emitters[0].bestSensorId).toBe('S2');
  });

  it('treats the band limits as in band', () => {
    const edge = omniType('EDGE', { freqMinMhz: 60, freqMaxMhz: 60 });
    const state = evaluateDetections(
      [sensorAt('S1', edge, 102)],
      [emitterAt('E1', RADIO, 100)],
      gameData([edge]),
      terrain,
      false,
    );
    expect(state.pairs[0].inBand).toBe(true);
    expect(state.pairs[0].link).not.toBeNull();
  });

  it('picks the sensor with the highest SNR as the best sensor; the earlier sensor wins a tie', () => {
    const data = gameData([OMNI]);
    const emitter = emitterAt('E1', RADIO, 200);
    const far = sensorAt('FAR', OMNI, 20);
    const near = sensorAt('NEAR', OMNI, 230);
    const mirror = sensorAt('MIRROR', OMNI, 170); // same distance as NEAR, on the other side

    const state = evaluateDetections([far, near, mirror], [emitter], data, terrain, false);
    const snrOf = (sensorId: string): number =>
      findPairDetection(state, sensorId, 'E1')?.link?.snrDb as number;
    expect(snrOf('NEAR')).toBeGreaterThan(snrOf('FAR'));
    expect(snrOf('MIRROR')).toBe(snrOf('NEAR'));
    expect(state.emitters[0].bestSensorId).toBe('NEAR');
    expect(state.emitters[0].bestSnrDb).toBe(snrOf('NEAR'));
    expect(state.emitters[0].bestPd).toBe(findPairDetection(state, 'NEAR', 'E1')?.link?.pd);

    // Order changes the tie winner, not the values.
    const reordered = evaluateDetections([mirror, far, near], [emitter], data, terrain, false);
    expect(reordered.emitters[0].bestSensorId).toBe('MIRROR');
    expect(reordered.emitters[0].bestSnrDb).toBe(snrOf('NEAR'));
  });

  it('prefers a detecting sensor over a non-detecting one with a higher SNR', () => {
    // Same site, so the same SNR up to the noise figure; DEAF needs 60 dB more SNR than KEEN.
    const emitter = emitterAt('E1', RADIO, 20);
    const keen = omniType('KEEN', { noiseFigureDb: 9, snrReqDb: 0 });
    const deaf = omniType('DEAF', { noiseFigureDb: 8, snrReqDb: 60 });
    const state = evaluateDetections(
      [sensorAt('S-DEAF', deaf, 220), sensorAt('S-KEEN', keen, 220)],
      [emitter],
      gameData([keen, deaf]),
      terrain,
      false,
    );
    const deafPair = findPairDetection(state, 'S-DEAF', 'E1');
    const keenPair = findPairDetection(state, 'S-KEEN', 'E1');
    expect(deafPair?.link?.snrDb).toBeCloseTo((keenPair?.link?.snrDb as number) + 1, 9);
    expect(deafPair?.detected).toBe(false);
    expect(keenPair?.detected).toBe(true);
    expect(state.emitters[0]).toEqual({
      emitterId: 'E1',
      detected: true,
      bestSensorId: 'S-KEEN',
      bestSnrDb: keenPair?.link?.snrDb,
      bestPd: keenPair?.link?.pd,
    });
  });

  it('detects with a directional sensor pointing at the emitter but not with one pointing away', () => {
    // L_misc is set so that an omni sensor at this range is a few dB short.
    const data = gameData([OMNI, DIRECTIONAL], 16);
    const emitter = emitterAt('E1', DRONE, 380); // due east of the sensors
    const site = 110; // about 8.1 km away
    const state = evaluateDetections(
      [
        sensorAt('OMNI', OMNI, site),
        sensorAt('AT', DIRECTIONAL, site, 90),
        sensorAt('AWAY', DIRECTIONAL, site, 270),
        sensorAt('EDGE', DIRECTIONAL, site, 75), // emitter on the half-power edge of the beam
      ],
      [emitter],
      data,
      terrain,
      false,
    );
    const linkOf = (sensorId: string): { link: LinkResult; detected: boolean } => {
      const pair = findPairDetection(state, sensorId, 'E1');
      if (pair === undefined || pair.link === null) throw new Error(`no link for ${sensorId}`);
      return { link: pair.link, detected: pair.detected };
    };
    expect(linkOf('OMNI').link.bearingRxToTxDeg).toBeCloseTo(90, 9);
    expect(linkOf('OMNI').link.losClear).toBe(true);
    expect(linkOf('OMNI').detected).toBe(false);

    expect(linkOf('AT').link.rxGainDbi).toBeCloseTo(10, 9);
    expect(linkOf('AT').link.snrDb).toBeCloseTo(linkOf('OMNI').link.snrDb + 10, 9);
    expect(linkOf('AT').detected).toBe(true);

    expect(linkOf('AWAY').link.rxGainDbi).toBeCloseTo(-10, 9);
    expect(linkOf('AWAY').detected).toBe(false);

    expect(linkOf('EDGE').link.rxGainDbi).toBeCloseTo(7, 1);
    expect(linkOf('EDGE').detected).toBe(true);

    expect(state.emitters[0].detected).toBe(true);
    expect(state.emitters[0].bestSensorId).toBe('AT');
  });

  it('passes the shadowing flag through to the link budget', () => {
    const data = gameData([OMNI]);
    const emitters = [emitterAt('E1', RADIO, 20), emitterAt('E2', RADIO, 60), emitterAt('E3', DRONE, 300)];
    const sensors = [sensorAt('S1', OMNI, 150), sensorAt('S2', OMNI, 350)];

    const off = evaluateDetections(sensors, emitters, data, terrain, false);
    const on = evaluateDetections(sensors, emitters, data, terrain, true);
    expect(off.pairs.every((pair) => pair.link?.shadowDb === 0)).toBe(true);
    expect(on.pairs.every((pair) => pair.link?.shadowDb !== 0)).toBe(true);
    // The values differ from link to link and shift the SNR by exactly the shadowing term.
    expect(new Set(on.pairs.map((pair) => pair.link?.shadowDb)).size).toBe(on.pairs.length);
    on.pairs.forEach((pair, index) => {
      const offLink = off.pairs[index].link;
      expect(pair.link?.snrDb).toBeCloseTo((offLink?.snrDb as number) - (pair.link?.shadowDb as number), 9);
    });
    // Same as computeLink with shadowing enabled, and stable from call to call.
    expect(on.pairs[0].link).toEqual(
      computeLink(
        emitterStation(emitters[0], RADIO),
        sensorStation(OMNI, sensors[0]),
        60,
        terrain,
        linkOptionsFor(RADIO, data, true),
      ),
    );
    expect(evaluateDetections(sensors, emitters, data, terrain, true)).toEqual(on);
  });

  it('reports undetected emitters when there are no sensors, and nothing when there are no emitters', () => {
    const data = gameData([OMNI]);
    const emitters = [emitterAt('E1', RADIO, 20), emitterAt('E2', DRONE, 300)];
    expect(evaluateDetections([], emitters, data, terrain, false)).toEqual({
      pairs: [],
      emitters: [
        { emitterId: 'E1', detected: false, bestSensorId: null, bestSnrDb: -Infinity, bestPd: 0 },
        { emitterId: 'E2', detected: false, bestSensorId: null, bestSnrDb: -Infinity, bestPd: 0 },
      ],
    });
    expect(evaluateDetections([sensorAt('S1', OMNI, 100)], [], data, terrain, true)).toEqual({
      pairs: [],
      emitters: [],
    });
  });

  it('handles a sensor standing on the emitter cell without NaN', () => {
    const state = evaluateDetections(
      [sensorAt('S1', OMNI, 100)],
      [emitterAt('E1', RADIO, 100)],
      gameData([OMNI]),
      terrain,
      false,
    );
    expect(Number.isFinite(state.pairs[0].link?.snrDb as number)).toBe(true);
    expect(state.pairs[0].detected).toBe(true);
  });

  it('throws on a sensor or an emitter whose type is not in the catalogue', () => {
    const data = gameData([OMNI]);
    const emitter = emitterAt('E1', RADIO, 20);
    expect(() =>
      evaluateDetections([sensorAt('S1', DIRECTIONAL, 100)], [emitter], data, terrain, false),
    ).toThrow('detection: sensor "S1" has unknown sensor type "DIR"');
    expect(() =>
      evaluateDetections(
        [sensorAt('S1', OMNI, 100)],
        [{ ...emitter, threatId: 'OSPREY-9' }],
        data,
        terrain,
        false,
      ),
    ).toThrow('detection: emitter "E1" has unknown threat type "OSPREY-9"');
  });
});

describe('computeSensorEmitterLink', () => {
  const data = gameData([OMNI, DIRECTIONAL], 3);
  const emitter = emitterAt('E1', DRONE, 380);
  const sensor = sensorAt('S1', DIRECTIONAL, 110, 80);

  it('gives the same link as evaluateDetections for the pair, with and without shadowing', () => {
    for (const shadowingEnabled of [false, true]) {
      const state = evaluateDetections([sensor], [emitter], data, terrain, shadowingEnabled);
      const link = computeSensorEmitterLink(sensor, emitter, data, terrain, shadowingEnabled);
      expect(link).toEqual(state.pairs[0].link);
      expect(link.miscLossDb).toBe(3);
      expect(link.shadowDb !== 0).toBe(shadowingEnabled);
    }
  });

  it('computes the link even when the sensor is out of band, and throws on unknown type ids', () => {
    const uhfOnly = omniType('UHF-ONLY', { freqMinMhz: 225, freqMaxMhz: 400 });
    const link = computeSensorEmitterLink(
      sensorAt('S1', uhfOnly, 110),
      emitter,
      gameData([uhfOnly]),
      terrain,
      false,
    );
    expect(link.freqMhz).toBe(1300);
    expect(Number.isFinite(link.snrDb)).toBe(true);

    expect(() =>
      computeSensorEmitterLink({ ...sensor, typeId: 'NOPE' }, emitter, data, terrain, false),
    ).toThrow('detection: sensor "S1" has unknown sensor type "NOPE"');
    expect(() =>
      computeSensorEmitterLink(sensor, { ...emitter, threatId: 'NOPE' }, data, terrain, false),
    ).toThrow('detection: emitter "E1" has unknown threat type "NOPE"');
  });
});
