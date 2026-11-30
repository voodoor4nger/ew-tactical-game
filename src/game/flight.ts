/**
 * Flight plans of an airborne team (a drone): a straight flight to a point, or a
 * racetrack it flies round and round. Pure geometry; the mission simulation
 * advances the plan each tick.
 *
 * A racetrack is the stadium shape round the line between its two ends A and B:
 * two straight legs one turn radius either side of the line, joined by a half
 * circle round each end. Two ends on the same spot make a circular orbit.
 */
import type { MapPoint } from '../data/types';
import { moveStep } from './tasks';

/** Turn radius of the racetrack's ends (m): a 25 degree bank at 26 m/s. */
export const RACETRACK_TURN_RADIUS_M = 150;
/** The joining point is looked for at this spacing along the track (m). */
const JOIN_SEARCH_STEP_M = 10;

export interface Racetrack {
  readonly aXM: number;
  readonly aYM: number;
  readonly bXM: number;
  readonly bYM: number;
  readonly radiusM: number;
}

export type FlightPlan =
  /** Straight to a point; the drone holds there. */
  | { readonly kind: 'goto'; readonly toXM: number; readonly toYM: number }
  /**
   * Round a racetrack. `alongM` is the distance flown along the track from its start
   * (the leg from A to B); null while the drone is still flying to `joinAlongM`,
   * the point of the track that was nearest when the order was given.
   */
  | { readonly kind: 'racetrack'; readonly track: Racetrack; readonly joinAlongM: number; readonly alongM: number | null };

/** Length of the straight legs (m). */
export function racetrackLegM(track: Racetrack): number {
  return Math.hypot(track.bXM - track.aXM, track.bYM - track.aYM);
}

/** Length of one lap (m). */
export function racetrackLengthM(track: Racetrack): number {
  return 2 * racetrackLegM(track) + 2 * Math.PI * track.radiusM;
}

/** Position on the track after `alongM` metres from its start (wraps round). */
export function racetrackPoint(track: Racetrack, alongM: number): MapPoint {
  const legM = racetrackLegM(track);
  const r = track.radiusM;
  const lapM = 2 * legM + 2 * Math.PI * r;
  // Unit vector along the line A to B and its normal; a single point gets an east-west axis.
  const ux = legM > 0 ? (track.bXM - track.aXM) / legM : 1;
  const uy = legM > 0 ? (track.bYM - track.aYM) / legM : 0;
  const nx = -uy;
  const ny = ux;
  let s = alongM % lapM;
  if (s < 0) s += lapM;
  if (s < legM) return { xM: track.aXM + nx * r + ux * s, yM: track.aYM + ny * r + uy * s };
  s -= legM;
  if (s < Math.PI * r) {
    const angle = s / r;
    return {
      xM: track.bXM + nx * r * Math.cos(angle) + ux * r * Math.sin(angle),
      yM: track.bYM + ny * r * Math.cos(angle) + uy * r * Math.sin(angle),
    };
  }
  s -= Math.PI * r;
  if (s < legM) return { xM: track.bXM - nx * r - ux * s, yM: track.bYM - ny * r - uy * s };
  const angle = (s - legM) / r;
  return {
    xM: track.aXM - nx * r * Math.cos(angle) - ux * r * Math.sin(angle),
    yM: track.aYM - ny * r * Math.cos(angle) - uy * r * Math.sin(angle),
  };
}

/** The track as a closed polyline (first point repeated at the end), for drawing. */
export function racetrackOutline(track: Racetrack, stepM = 25): MapPoint[] {
  const lapM = racetrackLengthM(track);
  const count = Math.max(16, Math.ceil(lapM / stepM));
  const points: MapPoint[] = [];
  for (let i = 0; i <= count; i += 1) points.push(racetrackPoint(track, (lapM * i) / count));
  return points;
}

/** Distance along the track of its point nearest to (xM, yM). */
export function nearestAlongM(track: Racetrack, xM: number, yM: number): number {
  const lapM = racetrackLengthM(track);
  const count = Math.max(16, Math.ceil(lapM / JOIN_SEARCH_STEP_M));
  let bestM = 0;
  let bestDistM = Infinity;
  for (let i = 0; i < count; i += 1) {
    const alongM = (lapM * i) / count;
    const point = racetrackPoint(track, alongM);
    const distM = Math.hypot(point.xM - xM, point.yM - yM);
    if (distM < bestDistM) {
      bestDistM = distM;
      bestM = alongM;
    }
  }
  return bestM;
}

/**
 * A racetrack between two points, with its ends moved in from the map edge so far
 * that the whole track lies on the map. Null when the map is too small for one.
 */
export function racetrackOnMap(
  a: MapPoint,
  b: MapPoint,
  mapWidthM: number,
  mapHeightM: number,
  radiusM: number = RACETRACK_TURN_RADIUS_M,
): Racetrack | null {
  const marginM = radiusM + 1;
  if (!(mapWidthM > 2 * marginM) || !(mapHeightM > 2 * marginM)) return null;
  if (![a.xM, a.yM, b.xM, b.yM].every((value) => Number.isFinite(value))) return null;
  const clamp = (value: number, limit: number): number => Math.min(limit - marginM, Math.max(marginM, value));
  return {
    aXM: clamp(a.xM, mapWidthM),
    aYM: clamp(a.yM, mapHeightM),
    bXM: clamp(b.xM, mapWidthM),
    bYM: clamp(b.yM, mapHeightM),
    radiusM,
  };
}

/** The plan for joining a racetrack from (xM, yM): fly to its nearest point, then round it. */
export function racetrackPlan(track: Racetrack, xM: number, yM: number): FlightPlan {
  return { kind: 'racetrack', track, joinAlongM: nearestAlongM(track, xM, yM), alongM: null };
}

/**
 * One step of a flight at constant speed. Returns the new position and the plan
 * that remains: null when a straight flight has arrived.
 */
export function flightStep(
  plan: FlightPlan,
  xM: number,
  yM: number,
  speedMps: number,
  dtS: number,
): { xM: number; yM: number; plan: FlightPlan | null } {
  if (plan.kind === 'goto') {
    const step = moveStep(xM, yM, plan.toXM, plan.toYM, speedMps, dtS);
    return { xM: step.xM, yM: step.yM, plan: step.arrived ? null : plan };
  }
  if (plan.alongM === null) {
    const join = racetrackPoint(plan.track, plan.joinAlongM);
    const step = moveStep(xM, yM, join.xM, join.yM, speedMps, dtS);
    return { xM: step.xM, yM: step.yM, plan: step.arrived ? { ...plan, alongM: plan.joinAlongM } : plan };
  }
  const alongM = (plan.alongM + speedMps * dtS) % racetrackLengthM(plan.track);
  const point = racetrackPoint(plan.track, alongM);
  return { xM: point.xM, yM: point.yM, plan: { ...plan, alongM } };
}

/** Short text of a flight for the team row. */
export function flightText(plan: FlightPlan | undefined): string {
  if (plan === undefined) return 'holding';
  if (plan.kind === 'goto') return `flying to ${Math.round(plan.toXM)}, ${Math.round(plan.toYM)}`;
  const lapKm = (racetrackLengthM(plan.track) / 1000).toFixed(1);
  return plan.alongM === null ? `joining its racetrack (${lapKm} km a lap)` : `on its racetrack (${lapKm} km a lap)`;
}
