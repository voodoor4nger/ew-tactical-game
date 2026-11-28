import { describe, expect, it } from 'vitest';
import { LAND_COVER_COUNT, LandCover } from '../src/data/types';
import type { Terrain } from '../src/data/types';
import { generateTerrain } from '../src/terrain/generate';
import { classifyLandCover, computeSlopeDeg, minPatchCellCount, selectKthSmallest, sievePatches } from '../src/terrain/landcover';
import { mulberry32 } from '../src/terrain/rng';

/** Seeds checked against the class-mix bands: the default scenario seed first. */
const SEEDS = [1337, 1, 2, 42, 2026, 7, 31337];

const terrainCache = new Map<number, Terrain>();
function defaultTerrain(seed: number): Terrain {
  let terrain = terrainCache.get(seed);
  if (!terrain) {
    // The mix and the water system asserted here are those of a temperate river valley.
    terrain = generateTerrain(seed, { archetype: 'riverValley', biome: 'temperate' });
    terrainCache.set(seed, terrain);
  }
  return terrain;
}

function classFractions(landCover: Uint8Array): number[] {
  const counts = new Array<number>(LAND_COVER_COUNT).fill(0);
  for (const value of landCover) counts[value] += 1;
  return counts.map((count) => count / landCover.length);
}

interface Patch {
  readonly landCover: number;
  readonly cells: number[];
}

/** 4-connected patches of equal class, optionally only of one class. */
function findPatches(landCover: Uint8Array, widthCells: number, onlyClass = -1): Patch[] {
  const visited = new Uint8Array(landCover.length);
  const patches: Patch[] = [];
  for (let start = 0; start < landCover.length; start += 1) {
    if (visited[start] === 1) continue;
    const patchClass = landCover[start];
    if (onlyClass >= 0 && patchClass !== onlyClass) continue;
    const cells = [start];
    visited[start] = 1;
    for (let head = 0; head < cells.length; head += 1) {
      const cell = cells[head];
      const col = cell % widthCells;
      const neighbours = [
        col > 0 ? cell - 1 : -1,
        col < widthCells - 1 ? cell + 1 : -1,
        cell - widthCells,
        cell + widthCells,
      ];
      for (const neighbour of neighbours) {
        if (neighbour < 0 || neighbour >= landCover.length) continue;
        if (visited[neighbour] === 1 || landCover[neighbour] !== patchClass) continue;
        visited[neighbour] = 1;
        cells.push(neighbour);
      }
    }
    patches.push({ landCover: patchClass, cells });
  }
  return patches;
}

/** For every cell: is there a cell of `targetClass` within `radiusCells` (Chebyshev distance)? */
function nearClass(terrain: Terrain, targetClass: number, radiusCells: number): Uint8Array {
  const { widthCells, heightCells, landCover } = terrain;
  // Summed-area table of the target class.
  const stride = widthCells + 1;
  const table = new Int32Array(stride * (heightCells + 1));
  for (let row = 0; row < heightCells; row += 1) {
    for (let col = 0; col < widthCells; col += 1) {
      table[(row + 1) * stride + col + 1] =
        (landCover[row * widthCells + col] === targetClass ? 1 : 0) +
        table[row * stride + col + 1] +
        table[(row + 1) * stride + col] -
        table[row * stride + col];
    }
  }
  const near = new Uint8Array(landCover.length);
  for (let row = 0; row < heightCells; row += 1) {
    const rowMin = Math.max(0, row - radiusCells);
    const rowMax = Math.min(heightCells - 1, row + radiusCells);
    for (let col = 0; col < widthCells; col += 1) {
      const colMin = Math.max(0, col - radiusCells);
      const colMax = Math.min(widthCells - 1, col + radiusCells);
      const count =
        table[(rowMax + 1) * stride + colMax + 1] -
        table[rowMin * stride + colMax + 1] -
        table[(rowMax + 1) * stride + colMin] +
        table[rowMin * stride + colMin];
      near[row * widthCells + col] = count > 0 ? 1 : 0;
    }
  }
  return near;
}

