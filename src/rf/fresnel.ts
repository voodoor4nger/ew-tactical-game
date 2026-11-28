/**
 * First Fresnel zone radius and Fresnel clearance of a path profile.
 *
 * Pure functions, no DOM / rendering / worker dependencies.
 */
import type { PathProfile } from '../data/types';

/**
 * A path counts as obstructed when the direct ray clears the terrain by less than
 * this fraction of the first Fresnel zone radius (the usual "0.6 F1" rule). A
 * clearance of 0.6 r1 corresponds to a Fresnel-Kirchhoff parameter v of about
 * -0.85, just beyond the v = -0.78 cut-off below which the knife-edge loss J(v) is
 * taken as 0 dB: a path that is clear by this rule never has diffraction loss.
 */
export const FRESNEL_CLEARANCE_THRESHOLD = 0.6;

/**
 * Radius of the first Fresnel zone (m) at a point d1 from one end of the path and
 * d2 from the other.
 *
 *   r1_m = 17.32 * sqrt((d1_km * d2_km) / (f_GHz * (d1_km + d2_km)))
 *
 * Source: first Fresnel ellipsoid, r1 = sqrt(lambda * d1 * d2 / (d1 + d2)), as used
 * throughout Recommendation ITU-R P.526 ("Propagation by diffraction"); 17.32 is
 * sqrt(300) for distances in km, frequency in GHz and c taken as 3e8 m/s.
 *
 * The bare formula: 0 at either end of the path, NaN when d1 + d2 is 0.
 */
export function fresnelRadiusM(d1Km: number, d2Km: number, freqGhz: number): number {
  return 17.32 * Math.sqrt((d1Km * d2Km) / (freqGhz * (d1Km + d2Km)));
}

/**
 * Minimum Fresnel clearance ratio along a profile:
 *
 *   ratio_i = clearance_i / r1_i,
 *   clearance_i = rayElevM[i] - (groundElevM[i] + bulgeM[i])
 *
 * taken over the INTERIOR samples only (r1 is 0 at both ends). A negative ratio
 * means the straight ray is below terrain + earth bulge at that sample.
 *
 * Returns the minimum ratio, the distance from the TX at which it occurs and the
 * sample index. When there is no interior sample (or the path has no length):
 * minRatio = +Infinity, minRatioDistM = 0, minRatioIndex = -1.
 */
export function minFresnelClearance(
  profile: PathProfile,
  freqMhz: number,
): { minRatio: number; minRatioDistM: number; minRatioIndex: number } {
  const lastIndex = profile.count - 1;
  const totalDistM = profile.totalDistM;
  const distM = profile.distM;
  const groundElevM = profile.groundElevM;
  const bulgeM = profile.bulgeM;
  const rayElevM = profile.rayElevM;

  let minIndex = -1;
  if (totalDistM > 0) {
    // ratio_i = clearance_i / (17.32 * sqrt(d1 * d2 / (f * d))) is, for a fixed path
    // and frequency, a strictly increasing function of
    //   score_i = clearance_i * |clearance_i| / (d1_i * d2_i)
    // (ratio = const * sign(score) * sqrt(|score|), const > 0). The minimum is
    // therefore located on the score, without a square root per sample; the ratio
    // itself is then evaluated once with the exact formula.
    let minScore = Infinity;
    for (let i = 1; i < lastIndex; i += 1) {
      const d1M = distM[i];
      const clearanceM = rayElevM[i] - (groundElevM[i] + bulgeM[i]);
      const score = (clearanceM * Math.abs(clearanceM)) / (d1M * (totalDistM - d1M));
      if (score < minScore) {
        minScore = score;
        minIndex = i;
      }
    }
  }
  if (minIndex < 0) {
    return { minRatio: Infinity, minRatioDistM: 0, minRatioIndex: -1 };
  }

  const d1M = distM[minIndex];
  const d2M = totalDistM - d1M;
  const clearanceM = rayElevM[minIndex] - (groundElevM[minIndex] + bulgeM[minIndex]);
  const r1M = fresnelRadiusM(d1M / 1000, d2M / 1000, freqMhz / 1000);
  return { minRatio: clearanceM / r1M, minRatioDistM: d1M, minRatioIndex: minIndex };
}
