import { describe, expect, it } from 'vitest';
import type { Station } from '../src/data/types';
import {
  DEFAULT_K_FACTOR,
  EARTH_RADIUS_M,
  buildPathProfile,
  createPathProfile,
  earthBulgeM,
  ensurePathProfileCapacity,
  pathProfileCapacity,
  profileSampleCount,
} from '../src/rf/profile';
import { sampleElevationM, sampleLandCover } from '../src/terrain/sample';
import {
  OMNI_0_DBI,
  cellCenterM,
  flatTerrain,
  makeTerrain,
  mulberry32,
  rollingTerrain,
} from './helpers/syntheticTerrain';

function station(xM: number, yM: number, antennaHeightM: number): Station {
  return { xM, yM, antennaHeightM, antenna: OMNI_0_DBI };
}

/** Planar slope (bilinear interpolation reproduces it exactly) with striped land cover. */
function slopedTerrain() {
  return makeTerrain(
    200,
    120,
    (col, row) => 100 + 2 * col + 3 * row,
    (col) => col % 3,
  );
}

/** Elevation of the slopedTerrain() plane at a world position. */
function planeElevM(xM: number, yM: number): number {
  return 100 + 2 * (xM / 30 - 0.5) + 3 * (yM / 30 - 0.5);
}

describe('earth bulge (effective earth radius, k = 4/3)', () => {
  it('[spec] Earth bulge at the midpoint of a 30 km path with k = 4/3 is about 13.2 m', () => {
    expect(earthBulgeM(15_000, 15_000, 4 / 3)).toBeCloseTo(13.2436, 3);
    expect(Math.abs(earthBulgeM(15_000, 15_000, 4 / 3) - 13.2)).toBeLessThan(0.1);
  });

  it('uses R = 6371 km and k = 4/3 by default', () => {
    expect(EARTH_RADIUS_M).toBe(6_371_000);
    expect(DEFAULT_K_FACTOR).toBeCloseTo(4 / 3, 15);
    expect(earthBulgeM(15_000, 15_000)).toBe(earthBulgeM(15_000, 15_000, 4 / 3));
    expect(earthBulgeM(4000, 9000, 1)).toBeCloseTo((4000 * 9000) / (2 * 6_371_000), 12);
  });

  it('is symmetric in d1 and d2 and zero at both ends', () => {
    expect(earthBulgeM(2500, 17_500)).toBe(earthBulgeM(17_500, 2500));
    expect(earthBulgeM(0, 20_000)).toBe(0);
    expect(earthBulgeM(20_000, 0)).toBe(0);
  });

  it('peaks at the midpoint and shrinks as k grows (flat earth for k = Infinity)', () => {
    const midM = earthBulgeM(10_000, 10_000);
    expect(earthBulgeM(6000, 14_000)).toBeLessThan(midM);
    expect(earthBulgeM(14_000, 6000)).toBeLessThan(midM);
    expect(earthBulgeM(10_000, 10_000, 4)).toBeCloseTo(midM / 3, 12);
    expect(earthBulgeM(10_000, 10_000, Infinity)).toBe(0);
  });
});

describe('profileSampleCount', () => {
  it('is max(2, ceil(dist / cell) + 1)', () => {
    expect(profileSampleCount(0, 30)).toBe(2);
    expect(profileSampleCount(12, 30)).toBe(2);
    expect(profileSampleCount(30, 30)).toBe(2);
    expect(profileSampleCount(30.01, 30)).toBe(3);
    expect(profileSampleCount(60, 30)).toBe(3);
    expect(profileSampleCount(3000, 30)).toBe(101);
    expect(profileSampleCount(3001, 30)).toBe(102);
    expect(profileSampleCount(100, 25)).toBe(5);
  });

  it('never gives a spacing above one cell', () => {
    const random = mulberry32(11);
    for (let n = 0; n < 2000; n += 1) {
      const distM = random() * 22_000;
      const cellSizeM = 5 + random() * 95;
      const count = profileSampleCount(distM, cellSizeM);
      expect(Number.isInteger(count)).toBe(true);
      expect(count).toBeGreaterThanOrEqual(2);
      expect(distM / (count - 1)).toBeLessThanOrEqual(cellSizeM * (1 + 1e-12));
      // ... and not denser than needed: one sample fewer would exceed one cell.
      if (count > 2) expect(distM / (count - 2)).toBeGreaterThan(cellSizeM * (1 - 1e-12));
    }
  });
});

