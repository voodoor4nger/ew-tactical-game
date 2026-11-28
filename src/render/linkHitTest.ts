/**
 * Hit test for the link lines on the map. Pure (no PixiJS), so it is unit-tested.
 */

/** A straight line between a sensor and an emitter, in world metres. */
export interface LinkSegment {
  readonly sensorXM: number;
  readonly sensorYM: number;
  readonly emitterXM: number;
  readonly emitterYM: number;
}

/** Distance from the point (xM, yM) to the segment a-b (m). A zero-length segment is its point. */
export function distanceToSegmentM(xM: number, yM: number, aXM: number, aYM: number, bXM: number, bYM: number): number {
  const dxM = bXM - aXM;
  const dyM = bYM - aYM;
  const lengthSquared = dxM * dxM + dyM * dyM;
  let fraction = lengthSquared > 0 ? ((xM - aXM) * dxM + (yM - aYM) * dyM) / lengthSquared : 0;
  if (fraction < 0) fraction = 0;
  else if (fraction > 1) fraction = 1;
  return Math.hypot(xM - (aXM + dxM * fraction), yM - (aYM + dyM * fraction));
}

/**
 * The link whose line passes closest to (xM, yM), or null when none comes within
 * `toleranceM`. The earlier link wins a tie.
 */
export function nearestLink<T extends LinkSegment>(links: readonly T[], xM: number, yM: number, toleranceM: number): T | null {
  let nearest: T | null = null;
  let nearestDistM = toleranceM;
  for (const link of links) {
    const distM = distanceToSegmentM(xM, yM, link.sensorXM, link.sensorYM, link.emitterXM, link.emitterYM);
    if (distM < nearestDistM || (nearest === null && distM <= toleranceM)) {
      nearest = link;
      nearestDistM = distM;
    }
  }
  return nearest;
}
