/**
 * Geolocation fix from lines of bearing: iterative weighted least squares in
 * local metres, with the covariance, the 95 % error ellipse and CEP50. Pure.
 *
 * A bearing theta (clockwise from north, north = -y) from (x_i, y_i) to the target
 * (X, Y) is atan2(X - x_i, y_i - Y). Each bearing is weighted by 1 / sigma^2.
 */
import { NON_LOS_BIAS_FACTOR } from './bearing';
import type { Lob } from './bearing';
import { crossingAngleDeg, gdopMPerDeg } from './gdop';

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/** Default time window: bearings older than this before the newest one are left out (s). */
export const FIX_WINDOW_S = 60;
/** Chi-square 95 % point for two degrees of freedom: scale of the 95 % ellipse. */
export const CHI2_95_2DOF = 5.991;
/** Crossing angle below which the player is warned (deg). */
export const CROSSING_WARNING_DEG = 30;
/**
 * Allowance for the unknown site bias of each bearing (deg), added in quadrature
 * to the random sigma the kit reports; doubled for bearings of 'degraded' quality,
 * matching the doubled site bias of a path that is not clear. Without it the ellipse would only describe
 * the random error and would be too small whenever a path is bent by terrain.
 */
export const FIX_BIAS_ALLOWANCE_DEG = 3;
const MAX_ITERATIONS = 30;
const CONVERGENCE_M = 0.01;

/** One bearing as the estimator needs it. */
export interface FixBearing {
  readonly originXM: number;
  readonly originYM: number;
  readonly bearingDeg: number;
  /** Total one-sigma uncertainty used for the weight (deg). */
  readonly sigmaDeg: number;
}

export interface FixSolution {
  readonly xM: number;
  readonly yM: number;
  /** Covariance of the position (m^2). */
  readonly covXX: number;
  readonly covXY: number;
  readonly covYY: number;
  /** 95 % error ellipse: semi-axes (m) and direction of the major axis (deg clockwise from north, 0 .. 180). */
  readonly semiMajorM: number;
  readonly semiMinorM: number;
  readonly orientationDeg: number;
  /** Area of the 95 % ellipse (km^2). */
  readonly areaKm2: number;
  /** Radius that contains the target with 50 % probability (m), by the 0.59 (sigma_a + sigma_b) approximation. */
  readonly cep50M: number;
  /** Position error per degree of bearing error from geometry alone (m/deg). */
  readonly gdopMPerDeg: number;
  /** Largest crossing angle between two of the bearings (deg, 0 .. 90). */
  readonly crossingAngleDeg: number;
  readonly bearingCount: number;
  readonly iterations: number;
}

/** A fix on a track as the mission stores it. */
export interface Fix extends FixSolution {
  /** F1, F2, ... */
  readonly id: string;
  readonly trackId: string;
  /** Mission time of the newest bearing used (s). */
  readonly timeS: number;
  readonly lobIds: readonly string[];
  /** True once the player has submitted it for scoring. */
  readonly nominated: boolean;
  /** Mission time of the nomination (s), or null. */
  readonly nominatedAtS: number | null;
  /** True when the emitter has moved since: the fix is stale. */
  readonly aged: boolean;
}

function wrapRad(angle: number): number {
  let wrapped = angle % (2 * Math.PI);
  if (wrapped > Math.PI) wrapped -= 2 * Math.PI;
  else if (wrapped <= -Math.PI) wrapped += 2 * Math.PI;
  return wrapped;
}

/**
 * Starting point: the weighted least-squares intersection of the bearing LINES
 * (each bearing constrains the target to the line through its origin; minimise
 * the weighted squared perpendicular distances). Null when the lines are parallel.
 */