function quantile(values: Float32Array, fraction: number): number {
  const sorted = Float32Array.from(values).sort();
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
}

describe('land cover of generated terrain', () => {
  it.each(SEEDS)('seed %i: every class is present, in a plausible mix', (seed) => {
    const terrain = defaultTerrain(seed);
    expect(terrain.landCover.every((value) => value < LAND_COVER_COUNT)).toBe(true);
    const fractions = classFractions(terrain.landCover);

    expect(fractions[LandCover.Water]).toBeGreaterThanOrEqual(0.01);
    expect(fractions[LandCover.Water]).toBeLessThanOrEqual(0.08);
    expect(fractions[LandCover.BuiltUp]).toBeGreaterThanOrEqual(0.005);
    expect(fractions[LandCover.BuiltUp]).toBeLessThanOrEqual(0.05);
    expect(fractions[LandCover.DenseForest]).toBeGreaterThanOrEqual(0.12);
    expect(fractions[LandCover.DenseForest]).toBeLessThanOrEqual(0.3);
    expect(fractions[LandCover.LightWoodland]).toBeGreaterThanOrEqual(0.1);
    expect(fractions[LandCover.LightWoodland]).toBeLessThanOrEqual(0.3);
    expect(fractions[LandCover.Open]).toBeGreaterThanOrEqual(0.25);
  });

  it.each(SEEDS)('seed %i: water is the flat lowest ground and nothing else is that low', (seed) => {
    const terrain = defaultTerrain(seed);
    const { elevationM, landCover, minElevationM } = terrain;
    let lowestLandM = Infinity;
    let waterAboveMinimum = 0;
    for (let i = 0; i < landCover.length; i += 1) {
      if (landCover[i] === LandCover.Water) {
        if (elevationM[i] !== minElevationM) waterAboveMinimum += 1;
      } else if (elevationM[i] < lowestLandM) {
        lowestLandM = elevationM[i];
      }
    }
    expect(waterAboveMinimum).toBe(0);
    expect(lowestLandM).toBeGreaterThan(minElevationM);
    // The water level is far below typical ground.
    expect(quantile(elevationM, 0.5) - minElevationM).toBeGreaterThan(100);
  });

  it.each(SEEDS)('seed %i: the water is one river-and-lake system crossing the map', (seed) => {
    const terrain = defaultTerrain(seed);
    const { widthCells, heightCells, landCover } = terrain;
    const waterPatches = findPatches(landCover, widthCells, LandCover.Water).sort(
      (a, b) => b.cells.length - a.cells.length,
    );
    const waterCells = waterPatches.reduce((sum, patch) => sum + patch.cells.length, 0);
    const main = waterPatches[0];
    expect(main.cells.length / waterCells).toBeGreaterThan(0.95);

    // It reaches two different map edges ...
    const edges = new Set<string>();
    for (const cell of main.cells) {
      const col = cell % widthCells;
      const row = Math.floor(cell / widthCells);
      if (col === 0) edges.add('west');
      if (col === widthCells - 1) edges.add('east');
      if (row === 0) edges.add('north');
      if (row === heightCells - 1) edges.add('south');
    }
    expect(edges.size).toBeGreaterThanOrEqual(2);
    // ... as a ribbon, not a blob: spread over the length of the map it is only a few cells
    // wide on average (a river of 4 to 8 cells plus the lakes).
    const meanWidthCells = main.cells.length / Math.max(widthCells, heightCells);
    expect(meanWidthCells).toBeGreaterThan(4);
    expect(meanWidthCells).toBeLessThan(30);
  });

  it.each(SEEDS)('seed %i: built-up areas are a few clusters on flat, low ground near water', (seed) => {
    const terrain = defaultTerrain(seed);
    const { widthCells, heightCells, cellSizeM, elevationM, landCover, minElevationM, maxElevationM } = terrain;
    const slopeDeg = computeSlopeDeg(elevationM, widthCells, heightCells, cellSizeM);
    const nearWater = nearClass(terrain, LandCover.Water, Math.ceil(1500 / cellSizeM));

    const slopes: number[] = [];
    let elevationSumM = 0;
    let farFromWater = 0;
    let atWaterLevel = 0;
    for (let i = 0; i < landCover.length; i += 1) {
      if (landCover[i] !== LandCover.BuiltUp) continue;
      slopes.push(slopeDeg[i]);
      elevationSumM += elevationM[i];
      if (nearWater[i] !== 1) farFromWater += 1;
      if (elevationM[i] <= minElevationM) atWaterLevel += 1;
    }
    // Near water (within 1.5 km) but never in it.
    expect(farFromWater).toBe(0);
    expect(atWaterLevel).toBe(0);
    slopes.sort((a, b) => a - b);
    const meanSlopeDeg = slopes.reduce((sum, value) => sum + value, 0) / slopes.length;
    expect(meanSlopeDeg).toBeLessThan(4);
    expect(slopes[Math.floor(0.95 * slopes.length)]).toBeLessThan(9);
    expect(slopes[slopes.length - 1]).toBeLessThan(15);
    // Low: on average within the lowest 5 % of the relief above the water.
    expect(elevationSumM / slopes.length - minElevationM).toBeLessThan(0.05 * (maxElevationM - minElevationM));

    // A few clusters, each a sizeable, reasonably compact patch.
    const clusters = findPatches(landCover, widthCells, LandCover.BuiltUp);
    expect(clusters.length).toBeGreaterThanOrEqual(2);
    expect(clusters.length).toBeLessThanOrEqual(8);
    for (const cluster of clusters) {
      expect(cluster.cells.length * cellSizeM * cellSizeM).toBeGreaterThan(50000);
      let minCol = widthCells;
      let maxCol = 0;
      let minRow = heightCells;
      let maxRow = 0;
      for (const cell of cluster.cells) {
        const col = cell % widthCells;
        const row = Math.floor(cell / widthCells);
        minCol = Math.min(minCol, col);
        maxCol = Math.max(maxCol, col);
        minRow = Math.min(minRow, row);
        maxRow = Math.max(maxRow, row);
      }
      // No cluster sprawls over more than 4.5 km.
      expect(Math.hypot(maxCol - minCol + 1, maxRow - minRow + 1) * cellSizeM).toBeLessThan(4500);
    }
  });

  it.each(SEEDS)('seed %i: patches are coherent, with no speckle', (seed) => {
    const terrain = defaultTerrain(seed);
    const { widthCells, landCover, cellSizeM } = terrain;
    const patches = findPatches(landCover, widthCells);
    const minCells = minPatchCellCount(cellSizeM);
    expect(minCells).toBeGreaterThanOrEqual(8);
    let smallest = Infinity;
    for (const patch of patches) smallest = Math.min(smallest, patch.cells.length);
    expect(smallest).toBeGreaterThanOrEqual(minCells);
    // Sizeable patches: most of the forest sits in patches of more than 10 ha.
    const forestCells = patches
      .filter((patch) => patch.landCover === LandCover.DenseForest)
      .map((patch) => patch.cells.length);
    const totalForest = forestCells.reduce((sum, count) => sum + count, 0);
    const inLargePatches = forestCells
      .filter((count) => count * cellSizeM * cellSizeM > 100000)
      .reduce((sum, count) => sum + count, 0);
    expect(inLargePatches / totalForest).toBeGreaterThan(0.8);
    // And the whole map is a few hundred patches, not tens of thousands.
    expect(patches.length).toBeLessThan(1000);
  });

  it.each(SEEDS)('seed %i: woodland fringes forest; crests and steep slopes are open', (seed) => {
    const terrain = defaultTerrain(seed);
    const { widthCells, heightCells, cellSizeM, elevationM, landCover } = terrain;
    const slopeDeg = computeSlopeDeg(elevationM, widthCells, heightCells, cellSizeM);
    const nearForest = nearClass(terrain, LandCover.DenseForest, 5);
    const summitLevelM = quantile(elevationM, 0.99);

    let woodland = 0;
    let woodlandNearForest = 0;
    let open = 0;
    let openNearForest = 0;
    let summit = 0;
    let summitOpen = 0;
    let steep = 0;
    let steepOpen = 0;
    const slopeSumDeg = new Array<number>(LAND_COVER_COUNT).fill(0);
    const counts = new Array<number>(LAND_COVER_COUNT).fill(0);
    for (let i = 0; i < landCover.length; i += 1) {
      const cover = landCover[i];
      slopeSumDeg[cover] += slopeDeg[i];
      counts[cover] += 1;
      if (cover === LandCover.LightWoodland) {
        woodland += 1;
        woodlandNearForest += nearForest[i];
      } else if (cover === LandCover.Open) {
        open += 1;
        openNearForest += nearForest[i];
      }
      if (elevationM[i] >= summitLevelM) {
        summit += 1;
        if (cover === LandCover.Open) summitOpen += 1;
      }
      if (slopeDeg[i] > 33) {
        steep += 1;
        if (cover === LandCover.Open) steepOpen += 1;
      }
    }
    // Woodland is found next to forest far more often than open ground is.
    expect(woodlandNearForest / woodland).toBeGreaterThan(0.45);
    expect(woodlandNearForest / woodland).toBeGreaterThan(1.8 * (openNearForest / open));
    // The highest 1 % of the map (the ridge crests) and the steepest faces are bare.
    expect(summitOpen / summit).toBeGreaterThan(0.9);
    if (steep > 0) expect(steepOpen / steep).toBeGreaterThan(0.9);
    // Forest prefers moderate slopes: steeper than open ground on average, but not steep.
    const meanSlope = (cover: number): number => slopeSumDeg[cover] / counts[cover];
    expect(meanSlope(LandCover.DenseForest)).toBeGreaterThan(meanSlope(LandCover.Open));
    expect(meanSlope(LandCover.DenseForest)).toBeGreaterThan(5);
    expect(meanSlope(LandCover.DenseForest)).toBeLessThan(20);
    expect(meanSlope(LandCover.Water)).toBeLessThan(1);
  });
});

