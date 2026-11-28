import { describe, expect, it } from 'vitest';
import { LandCover } from '../src/data/types';
import type { Station, Terrain, VegetationTable } from '../src/data/types';
import { buildPathProfile } from '../src/rf/profile';
import {
  CANOPY_HEIGHT_TOLERANCE_M,
  mixedVegetationLossDb,
  vegetationAlongProfile,
  vegetationLossDb,
  vegetationParams,
  vegetationSampleMask,
} from '../src/rf/vegetation';
import {
  OMNI_0_DBI,
  cellCenterM,
  evenDistancesM,
  flatTerrain,
  makeTerrain,
  manualProfile,
  specVegetationTable,
  withLandCoverBlock,
} from './helpers/syntheticTerrain';

const TABLE = specVegetationTable();
const LIGHT = LandCover.LightWoodland;
const DENSE = LandCover.DenseForest;

function station(xM: number, yM: number, antennaHeightM: number): Station {
  return { xM, yM, antennaHeightM, antenna: OMNI_0_DBI };
}

/** Flat 200 x 6 terrain at 50 m with one block of land cover across every row. */
function terrainWithBlock(col0: number, col1: number, landCover: number): Terrain {
  return withLandCoverBlock(flatTerrain(200, 6, 50), { col0, col1, row0: 0, row1: 5, landCover });
}

/** West-east path along row 3 between two cell centres; flat earth so heights are exact. */
function rowProfile(terrain: Terrain, txCol: number, rxCol: number, txHeightM: number, rxHeightM: number) {
  return buildPathProfile(
    station(cellCenterM(txCol), cellCenterM(3), txHeightM),
    station(cellCenterM(rxCol), cellCenterM(3), rxHeightM),
    terrain,
    Infinity,
  );
}

describe('vegetationLossDb (ITU-R P.833 exponential model)', () => {
  it('[spec] Vegetation: zero foliage distance gives 0 dB', () => {
    expect(vegetationLossDb(0, 0.06, 18)).toBe(0);
    expect(vegetationLossDb(0, 0.3, 40)).toBe(0);
  });

  it('[spec] Vegetation: loss approaches A_max as distance grows', () => {
    const gammaDbPerM = 0.12;
    const aMaxDb = 28;
    let previousDb = 0;
    for (const distM of [10, 50, 100, 300, 1000, 3000, 10_000]) {
      const lossDb = vegetationLossDb(distM, gammaDbPerM, aMaxDb);
      expect(lossDb).toBeGreaterThan(previousDb); // keeps growing ...
      expect(lossDb).toBeLessThanOrEqual(aMaxDb); // ... but never beyond A_max
      previousDb = lossDb;
    }
    expect(aMaxDb - vegetationLossDb(1000, gammaDbPerM, aMaxDb)).toBeLessThan(0.5);
    expect(aMaxDb - vegetationLossDb(3000, gammaDbPerM, aMaxDb)).toBeLessThan(1e-3);
    expect(vegetationLossDb(1e7, gammaDbPerM, aMaxDb)).toBeCloseTo(aMaxDb, 9);
  });

  it('is exactly A_max * (1 - exp(-d * gamma / A_max))', () => {
    expect(vegetationLossDb(100, 0.06, 18)).toBeCloseTo(5.102436409671793, 10);
    expect(vegetationLossDb(150, 0.3, 40)).toBeCloseTo(27.01390130566601, 10);
    expect(vegetationLossDb(37, 0.02, 10)).toBeCloseTo(10 * (1 - Math.exp((-37 * 0.02) / 10)), 12);
  });

  it('grows as gamma * d for short paths', () => {
    expect(vegetationLossDb(1, 0.15, 30)).toBeCloseTo(0.15, 2);
    expect(vegetationLossDb(0.01, 0.3, 40) / 0.01).toBeCloseTo(0.3, 4);
  });

  it('returns 0 for degenerate inputs instead of NaN', () => {
    expect(vegetationLossDb(-5, 0.1, 20)).toBe(0);
    expect(vegetationLossDb(100, 0.1, 0)).toBe(0);
    expect(vegetationLossDb(0, 0, 0)).toBe(0);
  });
});

