/**
 * Terrain path profile between two stations, with earth curvature.
 *
 * Pure functions, no DOM / rendering / worker dependencies. The profile is a struct
 * of typed arrays that can be reused as a scratch workspace across calls.
 */
import type { PathProfile, Station, Terrain } from '../data/types';
import { sampleElevationM, sampleLandCover } from '../terrain/sample';

/** Mean earth radius R (m), as fixed by the game spec (6371 km). */
export const EARTH_RADIUS_M = 6_371_000;

/**
 * Effective-earth-radius factor k for the standard atmosphere.
 *
 * Source: the effective Earth radius concept (defined in Recommendation ITU-R P.310,
 * treated in ITU-R P.834, "Effects of tropospheric refraction on radiowave
 * propagation"): with the standard refractivity gradient, rays can be drawn as
 * straight lines over an earth whose radius is k = 4/3 times the real one (about
 * 8500 km).
 */
export const DEFAULT_K_FACTOR = 4 / 3;

/**
 * Earth bulge (m): height of the effective-earth surface above the straight chord
 * joining the two path ends, at a point d1 from one end and d2 from the other.
 *
 *   bulge_m = (d1_m * d2_m) / (2 * k * R_m)
 *
 * Source: standard path-profile geometry on an effective earth of radius k * R
 * (ITU-R P.834 effective Earth radius, k = 4/3 by default). The bulge relative to
 * any chord of the same arc is the same parabola, so adding the full-path bulge
 * to the terrain once is also exact for every sub-path.
 */
export function earthBulgeM(d1M: number, d2M: number, kFactor: number = DEFAULT_K_FACTOR): number {
  return (d1M * d2M) / (2 * kFactor * EARTH_RADIUS_M);
}

/**
 * Number of profile samples for a path of the given horizontal length:
 * max(2, ceil(dist / cell) + 1), so the spacing never exceeds one terrain cell.
 */
export function profileSampleCount(totalDistM: number, cellSizeM: number): number {
  return Math.max(2, Math.ceil(totalDistM / cellSizeM) + 1);
}

/**
 * Allocate an empty profile whose arrays can hold `capacity` samples (at least 2).
 * `count` is 0 until `buildPathProfile` fills it.
 */
export function createPathProfile(capacity: number): PathProfile {
  const length = Math.max(2, Math.ceil(capacity));
  return {
    count: 0,
    totalDistM: 0,
    stepM: 0,
    txAntennaElevM: 0,
    rxAntennaElevM: 0,
    distM: new Float64Array(length),
    groundElevM: new Float64Array(length),
    bulgeM: new Float64Array(length),
    rayElevM: new Float64Array(length),
    landCover: new Uint8Array(length),
  };
}

/** Number of samples the profile's arrays can hold (the shortest array decides). */
export function pathProfileCapacity(profile: PathProfile): number {
  return Math.min(
    profile.distM.length,
    profile.groundElevM.length,
    profile.bulgeM.length,
    profile.rayElevM.length,
    profile.landCover.length,
  );
}

/**
 * Grow a workspace profile in place so that it can hold `capacity` samples. The
 * arrays are replaced (at least doubling, so repeated growth is amortised) and
 * their previous contents are discarded; nothing happens when it is already big
 * enough.
 */
export function ensurePathProfileCapacity(profile: PathProfile, capacity: number): void {
  const currentCapacity = pathProfileCapacity(profile);
  if (currentCapacity >= capacity) return;
  const length = Math.max(2, Math.ceil(capacity), 2 * currentCapacity);
  profile.count = 0;
  profile.distM = new Float64Array(length);
  profile.groundElevM = new Float64Array(length);
  profile.bulgeM = new Float64Array(length);
  profile.rayElevM = new Float64Array(length);
  profile.landCover = new Uint8Array(length);
}

