import { describe, expect, it } from 'vitest';
import type { DirectionalAntennaSpec, OmniAntennaSpec } from '../src/data/types';
import { angleDiffDeg, antennaGainDbi, bearingDeg, cosinePowerExponent } from '../src/rf/antenna';

const OMNI: OmniAntennaSpec = { kind: 'omni', gainDbi: 2.5 };
/** SENTRY-D style antenna: 10 dBi, 30 deg beamwidth. */
const DIRECTIONAL: DirectionalAntennaSpec = {
  kind: 'directional',
  gainDbi: 10,
  beamwidthDeg: 30,
  frontToBackDb: 25,
};
const HALF_POWER_DB = 10 * Math.log10(2); // 3.0103 dB

describe('bearingDeg (degrees clockwise from north, north = -y)', () => {
  it('follows the map convention: north = up = -y gives 0, east gives 90', () => {
    expect(bearingDeg(1000, 1000, 1000, 400)).toBeCloseTo(0, 9); // target above (smaller y) = north
    expect(bearingDeg(1000, 1000, 1600, 1000)).toBeCloseTo(90, 9); // +x = east
    expect(bearingDeg(1000, 1000, 1000, 1600)).toBeCloseTo(180, 9); // +y = south
    expect(bearingDeg(1000, 1000, 400, 1000)).toBeCloseTo(270, 9); // -x = west
  });

  it('gives the intercardinal directions clockwise', () => {
    expect(bearingDeg(0, 0, 100, -100)).toBeCloseTo(45, 9); // north-east
    expect(bearingDeg(0, 0, 100, 100)).toBeCloseTo(135, 9); // south-east
    expect(bearingDeg(0, 0, -100, 100)).toBeCloseTo(225, 9); // south-west
    expect(bearingDeg(0, 0, -100, -100)).toBeCloseTo(315, 9); // north-west
    expect(bearingDeg(0, 0, 100, -100 * Math.sqrt(3))).toBeCloseTo(30, 9);
  });

  it('returns 0 for coincident points', () => {
    expect(bearingDeg(512.5, 77, 512.5, 77)).toBe(0);
  });

  it('stays inside [0, 360) all the way round, including just west of north', () => {
    for (let angleDeg = 0; angleDeg < 360; angleDeg += 0.5) {
      const angleRad = (angleDeg * Math.PI) / 180;
      const bearing = bearingDeg(50, 60, 50 + 1000 * Math.sin(angleRad), 60 - 1000 * Math.cos(angleRad));
      expect(bearing).toBeGreaterThanOrEqual(0);
      expect(bearing).toBeLessThan(360);
      expect(Math.abs(angleDiffDeg(bearing, angleDeg))).toBeLessThan(1e-9);
    }
    const tinyWest = bearingDeg(0, 0, -1e-300, -1);
    expect(tinyWest).toBeGreaterThanOrEqual(0);
    expect(tinyWest).toBeLessThan(360);
  });

  it('gives reverse bearings 180 degrees apart', () => {
    const forward = bearingDeg(120, 3400, 8800, 950);
    const back = bearingDeg(8800, 950, 120, 3400);
    expect(Math.abs(angleDiffDeg(forward, back))).toBeCloseTo(180, 9);
  });
});

