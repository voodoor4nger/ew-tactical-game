/**
 * Foliage (vegetation) loss along a path profile.
 *
 * Pure functions, no DOM / rendering / worker dependencies. The gamma / A_max
 * values come from a config table that is game-tuned, not authoritative.
 */
import { LandCover } from '../data/types';
import type { PathProfile, VegetationBand, VegetationTable } from '../data/types';

// The two land-cover classes that carry vegetation loss (module constants: they are
// compared against every profile sample).
const LIGHT_WOODLAND = LandCover.LightWoodland;
const DENSE_FOREST = LandCover.DenseForest;

/**
 * Margin (m) of the canopy test. A ray counts as below the canopy top only when it
 * is more than this far below it, so a ray exactly AT the canopy top is above the
 * vegetation whatever the rounding of the elevations. Without it an antenna whose
 * height equals the canopy height was in or out of the vegetation depending on its
 * ground elevation: (ground + 15) - ground is 14.999999999999972 for some ground
 * values. One nanometre is far above the float64 rounding of elevations on any
 * terrain (about 1e-13 m at 1 km) and far below anything physical.
 */
export const CANOPY_HEIGHT_TOLERANCE_M = 1e-9;

/**
 * Excess attenuation of a path that runs `vegDistM` metres through vegetation (dB).
 *
 *   A_veg_dB = A_max * (1 - exp(-d_veg_m * gamma / A_max))
 *
 * gamma is the specific attenuation for very short vegetated paths (dB/m) and
 * A_max the maximum (saturated) attenuation (dB). The loss grows as gamma * d for
 * short paths and saturates at A_max for long ones.
 *
 * Source: Recommendation ITU-R P.833 ("Attenuation in vegetation"), exponential
 * model for a terrestrial path with one terminal in woodland.
 *
 * Returns exactly 0 for zero (or negative) vegetation distance and for A_max <= 0.
 */
export function vegetationLossDb(vegDistM: number, gammaDbPerM: number, aMaxDb: number): number {
  if (!(vegDistM > 0) || !(aMaxDb > 0)) return 0;
  return aMaxDb * (1 - Math.exp(-(vegDistM * gammaDbPerM) / aMaxDb));
}

/**
 * Loss of a path that crosses both vegetation classes (dB), as a two-stage cascade
 * of the ITU-R P.833 exponential model.
 *
 * The single-class formula A = A_max * (1 - exp(-gamma * d / A_max)) is the solution
 * of dA/dd = gamma * (1 - A / A_max): attenuation grows at gamma dB/m and levels off
 * at A_max. For two classes the same law is applied twice, the class with the
 * smaller A_max first:
 *
 *   A_1   = A_maxLo * (1 - exp(-gammaLo * dLo / A_maxLo))               (spec formula)
 *   loss  = A_maxHi - (A_maxHi - A_1) * exp(-gammaHi * dHi / A_maxHi)   (continues from A_1)
 *
 * (a game simplification, not part of the Recommendation). Properties:
 *  - with only one class present it is exactly `vegetationLossDb` for that class;
 *  - it never decreases when either distance grows, so more vegetation never means
 *    less loss, and it is never below either class's loss on its own;
 *  - it never exceeds the larger A_max;
 *  - it depends only on the two distances, not on the order in which the classes
 *    are met along the path, so a link has the same loss in both directions.
 * Zero vegetation distance gives exactly 0 dB.
 */
