/**
 * Signal tracks: what the player has tagged on the spectrum display. Pure.
 */
import { transmitOverlapS } from '../sim/emitters';
import type { SimEmitter } from '../sim/emitters';
import { binFrequencyMhz, frequencyToBin } from './computeSpectrum';
import type { SpectrumSource } from './computeSpectrum';
import { SPECTRUM_BIN_COUNT } from './receiver';
import type { ReceiverTuning } from './receiver';
import { peakWidthBins } from './waterfall';

/** The player's identification of a track: a threat type id from the cards, or one of the fixed labels. */
export type TrackIdentity = string;
export const IDENTITY_UNKNOWN = 'unknown';
export const IDENTITY_FRIENDLY = 'friendly';
export const IDENTITY_NEUTRAL = 'neutral';

export interface SignalTrack {
  /** T1, T2, ... */
  readonly id: string;
  /** Centre frequency (MHz). For a hopper: the centre of the band it was seen in. */
  readonly freqMhz: number;
  /** Extent of the track (MHz): the signal's width, or the whole band for a hopper. */
  readonly bandMinMhz: number;
  readonly bandMaxMhz: number;
  /** Estimated signal bandwidth on one channel (Hz). */
  readonly estimatedBandwidthHz: number;
  /** The player flagged it as a frequency hopper. */
  readonly hopping: boolean;
  readonly firstSeenS: number;
  readonly lastSeenS: number;
  /** The player's identification. */
  readonly identity: TrackIdentity;
  /** Sensor (team) whose receiver the tag was made on. */
  readonly taggedBySensorId: string;
  /**
   * Ground truth for the debrief only, never shown during play: the emitter that
   * produced the tagged peak, or null when the tag sits on noise.
   */
  readonly truthEmitterId: string | null;
}

/** Bandwidth estimate uses the run of bins within this many dB of the peak. */
export const BANDWIDTH_DROP_DB = 6;
/** A track counts as on the air when its strongest bin is this far above the median of the trace (dB). */
export const ACTIVITY_MARGIN_DB = 8;
/** How far back a transmission may lie for an emitter to be the truth behind a tag (s). */
export const TRUTH_RECENCY_S = 3;

export interface TagRequest {
  readonly trace: Float32Array;
  readonly tuning: ReceiverTuning;
  readonly markerBin: number;
  readonly hopping: boolean;
  readonly timeS: number;
  readonly sensorId: string;
  readonly sources: readonly SpectrumSource[];
}

/** True when the emitter ever occupies `freqMhz` (within `toleranceMhz` of its signal on any of its channels). */
export function emitterOccupies(emitter: SimEmitter, freqMhz: number, toleranceMhz: number): boolean {
  const reachMhz = emitter.bandwidthHz / 2e6 + toleranceMhz;
  if (emitter.hopSet === null) return Math.abs(emitter.freqMhz - freqMhz) <= reachMhz;
  const channels = emitter.hopSet.channelsMhz;
  for (let i = 0; i < channels.length; i += 1) {
    if (Math.abs(channels[i] - freqMhz) <= reachMhz) return true;
  }
  return false;
}

/**
 * The emitter behind a peak at `freqMhz`: the strongest received emitter that
 * occupies the frequency and was on the air within the last TRUTH_RECENCY_S
 * seconds. Null when there is none (the peak is noise or a stale trace).
 */
export function truthEmitterAt(
  sources: readonly SpectrumSource[],
  freqMhz: number,
  toleranceMhz: number,
  timeS: number,
): string | null {
  let best: SpectrumSource | null = null;
  for (const source of sources) {
    if (!emitterOccupies(source.emitter, freqMhz, toleranceMhz)) continue;
    if (!(transmitOverlapS(source.emitter.schedule, timeS - TRUTH_RECENCY_S, timeS) > 0)) continue;
    if (best === null || source.prDbm > best.prDbm) best = source;
  }
  return best === null ? null : best.emitter.id;
}

/** A hopper tag is made from the dots on the waterfall: its emitter may have fallen silent this long ago (s). */
export const HOPPER_TRUTH_RECENCY_S = 30;

/**
 * The emitter behind a hopper tag on a band: the strongest received hopper with a
 * channel inside [bandMinMhz, bandMaxMhz] that was on the air within the last
 * HOPPER_TRUTH_RECENCY_S seconds (the history the waterfall shows). Of several nets,
 * one with a channel at the marker is preferred. Null when there is none.
 */
