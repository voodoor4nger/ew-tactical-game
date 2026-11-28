/**
 * The fictional catalogue in public/data/*.json, its validation and loading
 * (src/data/loaders.ts) and the station helpers (src/data/stations.ts).
 *
 * The JSON files are imported directly here. The app itself never bundles them:
 * it fetches them at run time through loadGameData, which is tested below
 * against a fake `fetch`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import scenarioJson from '../public/data/scenario.json';
import sensorsJson from '../public/data/sensors.json';
import threatsJson from '../public/data/threats.json';
import vegetationJson from '../public/data/vegetation.json';
import { loadGameData, validateGameData } from '../src/data/loaders';
import type { RawGameData } from '../src/data/loaders';
import {
  emitterStation,
  linkOptionsFor,
  sensorCoversFreq,
  sensorStation,
  threatStation,
} from '../src/data/stations';
import { CELL_SIZE_M, LandCover, MAP_HEIGHT_CELLS, MAP_WIDTH_CELLS } from '../src/data/types';
import type {
  Emitter,
  GameData,
  PathProfile,
  PlacedSensor,
  ScenarioEmitter,
  SensorType,
  Terrain,
  ThreatType,
  VegetationClassEntry,
} from '../src/data/types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MAP_WIDTH_M = MAP_WIDTH_CELLS * CELL_SIZE_M;
const MAP_HEIGHT_M = MAP_HEIGHT_CELLS * CELL_SIZE_M;

/** A deep, mutable copy of the shipped catalogue files, safe to break in a test. */
function rawCopy(): RawGameData {
  return structuredClone({
    threats: threatsJson,
    sensors: sensorsJson,
    vegetation: vegetationJson,
    scenario: scenarioJson,
  });
}

/** The shipped catalogue, validated. */
const data: GameData = validateGameData(rawCopy());

function threatById(id: string): ThreatType {
  const threat = data.threats.find((candidate) => candidate.id === id);
  if (threat === undefined) throw new Error(`no threat "${id}" in threats.json`);
  return threat;
}

function sensorById(id: string): SensorType {
  const sensor = data.sensors.find((candidate) => candidate.id === id);
  if (sensor === undefined) throw new Error(`no sensor "${id}" in sensors.json`);
  return sensor;
}

function vegetationClass(landCover: number): VegetationClassEntry {
  const entry = data.vegetation.classes.find((candidate) => candidate.landCover === landCover);
  if (entry === undefined) throw new Error(`no land-cover class ${landCover} in vegetation.json`);
  return entry;
}

function wattsToDbm(powerW: number): number {
  return 10 * Math.log10(powerW * 1000);
}

type PathStep = string | number;
type Container = Record<PathStep, unknown>;

/** Follows `steps` (object keys and array indices) down from `root`. */
function valueAt(root: unknown, steps: readonly PathStep[]): unknown {
  let node = root;
  for (const step of steps) {
    if (typeof node !== 'object' || node === null) {
      throw new Error(`test path ${steps.join('.')}: nothing to descend into at "${step}"`);
    }
    node = (node as Container)[step];
  }
  return node;
}

function containerAt(root: unknown, steps: readonly PathStep[]): Container {
  const node = valueAt(root, steps);
  if (typeof node !== 'object' || node === null) {
    throw new Error(`test path ${steps.join('.')}: expected an object or array`);
  }
  return node as Container;
}

type Breaker = (raw: RawGameData) => void;

/** Breaker: overwrite (or add) the value at a path such as ['threats', 1, 'freqMinMhz']. */
function set(steps: readonly PathStep[], value: unknown): Breaker {
  return (raw) => {
    containerAt(raw, steps.slice(0, -1))[steps[steps.length - 1]] = value;
  };
}

/** Breaker: delete the field, or splice out the array element, at a path. */
function remove(steps: readonly PathStep[]): Breaker {
  return (raw) => {
    const parent = valueAt(raw, steps.slice(0, -1));
    const last = steps[steps.length - 1];
    if (Array.isArray(parent) && typeof last === 'number') parent.splice(last, 1);
    else delete containerAt(raw, steps.slice(0, -1))[last];
  };
}

/** The message of the error `run` throws; fails the test if it does not throw an Error. */
function errorMessageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw new Error(`expected an Error to be thrown, got ${String(error)}`);
  }
  throw new Error('expected an Error to be thrown, but nothing was thrown');
}

function breakAndValidate(breakIt: Breaker): GameData {
  const raw = rawCopy();
  breakIt(raw);
  return validateGameData(raw);
}

/** An empty path-profile workspace with room for `capacity` samples. */
function emptyWorkspace(capacity: number): PathProfile {
  return {
    count: 0,
    totalDistM: 0,
    stepM: 0,
    txAntennaElevM: 0,
    rxAntennaElevM: 0,
    distM: new Float64Array(capacity),
    groundElevM: new Float64Array(capacity),
    bulgeM: new Float64Array(capacity),
    rayElevM: new Float64Array(capacity),
    landCover: new Uint8Array(capacity),
  };
}

// ---------------------------------------------------------------------------
// The shipped catalogue
// ---------------------------------------------------------------------------

