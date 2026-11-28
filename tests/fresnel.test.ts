import { describe, expect, it } from 'vitest';
import type { PathProfile, Station } from '../src/data/types';
import { FRESNEL_CLEARANCE_THRESHOLD, fresnelRadiusM, minFresnelClearance } from '../src/rf/fresnel';
import { buildPathProfile } from '../src/rf/profile';
import {
  OMNI_0_DBI,
  cellCenterM,
  evenDistancesM,
  flatTerrain,
  manualProfile,
  mulberry32,
  rollingTerrain,
  withRidges,
} from './helpers/syntheticTerrain';

function station(xM: number, yM: number, antennaHeightM: number): Station {
  return { xM, yM, antennaHeightM, antenna: OMNI_0_DBI };
}

/** Reference: the minimum of clearance / r1 over the interior samples, formula by formula. */
function bruteForceMinRatio(profile: PathProfile, freqMhz: number): { minRatio: number; index: number } {
  let minRatio = Infinity;
  let index = -1;
  for (let i = 1; i < profile.count - 1; i += 1) {
    const d1Km = profile.distM[i] / 1000;
    const d2Km = (profile.totalDistM - profile.distM[i]) / 1000;
    const r1M = fresnelRadiusM(d1Km, d2Km, freqMhz / 1000);
    const clearanceM = profile.rayElevM[i] - (profile.groundElevM[i] + profile.bulgeM[i]);
    const ratio = clearanceM / r1M;
    if (ratio < minRatio) {
      minRatio = ratio;
      index = i;
    }
  }
  return { minRatio, index };
}

describe('fresnelRadiusM (first Fresnel zone radius)', () => {
  it('[spec] Fresnel: r1 at the midpoint of a 10 km path at 1 GHz is about 27.4 m', () => {
    expect(fresnelRadiusM(5, 5, 1)).toBeCloseTo(27.385, 2);
    expect(Math.abs(fresnelRadiusM(5, 5, 1) - 27.4)).toBeLessThan(0.05);
  });

  it('is exactly 17.32 * sqrt(d1 * d2 / (f * (d1 + d2)))', () => {
    expect(fresnelRadiusM(2, 6, 0.3)).toBeCloseTo(17.32 * Math.sqrt((2 * 6) / (0.3 * 8)), 12);
    expect(fresnelRadiusM(0.4, 3.1, 2.4)).toBeCloseTo(17.32 * Math.sqrt((0.4 * 3.1) / (2.4 * 3.5)), 12);
  });

  it('is symmetric, zero at the path ends and largest at the midpoint', () => {
    expect(fresnelRadiusM(2, 8, 1)).toBe(fresnelRadiusM(8, 2, 1));
    expect(fresnelRadiusM(0, 10, 1)).toBe(0);
    expect(fresnelRadiusM(10, 0, 1)).toBe(0);
    expect(fresnelRadiusM(5, 5, 1)).toBeGreaterThan(fresnelRadiusM(4, 6, 1));
    expect(fresnelRadiusM(5, 5, 1)).toBeGreaterThan(fresnelRadiusM(6, 4, 1));
  });

  it('scales with 1 / sqrt(f) and with sqrt(path length)', () => {
    expect(fresnelRadiusM(5, 5, 4)).toBeCloseTo(fresnelRadiusM(5, 5, 1) / 2, 12);
    expect(fresnelRadiusM(20, 20, 1)).toBeCloseTo(fresnelRadiusM(5, 5, 1) * 2, 12);
  });

  it('agrees with sqrt(lambda * d1 * d2 / (d1 + d2)) to within the rounding of c', () => {
    const lambdaM = 299_792_458 / 450e6;
    const exactM = Math.sqrt((lambdaM * 3000 * 9000) / 12_000);
    expect(Math.abs(fresnelRadiusM(3, 9, 0.45) / exactM - 1)).toBeLessThan(5e-4);
  });
});

