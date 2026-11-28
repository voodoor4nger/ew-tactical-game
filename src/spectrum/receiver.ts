/**
 * Receiver model of the spectrum display: what a kit item can tune, how much it
 * sees at once and how it sweeps a wider span. Pure functions.
 */
import type { AntennaSpec } from '../data/types';

/** How a receiver can take a line of bearing. */
export type DfCapability = 'none' | 'manual' | 'instantaneous';

export interface ReceiverSpec {
  readonly id: string;
  readonly freqMinMhz: number;
  readonly freqMaxMhz: number;
  /** Instantaneous bandwidth: the slice of spectrum seen at one moment (MHz). */
  readonly ibwMhz: number;
  /** Selectable resolution bandwidths (Hz), ascending. */
  readonly rbwOptionsHz: readonly number[];
  readonly noiseFigureDb: number;
  /** SNR needed for a usable intercept or bearing (dB). */
  readonly snrReqDb: number;
  /** Fastest sweep across a span wider than the IBW (MHz/s). */
  readonly maxSweepRateMhzPerS: number;
  readonly df: DfCapability;
  readonly antenna: AntennaSpec;
}

/** What the operator has dialled in. */
export interface ReceiverTuning {
  readonly centerMhz: number;
  readonly spanMhz: number;
  readonly rbwHz: number;
  /** Mission time (ms) at which the current sweep started (the last retune). */
  readonly sweepStartMs: number;
  /** Fraction of the maximum sweep rate in use, (0, 1]. Tasked scanning is slower than manual. */
  readonly sweepRateFactor: number;
}

/** Number of display bins across the displayed span. */
export const SPECTRUM_BIN_COUNT = 1024;

export const SPAN_PRESETS_MHZ: readonly number[] = [1, 5, 10, 20, 58, 100, 500, 2980];

/** The tuning clamped to what the receiver can do: span within its range, centre so the span fits. */
export function clampTuning(receiver: ReceiverSpec, tuning: ReceiverTuning): ReceiverTuning {
  const rangeMhz = receiver.freqMaxMhz - receiver.freqMinMhz;
  const spanMhz = Math.min(Math.max(tuning.spanMhz, 0.05), rangeMhz);
  const halfSpanMhz = spanMhz / 2;
  const centerMhz = Math.min(
    Math.max(tuning.centerMhz, receiver.freqMinMhz + halfSpanMhz),
    receiver.freqMaxMhz - halfSpanMhz,
  );
  const options = receiver.rbwOptionsHz;
  let rbwHz = options[0];
  for (const option of options) {
    if (Math.abs(option - tuning.rbwHz) < Math.abs(rbwHz - tuning.rbwHz)) rbwHz = option;
  }
  const sweepRateFactor = Math.min(Math.max(tuning.sweepRateFactor, 0.01), 1);
  return { centerMhz, spanMhz, rbwHz, sweepStartMs: tuning.sweepStartMs, sweepRateFactor };
}

export interface SweepPlan {
  /** Lowest displayed frequency (MHz). */
  readonly startMhz: number;
  /** 1 when the span fits inside the IBW (no sweep). */
  readonly segmentCount: number;
  /** Width of one segment (MHz): the IBW, or the span when it is narrower. */
  readonly segmentMhz: number;
  /** Time spent on each segment (ms). Infinity when there is no sweep. */
  readonly dwellMs: number;
  /** Time for one pass over the whole span (ms). Infinity when there is no sweep. */
  readonly periodMs: number;
}

/**
 * How the receiver covers the displayed span. A span no wider than the IBW is
 * seen whole, all the time. A wider span is covered in steps of one IBW, each held
 * for ibw / sweepRate, one after the other, starting again at the low end.
 */
export function sweepPlan(receiver: ReceiverSpec, tuning: ReceiverTuning): SweepPlan {
  const startMhz = tuning.centerMhz - tuning.spanMhz / 2;
  if (tuning.spanMhz <= receiver.ibwMhz + 1e-9) {
    return { startMhz, segmentCount: 1, segmentMhz: tuning.spanMhz, dwellMs: Infinity, periodMs: Infinity };
  }
  const segmentCount = Math.ceil(tuning.spanMhz / receiver.ibwMhz - 1e-9);
  const rateMhzPerS = receiver.maxSweepRateMhzPerS * tuning.sweepRateFactor;
  const dwellMs = (1000 * receiver.ibwMhz) / rateMhzPerS;
  return { startMhz, segmentCount, segmentMhz: receiver.ibwMhz, dwellMs, periodMs: dwellMs * segmentCount };
}

/** Index of the segment the receiver is on at mission time `timeMs`. */
export function sweepSegmentAt(plan: SweepPlan, sweepStartMs: number, timeMs: number): number {
  if (plan.segmentCount === 1) return 0;
  const steps = Math.floor((timeMs - sweepStartMs) / plan.dwellMs);
  return ((steps % plan.segmentCount) + plan.segmentCount) % plan.segmentCount;
}

/**
 * Probability that a burst of `burstMs`, starting at a random moment, is on the
 * air at some time while the sweep sits on its segment: the chance that an
 * interval of length burst overlaps a window of length dwell that recurs every
 * period, min(1, (dwell + burst) / period). 1 when there is no sweep.
 */
export function sweepInterceptProbability(plan: SweepPlan, burstMs: number): number {
  if (plan.segmentCount === 1) return 1;
  return Math.min(1, (plan.dwellMs + burstMs) / plan.periodMs);
}
