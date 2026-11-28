/**
 * Acceptance tests on the real thing: the generated terrain of the default seed
 * (1337), the shipped catalogue (public/data/*.json through validateGameData) and
 * the real link budget.
 *
 *  1. The tuned default scenario is the puzzle it is meant to be.
 *  2. A sensor on a ridgetop beats one on the valley floor on coverage, and the
 *     link budget says why.
 *
 * Shadowing is off throughout.
 */
import { describe, expect, it } from 'vitest';
// The phase-1 sandbox puzzle, frozen: the live scenario has since been re-laid for the mission game.
import scenarioJson from './fixtures/scenario-phase1.json';
import sensorsJson from '../public/data/sensors.json';
import threatsJson from '../public/data/threats.json';
import vegetationJson from '../public/data/vegetation.json';
import { validateGameData } from '../src/data/loaders';
import { linkOptionsFor, sensorStation, threatStation } from '../src/data/stations';
import { LandCover } from '../src/data/types';
import type {
  Emitter,
  LinkResult,
  PlacedSensor,
  SensorType,
  Terrain,
  ThreatType,
} from '../src/data/types';
import { computeLink } from '../src/rf/linkBudget';
import { createPathProfile } from '../src/rf/profile';
import { computeSensorEmitterLink, evaluateDetections } from '../src/sim/detection';
import { forestInteriorMask, resolveScenarioEmitters } from '../src/sim/scenario';
import { generateTerrain } from '../src/terrain/generate';
import {
  cellCenterXM,
  cellCenterYM,
  sampleLandCover,
  worldToCol,
  worldToRow,
} from '../src/terrain/sample';

const data = validateGameData(
  structuredClone({
    threats: threatsJson,
    sensors: sensorsJson,
    vegetation: vegetationJson,
    scenario: scenarioJson,
  }),
);
const terrain = generateTerrain(data.scenario.defaultSeed);
const emitters = resolveScenarioEmitters(data.scenario, data.threats, terrain);

/** Sample every 8th cell in each direction (64 x 64 = 4096 cells) to keep the file fast. */
const SAMPLE_STEP_CELLS = 8;
const EDGE_MARGIN_M = 1000;

function threatById(id: string): ThreatType {
  const threat = data.threats.find((candidate) => candidate.id === id);
  if (threat === undefined) throw new Error(`no threat "${id}"`);
  return threat;
}

function sensorTypeById(id: string): SensorType {
  const sensorType = data.sensors.find((candidate) => candidate.id === id);
  if (sensorType === undefined) throw new Error(`no sensor type "${id}"`);
  return sensorType;
}

function emitterById(id: string): Emitter {
  const emitter = emitters.find((candidate) => candidate.id === id);
  if (emitter === undefined) throw new Error(`no emitter "${id}"`);
  return emitter;
}

interface Site {
  xM: number;
  yM: number;
  elevationM: number;
}

function siteOfCell(index: number): Site {
  const col = index % terrain.widthCells;
  const row = Math.floor(index / terrain.widthCells);
  return {
    xM: cellCenterXM(terrain, col),
    yM: cellCenterYM(terrain, row),
    elevationM: terrain.elevationM[index],
  };
}

/** The highest cell of the map: the ridgetop site. */
function highestSite(map: Terrain): Site {
  let best = 0;
  for (let index = 1; index < map.elevationM.length; index += 1) {
    if (map.elevationM[index] > map.elevationM[best]) best = index;
  }
  return siteOfCell(best);
}

/**
 * The valley-floor site: the lowest land (not water) cell at least 1 km from the
 * map edges; equal elevations go to the cell nearest the map centre.
 */
function valleyFloorSite(map: Terrain): Site {
  const marginCells = Math.ceil(EDGE_MARGIN_M / map.cellSizeM);
  let best = -1;
  let bestCentreDistCells = Infinity;
  for (let row = marginCells; row < map.heightCells - marginCells; row += 1) {
    for (let col = marginCells; col < map.widthCells - marginCells; col += 1) {
      const index = row * map.widthCells + col;
      if (map.landCover[index] === LandCover.Water) continue;
      const centreDistCells = Math.hypot(col - map.widthCells / 2, row - map.heightCells / 2);
      const lower = best < 0 || map.elevationM[index] < map.elevationM[best];
      const tie = best >= 0 && map.elevationM[index] === map.elevationM[best];
      if (lower || (tie && centreDistCells < bestCentreDistCells)) {
        best = index;
        bestCentreDistCells = centreDistCells;
      }
    }
  }
  return siteOfCell(best);
}