describe('classifyLandCover', () => {
  it('reproduces the land cover of a generated terrain and is deterministic', () => {
    const terrain = defaultTerrain(1337);
    const { elevationM, widthCells, heightCells, cellSizeM, seed } = terrain;
    const first = classifyLandCover(elevationM, widthCells, heightCells, cellSizeM, seed);
    expect(first).toBeInstanceOf(Uint8Array);
    expect(first.length).toBe(widthCells * heightCells);
    expect(first).toEqual(terrain.landCover);
    expect(classifyLandCover(elevationM, widthCells, heightCells, cellSizeM, seed)).toEqual(first);
  });

  it('depends on the seed for vegetation and settlements but not for water', () => {
    const terrain = defaultTerrain(1337);
    const { elevationM, widthCells, heightCells, cellSizeM } = terrain;
    const other = classifyLandCover(elevationM, widthCells, heightCells, cellSizeM, 4242);
    let differing = 0;
    let differingWater = 0;
    for (let i = 0; i < other.length; i += 1) {
      if (other[i] !== terrain.landCover[i]) differing += 1;
      if ((other[i] === LandCover.Water) !== (terrain.landCover[i] === LandCover.Water)) differingWater += 1;
    }
    expect(differingWater).toBe(0);
    expect(differing / other.length).toBeGreaterThan(0.15);
    // The class mix stays in the same bands.
    const fractions = classFractions(other);
    expect(fractions[LandCover.DenseForest]).toBeGreaterThan(0.12);
    expect(fractions[LandCover.LightWoodland]).toBeGreaterThan(0.1);
    expect(fractions[LandCover.BuiltUp]).toBeGreaterThan(0.005);
  });

  it('does not modify its input', () => {
    const terrain = generateTerrain(3, { widthCells: 64, heightCells: 64, cellSizeM: 240 });
    const before = terrain.elevationM.slice();
    classifyLandCover(terrain.elevationM, 64, 64, 240, 3);
    expect(terrain.elevationM).toEqual(before);
  });

  it('finds no water on flat ground, only valid classes', () => {
    const flat = new Float32Array(64 * 64).fill(120);
    const landCover = classifyLandCover(flat, 64, 64, 30, 9);
    const fractions = classFractions(landCover);
    expect(fractions[LandCover.Water]).toBe(0);
    expect(fractions[LandCover.Open]).toBeGreaterThan(0.25);
    expect(fractions.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 10);
  });

  it('puts water along the low edge of a tilted plane', () => {
    const widthCells = 80;
    const heightCells = 60;
    const tilted = new Float32Array(widthCells * heightCells);
    for (let row = 0; row < heightCells; row += 1) {
      for (let col = 0; col < widthCells; col += 1) tilted[row * widthCells + col] = 50 + 4 * col;
    }
    const landCover = classifyLandCover(tilted, widthCells, heightCells, 30, 9);
    for (let row = 0; row < heightCells; row += 1) {
      expect(landCover[row * widthCells]).toBe(LandCover.Water);
      for (let col = 4; col < widthCells; col += 1) expect(landCover[row * widthCells + col]).not.toBe(LandCover.Water);
    }
    expect(classFractions(landCover)[LandCover.Water]).toBeLessThan(0.05);
  });

  it('floods the bottom of a bowl', () => {
    const size = 64;
    const bowl = new Float32Array(size * size);
    for (let row = 0; row < size; row += 1) {
      for (let col = 0; col < size; col += 1) bowl[row * size + col] = 0.2 * ((col - 32) ** 2 + (row - 32) ** 2);
    }
    const landCover = classifyLandCover(bowl, size, size, 30, 9);
    expect(landCover[32 * size + 32]).toBe(LandCover.Water);
    expect(landCover[0]).not.toBe(LandCover.Water);
    const waterFraction = classFractions(landCover)[LandCover.Water];
    expect(waterFraction).toBeGreaterThan(0.005);
    expect(waterFraction).toBeLessThan(0.03);
  });

  it('treats a wide plain at the lowest level as land, not as a lake', () => {
    const size = 64;
    const plainWithRidge = new Float32Array(size * size);
    for (let row = 0; row < size; row += 1) {
      for (let col = 0; col < size; col += 1) {
        plainWithRidge[row * size + col] = Math.max(0, 200 - 40 * Math.abs(col - 32));
      }
    }
    const landCover = classifyLandCover(plainWithRidge, size, size, 30, 9);
    expect(classFractions(landCover)[LandCover.Water]).toBe(0);
  });

  it('keeps steep faces open and settlements off them', () => {
    // Left half: flat plain. Right half: a 40 deg ramp.
    const size = 96;
    const stepped = new Float32Array(size * size);
    for (let row = 0; row < size; row += 1) {
      for (let col = 0; col < size; col += 1) {
        stepped[row * size + col] = col < 48 ? 5 + 0.02 * col : 5.96 + 25 * (col - 48);
      }
    }
    const landCover = classifyLandCover(stepped, size, size, 30, 9);
    for (let row = 0; row < size; row += 1) {
      for (let col = 54; col < size; col += 1) expect(landCover[row * size + col]).toBe(LandCover.Open);
    }
  });

  it('validates its arguments', () => {
    expect(() => classifyLandCover(new Float32Array(10), 4, 4, 30, 1)).toThrow(RangeError);
    expect(() => classifyLandCover(new Float32Array(16), 4, 4, -30, 1)).toThrow(RangeError);
    expect(() => classifyLandCover(new Float32Array(16), 4.5, 4, 30, 1)).toThrow(RangeError);
    expect(classifyLandCover(new Float32Array(0), 0, 0, 30, 1).length).toBe(0);
    // Tiny rasters still classify.
    expect(classifyLandCover(new Float32Array([1, 2, 3, 4]), 2, 2, 30, 1).length).toBe(4);
  });
});