describe('mixedVegetationLossDb (path crossing both classes)', () => {
  it('reduces exactly to the single-class formula when only one class is present', () => {
    expect(mixedVegetationLossDb(240, 0.06, 18, 0, 0.12, 28)).toBe(vegetationLossDb(240, 0.06, 18));
    expect(mixedVegetationLossDb(0, 0.06, 18, 75, 0.12, 28)).toBe(vegetationLossDb(75, 0.12, 28));
  });

  it('gives exactly 0 dB for zero vegetation distance', () => {
    expect(mixedVegetationLossDb(0, 0.06, 18, 0, 0.12, 28)).toBe(0);
  });

  it('cascades the two classes: the smaller A_max first, the larger continuing from it', () => {
    // 120 m light + 90 m dense at 300 MHz:
    //   A_1  = 18 * (1 - exp(-0.06 * 120 / 18))            = 5.9342 dB
    //   loss = 28 - (28 - A_1) * exp(-0.12 * 90 / 28)      = 12.9961 dB
    const firstStageDb = 18 * (1 - Math.exp(-(0.06 * 120) / 18));
    const expectedDb = 28 - (28 - firstStageDb) * Math.exp(-(0.12 * 90) / 28);
    expect(firstStageDb).toBeCloseTo(5.9342, 3);
    expect(expectedDb).toBeCloseTo(12.9961, 3);
    expect(mixedVegetationLossDb(120, 0.06, 18, 90, 0.12, 28)).toBeCloseTo(expectedDb, 12);
  });

  it('is never below either class on its own and never above the larger A_max', () => {
    for (const lightM of [1, 30, 200, 1500, 50_000]) {
      for (const denseM of [1, 30, 200, 1500, 50_000]) {
        const mixedDb = mixedVegetationLossDb(lightM, 0.06, 18, denseM, 0.12, 28);
        expect(mixedDb).toBeGreaterThanOrEqual(vegetationLossDb(lightM, 0.06, 18));
        expect(mixedDb).toBeGreaterThanOrEqual(vegetationLossDb(denseM, 0.12, 28));
        expect(mixedDb).toBeLessThanOrEqual(28);
      }
    }
    // a long mixed path saturates at the larger A_max
    expect(mixedVegetationLossDb(30_000, 0.06, 18, 10_000, 0.12, 28)).toBeCloseTo(28, 6);
  });

  it('never decreases when either distance grows', () => {
    const distancesM = [0, 5, 30, 90, 250, 700, 2000, 6000, 20_000];
    for (let i = 0; i < distancesM.length; i += 1) {
      for (let j = 0; j < distancesM.length; j += 1) {
        const hereDb = mixedVegetationLossDb(distancesM[i], 0.06, 18, distancesM[j], 0.12, 28);
        if (i + 1 < distancesM.length) {
          const moreLightDb = mixedVegetationLossDb(distancesM[i + 1], 0.06, 18, distancesM[j], 0.12, 28);
          expect(moreLightDb).toBeGreaterThanOrEqual(hereDb);
        }
        if (j + 1 < distancesM.length) {
          const moreDenseDb = mixedVegetationLossDb(distancesM[i], 0.06, 18, distancesM[j + 1], 0.12, 28);
          expect(moreDenseDb).toBeGreaterThanOrEqual(hereDb);
        }
      }
    }
    // strictly growing while the path is far from saturation
    const baseDb = mixedVegetationLossDb(100, 0.06, 18, 100, 0.12, 28);
    expect(mixedVegetationLossDb(130, 0.06, 18, 100, 0.12, 28)).toBeGreaterThan(baseDb);
    expect(mixedVegetationLossDb(100, 0.06, 18, 130, 0.12, 28)).toBeGreaterThan(baseDb);
  });

  it('light woodland added to a saturated dense-forest path does not lower the total', () => {
    const denseOnlyDb = mixedVegetationLossDb(0, 0.06, 18, 5000, 0.12, 28);
    const withLightDb = mixedVegetationLossDb(5000, 0.06, 18, 5000, 0.12, 28);
    expect(denseOnlyDb).toBeCloseTo(28, 6);
    expect(withLightDb).toBeCloseTo(28, 6);
    expect(withLightDb).toBeGreaterThanOrEqual(denseOnlyDb);
  });

  it('orders the stages by A_max, whichever argument pair carries the larger one', () => {
    // Same two vegetation types handed over in the opposite argument slots.
    const asGivenDb = mixedVegetationLossDb(120, 0.06, 18, 90, 0.12, 28);
    const swappedDb = mixedVegetationLossDb(90, 0.12, 28, 120, 0.06, 18);
    expect(swappedDb).toBeCloseTo(asGivenDb, 12);
    // Equal A_max: the cascade is the single formula on the summed short-path loss.
    const equalDb = mixedVegetationLossDb(120, 0.06, 20, 90, 0.12, 20);
    expect(equalDb).toBeCloseTo(20 * (1 - Math.exp(-(0.06 * 120 + 0.12 * 90) / 20)), 12);
  });
});

