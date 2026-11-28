/**
 * Terrain diffraction: single knife-edge loss and the Deygout construction for
 * multiple edges.
 *
 * Pure functions, no DOM / rendering / worker dependencies.
 */
import type { DiffractionEdge, PathProfile } from '../data/types';

/** Speed of light in vacuum c (m/s). */
export const SPEED_OF_LIGHT_M_PER_S = 299_792_458;

/** The knife-edge approximation J(v) applies for v greater than this; below it the loss is 0. */
export const KNIFE_EDGE_MIN_V = -0.78;

/** The Deygout construction is limited to a main edge plus one edge on each side. */
export const MAX_DEYGOUT_EDGES = 3;

/** Wavelength lambda = c / f (m), with c = 299 792 458 m/s. */
export function wavelengthM(freqMhz: number): number {
  return SPEED_OF_LIGHT_M_PER_S / (freqMhz * 1e6);
}

/**
 * Fresnel-Kirchhoff diffraction parameter of a knife edge (dimensionless).
 *
 *   v = h * sqrt( (2 * (d1 + d2)) / (lambda * d1 * d2) )
 *
 * h is the height of the edge above the straight line joining the two ends of the
 * path (negative when the edge is below the line), d1 and d2 the distances from the
 * edge to each end; all in metres.
 *
 * Source: Recommendation ITU-R P.526 ("Propagation by diffraction"), single
 * knife-edge obstacle, geometrical parameter v.
 */
export function fresnelKirchhoffV(
  heightAboveRayM: number,
  d1M: number,
  d2M: number,
  lambdaM: number,
): number {
  return heightAboveRayM * Math.sqrt((2 * (d1M + d2M)) / (lambdaM * d1M * d2M));
}

/**
 * Diffraction loss of a single knife edge (dB).
 *
 *   J(v) = 6.9 + 20 log10( sqrt((v - 0.1)^2 + 1) + v - 0.1 )   for v > -0.78
 *   J(v) = 0                                                    otherwise
 *
 * Source: Recommendation ITU-R P.526, single knife-edge obstacle, approximation of
 * the knife-edge loss J(v) for v greater than -0.78. J(-0.78) by the formula is
 * about 0.004 dB, so the cut-off is continuous for practical purposes.
 */
export function knifeEdgeLossDb(v: number): number {
  if (!(v > KNIFE_EDGE_MIN_V)) return 0;
  const u = v - 0.1;
  return 6.9 + 20 * Math.log10(Math.sqrt(u * u + 1) + u);
}

/**
 * Index of the interior sample with the largest Fresnel-Kirchhoff parameter v on
 * the (sub-)path between samples `startIndex` and `endIndex`, whose end elevations
 * are `startElevM` and `endElevM`. Returns -1 when the sub-path has no interior
 * sample. Ties go to the sample nearest the start.
 *
 * For a fixed (sub-)path and wavelength, v_i = h_i * sqrt(2 d / (lambda d1_i d2_i))
 * is a strictly increasing function of score_i = h_i * |h_i| / (d1_i * d2_i)
 * (v = sqrt(2 d / lambda) * sign(score) * sqrt(|score|)), so the maximum is located
 * on the score, without a square root per sample. No allocation.
 */