function omniAt(id: string, site: { xM: number; yM: number }): PlacedSensor {
  return { id, typeId: 'SENTRY-O', xM: site.xM, yM: site.yM, azimuthDeg: 0 };
}

const workspace = createPathProfile(1024);

/** Call `visit` with the centre of every sampled cell. */
function forEachSampledCell(visit: (xM: number, yM: number) => void): void {
  const offsetCells = SAMPLE_STEP_CELLS / 2;
  for (let row = offsetCells; row < terrain.heightCells; row += SAMPLE_STEP_CELLS) {
    for (let col = offsetCells; col < terrain.widthCells; col += SAMPLE_STEP_CELLS) {
      visit(cellCenterXM(terrain, col), cellCenterYM(terrain, row));
    }
  }
}

const ridgetop = highestSite(terrain);
const valleyFloor = valleyFloorSite(terrain);

// ---------------------------------------------------------------------------
// 1. The tuned default scenario
// ---------------------------------------------------------------------------

/**
 * A recorded solution of the default scenario, found by search over the real link
 * budget (seed 1337, shadowing off): three sensors, one of them directional.
 *   S1  SENTRY-O on the highest point of the map (the main ridge)
 *   S2  SENTRY-O on the west end of the northern ridge, above the forest hollow of E5
 *   S3  SENTRY-D on the east end of the northern ridge, looking south-south-east at E2
 */
const RECORDED_SOLUTION: readonly PlacedSensor[] = [
  { id: 'S1', typeId: 'SENTRY-O', xM: 9435, yM: 11025, azimuthDeg: 0 },
  { id: 'S2', typeId: 'SENTRY-O', xM: 5235, yM: 4455, azimuthDeg: 0 },
  { id: 'S3', typeId: 'SENTRY-D', xM: 10875, yM: 2955, azimuthDeg: 155 },
];

/** The smallest solution the search found: two omni sensors, one on each end of the northern ridge. */
const MINIMAL_SOLUTION: readonly PlacedSensor[] = [
  { id: 'S1', typeId: 'SENTRY-O', xM: 5235, yM: 4455, azimuthDeg: 0 },
  { id: 'S2', typeId: 'SENTRY-O', xM: 10875, yM: 2955, azimuthDeg: 0 },
];

