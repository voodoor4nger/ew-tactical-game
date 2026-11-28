/**
 * Scenario emitter placement (src/sim/scenario.ts): the snap rules on small
 * synthetic terrains and on generated terrain for several seeds.
 */
import { describe, expect, it } from 'vitest';
import scenarioJson from './fixtures/scenario-phase1.json';
import sensorsJson from '../public/data/sensors.json';
import threatsJson from '../public/data/threats.json';
import vegetationJson from '../public/data/vegetation.json';
import { validateGameData } from '../src/data/loaders';
import { LandCover } from '../src/data/types';
import type { Scenario, ScenarioEmitter, Terrain, ThreatType } from '../src/data/types';
import {
  FOREST_INTERIOR_RADIUS_M,
  MASKED_SEARCH_RADIUS_M,
  TPI_RADIUS_M,
  forestInteriorMask,
  resolveScenarioEmitters,
  snapEmitterPosition,
  topographicPositionIndexM,
} from '../src/sim/scenario';
import { generateTerrain } from '../src/terrain/generate';
import { isInsideMap, sampleLandCover, worldToCol, worldToRow } from '../src/terrain/sample';
import { cellCenterM, flatTerrain, makeTerrain } from './helpers/syntheticTerrain';

const data = validateGameData(
  structuredClone({
    threats: threatsJson,
    sensors: sensorsJson,
    vegetation: vegetationJson,
    scenario: scenarioJson,
  }),
);

function cellIndexAt(terrain: Terrain, xM: number, yM: number): number {
  return worldToRow(terrain, yM) * terrain.widthCells + worldToCol(terrain, xM);
}

/** 120 x 120 cells of 30 m (3.6 km square): big enough for the 1.5 km masked search. */
const SIZE_CELLS = 120;