describe('catalogue files in public/data', () => {
  it('pass validation unchanged', () => {
    // toEqual is recursive, so this also proves that no field is dropped, renamed or swapped.
    expect(data).toEqual({
      threats: threatsJson,
      sensors: sensorsJson,
      vegetation: vegetationJson,
      scenario: scenarioJson,
    });
  });

  describe('threats.json', () => {
    it('holds exactly the three fictional systems of the spec', () => {
      expect(data.threats.map((threat) => threat.id)).toEqual(['KESTREL-7', 'MAGPIE-3', 'HERON-12']);
    });

    it('KESTREL-7: VHF manpack, 30 to 88 MHz, 5 W, 0 dBi whip at 2 m, 25 kHz, hopping', () => {
      const threat = threatById('KESTREL-7');
      expect(threat.description).toMatch(/VHF manpack radio/);
      expect(threat.freqMinMhz).toBe(30);
      expect(threat.freqMaxMhz).toBe(88);
      expect(threat.nominalFreqMhz).toBe(59);
      expect(threat.txPowerDbm).toBe(37);
      expect(Math.abs(threat.txPowerDbm - wattsToDbm(5))).toBeLessThan(0.05);
      expect(threat.antennaGainDbi).toBe(0);
      expect(threat.antennaHeightM).toBe(2);
      expect(threat.bandwidthHz).toBe(25_000);
      expect(threat.airborne).toBe(false);
    });

    it('KESTREL-7 hops over a set of 50 channels with a 10 ms dwell', () => {
      const threat = threatById('KESTREL-7');
      expect(threat.hopping).toEqual({ channels: 50, dwellMs: 10 });
      // 50 channels of 25 kHz fit inside the 30 to 88 MHz band.
      const hopSetWidthHz = (threat.hopping?.channels ?? 0) * threat.bandwidthHz;
      expect(hopSetWidthHz).toBe(1_250_000);
      expect(hopSetWidthHz).toBeLessThanOrEqual((threat.freqMaxMhz - threat.freqMinMhz) * 1e6);
    });

    it('MAGPIE-3: UHF datalink, 300 to 400 MHz, 20 W, 3 dBi on an 8 m mast, 200 kHz, fixed', () => {
      const threat = threatById('MAGPIE-3');
      expect(threat.description).toMatch(/UHF tactical datalink/);
      expect(threat.freqMinMhz).toBe(300);
      expect(threat.freqMaxMhz).toBe(400);
      expect(threat.nominalFreqMhz).toBe(350);
      expect(threat.txPowerDbm).toBe(43);
      expect(Math.abs(threat.txPowerDbm - wattsToDbm(20))).toBeLessThan(0.05);
      expect(threat.antennaGainDbi).toBe(3);
      expect(threat.antennaHeightM).toBe(8);
      expect(threat.bandwidthHz).toBe(200_000);
      expect(threat.airborne).toBe(false);
      expect(threat.hopping).toBeNull();
    });

    it('HERON-12: L-band drone link, 1.2 to 1.4 GHz, 1 W, 2 dBi, 120 m AGL airborne, 2 MHz', () => {
      const threat = threatById('HERON-12');
      expect(threat.description).toMatch(/L-band drone control link/);
      expect(threat.freqMinMhz).toBe(1200);
      expect(threat.freqMaxMhz).toBe(1400);
      expect(threat.nominalFreqMhz).toBe(1300);
      expect(threat.txPowerDbm).toBe(30);
      expect(Math.abs(threat.txPowerDbm - wattsToDbm(1))).toBeLessThan(0.05);
      expect(threat.antennaGainDbi).toBe(2);
      expect(threat.antennaHeightM).toBe(120);
      expect(threat.bandwidthHz).toBe(2_000_000);
      expect(threat.airborne).toBe(true);
      expect(threat.hopping).toBeNull();
    });

    it('only the drone link is airborne', () => {
      expect(data.threats.filter((threat) => threat.airborne).map((threat) => threat.id)).toEqual([
        'HERON-12',
      ]);
    });
  });

  describe('sensors.json', () => {
    it('holds the two player receivers of the spec', () => {
      expect(data.sensors.map((sensor) => sensor.id)).toEqual(['SENTRY-O', 'SENTRY-D']);
    });

    it('SENTRY-O: omni, 20 to 3000 MHz, 0 dBi, NF 8 dB, SNR_req 10 dB, 3 m mast', () => {
      const sensor = sensorById('SENTRY-O');
      expect(sensor.freqMinMhz).toBe(20);
      expect(sensor.freqMaxMhz).toBe(3000);
      expect(sensor.antenna).toEqual({ kind: 'omni', gainDbi: 0 });
      expect(sensor.noiseFigureDb).toBe(8);
      expect(sensor.snrReqDb).toBe(10);
      expect(sensor.antennaHeightM).toBe(3);
      expect(sensor.rotatable).toBe(false);
    });

    it('SENTRY-D: directional, 20 to 3000 MHz, 10 dBi, 30 deg, NF 6 dB, SNR_req 8 dB, 3 m mast, rotatable', () => {
      const sensor = sensorById('SENTRY-D');
      expect(sensor.freqMinMhz).toBe(20);
      expect(sensor.freqMaxMhz).toBe(3000);
      expect(sensor.antenna).toEqual({
        kind: 'directional',
        gainDbi: 10,
        beamwidthDeg: 30,
        frontToBackDb: 20,
      });
      expect(sensor.noiseFigureDb).toBe(6);
      expect(sensor.snrReqDb).toBe(8);
      expect(sensor.antennaHeightM).toBe(3);
      expect(sensor.rotatable).toBe(true);
    });

    it('both receivers cover every threat band', () => {
      for (const sensor of data.sensors) {
        for (const threat of data.threats) {
          expect(sensorCoversFreq(sensor, threat.freqMinMhz)).toBe(true);
          expect(sensorCoversFreq(sensor, threat.nominalFreqMhz)).toBe(true);
          expect(sensorCoversFreq(sensor, threat.freqMaxMhz)).toBe(true);
        }
      }
    });

    it('has units consistent with the spec noise-floor example (25 kHz, NF 8 dB: about -122 dBm)', () => {
      const noiseDbm =
        -174 +
        10 * Math.log10(threatById('KESTREL-7').bandwidthHz) +
        sensorById('SENTRY-O').noiseFigureDb;
      expect(noiseDbm).toBeCloseTo(-122.02, 2);
    });
  });

  describe('vegetation.json', () => {
    it('is marked game-tuned and not authoritative', () => {
      expect(data.vegetation.note).toMatch(/game-tuned/i);
      expect(data.vegetation.note).toMatch(/not authoritative/i);
    });

    it('uses a 15 m canopy', () => {
      expect(data.vegetation.canopyHeightM).toBe(15);
    });

    it('has exactly the light-woodland and dense-forest classes', () => {
      expect(data.vegetation.classes.map((entry) => entry.landCover)).toEqual([
        LandCover.LightWoodland,
        LandCover.DenseForest,
      ]);
      expect(vegetationClass(LandCover.LightWoodland).name).toBe('light woodland');
      expect(vegetationClass(LandCover.DenseForest).name).toBe('dense forest');
    });

    // The spec table, row by row: class, band (MHz), gamma (dB/m), A_max (dB).
    it.each([
      [LandCover.LightWoodland, 0, 30, 88, 0.02, 10],
      [LandCover.LightWoodland, 1, 225, 400, 0.06, 18],
      [LandCover.LightWoodland, 2, 1000, 3000, 0.15, 30],
      [LandCover.DenseForest, 0, 30, 88, 0.05, 15],
      [LandCover.DenseForest, 1, 225, 400, 0.12, 28],
      [LandCover.DenseForest, 2, 1000, 3000, 0.3, 40],
    ])(
      'class %i band %i: %i to %i MHz has gamma %f dB/m and A_max %i dB',
      (landCover, bandIndex, freqMinMhz, freqMaxMhz, gammaDbPerM, aMaxDb) => {
        const entry = vegetationClass(landCover);
        expect(entry.bands).toHaveLength(3);
        expect(entry.bands[bandIndex]).toEqual({ freqMinMhz, freqMaxMhz, gammaDbPerM, aMaxDb });
      },
    );

    it('dense forest attenuates more than light woodland in every band', () => {
      const light = vegetationClass(LandCover.LightWoodland);
      const dense = vegetationClass(LandCover.DenseForest);
      dense.bands.forEach((denseBand, index) => {
        expect(denseBand.gammaDbPerM).toBeGreaterThan(light.bands[index].gammaDbPerM);
        expect(denseBand.aMaxDb).toBeGreaterThan(light.bands[index].aMaxDb);
      });
    });
  });

  describe('scenario.json', () => {
    const { scenario } = data;

    function threatOf(emitter: ScenarioEmitter): ThreatType {
      return threatById(emitter.threatId);
    }

    it('has the scenario settings of the brief', () => {
      expect(scenario.name.trim()).not.toBe('');
      expect(scenario.defaultSeed).toBe(1337);
      expect(scenario.maxSensors).toBe(5);
      expect(scenario.miscLossDb).toBe(0);
    });

    it('starts the coverage heatmap with the UHF profile, an id of threats.json', () => {
      expect(scenario.defaultThreatId).toBe('MAGPIE-3');
      expect(data.threats.map((threat) => threat.id)).toContain(scenario.defaultThreatId);
    });

    it('places six emitters E1..E6, within the 4 to 6 the spec asks for', () => {
      expect(scenario.emitters.map((emitter) => emitter.id)).toEqual([
        'E1',
        'E2',
        'E3',
        'E4',
        'E5',
        'E6',
      ]);
    });

    it('labels each emitter "<threat id> / <emitter id>"', () => {
      for (const emitter of scenario.emitters) {
        expect(emitter.label).toBe(`${emitter.threatId} / ${emitter.id}`);
      }
    });

    it('covers all three threat types', () => {
      const usedThreatIds = new Set(scenario.emitters.map((emitter) => emitter.threatId));
      expect([...usedThreatIds].sort()).toEqual(data.threats.map((threat) => threat.id).sort());
    });

    it('keeps every nominal position at least 1 km from the map edges', () => {
      const edgeMarginM = 1000;
      for (const emitter of scenario.emitters) {
        expect(emitter.xM).toBeGreaterThanOrEqual(edgeMarginM);
        expect(emitter.xM).toBeLessThanOrEqual(MAP_WIDTH_M - edgeMarginM);
        expect(emitter.yM).toBeGreaterThanOrEqual(edgeMarginM);
        expect(emitter.yM).toBeLessThanOrEqual(MAP_HEIGHT_M - edgeMarginM);
      }
    });

    it('spreads the emitters across the map', () => {
      // Deliberately loose: the exact positions are tuned against the terrain later.
      const xsM = scenario.emitters.map((emitter) => emitter.xM);
      const ysM = scenario.emitters.map((emitter) => emitter.yM);
      expect(Math.max(...xsM) - Math.min(...xsM)).toBeGreaterThanOrEqual(MAP_WIDTH_M / 2);
      // North to south they only span the enemy side of the forward line of own troops.
      expect(Math.max(...ysM) - Math.min(...ysM)).toBeGreaterThanOrEqual(MAP_HEIGHT_M / 4);
      // No two emitters share a neighbourhood.
      const minSeparationM = 1000;
      scenario.emitters.forEach((a, indexA) => {
        scenario.emitters.slice(indexA + 1).forEach((b) => {
          expect(Math.hypot(a.xM - b.xM, a.yM - b.yM)).toBeGreaterThanOrEqual(minSeparationM);
        });
      });
    });

    it('hides at least one emitter in dense forest and at least one behind terrain', () => {
      const snaps = scenario.emitters.map((emitter) => emitter.snap);
      expect(snaps).toContain('denseForest');
      expect(snaps).toContain('masked');
    });

    it("leaves airborne emitters where they are (snap 'none') and snaps the others to the ground", () => {
      for (const emitter of scenario.emitters) {
        if (threatOf(emitter).airborne) expect(emitter.snap).toBe('none');
        else expect(['land', 'denseForest', 'masked']).toContain(emitter.snap);
      }
      const airborne = scenario.emitters.filter((emitter) => threatOf(emitter).airborne);
      expect(airborne.length).toBeGreaterThanOrEqual(1);
      expect(new Set(airborne.map((emitter) => emitter.threatId))).toEqual(new Set(['HERON-12']));
    });

    it('operates every emitter inside its threat band and inside a sensor band', () => {
      for (const emitter of scenario.emitters) {
        const threat = threatOf(emitter);
        const freqMhz = emitter.freqMhz ?? threat.nominalFreqMhz;
        expect(freqMhz).toBeGreaterThanOrEqual(threat.freqMinMhz);
        expect(freqMhz).toBeLessThanOrEqual(threat.freqMaxMhz);
        expect(data.sensors.some((sensor) => sensorCoversFreq(sensor, freqMhz))).toBe(true);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// validateGameData
// ---------------------------------------------------------------------------

describe('validateGameData', () => {
  it('returns a deeply frozen copy and leaves its input alone', () => {
    const raw = rawCopy();
    const pristine = rawCopy();
    const result = validateGameData(raw);

    expect(raw).toEqual(pristine);
    expect(Object.isFrozen(raw.threats)).toBe(false);
    expect(result.threats).not.toBe(raw.threats);
    expect(result.vegetation).not.toBe(raw.vegetation);

    const frozen = (value: unknown): boolean =>
      typeof value !== 'object' ||
      value === null ||
      (Object.isFrozen(value) && Object.values(value).every(frozen));
    expect(frozen(result)).toBe(true);
    expect(() => {
      (result.scenario as { maxSensors: number }).maxSensors = 99;
    }).toThrow(TypeError);
    expect(result.scenario.maxSensors).toBe(5);
  });

  it('is deterministic', () => {
    expect(validateGameData(rawCopy())).toEqual(validateGameData(rawCopy()));
  });

  it('keeps an explicit emitter frequency and leaves the field out when it is absent', () => {
    const withFreq = breakAndValidate(set(['scenario', 'emitters', 0, 'freqMhz'], 42.5));
    expect(withFreq.scenario.emitters[0].freqMhz).toBe(42.5);
    expect('freqMhz' in withFreq.scenario.emitters[1]).toBe(false);
    expect(withFreq.scenario.emitters[1].freqMhz).toBeUndefined();
  });

  it('keeps a default threat profile and leaves the field out when it is absent', () => {
    const other = breakAndValidate(set(['scenario', 'defaultThreatId'], 'HERON-12'));
    expect(other.scenario.defaultThreatId).toBe('HERON-12');
    const without = breakAndValidate(remove(['scenario', 'defaultThreatId']));
    expect('defaultThreatId' in without.scenario).toBe(false);
    expect(without.scenario.defaultThreatId).toBeUndefined();
  });

  it('accepts an emitter frequency at either limit of its threat band', () => {
    expect(() => breakAndValidate(set(['scenario', 'emitters', 0, 'freqMhz'], 30))).not.toThrow();
    expect(() => breakAndValidate(set(['scenario', 'emitters', 0, 'freqMhz'], 88))).not.toThrow();
  });

  it('accepts the limits of the allowed ranges', () => {
    // Beamwidth is valid in (0, 180].
    expect(() => breakAndValidate(set(['sensors', 1, 'antenna', 'beamwidthDeg'], 180))).not.toThrow();
    expect(() => breakAndValidate(set(['sensors', 1, 'antenna', 'beamwidthDeg'], 0.5))).not.toThrow();
    // Nominal frequency on a band edge.
    expect(() => breakAndValidate(set(['threats', 0, 'nominalFreqMhz'], 30))).not.toThrow();
    expect(() => breakAndValidate(set(['threats', 0, 'nominalFreqMhz'], 88))).not.toThrow();
    // Seeds are unsigned 32-bit integers.
    expect(() => breakAndValidate(set(['scenario', 'defaultSeed'], 0))).not.toThrow();
    expect(() => breakAndValidate(set(['scenario', 'defaultSeed'], 4294967295))).not.toThrow();
    // One sensor is enough; positions may touch the north-west corner.
    expect(() => breakAndValidate(set(['scenario', 'maxSensors'], 1))).not.toThrow();
    expect(() => breakAndValidate(set(['scenario', 'emitters', 0, 'xM'], 0))).not.toThrow();
    // Negative gains, powers and required SNR are legitimate dB values.
    expect(() => breakAndValidate(set(['threats', 0, 'antennaGainDbi'], -3))).not.toThrow();
    expect(() => breakAndValidate(set(['threats', 0, 'txPowerDbm'], -10))).not.toThrow();
    expect(() => breakAndValidate(set(['sensors', 0, 'snrReqDb'], -5))).not.toThrow();
    // A fixed (non-rotatable) directional antenna is fine.
    expect(() => breakAndValidate(set(['sensors', 1, 'rotatable'], false))).not.toThrow();
    // Vegetation bands may share an edge frequency (here 400 MHz); they must not overlap.
    expect(() =>
      breakAndValidate(set(['vegetation', 'classes', 1, 'bands', 2, 'freqMinMhz'], 400)),
    ).not.toThrow();
  });

  it('treats a hole in a list like a missing entry', () => {
    const sparseThreats: unknown[] = [];
    sparseThreats[1] = structuredClone(threatsJson[0]);
    expect(errorMessageOf(() => breakAndValidate(set(['threats'], sparseThreats)))).toBe(
      'threats.json: [0] is missing (expected an object)',
    );
  });

  const swapFirstTwoBands: Breaker = (raw) => {
    const bands = containerAt(raw, ['vegetation', 'classes', 0, 'bands']);
    [bands[0], bands[1]] = [bands[1], bands[0]];
  };

  // [what is broken, how to break the shipped catalogue, the exact error message]
  const brokenCases: [string, Breaker, string][] = [
    // --- threats.json ---------------------------------------------------------
    [
      'threats.json that is an object',
      set(['threats'], { threats: [] }),
      'threats.json: must be a non-empty array, got an object',
    ],
    ['threats.json that is missing', remove(['threats']), 'threats.json: is missing (expected a non-empty array)'],
    ['an empty threat list', set(['threats'], []), 'threats.json: must not be an empty array'],
    [
      'a threat that is not an object',
      set(['threats', 0], 'KESTREL-7'),
      'threats.json: [0] must be an object, got "KESTREL-7"',
    ],
    [
      'a threat without tx power',
      remove(['threats', 0, 'txPowerDbm']),
      'threats.json: [0].txPowerDbm is missing (expected a finite number)',
    ],
    [
      'a tx power given as a string',
      set(['threats', 0, 'txPowerDbm'], '37'),
      'threats.json: [0].txPowerDbm must be a finite number, got "37"',
    ],
    [
      'a tx power that is NaN',
      set(['threats', 2, 'txPowerDbm'], Number.NaN),
      'threats.json: [2].txPowerDbm must be a finite number, got NaN',
    ],
    [
      'a threat with an empty id',
      set(['threats', 0, 'id'], ''),
      'threats.json: [0].id must not be empty',
    ],
    [
      'a threat id with stray whitespace',
      set(['threats', 0, 'id'], 'KESTREL-7 '),
      'threats.json: [0].id must not start or end with whitespace, got "KESTREL-7 "',
    ],
    [
      'two threats with the same id',
      set(['threats', 2, 'id'], 'KESTREL-7'),
      'threats.json: [2].id "KESTREL-7" is already used by [0].id: threat ids must be unique',
    ],
    [
      'a description that is not a string',
      set(['threats', 1, 'description'], 42),
      'threats.json: [1].description must be a string, got 42',
    ],
    [
      'freqMinMhz equal to freqMaxMhz',
      set(['threats', 1, 'freqMinMhz'], 400),
      'threats.json: [1].freqMinMhz (400) must be less than freqMaxMhz (400)',
    ],
    [
      'freqMinMhz above freqMaxMhz',
      set(['threats', 0, 'freqMaxMhz'], 20),
      'threats.json: [0].freqMinMhz (30) must be less than freqMaxMhz (20)',
    ],
    [
      'a frequency of zero',
      set(['threats', 0, 'freqMinMhz'], 0),
      'threats.json: [0].freqMinMhz must be greater than 0, got 0',
    ],
    [
      'a nominal frequency above the band',
      set(['threats', 1, 'nominalFreqMhz'], 450),
      'threats.json: [1].nominalFreqMhz (450) must be inside freqMinMhz to freqMaxMhz (300 to 400)',
    ],
    [
      'a nominal frequency below the band',
      set(['threats', 2, 'nominalFreqMhz'], 1.3),
      'threats.json: [2].nominalFreqMhz (1.3) must be inside freqMinMhz to freqMaxMhz (1200 to 1400)',
    ],
    [
      'a zero bandwidth',
      set(['threats', 2, 'bandwidthHz'], 0),
      'threats.json: [2].bandwidthHz must be greater than 0, got 0',
    ],
    [
      'a negative antenna height',
      set(['threats', 0, 'antennaHeightM'], -2),
      'threats.json: [0].antennaHeightM must be greater than 0, got -2',
    ],
    [
      'an antenna gain that is null',
      set(['threats', 1, 'antennaGainDbi'], null),
      'threats.json: [1].antennaGainDbi must be a finite number, got null',
    ],
    [
      'an airborne flag that is not a boolean',
      set(['threats', 2, 'airborne'], 'yes'),
      'threats.json: [2].airborne must be true or false, got "yes"',
    ],
    [
      'a threat without the hopping field',
      remove(['threats', 1, 'hopping']),
      'threats.json: [1].hopping is missing (expected null for a fixed-frequency emitter, or { channels, dwellMs })',
    ],
    [
      'hopping that is neither null nor an object',
      set(['threats', 1, 'hopping'], false),
      'threats.json: [1].hopping must be an object, got false',
    ],
    [
      'a fractional hop-set size',
      set(['threats', 0, 'hopping', 'channels'], 49.5),
      'threats.json: [0].hopping.channels must be an integer >= 2, got 49.5',
    ],
    [
      'a hop set of one channel',
      set(['threats', 0, 'hopping', 'channels'], 1),
      'threats.json: [0].hopping.channels must be an integer >= 2, got 1',
    ],
    [
      'a zero dwell time',
      set(['threats', 0, 'hopping', 'dwellMs'], 0),
      'threats.json: [0].hopping.dwellMs must be greater than 0, got 0',
    ],
    [
      'an unknown threat field',
      set(['threats', 0, 'txPowerW'], 5),
      'threats.json: [0].txPowerW is not a known field (known fields: id, description, freqMinMhz, ' +
        'freqMaxMhz, nominalFreqMhz, txPowerDbm, antennaGainDbi, antennaHeightM, airborne, bandwidthHz, hopping)',
    ],
    [
      'an unknown hopping field',
      set(['threats', 0, 'hopping', 'dwellS'], 0.01),
      'threats.json: [0].hopping.dwellS is not a known field (known fields: channels, dwellMs)',
    ],

    // --- sensors.json ---------------------------------------------------------
    [
      'sensors.json that is a string',
      set(['sensors'], 'SENTRY-O'),
      'sensors.json: must be a non-empty array, got "SENTRY-O"',
    ],
    ['sensors.json that is missing', remove(['sensors']), 'sensors.json: is missing (expected a non-empty array)'],
    [
      'two sensors with the same id',
      set(['sensors', 1, 'id'], 'SENTRY-O'),
      'sensors.json: [1].id "SENTRY-O" is already used by [0].id: sensor ids must be unique',
    ],
    [
      'a sensor band that is reversed',
      set(['sensors', 0, 'freqMinMhz'], 3000),
      'sensors.json: [0].freqMinMhz (3000) must be less than freqMaxMhz (3000)',
    ],
    [
      'a sensor without an antenna',
      remove(['sensors', 0, 'antenna']),
      'sensors.json: [0].antenna is missing (expected an object)',
    ],
    [
      'an unknown antenna kind',
      set(['sensors', 0, 'antenna', 'kind'], 'yagi'),
      'sensors.json: [0].antenna.kind must be "omni" or "directional", got "yagi"',
    ],
    [
      'an antenna without a kind',
      remove(['sensors', 1, 'antenna', 'kind']),
      'sensors.json: [1].antenna.kind is missing (expected "omni" or "directional")',
    ],
    [
      'an antenna gain given as a string',
      set(['sensors', 0, 'antenna', 'gainDbi'], '0 dBi'),
      'sensors.json: [0].antenna.gainDbi must be a finite number, got "0 dBi"',
    ],
    [
      'a zero beamwidth',
      set(['sensors', 1, 'antenna', 'beamwidthDeg'], 0),
      'sensors.json: [1].antenna.beamwidthDeg must be greater than 0 and at most 180, got 0',
    ],
    [
      'a beamwidth above 180 deg',
      set(['sensors', 1, 'antenna', 'beamwidthDeg'], 181),
      'sensors.json: [1].antenna.beamwidthDeg must be greater than 0 and at most 180, got 181',
    ],
    [
      'a directional antenna without a beamwidth',
      remove(['sensors', 1, 'antenna', 'beamwidthDeg']),
      'sensors.json: [1].antenna.beamwidthDeg is missing (expected a finite number)',
    ],
    [
      'a negative front-to-back ratio',
      set(['sensors', 1, 'antenna', 'frontToBackDb'], -1),
      'sensors.json: [1].antenna.frontToBackDb must not be negative, got -1',
    ],
    [
      'an omni antenna with a beamwidth',
      set(['sensors', 0, 'antenna', 'beamwidthDeg'], 30),
      'sensors.json: [0].antenna.beamwidthDeg is not a known field (known fields: kind, gainDbi)',
    ],
    [
      'a negative noise figure',
      set(['sensors', 0, 'noiseFigureDb'], -8),
      'sensors.json: [0].noiseFigureDb must not be negative, got -8',
    ],
    [
      'a required SNR given as a string',
      set(['sensors', 1, 'snrReqDb'], '8'),
      'sensors.json: [1].snrReqDb must be a finite number, got "8"',
    ],
    [
      'a zero mast height',
      set(['sensors', 0, 'antennaHeightM'], 0),
      'sensors.json: [0].antennaHeightM must be greater than 0, got 0',
    ],
    [
      'a rotatable flag that is not a boolean',
      set(['sensors', 1, 'rotatable'], 1),
      'sensors.json: [1].rotatable must be true or false, got 1',
    ],
    [
      'a rotatable omni antenna',
      set(['sensors', 0, 'rotatable'], true),
      'sensors.json: [0].rotatable must be false for an omni antenna (it has no boresight to rotate)',
    ],

    // --- vegetation.json ------------------------------------------------------
    [
      'vegetation.json that is an array',
      set(['vegetation'], []),
      'vegetation.json: must be an object, got an array',
    ],
    [
      'a blank provenance note',
      set(['vegetation', 'note'], '   '),
      'vegetation.json: note must not be blank, got "   "',
    ],
    [
      'a zero canopy height',
      set(['vegetation', 'canopyHeightM'], 0),
      'vegetation.json: canopyHeightM must be greater than 0, got 0',
    ],
    [
      'a table without classes',
      remove(['vegetation', 'classes']),
      'vegetation.json: classes is missing (expected a non-empty array)',
    ],
    [
      'a table without the dense-forest class',
      remove(['vegetation', 'classes', 1]),
      'vegetation.json: classes must contain an entry with landCover 2 (dense forest)',
    ],
    [
      'a table without the light-woodland class',
      remove(['vegetation', 'classes', 0]),
      'vegetation.json: classes must contain an entry with landCover 1 (light woodland)',
    ],
    [
      'a land-cover class listed twice',
      set(['vegetation', 'classes', 1, 'landCover'], 1),
      'vegetation.json: classes[1].landCover 1 is already used by classes[0].landCover: land-cover classes must be unique',
    ],
    [
      'a class for a land cover that has no vegetation loss',
      set(['vegetation', 'classes', 0, 'landCover'], 4),
      'vegetation.json: classes[0].landCover must be 1 (light woodland) or 2 (dense forest), got 4',
    ],
    [
      'a class without bands',
      set(['vegetation', 'classes', 0, 'bands'], []),
      'vegetation.json: classes[0].bands must not be an empty array',
    ],
    [
      'bands that are not sorted by frequency',
      swapFirstTwoBands,
      "vegetation.json: classes[0].bands[1].freqMinMhz (30) must not be below the previous band's " +
        'freqMaxMhz (400): bands must be sorted by ascending frequency and must not overlap',
    ],
    [
      'bands that overlap',
      set(['vegetation', 'classes', 0, 'bands', 1, 'freqMinMhz'], 80),
      "vegetation.json: classes[0].bands[1].freqMinMhz (80) must not be below the previous band's " +
        'freqMaxMhz (88): bands must be sorted by ascending frequency and must not overlap',
    ],
    [
      'bands that overlap by a hair',
      set(['vegetation', 'classes', 1, 'bands', 2, 'freqMinMhz'], 399.999),
      "vegetation.json: classes[1].bands[2].freqMinMhz (399.999) must not be below the previous band's " +
        'freqMaxMhz (400): bands must be sorted by ascending frequency and must not overlap',
    ],
    [
      'a band whose limits are reversed',
      set(['vegetation', 'classes', 1, 'bands', 2, 'freqMaxMhz'], 900),
      'vegetation.json: classes[1].bands[2].freqMinMhz (1000) must be less than freqMaxMhz (900)',
    ],
    [
      'a zero specific attenuation',
      set(['vegetation', 'classes', 0, 'bands', 0, 'gammaDbPerM'], 0),
      'vegetation.json: classes[0].bands[0].gammaDbPerM must be greater than 0, got 0',
    ],
    [
      'a negative maximum attenuation',
      set(['vegetation', 'classes', 1, 'bands', 2, 'aMaxDb'], -40),
      'vegetation.json: classes[1].bands[2].aMaxDb must be greater than 0, got -40',
    ],
    [
      'a band without A_max',
      remove(['vegetation', 'classes', 1, 'bands', 1, 'aMaxDb']),
      'vegetation.json: classes[1].bands[1].aMaxDb is missing (expected a finite number)',
    ],

    // --- scenario.json --------------------------------------------------------
    ['scenario.json that is null', set(['scenario'], null), 'scenario.json: must be an object, got null'],
    [
      'a scenario without a name',
      remove(['scenario', 'name']),
      'scenario.json: name is missing (expected a string)',
    ],
    [
      'a negative seed',
      set(['scenario', 'defaultSeed'], -1),
      'scenario.json: defaultSeed must be an integer from 0 to 4294967295, got -1',
    ],
    [
      'a fractional seed',
      set(['scenario', 'defaultSeed'], 13.37),
      'scenario.json: defaultSeed must be an integer from 0 to 4294967295, got 13.37',
    ],
    [
      'a seed that does not fit 32 bits',
      set(['scenario', 'defaultSeed'], 4294967296),
      'scenario.json: defaultSeed must be an integer from 0 to 4294967295, got 4294967296',
    ],
    [
      'maxSensors of zero',
      set(['scenario', 'maxSensors'], 0),
      'scenario.json: maxSensors must be an integer >= 1, got 0',
    ],
    [
      'a fractional maxSensors',
      set(['scenario', 'maxSensors'], 2.5),
      'scenario.json: maxSensors must be an integer >= 1, got 2.5',
    ],
    [
      'a negative misc loss',
      set(['scenario', 'miscLossDb'], -3),
      'scenario.json: miscLossDb must not be negative, got -3',
    ],
    [
      'a scenario without emitters',
      set(['scenario', 'emitters'], []),
      'scenario.json: emitters must not be an empty array',
    ],
    [
      'a default threat profile that is not in the catalogue',
      set(['scenario', 'defaultThreatId'], 'OSPREY-9'),
      'scenario.json: defaultThreatId "OSPREY-9" does not match any id in threats.json ' +
        '(known ids: KESTREL-7, MAGPIE-3, HERON-12)',
    ],
    [
      'a default threat profile that is not a string',
      set(['scenario', 'defaultThreatId'], 2),
      'scenario.json: defaultThreatId must be a string, got 2',
    ],
    [
      'an emitter of an unknown threat type',
      set(['scenario', 'emitters', 2, 'threatId'], 'OSPREY-9'),
      'scenario.json: emitters[2].threatId "OSPREY-9" does not match any id in threats.json ' +
        '(known ids: KESTREL-7, MAGPIE-3, HERON-12)',
    ],
    [
      'two emitters with the same id',
      set(['scenario', 'emitters', 4, 'id'], 'E2'),
      'scenario.json: emitters[4].id "E2" is already used by emitters[1].id: emitter ids must be unique',
    ],
    [
      'an emitter with a blank label',
      set(['scenario', 'emitters', 0, 'label'], ''),
      'scenario.json: emitters[0].label must not be blank, got ""',
    ],
    [
      'an emitter position that is not finite',
      set(['scenario', 'emitters', 0, 'xM'], Number.POSITIVE_INFINITY),
      'scenario.json: emitters[0].xM must be a finite number, got Infinity',
    ],
    [
      'an emitter position given as a string',
      set(['scenario', 'emitters', 5, 'yM'], '10905'),
      'scenario.json: emitters[5].yM must be a finite number, got "10905"',
    ],
    [
      'an emitter without a y coordinate',
      remove(['scenario', 'emitters', 1, 'yM']),
      'scenario.json: emitters[1].yM is missing (expected a finite number)',
    ],
    [
      'an emitter east of the map',
      set(['scenario', 'emitters', 0, 'xM'], 15360),
      'scenario.json: emitters[0].xM must be inside the map, 0 <= xM < 15360, got 15360',
    ],
    [
      'an emitter north of the map',
      set(['scenario', 'emitters', 3, 'yM'], -1),
      'scenario.json: emitters[3].yM must be inside the map, 0 <= yM < 15360, got -1',
    ],
    [
      'an unknown snap rule',
      set(['scenario', 'emitters', 0, 'snap'], 'forest'),
      'scenario.json: emitters[0].snap must be one of "none", "land", "denseForest", "masked", got "forest"',
    ],
    [
      'an emitter without a snap rule',
      remove(['scenario', 'emitters', 0, 'snap']),
      'scenario.json: emitters[0].snap is missing (expected one of "none", "land", "denseForest", "masked")',
    ],
    [
      'an emitter frequency outside its threat band',
      set(['scenario', 'emitters', 0, 'freqMhz'], 120),
      'scenario.json: emitters[0].freqMhz (120) must be inside the 30 to 88 MHz range of threat "KESTREL-7"',
    ],
    [
      'an emitter frequency just below its threat band',
      set(['scenario', 'emitters', 3, 'freqMhz'], 299.9),
      'scenario.json: emitters[3].freqMhz (299.9) must be inside the 300 to 400 MHz range of threat "MAGPIE-3"',
    ],
    [
      'an emitter frequency that is null',
      set(['scenario', 'emitters', 0, 'freqMhz'], null),
      'scenario.json: emitters[0].freqMhz must be a finite number, got null',
    ],
    [
      'a misspelt optional field',
      set(['scenario', 'emitters', 0, 'freqMHz'], 45),
      'scenario.json: emitters[0].freqMHz is not a known field (known fields: id, threatId, label, xM, yM, freqMhz, snap, overrides)',
    ],
    [
      'an unknown scenario field',
      set(['scenario', 'seed'], 7),
      'scenario.json: seed is not a known field (known fields: version, mission, name, defaultSeed, maxSensors, miscLossDb, defaultThreatId, emitters, terrain)',
    ],
  ];

  it.each(brokenCases)('rejects %s', (_what, breakIt, message) => {
    expect(errorMessageOf(() => breakAndValidate(breakIt))).toBe(message);
  });

  it('names the file and the field in every message', () => {
    for (const [, breakIt] of brokenCases) {
      expect(errorMessageOf(() => breakAndValidate(breakIt))).toMatch(
        /^(threats|sensors|vegetation|scenario)\.json: \S/,
      );
    }
  });

  it('reports the first problem in file order: threats, sensors, vegetation, scenario', () => {
    const breakEverything: Breaker = (raw) => {
      set(['scenario', 'maxSensors'], 0)(raw);
      set(['vegetation', 'canopyHeightM'], 0)(raw);
      set(['sensors', 0, 'antennaHeightM'], 0)(raw);
      set(['threats', 0, 'bandwidthHz'], 0)(raw);
    };
    expect(errorMessageOf(() => breakAndValidate(breakEverything))).toMatch(/^threats\.json: /);
  });

  it('rejects input that is not an object', () => {
    expect(errorMessageOf(() => validateGameData(null as unknown as RawGameData))).toBe(
      'game data: expected an object with threats, sensors, vegetation and scenario, got null',
    );
  });
});

// ---------------------------------------------------------------------------
// loadGameData
// ---------------------------------------------------------------------------

describe('loadGameData', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const shippedFiles: Readonly<Record<string, unknown>> = {
    'threats.json': threatsJson,
    'sensors.json': sensorsJson,
    'vegetation.json': vegetationJson,
    'scenario.json': scenarioJson,
  };

  function jsonResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  /**
   * Replaces the global `fetch` with a fake static server. `respond` may return
   * a Response for a file name to override the shipped file. Returns the list of
   * requested URLs, in request order.
   */
  function stubFetch(respond: (file: string) => Response | undefined = () => undefined): string[] {
    const requestedUrls: string[] = [];
    vi.stubGlobal('fetch', async (input: unknown): Promise<Response> => {
      if (typeof input !== 'string') throw new Error('loadGameData should fetch string URLs');
      requestedUrls.push(input);
      const file = input.slice(input.lastIndexOf('/') + 1);
      const override = respond(file);
      if (override !== undefined) return override;
      if (file in shippedFiles) return jsonResponse(shippedFiles[file]);
      return new Response('not found', { status: 404, statusText: 'Not Found' });
    });
    return requestedUrls;
  }

  async function rejectionMessageOf(promise: Promise<unknown>): Promise<string> {
    try {
      await promise;
    } catch (error) {
      if (error instanceof Error) return error.message;
      throw new Error(`expected a rejection with an Error, got ${String(error)}`);
    }
    throw new Error('expected a rejection, but the promise resolved');
  }

  it('fetches the four catalogue files below baseUrl + data/ and validates them', async () => {
    const requestedUrls = stubFetch();
    const loaded = await loadGameData('/game/');
    expect([...requestedUrls].sort()).toEqual([
      '/game/data/scenario.json',
      '/game/data/sensors.json',
      '/game/data/threats.json',
      '/game/data/vegetation.json',
    ]);
    expect(loaded).toEqual(data);
    expect(Object.isFrozen(loaded.threats)).toBe(true);
  });

  it("defaults to the app's base URL", async () => {
    const requestedUrls = stubFetch();
    await loadGameData();
    const baseUrl = import.meta.env.BASE_URL;
    expect(baseUrl.endsWith('/')).toBe(true);
    expect([...requestedUrls].sort()).toEqual([
      `${baseUrl}data/scenario.json`,
      `${baseUrl}data/sensors.json`,
      `${baseUrl}data/threats.json`,
      `${baseUrl}data/vegetation.json`,
    ]);
  });

  it('adds a missing trailing slash to the base URL, and accepts an empty one', async () => {
    const requestedUrls = stubFetch();
    await loadGameData('/game');
    expect(requestedUrls).toContain('/game/data/threats.json');
    requestedUrls.length = 0;
    await loadGameData('');
    expect(requestedUrls).toContain('data/threats.json');
    requestedUrls.length = 0;
    await loadGameData('./');
    expect(requestedUrls).toContain('./data/threats.json');
  });

  it('names the file and the HTTP status when a file is missing', async () => {
    stubFetch((file) =>
      file === 'scenario.json' ? new Response('nope', { status: 404, statusText: 'Not Found' }) : undefined,
    );
    expect(await rejectionMessageOf(loadGameData('/'))).toBe(
      'scenario.json: could not fetch /data/scenario.json (HTTP 404 Not Found)',
    );
  });

  it('refuses to guess the base URL inside a worker, but accepts an explicit one', async () => {
    // WorkerGlobalScope only exists in worker global scopes.
    vi.stubGlobal('WorkerGlobalScope', class {});
    const requestedUrls = stubFetch();
    expect(await rejectionMessageOf(loadGameData())).toMatch(
      /^loadGameData: no base URL given inside a worker\. Load the data on the main thread/,
    );
    expect(requestedUrls).toEqual([]);
    expect(await loadGameData('http://localhost/app/')).toEqual(data);
    expect(requestedUrls).toContain('http://localhost/app/data/threats.json');
  });

  it('names the resolved URL when the response reports one', async () => {
    // A relative base resolves against the worker script when the call is made inside a
    // worker; the resolved URL in the message shows where the request really went.
    stubFetch((file) => {
      if (file !== 'threats.json') return undefined;
      const response = new Response('not found', { status: 404, statusText: 'Not Found' });
      Object.defineProperty(response, 'url', { value: 'http://localhost/app/assets/data/threats.json' });
      return response;
    });
    expect(await rejectionMessageOf(loadGameData('./'))).toBe(
      'threats.json: could not fetch http://localhost/app/assets/data/threats.json (HTTP 404 Not Found)',
    );
  });

  it('names the file when the request itself fails', async () => {
    vi.stubGlobal('fetch', async (input: unknown): Promise<Response> => {
      if (String(input).endsWith('threats.json')) throw new TypeError('Failed to fetch');
      return jsonResponse(shippedFiles[String(input).slice(String(input).lastIndexOf('/') + 1)]);
    });
    expect(await rejectionMessageOf(loadGameData('/'))).toBe(
      'threats.json: could not fetch /data/threats.json (Failed to fetch)',
    );
  });

  it('names the file when it is not valid JSON', async () => {
    stubFetch((file) => (file === 'sensors.json' ? new Response('[{"id": "SENTRY-O",}]') : undefined));
    expect(await rejectionMessageOf(loadGameData('/'))).toMatch(
      /^sensors\.json: \/data\/sensors\.json is not valid JSON \(.+\)$/,
    );
  });

  it('explains an HTML answer (the dev server falls back to index.html for a missing file)', async () => {
    stubFetch((file) =>
      file === 'vegetation.json'
        ? new Response('<!doctype html>\n<html></html>', { headers: { 'content-type': 'text/html' } })
        : undefined,
    );
    expect(await rejectionMessageOf(loadGameData('/'))).toBe(
      'vegetation.json: /data/vegetation.json is not valid JSON ' +
        '(the server answered with an HTML page; is public/data/vegetation.json missing?)',
    );
  });

  it('rejects with the validation error when a file has bad content', async () => {
    const brokenThreats = structuredClone(threatsJson) as { txPowerDbm: unknown }[];
    brokenThreats[0].txPowerDbm = '37';
    stubFetch((file) => (file === 'threats.json' ? jsonResponse(brokenThreats) : undefined));
    expect(await rejectionMessageOf(loadGameData('/'))).toBe(
      'threats.json: [0].txPowerDbm must be a finite number, got "37"',
    );
  });
});

// ---------------------------------------------------------------------------
// Station helpers
// ---------------------------------------------------------------------------

describe('station helpers', () => {
  const kestrel = threatById('KESTREL-7');
  const magpie = threatById('MAGPIE-3');
  const heron = threatById('HERON-12');
  const sentryO = sensorById('SENTRY-O');
  const sentryD = sensorById('SENTRY-D');

  describe('threatStation', () => {
    it('builds a TX station: omni antenna with the threat gain, its height and its power', () => {
      expect(threatStation(kestrel, 1234.5, 6789)).toEqual({
        xM: 1234.5,
        yM: 6789,
        antennaHeightM: 2,
        antenna: { kind: 'omni', gainDbi: 0 },
        txPowerDbm: 37,
      });
      expect(threatStation(magpie, 0, 0)).toEqual({
        xM: 0,
        yM: 0,
        antennaHeightM: 8,
        antenna: { kind: 'omni', gainDbi: 3 },
        txPowerDbm: 43,
      });
      expect(threatStation(heron, 15000, 15000)).toEqual({
        xM: 15000,
        yM: 15000,
        antennaHeightM: 120,
        antenna: { kind: 'omni', gainDbi: 2 },
        txPowerDbm: 30,
      });
    });

    it('sets no receiver fields', () => {
      const station = threatStation(kestrel, 10, 20);
      expect(station.noiseFigureDb).toBeUndefined();
      expect(station.snrReqDb).toBeUndefined();
      expect(station.azimuthDeg).toBeUndefined();
    });

    it('returns a fresh, movable station on every call', () => {
      const first = threatStation(kestrel, 10, 20);
      const second = threatStation(kestrel, 10, 20);
      expect(first).not.toBe(second);
      expect(first.antenna).not.toBe(second.antenna);
      first.xM = 500;
      first.yM = 600;
      expect(first).toMatchObject({ xM: 500, yM: 600 });
      expect(second).toMatchObject({ xM: 10, yM: 20 });
    });
  });

  describe('emitterStation', () => {
    const emitter: Emitter = {
      id: 'E4',
      threatId: 'MAGPIE-3',
      label: 'MAGPIE-3 / E4',
      xM: 7395,
      yM: 6195,
      freqMhz: 350,
    };

    it('puts the threat station at the emitter position', () => {
      expect(emitterStation(emitter, magpie)).toEqual(threatStation(magpie, 7395, 6195));
      expect(emitterStation(emitter, magpie)).toMatchObject({
        xM: 7395,
        yM: 6195,
        antennaHeightM: 8,
        txPowerDbm: 43,
      });
    });

    it('refuses a threat type that is not the emitter own type', () => {
      expect(errorMessageOf(() => emitterStation(emitter, kestrel))).toBe(
        'emitterStation: emitter "E4" has threat type "MAGPIE-3", not "KESTREL-7"',
      );
    });
  });

  describe('sensorStation', () => {
    const placedD: PlacedSensor = { id: 'S1', typeId: 'SENTRY-D', xM: 4000, yM: 9000, azimuthDeg: 135 };
    const placedO: PlacedSensor = { id: 'S2', typeId: 'SENTRY-O', xM: 250, yM: 750, azimuthDeg: 0 };

    it('builds an RX station from a directional sensor type and a placed sensor', () => {
      expect(sensorStation(sentryD, placedD)).toEqual({
        xM: 4000,
        yM: 9000,
        antennaHeightM: 3,
        antenna: { kind: 'directional', gainDbi: 10, beamwidthDeg: 30, frontToBackDb: 20 },
        azimuthDeg: 135,
        noiseFigureDb: 6,
        snrReqDb: 8,
      });
    });

    it('builds an RX station from an omni sensor type and a placed sensor', () => {
      expect(sensorStation(sentryO, placedO)).toEqual({
        xM: 250,
        yM: 750,
        antennaHeightM: 3,
        antenna: { kind: 'omni', gainDbi: 0 },
        azimuthDeg: 0,
        noiseFigureDb: 8,
        snrReqDb: 10,
      });
    });

    it('sets no transmitter power and shares the catalogue antenna spec', () => {
      const station = sensorStation(sentryD, placedD);
      expect(station.txPowerDbm).toBeUndefined();
      expect(station.antenna).toBe(sentryD.antenna);
    });

    it('follows the placed sensor when it is moved or rotated', () => {
      const placed: PlacedSensor = { ...placedD };
      const before = sensorStation(sentryD, placed);
      placed.xM = 4100;
      placed.yM = 9100;
      placed.azimuthDeg = 270;
      expect(sensorStation(sentryD, placed)).toMatchObject({ xM: 4100, yM: 9100, azimuthDeg: 270 });
      // The station built earlier is a snapshot, not a live view.
      expect(before).toMatchObject({ xM: 4000, yM: 9000, azimuthDeg: 135 });
    });

    it('refuses a sensor type that is not the placed sensor own type', () => {
      expect(errorMessageOf(() => sensorStation(sentryO, placedD))).toBe(
        'sensorStation: sensor "S1" has sensor type "SENTRY-D", not "SENTRY-O"',
      );
    });
  });

  describe('linkOptionsFor', () => {
    it('takes the bandwidth from the threat and the vegetation table from the catalogue', () => {
      expect(linkOptionsFor(kestrel, data, false).bandwidthHz).toBe(25_000);
      expect(linkOptionsFor(magpie, data, false).bandwidthHz).toBe(200_000);
      expect(linkOptionsFor(heron, data, false).bandwidthHz).toBe(2_000_000);
      expect(linkOptionsFor(kestrel, data, false).vegetation).toBe(data.vegetation);
    });

    it('passes the shadowing switch through', () => {
      expect(linkOptionsFor(kestrel, data, true).shadowingEnabled).toBe(true);
      expect(linkOptionsFor(kestrel, data, false).shadowingEnabled).toBe(false);
    });

    it('takes L_misc from the scenario', () => {
      expect(linkOptionsFor(kestrel, data, false).miscLossDb).toBe(0);
      const lossy = breakAndValidate(set(['scenario', 'miscLossDb'], 2.5));
      expect(linkOptionsFor(kestrel, lossy, false).miscLossDb).toBe(2.5);
    });

    it('leaves the other options to the computeLink defaults', () => {
      // The scenario's external noise environment travels with the options; without one it is left out.
      expect(linkOptionsFor(magpie, data, true)).toEqual({
        bandwidthHz: 200_000,
        vegetation: data.vegetation,
        shadowingEnabled: true,
        miscLossDb: 0,
        externalNoise: 'rural',
      });
      const { mission: _mission, version: _version, ...versionOne } = data.scenario;
      expect(Object.keys(linkOptionsFor(magpie, { ...data, scenario: versionOne }, true)).sort()).toEqual([
        'bandwidthHz',
        'miscLossDb',
        'shadowingEnabled',
        'vegetation',
      ]);
    });

    it('passes a profile workspace through when one is given', () => {
      const workspace = emptyWorkspace(4);
      expect(linkOptionsFor(heron, data, true, workspace).workspace).toBe(workspace);
      expect('workspace' in linkOptionsFor(heron, data, true)).toBe(false);
    });
  });

  describe('sensorCoversFreq', () => {
    it('includes both limits of the tuning range', () => {
      expect(sensorCoversFreq(sentryO, 20)).toBe(true);
      expect(sensorCoversFreq(sentryO, 3000)).toBe(true);
      expect(sensorCoversFreq(sentryO, 59)).toBe(true);
    });

    it('excludes frequencies outside the tuning range', () => {
      expect(sensorCoversFreq(sentryO, 19.99)).toBe(false);
      expect(sensorCoversFreq(sentryO, 3000.01)).toBe(false);
      expect(sensorCoversFreq(sentryD, 0)).toBe(false);
      expect(sensorCoversFreq(sentryD, Number.NaN)).toBe(false);
    });

    it('uses the sensor type it is given', () => {
      const narrow: SensorType = { ...sentryO, id: 'NARROW', freqMinMhz: 100, freqMaxMhz: 200 };
      expect(sensorCoversFreq(narrow, 59)).toBe(false);
      expect(sensorCoversFreq(narrow, 150)).toBe(true);
      expect(sensorCoversFreq(narrow, 350)).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// Station helpers together with computeLink (the seam the compiler cannot check:
// the role-specific Station fields are optional in the type)
// ---------------------------------------------------------------------------

describe('station helpers with computeLink', () => {
  const magpie = threatById('MAGPIE-3');
  const sentryO = sensorById('SENTRY-O');
  const sentryD = sensorById('SENTRY-D');

  /** 64 x 64 cells of flat, open ground at 100 m. */
  function flatTerrain(): Terrain {
    const widthCells = 64;
    const heightCells = 64;
    return {
      seed: 0,
      widthCells,
      heightCells,
      cellSizeM: CELL_SIZE_M,
      elevationM: new Float32Array(widthCells * heightCells).fill(100),
      landCover: new Uint8Array(widthCells * heightCells),
      minElevationM: 100,
      maxElevationM: 100,
    };
  }

  // The sensor stands 1200 m due south of the emitter, so the emitter bears 0 deg (north).
  const emitter: Emitter = {
    id: 'E4',
    threatId: 'MAGPIE-3',
    label: 'MAGPIE-3 / E4',
    xM: 945,
    yM: 315,
    freqMhz: 350,
  };
  const facingEmitter: PlacedSensor = { id: 'S1', typeId: 'SENTRY-D', xM: 945, yM: 1515, azimuthDeg: 0 };

  // Imported inside the tests so that a problem in src/rf fails these tests only.
  async function importComputeLink(): Promise<typeof import('../src/rf/linkBudget').computeLink> {
    return (await import('../src/rf/linkBudget')).computeLink;
  }

  it('accepts the stations and options and reports the catalogue terms', async () => {
    const computeLink = await importComputeLink();
    const result = computeLink(
      emitterStation(emitter, magpie),
      sensorStation(sentryD, facingEmitter),
      emitter.freqMhz,
      flatTerrain(),
      linkOptionsFor(magpie, data, false),
    );
    expect(result.distM).toBeCloseTo(1200, 6);
    expect(result.bearingRxToTxDeg).toBe(0);
    expect(result.txPowerDbm).toBe(43);
    expect(result.txGainDbi).toBe(3);
    expect(result.rxGainDbi).toBe(10);
    expect(result.bandwidthHz).toBe(200_000);
    expect(result.noiseDbm).toBeCloseTo(-174 + 10 * Math.log10(200_000) + 6, 9);
    expect(result.snrReqDb).toBe(8);
    expect(result.miscLossDb).toBe(0);
    expect(result.shadowDb).toBe(0);
    expect(result.vegetationDb).toBe(0);
    expect(result.prDbm).toBeCloseTo(43 + 3 + 10 - result.fsplDb - result.diffractionDb, 9);
    expect(result.snrDb).toBeCloseTo(result.prDbm - result.noiseDbm, 9);
    expect(Number.isFinite(result.pd)).toBe(true);
  });

  it('hands the placed sensor azimuth to the antenna pattern', async () => {
    const computeLink = await importComputeLink();
    const facingAway: PlacedSensor = { ...facingEmitter, azimuthDeg: 180 };
    const result = computeLink(
      emitterStation(emitter, magpie),
      sensorStation(sentryD, facingAway),
      emitter.freqMhz,
      flatTerrain(),
      linkOptionsFor(magpie, data, false),
    );
    // Back lobe: peak gain 10 dBi minus the 20 dB front-to-back ratio.
    expect(result.rxGainDbi).toBe(-10);
  });

  it('uses the omni receiver noise figure and required SNR', async () => {
    const computeLink = await importComputeLink();
    const placedO: PlacedSensor = { ...facingEmitter, id: 'S2', typeId: 'SENTRY-O', azimuthDeg: 77 };
    const result = computeLink(
      emitterStation(emitter, magpie),
      sensorStation(sentryO, placedO),
      emitter.freqMhz,
      flatTerrain(),
      linkOptionsFor(magpie, data, false),
    );
    expect(result.rxGainDbi).toBe(0);
    expect(result.noiseDbm).toBeCloseTo(-174 + 10 * Math.log10(200_000) + 8, 9);
    expect(result.snrReqDb).toBe(10);
  });

  it('applies the scenario L_misc and the shadowing switch', async () => {
    const computeLink = await importComputeLink();
    const tx = emitterStation(emitter, magpie);
    const rx = sensorStation(sentryD, facingEmitter);
    const terrain = flatTerrain();
    const base = computeLink(tx, rx, emitter.freqMhz, terrain, linkOptionsFor(magpie, data, false));

    const lossy = breakAndValidate(set(['scenario', 'miscLossDb'], 2.5));
    const withMisc = computeLink(tx, rx, emitter.freqMhz, terrain, linkOptionsFor(magpie, lossy, false));
    expect(withMisc.miscLossDb).toBe(2.5);
    expect(withMisc.prDbm).toBeCloseTo(base.prDbm - 2.5, 9);

    const shadowed = computeLink(tx, rx, emitter.freqMhz, terrain, linkOptionsFor(magpie, data, true));
    expect(shadowed.prDbm).toBeCloseTo(base.prDbm - shadowed.shadowDb, 9);
    expect(shadowed.shadowDb).not.toBe(0);
  });

  it('gives the same result with a reusable workspace', async () => {
    const computeLink = await importComputeLink();
    const tx = emitterStation(emitter, magpie);
    const rx = sensorStation(sentryD, facingEmitter);
    const terrain = flatTerrain();
    const plain = computeLink(tx, rx, emitter.freqMhz, terrain, linkOptionsFor(magpie, data, true));
    // Large enough for any sample spacing, so computeLink has no reason to replace it.
    const workspace = emptyWorkspace(4096);
    const reused = computeLink(
      tx,
      rx,
      emitter.freqMhz,
      terrain,
      linkOptionsFor(magpie, data, true, workspace),
    );
    expect(reused).toEqual(plain);
    // The profile was built in the workspace: 1200 m at no more than one 30 m cell per step.
    expect(workspace.count).toBeGreaterThanOrEqual(41);
  });
});
