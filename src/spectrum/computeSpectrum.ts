/**
 * Per-tick spectrum: the power the receiver's display shows in each bin for one
 * simulation tick. A pure function of the tuning, the emitters, their received
 * powers and the time, so what the player sees (including what a sweep misses)
 * follows from the model instead of being scripted.
 */
import type { ExternalNoiseEnvironment } from '../data/types';
import { hopChannelIndex, transmitOverlapS } from '../sim/emitters';
import type { SimEmitter } from '../sim/emitters';
import { hashCoords } from '../sim/random';
import { systemNoiseFloorDbm } from './noise';
import { SPECTRUM_BIN_COUNT, sweepPlan, sweepSegmentAt } from './receiver';
import type { ReceiverSpec, ReceiverTuning } from './receiver';

/** One emitter as the receiver hears it this tick. */
export interface SpectrumSource {
  readonly emitter: SimEmitter;
  /** Received power of the whole signal at the receiver (dBm), from `computeLink`. */
  readonly prDbm: number;
}

export interface SpectrumTickInput {
  readonly receiver: ReceiverSpec;
  /** Already clamped with `clampTuning`. */
  readonly tuning: ReceiverTuning;
  readonly externalNoise: ExternalNoiseEnvironment;
  readonly sources: readonly SpectrumSource[];
  /** The tick covers mission time [tickStartMs, tickStartMs + tickMs). */
  readonly tickStartMs: number;
  readonly tickMs: number;
  /** Seed of the noise fluctuation (per receiver). */
  readonly noiseSeed: number;
}

export interface SpectrumTickResult {
  /**
   * Bins [binStart, binEnd) the receiver looked at during the tick, one pair per
   * visited sweep segment. Only these bins of the output were written.
   */
  readonly liveBinRanges: Array<[number, number]>;
}

/**
 * Number of independent power samples averaged per displayed point. The noise
 * "grass" of a bin is the mean of this many exponentially distributed powers (a
 * Rayleigh envelope squared), i.e. a gamma deviate with mean 1.
 */
export const NOISE_LOOKS = 4;

const TWO_POW_32 = 4294967296;

/** Mean-one noise fluctuation factor of one bin in one tick. */
export function noiseFluctuation(noiseSeed: number, tickIndex: number, bin: number): number {
  let sum = 0;
  for (let look = 0; look < NOISE_LOOKS; look += 1) {
    const uniform = (hashCoords(noiseSeed, tickIndex, bin, look) + 1) / TWO_POW_32; // (0, 1]
    sum -= Math.log(uniform);
  }
  return sum / NOISE_LOOKS;
}

const linearAccum = new Float64Array(SPECTRUM_BIN_COUNT);
const timeAccumMs = new Float64Array(SPECTRUM_BIN_COUNT);

/** Adds `powerMw` for `durationMs` to the bins whose measurement window overlaps [lowMhz, highMhz]. */
function addSignal(
  lowMhz: number,
  highMhz: number,
  powerMw: number,
  durationMs: number,
  startMhz: number,
  binMhz: number,
  halfWindowMhz: number,
  binFrom: number,
  binTo: number,
): void {
  // Bin b measures [centre - halfWindow, centre + halfWindow], centre = start + (b + 0.5) * binMhz.
  let first = Math.ceil((lowMhz - halfWindowMhz - startMhz) / binMhz - 0.5);
  let last = Math.floor((highMhz + halfWindowMhz - startMhz) / binMhz - 0.5);
  if (first < binFrom) first = binFrom;
  if (last > binTo - 1) last = binTo - 1;
  const energy = powerMw * durationMs;
  for (let bin = first; bin <= last; bin += 1) linearAccum[bin] += energy;
}

/**
 * Computes the display trace of one tick into `outDbm` (SPECTRUM_BIN_COUNT bins
 * across the displayed span, dBm). Only the bins the receiver looked at during the
 * tick are written; the others keep their previous content, which is how a slow
 * sweep leaves stale parts of the trace on screen.
 *
 *  - Noise per bin: the system noise floor in the RBW at the bin's frequency
 *    (receiver noise figure plus ITU-R P.372 external noise) times a seeded
 *    mean-one fluctuation.
 *  - A signal of bandwidth BW adds Pr + 10 log10(min(1, RBW / BW)) to every bin
 *    whose measurement window (the wider of the RBW and the bin) overlaps it,
 *    scaled by the share of the observation time it was on the air. Powers add in
 *    linear units.
 *  - The receiver only sees energy inside its instantaneous bandwidth. A wider
 *    span is covered segment by segment (see `sweepPlan`); a burst that falls
 *    between visits is not seen.
 *  - A hopper contributes only on the channels of the dwells that happened while
 *    the receiver was looking, each for the time it actually spent there.
 */