function linearIntersection(bearings: readonly FixBearing[]): { xM: number; yM: number } | null {
  let a11 = 0;
  let a12 = 0;
  let a22 = 0;
  let b1 = 0;
  let b2 = 0;
  for (const bearing of bearings) {
    const theta = bearing.bearingDeg * DEG_TO_RAD;
    // Direction of the ray is (sin, -cos); its normal is (cos, sin).
    const nx = Math.cos(theta);
    const ny = Math.sin(theta);
    const weight = 1 / (bearing.sigmaDeg * bearing.sigmaDeg);
    a11 += weight * nx * nx;
    a12 += weight * nx * ny;
    a22 += weight * ny * ny;
    const projection = nx * bearing.originXM + ny * bearing.originYM;
    b1 += weight * nx * projection;
    b2 += weight * ny * projection;
  }
  const det = a11 * a22 - a12 * a12;
  if (!(Math.abs(det) > 1e-12 * (a11 + a22) * (a11 + a22))) return null;
  return { xM: (a22 * b1 - a12 * b2) / det, yM: (a11 * b2 - a12 * b1) / det };
}

/**
 * Weighted least-squares fix from two or more bearings taken from at least two
 * different places. Returns null when there is no usable intersection (fewer than
 * two bearings, a single origin, parallel bearings, or no convergence).
 *
 * Gauss-Newton on the bearing residuals; the covariance is (J^T W J)^-1 with
 * J in rad/m and W = diag(1 / sigma_i^2). The 95 % ellipse scales the principal
 * standard deviations by sqrt(5.991).
 */
export function solveFix(bearings: readonly FixBearing[]): FixSolution | null {
  if (bearings.length < 2) return null;
  const start = linearIntersection(bearings);
  if (start === null) return null;
  let xM = start.xM;
  let yM = start.yM;
  let n11 = 0;
  let n12 = 0;
  let n22 = 0;
  let iterations = 0;

  for (; iterations < MAX_ITERATIONS; iterations += 1) {
    n11 = 0;
    n12 = 0;
    n22 = 0;
    let g1 = 0;
    let g2 = 0;
    for (const bearing of bearings) {
      const eastM = xM - bearing.originXM;
      const northM = bearing.originYM - yM;
      const rangeSq = eastM * eastM + northM * northM;
      if (!(rangeSq > 1e-6)) return null; // the estimate sits on a sensor
      const predicted = Math.atan2(eastM, northM);
      const residual = wrapRad(bearing.bearingDeg * DEG_TO_RAD - predicted);
      // d(theta)/dX = north / r^2, d(theta)/dY = east / r^2 (Y grows southwards).
      const jx = northM / rangeSq;
      const jy = eastM / rangeSq;
      const sigmaRad = bearing.sigmaDeg * DEG_TO_RAD;
      const weight = 1 / (sigmaRad * sigmaRad);
      n11 += weight * jx * jx;
      n12 += weight * jx * jy;
      n22 += weight * jy * jy;
      g1 += weight * jx * residual;
      g2 += weight * jy * residual;
    }
    const det = n11 * n22 - n12 * n12;
    if (!(det > 0) || !Number.isFinite(det)) return null;
    const stepX = (n22 * g1 - n12 * g2) / det;
    const stepY = (n11 * g2 - n12 * g1) / det;
    xM += stepX;
    yM += stepY;
    if (!Number.isFinite(xM) || !Number.isFinite(yM)) return null;
    if (Math.hypot(stepX, stepY) < CONVERGENCE_M) {
      iterations += 1;
      break;
    }
  }

  const det = n11 * n22 - n12 * n12;
  if (!(det > 0)) return null;
  const covXX = n22 / det;
  const covXY = -n12 / det;
  const covYY = n11 / det;

  // Principal axes of the covariance.
  const mean = (covXX + covYY) / 2;
  const spread = Math.sqrt(((covXX - covYY) / 2) ** 2 + covXY * covXY);
  const lambdaMajor = mean + spread;
  const lambdaMinor = Math.max(0, mean - spread);
  // Eigenvector of the larger eigenvalue, as a bearing (clockwise from north, +y south).
  let vx: number;
  let vy: number;
  if (Math.abs(covXY) > 1e-12 * (covXX + covYY)) {
    vx = lambdaMajor - covYY;
    vy = covXY;
  } else if (covXX >= covYY) {
    vx = 1;
    vy = 0;
  } else {
    vx = 0;
    vy = 1;
  }
  let orientationDeg = Math.atan2(vx, -vy) * RAD_TO_DEG;
  orientationDeg = ((orientationDeg % 180) + 180) % 180;

  const sigmaMajorM = Math.sqrt(lambdaMajor);
  const sigmaMinorM = Math.sqrt(lambdaMinor);
  const scale = Math.sqrt(CHI2_95_2DOF);
  const semiMajorM = scale * sigmaMajorM;
  const semiMinorM = scale * sigmaMinorM;
  return {
    xM,
    yM,
    covXX,
    covXY,
    covYY,
    semiMajorM,
    semiMinorM,
    orientationDeg,
    areaKm2: (Math.PI * semiMajorM * semiMinorM) / 1e6,
    cep50M: 0.59 * (sigmaMajorM + sigmaMinorM),
    gdopMPerDeg: gdopMPerDeg(bearings, xM, yM),
    crossingAngleDeg: crossingAngleDeg(bearings),
    bearingCount: bearings.length,
    iterations,
  };
}