export function mixedVegetationLossDb(
  lightDistM: number,
  lightGammaDbPerM: number,
  lightAMaxDb: number,
  denseDistM: number,
  denseGammaDbPerM: number,
  denseAMaxDb: number,
): number {
  const lightPresent = lightDistM > 0 && lightAMaxDb > 0;
  const densePresent = denseDistM > 0 && denseAMaxDb > 0;
  if (!lightPresent) return vegetationLossDb(denseDistM, denseGammaDbPerM, denseAMaxDb);
  if (!densePresent) return vegetationLossDb(lightDistM, lightGammaDbPerM, lightAMaxDb);

  // Cascade in order of ascending A_max, so that the first stage can never exceed
  // the saturation level of the second.
  const lightFirst = lightAMaxDb <= denseAMaxDb;
  const firstLossDb = lightFirst
    ? vegetationLossDb(lightDistM, lightGammaDbPerM, lightAMaxDb)
    : vegetationLossDb(denseDistM, denseGammaDbPerM, denseAMaxDb);
  const secondDistM = lightFirst ? denseDistM : lightDistM;
  const secondGammaDbPerM = lightFirst ? denseGammaDbPerM : lightGammaDbPerM;
  const secondAMaxDb = lightFirst ? denseAMaxDb : lightAMaxDb;
  return (
    secondAMaxDb -
    (secondAMaxDb - firstLossDb) * Math.exp(-(secondDistM * secondGammaDbPerM) / secondAMaxDb)
  );
}

function bandsForClass(table: VegetationTable, landCover: number): readonly VegetationBand[] | null {
  const classes = table.classes;
  for (let i = 0; i < classes.length; i += 1) {
    if (classes[i].landCover === landCover) return classes[i].bands;
  }
  return null;
}

/**
 * gamma (dB/m) and A_max (dB) of a land-cover class at a frequency, or null for
 * classes that have no entry in the table (open ground, water, built-up, ...).
 *
 *  - inside one of the class's bands (freqMin <= f <= freqMax): that band's values;
 *  - between two bands: linear interpolation in log10(f) between the upper edge of
 *    the lower band and the lower edge of the upper band;
 *  - below the lowest band or above the highest: the nearest band's values.
 *
 * Bands must be sorted by ascending frequency and must not overlap.
 */
export function vegetationParams(
  table: VegetationTable,
  landCover: number,
  freqMhz: number,
): { gammaDbPerM: number; aMaxDb: number } | null {
  const bands = bandsForClass(table, landCover);
  if (bands === null || bands.length === 0) return null;

  let lower = bands[0];
  if (freqMhz <= lower.freqMaxMhz) {
    // Inside the lowest band, or below it (clamped).
    return { gammaDbPerM: lower.gammaDbPerM, aMaxDb: lower.aMaxDb };
  }
  for (let i = 1; i < bands.length; i += 1) {
    const upper = bands[i];
    if (freqMhz < upper.freqMinMhz) {
      // In the gap between two bands (lower.freqMaxMhz < f < upper.freqMinMhz).
      const logLowerEdge = Math.log10(lower.freqMaxMhz);
      const fraction =
        (Math.log10(freqMhz) - logLowerEdge) / (Math.log10(upper.freqMinMhz) - logLowerEdge);
      return {
        gammaDbPerM: lower.gammaDbPerM + (upper.gammaDbPerM - lower.gammaDbPerM) * fraction,
        aMaxDb: lower.aMaxDb + (upper.aMaxDb - lower.aMaxDb) * fraction,
      };
    }
    if (freqMhz <= upper.freqMaxMhz) {
      return { gammaDbPerM: upper.gammaDbPerM, aMaxDb: upper.aMaxDb };
    }
    lower = upper;
  }
  // Above the highest band (clamped).
  return { gammaDbPerM: lower.gammaDbPerM, aMaxDb: lower.aMaxDb };
}

/**
 * Vegetation class of one profile sample: the sample's land-cover class when it is
 * light woodland (1) or dense forest (2) AND the ray is below the canopy top there,
 * i.e. rayElevM - (groundElevM + bulgeM) < canopyHeightM; otherwise 0. The strict
 * comparison is made with the `CANOPY_HEIGHT_TOLERANCE_M` margin, so that a ray
 * exactly at the canopy top is consistently not in vegetation.
 *
 * Samples where the ray is below the ground (terrain-blocked) count as well: a
 * simple, monotonic stand-in for the trees on the obstructing crest, bounded by the
 * saturation at A_max.
 */