describe('vegetationParams (table lookup, log-frequency interpolation)', () => {
  it('returns the band values unchanged inside a band, edges included', () => {
    expect(vegetationParams(TABLE, LIGHT, 60)).toEqual({ gammaDbPerM: 0.02, aMaxDb: 10 });
    expect(vegetationParams(TABLE, LIGHT, 300)).toEqual({ gammaDbPerM: 0.06, aMaxDb: 18 });
    expect(vegetationParams(TABLE, LIGHT, 2000)).toEqual({ gammaDbPerM: 0.15, aMaxDb: 30 });
    expect(vegetationParams(TABLE, DENSE, 60)).toEqual({ gammaDbPerM: 0.05, aMaxDb: 15 });
    expect(vegetationParams(TABLE, DENSE, 300)).toEqual({ gammaDbPerM: 0.12, aMaxDb: 28 });
    expect(vegetationParams(TABLE, DENSE, 2000)).toEqual({ gammaDbPerM: 0.3, aMaxDb: 40 });
    for (const [freqMhz, gammaDbPerM, aMaxDb] of [
      [30, 0.02, 10],
      [88, 0.02, 10],
      [225, 0.06, 18],
      [400, 0.06, 18],
      [1000, 0.15, 30],
      [3000, 0.15, 30],
    ]) {
      expect(vegetationParams(TABLE, LIGHT, freqMhz)).toEqual({ gammaDbPerM, aMaxDb });
    }
  });

  it('interpolates linearly in log10(f) between two bands', () => {
    // light woodland at 150 MHz: t = log10(150/88) / log10(225/88) = 0.568086
    const light150 = vegetationParams(TABLE, LIGHT, 150);
    expect(light150?.gammaDbPerM).toBeCloseTo(0.042723441198215, 12);
    expect(light150?.aMaxDb).toBeCloseTo(14.544688239643001, 10);

    // the geometric mean of the two band edges is the midpoint in log(f)
    const lightMid = vegetationParams(TABLE, LIGHT, Math.sqrt(88 * 225));
    expect(lightMid?.gammaDbPerM).toBeCloseTo(0.04, 12);
    expect(lightMid?.aMaxDb).toBeCloseTo(14, 10);

    // 700 MHz, between 400 and 1000 MHz: t = log10(700/400) / log10(1000/400) = 0.610740
    const light700 = vegetationParams(TABLE, LIGHT, 700);
    expect(light700?.gammaDbPerM).toBeCloseTo(0.11496663794816744, 12);
    expect(light700?.aMaxDb).toBeCloseTo(25.32888505975566, 10);
    const dense700 = vegetationParams(TABLE, DENSE, 700);
    expect(dense700?.gammaDbPerM).toBeCloseTo(0.2299332758963349, 12);
    expect(dense700?.aMaxDb).toBeCloseTo(35.32888505975566, 10);
  });

  it('is continuous at the band edges and monotonic across a gap', () => {
    const justAbove88 = vegetationParams(TABLE, DENSE, 88.0001);
    expect(justAbove88?.gammaDbPerM).toBeCloseTo(0.05, 6);
    expect(justAbove88?.aMaxDb).toBeCloseTo(15, 4);
    const justBelow225 = vegetationParams(TABLE, DENSE, 224.9999);
    expect(justBelow225?.gammaDbPerM).toBeCloseTo(0.12, 6);
    expect(justBelow225?.aMaxDb).toBeCloseTo(28, 4);

    let previousGamma = 0.05;
    for (let freqMhz = 90; freqMhz < 225; freqMhz += 5) {
      const params = vegetationParams(TABLE, DENSE, freqMhz);
      expect(params).not.toBeNull();
      if (params === null) continue;
      expect(params.gammaDbPerM).toBeGreaterThan(previousGamma);
      expect(params.gammaDbPerM).toBeLessThan(0.12);
      previousGamma = params.gammaDbPerM;
    }
  });

  it('clamps to the nearest band outside the table range', () => {
    expect(vegetationParams(TABLE, LIGHT, 20)).toEqual({ gammaDbPerM: 0.02, aMaxDb: 10 });
    expect(vegetationParams(TABLE, LIGHT, 1)).toEqual({ gammaDbPerM: 0.02, aMaxDb: 10 });
    expect(vegetationParams(TABLE, LIGHT, 3001)).toEqual({ gammaDbPerM: 0.15, aMaxDb: 30 });
    expect(vegetationParams(TABLE, DENSE, 6000)).toEqual({ gammaDbPerM: 0.3, aMaxDb: 40 });
  });

  it('returns null for land-cover classes without a table entry', () => {
    expect(vegetationParams(TABLE, LandCover.Open, 300)).toBeNull();
    expect(vegetationParams(TABLE, LandCover.Water, 300)).toBeNull();
    expect(vegetationParams(TABLE, LandCover.BuiltUp, 300)).toBeNull();
    expect(vegetationParams(TABLE, 9, 300)).toBeNull();
    const denseOnly: VegetationTable = { ...TABLE, classes: [TABLE.classes[1]] };
    expect(vegetationParams(denseOnly, LIGHT, 300)).toBeNull();
    expect(vegetationParams(denseOnly, DENSE, 300)).toEqual({ gammaDbPerM: 0.12, aMaxDb: 28 });
  });

  it('works with a single-band class', () => {
    const oneBand: VegetationTable = {
      note: 'test',
      canopyHeightM: 15,
      classes: [
        { landCover: LIGHT, name: 'x', bands: [{ freqMinMhz: 100, freqMaxMhz: 200, gammaDbPerM: 0.1, aMaxDb: 20 }] },
      ],
    };
    for (const freqMhz of [10, 100, 150, 200, 5000]) {
      expect(vegetationParams(oneBand, LIGHT, freqMhz)).toEqual({ gammaDbPerM: 0.1, aMaxDb: 20 });
    }
  });
});

