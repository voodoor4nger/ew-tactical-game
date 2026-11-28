import { describe, expect, it } from 'vitest';
import { CELL_SIZE_M, LAND_COVER_COUNT, LandCover, MAP_HEIGHT_CELLS, MAP_WIDTH_CELLS } from '../src/data/types';
import type { Terrain } from '../src/data/types';
import {
  TERRAIN_MAX_ELEVATION_M,
  TERRAIN_MIN_ELEVATION_M,
  TERRAIN_REFERENCE_EXTENT_M,
  generateTerrain,
} from '../src/terrain/generate';
import { computeSlopeDeg } from '../src/terrain/landcover';
import { mulberry32 } from '../src/terrain/rng';
import { cellCenterXM, cellCenterYM, mapHeightM, mapWidthM, sampleElevationM } from '../src/terrain/sample';

/** The default scenario seed first, then four more. */
const SEEDS = [1337, 1, 2, 42, 2026];

const terrainCache = new Map<number, Terrain>();
function defaultTerrain(seed: number): Terrain {
  let terrain = terrainCache.get(seed);
  if (!terrain) {
    // The structure asserted here is the river valley's; other seeds may be other landforms.
    terrain = generateTerrain(seed, { archetype: 'riverValley', biome: 'temperate' });
    terrainCache.set(seed, terrain);
  }
  return terrain;
}

function quantile(values: Float32Array, fraction: number): number {
  const sorted = Float32Array.from(values).sort();
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
}

interface Region {
  readonly cells: number[];
  /** Names of the map edges the region touches. */
  readonly edges: Set<string>;
  /** Extent along and across the region's principal axis (m), for a region shaped like a bar. */
  readonly lengthM: number;
  readonly widthM: number;
}

/** 4-connected regions of the cells for which `inside` is true, largest first. */
function findRegions(terrain: Terrain, inside: (index: number) => boolean): Region[] {
  const { widthCells, heightCells, cellSizeM } = terrain;
  const cellCount = widthCells * heightCells;
  const visited = new Uint8Array(cellCount);
  const regions: Region[] = [];
  for (let start = 0; start < cellCount; start += 1) {
    if (visited[start] === 1 || !inside(start)) continue;
    const cells = [start];
    visited[start] = 1;
    const edges = new Set<string>();
    let sumCol = 0;
    let sumRow = 0;
    for (let head = 0; head < cells.length; head += 1) {
      const cell = cells[head];
      const col = cell % widthCells;
      const row = Math.floor(cell / widthCells);
      sumCol += col;
      sumRow += row;
      if (col === 0) edges.add('west');
      if (col === widthCells - 1) edges.add('east');
      if (row === 0) edges.add('north');
      if (row === heightCells - 1) edges.add('south');
      const neighbours = [
        col > 0 ? cell - 1 : -1,
        col < widthCells - 1 ? cell + 1 : -1,
        cell - widthCells,
        cell + widthCells,
      ];
      for (const neighbour of neighbours) {
        if (neighbour < 0 || neighbour >= cellCount || visited[neighbour] === 1 || !inside(neighbour)) continue;
        visited[neighbour] = 1;
        cells.push(neighbour);
      }
    }
    // Principal axes of the cell cloud. A uniform bar of length L has variance L^2 / 12 along its axis.
    const meanCol = sumCol / cells.length;
    const meanRow = sumRow / cells.length;
    let varCol = 0;
    let varRow = 0;
    let covariance = 0;
    for (const cell of cells) {
      const dCol = (cell % widthCells) - meanCol;
      const dRow = Math.floor(cell / widthCells) - meanRow;
      varCol += dCol * dCol;
      varRow += dRow * dRow;
      covariance += dCol * dRow;
    }
    varCol /= cells.length;
    varRow /= cells.length;
    covariance /= cells.length;
    const halfTrace = (varCol + varRow) / 2;
    const spread = Math.sqrt(Math.max(0, halfTrace * halfTrace - (varCol * varRow - covariance * covariance)));
    regions.push({
      cells,
      edges,
      lengthM: Math.sqrt(12 * (halfTrace + spread)) * cellSizeM,
      widthM: Math.sqrt(12 * Math.max(0, halfTrace - spread)) * cellSizeM,
    });
  }
  return regions.sort((a, b) => b.cells.length - a.cells.length);
}

