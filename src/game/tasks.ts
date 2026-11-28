/**
 * Team tasks: what a team does on its own while the player operates another
 * team's receiver. Pure helpers; the mission simulation applies them each tick.
 */
import { uniform01, uniformBetween, streamSeed, hashText } from '../sim/random';
import { binFrequencyMhz } from '../spectrum/computeSpectrum';
import type { ReceiverTuning } from '../spectrum/receiver';

export type TeamTask =
  | { readonly kind: 'idle' }
  /** Sweep a band and flag peaks into the possible-signals list. */
  | { readonly kind: 'scan'; readonly minMhz: number; readonly maxMhz: number }
  /** Park on a track's frequency and take a bearing whenever it is on the air (DF kit only). */
  | { readonly kind: 'watch'; readonly trackId: string }
  /** Radiate noise on a track's frequency (jammer kit only). */
  | { readonly kind: 'jam'; readonly trackId: string; readonly mode: 'spot' | 'barrage' }
  /** Relocate to a new hide site, then set up. */
  | { readonly kind: 'move'; readonly toXM: number; readonly toYM: number };

export const IDLE_TASK: TeamTask = { kind: 'idle' };

/** A tasked scan sweeps at this share of the manual sweep rate. */
export const SCAN_SWEEP_RATE_FACTOR = 0.7;
/** A peak must stand this far above the median of the trace to be flagged (dB). */
export const SCAN_PEAK_MARGIN_DB = 12;
/** A watching team takes at most one bearing per this many seconds. */
export const WATCH_BEARING_INTERVAL_S = 5;
/** Teams move at 4 km/h. */
export const TEAM_SPEED_MPS = 4000 / 3600;
/** Cues arrive after a comms delay drawn uniformly from this range (s). */
export const CUE_DELAY_MIN_S = 5;
export const CUE_DELAY_MAX_S = 15;

/** Comms delay of one cue (s): seeded per receiving team and cue number. */
export function cueDelayS(missionSeed: number, toTeamId: string, cueNumber: number): number {
  return uniformBetween(CUE_DELAY_MIN_S, CUE_DELAY_MAX_S, streamSeed(missionSeed, 'cue-delay'), hashText(toTeamId), cueNumber);
}

/** One step of a move at constant speed: the new position and whether the target was reached. */
export function moveStep(
  xM: number,
  yM: number,
  toXM: number,
  toYM: number,
  speedMps: number,
  dtS: number,
): { xM: number; yM: number; arrived: boolean } {
  const remainingM = Math.hypot(toXM - xM, toYM - yM);
  const stepM = speedMps * dtS;
  if (remainingM <= stepM) return { xM: toXM, yM: toYM, arrived: true };
  const fraction = stepM / remainingM;
  return { xM: xM + (toXM - xM) * fraction, yM: yM + (toYM - yM) * fraction, arrived: false };
}

/** A signal a scanning team has flagged: a frequency with activity, not identified. */
export interface PossibleSignal {
  readonly freqMhz: number;
  readonly peakDbm: number;
  readonly firstSeenS: number;
  readonly lastSeenS: number;
  readonly hits: number;
  readonly teamId: string;
  /**
   * Null for a steady signal on one frequency. For hopping activity: the band over
   * which short-lived peaks were seen (the entry's frequency is its centre).
   */
  readonly hopBandMhz: { readonly minMhz: number; readonly maxMhz: number } | null;
}

/** A peak must be seen on this many consecutive looks at its frequency to be flagged as a steady signal. */
export const SCAN_CONFIRM_LOOKS = 4;
/** This many unconfirmed peaks in one tick count as hopping activity. */
export const SCAN_HOPPING_PEAKS = 3;

/**
 * Separates steady signals from the scattered dwells of a hopper. `streaks` holds,
 * per frequency slot (freq / toleranceMhz, rounded), how many consecutive looks
 * showed a peak there; it is updated in place. A slot inside a frequency range the
 * receiver looked at this tick with no peak is reset. Returns the peaks that have
 * just reached or passed SCAN_CONFIRM_LOOKS, and the peaks that have not.
 */
export function confirmPeaks(
  streaks: Map<number, number>,
  peaks: ReadonlyArray<{ freqMhz: number; levelDbm: number }>,
  lookedAtMhz: ReadonlyArray<readonly [number, number]>,
  toleranceMhz: number,
): { confirmed: Array<{ freqMhz: number; levelDbm: number }>; unconfirmed: Array<{ freqMhz: number; levelDbm: number }> } {
  const seen = new Map<number, number>();
  const confirmed: Array<{ freqMhz: number; levelDbm: number }> = [];
  const unconfirmed: Array<{ freqMhz: number; levelDbm: number }> = [];
  for (const peak of peaks) {
    const slot = Math.round(peak.freqMhz / toleranceMhz);
    // A peak may wander by a bin between looks: continue the streak of a neighbouring slot.
    const previous = Math.max(streaks.get(slot) ?? 0, streaks.get(slot - 1) ?? 0, streaks.get(slot + 1) ?? 0);
    const count = previous + 1;
    seen.set(slot, Math.max(seen.get(slot) ?? 0, count));
    if (count >= SCAN_CONFIRM_LOOKS) confirmed.push(peak);
    else unconfirmed.push(peak);
  }
  for (const slot of [...streaks.keys()]) {
    const freqMhz = slot * toleranceMhz;
    if (lookedAtMhz.some(([lowMhz, highMhz]) => freqMhz >= lowMhz && freqMhz <= highMhz)) streaks.delete(slot);
  }
  for (const [slot, count] of seen) streaks.set(slot, count);
  return { confirmed, unconfirmed };
}