describe('createPathProfile / capacity helpers', () => {
  it('allocates typed arrays of the requested capacity (at least 2) with count 0', () => {
    const profile = createPathProfile(40);
    expect(profile.count).toBe(0);
    expect(profile.distM).toBeInstanceOf(Float64Array);
    expect(profile.groundElevM).toBeInstanceOf(Float64Array);
    expect(profile.bulgeM).toBeInstanceOf(Float64Array);
    expect(profile.rayElevM).toBeInstanceOf(Float64Array);
    expect(profile.landCover).toBeInstanceOf(Uint8Array);
    expect(profile.distM.length).toBe(40);
    expect(profile.groundElevM.length).toBe(40);
    expect(profile.bulgeM.length).toBe(40);
    expect(profile.rayElevM.length).toBe(40);
    expect(profile.landCover.length).toBe(40);
    expect(pathProfileCapacity(profile)).toBe(40);
    expect(pathProfileCapacity(createPathProfile(0))).toBe(2);
  });

  it('ensurePathProfileCapacity grows in place and leaves big-enough profiles alone', () => {
    const profile = createPathProfile(10);
    const originalDistM = profile.distM;
    ensurePathProfileCapacity(profile, 10);
    expect(profile.distM).toBe(originalDistM);
    ensurePathProfileCapacity(profile, 11);
    expect(profile.distM).not.toBe(originalDistM);
    expect(pathProfileCapacity(profile)).toBeGreaterThanOrEqual(11);
    ensurePathProfileCapacity(profile, 500);
    expect(pathProfileCapacity(profile)).toBeGreaterThanOrEqual(500);
  });
});