describe('selectKthSmallest', () => {
  it('agrees with sorting, including ties and infinities', () => {
    const random = mulberry32(17);
    for (const length of [1, 2, 3, 10, 257, 5000]) {
      const values = new Float32Array(length);
      for (let i = 0; i < length; i += 1) {
        const roll = random();
        // A third of the values are repeated to exercise ties.
        values[i] = roll < 0.33 ? 5 : roll < 0.36 ? Infinity : roll < 0.39 ? -Infinity : random() * 100 - 50;
      }
      const before = values.slice();
      const sorted = Float32Array.from(values).sort();
      for (const k of [0, 1, Math.floor(length / 3), Math.floor(length / 2), length - 2, length - 1]) {
        if (k < 0 || k >= length) continue;
        expect(selectKthSmallest(values, k)).toBe(sorted[k]);
      }
      expect(values).toEqual(before);
    }
  });

  it('handles constant input and clamps the rank', () => {
    const constant = new Float32Array(1000).fill(3.5);
    expect(selectKthSmallest(constant, 0)).toBe(3.5);
    expect(selectKthSmallest(constant, 999)).toBe(3.5);
    const ramp = Float32Array.from([4, 1, 3, 2]);
    expect(selectKthSmallest(ramp, -5)).toBe(1);
    expect(selectKthSmallest(ramp, 99)).toBe(4);
    expect(() => selectKthSmallest(new Float32Array(0), 0)).toThrow(RangeError);
  });
});