function maxVSampleIndex(
  profile: PathProfile,
  startIndex: number,
  endIndex: number,
  startElevM: number,
  endElevM: number,
): number {
  const distM = profile.distM;
  const groundElevM = profile.groundElevM;
  const bulgeM = profile.bulgeM;
  const startDistM = distM[startIndex];
  const endDistM = distM[endIndex];
  const slope = (endElevM - startElevM) / (endDistM - startDistM);

  let bestIndex = -1;
  let bestScore = -Infinity;
  for (let i = startIndex + 1; i < endIndex; i += 1) {
    const d1M = distM[i] - startDistM;
    const d2M = endDistM - distM[i];
    const heightAboveRayM = groundElevM[i] + bulgeM[i] - (startElevM + slope * d1M);
    const score = (heightAboveRayM * Math.abs(heightAboveRayM)) / (d1M * d2M);
    if (score > bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }
  return bestIndex;
}

/**
 * The dominant knife edge of one (sub-)path, or null when the sub-path has no
 * interior sample or its largest v does not exceed the -0.78 cut-off.
 */
function dominantEdge(
  profile: PathProfile,
  role: DiffractionEdge['role'],
  startIndex: number,
  endIndex: number,
  startElevM: number,
  endElevM: number,
  lambdaM: number,
): DiffractionEdge | null {
  const index = maxVSampleIndex(profile, startIndex, endIndex, startElevM, endElevM);
  if (index < 0) return null;

  const distM = profile.distM;
  const startDistM = distM[startIndex];
  const endDistM = distM[endIndex];
  const d1M = distM[index] - startDistM;
  const d2M = endDistM - distM[index];
  const slope = (endElevM - startElevM) / (endDistM - startDistM);
  const groundElevM = profile.groundElevM[index];
  const heightAboveRayM = groundElevM + profile.bulgeM[index] - (startElevM + slope * d1M);
  const v = fresnelKirchhoffV(heightAboveRayM, d1M, d2M, lambdaM);
  if (!(v > KNIFE_EDGE_MIN_V)) return null;

  return {
    role,
    sampleIndex: index,
    distM: distM[index],
    groundElevM,
    heightAboveRayM,
    v,
    lossDb: knifeEdgeLossDb(v),
  };
}

/**
 * Multiple knife-edge diffraction loss by the Deygout construction, limited to
 * three edges (main edge plus one edge on each side), as a plain sum of the
 * single-edge losses.
 *
 * Obstacle elevations are e_i = groundElevM[i] + bulgeM[i] (terrain plus earth
 * bulge). For a (sub-)path between samples a and b with end elevations Ha and Hb,
 * every interior sample gets h = e_i - (straight line from Ha to Hb),
 * d1 = distM[i] - distM[a], d2 = distM[b] - distM[i] and v = fresnelKirchhoffV(...).
 *
 *  1. Full path (TX antenna to RX antenna): the interior sample with the largest v
 *     is the main edge. If its v <= -0.78 there is no edge and the loss is 0.
 *  2. TX-side sub-path (TX antenna to the top of the main edge) and RX-side
 *     sub-path (top of the main edge to the RX antenna): the sample with the
 *     largest v on each contributes J(v) when its v > -0.78.
 *
 * `maxEdges` (default 3): 1 keeps the main edge only; 2 keeps the main edge and
 * whichever secondary edge has the larger v; less than 1 disables diffraction.
 * Edges are returned in the order main, txSide, rxSide (those that exist), and
 * `heightAboveRayM` of each edge is measured against its own (sub-)path line.
 *
 * Source: J. Deygout, "Multiple knife-edge diffraction of microwaves", IEEE
 * Transactions on Antennas and Propagation, vol. AP-14, no. 4, 1966, with the
 * single-edge loss J(v) of Recommendation ITU-R P.526. The empirical correction
 * terms that some three-edge variants add to the sum are deliberately left out.
 *
 * Known behaviour of the plain sum on a densely sampled profile: where the ground
 * around the main edge is smooth (a rounded crest, or flat ground under a low
 * antenna), the samples next to the main edge lie almost on the sub-path lines
 * (v close to 0), so they are usually the ones picked as secondary edges and add
 * up to about 6 dB each.
 *
 * The edge search allocates nothing; only the returned object, its array and one
 * small object per reported edge are created.
 */
export function deygoutDiffraction(
  profile: PathProfile,
  freqMhz: number,
  maxEdges: number = MAX_DEYGOUT_EDGES,
): { totalLossDb: number; edges: DiffractionEdge[] } {
  const edges: DiffractionEdge[] = [];
  const lastIndex = profile.count - 1;
  if (!(maxEdges >= 1) || lastIndex < 2 || !(profile.totalDistM > 0)) {
    return { totalLossDb: 0, edges };
  }

  const lambdaM = wavelengthM(freqMhz);
  const txElevM = profile.txAntennaElevM;
  const rxElevM = profile.rxAntennaElevM;

  const mainEdge = dominantEdge(profile, 'main', 0, lastIndex, txElevM, rxElevM, lambdaM);
  if (mainEdge === null) return { totalLossDb: 0, edges };
  edges.push(mainEdge);
  let totalLossDb = mainEdge.lossDb;
  if (maxEdges < 2) return { totalLossDb, edges };

  const mainIndex = mainEdge.sampleIndex;
  const mainElevM = profile.groundElevM[mainIndex] + profile.bulgeM[mainIndex];
  let txSideEdge = dominantEdge(profile, 'txSide', 0, mainIndex, txElevM, mainElevM, lambdaM);
  let rxSideEdge = dominantEdge(profile, 'rxSide', mainIndex, lastIndex, mainElevM, rxElevM, lambdaM);
  if (maxEdges < 3 && txSideEdge !== null && rxSideEdge !== null) {
    // Room for one secondary edge only: keep the one with the larger v.
    if (rxSideEdge.v > txSideEdge.v) txSideEdge = null;
    else rxSideEdge = null;
  }
  if (txSideEdge !== null) {
    edges.push(txSideEdge);
    totalLossDb += txSideEdge.lossDb;
  }
  if (rxSideEdge !== null) {
    edges.push(rxSideEdge);
    totalLossDb += rxSideEdge.lossDb;
  }
  return { totalLossDb, edges };
}