function vegetationClassAtSample(profile: PathProfile, index: number, canopyHeightM: number): number {
  const landCover = profile.landCover[index];
  if (landCover !== LIGHT_WOODLAND && landCover !== DENSE_FOREST) return 0;
  const rayHeightAboveGroundM =
    profile.rayElevM[index] - (profile.groundElevM[index] + profile.bulgeM[index]);
  return rayHeightAboveGroundM < canopyHeightM - CANOPY_HEIGHT_TOLERANCE_M ? landCover : 0;
}

/**
 * Per-sample vegetation mask of a profile: the land-cover class (1 = light
 * woodland, 2 = dense forest) where the sample counts as "in vegetation" (see
 * `vegetationAlongProfile`), else 0. Useful for shading the vegetated segments of
 * a profile chart.
 *
 * Writes the first `profile.count` entries of `out` when it is given and long
 * enough (entries beyond that are left alone); otherwise allocates a new array of
 * exactly `profile.count` entries.
 */
export function vegetationSampleMask(
  profile: PathProfile,
  canopyHeightM: number,
  out?: Uint8Array,
): Uint8Array {
  const count = profile.count;
  const mask = out !== undefined && out.length >= count ? out : new Uint8Array(count);
  for (let i = 0; i < count; i += 1) {
    mask[i] = vegetationClassAtSample(profile, i, canopyHeightM);
  }
  return mask;
}

/**
 * Foliage loss along a profile.
 *
 * d_veg is the path length over which the ray passes below the canopy top
 * (`table.canopyHeightM`, 15 m in the spec) above woodland / forest cells. Every
 * sample stands for `stepM` of path, except the two end samples which stand for
 * `stepM / 2`, so a path entirely inside vegetation gets d_veg = totalDistM.
 * Light-woodland and dense-forest lengths are accumulated separately and combined
 * by `mixedVegetationLossDb` with the table values at `freqMhz`. A class without a
 * table entry contributes its length to the reported distances but no loss.
 *
 * The sample loop allocates nothing.
 */
export function vegetationAlongProfile(
  profile: PathProfile,
  table: VegetationTable,
  freqMhz: number,
): { lossDb: number; vegDistM: number; lightDistM: number; denseDistM: number } {
  const count = profile.count;
  const lastIndex = count - 1;
  const canopyHeightM = table.canopyHeightM;

  // Path length per class, counted in half steps (end samples weigh one half step).
  let lightHalfSteps = 0;
  let denseHalfSteps = 0;
  for (let i = 0; i < count; i += 1) {
    const vegetationClass = vegetationClassAtSample(profile, i, canopyHeightM);
    if (vegetationClass === 0) continue;
    const halfSteps = i === 0 || i === lastIndex ? 1 : 2;
    if (vegetationClass === LIGHT_WOODLAND) lightHalfSteps += halfSteps;
    else denseHalfSteps += halfSteps;
  }

  const halfStepM = 0.5 * profile.stepM;
  const lightDistM = lightHalfSteps * halfStepM;
  const denseDistM = denseHalfSteps * halfStepM;
  const vegDistM = lightDistM + denseDistM;
  if (!(vegDistM > 0)) {
    return { lossDb: 0, vegDistM: 0, lightDistM: 0, denseDistM: 0 };
  }

  const lightParams = lightDistM > 0 ? vegetationParams(table, LIGHT_WOODLAND, freqMhz) : null;
  const denseParams = denseDistM > 0 ? vegetationParams(table, DENSE_FOREST, freqMhz) : null;
  const lossDb = mixedVegetationLossDb(
    lightParams !== null ? lightDistM : 0,
    lightParams !== null ? lightParams.gammaDbPerM : 0,
    lightParams !== null ? lightParams.aMaxDb : 0,
    denseParams !== null ? denseDistM : 0,
    denseParams !== null ? denseParams.gammaDbPerM : 0,
    denseParams !== null ? denseParams.aMaxDb : 0,
  );
  return { lossDb, vegDistM, lightDistM, denseDistM };
}