export function computeSpectrumTick(input: SpectrumTickInput, outDbm: Float32Array): SpectrumTickResult {
  if (outDbm.length !== SPECTRUM_BIN_COUNT) {
    throw new Error(`computeSpectrumTick: the output needs ${SPECTRUM_BIN_COUNT} bins`);
  }
  const { receiver, tuning, sources, tickStartMs, tickMs } = input;
  const plan = sweepPlan(receiver, tuning);
  const startMhz = plan.startMhz;
  const binMhz = tuning.spanMhz / SPECTRUM_BIN_COUNT;
  const rbwMhz = tuning.rbwHz / 1e6;
  const halfWindowMhz = Math.max(rbwMhz, binMhz) / 2;
  const tickEndMs = tickStartMs + tickMs;
  const tickIndex = Math.round(tickStartMs / tickMs);

  linearAccum.fill(0);
  timeAccumMs.fill(0);
  const liveBinRanges: Array<[number, number]> = [];

  // Walk the tick in pieces during which the sweep sits on one segment.
  let pieceStartMs = tickStartMs;
  while (pieceStartMs < tickEndMs - 1e-9) {
    let pieceEndMs = tickEndMs;
    let segment = 0;
    if (plan.segmentCount > 1) {
      segment = sweepSegmentAt(plan, tuning.sweepStartMs, pieceStartMs + 1e-6);
      const stepsDone = Math.floor((pieceStartMs + 1e-6 - tuning.sweepStartMs) / plan.dwellMs);
      const nextBoundaryMs = tuning.sweepStartMs + (stepsDone + 1) * plan.dwellMs;
      if (nextBoundaryMs < pieceEndMs) pieceEndMs = nextBoundaryMs;
    }
    const pieceMs = pieceEndMs - pieceStartMs;
    const segmentLowMhz = startMhz + segment * plan.segmentMhz;
    const segmentHighMhz = Math.min(segmentLowMhz + plan.segmentMhz, startMhz + tuning.spanMhz);
    const binFrom = Math.max(0, Math.round((segmentLowMhz - startMhz) / binMhz));
    const binTo = Math.min(SPECTRUM_BIN_COUNT, Math.round((segmentHighMhz - startMhz) / binMhz));

    if (binTo > binFrom && pieceMs > 0) {
      for (let bin = binFrom; bin < binTo; bin += 1) timeAccumMs[bin] += pieceMs;
      const lastRange = liveBinRanges[liveBinRanges.length - 1];
      if (lastRange === undefined || lastRange[0] !== binFrom || lastRange[1] !== binTo) {
        liveBinRanges.push([binFrom, binTo]);
      }

      for (let s = 0; s < sources.length; s += 1) {
        const emitter = sources[s].emitter;
        const bandwidthMhz = emitter.bandwidthHz / 1e6;
        const halfBandwidthMhz = bandwidthMhz / 2;
        // Share of the signal power that falls into one resolution bandwidth.
        const powerMw = 10 ** (sources[s].prDbm / 10) * Math.min(1, rbwMhz / bandwidthMhz);

        if (emitter.hopSet === null) {
          const lowMhz = emitter.freqMhz - halfBandwidthMhz;
          const highMhz = emitter.freqMhz + halfBandwidthMhz;
          if (highMhz < segmentLowMhz || lowMhz > segmentHighMhz) continue;
          const onMs = 1000 * transmitOverlapS(emitter.schedule, pieceStartMs / 1000, pieceEndMs / 1000);
          if (onMs > 0) addSignal(lowMhz, highMhz, powerMw, onMs, startMhz, binMhz, halfWindowMhz, binFrom, binTo);
          continue;
        }

        // Hopper: one contribution per dwell that overlaps this piece.
        const hopSet = emitter.hopSet;
        const dwellMs = hopSet.dwellMs;
        const firstHop = Math.floor(pieceStartMs / dwellMs + 1e-9);
        for (let hop = firstHop; hop * dwellMs < pieceEndMs - 1e-9; hop += 1) {
          const fromMs = Math.max(pieceStartMs, hop * dwellMs);
          const toMs = Math.min(pieceEndMs, (hop + 1) * dwellMs);
          if (toMs <= fromMs) continue;
          const channelMhz = hopSet.channelsMhz[hopChannelIndex(hopSet, hop)];
          const lowMhz = channelMhz - halfBandwidthMhz;
          const highMhz = channelMhz + halfBandwidthMhz;
          if (highMhz < segmentLowMhz || lowMhz > segmentHighMhz) continue;
          const onMs = 1000 * transmitOverlapS(emitter.schedule, fromMs / 1000, toMs / 1000);
          if (onMs > 0) addSignal(lowMhz, highMhz, powerMw, onMs, startMhz, binMhz, halfWindowMhz, binFrom, binTo);
        }
      }
    }
    pieceStartMs = pieceEndMs;
  }

  // Average over the time each bin was observed and add the noise.
  for (let bin = 0; bin < SPECTRUM_BIN_COUNT; bin += 1) {
    const observedMs = timeAccumMs[bin];
    if (!(observedMs > 0)) continue;
    const freqMhz = startMhz + (bin + 0.5) * binMhz;
    const floorDbm = systemNoiseFloorDbm(tuning.rbwHz, receiver.noiseFigureDb, freqMhz, input.externalNoise);
    const noiseMw = 10 ** (floorDbm / 10) * noiseFluctuation(input.noiseSeed, tickIndex, bin);
    outDbm[bin] = 10 * Math.log10(noiseMw + linearAccum[bin] / observedMs);
  }
  return { liveBinRanges };
}

/** Frequency (MHz) of the centre of a display bin. */
export function binFrequencyMhz(tuning: ReceiverTuning, bin: number): number {
  return tuning.centerMhz - tuning.spanMhz / 2 + ((bin + 0.5) * tuning.spanMhz) / SPECTRUM_BIN_COUNT;
}

/** Display bin that contains a frequency (may be outside 0 .. SPECTRUM_BIN_COUNT - 1). */
export function frequencyToBin(tuning: ReceiverTuning, freqMhz: number): number {
  return Math.floor(((freqMhz - (tuning.centerMhz - tuning.spanMhz / 2)) / tuning.spanMhz) * SPECTRUM_BIN_COUNT);
}