/** Geometric line of sight between two antennas over the terrain (flat earth, one sample per cell). */
function hasLineOfSight(
  terrain: Terrain,
  fromXM: number,
  fromYM: number,
  fromHeightM: number,
  toXM: number,
  toYM: number,
  toHeightM: number,
): boolean {
  const distanceM = Math.hypot(toXM - fromXM, toYM - fromYM);
  const steps = Math.max(2, Math.ceil(distanceM / terrain.cellSizeM));
  const fromElevM = sampleElevationM(terrain, fromXM, fromYM) + fromHeightM;
  const toElevM = sampleElevationM(terrain, toXM, toYM) + toHeightM;
  for (let step = 1; step < steps; step += 1) {
    const t = step / steps;
    const groundM = sampleElevationM(terrain, fromXM + (toXM - fromXM) * t, fromYM + (toYM - fromYM) * t);
    if (groundM > fromElevM + (toElevM - fromElevM) * t) return false;
  }
  return true;
}

function countInvalidCover(landCover: Uint8Array): number {
  let invalid = 0;
  for (const cover of landCover) {
    if (cover >= LAND_COVER_COUNT) invalid += 1;
  }
  return invalid;
}

function indexOfHighest(terrain: Terrain): number {
  let best = 0;
  for (let i = 1; i < terrain.elevationM.length; i += 1) {
    if (terrain.elevationM[i] > terrain.elevationM[best]) best = i;
  }
  return best;
}

