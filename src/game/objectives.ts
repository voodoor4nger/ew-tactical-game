/**
 * Mission objectives: what the brief asks for, target by target. "Locate" is a
 * reported fix; "degrade" and "disrupt" ask for a jammer to hold an effect on the
 * target's receiver for a length of time. Pure.
 */
import type { MissionObjective, ObjectiveTask } from '../data/types';
import type { JamEffect } from '../rf/jamming';

export type { MissionObjective, ObjectiveTask } from '../data/types';

/** SNR the target's link has without jamming, unless the objective says otherwise (dB). */
export const DEFAULT_LINK_SNR_DB = 40;
/** SNR the target's link needs to work (dB). */
export const DEFAULT_REQUIRED_SNR_DB = 10;
/** Time the effect must be held, unless the objective says otherwise (s). */
export const DEFAULT_JAM_DURATION_S = 120;
/** Noise figure assumed for the target's receiver (dB). */
export const VICTIM_NOISE_FIGURE_DB = 8;
/** A "disrupt" objective earns credit at this rate while the link is only degraded. */
export const DEGRADED_CREDIT_FOR_DISRUPT = 0.5;

export type JamObjectiveTask = Exclude<ObjectiveTask, 'locate'>;

/** A jamming objective with every default filled in. */
export interface JamObjective {
  readonly emitterId: string;
  readonly task: JamObjectiveTask;
  readonly points: number;
  readonly durationS: number;
  readonly linkSnrDb: number;
  readonly requiredSnrDb: number;
  readonly description: string | null;
}

export function isJamTask(task: ObjectiveTask): task is JamObjectiveTask {
  return task === 'degrade' || task === 'disrupt';
}

/**
 * The jamming objectives of a mission. `priorityOf` gives the points of an
 * objective that names none (the threat card priority of its emitter).
 */
export function jamObjectives(objectives: readonly MissionObjective[] | undefined, priorityOf: (emitterId: string) => number): JamObjective[] {
  const result: JamObjective[] = [];
  for (const objective of objectives ?? []) {
    if (!isJamTask(objective.task)) continue;
    result.push({
      emitterId: objective.emitterId,
      task: objective.task,
      points: objective.points ?? priorityOf(objective.emitterId),
      durationS: objective.durationS ?? DEFAULT_JAM_DURATION_S,
      linkSnrDb: objective.linkSnrDb ?? DEFAULT_LINK_SNR_DB,
      requiredSnrDb: objective.requiredSnrDb ?? DEFAULT_REQUIRED_SNR_DB,
      description: objective.description ?? null,
    });
  }
  return result;
}

/**
 * Ids of the emitters to be located. Without an objectives list every enemy
 * emitter is a locate target (missions written before objectives existed).
 */
export function locateEmitterIds(objectives: readonly MissionObjective[] | undefined, enemyEmitterIds: readonly string[]): string[] {
  if (objectives === undefined) return [...enemyEmitterIds];
  const wanted = new Set(objectives.filter((objective) => objective.task === 'locate').map((objective) => objective.emitterId));
  return enemyEmitterIds.filter((id) => wanted.has(id));
}

/**
 * Credit rate (0..1 seconds of objective time per second) of an effect towards an
 * objective: full when the asked effect (or better) holds; a disrupt objective gets
 * part credit for a link that is only degraded. `coverageShare` is the share of the
 * target's channels the jamming reaches (1 for a fixed-frequency target).
 */
export function jamCreditRate(task: JamObjectiveTask, effect: JamEffect, coverageShare = 1): number {
  const share = Math.min(1, Math.max(0, coverageShare));
  if (effect === 'none') return 0;
  if (task === 'degrade' || effect === 'disrupted') return share;
  return DEGRADED_CREDIT_FOR_DISRUPT * share;
}

/** Points of a jamming objective for the effect time it got: proportional up to the full duration. */
export function jamObjectivePoints(objective: Pick<JamObjective, 'points' | 'durationS'>, effectiveS: number): number {
  if (!(objective.durationS > 0)) return effectiveS > 0 ? objective.points : 0;
  return objective.points * Math.min(1, Math.max(0, effectiveS) / objective.durationS);
}

const TASK_VERBS: Readonly<Record<ObjectiveTask, string>> = { locate: 'Locate', degrade: 'Degrade', disrupt: 'Disrupt' };

export function objectiveVerb(task: ObjectiveTask): string {
  return TASK_VERBS[task];
}

/** "2 min", "90 s". */
export function formatHoldTime(durationS: number): string {
  return durationS >= 60 && durationS % 60 === 0 ? `${durationS / 60} min` : `${Math.round(durationS)} s`;
}

/**
 * The task lines of the brief: one "Locate ..." line that counts the targets by
 * system, then one line per jamming objective. `nameOf` gives the system name of an
 * emitter (never its frequency or position).
 */
export function objectiveLines(
  objectives: readonly MissionObjective[] | undefined,
  enemyEmitterIds: readonly string[],
  nameOf: (emitterId: string) => string,
  priorityOf: (emitterId: string) => number,
): string[] {
  const lines: string[] = [];
  const counts = new Map<string, number>();
  for (const id of locateEmitterIds(objectives, enemyEmitterIds)) counts.set(nameOf(id), (counts.get(nameOf(id)) ?? 0) + 1);
  if (counts.size > 0) {
    const parts = [...counts].map(([name, count]) => (count === 1 ? name : `${name} ×${count}`));
    lines.push(`Locate ${parts.join(', ')}: report a fix on each.`);
  }
  for (const objective of jamObjectives(objectives, priorityOf)) {
    const what = objective.description ?? nameOf(objective.emitterId);
    lines.push(`${objectiveVerb(objective.task)} ${what}: hold the effect for ${formatHoldTime(objective.durationS)} in total (${objective.points} points).`);
  }
  return lines;
}
