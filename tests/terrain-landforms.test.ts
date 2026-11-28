import { describe, expect, it } from 'vitest';
import { LAND_COVER_COUNT, LandCover } from '../src/data/types';
import type { Terrain } from '../src/data/types';
import { TERRAIN_MAX_ELEVATION_M, TERRAIN_MIN_ELEVATION_M, generateTerrain } from '../src/terrain/generate';
import { computeSlopeDeg } from '../src/terrain/landcover';
import {
  ARCHETYPE_NAMES,
  BIOME_MIX,
  BIOME_NAMES,
  TERRAIN_ARCHETYPES,
  TERRAIN_BIOMES,
  archetypeOfSeed,
  biomeOfSeed,
} from '../src/terrain/landforms';
import type { TerrainArchetype, TerrainBiome } from '../src/terrain/landforms';

const cache = new Map<string, Terrain>();
function terrainOf(seed: number, archetype: TerrainArchetype, biome: TerrainBiome = 'temperate'): Terrain {
  const key = `${seed}/${archetype}/${biome}`;
  let terrain = cache.get(key);
  if (!terrain) {
    terrain = generateTerrain(seed, { archetype, biome });
    cache.set(key, terrain);
  }
  return terrain;
}

function coverShares(terrain: Terrain): number[] {
  const counts = new Array<number>(LAND_COVER_COUNT).fill(0);
  for (const cover of terrain.landCover) counts[cover] += 1;
  return counts.map((count) => count / terrain.landCover.length);
}

function quantile(values: Float32Array, fraction: number): number {
  const sorted = Float32Array.from(values).sort();
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
}

/** Size (cells) of the largest 4-connected water body. */
function largestWaterBodyCells(terrain: Terrain): number {
  const { widthCells, heightCells, landCover } = terrain;
  const seen = new Uint8Array(landCover.length);
  const stack: number[] = [];
  let largest = 0;
  for (let start = 0; start < landCover.length; start += 1) {
    if (seen[start] === 1 || landCover[start] !== LandCover.Water) continue;
    let size = 0;
    seen[start] = 1;
    stack.push(start);
    while (stack.length > 0) {
      const index = stack.pop() as number;
      size += 1;
      const col = index % widthCells;
      const row = (index - col) / widthCells;
      const neighbours = [
        col > 0 ? index - 1 : -1,
        col < widthCells - 1 ? index + 1 : -1,
        row > 0 ? index - widthCells : -1,
        row < heightCells - 1 ? index + widthCells : -1,
      ];
      for (const next of neighbours) {
        if (next >= 0 && seen[next] === 0 && landCover[next] === LandCover.Water) {
          seen[next] = 1;
          stack.push(next);
        }
      }
    }
    if (size > largest) largest = size;
  }
  return largest;
}

/** Share of the map's edge cells that are water. */
function waterShareOfEdge(terrain: Terrain): number {
  const { widthCells, heightCells, landCover } = terrain;
  let edge = 0;
  let water = 0;
  for (let row = 0; row < heightCells; row += 1) {
    for (let col = 0; col < widthCells; col += 1) {
      if (row !== 0 && col !== 0 && row !== heightCells - 1 && col !== widthCells - 1) continue;
      edge += 1;
      if (landCover[row * widthCells + col] === LandCover.Water) water += 1;
    }
  }
  return water / edge;
}

const SEEDS = [3, 11, 77];