describe('snapEmitterPosition on synthetic terrain', () => {
  it("'none' returns the nominal position untouched, even over water", () => {
    const water = makeTerrain(SIZE_CELLS, SIZE_CELLS, () => 50, () => LandCover.Water);
    expect(snapEmitterPosition(water, 1234.5, 987.25, 'none')).toEqual({ xM: 1234.5, yM: 987.25 });
  });

  it("'land' keeps a land position in its own cell (cell centre) and leaves water for the nearest land cell", () => {
    // A lake covering columns 40..79 on every row.
    const lake = makeTerrain(SIZE_CELLS, SIZE_CELLS, () => 100, (col) =>
      col >= 40 && col <= 79 ? LandCover.Water : LandCover.Open,
    );
    // On land already: only moves to the centre of its cell.
    expect(snapEmitterPosition(lake, cellCenterM(10) + 7, cellCenterM(20) - 11, 'land')).toEqual({
      xM: cellCenterM(10),
      yM: cellCenterM(20),
    });
    // In the lake, 5 cells from its west shore and 34 from its east shore.
    expect(snapEmitterPosition(lake, cellCenterM(45), cellCenterM(60), 'land')).toEqual({
      xM: cellCenterM(39),
      yM: cellCenterM(60),
    });
    // Nearer the east shore.
    expect(snapEmitterPosition(lake, cellCenterM(70), cellCenterM(60), 'land')).toEqual({
      xM: cellCenterM(80),
      yM: cellCenterM(60),
    });
  });

  it("'land' treats woodland, forest and built-up cells as land", () => {
    for (const cover of [LandCover.LightWoodland, LandCover.DenseForest, LandCover.BuiltUp]) {
      const terrain = makeTerrain(SIZE_CELLS, SIZE_CELLS, () => 100, () => cover);
      expect(snapEmitterPosition(terrain, cellCenterM(30), cellCenterM(31), 'land')).toEqual({
        xM: cellCenterM(30),
        yM: cellCenterM(31),
      });
    }
  });

  it("'denseForest' prefers a cell well inside a forest over a nearer forest edge or isolated stand", () => {
    // A 21 x 21 forest block (cols/rows 60..80) and a single dense cell next to the nominal position.
    const terrain = makeTerrain(SIZE_CELLS, SIZE_CELLS, () => 100, (col, row) => {
      if (col >= 60 && col <= 80 && row >= 60 && row <= 80) return LandCover.DenseForest;
      if (col === 42 && row === 70) return LandCover.DenseForest;
      return LandCover.Open;
    });
    const snapped = snapEmitterPosition(terrain, cellCenterM(40), cellCenterM(70), 'denseForest');
    // The interior starts 3 cells (90 m) inside the block's west edge.
    const interiorCells = Math.round(FOREST_INTERIOR_RADIUS_M / terrain.cellSizeM);
    expect(interiorCells).toBe(3);
    expect(snapped).toEqual({ xM: cellCenterM(60 + interiorCells), yM: cellCenterM(70) });
    expect(forestInteriorMask(terrain)[cellIndexAt(terrain, snapped.xM, snapped.yM)]).toBe(1);
  });

  it("'denseForest' falls back to any dense-forest cell, then light woodland, then land", () => {
    // Only a thin dense strip (no interior): nearest dense-forest cell.
    const strip = makeTerrain(SIZE_CELLS, SIZE_CELLS, () => 100, (col) =>
      col === 50 ? LandCover.DenseForest : col === 45 ? LandCover.LightWoodland : LandCover.Open,
    );
    expect(forestInteriorMask(strip).some((value) => value === 1)).toBe(false);
    expect(snapEmitterPosition(strip, cellCenterM(40), cellCenterM(30), 'denseForest')).toEqual({
      xM: cellCenterM(50),
      yM: cellCenterM(30),
    });

    // No dense forest at all: nearest light woodland.
    const woodland = makeTerrain(SIZE_CELLS, SIZE_CELLS, () => 100, (col) =>
      col === 45 ? LandCover.LightWoodland : LandCover.Open,
    );
    expect(snapEmitterPosition(woodland, cellCenterM(40), cellCenterM(30), 'denseForest')).toEqual({
      xM: cellCenterM(45),
      yM: cellCenterM(30),
    });

    // No vegetation: nearest land cell.
    const bare = makeTerrain(SIZE_CELLS, SIZE_CELLS, () => 100, (col) =>
      col < 42 ? LandCover.Water : LandCover.Open,
    );
    expect(snapEmitterPosition(bare, cellCenterM(40), cellCenterM(30), 'denseForest')).toEqual({
      xM: cellCenterM(42),
      yM: cellCenterM(30),
    });
  });

  it("'masked' moves into the deepest hollow within 1.5 km and ignores a deeper one farther away", () => {
    // Flat plateau at 300 m with a 60 m deep pit 20 cells (600 m) east of the nominal
    // position and a 200 m deep pit 60 cells (1.8 km) south of it, out of range.
    const pit = (col: number, row: number, pitCol: number, pitRow: number, depthM: number): number => {
      const distCells = Math.hypot(col - pitCol, row - pitRow);
      return distCells < 6 ? depthM * (1 - distCells / 6) : 0;
    };
    const terrain = makeTerrain(
      SIZE_CELLS,
      SIZE_CELLS,
      (col, row) => 300 - pit(col, row, 50, 30, 60) - pit(col, row, 30, 90, 200),
    );
    const nominalXM = cellCenterM(30);
    const nominalYM = cellCenterM(30);
    const snapped = snapEmitterPosition(terrain, nominalXM, nominalYM, 'masked');
    expect(snapped).toEqual({ xM: cellCenterM(50), yM: cellCenterM(30) });
    expect(Math.hypot(snapped.xM - nominalXM, snapped.yM - nominalYM)).toBeLessThanOrEqual(
      MASKED_SEARCH_RADIUS_M,
    );
    // The far pit really is deeper and out of range.
    const tpiM = topographicPositionIndexM(terrain);
    expect(tpiM[cellIndexAt(terrain, cellCenterM(30), cellCenterM(90))]).toBeLessThan(
      tpiM[cellIndexAt(terrain, snapped.xM, snapped.yM)],
    );
    expect(Math.hypot(cellCenterM(30) - nominalXM, cellCenterM(90) - nominalYM)).toBeGreaterThan(
      MASKED_SEARCH_RADIUS_M,
    );
  });

  it("'masked' never picks a water cell, even when the water is the most sheltered ground", () => {
    // A pit whose bottom (within 3 cells of its centre) is a pond.
    const pondCol = 50;
    const pondRow = 30;
    const distCells = (col: number, row: number): number => Math.hypot(col - pondCol, row - pondRow);
    const terrain = makeTerrain(
      SIZE_CELLS,
      SIZE_CELLS,
      (col, row) => (distCells(col, row) < 8 ? 300 - 80 * (1 - distCells(col, row) / 8) : 300),
      (col, row) => (distCells(col, row) <= 3 ? LandCover.Water : LandCover.Open),
    );
    const snapped = snapEmitterPosition(terrain, cellCenterM(40), cellCenterM(30), 'masked');
    expect(sampleLandCover(terrain, snapped.xM, snapped.yM)).not.toBe(LandCover.Water);
    // It still went down into the pit: the pond's shore.
    const shoreDistCells = distCells(worldToCol(terrain, snapped.xM), worldToRow(terrain, snapped.yM));
    expect(shoreDistCells).toBeGreaterThan(3);
    expect(shoreDistCells).toBeLessThan(5);
  });

  it("'masked' breaks ties by distance to the nominal position; all-water surroundings fall back to 'land'", () => {
    // Perfectly flat: every TPI is 0, so the cell under the nominal position wins.
    const flat = flatTerrain(SIZE_CELLS, SIZE_CELLS, 200);
    expect(snapEmitterPosition(flat, cellCenterM(61) + 4, cellCenterM(47) - 9, 'masked')).toEqual({
      xM: cellCenterM(61),
      yM: cellCenterM(47),
    });

    // Water everywhere within 1.5 km (50 cells) of the nominal position; land only in column 0.
    const sea = makeTerrain(SIZE_CELLS, SIZE_CELLS, () => 100, (col) =>
      col === 0 ? LandCover.Open : LandCover.Water,
    );
    expect(snapEmitterPosition(sea, cellCenterM(60), cellCenterM(60), 'masked')).toEqual({
      xM: cellCenterM(0),
      yM: cellCenterM(60),
    });
  });
});