/**
 * Sample the terrain along the straight TX -> RX line.
 *
 *  - `profileSampleCount` samples, evenly spaced, index 0 at the TX and the last
 *    index at the RX (spacing at most one terrain cell);
 *  - ground elevation by bilinear interpolation, land cover by nearest cell;
 *  - antenna elevation = ground elevation at the station + its antenna height;
 *  - `rayElevM` is the straight line between the two antenna elevations;
 *  - `bulgeM[i] = earthBulgeM(distM[i], totalDistM - distM[i], kFactor)`.
 *
 * The obstacle elevation the ray has to clear at sample i is
 * `groundElevM[i] + bulgeM[i]`.
 *
 * Reciprocity: the world position of every interior sample is interpolated from a
 * canonical end of the path (the station with the smaller yM, then the smaller xM),
 * whichever station transmits. The profiles A -> B and B -> A therefore sample the
 * terrain at bit-identical points, in mirrored order, and get identical ground
 * elevations and land-cover classes. Interpolating from the TX instead would move
 * a sample by one ulp between the two directions, enough to change its nearest
 * cell when it lies exactly on a cell boundary (stations on cell corners or cell
 * centres), which made the vegetation loss depend on the direction of the link.
 *
 * `workspace` is filled and returned when its arrays are long enough; otherwise a
 * new profile is allocated and the workspace is left untouched. The sampling loop
 * allocates nothing.
 */
export function buildPathProfile(
  tx: Station,
  rx: Station,
  terrain: Terrain,
  kFactor: number = DEFAULT_K_FACTOR,
  workspace?: PathProfile,
): PathProfile {
  const txXM = tx.xM;
  const txYM = tx.yM;
  const dxM = rx.xM - txXM;
  const dyM = rx.yM - txYM;
  const totalDistM = Math.sqrt(dxM * dxM + dyM * dyM);
  const count = profileSampleCount(totalDistM, terrain.cellSizeM);
  const lastIndex = count - 1;

  const profile =
    workspace !== undefined && pathProfileCapacity(workspace) >= count
      ? workspace
      : createPathProfile(count);
  const distM = profile.distM;
  const groundElevM = profile.groundElevM;
  const bulgeM = profile.bulgeM;
  const rayElevM = profile.rayElevM;
  const landCover = profile.landCover;

  const txGroundElevM = sampleElevationM(terrain, txXM, txYM);
  const rxGroundElevM = sampleElevationM(terrain, rx.xM, rx.yM);
  const txAntennaElevM = txGroundElevM + tx.antennaHeightM;
  const rxAntennaElevM = rxGroundElevM + rx.antennaHeightM;
  const antennaRiseM = rxAntennaElevM - txAntennaElevM;

  // Canonical end of the path for the sample positions (see "Reciprocity" above).
  // a - b is exactly -(b - a) in IEEE arithmetic, so both directions use the same
  // origin and the same span, and each sample its fraction counted from that origin.
  const txIsOrigin = txYM < rx.yM || (txYM === rx.yM && txXM <= rx.xM);
  const originXM = txIsOrigin ? txXM : rx.xM;
  const originYM = txIsOrigin ? txYM : rx.yM;
  const spanXM = txIsOrigin ? dxM : -dxM;
  const spanYM = txIsOrigin ? dyM : -dyM;

  profile.count = count;
  profile.totalDistM = totalDistM;
  profile.stepM = totalDistM / lastIndex;
  profile.txAntennaElevM = txAntennaElevM;
  profile.rxAntennaElevM = rxAntennaElevM;

  // The two end samples are written explicitly so that they sit exactly on the
  // stations (no accumulated rounding), with zero bulge and the antenna elevations.
  distM[0] = 0;
  groundElevM[0] = txGroundElevM;
  bulgeM[0] = 0;
  rayElevM[0] = txAntennaElevM;
  landCover[0] = sampleLandCover(terrain, txXM, txYM);

  for (let i = 1; i < lastIndex; i += 1) {
    const fraction = i / lastIndex;
    const originFraction = (txIsOrigin ? i : lastIndex - i) / lastIndex;
    const xM = originXM + spanXM * originFraction;
    const yM = originYM + spanYM * originFraction;
    const d1M = totalDistM * fraction;
    distM[i] = d1M;
    groundElevM[i] = sampleElevationM(terrain, xM, yM);
    bulgeM[i] = earthBulgeM(d1M, totalDistM - d1M, kFactor);
    rayElevM[i] = txAntennaElevM + antennaRiseM * fraction;
    landCover[i] = sampleLandCover(terrain, xM, yM);
  }

  distM[lastIndex] = totalDistM;
  groundElevM[lastIndex] = rxGroundElevM;
  bulgeM[lastIndex] = 0;
  rayElevM[lastIndex] = rxAntennaElevM;
  landCover[lastIndex] = sampleLandCover(terrain, rx.xM, rx.yM);

  return profile;
}