describe('landform and biome of a seed', () => {
  it('the default scenario seed keeps the temperate river valley its mission was laid out on', () => {
    expect(archetypeOfSeed(1337)).toBe('riverValley');
    expect(biomeOfSeed(1337)).toBe('temperate');
    const terrain = generateTerrain(1337, { widthCells: 64, heightCells: 64 });
    expect(terrain.archetype).toBe('riverValley');
    expect(terrain.biome).toBe('temperate');
  });

  it('is a pure function of the unsigned seed', () => {
    expect(archetypeOfSeed(-1)).toBe(archetypeOfSeed(4294967295));
    expect(biomeOfSeed(-1)).toBe(biomeOfSeed(4294967295));
    expect(archetypeOfSeed(12)).toBe(archetypeOfSeed(12));
  });

  it('spreads small seeds over every landform and every biome', () => {
    const archetypes = new Set<string>();
    const biomes = new Set<string>();
    const pairs = new Set<string>();
    for (let seed = 1; seed <= 60; seed += 1) {
      archetypes.add(archetypeOfSeed(seed));
      biomes.add(biomeOfSeed(seed));
      pairs.add(`${archetypeOfSeed(seed)}/${biomeOfSeed(seed)}`);
    }
    expect(archetypes.size).toBe(TERRAIN_ARCHETYPES.length);
    expect(biomes.size).toBe(TERRAIN_BIOMES.length);
    // Landform and biome are chosen independently, so many combinations turn up.
    expect(pairs.size).toBeGreaterThanOrEqual(15);
    // No landform dominates: the commonest takes well under half of the seeds.
    for (const archetype of TERRAIN_ARCHETYPES) {
      let count = 0;
      for (let seed = 1; seed <= 600; seed += 1) if (archetypeOfSeed(seed) === archetype) count += 1;
      expect(count).toBeGreaterThan(60);
      expect(count).toBeLessThan(140);
    }
  });

  it('every landform and biome has a display name and a land-cover mix', () => {
    for (const archetype of TERRAIN_ARCHETYPES) expect(ARCHETYPE_NAMES[archetype].length).toBeGreaterThan(0);
    for (const biome of TERRAIN_BIOMES) {
      expect(BIOME_NAMES[biome].length).toBeGreaterThan(0);
      expect(BIOME_MIX[biome].forestScale).toBeGreaterThan(0);
    }
    expect(BIOME_MIX.temperate).toEqual({ forestScale: 1, woodlandScale: 1, builtScale: 1 });
  });

  it('generateTerrain reports the landform and biome it built, and honours overrides', () => {
    const small = { widthCells: 48, heightCells: 48 };
    for (let seed = 1; seed <= 12; seed += 1) {
      const terrain = generateTerrain(seed, small);
      expect(terrain.archetype).toBe(archetypeOfSeed(seed));
      expect(terrain.biome).toBe(biomeOfSeed(seed));
    }
    const forced = generateTerrain(1337, { ...small, archetype: 'coast', biome: 'steppe' });
    expect(forced.archetype).toBe('coast');
    expect(forced.biome).toBe('steppe');
  });
});

describe.each(TERRAIN_ARCHETYPES.filter((archetype) => archetype !== 'riverValley'))('landform %s', (archetype) => {
  it.each(SEEDS)('seed %i: full elevation range, flat water at the minimum, valid cover', (seed) => {
    const terrain = terrainOf(seed, archetype);
    expect(terrain.minElevationM).toBe(TERRAIN_MIN_ELEVATION_M);
    expect(terrain.maxElevationM).toBe(TERRAIN_MAX_ELEVATION_M);
    let invalid = 0;
    let waterNotAtMinimum = 0;
    let dryAtMinimum = 0;
    for (let i = 0; i < terrain.elevationM.length; i += 1) {
      const elevation = terrain.elevationM[i];
      if (!(elevation >= TERRAIN_MIN_ELEVATION_M && elevation <= TERRAIN_MAX_ELEVATION_M)) invalid += 1;
      if (terrain.landCover[i] >= LAND_COVER_COUNT) invalid += 1;
      const isWater = terrain.landCover[i] === LandCover.Water;
      if (isWater && elevation !== TERRAIN_MIN_ELEVATION_M) waterNotAtMinimum += 1;
      if (!isWater && elevation <= TERRAIN_MIN_ELEVATION_M) dryAtMinimum += 1;
    }
    expect(invalid).toBe(0);
    expect(waterNotAtMinimum).toBe(0);
    expect(dryAtMinimum).toBe(0);
  });

  it.each(SEEDS)('seed %i: some water, mostly land, every class present', (seed) => {
    const shares = coverShares(terrainOf(seed, archetype));
    expect(shares[LandCover.Water]).toBeGreaterThan(0.015);
    expect(shares[LandCover.Water]).toBeLessThan(0.25);
    for (const share of shares) expect(share).toBeGreaterThan(0);
  });

  it('is deterministic, and different seeds give different maps', () => {
    const small = { widthCells: 96, heightCells: 96, archetype };
    const first = generateTerrain(21, small);
    const again = generateTerrain(21, small);
    expect(again.elevationM).toEqual(first.elevationM);
    expect(again.landCover).toEqual(first.landCover);
    const other = generateTerrain(22, small);
    let differing = 0;
    for (let i = 0; i < first.elevationM.length; i += 1) {
      if (Math.abs(first.elevationM[i] - other.elevationM[i]) > 5) differing += 1;
    }
    expect(differing / first.elevationM.length).toBeGreaterThan(0.5);
  });

  it('the surface has no cliffs steeper than the river valley tolerates', () => {
    const terrain = terrainOf(SEEDS[0], archetype);
    const slopeDeg = computeSlopeDeg(terrain.elevationM, terrain.widthCells, terrain.heightCells, terrain.cellSizeM);
    expect(quantile(slopeDeg, 1)).toBeLessThan(65);
  });
});