/** Site-bias allowance of one bearing (deg): doubled for a bearing the DF set reports as degraded. */
export function biasAllowanceOf(lob: Pick<Lob, 'quality'>, biasAllowanceDeg: number = FIX_BIAS_ALLOWANCE_DEG): number {
  return lob.quality === 'degraded' ? NON_LOS_BIAS_FACTOR * biasAllowanceDeg : biasAllowanceDeg;
}

/** The estimator's view of a stored bearing: its sigma widened by the site-bias allowance. */
export function fixBearingOf(lob: Lob, biasAllowanceDeg: number = FIX_BIAS_ALLOWANCE_DEG): FixBearing {
  return {
    originXM: lob.originXM,
    originYM: lob.originYM,
    bearingDeg: lob.bearingDeg,
    sigmaDeg: Math.hypot(lob.sigmaDeg, biasAllowanceOf(lob, biasAllowanceDeg)),
  };
}

/**
 * The bearings of a track that go into a fix: those taken within `windowS` before
 * the newest one (the emitter may have moved since older ones).
 */
export function lobsForFix(lobs: readonly Lob[], windowS: number = FIX_WINDOW_S): Lob[] {
  if (lobs.length === 0) return [];
  let newestS = -Infinity;
  for (const lob of lobs) if (lob.timeS > newestS) newestS = lob.timeS;
  return lobs.filter((lob) => lob.timeS >= newestS - windowS);
}

/**
 * Combines the bearings taken by one team from one place into a single bearing.
 *
 * Repeating a bearing from the same site averages out its random error, but not the
 * site bias, which is the same every time. So the combined bearing is the weighted
 * circular mean, and its variance is the variance of that mean PLUS the square of the
 * bias allowance: however many bearings a site contributes, it never counts as
 * better than the allowance. (Treating every repeat as independent would shrink the
 * ellipse around a position that is still off by the bias.)
 */