export function truthHopperIn(
  sources: readonly SpectrumSource[],
  bandMinMhz: number,
  bandMaxMhz: number,
  timeS: number,
  marker?: { readonly freqMhz: number; readonly toleranceMhz: number },
): string | null {
  let best: SpectrumSource | null = null;
  let bestAtMarker = false;
  for (const source of sources) {
    const hopSet = source.emitter.hopSet;
    if (hopSet === null) continue;
    let inside = false;
    for (let i = 0; i < hopSet.channelsMhz.length && !inside; i += 1) {
      inside = hopSet.channelsMhz[i] >= bandMinMhz && hopSet.channelsMhz[i] <= bandMaxMhz;
    }
    if (!inside) continue;
    if (!(transmitOverlapS(source.emitter.schedule, timeS - HOPPER_TRUTH_RECENCY_S, timeS) > 0)) continue;
    // A marker placed on one of a net's own dots picks that net out of several.
    const atMarker = marker !== undefined && emitterOccupies(source.emitter, marker.freqMhz, marker.toleranceMhz);
    if (best === null || (atMarker && !bestAtMarker) || (atMarker === bestAtMarker && source.prDbm > best.prDbm)) {
      best = source;
      bestAtMarker = atMarker;
    }
  }
  return best === null ? null : best.emitter.id;
}

/** Builds a track from the marker the player tagged. `id` is assigned by the store. */
export function trackFromTag(request: TagRequest, id: string): SignalTrack {
  const { trace, tuning, markerBin } = request;
  const binMhz = tuning.spanMhz / SPECTRUM_BIN_COUNT;
  const widthBins = peakWidthBins(trace, markerBin, BANDWIDTH_DROP_DB);
  // The display cannot resolve less than the wider of a bin and the RBW.
  const estimatedBandwidthHz = Math.max(widthBins * binMhz * 1e6, tuning.rbwHz);
  const markerMhz = binFrequencyMhz(tuning, markerBin);
  const toleranceMhz = Math.max(binMhz, tuning.rbwHz / 1e6);
  const startMhz = tuning.centerMhz - tuning.spanMhz / 2;
  const halfMhz = estimatedBandwidthHz / 2e6;
  return {
    id,
    // A hopper is tracked as the band on display; its centre is the display centre.
    freqMhz: request.hopping ? tuning.centerMhz : markerMhz,
    bandMinMhz: request.hopping ? startMhz : markerMhz - halfMhz,
    bandMaxMhz: request.hopping ? startMhz + tuning.spanMhz : markerMhz + halfMhz,
    estimatedBandwidthHz,
    hopping: request.hopping,
    firstSeenS: request.timeS,
    lastSeenS: request.timeS,
    identity: IDENTITY_UNKNOWN,
    taggedBySensorId: request.sensorId,
    // A hopper is tagged as a band, wherever the marker happens to sit in it.
    truthEmitterId: request.hopping
      ? (truthHopperIn(request.sources, startMhz, startMhz + tuning.spanMhz, request.timeS, { freqMhz: markerMhz, toleranceMhz }) ??
        truthEmitterAt(request.sources, markerMhz, toleranceMhz, request.timeS))
      : truthEmitterAt(request.sources, markerMhz, toleranceMhz, request.timeS),
  };
}

/** Display bins [fromBin, toBin] a track covers on a tuning, or null when it is off screen. */
export function trackBinRange(track: SignalTrack, tuning: ReceiverTuning): { fromBin: number; toBin: number } | null {
  const fromBin = frequencyToBin(tuning, track.bandMinMhz);
  const toBin = frequencyToBin(tuning, track.bandMaxMhz);
  if (toBin < 0 || fromBin > SPECTRUM_BIN_COUNT - 1) return null;
  return { fromBin: Math.max(0, fromBin), toBin: Math.min(SPECTRUM_BIN_COUNT - 1, toBin) };
}

/** Median of the observed (non-NaN) levels of a trace, or NaN when nothing was observed. */
export function traceMedianDbm(trace: Float32Array): number {
  const observed: number[] = [];
  for (let i = 0; i < trace.length; i += 4) if (!Number.isNaN(trace[i])) observed.push(trace[i]);
  if (observed.length === 0) return Number.NaN;
  observed.sort((a, b) => a - b);
  return observed[observed.length >> 1];
}

/**
 * True when the track shows on the current trace: some bin of its range, among the
 * bins the receiver looked at this tick, stands ACTIVITY_MARGIN_DB above the
 * median level of the trace.
 */
export function isTrackActive(
  track: SignalTrack,
  trace: Float32Array,
  tuning: ReceiverTuning,
  liveBinRanges: ReadonlyArray<readonly [number, number]>,
  medianDbm: number,
): boolean {
  const range = trackBinRange(track, tuning);
  if (range === null || Number.isNaN(medianDbm)) return false;
  const threshold = medianDbm + ACTIVITY_MARGIN_DB;
  for (const [liveFrom, liveTo] of liveBinRanges) {
    const from = Math.max(range.fromBin, liveFrom);
    const to = Math.min(range.toBin, liveTo - 1);
    for (let bin = from; bin <= to; bin += 1) if (trace[bin] > threshold) return true;
  }
  return false;
}
