/**
 * Small deterministic builders for RF unit tests: synthetic terrains (flat, ridges
 * across the path, forest blocks, rolling hills), the spec's vegetation table,
 * stations, hand-made path profiles and a seeded PRNG.
 *
 * Nothing here depends on the procedural terrain generator or on public/data.
 */
import { LandCover } from '../../src/data/types';
import type { AntennaSpec, PathProfile, Station, Terrain, VegetationTable } from '../../src/data/types';

export const TEST_CELL_SIZE_M = 30;

/** World coordinate (m) of the centre of a cell index. */
export function cellCenterM(cell: number, cellSizeM: number = TEST_CELL_SIZE_M): number {
  return (cell + 0.5) * cellSizeM;
}

/** Build a terrain from per-cell functions of (col, row). min / max are filled from the stored values. */
export function makeTerrain(
  widthCells: number,
  heightCells: number,
  elevationAtCellM: (col: number, row: number) => number,
  landCoverAtCell: (col: number, row: number) => number = () => LandCover.Open,
  cellSizeM: number = TEST_CELL_SIZE_M,
): Terrain {
  const elevationM = new Float32Array(widthCells * heightCells);
  const landCover = new Uint8Array(widthCells * heightCells);
  let minElevationM = Infinity;
  let maxElevationM = -Infinity;
  for (let row = 0; row < heightCells; row += 1) {
    for (let col = 0; col < widthCells; col += 1) {
      const index = row * widthCells + col;
      elevationM[index] = elevationAtCellM(col, row);
      landCover[index] = landCoverAtCell(col, row);
      const storedElevationM = elevationM[index];
      if (storedElevationM < minElevationM) minElevationM = storedElevationM;
      if (storedElevationM > maxElevationM) maxElevationM = storedElevationM;
    }
  }
  return {
    seed: 0,
    widthCells,
    heightCells,
    cellSizeM,
    elevationM,
    landCover,
    minElevationM,
    maxElevationM,
  };
}

/** Flat, open terrain at a constant elevation. */
export function flatTerrain(
  widthCells: number,
  heightCells: number,
  elevationM: number = 0,
  cellSizeM: number = TEST_CELL_SIZE_M,
): Terrain {
  return makeTerrain(widthCells, heightCells, () => elevationM, () => LandCover.Open, cellSizeM);
}

export interface RidgeSpec {
  /** Column of the ridge crest. */
  col: number;
  /** Height added at the crest (m). */
  heightM: number;
  /**
   * Triangular cross-section: full height at `col`, falling linearly to zero
   * `halfWidthCells` columns away. Default 1 = a single raised column (knife edge).
   */
  halfWidthCells?: number;
}

/**
 * Copy of a terrain with north-south ridges added. Each ridge spans every row, so
 * it crosses any west-east path. Land cover is copied unchanged.
 */
export function withRidges(terrain: Terrain, ridges: readonly RidgeSpec[]): Terrain {
  return makeTerrain(
    terrain.widthCells,
    terrain.heightCells,
    (col, row) => {
      let elevationM = terrain.elevationM[row * terrain.widthCells + col];
      for (const ridge of ridges) {
        const halfWidthCells = ridge.halfWidthCells ?? 1;
        const falloff = 1 - Math.abs(col - ridge.col) / halfWidthCells;
        if (falloff > 0) elevationM += ridge.heightM * falloff;
      }
      return elevationM;
    },
    (col, row) => terrain.landCover[row * terrain.widthCells + col],
    terrain.cellSizeM,
  );
}

export interface LandCoverBlock {
  /** Inclusive cell range. */
  col0: number;
  col1: number;
  row0: number;
  row1: number;
  landCover: number;
}

/** Copy of a terrain with a rectangular block of cells set to a land-cover class (e.g. a forest). */
export function withLandCoverBlock(terrain: Terrain, block: LandCoverBlock): Terrain {
  return makeTerrain(
    terrain.widthCells,
    terrain.heightCells,
    (col, row) => terrain.elevationM[row * terrain.widthCells + col],
    (col, row) =>
      col >= block.col0 && col <= block.col1 && row >= block.row0 && row <= block.row1
        ? block.landCover
        : terrain.landCover[row * terrain.widthCells + col],
    terrain.cellSizeM,
  );
}

/**
 * Deterministic rolling terrain (sum of sinusoids, roughly 50 to 560 m) with
 * patches of light woodland and dense forest and water in the lowest ground.
 * Used for property tests and performance measurements.
 */
export function rollingTerrain(
  widthCells: number = 512,
  heightCells: number = 512,
  cellSizeM: number = TEST_CELL_SIZE_M,
): Terrain {
  const elevationAtM = (xM: number, yM: number): number =>
    300 +
    120 * Math.sin(xM / 1400 + 0.3) * Math.cos(yM / 1100 - 0.7) +
    80 * Math.sin((xM + yM) / 600) +
    40 * Math.cos((xM - 2 * yM) / 350 + 1) +
    15 * Math.sin(xM / 97) * Math.sin(yM / 113);
  return makeTerrain(
    widthCells,
    heightCells,
    (col, row) => elevationAtM(cellCenterM(col, cellSizeM), cellCenterM(row, cellSizeM)),
    (col, row) => {
      const xM = cellCenterM(col, cellSizeM);
      const yM = cellCenterM(row, cellSizeM);
      if (elevationAtM(xM, yM) < 150) return LandCover.Water;
      const cover = Math.sin(xM / 800 + 1.3) * Math.cos(yM / 900 + 0.4) + 0.3 * Math.sin((xM - yM) / 210);
      if (cover > 0.55) return LandCover.DenseForest;
      if (cover > 0.2) return LandCover.LightWoodland;
      if (cover < -1.1) return LandCover.BuiltUp;
      return LandCover.Open;
    },
    cellSizeM,
  );
}

