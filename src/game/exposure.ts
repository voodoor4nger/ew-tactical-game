/**
 * Team exposure: how fast a team's meter rises and what crossing the threshold
 * costs. Pure.
 */
import type { ExposureSettings } from '../data/types';

export type { ExposureSettings } from '../data/types';
export type ExposurePenalty = ExposureSettings['penalty'];

export const DEFAULT_EXPOSURE_SETTINGS: ExposureSettings = {
  baseRatePerMin: 0.02,
  losFactor: 3,
  transmitJump: 0.08,
  threshold: 1,
  penalty: 'relocate',
  afterRelocation: 0.3,
  jamRatePerMin: 0.2,
};

/** Extra rise of the meter per second while a team is jamming. */
export function jamExposureRatePerS(settings: ExposureSettings): number {
  return (settings.jamRatePerMin ?? DEFAULT_EXPOSURE_SETTINGS.jamRatePerMin ?? 0) / 60;
}

/** Rise of the meter per second for a receiving team that has line of sight to `losShare` (0..1) of the enemy positions. */
export function exposureRatePerS(losShare: number, settings: ExposureSettings): number {
  const share = Math.min(1, Math.max(0, losShare));
  return (settings.baseRatePerMin / 60) * (1 + settings.losFactor * share);
}
