/**
 * Mission scoring: how well the nominated fixes served the supported manoeuvre.
 * Pure: everything it needs is passed in.
 *
 *   target points = priority * accuracyFactor * timeFactor
 *
 *  - accuracyFactor: 0 when the true position is outside the fix's 95 % ellipse;
 *    1 when it is inside and the ellipse is no larger than `tightEllipseKm2`;
 *    tightEllipseKm2 / area for larger ellipses, never below `minAccuracyFactor`.
 *  - timeFactor: 1 for a fix nominated by the target's support deadline (the moment
 *    the forward line of own troops comes within the support distance of it), or
 *    when it has none; `lateFactor` after it.
 *  - jamming objectives: points in proportion to the time the asked effect was held
 *    (see src/game/objectives.ts); evaluated by the simulation and passed in.
 *  - penalties: enemy tracks identified as friendly or neutral, teams lost, forced
 *    relocations.
 */
import type { ScoringSettings } from '../data/types';
import { ellipseContains } from '../df/fix';
import type { Fix } from '../df/fix';
import { IDENTITY_FRIENDLY, IDENTITY_NEUTRAL } from '../spectrum/tracks';
import type { SignalTrack } from '../spectrum/tracks';
import type { MissionEvent } from './teams';

export const DEFAULT_SCORING_SETTINGS: ScoringSettings = {
  tightEllipseKm2: 1,
  minAccuracyFactor: 0.2,
  lateFactor: 0.4,
  misidentificationPenalty: 10,
  lostTeamPenalty: 20,
  forcedRelocationPenalty: 5,
};

/** An enemy emitter as the scorer sees it. */
export interface ScoringTarget {
  readonly emitterId: string;
  readonly label: string;
  readonly threatId: string | null;
  /** Points a perfect, timely fix is worth. */
  readonly priority: number;
  /** Mission time by which a fix supports the manoeuvre, or null for no deadline. */
  readonly deadlineS: number | null;
  /** True position at a mission time (the emitter may move). */
  positionAt(timeS: number): { xM: number; yM: number };
}

export interface TargetScore {
  readonly emitterId: string;
  readonly label: string;
  readonly priority: number;
  readonly deadlineS: number | null;
  /** The nominated fix that was scored (the best of the target's), or null. */
  readonly fixId: string | null;
  readonly trackId: string | null;
  readonly nominatedAtS: number | null;
  /** Distance from the fix to the truth at the time of nomination (m). */
  readonly missM: number | null;
  readonly ellipseAreaKm2: number | null;
  readonly insideEllipse: boolean;
  readonly onTime: boolean;
  readonly accuracyFactor: number;
  readonly timeFactor: number;
  readonly points: number;
  /** Mission time of the first bearing taken on the target (s), or null. */
  readonly firstBearingS: number | null;
  /** True when the player tagged a signal of this emitter at all. */
  readonly found: boolean;
}

export interface Misidentification {
  readonly trackId: string;
  readonly identity: string;
  readonly truthLabel: string;
}

/** Result of one jamming objective. */
export interface JamScore {
  readonly emitterId: string;
  readonly label: string;
  readonly task: 'degrade' | 'disrupt';
  readonly description: string | null;
  readonly maxPoints: number;
  /** Time the effect had to be held (s). */
  readonly requiredS: number;
  /** Objective time earned (s), at most `requiredS`. */
  readonly effectiveS: number;
  readonly points: number;
}

export interface MissionScore {
  readonly targets: readonly TargetScore[];
  readonly jamming: readonly JamScore[];
  readonly jamPoints: number;
  readonly misidentifications: readonly Misidentification[];
  readonly lostTeams: number;
  readonly forcedRelocations: number;
  readonly targetPoints: number;
  readonly penaltyPoints: number;
  readonly total: number;
  readonly maxPoints: number;
  readonly targetsFound: number;
  readonly targetsFixed: number;
}

/** Accuracy factor of a fix against a true position. */
export function accuracyFactor(fix: Fix, truth: { xM: number; yM: number }, settings: ScoringSettings): number {
  if (!ellipseContains(fix, truth.xM, truth.yM)) return 0;
  if (fix.areaKm2 <= settings.tightEllipseKm2) return 1;
  return Math.max(settings.minAccuracyFactor, settings.tightEllipseKm2 / fix.areaKm2);
}