describe('topographicPositionIndexM', () => {
  it('is zero on flat ground, positive on a summit and negative around it', () => {
    const flat = flatTerrain(64, 64, 123);
    expect(topographicPositionIndexM(flat).every((value) => value === 0)).toBe(true);

    const spike = makeTerrain(64, 64, (col, row) => (col === 32 && row === 32 ? 500 : 100));
    const tpiM = topographicPositionIndexM(spike);
    const windowCells = 2 * Math.round(TPI_RADIUS_M / spike.cellSizeM) + 1;
    const meanRiseM = 400 / (windowCells * windowCells);
    expect(tpiM[32 * 64 + 32]).toBeCloseTo(400 - meanRiseM, 3);
    expect(tpiM[32 * 64 + 40]).toBeCloseTo(-meanRiseM, 3);
    // Outside the spike's neighbourhood nothing changes. (Corner windows are clipped to the map.)
    expect(tpiM[0]).toBe(0);
  });

  it('honours the radius argument', () => {
    const spike = makeTerrain(64, 64, (col, row) => (col === 32 && row === 32 ? 500 : 100));
    const tpiM = topographicPositionIndexM(spike, 60); // 5 x 5 window
    expect(tpiM[32 * 64 + 34]).toBeCloseTo(-400 / 25, 3);
    expect(tpiM[32 * 64 + 35]).toBe(0);
  });
});

describe('resolveScenarioEmitters', () => {
  const kestrel = data.threats.find((threat) => threat.id === 'KESTREL-7') as ThreatType;
  const terrain = flatTerrain(SIZE_CELLS, SIZE_CELLS, 100);

  function scenarioWith(emitters: ScenarioEmitter[]): Scenario {
    return { name: 'test', defaultSeed: 1, maxSensors: 4, miscLossDb: 0, emitters };
  }

  it('keeps order, ids, threat ids and labels, and applies each snap rule', () => {
    const scenario = scenarioWith([
      { id: 'B', threatId: 'MAGPIE-3', label: 'second first', xM: 1000.5, yM: 2000.5, snap: 'none' },
      { id: 'A', threatId: 'KESTREL-7', label: 'first second', xM: 1000.5, yM: 2000.5, snap: 'land' },
    ]);
    const emitters = resolveScenarioEmitters(scenario, data.threats, terrain);
    expect(emitters).toEqual([
      { id: 'B', threatId: 'MAGPIE-3', label: 'second first', xM: 1000.5, yM: 2000.5, freqMhz: 350 },
      { id: 'A', threatId: 'KESTREL-7', label: 'first second', xM: 1005, yM: 1995, freqMhz: 59 },
    ]);
  });

  it("uses the scenario emitter's frequency when it has one, else the threat's nominal frequency", () => {
    const scenario = scenarioWith([
      { id: 'A', threatId: 'KESTREL-7', label: 'a', xM: 900, yM: 900, freqMhz: 42.5, snap: 'none' },
      { id: 'B', threatId: 'KESTREL-7', label: 'b', xM: 900, yM: 900, snap: 'none' },
    ]);
    const emitters = resolveScenarioEmitters(scenario, data.threats, terrain);
    expect(emitters.map((emitter) => emitter.freqMhz)).toEqual([42.5, kestrel.nominalFreqMhz]);
  });

  it('throws on an unknown threat id', () => {
    const scenario = scenarioWith([
      { id: 'A', threatId: 'OSPREY-9', label: 'a', xM: 900, yM: 900, snap: 'none' },
    ]);
    expect(() => resolveScenarioEmitters(scenario, data.threats, terrain)).toThrow(
      'resolveScenarioEmitters: emitter "A" has unknown threat type "OSPREY-9"',
    );
  });
});

