/**
 * Teams during a mission: the status the simulation keeps for each fielded team.
 * Pure types and small helpers.
 */
import type { FlightPlan } from './flight';
import { IDLE_TASK } from './tasks';
import type { TeamTask } from './tasks';

export interface TeamStatus {
  readonly teamId: string;
  readonly task: TeamTask;
  /** The receiver works from this mission time on (s): after a move the team has to set up. */
  readonly readyAtS: number;
  /** True while the team is on the move. */
  readonly moving: boolean;
  /** Exposure meter, 0 upwards; the enemy reacts at the threshold. */
  readonly exposure: number;
  /** The team was lost to an enemy reaction. */
  readonly lost: boolean;
  /** Mission time of the team's last automatic bearing (s), for pacing a watch task. */
  readonly lastBearingS: number;
  /** A drone whose endurance is used up: it has landed and plays no further part. */
  readonly recovered?: boolean;
  /**
   * Where a drone is flying: to a point, or round a racetrack. Absent: it holds where it is.
   * A drone in flight is not `moving`: its receiver and jammer work all the way.
   */
  readonly flight?: FlightPlan;
}

/** True when the team plays no further part: lost to the enemy, or a drone that has come down. */
export function isOut(team: TeamStatus): boolean {
  return team.lost || team.recovered === true;
}

export function newTeamStatus(teamId: string): TeamStatus {
  return { teamId, task: IDLE_TASK, readyAtS: 0, moving: false, exposure: 0, lost: false, lastBearingS: -Infinity };
}

/** True when the team's receiver is working at `timeS`. */
export function isReceiving(team: TeamStatus, timeS: number): boolean {
  return !isOut(team) && !team.moving && timeS >= team.readyAtS;
}

/** Short status text for the team panel. */
export function teamStatusText(team: TeamStatus, timeS: number): string {
  if (team.lost) return 'lost';
  if (team.recovered === true) return 'landed (endurance used up)';
  if (team.moving) return 'moving';
  if (timeS < team.readyAtS) return `setting up, ${Math.ceil(team.readyAtS - timeS)} s`;
  return 'ready';
}

/** A cue on its way to a team. */
export interface PendingCue {
  readonly toTeamId: string;
  readonly fromTeamId: string;
  readonly trackId: string;
  readonly arrivesAtS: number;
}

export type MissionEventKind =
  | 'cue-sent'
  | 'cue-arrived'
  | 'forced-relocation'
  | 'team-lost'
  | 'emitter-relocated'
  | 'emitter-overrun'
  | 'air-recovered'
  | 'enemy-fix'
  | 'enemy-fire-missed'
  | 'jam-start'
  | 'jam-stop'
  | 'jam-effect'
  | 'report';

/** Something that happened during the mission, for the log and the debrief. */
export interface MissionEvent {
  readonly timeS: number;
  readonly kind: MissionEventKind;
  readonly teamId: string | null;
  readonly text: string;
}