describe('buildPathProfile', () => {
  it('fills the header fields and the end-point samples exactly', () => {
    const terrain = slopedTerrain();
    const tx = station(cellCenterM(10), cellCenterM(20), 12);
    const rx = station(cellCenterM(150), cellCenterM(20), 3);
    const profile = buildPathProfile(tx, rx, terrain);
    const lastIndex = profile.count - 1;

    expect(profile.totalDistM).toBeCloseTo(140 * 30, 9);
    expect(profile.count).toBe(141);
    expect(profile.stepM).toBeCloseTo(30, 9);

    // TX end: cell (10, 20) -> 100 + 20 + 60 = 180 m ground.
    expect(profile.distM[0]).toBe(0);
    expect(profile.groundElevM[0]).toBeCloseTo(180, 9);
    expect(profile.txAntennaElevM).toBeCloseTo(192, 9);
    expect(profile.rayElevM[0]).toBe(profile.txAntennaElevM);
    expect(profile.bulgeM[0]).toBe(0);
    expect(profile.landCover[0]).toBe(10 % 3);

    // RX end: cell (150, 20) -> 100 + 300 + 60 = 460 m ground.
    expect(profile.distM[lastIndex]).toBe(profile.totalDistM);
    expect(profile.groundElevM[lastIndex]).toBeCloseTo(460, 9);
    expect(profile.rxAntennaElevM).toBeCloseTo(463, 9);
    expect(profile.rayElevM[lastIndex]).toBe(profile.rxAntennaElevM);
    expect(profile.bulgeM[lastIndex]).toBe(0);
    expect(profile.landCover[lastIndex]).toBe(150 % 3);
  });

  it('samples ground (bilinear), land cover (nearest), bulge and ray at evenly spaced points', () => {
    const terrain = slopedTerrain();
    const tx = station(431.7, 912.3, 5);
    const rx = station(4977.1, 2650.9, 30);
    const profile = buildPathProfile(tx, rx, terrain);
    const lastIndex = profile.count - 1;
    const totalDistM = Math.hypot(rx.xM - tx.xM, rx.yM - tx.yM);

    expect(profile.totalDistM).toBeCloseTo(totalDistM, 9);
    expect(profile.count).toBe(profileSampleCount(totalDistM, 30));
    expect(profile.stepM).toBeCloseTo(totalDistM / lastIndex, 12);
    expect(profile.stepM).toBeLessThanOrEqual(30);

    for (let i = 0; i <= lastIndex; i += 1) {
      const fraction = i / lastIndex;
      const xM = tx.xM + (rx.xM - tx.xM) * fraction;
      const yM = tx.yM + (rx.yM - tx.yM) * fraction;
      expect(profile.distM[i]).toBeCloseTo(totalDistM * fraction, 9);
      expect(profile.groundElevM[i]).toBeCloseTo(planeElevM(xM, yM), 6);
      expect(profile.groundElevM[i]).toBeCloseTo(sampleElevationM(terrain, xM, yM), 9);
      expect(profile.landCover[i]).toBe(sampleLandCover(terrain, xM, yM));
      expect(profile.bulgeM[i]).toBeCloseTo(
        (profile.distM[i] * (totalDistM - profile.distM[i])) / (2 * (4 / 3) * 6_371_000),
        12,
      );
      expect(profile.rayElevM[i]).toBeCloseTo(
        profile.txAntennaElevM + (profile.rxAntennaElevM - profile.txAntennaElevM) * fraction,
        9,
      );
    }
    expect(profile.txAntennaElevM).toBeCloseTo(planeElevM(tx.xM, tx.yM) + 5, 6);
    expect(profile.rxAntennaElevM).toBeCloseTo(planeElevM(rx.xM, rx.yM) + 30, 6);
  });

  it('keeps the spacing uniform and at most one cell for arbitrary paths', () => {
    const terrain = rollingTerrain(256, 256);
    const random = mulberry32(7);
    const mapSizeM = 256 * 30;
    for (let n = 0; n < 300; n += 1) {
      const tx = station(random() * mapSizeM, random() * mapSizeM, 2);
      const rx = station(random() * mapSizeM, random() * mapSizeM, 3);
      const profile = buildPathProfile(tx, rx, terrain);
      expect(profile.count).toBeGreaterThanOrEqual(2);
      expect(profile.stepM).toBeLessThanOrEqual(30 * (1 + 1e-12));
      expect(profile.distM[0]).toBe(0);
      expect(profile.distM[profile.count - 1]).toBe(profile.totalDistM);
      for (let i = 1; i < profile.count; i += 1) {
        const spacingM = profile.distM[i] - profile.distM[i - 1];
        expect(Math.abs(spacingM - profile.stepM)).toBeLessThan(1e-8);
      }
    }
  });

  it('has a bulge that is symmetric about the midpoint and largest there', () => {
    const terrain = flatTerrain(700, 4);
    const tx = station(cellCenterM(10), cellCenterM(2), 10);
    const rx = station(cellCenterM(10 + 666), cellCenterM(2), 10); // 19 980 m, 667 samples
    const profile = buildPathProfile(tx, rx, terrain);
    const lastIndex = profile.count - 1;
    expect(profile.count).toBe(667);
    for (let i = 0; i <= lastIndex; i += 1) {
      expect(profile.bulgeM[i]).toBeCloseTo(profile.bulgeM[lastIndex - i], 9);
      expect(profile.bulgeM[i]).toBeLessThanOrEqual(profile.bulgeM[333]);
    }
    expect(profile.bulgeM[333]).toBeCloseTo((9990 * 9990) / (2 * (4 / 3) * 6_371_000), 9);
    expect(profile.bulgeM[333]).toBeCloseTo(5.874, 3);
  });

  it('honours the kFactor argument (k = Infinity gives a flat earth)', () => {
    const terrain = flatTerrain(400, 4);
    const tx = station(cellCenterM(5), cellCenterM(1), 10);
    const rx = station(cellCenterM(305), cellCenterM(1), 10);
    const standard = buildPathProfile(tx, rx, terrain);
    const explicit = buildPathProfile(tx, rx, terrain, 4 / 3);
    const flat = buildPathProfile(tx, rx, terrain, Infinity);
    const doubled = buildPathProfile(tx, rx, terrain, 8 / 3);
    for (let i = 0; i < standard.count; i += 1) {
      expect(explicit.bulgeM[i]).toBe(standard.bulgeM[i]);
      expect(flat.bulgeM[i]).toBe(0);
      expect(doubled.bulgeM[i]).toBeCloseTo(standard.bulgeM[i] / 2, 12);
    }
    expect(standard.bulgeM[150]).toBeGreaterThan(1);
  });

  it('reuses a big-enough workspace and gives the same samples as a fresh profile', () => {
    const terrain = rollingTerrain(128, 128);
    const tx = station(310, 2200, 2);
    const rx = station(3555, 140, 8);
    const fresh = buildPathProfile(tx, rx, terrain);
    const workspace = createPathProfile(1024);
    workspace.distM.fill(123); // stale data from an earlier, longer path
    workspace.groundElevM.fill(456);
    workspace.landCover.fill(2);
    const reused = buildPathProfile(tx, rx, terrain, 4 / 3, workspace);

    expect(reused).toBe(workspace);
    expect(reused.count).toBe(fresh.count);
    expect(reused.totalDistM).toBe(fresh.totalDistM);
    expect(reused.stepM).toBe(fresh.stepM);
    expect(reused.txAntennaElevM).toBe(fresh.txAntennaElevM);
    expect(reused.rxAntennaElevM).toBe(fresh.rxAntennaElevM);
    for (let i = 0; i < fresh.count; i += 1) {
      expect(reused.distM[i]).toBe(fresh.distM[i]);
      expect(reused.groundElevM[i]).toBe(fresh.groundElevM[i]);
      expect(reused.bulgeM[i]).toBe(fresh.bulgeM[i]);
      expect(reused.rayElevM[i]).toBe(fresh.rayElevM[i]);
      expect(reused.landCover[i]).toBe(fresh.landCover[i]);
    }
  });

  it('allocates a new profile when the workspace is too small', () => {
    const terrain = flatTerrain(200, 4, 50);
    const tx = station(cellCenterM(2), cellCenterM(1), 5);
    const rx = station(cellCenterM(102), cellCenterM(1), 5);
    const workspace = createPathProfile(8);
    const profile = buildPathProfile(tx, rx, terrain, 4 / 3, workspace);
    expect(profile).not.toBe(workspace);
    expect(profile.count).toBe(101);
    expect(pathProfileCapacity(profile)).toBeGreaterThanOrEqual(101);
    expect(pathProfileCapacity(workspace)).toBe(8);
    expect(workspace.count).toBe(0);
  });

  it('handles a zero-length path without NaN', () => {
    const terrain = slopedTerrain();
    const tx = station(1234, 987, 4);
    const rx = station(1234, 987, 9);
    const profile = buildPathProfile(tx, rx, terrain);
    expect(profile.count).toBe(2);
    expect(profile.totalDistM).toBe(0);
    expect(profile.stepM).toBe(0);
    expect(profile.distM[0]).toBe(0);
    expect(profile.distM[1]).toBe(0);
    expect(profile.bulgeM[0]).toBe(0);
    expect(profile.bulgeM[1]).toBe(0);
    expect(profile.groundElevM[0]).toBeCloseTo(planeElevM(1234, 987), 6);
    expect(profile.groundElevM[1]).toBe(profile.groundElevM[0]);
    expect(profile.rayElevM[0]).toBeCloseTo(profile.groundElevM[0] + 4, 9);
    expect(profile.rayElevM[1]).toBeCloseTo(profile.groundElevM[0] + 9, 9);
  });

  it('samples bit-identical terrain points in both directions when samples fall on cell boundaries', () => {
    // Stations on cell corners: every interior sample lies exactly on a cell boundary,
    // where a one-ulp difference in its position changes the nearest cell.
    const stripes = makeTerrain(40, 4, (col) => 100 + 0.7 * col, (col) => (col % 2 === 0 ? 2 : 0));
    const west = station(0, 45, 3);
    const east = station(660, 45, 3);
    const forward = buildPathProfile(west, east, stripes);
    const reverse = buildPathProfile(east, west, stripes);
    expect(forward.count).toBe(23);
    expect(reverse.count).toBe(23);
    for (let i = 0; i < 23; i += 1) {
      expect(reverse.landCover[22 - i], `land cover at sample ${i}`).toBe(forward.landCover[i]);
      expect(reverse.groundElevM[22 - i], `ground at sample ${i}`).toBe(forward.groundElevM[i]);
    }
  });

  it('mirrors land cover and ground exactly when the direction is swapped (grid-aligned stations)', () => {
    // Fine checkerboard of classes, so that any sample landing in a different cell shows.
    const terrain = makeTerrain(
      96,
      96,
      (col, row) => 200 + 40 * Math.sin(col / 7) + 30 * Math.cos(row / 5),
      (col, row) => (col + 2 * row) % 3,
    );
    const random = mulberry32(2024);
    for (let n = 0; n < 400; n += 1) {
      // even n: cell corners, odd n: cell centres
      const offsetM = n % 2 === 0 ? 0 : 15;
      const a = station(Math.floor(random() * 96) * 30 + offsetM, Math.floor(random() * 96) * 30 + offsetM, 3);
      const b = station(Math.floor(random() * 96) * 30 + offsetM, Math.floor(random() * 96) * 30 + offsetM, 8);
      const forward = buildPathProfile(a, b, terrain);
      const reverse = buildPathProfile(b, a, terrain);
      const lastIndex = forward.count - 1;
      expect(reverse.count).toBe(forward.count);
      expect(reverse.totalDistM).toBe(forward.totalDistM);
      for (let i = 0; i <= lastIndex; i += 1) {
        expect(reverse.landCover[lastIndex - i]).toBe(forward.landCover[i]);
        expect(reverse.groundElevM[lastIndex - i]).toBe(forward.groundElevM[i]);
      }
    }
  });

  it('uses two samples (one step) for stations closer than one cell', () => {
    const terrain = slopedTerrain();
    const profile = buildPathProfile(station(1000, 1000, 2), station(1012, 1016, 2), terrain);
    expect(profile.count).toBe(2);
    expect(profile.totalDistM).toBeCloseTo(20, 9);
    expect(profile.stepM).toBeCloseTo(20, 9);
  });
});