export function combineBearingsBySite(lobs: readonly Lob[], biasAllowanceDeg: number = FIX_BIAS_ALLOWANCE_DEG): FixBearing[] {
  const groups = new Map<string, Lob[]>();
  for (const lob of lobs) {
    const key = `${lob.teamId}@${Math.round(lob.originXM)},${Math.round(lob.originYM)}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [lob]);
    else group.push(lob);
  }
  const combined: FixBearing[] = [];
  for (const group of groups.values()) {
    let sumSin = 0;
    let sumCos = 0;
    let sumWeight = 0;
    for (const lob of group) {
      const weight = 1 / (lob.sigmaDeg * lob.sigmaDeg);
      sumSin += weight * Math.sin(lob.bearingDeg * DEG_TO_RAD);
      sumCos += weight * Math.cos(lob.bearingDeg * DEG_TO_RAD);
      sumWeight += weight;
    }
    const meanDeg = ((Math.atan2(sumSin, sumCos) * RAD_TO_DEG) % 360 + 360) % 360;
    combined.push({
      originXM: group[0].originXM,
      originYM: group[0].originYM,
      bearingDeg: meanDeg,
      // A site's bearings on one emitter share a path: degraded if any of them is.
      sigmaDeg: Math.hypot(
        Math.sqrt(1 / sumWeight),
        biasAllowanceOf({ quality: group.some((lob) => lob.quality === 'degraded') ? 'degraded' : 'good' }, biasAllowanceDeg),
      ),
    });
  }
  return combined;
}

/**
 * How clearly a set of bearings crosses at (xM, yM), as a chi-square difference:
 * the weighted squared residuals of the best explanation WITHOUT a crossing (one
 * common direction from every site: an emitter too far away to range) minus those of
 * the fix. One extra parameter, the range, buys the difference: 9 is three sigma.
 *
 * Small values mean the bearings are parallel within their errors. A least-squares
 * "fix" from such bearings sits wherever their noise happens to make them meet,
 * often close to the sites, with a small ellipse that means nothing.
 */
export function parallaxChi2(bearings: readonly FixBearing[], xM: number, yM: number): number {
  let sumSin = 0;
  let sumCos = 0;
  for (const bearing of bearings) {
    const weight = 1 / (bearing.sigmaDeg * bearing.sigmaDeg);
    sumSin += weight * Math.sin(bearing.bearingDeg * DEG_TO_RAD);
    sumCos += weight * Math.cos(bearing.bearingDeg * DEG_TO_RAD);
  }
  const commonRad = Math.atan2(sumSin, sumCos);
  let chi2Parallel = 0;
  let chi2Fix = 0;
  for (const bearing of bearings) {
    const sigmaRad = bearing.sigmaDeg * DEG_TO_RAD;
    const measuredRad = bearing.bearingDeg * DEG_TO_RAD;
    const predictedRad = Math.atan2(xM - bearing.originXM, bearing.originYM - yM);
    chi2Parallel += (wrapRad(measuredRad - commonRad) / sigmaRad) ** 2;
    chi2Fix += (wrapRad(measuredRad - predictedRad) / sigmaRad) ** 2;
  }
  return chi2Parallel - chi2Fix;
}

/**
 * A running fix (every bearing from one team, taken from place after place as it
 * flies) is given only when its bearings cross this clearly (see `parallaxChi2`):
 * three sigma. Teams at separate sites are not held to it: their sites are far from
 * the emitter and from each other, so a shallow crossing gives a long ellipse there,
 * not a false tight one.
 */
export const MIN_PARALLAX_CHI2 = 9;

/**
 * Fix on a track from its stored bearings, or null when they do not give one.
 * Bearings from the same team and place are first combined (see
 * `combineBearingsBySite`), so a fix needs bearings from at least two places.
 * A running fix by one team alone must also pass `minParallaxChi2`.
 */
export function fixFromLobs(
  lobs: readonly Lob[],
  windowS: number = FIX_WINDOW_S,
  minParallaxChi2: number = MIN_PARALLAX_CHI2,
): (FixSolution & { timeS: number; lobIds: string[] }) | null {
  const used = lobsForFix(lobs, windowS);
  const bearings = combineBearingsBySite(used);
  const solution = solveFix(bearings);
  if (solution === null) return null;
  // One platform on the move: bearings that are parallel within their errors do not locate anything.
  const oneTeam = used.every((lob) => lob.teamId === used[0].teamId);
  if (oneTeam && parallaxChi2(bearings, solution.xM, solution.yM) < minParallaxChi2) return null;
  let timeS = -Infinity;
  for (const lob of used) if (lob.timeS > timeS) timeS = lob.timeS;
  return { ...solution, timeS, lobIds: used.map((lob) => lob.id) };
}

/**
 * True when (xM, yM) lies inside the fix's 95 % ellipse: the squared Mahalanobis
 * distance from the estimate is at most 5.991.
 */
export function ellipseContains(fix: Pick<FixSolution, 'xM' | 'yM' | 'covXX' | 'covXY' | 'covYY'>, xM: number, yM: number): boolean {
  const dx = xM - fix.xM;
  const dy = yM - fix.yM;
  const det = fix.covXX * fix.covYY - fix.covXY * fix.covXY;
  if (!(det > 0)) return false;
  const mahalanobisSq = (fix.covYY * dx * dx - 2 * fix.covXY * dx * dy + fix.covXX * dy * dy) / det;
  return mahalanobisSq <= CHI2_95_2DOF;
}