/** Time factor of a nomination against a support deadline. */
export function timeFactor(nominatedAtS: number, deadlineS: number | null, settings: ScoringSettings): number {
  return deadlineS === null || nominatedAtS <= deadlineS ? 1 : settings.lateFactor;
}

export interface ScoringInput {
  readonly targets: readonly ScoringTarget[];
  /** Jamming objectives, already evaluated by the simulation. Absent: none. */
  readonly jamming?: readonly JamScore[];
  readonly tracks: readonly SignalTrack[];
  readonly nominatedFixes: readonly Fix[];
  /** First bearing time per emitter id. */
  readonly firstBearingS: ReadonlyMap<string, number>;
  readonly events: readonly MissionEvent[];
  readonly settings: ScoringSettings;
}

export function scoreMission(input: ScoringInput): MissionScore {
  const { settings } = input;
  const targets = input.targets.map((target): TargetScore => {
    const trackIds = input.tracks.filter((track) => track.truthEmitterId === target.emitterId).map((track) => track.id);
    let best: TargetScore | null = null;
    for (const fix of input.nominatedFixes) {
      if (!trackIds.includes(fix.trackId) || fix.nominatedAtS === null) continue;
      const truth = target.positionAt(fix.nominatedAtS);
      const accuracy = accuracyFactor(fix, truth, settings);
      const time = timeFactor(fix.nominatedAtS, target.deadlineS, settings);
      const candidate: TargetScore = {
        emitterId: target.emitterId,
        label: target.label,
        priority: target.priority,
        deadlineS: target.deadlineS,
        fixId: fix.id,
        trackId: fix.trackId,
        nominatedAtS: fix.nominatedAtS,
        missM: Math.hypot(fix.xM - truth.xM, fix.yM - truth.yM),
        ellipseAreaKm2: fix.areaKm2,
        insideEllipse: accuracy > 0,
        onTime: time === 1,
        accuracyFactor: accuracy,
        timeFactor: time,
        points: target.priority * accuracy * time,
        firstBearingS: input.firstBearingS.get(target.emitterId) ?? null,
        found: true,
      };
      if (best === null || candidate.points > best.points) best = candidate;
    }
    return (
      best ?? {
        emitterId: target.emitterId,
        label: target.label,
        priority: target.priority,
        deadlineS: target.deadlineS,
        fixId: null,
        trackId: trackIds[0] ?? null,
        nominatedAtS: null,
        missM: null,
        ellipseAreaKm2: null,
        insideEllipse: false,
        onTime: false,
        accuracyFactor: 0,
        timeFactor: 0,
        points: 0,
        firstBearingS: input.firstBearingS.get(target.emitterId) ?? null,
        found: trackIds.length > 0,
      }
    );
  });

  const targetById = new Map(input.targets.map((target) => [target.emitterId, target]));
  const misidentifications: Misidentification[] = [];
  for (const track of input.tracks) {
    const truth = track.truthEmitterId === null ? undefined : targetById.get(track.truthEmitterId);
    if (truth === undefined) continue; // not an enemy emitter
    if (track.identity === IDENTITY_FRIENDLY || track.identity === IDENTITY_NEUTRAL) {
      misidentifications.push({ trackId: track.id, identity: track.identity, truthLabel: truth.label });
    }
  }
  const lostTeams = input.events.filter((event) => event.kind === 'team-lost').length;
  const forcedRelocations = input.events.filter((event) => event.kind === 'forced-relocation').length;
  const targetPoints = targets.reduce((sum, target) => sum + target.points, 0);
  const jamming = input.jamming ?? [];
  const jamPoints = jamming.reduce((sum, entry) => sum + entry.points, 0);
  const penaltyPoints =
    misidentifications.length * settings.misidentificationPenalty +
    lostTeams * settings.lostTeamPenalty +
    forcedRelocations * settings.forcedRelocationPenalty;
  return {
    targets,
    jamming,
    jamPoints,
    misidentifications,
    lostTeams,
    forcedRelocations,
    targetPoints,
    penaltyPoints,
    total: targetPoints + jamPoints - penaltyPoints,
    maxPoints: input.targets.reduce((sum, target) => sum + target.priority, 0) + jamming.reduce((sum, entry) => sum + entry.maxPoints, 0),
    targetsFound: targets.filter((target) => target.found).length,
    targetsFixed: targets.filter((target) => target.insideEllipse).length,
  };
}
