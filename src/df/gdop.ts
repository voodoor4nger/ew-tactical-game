/**
 * Geometry quality of a set of bearings: how much position error a degree of
 * bearing error produces, and how well the bearings cross. Pure.
 */

interface BearingGeometry {
  readonly originXM: number;
  readonly originYM: number;
  readonly bearingDeg: number;
}

/**
 * Geometric dilution of precision of a bearing fix at (xM, yM), in metres of
 * position error (root sum of squares of both axes) per degree of bearing error,
 * for equal, independent errors on every bearing:
 *
 *   GDOP = sqrt(trace((J^T J)^-1))    with J in degrees per metre
 *
 * It depends on geometry only: ranges and crossing angles. Infinity when the
 * geometry is degenerate.
 */
export function gdopMPerDeg(bearings: readonly BearingGeometry[], xM: number, yM: number): number {
  let n11 = 0;
  let n12 = 0;
  let n22 = 0;
  const radToDeg = 180 / Math.PI;
  for (const bearing of bearings) {
    const eastM = xM - bearing.originXM;
    const northM = bearing.originYM - yM;
    const rangeSq = eastM * eastM + northM * northM;
    if (!(rangeSq > 0)) return Infinity;
    const jx = (northM / rangeSq) * radToDeg;
    const jy = (eastM / rangeSq) * radToDeg;
    n11 += jx * jx;
    n12 += jx * jy;
    n22 += jy * jy;
  }
  const det = n11 * n22 - n12 * n12;
  if (!(det > 1e-300)) return Infinity;
  return Math.sqrt((n11 + n22) / det);
}

/**
 * Largest crossing angle between any two of the bearings (deg, 0 .. 90): two lines
 * that cross at right angles give 90, parallel lines 0.
 */
export function crossingAngleDeg(bearings: readonly BearingGeometry[]): number {
  let best = 0;
  for (let i = 0; i < bearings.length; i += 1) {
    for (let j = i + 1; j < bearings.length; j += 1) {
      let difference = Math.abs(bearings[i].bearingDeg - bearings[j].bearingDeg) % 180;
      if (difference > 90) difference = 180 - difference;
      if (difference > best) best = difference;
    }
  }
  return best;
}