describe('vegetationSampleMask (canopy rule)', () => {
  it('marks forest samples only where the ray is below the 15 m canopy top', () => {
    const terrain = terrainWithBlock(40, 59, DENSE); // 20 forest cells = 600 m
    const high = rowProfile(terrain, 10, 110, 20, 20); // ray 20 m above the forest floor
    const low = rowProfile(terrain, 10, 110, 5, 5); // ray 5 m above it
    const highMask = vegetationSampleMask(high, 15);
    const lowMask = vegetationSampleMask(low, 15);
    expect(highMask.length).toBe(high.count);
    expect(lowMask.length).toBe(101);
    for (let i = 0; i < 101; i += 1) {
      expect(highMask[i]).toBe(0);
      expect(lowMask[i]).toBe(i >= 30 && i <= 49 ? DENSE : 0);
    }
  });

  it('treats a ray exactly at the canopy top as above the vegetation', () => {
    const terrain = terrainWithBlock(40, 59, LIGHT);
    const atCanopy = vegetationSampleMask(rowProfile(terrain, 10, 110, 15, 15), 15);
    const justBelow = vegetationSampleMask(rowProfile(terrain, 10, 110, 14.99, 14.99), 15);
    expect(Array.from(atCanopy).every((value) => value === 0)).toBe(true);
    expect(justBelow[30]).toBe(LIGHT);
    expect(justBelow[49]).toBe(LIGHT);
    expect(justBelow[50]).toBe(0);
  });

  it('keeps an antenna exactly at canopy height out of the vegetation whatever the ground elevation', () => {
    // Sloping dense forest between about 240 and 262 m: off the cell centres the
    // bilinear ground value uses the full float64 mantissa, and (ground + 15) - ground
    // then rounds to just under 15 for part of the positions.
    const terrain = makeTerrain(60, 8, (col, row) => 240 + 0.37 * col + 0.21 * row, () => DENSE);
    const sampleMask = new Uint8Array(2);
    let roundedBelowCanopy = 0;
    for (let n = 0; n < 400; n += 1) {
      const xM = 40 + n * 4.137;
      const yM = 50 + n * 0.293;
      const profile = buildPathProfile(station(xM, yM, 15), station(xM + 20, yM + 5, 200), terrain);
      expect(profile.count).toBe(2);
      if (profile.rayElevM[0] - profile.groundElevM[0] < 15) roundedBelowCanopy += 1;
      vegetationSampleMask(profile, 15, sampleMask);
      expect(sampleMask[0], `TX end sample at x = ${xM}`).toBe(0);
      expect(vegetationAlongProfile(profile, TABLE, 2000).vegDistM).toBe(0);
    }
    // the rounding case is really exercised
    expect(roundedBelowCanopy).toBeGreaterThan(10);
  });

  it('uses a margin far below anything physical: a ray a micrometre under the canopy top still counts', () => {
    expect(CANOPY_HEIGHT_TOLERANCE_M).toBeGreaterThan(0);
    expect(CANOPY_HEIGHT_TOLERANCE_M).toBeLessThanOrEqual(1e-6);
    const profile = manualProfile({
      distM: evenDistancesM(3, 30),
      groundElevM: [0, 0, 0],
      txAntennaHeightM: 15 - 1e-6,
      rxAntennaHeightM: 15 - 1e-6,
      landCover: [DENSE, DENSE, DENSE],
    });
    expect(Array.from(vegetationSampleMask(profile, 15))).toEqual([DENSE, DENSE, DENSE]);
  });

  it('follows a climbing ray out of the canopy', () => {
    // ray height above ground = 5 + 42 * d / 3000: below 15 m up to d = 690 m (index 23)
    const terrain = terrainWithBlock(30, 49, DENSE); // indices 20..39
    const mask = vegetationSampleMask(rowProfile(terrain, 10, 110, 5, 47), 15);
    for (let i = 0; i < 101; i += 1) {
      expect(mask[i]).toBe(i >= 20 && i <= 23 ? DENSE : 0);
    }
  });

  it('counts samples where the ray is below the ground, and includes the earth bulge', () => {
    const blocked = manualProfile({
      distM: evenDistancesM(5, 30),
      groundElevM: [0, 0, 60, 0, 0],
      txAntennaHeightM: 2,
      rxAntennaHeightM: 2,
      landCover: [0, 0, DENSE, LIGHT, 0],
    });
    expect(Array.from(vegetationSampleMask(blocked, 15))).toEqual([0, 0, DENSE, LIGHT, 0]);

    // 30 km, ray 20 m above flat forest at the ends; the 13.2 m bulge lifts the forest
    // floor to within 15 m of the ray around the middle of the path.
    const curved = manualProfile({
      distM: [0, 7500, 15_000, 22_500, 30_000],
      groundElevM: [0, 0, 0, 0, 0],
      txAntennaHeightM: 20,
      rxAntennaHeightM: 20,
      landCover: [DENSE, DENSE, DENSE, DENSE, DENSE],
      kFactor: 4 / 3,
    });
    expect(Array.from(vegetationSampleMask(curved, 15))).toEqual([0, DENSE, DENSE, DENSE, 0]);
  });

  it('never marks open ground, water or built-up cells', () => {
    const profile = manualProfile({
      distM: evenDistancesM(5, 30),
      groundElevM: [0, 0, 0, 0, 0],
      txAntennaHeightM: 2,
      rxAntennaHeightM: 2,
      landCover: [LandCover.Open, LandCover.Water, LandCover.BuiltUp, LIGHT, DENSE],
    });
    expect(Array.from(vegetationSampleMask(profile, 15))).toEqual([0, 0, 0, LIGHT, DENSE]);
  });

  it('writes into the supplied array when it is long enough, else allocates', () => {
    const terrain = terrainWithBlock(40, 59, DENSE);
    const profile = rowProfile(terrain, 10, 110, 5, 5);
    const expected = vegetationSampleMask(profile, 15);

    const big = new Uint8Array(300).fill(7);
    const reused = vegetationSampleMask(profile, 15, big);
    expect(reused).toBe(big);
    expect(Array.from(reused.subarray(0, 101))).toEqual(Array.from(expected));
    expect(reused[101]).toBe(7); // entries beyond count are left alone

    const small = new Uint8Array(10);
    const replaced = vegetationSampleMask(profile, 15, small);
    expect(replaced).not.toBe(small);
    expect(Array.from(replaced)).toEqual(Array.from(expected));
  });
});