/** The spec's starting vegetation table (game-tuned, not authoritative), canopy height 15 m. */
export function specVegetationTable(): VegetationTable {
  return {
    note: 'game-tuned, not authoritative',
    canopyHeightM: 15,
    classes: [
      {
        landCover: LandCover.LightWoodland,
        name: 'light woodland',
        bands: [
          { freqMinMhz: 30, freqMaxMhz: 88, gammaDbPerM: 0.02, aMaxDb: 10 },
          { freqMinMhz: 225, freqMaxMhz: 400, gammaDbPerM: 0.06, aMaxDb: 18 },
          { freqMinMhz: 1000, freqMaxMhz: 3000, gammaDbPerM: 0.15, aMaxDb: 30 },
        ],
      },
      {
        landCover: LandCover.DenseForest,
        name: 'dense forest',
        bands: [
          { freqMinMhz: 30, freqMaxMhz: 88, gammaDbPerM: 0.05, aMaxDb: 15 },
          { freqMinMhz: 225, freqMaxMhz: 400, gammaDbPerM: 0.12, aMaxDb: 28 },
          { freqMinMhz: 1000, freqMaxMhz: 3000, gammaDbPerM: 0.3, aMaxDb: 40 },
        ],
      },
    ],
  };
}

export const OMNI_0_DBI: AntennaSpec = { kind: 'omni', gainDbi: 0 };

/** A transmitting station (omni by default). */
export function txStation(
  xM: number,
  yM: number,
  antennaHeightM: number,
  overrides: Partial<Station> = {},
): Station {
  return { xM, yM, antennaHeightM, antenna: OMNI_0_DBI, txPowerDbm: 37, ...overrides };
}

/** A receiving station (omni, NF 8 dB, SNR_req 10 dB by default). */
export function rxStation(
  xM: number,
  yM: number,
  antennaHeightM: number,
  overrides: Partial<Station> = {},
): Station {
  return {
    xM,
    yM,
    antennaHeightM,
    antenna: OMNI_0_DBI,
    noiseFigureDb: 8,
    snrReqDb: 10,
    ...overrides,
  };
}

export interface ManualProfileSpec {
  /** Distance of each sample from the TX (m): starts at 0, strictly increasing. */
  distM: readonly number[];
  /** Ground elevation at each sample (m). */
  groundElevM: readonly number[];
  txAntennaHeightM: number;
  rxAntennaHeightM: number;
  /** Land cover per sample. Default: open everywhere. */
  landCover?: readonly number[];
  /** Effective-earth-radius factor. Default Infinity = flat earth (zero bulge). */
  kFactor?: number;
}

/**
 * Hand-made path profile, independent of the terrain sampler and of the library's
 * own profile builder (earth bulge is computed here as d1 * d2 / (2 k R)).
 * `stepM` is the mean spacing, so use evenly spaced samples when it matters.
 */
export function manualProfile(spec: ManualProfileSpec): PathProfile {
  const count = spec.distM.length;
  const lastIndex = count - 1;
  const totalDistM = spec.distM[lastIndex];
  const kFactor = spec.kFactor ?? Infinity;
  const txAntennaElevM = spec.groundElevM[0] + spec.txAntennaHeightM;
  const rxAntennaElevM = spec.groundElevM[lastIndex] + spec.rxAntennaHeightM;
  const profile: PathProfile = {
    count,
    totalDistM,
    stepM: totalDistM / lastIndex,
    txAntennaElevM,
    rxAntennaElevM,
    distM: new Float64Array(count),
    groundElevM: new Float64Array(count),
    bulgeM: new Float64Array(count),
    rayElevM: new Float64Array(count),
    landCover: new Uint8Array(count),
  };
  for (let i = 0; i < count; i += 1) {
    const d1M = spec.distM[i];
    profile.distM[i] = d1M;
    profile.groundElevM[i] = spec.groundElevM[i];
    profile.bulgeM[i] = (d1M * (totalDistM - d1M)) / (2 * kFactor * 6_371_000);
    profile.rayElevM[i] = txAntennaElevM + ((rxAntennaElevM - txAntennaElevM) * d1M) / totalDistM;
    profile.landCover[i] = spec.landCover ? spec.landCover[i] : LandCover.Open;
  }
  return profile;
}

/** Evenly spaced distances 0, step, 2 * step, ... (count values). */
export function evenDistancesM(count: number, stepM: number): number[] {
  const distM: number[] = [];
  for (let i = 0; i < count; i += 1) distM.push(i * stepM);
  return distM;
}

/** Seeded PRNG (mulberry32) for reproducible randomized tests. Returns values in [0, 1). */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