describe('the landforms are different kinds of country', () => {
  it.each(SEEDS)('seed %i: the coast has open sea along the map edge; the lake basin and the plains do not', (seed) => {
    expect(waterShareOfEdge(terrainOf(seed, 'coast'))).toBeGreaterThan(0.1);
    expect(waterShareOfEdge(terrainOf(seed, 'lakeBasin'))).toBeLessThan(0.05);
    const coast = terrainOf(seed, 'coast');
    // The sea is one body holding nearly all the water.
    expect(largestWaterBodyCells(coast) / (coverShares(coast)[LandCover.Water] * coast.landCover.length)).toBeGreaterThan(0.8);
  });

  it.each(SEEDS)('seed %i: the lake basin holds one large lake', (seed) => {
    const terrain = terrainOf(seed, 'lakeBasin');
    expect(largestWaterBodyCells(terrain) / terrain.landCover.length).toBeGreaterThan(0.05);
  });

  it.each(SEEDS)('seed %i: plains are mostly flat and low, highlands are steep and high', (seed) => {
    const plains = terrainOf(seed, 'plains');
    const highlands = terrainOf(seed, 'highlands');
    const slopeOf = (terrain: Terrain): Float32Array =>
      computeSlopeDeg(terrain.elevationM, terrain.widthCells, terrain.heightCells, terrain.cellSizeM);
    expect(quantile(slopeOf(plains), 0.5)).toBeLessThan(4);
    expect(quantile(slopeOf(highlands), 0.5)).toBeGreaterThan(6);
    // On the plains most ground lies far below the few hilltops; in the highlands it does not.
    expect(quantile(plains.elevationM, 0.5)).toBeLessThan(250);
    expect(quantile(highlands.elevationM, 0.5)).toBeGreaterThan(quantile(plains.elevationM, 0.5) + 40);
    // The isolated hills still stand well clear of the plain.
    expect(plains.maxElevationM - quantile(plains.elevationM, 0.5)).toBeGreaterThan(300);
  });

  it.each(SEEDS)('seed %i: the escarpment splits the map into a lowland and a plateau', (seed) => {
    const terrain = terrainOf(seed, 'escarpment');
    // Two populations of ground with little in between: the middle fifth of the elevation
    // range holds far fewer cells than a uniform spread would put there.
    const low = quantile(terrain.elevationM, 0.1);
    const high = quantile(terrain.elevationM, 0.9);
    expect(high - low).toBeGreaterThan(250);
    let middle = 0;
    const from = low + 0.4 * (high - low);
    const to = low + 0.6 * (high - low);
    for (const elevation of terrain.elevationM) if (elevation > from && elevation < to) middle += 1;
    expect(middle / terrain.elevationM.length).toBeLessThan(0.08);
  });
});

describe('biomes', () => {
  it.each(TERRAIN_ARCHETYPES)('%s: boreal is the most wooded, steppe the least, farmland the most built-up', (archetype) => {
    const wooded = (biome: TerrainBiome): number => {
      const shares = coverShares(terrainOf(11, archetype, biome));
      return shares[LandCover.DenseForest] + shares[LandCover.LightWoodland];
    };
    const built = (biome: TerrainBiome): number => coverShares(terrainOf(11, archetype, biome))[LandCover.BuiltUp];
    expect(wooded('boreal')).toBeGreaterThan(wooded('temperate') + 0.08);
    expect(wooded('temperate')).toBeGreaterThan(wooded('farmland') + 0.05);
    expect(wooded('farmland')).toBeGreaterThan(wooded('steppe'));
    expect(wooded('steppe')).toBeLessThan(0.2);
    expect(built('farmland')).toBeGreaterThan(built('temperate'));
    expect(built('temperate')).toBeGreaterThan(built('boreal'));
  });

  it('the biome changes the land cover, not the ground (bar a few shoreline cells)', () => {
    const temperate = terrainOf(11, 'coast', 'temperate');
    const boreal = terrainOf(11, 'coast', 'boreal');
    // The shoreline follows the final water mask, which the land-cover sieve may move by a cell.
    let differing = 0;
    for (let i = 0; i < temperate.elevationM.length; i += 1) {
      if (boreal.elevationM[i] !== temperate.elevationM[i]) differing += 1;
    }
    expect(differing / temperate.elevationM.length).toBeLessThan(0.0005);
    expect(boreal.landCover).not.toEqual(temperate.landCover);
    // The river valley's ground does not depend on the biome at all.
    expect(terrainOf(11, 'riverValley', 'boreal').elevationM).toEqual(terrainOf(11, 'riverValley', 'temperate').elevationM);
  });
});