describe('angleDiffDeg (signed smallest difference a - b)', () => {
  it('returns a - b for nearby directions', () => {
    expect(angleDiffDeg(30, 10)).toBe(20);
    expect(angleDiffDeg(10, 30)).toBe(-20);
    expect(angleDiffDeg(75, 75)).toBe(0);
  });

  it('wraps across north', () => {
    expect(angleDiffDeg(10, 350)).toBe(20);
    expect(angleDiffDeg(350, 10)).toBe(-20);
    expect(angleDiffDeg(1, 359)).toBe(2);
    expect(angleDiffDeg(359, 1)).toBe(-2);
  });

  it('stays in (-180, 180]: opposite directions give +180, never -180', () => {
    expect(angleDiffDeg(180, 0)).toBe(180);
    expect(angleDiffDeg(0, 180)).toBe(180);
    expect(angleDiffDeg(270, 90)).toBe(180);
    expect(angleDiffDeg(90, 270)).toBe(180);
    for (let aDeg = -720; aDeg <= 720; aDeg += 7.5) {
      for (let bDeg = -720; bDeg <= 720; bDeg += 22.5) {
        const diffDeg = angleDiffDeg(aDeg, bDeg);
        expect(diffDeg).toBeGreaterThan(-180);
        expect(diffDeg).toBeLessThanOrEqual(180);
        // equal to a - b modulo a whole number of turns
        const turns = (aDeg - bDeg - diffDeg) / 360;
        expect(Math.abs(turns - Math.round(turns))).toBeLessThan(1e-9);
      }
    }
  });

  it('handles inputs outside [0, 360) and returns +0 for equal directions', () => {
    expect(angleDiffDeg(725, 5)).toBe(0);
    expect(angleDiffDeg(0, 360)).toBe(0);
    expect(Object.is(angleDiffDeg(0, 360), 0)).toBe(true);
    expect(angleDiffDeg(-90, 270)).toBe(0);
    expect(angleDiffDeg(-10, 10)).toBe(-20);
  });
});

describe('cosinePowerExponent', () => {
  it('is ln(0.5) / ln(cos(beamwidth / 2))', () => {
    expect(cosinePowerExponent(30)).toBeCloseTo(19.993727358517113, 9);
    expect(cosinePowerExponent(60)).toBeCloseTo(4.81884167930642, 10);
    expect(cosinePowerExponent(90)).toBeCloseTo(2, 12); // cos^2 has a 90 deg half-power beamwidth
    expect(cosinePowerExponent(120)).toBeCloseTo(1, 12); // cos(60 deg) = 1/2
  });

  it('gets larger as the beam narrows', () => {
    expect(cosinePowerExponent(10)).toBeGreaterThan(cosinePowerExponent(30));
    expect(cosinePowerExponent(30)).toBeGreaterThan(cosinePowerExponent(60));
  });

  it('has defined limits instead of NaN', () => {
    expect(cosinePowerExponent(0)).toBe(Infinity);
    expect(cosinePowerExponent(-20)).toBe(Infinity);
    expect(cosinePowerExponent(180)).toBe(0);
    expect(cosinePowerExponent(400)).toBe(0);
  });
});