describe('sievePatches', () => {
  it('merges patches below the minimum size into their surroundings', () => {
    const widthCells = 12;
    const raster = new Uint8Array(widthCells * 10).fill(LandCover.Open);
    // A 2-cell forest speck, and a 3 x 4 = 12-cell forest block.
    raster[1 * widthCells + 1] = LandCover.DenseForest;
    raster[1 * widthCells + 2] = LandCover.DenseForest;
    for (let row = 5; row < 8; row += 1) {
      for (let col = 6; col < 10; col += 1) raster[row * widthCells + col] = LandCover.DenseForest;
    }
    sievePatches(raster, widthCells, 6);
    expect(raster[1 * widthCells + 1]).toBe(LandCover.Open);
    expect(raster[1 * widthCells + 2]).toBe(LandCover.Open);
    expect(raster[6 * widthCells + 7]).toBe(LandCover.DenseForest);
    expect(Array.from(raster).filter((value) => value === LandCover.DenseForest)).toHaveLength(12);
  });

  it('gives a speck to the neighbour it shares the longest edge with', () => {
    const widthCells = 8;
    // West half woodland, east half forest, with a one-cell open speck on the boundary
    // that touches woodland on one side and forest on three.
    const raster = new Uint8Array(widthCells * 6);
    for (let row = 0; row < 6; row += 1) {
      for (let col = 0; col < widthCells; col += 1) {
        raster[row * widthCells + col] = col < 4 ? LandCover.LightWoodland : LandCover.DenseForest;
      }
    }
    raster[3 * widthCells + 4] = LandCover.Open;
    sievePatches(raster, widthCells, 4);
    expect(raster[3 * widthCells + 4]).toBe(LandCover.DenseForest);
  });

  it('floods an islet but never turns shore land into water', () => {
    const widthCells = 10;
    const raster = new Uint8Array(widthCells * 10).fill(LandCover.Water);
    // West strip of open land with a small woodland speck on the shore.
    for (let row = 0; row < 10; row += 1) {
      for (let col = 0; col < 4; col += 1) raster[row * widthCells + col] = LandCover.Open;
    }
    raster[5 * widthCells + 3] = LandCover.LightWoodland;
    // A one-cell islet in the water.
    raster[5 * widthCells + 7] = LandCover.Open;
    sievePatches(raster, widthCells, 3);
    expect(raster[5 * widthCells + 7]).toBe(LandCover.Water);
    expect(raster[5 * widthCells + 3]).toBe(LandCover.Open);
  });

  it('leaves the raster alone when every patch is large enough', () => {
    const terrain = defaultTerrain(1337);
    const copy = terrain.landCover.slice();
    sievePatches(copy, terrain.widthCells, minPatchCellCount(terrain.cellSizeM));
    expect(copy).toEqual(terrain.landCover);
  });
});