describe('generateTerrain: shape of the result', () => {
  it('uses the default map size and fills every field', () => {
    const terrain = defaultTerrain(1337);
    expect(terrain.seed).toBe(1337);
    expect(terrain.widthCells).toBe(MAP_WIDTH_CELLS);
    expect(terrain.heightCells).toBe(MAP_HEIGHT_CELLS);
    expect(terrain.cellSizeM).toBe(CELL_SIZE_M);
    expect(terrain.elevationM).toBeInstanceOf(Float32Array);
    expect(terrain.landCover).toBeInstanceOf(Uint8Array);
    expect(terrain.elevationM.length).toBe(MAP_WIDTH_CELLS * MAP_HEIGHT_CELLS);
    expect(terrain.landCover.length).toBe(MAP_WIDTH_CELLS * MAP_HEIGHT_CELLS);
    expect(TERRAIN_REFERENCE_EXTENT_M).toBe(15360);
  });

  it.each(SEEDS)('seed %i: elevations are finite and span exactly 50 to 600 m', (seed) => {
    const terrain = defaultTerrain(seed);
    let minM = Infinity;
    let maxM = -Infinity;
    let nonFinite = 0;
    for (const elevation of terrain.elevationM) {
      if (!Number.isFinite(elevation)) nonFinite += 1;
      if (elevation < minM) minM = elevation;
      if (elevation > maxM) maxM = elevation;
    }
    expect(nonFinite).toBe(0);
    expect(terrain.minElevationM).toBe(minM);
    expect(terrain.maxElevationM).toBe(maxM);
    expect(minM).toBe(TERRAIN_MIN_ELEVATION_M);
    expect(maxM).toBe(TERRAIN_MAX_ELEVATION_M);
    expect(TERRAIN_MIN_ELEVATION_M).toBe(50);
    expect(TERRAIN_MAX_ELEVATION_M).toBe(600);
    expect(countInvalidCover(terrain.landCover)).toBe(0);
  });

  it('reports the seed as an unsigned 32-bit integer', () => {
    const small = { widthCells: 32, heightCells: 32 };
    expect(generateTerrain(-1, small).seed).toBe(4294967295);
    expect(generateTerrain(4294967296 + 5, small).seed).toBe(5);
    expect(generateTerrain(7.9, small).seed).toBe(7);
    expect(generateTerrain(Number.NaN, small).seed).toBe(0);
    // Seeds that are equal as uint32 give the same terrain.
    expect(generateTerrain(-1, small).elevationM).toEqual(generateTerrain(4294967295, small).elevationM);
  });

  it('rejects impossible sizes', () => {
    expect(() => generateTerrain(1, { widthCells: 0 })).toThrow(RangeError);
    expect(() => generateTerrain(1, { heightCells: -4 })).toThrow(RangeError);
    expect(() => generateTerrain(1, { widthCells: 12.5 })).toThrow(RangeError);
    expect(() => generateTerrain(1, { cellSizeM: 0 })).toThrow(RangeError);
    expect(() => generateTerrain(1, { cellSizeM: Number.NaN })).toThrow(RangeError);
    expect(() => generateTerrain(1, { cellSizeM: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });
});

describe('generateTerrain: determinism', () => {
  it('gives bit-identical rasters for the same seed', () => {
    const first = defaultTerrain(1337);
    const second = generateTerrain(1337);
    expect(second.elevationM).not.toBe(first.elevationM);
    expect(second.elevationM).toEqual(first.elevationM);
    expect(second.landCover).toEqual(first.landCover);
    expect(second.minElevationM).toBe(first.minElevationM);
    expect(second.maxElevationM).toBe(first.maxElevationM);
    // Bit for bit, not just numerically close.
    const firstBytes = new Uint8Array(first.elevationM.buffer);
    const secondBytes = new Uint8Array(second.elevationM.buffer);
    let differingBytes = 0;
    for (let i = 0; i < firstBytes.length; i += 1) {
      if (firstBytes[i] !== secondBytes[i]) differingBytes += 1;
    }
    expect(differingBytes).toBe(0);
  });

  it('gives different terrain for different seeds, even neighbouring ones', () => {
    const pairs: Array<[number, number]> = [
      [1337, 1338],
      [1, 2],
      [42, 2026],
    ];
    for (const [seedA, seedB] of pairs) {
      const a = seedA === 1338 ? generateTerrain(seedA) : defaultTerrain(seedA);
      const b = seedB === 1338 ? generateTerrain(seedB) : defaultTerrain(seedB);
      let differingElevation = 0;
      let differingCover = 0;
      let absoluteDifferenceM = 0;
      for (let i = 0; i < a.elevationM.length; i += 1) {
        if (a.elevationM[i] !== b.elevationM[i]) differingElevation += 1;
        if (a.landCover[i] !== b.landCover[i]) differingCover += 1;
        absoluteDifferenceM += Math.abs(a.elevationM[i] - b.elevationM[i]);
      }
      expect(differingElevation / a.elevationM.length).toBeGreaterThan(0.9);
      expect(differingCover / a.landCover.length).toBeGreaterThan(0.25);
      expect(absoluteDifferenceM / a.elevationM.length).toBeGreaterThan(30);
    }
  });

  it('does not depend on what was generated before', () => {
    const before = generateTerrain(99, { widthCells: 96, heightCells: 96 });
    generateTerrain(12345, { widthCells: 64, heightCells: 64 });
    generateTerrain(99, { widthCells: 48, heightCells: 48 });
    const after = generateTerrain(99, { widthCells: 96, heightCells: 96 });
    expect(after.elevationM).toEqual(before.elevationM);
    expect(after.landCover).toEqual(before.landCover);
  });
});

describe('generateTerrain: ridges and a valley at the scale of the map', () => {
  it.each(SEEDS)('seed %i: a low corridor crosses the whole map', (seed) => {
    const terrain = defaultTerrain(seed);
    const { elevationM, minElevationM } = terrain;
    // Valley floor: water, banks and floodplain, within 15 m of the water level.
    const floor = findRegions(terrain, (index) => elevationM[index] <= minElevationM + 15);
    const corridor = floor[0];
    expect(corridor.edges.size).toBeGreaterThanOrEqual(2);
    expect(corridor.lengthM).toBeGreaterThan(12000);
    const share = corridor.cells.length / elevationM.length;
    expect(share).toBeGreaterThan(0.05);
    expect(share).toBeLessThan(0.2);
    // A corridor, not a basin: several times longer than wide.
    expect(corridor.lengthM / corridor.widthM).toBeGreaterThan(4);
    // The floor is well below the country around it.
    expect(quantile(elevationM, 0.25) - minElevationM).toBeGreaterThan(90);
    expect(quantile(elevationM, 0.5) - minElevationM).toBeGreaterThan(130);
  });

  it.each(SEEDS)('seed %i: two distinct ridgelines stand 150 m or more above typical ground', (seed) => {
    const terrain = defaultTerrain(seed);
    const { elevationM } = terrain;
    const typicalM = quantile(elevationM, 0.5);

    // High ground: at least 120 m above the median elevation.
    const high = findRegions(terrain, (index) => elevationM[index] >= typicalM + 120).filter(
      (region) => region.cells.length >= 60,
    );
    expect(high.length).toBeGreaterThanOrEqual(2);
    const byLength = [...high].sort((a, b) => b.lengthM - a.lengthM);
    const major = byLength[0];
    const minor = byLength[1];
    // The major ridge: a continuous bar several km long and about a km wide.
    expect(major.lengthM).toBeGreaterThan(4000);
    expect(major.widthM).toBeLessThan(2500);
    expect(major.lengthM / major.widthM).toBeGreaterThan(3);
    // A second, separate ridge of at least 2 km.
    expect(minor.lengthM).toBeGreaterThan(2000);

    // Crest heights: the top 1 % of the map is 150 to 350 m above typical ground,
    // and the summit is 300 m or more above it.
    const crestM = quantile(elevationM, 0.99);
    expect(crestM - typicalM).toBeGreaterThan(150);
    expect(crestM - typicalM).toBeLessThan(350);
    expect(terrain.maxElevationM - typicalM).toBeGreaterThan(300);
    // Yet high ground is rare: ridges are lines on the map, not plateaus.
    expect(quantile(elevationM, 0.9) - typicalM).toBeLessThan(150);
  });

  it.each(SEEDS)('seed %i: the ridge crests are broken by saddles', (seed) => {
    const terrain = defaultTerrain(seed);
    const { elevationM, widthCells } = terrain;
    const cellCount = elevationM.length;
    const typicalM = quantile(elevationM, 0.5);

    // Flood the high ground from the top down (union-find over cells in descending elevation).
    // Two crest sections that both rise to typical + 200 m or more and first join at a pass at
    // least 60 m below the lower of them, yet still 50 m or more above typical ground, are two
    // stretches of one continuous ridge separated by a saddle.
    const order: number[] = [];
    for (let i = 0; i < cellCount; i += 1) {
      if (elevationM[i] >= typicalM + 50) order.push(i);
    }
    order.sort((a, b) => elevationM[b] - elevationM[a]);
    const parent = new Int32Array(cellCount).fill(-1);
    const summitM = new Float32Array(cellCount);
    const rootOf = (cell: number): number => {
      let root = cell;
      while (parent[root] !== root) root = parent[root];
      while (parent[cell] !== root) {
        const next = parent[cell];
        parent[cell] = root;
        cell = next;
      }
      return root;
    };
    let saddles = 0;
    for (const cell of order) {
      parent[cell] = cell;
      summitM[cell] = elevationM[cell];
      const col = cell % widthCells;
      const neighbours = [
        col > 0 ? cell - 1 : -1,
        col < widthCells - 1 ? cell + 1 : -1,
        cell - widthCells,
        cell + widthCells,
      ];
      for (const neighbour of neighbours) {
        if (neighbour < 0 || neighbour >= cellCount || parent[neighbour] < 0) continue;
        const a = rootOf(cell);
        const b = rootOf(neighbour);
        if (a === b) continue;
        const lowerSummitM = Math.min(summitM[a], summitM[b]);
        if (lowerSummitM >= typicalM + 200 && elevationM[cell] <= lowerSummitM - 60) saddles += 1;
        summitM[a] = Math.max(summitM[a], summitM[b]);
        parent[b] = a;
      }
    }
    expect(saddles).toBeGreaterThanOrEqual(1);
  });

  it.each(SEEDS)('seed %i: terrain decides line of sight across the map', (seed) => {
    const terrain = defaultTerrain(seed);
    const widthM = mapWidthM(terrain);
    const heightM = mapHeightM(terrain);
    const random = mulberry32(seed + 77);

    // Random ground-level links of 5 to 10 km (3 m mast to a 2 m target): mostly blocked.
    let links = 0;
    let clearLinks = 0;
    while (links < 300) {
      const fromXM = random() * widthM;
      const fromYM = random() * heightM;
      const toXM = random() * widthM;
      const toYM = random() * heightM;
      const distanceM = Math.hypot(toXM - fromXM, toYM - fromYM);
      if (distanceM < 5000 || distanceM > 10000) continue;
      links += 1;
      if (hasLineOfSight(terrain, fromXM, fromYM, 3, toXM, toYM, 2)) clearLinks += 1;
    }
    expect(clearLinks / links).toBeLessThan(0.4);

    // A mast on the summit sees far more of the map than one on the valley floor.
    const summit = indexOfHighest(terrain);
    const summitXM = cellCenterXM(terrain, summit % terrain.widthCells);
    const summitYM = cellCenterYM(terrain, Math.floor(summit / terrain.widthCells));
    // A floodplain cell near the middle of the map.
    let floorCell = -1;
    let bestCentreDistance = Infinity;
    for (let i = 0; i < terrain.elevationM.length; i += 1) {
      const aboveWaterM = terrain.elevationM[i] - terrain.minElevationM;
      if (aboveWaterM <= 0 || aboveWaterM > 10) continue;
      const centreDistance = Math.hypot(
        (i % terrain.widthCells) - terrain.widthCells / 2,
        Math.floor(i / terrain.widthCells) - terrain.heightCells / 2,
      );
      if (centreDistance < bestCentreDistance) {
        bestCentreDistance = centreDistance;
        floorCell = i;
      }
    }
    expect(floorCell).toBeGreaterThanOrEqual(0);
    const floorXM = cellCenterXM(terrain, floorCell % terrain.widthCells);
    const floorYM = cellCenterYM(terrain, Math.floor(floorCell / terrain.widthCells));

    const targets = 400;
    let seenFromSummit = 0;
    let seenFromFloor = 0;
    for (let k = 0; k < targets; k += 1) {
      const targetXM = random() * widthM;
      const targetYM = random() * heightM;
      if (hasLineOfSight(terrain, summitXM, summitYM, 3, targetXM, targetYM, 2)) seenFromSummit += 1;
      if (hasLineOfSight(terrain, floorXM, floorYM, 3, targetXM, targetYM, 2)) seenFromFloor += 1;
    }
    expect(seenFromSummit / targets).toBeGreaterThan(0.25);
    expect(seenFromSummit).toBeGreaterThan(1.5 * seenFromFloor);
    // Neither sees everything, nor nothing.
    expect(seenFromSummit / targets).toBeLessThan(0.9);
    expect(seenFromFloor).toBeGreaterThan(0);
  });

  it.each(SEEDS)('seed %i: slopes are those of hill country, with steep ridge flanks', (seed) => {
    const terrain = defaultTerrain(seed);
    const slopeDeg = computeSlopeDeg(terrain.elevationM, terrain.widthCells, terrain.heightCells, terrain.cellSizeM);
    let sumDeg = 0;
    let maxDeg = 0;
    let steepCells = 0;
    for (const slope of slopeDeg) {
      sumDeg += slope;
      if (slope > maxDeg) maxDeg = slope;
      if (slope > 20) steepCells += 1;
    }
    const meanDeg = sumDeg / slopeDeg.length;
    expect(meanDeg).toBeGreaterThan(4);
    expect(meanDeg).toBeLessThan(13);
    expect(maxDeg).toBeLessThan(65);
    expect(steepCells / slopeDeg.length).toBeGreaterThan(0.01);
    expect(steepCells / slopeDeg.length).toBeLessThan(0.2);
  });

  it.each(SEEDS)('seed %i: the surface is smooth, without steps, spikes or clipped plateaus', (seed) => {
    const terrain = defaultTerrain(seed);
    const { widthCells, heightCells, elevationM, landCover, minElevationM, maxElevationM } = terrain;
    let largestStepM = 0;
    let flatLandPairs = 0;
    let nearSummitCells = 0;
    for (let row = 0; row < heightCells; row += 1) {
      for (let col = 0; col < widthCells; col += 1) {
        const index = row * widthCells + col;
        const elevation = elevationM[index];
        if (elevation > maxElevationM - 1) nearSummitCells += 1;
        if (col + 1 < widthCells) {
          const stepM = Math.abs(elevationM[index + 1] - elevation);
          if (stepM > largestStepM) largestStepM = stepM;
          if (stepM === 0 && landCover[index] !== LandCover.Water && landCover[index + 1] !== LandCover.Water) {
            flatLandPairs += 1;
          }
        }
        if (row + 1 < heightCells) {
          const stepM = Math.abs(elevationM[index + widthCells] - elevation);
          if (stepM > largestStepM) largestStepM = stepM;
        }
      }
    }
    // No cliff-like steps between neighbouring cells (60 m over 30 m would be a 63 deg wall).
    expect(largestStepM).toBeLessThan(60);
    // Only the water is exactly level; land never repeats a value from cell to cell.
    expect(flatLandPairs).toBeLessThan(50);
    // The summit is a point, not a plateau cut off at the maximum.
    expect(nearSummitCells).toBeLessThan(40);
    expect(minElevationM).toBeLessThan(maxElevationM);
  });
});

describe('generateTerrain: other sizes', () => {
  it('works for a small 64 x 64 map, which is a scale model', () => {
    const terrain = generateTerrain(1337, { widthCells: 64, heightCells: 64 });
    expect(terrain.widthCells).toBe(64);
    expect(terrain.heightCells).toBe(64);
    expect(terrain.cellSizeM).toBe(CELL_SIZE_M);
    expect(terrain.elevationM.length).toBe(4096);
    expect(terrain.landCover.length).toBe(4096);
    expect(terrain.elevationM.every((elevation) => Number.isFinite(elevation))).toBe(true);
    expect(countInvalidCover(terrain.landCover)).toBe(0);

    // The water level is unchanged; heights above it scale with the map extent.
    const scale = (64 * CELL_SIZE_M) / TERRAIN_REFERENCE_EXTENT_M;
    expect(terrain.minElevationM).toBe(TERRAIN_MIN_ELEVATION_M);
    expect(terrain.maxElevationM).toBeCloseTo(
      TERRAIN_MIN_ELEVATION_M + scale * (TERRAIN_MAX_ELEVATION_M - TERRAIN_MIN_ELEVATION_M),
      3,
    );
    // Still a landscape: water in the lowest ground, forest, open land.
    const counts = new Array<number>(LAND_COVER_COUNT).fill(0);
    let waterAboveMinimum = 0;
    for (let i = 0; i < terrain.landCover.length; i += 1) {
      counts[terrain.landCover[i]] += 1;
      if (terrain.landCover[i] === LandCover.Water && terrain.elevationM[i] !== terrain.minElevationM) {
        waterAboveMinimum += 1;
      }
    }
    expect(waterAboveMinimum).toBe(0);
    expect(counts[LandCover.Water]).toBeGreaterThan(0);
    expect(counts[LandCover.DenseForest]).toBeGreaterThan(0);
    expect(counts[LandCover.LightWoodland]).toBeGreaterThan(0);
    expect(counts[LandCover.Open]).toBeGreaterThan(0.25 * 4096);
    // Deterministic too.
    expect(generateTerrain(1337, { widthCells: 64, heightCells: 64 }).elevationM).toEqual(terrain.elevationM);
  });

  it('keeps the slopes of the full-size landscape on a 128 x 128 scale model', () => {
    const model = generateTerrain(1337, { widthCells: 128, heightCells: 128 });
    const meanSlopeDeg = (terrain: Terrain): number => {
      const slope = computeSlopeDeg(terrain.elevationM, terrain.widthCells, terrain.heightCells, terrain.cellSizeM);
      return slope.reduce((sum, value) => sum + value, 0) / slope.length;
    };
    expect(model.maxElevationM).toBeCloseTo(50 + 550 / 4, 3);
    const fullSize = defaultTerrain(1337);
    expect(meanSlopeDeg(model)).toBeGreaterThan(0.6 * meanSlopeDeg(fullSize));
    expect(meanSlopeDeg(model)).toBeLessThan(1.2 * meanSlopeDeg(fullSize));
  });

  it('gives the same landscape at a coarser cell size over the same extent', () => {
    const fine = defaultTerrain(1337);
    const coarse = generateTerrain(1337, { widthCells: 128, heightCells: 128, cellSizeM: 120 });
    expect(coarse.minElevationM).toBe(TERRAIN_MIN_ELEVATION_M);
    // The coarse summit is the same summit, sampled where the coarse grid happens to fall.
    expect(coarse.maxElevationM).toBe(TERRAIN_MAX_ELEVATION_M);

    // Compare each coarse cell with the fine terrain at the same world position.
    let absoluteDifferenceM = 0;
    let sameWater = 0;
    for (let row = 0; row < 128; row += 1) {
      for (let col = 0; col < 128; col += 1) {
        const index = row * 128 + col;
        const xM = cellCenterXM(coarse, col);
        const yM = cellCenterYM(coarse, row);
        absoluteDifferenceM += Math.abs(coarse.elevationM[index] - sampleElevationM(fine, xM, yM));
        const fineCover = fine.landCover[Math.floor(yM / fine.cellSizeM) * fine.widthCells + Math.floor(xM / fine.cellSizeM)];
        if ((coarse.landCover[index] === LandCover.Water) === (fineCover === LandCover.Water)) sameWater += 1;
      }
    }
    // Within a few metres on average on a 550 m range (the vertical rescale differs slightly
    // because each grid has its own highest sample).
    expect(absoluteDifferenceM / (128 * 128)).toBeLessThan(8);
    expect(sameWater / (128 * 128)).toBeGreaterThan(0.97);

    // The class mix is that of the full-resolution map.
    const fractions = (terrain: Terrain): number[] => {
      const counts = new Array<number>(LAND_COVER_COUNT).fill(0);
      for (const cover of terrain.landCover) counts[cover] += 1;
      return counts.map((count) => count / terrain.landCover.length);
    };
    const fineMix = fractions(fine);
    const coarseMix = fractions(coarse);
    for (let cover = 0; cover < LAND_COVER_COUNT; cover += 1) {
      expect(Math.abs(coarseMix[cover] - fineMix[cover])).toBeLessThan(0.04);
    }
  });

  it('handles non-square, tiny and large grids', () => {
    for (const [widthCells, heightCells] of [
      [96, 40],
      [40, 96],
      [16, 16],
      [1, 1],
      [1, 7],
      [640, 520],
    ]) {
      const terrain = generateTerrain(5, { widthCells, heightCells });
      expect(terrain.elevationM.length).toBe(widthCells * heightCells);
      expect(terrain.landCover.length).toBe(widthCells * heightCells);
      expect(terrain.minElevationM).toBe(TERRAIN_MIN_ELEVATION_M);
      expect(terrain.maxElevationM).toBeLessThanOrEqual(TERRAIN_MAX_ELEVATION_M);
      expect(terrain.maxElevationM).toBeGreaterThanOrEqual(terrain.minElevationM);
      let outOfRange = 0;
      for (const elevation of terrain.elevationM) {
        // NaN fails both comparisons and is counted too.
        if (!(elevation >= terrain.minElevationM && elevation <= terrain.maxElevationM)) outOfRange += 1;
      }
      expect(outOfRange).toBe(0);
      expect(countInvalidCover(terrain.landCover)).toBe(0);
    }
    // A map larger than the reference extent keeps the full 50 to 600 m range.
    expect(generateTerrain(5, { widthCells: 640, heightCells: 520 }).maxElevationM).toBe(TERRAIN_MAX_ELEVATION_M);
  });
});

describe('generateTerrain: performance', () => {
  it('generates the default 512 x 512 map in well under 500 ms', () => {
    let bestMs = Infinity;
    for (let run = 0; run < 3; run += 1) {
      const startMs = performance.now();
      generateTerrain(1000 + run);
      bestMs = Math.min(bestMs, performance.now() - startMs);
    }
    expect(bestMs).toBeLessThan(500);
  });
});