/**
 * Peaks of a trace: local maxima among the bins the receiver looked at this tick
 * that stand `marginDb` above `medianDbm`. One entry per run of bins above the
 * threshold (its strongest bin).
 */
export function findPeaks(
  trace: Float32Array,
  tuning: ReceiverTuning,
  liveBinRanges: ReadonlyArray<readonly [number, number]>,
  medianDbm: number,
  marginDb: number = SCAN_PEAK_MARGIN_DB,
): Array<{ freqMhz: number; levelDbm: number }> {
  const peaks: Array<{ freqMhz: number; levelDbm: number }> = [];
  if (Number.isNaN(medianDbm)) return peaks;
  const threshold = medianDbm + marginDb;
  for (const [from, to] of liveBinRanges) {
    let bestBin = -1;
    for (let bin = from; bin <= to; bin += 1) {
      const above = bin < to && trace[bin] > threshold;
      if (above) {
        if (bestBin < 0 || trace[bin] > trace[bestBin]) bestBin = bin;
      } else if (bestBin >= 0) {
        peaks.push({ freqMhz: binFrequencyMhz(tuning, bestBin), levelDbm: trace[bestBin] });
        bestBin = -1;
      }
    }
  }
  return peaks;
}

/**
 * Adds a flagged peak to the possible-signals list: merged into an entry within
 * `toleranceMhz` (updating its last-seen time, hit count and strongest level),
 * otherwise appended. Returns the new list (sorted by frequency).
 */
export function mergePossibleSignal(
  list: readonly PossibleSignal[],
  freqMhz: number,
  levelDbm: number,
  timeS: number,
  teamId: string,
  toleranceMhz: number,
): PossibleSignal[] {
  const index = list.findIndex((entry) => entry.hopBandMhz === null && Math.abs(entry.freqMhz - freqMhz) <= toleranceMhz);
  if (index < 0) {
    return [...list, { freqMhz, peakDbm: levelDbm, firstSeenS: timeS, lastSeenS: timeS, hits: 1, teamId, hopBandMhz: null }].sort(
      (a, b) => a.freqMhz - b.freqMhz,
    );
  }
  const entry = list[index];
  const stronger = levelDbm > entry.peakDbm;
  const merged: PossibleSignal = {
    ...entry,
    freqMhz: stronger ? freqMhz : entry.freqMhz,
    peakDbm: stronger ? levelDbm : entry.peakDbm,
    lastSeenS: timeS,
    hits: entry.hits + 1,
  };
  return [...list.slice(0, index), merged, ...list.slice(index + 1)];
}

/** A seeded point 1 to `maxKm` km away in a seeded direction, clamped into the map with a margin. */
export function relocationTarget(
  seed: number,
  xM: number,
  yM: number,
  minM: number,
  maxM: number,
  mapWidthM: number,
  mapHeightM: number,
  attempt = 0,
): { xM: number; yM: number } {
  const angle = 2 * Math.PI * uniform01(seed, attempt, 1);
  const distM = minM + (maxM - minM) * uniform01(seed, attempt, 2);
  const marginM = 300;
  const clamp = (value: number, limit: number): number => Math.min(limit - marginM, Math.max(marginM, value));
  return { xM: clamp(xM + Math.sin(angle) * distM, mapWidthM), yM: clamp(yM - Math.cos(angle) * distM, mapHeightM) };
}

/**
 * Records hopping activity seen by a team: one entry per team, whose band grows to
 * cover every short-lived peak seen so far. Returns the new list.
 */
export function mergeHoppingActivity(
  list: readonly PossibleSignal[],
  minMhz: number,
  maxMhz: number,
  levelDbm: number,
  timeS: number,
  teamId: string,
): PossibleSignal[] {
  const index = list.findIndex((entry) => entry.hopBandMhz !== null && entry.teamId === teamId);
  if (index < 0) {
    return [
      ...list,
      { freqMhz: (minMhz + maxMhz) / 2, peakDbm: levelDbm, firstSeenS: timeS, lastSeenS: timeS, hits: 1, teamId, hopBandMhz: { minMhz, maxMhz } },
    ].sort((a, b) => a.freqMhz - b.freqMhz);
  }
  const entry = list[index];
  const band = entry.hopBandMhz ?? { minMhz, maxMhz };
  const merged = { minMhz: Math.min(band.minMhz, minMhz), maxMhz: Math.max(band.maxMhz, maxMhz) };
  const next: PossibleSignal = {
    ...entry,
    freqMhz: (merged.minMhz + merged.maxMhz) / 2,
    peakDbm: Math.max(entry.peakDbm, levelDbm),
    lastSeenS: timeS,
    hits: entry.hits + 1,
    hopBandMhz: merged,
  };
  return [...list.slice(0, index), next, ...list.slice(index + 1)].sort((a, b) => a.freqMhz - b.freqMhz);
}