describe.each([1337, 1, 2, 42])('the shipped scenario on generated terrain, seed %i', (seed) => {
  const terrain = generateTerrain(seed);
  const emitters = resolveScenarioEmitters(data.scenario, data.threats, terrain);
  const tpiM = topographicPositionIndexM(terrain);
  const interior = forestInteriorMask(terrain);
  const pairs = data.scenario.emitters.map((scenarioEmitter, index) => ({
    scenarioEmitter,
    emitter: emitters[index],
  }));

  it('resolves every emitter to a position inside the map', () => {
    expect(emitters).toHaveLength(data.scenario.emitters.length);
    for (const emitter of emitters) {
      expect(Number.isFinite(emitter.xM) && Number.isFinite(emitter.yM)).toBe(true);
      expect(isInsideMap(terrain, emitter.xM, emitter.yM)).toBe(true);
    }
  });

  it("leaves 'none' emitters at their nominal position and puts all the others on a cell centre on land", () => {
    for (const { scenarioEmitter, emitter } of pairs) {
      if (scenarioEmitter.snap === 'none') {
        expect([emitter.xM, emitter.yM]).toEqual([scenarioEmitter.xM, scenarioEmitter.yM]);
        continue;
      }
      expect(sampleLandCover(terrain, emitter.xM, emitter.yM)).not.toBe(LandCover.Water);
      expect((emitter.xM / terrain.cellSizeM) % 1).toBeCloseTo(0.5, 9);
      expect((emitter.yM / terrain.cellSizeM) % 1).toBeCloseTo(0.5, 9);
    }
  });

  it("puts 'denseForest' emitters well inside dense forest when the map has such a place", () => {
    const hasDenseForest = terrain.landCover.includes(LandCover.DenseForest);
    const hasInterior = interior.includes(1);
    const forestPairs = pairs.filter(({ scenarioEmitter }) => scenarioEmitter.snap === 'denseForest');
    expect(forestPairs.length).toBeGreaterThanOrEqual(1);
    for (const { emitter } of forestPairs) {
      if (hasDenseForest) {
        expect(sampleLandCover(terrain, emitter.xM, emitter.yM)).toBe(LandCover.DenseForest);
      }
      if (hasInterior) {
        expect(interior[cellIndexAt(terrain, emitter.xM, emitter.yM)]).toBe(1);
      }
    }
    // Every generated map of these seeds does have a forest interior.
    expect(hasInterior).toBe(true);
  });

  it("moves 'masked' emitters to lower topographic position within 1.5 km of the nominal position", () => {
    const maskedPairs = pairs.filter(({ scenarioEmitter }) => scenarioEmitter.snap === 'masked');
    expect(maskedPairs.length).toBeGreaterThanOrEqual(1);
    for (const { scenarioEmitter, emitter } of maskedPairs) {
      const nominalTpiM = tpiM[cellIndexAt(terrain, scenarioEmitter.xM, scenarioEmitter.yM)];
      const snappedTpiM = tpiM[cellIndexAt(terrain, emitter.xM, emitter.yM)];
      expect(snappedTpiM).toBeLessThanOrEqual(nominalTpiM);
      // Sheltered: clearly below the mean of its 600 m neighbourhood.
      expect(snappedTpiM).toBeLessThan(-20);
      expect(
        Math.hypot(emitter.xM - scenarioEmitter.xM, emitter.yM - scenarioEmitter.yM),
      ).toBeLessThanOrEqual(MASKED_SEARCH_RADIUS_M);
    }
  });

  it('is deterministic: the same seed gives the same emitters', () => {
    expect(resolveScenarioEmitters(data.scenario, data.threats, terrain)).toEqual(emitters);
    expect(resolveScenarioEmitters(data.scenario, data.threats, generateTerrain(seed))).toEqual(emitters);
  });
});