describe('antennaGainDbi', () => {
  it('is constant for an omni antenna whatever the direction or boresight', () => {
    for (let bearing = 0; bearing < 360; bearing += 15) {
      expect(antennaGainDbi(OMNI, 0, bearing)).toBe(2.5);
      expect(antennaGainDbi(OMNI, 137, bearing)).toBe(2.5);
    }
  });

  it('gives the peak gain on boresight', () => {
    expect(antennaGainDbi(DIRECTIONAL, 0, 0)).toBe(10);
    expect(antennaGainDbi(DIRECTIONAL, 73.5, 73.5)).toBe(10);
    expect(antennaGainDbi(DIRECTIONAL, 0, 360)).toBe(10);
  });

  it('is 3.01 dB down at +/- half the beamwidth', () => {
    expect(antennaGainDbi(DIRECTIONAL, 90, 105)).toBeCloseTo(10 - HALF_POWER_DB, 9);
    expect(antennaGainDbi(DIRECTIONAL, 90, 75)).toBeCloseTo(10 - HALF_POWER_DB, 9);
    for (const beamwidthDeg of [10, 30, 45, 60, 90, 120]) {
      const antenna: DirectionalAntennaSpec = { kind: 'directional', gainDbi: 6, beamwidthDeg, frontToBackDb: 40 };
      expect(antennaGainDbi(antenna, 200, 200 + beamwidthDeg / 2)).toBeCloseTo(6 - HALF_POWER_DB, 9);
      expect(antennaGainDbi(antenna, 200, 200 - beamwidthDeg / 2)).toBeCloseTo(6 - HALF_POWER_DB, 9);
    }
  });

  it('follows gain + 10 n log10(cos(offset)) inside the main lobe', () => {
    // n(30 deg) = 19.9937; offset 10 deg: 10 + 199.937 * log10(cos 10 deg) = 8.6707 dBi
    expect(antennaGainDbi(DIRECTIONAL, 0, 10)).toBeCloseTo(8.670708833129758, 9);
    expect(antennaGainDbi(DIRECTIONAL, 0, 350)).toBeCloseTo(8.670708833129758, 9);
    // offset 40 deg: -13.14 dBi, still above the -15 dBi floor
    expect(antennaGainDbi(DIRECTIONAL, 0, 40)).toBeCloseTo(-13.141946355587354, 9);
    const wide: DirectionalAntennaSpec = { kind: 'directional', gainDbi: 0, beamwidthDeg: 60, frontToBackDb: 30 };
    expect(antennaGainDbi(wide, 0, 45)).toBeCloseTo(-7.253079449135116, 9);
  });

  it('is floored at gain - frontToBack, which is also the gain to the side and behind', () => {
    const floorDbi = 10 - 25;
    expect(antennaGainDbi(DIRECTIONAL, 0, 45)).toBe(floorDbi); // pattern would be -20 dBi here
    expect(antennaGainDbi(DIRECTIONAL, 0, 89.9)).toBe(floorDbi);
    expect(antennaGainDbi(DIRECTIONAL, 0, 90)).toBe(floorDbi);
    expect(antennaGainDbi(DIRECTIONAL, 0, 135)).toBe(floorDbi);
    expect(antennaGainDbi(DIRECTIONAL, 0, 180)).toBe(floorDbi);
    expect(antennaGainDbi(DIRECTIONAL, 0, 270)).toBe(floorDbi);
    for (let bearing = 0; bearing < 360; bearing += 1) {
      const gainDbi = antennaGainDbi(DIRECTIONAL, 222, bearing);
      expect(gainDbi).toBeGreaterThanOrEqual(floorDbi);
      expect(gainDbi).toBeLessThanOrEqual(10);
    }
  });

  it('is symmetric about boresight and falls monotonically to the floor', () => {
    let previousDbi = antennaGainDbi(DIRECTIONAL, 40, 40);
    for (let offsetDeg = 1; offsetDeg <= 180; offsetDeg += 1) {
      const right = antennaGainDbi(DIRECTIONAL, 40, 40 + offsetDeg);
      const left = antennaGainDbi(DIRECTIONAL, 40, 40 - offsetDeg);
      expect(left).toBeCloseTo(right, 9);
      expect(right).toBeLessThanOrEqual(previousDbi);
      previousDbi = right;
    }
    expect(previousDbi).toBe(-15);
  });

  it('wraps across north: boresight 350 deg, target at 5 deg is 15 deg off', () => {
    expect(antennaGainDbi(DIRECTIONAL, 350, 5)).toBeCloseTo(10 - HALF_POWER_DB, 9);
    expect(antennaGainDbi(DIRECTIONAL, 5, 350)).toBeCloseTo(10 - HALF_POWER_DB, 9);
    expect(antennaGainDbi(DIRECTIONAL, -10, 365)).toBeCloseTo(10 - HALF_POWER_DB, 9);
  });

  it('never returns NaN for extreme beamwidths', () => {
    const pencil: DirectionalAntennaSpec = { kind: 'directional', gainDbi: 20, beamwidthDeg: 0, frontToBackDb: 30 };
    expect(antennaGainDbi(pencil, 10, 10)).toBe(20);
    expect(antennaGainDbi(pencil, 10, 11)).toBe(-10);
    const hemisphere: DirectionalAntennaSpec = { kind: 'directional', gainDbi: 5, beamwidthDeg: 180, frontToBackDb: 12 };
    expect(antennaGainDbi(hemisphere, 0, 60)).toBe(5);
    expect(antennaGainDbi(hemisphere, 0, 120)).toBe(-7);
  });
});
