/**
 * Bearings and antenna azimuth patterns.
 *
 * Pure functions, no DOM / rendering / worker dependencies. Bearings are degrees
 * clockwise from north, where north is -y (up on the map) and east is +x.
 * The elevation pattern is out of scope.
 */
import type { AntennaSpec } from '../data/types';

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/**
 * Bearing from one world position to another: degrees clockwise from north
 * (north = -y), in [0, 360). Coincident points give 0.
 */
export function bearingDeg(fromXM: number, fromYM: number, toXM: number, toYM: number): number {
  const eastM = toXM - fromXM;
  const northM = fromYM - toYM; // +y points south on the map
  if (eastM === 0 && northM === 0) return 0;
  const angleDeg = Math.atan2(eastM, northM) * RAD_TO_DEG; // (-180, 180]
  if (angleDeg >= 0) return angleDeg;
  const wrappedDeg = angleDeg + 360; // can round up to exactly 360 for a tiny negative angle
  return wrappedDeg < 360 ? wrappedDeg : 0;
}

/** Signed smallest difference aDeg - bDeg between two directions, in (-180, 180]. */
export function angleDiffDeg(aDeg: number, bDeg: number): number {
  let diffDeg = (aDeg - bDeg) % 360; // (-360, 360)
  if (diffDeg > 180) diffDeg -= 360;
  else if (diffDeg <= -180) diffDeg += 360;
  return diffDeg === 0 ? 0 : diffDeg; // never -0
}

/**
 * Exponent n of the cosine-power pattern G(theta) = cos(theta)^n (in power) whose
 * full half-power beamwidth is `beamwidthDeg`:
 *
 *   cos(beamwidth / 2)^n = 1/2   =>   n = ln(0.5) / ln(cos(beamwidth / 2))
 *
 * (a common analytic approximation of a directional main lobe, not taken from a
 * standard). A beamwidth of 90 deg gives n = 2. Limits: a beamwidth <= 0 gives
 * +Infinity (a pencil beam), a beamwidth >= 180 deg gives 0 (flat front
 * hemisphere).
 */
export function cosinePowerExponent(beamwidthDeg: number): number {
  if (!(beamwidthDeg > 0)) return Infinity;
  if (beamwidthDeg >= 180) return 0;
  return Math.log(0.5) / Math.log(Math.cos(0.5 * beamwidthDeg * DEG_TO_RAD));
}

/**
 * Antenna gain (dBi) in the direction `bearingToOtherDeg`, for an antenna whose
 * boresight points at `boresightAzimuthDeg` (both degrees clockwise from north).
 *
 *  - omni: the constant `gainDbi`, whatever the direction;
 *  - directional: with offset = |angleDiffDeg(bearingToOther, boresight)|,
 *      G = gainDbi + 10 * n * log10(cos(offset))    for offset < 90 deg,
 *    n = cosinePowerExponent(beamwidthDeg), so the gain is 3.01 dB below the peak
 *    at +/- beamwidth / 2. The result is floored at gainDbi - frontToBackDb, which
 *    is also the gain for offset >= 90 deg (side and back lobes).
 */
export function antennaGainDbi(
  antenna: AntennaSpec,
  boresightAzimuthDeg: number,
  bearingToOtherDeg: number,
): number {
  if (antenna.kind === 'omni') return antenna.gainDbi;

  const peakGainDbi = antenna.gainDbi;
  const floorGainDbi = peakGainDbi - antenna.frontToBackDb;
  const offsetDeg = Math.abs(angleDiffDeg(bearingToOtherDeg, boresightAzimuthDeg));
  if (offsetDeg === 0) return peakGainDbi;
  if (!(offsetDeg < 90)) return floorGainDbi;

  const exponent = cosinePowerExponent(antenna.beamwidthDeg);
  const gainDbi = peakGainDbi + 10 * exponent * Math.log10(Math.cos(offsetDeg * DEG_TO_RAD));
  return gainDbi > floorGainDbi ? gainDbi : floorGainDbi;
}