describe('vegetationAlongProfile', () => {
  it('collects no vegetation distance for a ray 20 m above the forest, and the full block for a ray 5 m above it', () => {
    const terrain = terrainWithBlock(40, 59, DENSE);
    const high = vegetationAlongProfile(rowProfile(terrain, 10, 110, 20, 20), TABLE, 300);
    expect(high).toEqual({ lossDb: 0, vegDistM: 0, lightDistM: 0, denseDistM: 0 });

    const low = vegetationAlongProfile(rowProfile(terrain, 10, 110, 5, 5), TABLE, 300);
    expect(low.denseDistM).toBeCloseTo(600, 9);
    expect(low.lightDistM).toBe(0);
    expect(low.vegDistM).toBeCloseTo(600, 9);
    expect(low.lossDb).toBeCloseTo(28 * (1 - Math.exp((-600 * 0.12) / 28)), 9);
    expect(low.lossDb).toBeCloseTo(vegetationLossDb(600, 0.12, 28), 9);
  });

  it('gives exactly 0 dB over open ground', () => {
    const result = vegetationAlongProfile(rowProfile(flatTerrain(200, 6, 50), 10, 110, 2, 2), TABLE, 300);
    expect(result).toEqual({ lossDb: 0, vegDistM: 0, lightDistM: 0, denseDistM: 0 });
  });

  it('weights the two end samples by half a step', () => {
    // path entirely inside forest: the vegetation distance is the path length, not one step more
    const forest = terrainWithBlock(0, 199, LIGHT);
    const inside = vegetationAlongProfile(rowProfile(forest, 20, 30, 3, 3), TABLE, 300);
    expect(inside.lightDistM).toBeCloseTo(300, 9);
    expect(inside.vegDistM).toBeCloseTo(300, 9);

    // TX standing in the first forest cell: index 0 counts 15 m, indices 1..19 count 30 m each
    const terrain = terrainWithBlock(40, 59, DENSE);
    const txInForest = vegetationAlongProfile(rowProfile(terrain, 40, 110, 3, 3), TABLE, 300);
    expect(txInForest.denseDistM).toBeCloseTo(19.5 * 30, 9);
    // and the same seen from the other end
    const rxInForest = vegetationAlongProfile(rowProfile(terrain, 110, 40, 3, 3), TABLE, 300);
    expect(rxInForest.denseDistM).toBeCloseTo(19.5 * 30, 9);
    expect(rxInForest.lossDb).toBeCloseTo(txInForest.lossDb, 9);
  });

  it('accumulates light and dense distances separately and combines them', () => {
    let terrain = terrainWithBlock(20, 29, LIGHT); // 10 cells = 300 m
    terrain = withLandCoverBlock(terrain, { col0: 50, col1: 54, row0: 0, row1: 5, landCover: DENSE }); // 150 m
    const result = vegetationAlongProfile(rowProfile(terrain, 10, 110, 4, 4), TABLE, 300);
    expect(result.lightDistM).toBeCloseTo(300, 9);
    expect(result.denseDistM).toBeCloseTo(150, 9);
    expect(result.vegDistM).toBeCloseTo(450, 9);
    // two-stage cascade: light woodland (smaller A_max) first, dense forest continuing from it
    const lightStageDb = 18 * (1 - Math.exp(-(0.06 * 300) / 18));
    const expectedDb = 28 - (28 - lightStageDb) * Math.exp(-(0.12 * 150) / 28);
    expect(result.lossDb).toBeCloseTo(expectedDb, 9);
    expect(result.lossDb).toBeCloseTo(mixedVegetationLossDb(300, 0.06, 18, 150, 0.12, 28), 9);
  });

  it('uses the table values at the link frequency (interpolated between bands)', () => {
    const terrain = terrainWithBlock(40, 59, DENSE);
    const profile = rowProfile(terrain, 10, 110, 5, 5);
    const at60 = vegetationAlongProfile(profile, TABLE, 60);
    const at700 = vegetationAlongProfile(profile, TABLE, 700);
    const at2000 = vegetationAlongProfile(profile, TABLE, 2000);
    expect(at60.lossDb).toBeCloseTo(vegetationLossDb(600, 0.05, 15), 9);
    expect(at700.lossDb).toBeCloseTo(vegetationLossDb(600, 0.2299332758963349, 35.32888505975566), 9);
    expect(at2000.lossDb).toBeCloseTo(vegetationLossDb(600, 0.3, 40), 9);
    expect(at60.vegDistM).toBe(at2000.vegDistM); // the geometry does not depend on frequency
    expect(at60.lossDb).toBeLessThan(at700.lossDb);
    expect(at700.lossDb).toBeLessThan(at2000.lossDb);
  });

  it('honours the canopy height of the table', () => {
    const terrain = terrainWithBlock(40, 59, DENSE);
    const profile = rowProfile(terrain, 10, 110, 20, 20);
    const tallCanopy: VegetationTable = { ...TABLE, canopyHeightM: 25 };
    expect(vegetationAlongProfile(profile, TABLE, 300).vegDistM).toBe(0);
    expect(vegetationAlongProfile(profile, tallCanopy, 300).vegDistM).toBeCloseTo(600, 9);
  });

  it('reports the distance but no loss for a class missing from the table', () => {
    let terrain = terrainWithBlock(20, 29, LIGHT);
    terrain = withLandCoverBlock(terrain, { col0: 50, col1: 54, row0: 0, row1: 5, landCover: DENSE });
    const profile = rowProfile(terrain, 10, 110, 4, 4);
    const denseOnly: VegetationTable = { ...TABLE, classes: [TABLE.classes[1]] };
    const result = vegetationAlongProfile(profile, denseOnly, 300);
    expect(result.lightDistM).toBeCloseTo(300, 9);
    expect(result.denseDistM).toBeCloseTo(150, 9);
    expect(result.lossDb).toBeCloseTo(vegetationLossDb(150, 0.12, 28), 9);
    const empty: VegetationTable = { ...TABLE, classes: [] };
    expect(vegetationAlongProfile(profile, empty, 300).lossDb).toBe(0);
  });

  it('stays bounded by the larger A_max however long the forest', () => {
    const forest = terrainWithBlock(0, 199, DENSE);
    const result = vegetationAlongProfile(rowProfile(forest, 2, 197, 3, 3), TABLE, 2000);
    expect(result.vegDistM).toBeCloseTo(195 * 30, 6);
    expect(result.lossDb).toBeLessThanOrEqual(40);
    expect(result.lossDb).toBeGreaterThan(39.99);
  });

  it('gives exactly 0 for a zero-length path inside forest', () => {
    const forest = terrainWithBlock(0, 199, DENSE);
    const profile = buildPathProfile(station(1000, 80, 2), station(1000, 80, 2), forest);
    expect(vegetationAlongProfile(profile, TABLE, 300)).toEqual({
      lossDb: 0,
      vegDistM: 0,
      lightDistM: 0,
      denseDistM: 0,
    });
  });
});
