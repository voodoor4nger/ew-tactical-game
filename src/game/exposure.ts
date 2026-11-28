/**
 * Team exposure: how fast a team's meter rises and what crossing the threshold
 * costs. Pure.
 */
export type ExposurePenalty = 'relocate' | 'lost';

export interface ExposureSettings {
  /** Rise per minute while a team is set up and receiving, with no line of sight to any enemy position. */
  readonly baseRatePerMin: number;
  /** Extra rate factor at full line of sight: rate = base * (1 + losFactor * share of enemy positions in sight). */
  readonly losFactor: number;
  /** Jump each time the team transmits (sends a cue or a report). */
  readonly transmitJump: number;
  /** Meter value at which the enemy reacts. */
  readonly threshold: number;
  /** What the reaction does to the team. */
  readonly penalty: ExposurePenalty;
  /** Meter value after a forced relocation. */
  readonly afterRelocation: number;
}

export const DEFAULT_EXPOSURE_SETTINGS: ExposureSettings = {
  baseRatePerMin: 0.02,
  losFactor: 3,
  transmitJump: 0.08,
  threshold: 1,
  penalty: 'relocate',
  afterRelocation: 0.3,
};

/** Rise of the meter per second for a receiving team that has line of sight to `losShare` (0..1) of the enemy positions. */
export function exposureRatePerS(losShare: number, settings: ExposureSettings): number {
  const share = Math.min(1, Math.max(0, losShare));
  return (settings.baseRatePerMin / 60) * (1 + settings.losFactor * share);
}