describe('default scenario on seed 1337', () => {
  const snapOf = (emitterId: string): string => {
    const scenarioEmitter = data.scenario.emitters.find((candidate) => candidate.id === emitterId);
    if (scenarioEmitter === undefined) throw new Error(`no scenario emitter "${emitterId}"`);
    return scenarioEmitter.snap;
  };
  const maskedEmitters = emitters.filter((emitter) => snapOf(emitter.id) === 'masked');
  const forestEmitters = emitters.filter((emitter) => snapOf(emitter.id) === 'denseForest');

  it('resolves the six emitters to the tuned positions, all at least 1 km from the map edges', () => {
    expect(terrain.seed).toBe(1337);
    expect(emitters.map((emitter) => [emitter.id, emitter.threatId, emitter.xM, emitter.yM])).toEqual([
      ['E1', 'KESTREL-7', 12045, 2835],
      ['E2', 'MAGPIE-3', 13665, 9015],
      ['E3', 'KESTREL-7', 12015, 12915],
      ['E4', 'MAGPIE-3', 7395, 6195],
      ['E5', 'MAGPIE-3', 4005, 4395],
      ['E6', 'HERON-12', 4515, 13515],
    ]);
    const mapSizeM = terrain.widthCells * terrain.cellSizeM;
    for (const emitter of emitters) {
      for (const coordinateM of [emitter.xM, emitter.yM]) {
        expect(coordinateM).toBeGreaterThanOrEqual(EDGE_MARGIN_M);
        expect(coordinateM).toBeLessThanOrEqual(mapSizeM - EDGE_MARGIN_M);
      }
    }
  });

  it('has an emitter well inside dense forest', () => {
    const interior = forestInteriorMask(terrain);
    expect(forestEmitters.map((emitter) => emitter.id)).toEqual(['E1']);
    for (const emitter of forestEmitters) {
      expect(sampleLandCover(terrain, emitter.xM, emitter.yM)).toBe(LandCover.DenseForest);
      const index = worldToRow(terrain, emitter.yM) * terrain.widthCells + worldToCol(terrain, emitter.xM);
      expect(interior[index]).toBe(1);
    }
    // The masked emitter E5 also ended up under dense forest, in a hollow.
    const e5 = emitterById('E5');
    expect(sampleLandCover(terrain, e5.xM, e5.yM)).toBe(LandCover.DenseForest);
  });

  it('hides the masked emitters behind terrain: no line of sight from the highest point, visible from little of the map', () => {
    expect(maskedEmitters.map((emitter) => emitter.id)).toEqual(['E2', 'E5']);
    const omni = sensorTypeById('SENTRY-O');
    for (const emitter of maskedEmitters) {
      const fromTop = computeSensorEmitterLink(omniAt('TOP', ridgetop), emitter, data, terrain, false);
      expect(fromTop.geometricLos).toBe(false);
      expect(fromTop.losClear).toBe(false);
      expect(fromTop.diffractionDb).toBeGreaterThan(20);
      expect(fromTop.pd).toBeLessThan(0.01);

      // Share of the map from which a SENTRY-O mast would see / detect it.
      const threat = threatById(emitter.threatId);
      const tx = threatStation(threat, emitter.xM, emitter.yM);
      const options = linkOptionsFor(threat, data, false, workspace);
      let sampleCount = 0;
      let losCount = 0;
      let detectCount = 0;
      forEachSampledCell((xM, yM) => {
        const link = computeLink(tx, sensorStation(omni, omniAt('S', { xM, yM })), emitter.freqMhz, terrain, options);
        sampleCount += 1;
        if (link.geometricLos) losCount += 1;
        if (link.pd > 0.5) detectCount += 1;
      });
      expect(losCount / sampleCount).toBeLessThan(0.05);
      expect(detectCount / sampleCount).toBeLessThan(0.15);
      expect(detectCount).toBeGreaterThan(0);
    }
  });

  it('lets one SENTRY-O on the highest point detect some emitters but not all', () => {
    expect(ridgetop.elevationM).toBe(terrain.maxElevationM);
    const state = evaluateDetections([omniAt('TOP', ridgetop)], emitters, data, terrain, false);
    const detectedIds = state.emitters.filter((entry) => entry.detected).map((entry) => entry.emitterId);
    expect(detectedIds).toEqual(['E1', 'E3', 'E4']);
    // Not marginal either way: the detected ones are well above the threshold, the others well below.
    for (const pair of state.pairs) {
      const marginDb = (pair.link as LinkResult).snrDb - (pair.link as LinkResult).snrReqDb;
      if (pair.detected) expect(marginDb).toBeGreaterThan(10);
      else expect(marginDb).toBeLessThan(-10);
    }
  });

  it('cannot be solved by a single SENTRY-O anywhere on a 240 m grid of sites', () => {
    // An offline search over every land cell (SENTRY-O, and SENTRY-D aimed at each emitter
    // in turn) found at most 5 of 6: no site detects both masked emitters E2 and E5.
    let bestCount = 0;
    let sitesSeeingBothMasked = 0;
    forEachSampledCell((xM, yM) => {
      if (sampleLandCover(terrain, xM, yM) === LandCover.Water) return;
      const state = evaluateDetections([omniAt('S', { xM, yM })], emitters, data, terrain, false);
      const count = state.emitters.filter((entry) => entry.detected).length;
      if (count > bestCount) bestCount = count;
      if (state.emitters[1].detected && state.emitters[4].detected) sitesSeeingBothMasked += 1;
    });
    expect(bestCount).toBeLessThan(emitters.length);
    expect(bestCount).toBeGreaterThanOrEqual(3);
    expect(sitesSeeingBothMasked).toBe(0);
  });

  it('is solved by the recorded placement of at most 4 sensors', () => {
    expect(RECORDED_SOLUTION.length).toBeLessThanOrEqual(data.scenario.maxSensors);
    expect(RECORDED_SOLUTION[0]).toMatchObject({ xM: ridgetop.xM, yM: ridgetop.yM });
    for (const sensor of RECORDED_SOLUTION) {
      expect(sampleLandCover(terrain, sensor.xM, sensor.yM)).not.toBe(LandCover.Water);
    }
    const state = evaluateDetections(RECORDED_SOLUTION, emitters, data, terrain, false);
    expect(state.emitters.map((entry) => [entry.emitterId, entry.detected, entry.bestSensorId])).toEqual([
      ['E1', true, 'S3'],
      ['E2', true, 'S3'],
      ['E3', true, 'S1'],
      ['E4', true, 'S2'],
      ['E5', true, 'S2'],
      ['E6', true, 'S2'],
    ]);
    // Every emitter is held with a margin of at least 10 dB by its best sensor.
    for (const entry of state.emitters) {
      const sensor = RECORDED_SOLUTION.find((candidate) => candidate.id === entry.bestSensorId);
      const snrReqDb = sensorTypeById((sensor as PlacedSensor).typeId).snrReqDb;
      expect(entry.bestSnrDb - snrReqDb).toBeGreaterThan(10);
      expect(entry.bestPd).toBeGreaterThan(0.99);
    }
    // The directional sensor matters: E2 is only detected by S3, E5 only by S2.
    const detectors = (emitterId: string): string[] =>
      state.pairs.filter((pair) => pair.emitterId === emitterId && pair.detected).map((pair) => pair.sensorId);
    expect(detectors('E2')).toEqual(['S3']);
    expect(detectors('E5')).toEqual(['S2']);
  });

  it('is also solved by two well-placed omni sensors, one on each end of the northern ridge', () => {
    const state = evaluateDetections(MINIMAL_SOLUTION, emitters, data, terrain, false);
    expect(state.emitters.every((entry) => entry.detected)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. Ridgetop beats valley
// ---------------------------------------------------------------------------

interface CoverageStats {
  /** Share of sampled cells with Pd > 0.5. */
  detectShare: number;
  /** Share of sampled cells with SNR >= 30 dB, the top of the coverage heatmap's colour range. */
  strongShare: number;
  medianSnrDb: number;
  /** One link per sampled cell, in scan order. */
  links: LinkResult[];
}

/** Coverage of a SENTRY-O at `site` against a threat profile standing on every sampled cell. */
function coverageOf(site: Site, threat: ThreatType): CoverageStats {
  const rx = sensorStation(sensorTypeById('SENTRY-O'), omniAt('S', site));
  const options = linkOptionsFor(threat, data, false, workspace);
  const links: LinkResult[] = [];
  forEachSampledCell((xM, yM) => {
    links.push(computeLink(threatStation(threat, xM, yM), rx, threat.nominalFreqMhz, terrain, options));
  });
  const sortedSnrDb = links.map((link) => link.snrDb).sort((a, b) => a - b);
  return {
    detectShare: links.filter((link) => link.pd > 0.5).length / links.length,
    strongShare: links.filter((link) => link.snrDb >= 30).length / links.length,
    medianSnrDb: sortedSnrDb[Math.floor(sortedSnrDb.length / 2)],
    links,
  };
}

function totalPathLossDb(link: LinkResult): number {
  return link.fsplDb + link.diffractionDb + link.vegetationDb;
}

describe('ridgetop beats valley (seed 1337, SENTRY-O)', () => {
  it('picks the two sites from the terrain: the highest cell and the lowest land cell', () => {
    expect([ridgetop.xM, ridgetop.yM]).toEqual([9435, 11025]);
    expect(ridgetop.elevationM).toBe(terrain.maxElevationM);
    expect([valleyFloor.xM, valleyFloor.yM]).toEqual([7815, 7245]);
    expect(sampleLandCover(terrain, valleyFloor.xM, valleyFloor.yM)).not.toBe(LandCover.Water);
    // On the valley floor: within a metre of the river's water level, 500 m below the ridgetop.
    expect(valleyFloor.elevationM - terrain.minElevationM).toBeLessThan(1);
    expect(ridgetop.elevationM - valleyFloor.elevationM).toBeGreaterThan(500);
  });

  it.each(['MAGPIE-3', 'HERON-12'])(
    'covers at least twice the share of the map against %s from the ridgetop',
    (threatId) => {
      const threat = threatById(threatId);
      const fromRidge = coverageOf(ridgetop, threat);
      const fromValley = coverageOf(valleyFloor, threat);
      expect(fromRidge.links).toHaveLength(4096);
      expect(fromValley.detectShare).toBeGreaterThan(0.05);
      expect(fromRidge.detectShare).toBeGreaterThanOrEqual(2 * fromValley.detectShare);
      expect(fromRidge.detectShare).toBeGreaterThan(0.75);
      expect(fromRidge.medianSnrDb).toBeGreaterThan(fromValley.medianSnrDb + 20);
    },
  );

  // KESTREL-7 has so much link margin (5 W into a 25 kHz channel at 59 MHz: about 57 dB
  // over the SENTRY-O threshold at 15 km in free space, and VHF diffracts easily) that
  // even the valley floor detects it over about 90 % of the map, so the Pd > 0.5 share
  // cannot double. The ridgetop still wins clearly: it detects everywhere, its signal is
  // far stronger, and twice as much of the map is at the top of the heatmap's colour range.
  it('beats the valley against KESTREL-7 on every measure, with twice the share of strong signal', () => {
    const threat = threatById('KESTREL-7');
    const fromRidge = coverageOf(ridgetop, threat);
    const fromValley = coverageOf(valleyFloor, threat);
    expect(fromRidge.detectShare).toBeGreaterThan(0.99);
    expect(fromValley.detectShare).toBeLessThan(0.95);
    expect(fromRidge.detectShare).toBeGreaterThan(fromValley.detectShare + 0.05);
    expect(fromRidge.strongShare).toBeGreaterThanOrEqual(2 * fromValley.strongShare);
    expect(fromRidge.medianSnrDb).toBeGreaterThan(fromValley.medianSnrDb + 20);
  });

  it('explains why in the link budget: the valley link is diffracted, the ridgetop link loses less', () => {
    const threat = threatById('KESTREL-7');
    const fromRidge = coverageOf(ridgetop, threat);
    const fromValley = coverageOf(valleyFloor, threat);

    // Every sampled cell the valley sensor misses is a terrain-blocked link.
    const missedIndices = fromValley.links
      .map((link, index) => (link.pd > 0.5 ? -1 : index))
      .filter((index) => index >= 0);
    expect(missedIndices.length).toBeGreaterThan(100);
    for (const index of missedIndices) {
      const valleyLink = fromValley.links[index];
      const ridgeLink = fromRidge.links[index];
      expect(valleyLink.geometricLos).toBe(false);
      expect(valleyLink.diffractionDb).toBeGreaterThan(0);
      expect(valleyLink.diffractionEdges.length).toBeGreaterThanOrEqual(1);
      // Same emitter cell, same transmitter and receiver type: the ridgetop path loses less.
      expect(totalPathLossDb(ridgeLink)).toBeLessThan(totalPathLossDb(valleyLink));
      expect(ridgeLink.pd).toBeGreaterThan(0.5);
    }

    // A representative blocked link: the missed cell with the median valley SNR.
    const representativeIndex = [...missedIndices].sort(
      (a, b) => fromValley.links[a].snrDb - fromValley.links[b].snrDb,
    )[Math.floor(missedIndices.length / 2)];
    const valleyLink = fromValley.links[representativeIndex];
    const ridgeLink = fromRidge.links[representativeIndex];
    expect(valleyLink.losClear).toBe(false);
    expect(valleyLink.minFresnelRatio).toBeLessThan(0);
    expect(valleyLink.diffractionDb).toBeGreaterThan(40);
    expect(ridgeLink.diffractionDb).toBeLessThan(valleyLink.diffractionDb - 20);
    expect(totalPathLossDb(valleyLink) - totalPathLossDb(ridgeLink)).toBeGreaterThan(20);
    // The budget adds up: with omni antennas the SNR gap is exactly the path-loss gap.
    expect(ridgeLink.snrDb - valleyLink.snrDb).toBeCloseTo(
      totalPathLossDb(valleyLink) - totalPathLossDb(ridgeLink),
      9,
    );
  });
});