describe('minFresnelClearance', () => {
  it('uses the 0.6 threshold constant from the spec', () => {
    expect(FRESNEL_CLEARANCE_THRESHOLD).toBe(0.6);
  });

  it('gives the hand-computed ratio for a three-sample profile', () => {
    // 10 km path, flat earth, 1 GHz: one interior sample at the midpoint, ground 20 m,
    // antennas at 50 m and 70 m above a 0 m datum -> ray at 60 m, clearance 40 m.
    const profile = manualProfile({
      distM: [0, 5000, 10_000],
      groundElevM: [0, 20, 0],
      txAntennaHeightM: 50,
      rxAntennaHeightM: 70,
    });
    const result = minFresnelClearance(profile, 1000);
    expect(result.minRatioIndex).toBe(1);
    expect(result.minRatioDistM).toBe(5000);
    expect(result.minRatio).toBeCloseTo(40 / 27.385324537058167, 9);
  });

  it('includes the earth bulge in the obstacle elevation', () => {
    const flatEarth = manualProfile({
      distM: [0, 15_000, 30_000],
      groundElevM: [0, 0, 0],
      txAntennaHeightM: 30,
      rxAntennaHeightM: 30,
    });
    const curvedEarth = manualProfile({
      distM: [0, 15_000, 30_000],
      groundElevM: [0, 0, 0],
      txAntennaHeightM: 30,
      rxAntennaHeightM: 30,
      kFactor: 4 / 3,
    });
    const r1M = fresnelRadiusM(15, 15, 0.3);
    expect(minFresnelClearance(flatEarth, 300).minRatio).toBeCloseTo(30 / r1M, 9);
    expect(minFresnelClearance(curvedEarth, 300).minRatio).toBeCloseTo((30 - 13.243603829854028) / r1M, 9);
  });

  it('is negative when the ray is blocked and reports where', () => {
    const terrain = withRidges(flatTerrain(400, 6), [{ col: 250, heightM: 80 }]);
    const tx = station(cellCenterM(10), cellCenterM(3), 10);
    const rx = station(cellCenterM(340), cellCenterM(3), 10);
    const profile = buildPathProfile(tx, rx, terrain);
    const result = minFresnelClearance(profile, 300);
    expect(result.minRatio).toBeLessThan(0);
    expect(result.minRatioIndex).toBe(240);
    expect(result.minRatioDistM).toBeCloseTo(240 * 30, 6);
    // clearance = 10 - (80 + bulge) at d1 = 7200 m, d2 = 2700 m
    const bulgeM = (7200 * 2700) / (2 * (4 / 3) * 6_371_000);
    const expectedRatio = (10 - (80 + bulgeM)) / fresnelRadiusM(7.2, 2.7, 0.3);
    expect(result.minRatio).toBeCloseTo(expectedRatio, 9);
  });

  it('is positive but below 0.6 for a grazing path and above 0.6 with tall masts', () => {
    const terrain = flatTerrain(400, 6);
    const lowTx = station(cellCenterM(10), cellCenterM(3), 6);
    const lowRx = station(cellCenterM(343), cellCenterM(3), 6);
    const low = minFresnelClearance(buildPathProfile(lowTx, lowRx, terrain), 300);
    expect(low.minRatio).toBeGreaterThan(0);
    expect(low.minRatio).toBeLessThan(FRESNEL_CLEARANCE_THRESHOLD);

    const tallTx = station(cellCenterM(10), cellCenterM(3), 60);
    const tallRx = station(cellCenterM(343), cellCenterM(3), 60);
    const tall = minFresnelClearance(buildPathProfile(tallTx, tallRx, terrain), 300);
    expect(tall.minRatio).toBeGreaterThan(FRESNEL_CLEARANCE_THRESHOLD);
    // flat ground, equal masts: the tightest point is the middle of the path
    expect(tall.minRatioDistM).toBeCloseTo(buildPathProfile(tallTx, tallRx, terrain).totalDistM / 2, -2);
  });

  it('scales with sqrt(frequency): the zone shrinks, the ratio grows', () => {
    const profile = manualProfile({
      distM: evenDistancesM(101, 30),
      groundElevM: evenDistancesM(101, 30).map((distM) => 5 * Math.sin(distM / 400)),
      txAntennaHeightM: 25,
      rxAntennaHeightM: 25,
    });
    const at100 = minFresnelClearance(profile, 100);
    const at400 = minFresnelClearance(profile, 400);
    expect(at400.minRatioIndex).toBe(at100.minRatioIndex);
    expect(at400.minRatio).toBeCloseTo(at100.minRatio * 2, 9);
  });

  it('returns +Infinity, 0, -1 when there are no interior samples', () => {
    const twoSamples = manualProfile({
      distM: [0, 25],
      groundElevM: [10, 12],
      txAntennaHeightM: 2,
      rxAntennaHeightM: 2,
    });
    expect(minFresnelClearance(twoSamples, 300)).toEqual({
      minRatio: Infinity,
      minRatioDistM: 0,
      minRatioIndex: -1,
    });

    const terrain = flatTerrain(20, 20, 100);
    const zeroLength = buildPathProfile(station(200, 200, 3), station(200, 200, 3), terrain);
    expect(minFresnelClearance(zeroLength, 300)).toEqual({
      minRatio: Infinity,
      minRatioDistM: 0,
      minRatioIndex: -1,
    });
  });

  it('matches a brute-force minimum of clearance / r1 on random terrain paths', () => {
    const terrain = rollingTerrain(256, 256);
    const random = mulberry32(2024);
    const mapSizeM = 256 * 30;
    let blocked = 0;
    let clear = 0;
    for (let n = 0; n < 400; n += 1) {
      const tx = station(random() * mapSizeM, random() * mapSizeM, 2 + random() * 40);
      const rx = station(random() * mapSizeM, random() * mapSizeM, 2 + random() * 40);
      const freqMhz = 30 * 100 ** random(); // 30 MHz to 3 GHz
      const profile = buildPathProfile(tx, rx, terrain);
      const result = minFresnelClearance(profile, freqMhz);
      const reference = bruteForceMinRatio(profile, freqMhz);
      if (reference.index < 0) {
        expect(result.minRatioIndex).toBe(-1);
        expect(result.minRatio).toBe(Infinity);
        continue;
      }
      expect(result.minRatioIndex).toBe(reference.index);
      expect(result.minRatioDistM).toBe(profile.distM[reference.index]);
      expect(Math.abs(result.minRatio - reference.minRatio)).toBeLessThanOrEqual(
        1e-9 * Math.max(1, Math.abs(reference.minRatio)),
      );
      if (result.minRatio < 0) blocked += 1;
      else clear += 1;
    }
    // the sample must exercise both blocked and unblocked paths
    expect(blocked).toBeGreaterThan(50);
    expect(clear).toBeGreaterThan(50);
  });
});
