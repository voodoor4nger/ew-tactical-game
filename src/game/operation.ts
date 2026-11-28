/**
 * The supported manoeuvre: where the forward line of own troops (FLOT) is at a
 * given time, which side of it a point is on, where the manoeuvre unit is, and by
 * when a fix on an enemy emitter still supports the advance. Pure geometry.
 */
import type { MapPoint, OperationSettings } from '../data/types';

/** The FLOT at mission time `timeS`: linear interpolation between keyframes, held before the first and after the last. */
export function flotAt(operation: OperationSettings, timeS: number): MapPoint[] {
  const frames = operation.flot;
  if (timeS <= frames[0].timeS) return frames[0].line.map((p) => ({ xM: p.xM, yM: p.yM }));
  const last = frames[frames.length - 1];
  if (timeS >= last.timeS) return last.line.map((p) => ({ xM: p.xM, yM: p.yM }));
  let index = 0;
  while (frames[index + 1].timeS < timeS) index += 1;
  const from = frames[index];
  const to = frames[index + 1];
  const fraction = (timeS - from.timeS) / (to.timeS - from.timeS);
  return from.line.map((p, i) => ({
    xM: p.xM + (to.line[i].xM - p.xM) * fraction,
    yM: p.yM + (to.line[i].yM - p.yM) * fraction,
  }));
}

/** Progress of the advance at `timeS`, 0 at the first keyframe and 1 at the last. */
export function advanceFraction(operation: OperationSettings, timeS: number): number {
  const first = operation.flot[0].timeS;
  const last = operation.flot[operation.flot.length - 1].timeS;
  if (!(last > first)) return 1;
  return Math.min(1, Math.max(0, (timeS - first) / (last - first)));
}

/**
 * Signed distance from a point to a polyline (m): the distance to the nearest
 * segment, positive on the left of the line's direction and negative on the right.
 * The line is treated as extending straight beyond its two ends.
 */
export function signedDistanceToLineM(line: readonly MapPoint[], xM: number, yM: number): number {
  let bestM = Infinity;
  let bestSign = 1;
  for (let i = 0; i + 1 < line.length; i += 1) {
    const a = line[i];
    const b = line[i + 1];
    const abX = b.xM - a.xM;
    const abY = b.yM - a.yM;
    const lengthSq = abX * abX + abY * abY;
    if (!(lengthSq > 0)) continue;
    let t = ((xM - a.xM) * abX + (yM - a.yM) * abY) / lengthSq;
    // The end segments extend to infinity so that points beyond the ends still have a side.
    if (i > 0 && t < 0) t = 0;
    if (i + 2 < line.length && t > 1) t = 1;
    const footX = a.xM + abX * t;
    const footY = a.yM + abY * t;
    const distM = Math.hypot(xM - footX, yM - footY);
    if (distM < bestM) {
      bestM = distM;
      // z of the cross product (screen axes, +y down): its sign tells the side.
      bestSign = abX * (yM - a.yM) - abY * (xM - a.xM) >= 0 ? 1 : -1;
    }
  }
  return bestM * bestSign;
}

/** Distance from a point to the FLOT at `timeS` (m), ignoring the side. */
export function distanceToFlotM(operation: OperationSettings, timeS: number, xM: number, yM: number): number {
  return Math.abs(signedDistanceToLineM(flotAt(operation, timeS), xM, yM));
}

/** True when the point is on the friendly side of the FLOT at `timeS` (the side of `friendlyReference`). */
export function isFriendlySide(operation: OperationSettings, timeS: number, xM: number, yM: number): boolean {
  const flot = flotAt(operation, timeS);
  const reference = signedDistanceToLineM(flot, operation.friendlyReference.xM, operation.friendlyReference.yM);
  const side = signedDistanceToLineM(flot, xM, yM);
  return side === 0 || side > 0 === reference > 0;
}

/** Total length of a polyline (m). */
export function lineLengthM(line: readonly MapPoint[]): number {
  let lengthM = 0;
  for (let i = 1; i < line.length; i += 1) lengthM += Math.hypot(line[i].xM - line[i - 1].xM, line[i].yM - line[i - 1].yM);
  return lengthM;
}

/** The point a fraction (0..1) of the way along a polyline, and the heading there (deg clockwise from north). */
export function pointAlongLine(line: readonly MapPoint[], fraction: number): MapPoint & { headingDeg: number } {
  const totalM = lineLengthM(line);
  let remainingM = Math.min(1, Math.max(0, fraction)) * totalM;
  for (let i = 1; i < line.length; i += 1) {
    const a = line[i - 1];
    const b = line[i];
    const segmentM = Math.hypot(b.xM - a.xM, b.yM - a.yM);
    const headingDeg = ((Math.atan2(b.xM - a.xM, a.yM - b.yM) * 180) / Math.PI + 360) % 360;
    if (remainingM <= segmentM || i === line.length - 1) {
      const t = segmentM > 0 ? Math.min(1, remainingM / segmentM) : 0;
      return { xM: a.xM + (b.xM - a.xM) * t, yM: a.yM + (b.yM - a.yM) * t, headingDeg };
    }
    remainingM -= segmentM;
  }
  return { xM: line[0].xM, yM: line[0].yM, headingDeg: 0 };
}

/** Where the manoeuvre unit's lead element is at `timeS`: along the axis of advance, in step with the FLOT. */
export function unitPositionAt(operation: OperationSettings, timeS: number): MapPoint & { headingDeg: number } {
  return pointAlongLine(operation.axis, advanceFraction(operation, timeS));
}

/**
 * The mission time by which a fix on a point still supports the manoeuvre: the
 * first moment the FLOT is within `supportDistanceM` of it. Null when the advance
 * never comes that close (no deadline). 0 when it is that close from the start.
 */
export function supportDeadlineS(operation: OperationSettings, xM: number, yM: number, stepS = 5): number | null {
  const first = operation.flot[0].timeS;
  const last = operation.flot[operation.flot.length - 1].timeS;
  for (let timeS = first; timeS <= last + 1e-9; timeS += stepS) {
    if (distanceToFlotM(operation, timeS, xM, yM) <= operation.supportDistanceM) return timeS;
  }
  return null;
}
