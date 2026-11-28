/**
 * Emitter behaviour over mission time: transmit schedules, frequency hopping and
 * movement. Pure and deterministic: everything derives from a seed, and every
 * query is a function of time, so the sim can be stepped, replayed or sampled at
 * any instant with the same answers.
 */
import { hashCoords, mixHash, streamSeed, uniform01, uniformBetween } from './random';

// ---------------------------------------------------------------------------
// Transmit schedules
// ---------------------------------------------------------------------------

/**
 * When an emitter is on the air.
 *  - 'continuous': always.
 *  - 'intervals': alternating transmissions and silences with uniformly
 *    distributed lengths. A voice net is short transmissions with long silences;
 *    a datalink is long transmissions with short silences.
 */
export type TransmitBehavior =
  | { readonly kind: 'continuous' }
  | {
      readonly kind: 'intervals';
      readonly onMinS: number;
      readonly onMaxS: number;
      readonly offMinS: number;
      readonly offMaxS: number;
      /** True when the mission starts inside a transmission; otherwise inside a silence. */
      readonly startsOn: boolean;
    };

/** Push-to-talk voice net: bursts of 2 to 10 s, gaps of 20 to 120 s. */
export const VOICE_NET_BEHAVIOR: TransmitBehavior = {
  kind: 'intervals',
  onMinS: 2,
  onMaxS: 10,
  offMinS: 20,
  offMaxS: 120,
  startsOn: false,
};

/** Datalink: effectively continuous, with a 1 to 3 s gap every 60 to 180 s. */
export const DATALINK_BEHAVIOR: TransmitBehavior = {
  kind: 'intervals',
  onMinS: 60,
  onMaxS: 180,
  offMinS: 1,
  offMaxS: 3,
  startsOn: true,
};

export const CONTINUOUS_BEHAVIOR: TransmitBehavior = { kind: 'continuous' };

/**
 * Transmissions of a whole mission as a flat array of [startS, endS) pairs in
 * ascending order: schedule[2 i] is the start of transmission i and
 * schedule[2 i + 1] its end. Transmissions are clipped to [0, missionLengthS].
 *
 * For 'intervals' the first interval is entered at a random point (a uniform
 * fraction of its drawn length is already over at t = 0), so emitters with the
 * same behaviour are not in step.
 */
export function buildSchedule(behavior: TransmitBehavior, missionLengthS: number, seed: number): Float64Array {
  if (behavior.kind === 'continuous') return new Float64Array([0, missionLengthS]);
  if (!(behavior.onMinS > 0) || !(behavior.offMinS > 0)) {
    throw new Error('buildSchedule: interval lengths must be positive');
  }
  const pairs: number[] = [];
  let on = behavior.startsOn;
  let intervalIndex = 0;
  const drawLengthS = (isOn: boolean, index: number): number =>
    isOn
      ? uniformBetween(behavior.onMinS, behavior.onMaxS, seed, index, 1)
      : uniformBetween(behavior.offMinS, behavior.offMaxS, seed, index, 2);

  // The interval in progress at t = 0 started before the mission.
  let timeS = -drawLengthS(on, 0) * uniform01(seed, 0, 3);
  while (timeS < missionLengthS) {
    const endS = timeS + drawLengthS(on, intervalIndex);
    if (on) {
      const startClippedS = Math.max(0, timeS);
      const endClippedS = Math.min(missionLengthS, endS);
      if (endClippedS > startClippedS) pairs.push(startClippedS, endClippedS);
    }
    timeS = endS;
    on = !on;
    intervalIndex += 1;
  }
  return Float64Array.from(pairs);
}

/** Index of the transmission that contains `timeS`, or -1 when the emitter is silent then. */
export function transmissionIndexAt(schedule: Float64Array, timeS: number): number {
  let low = 0;
  let high = schedule.length / 2 - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (timeS < schedule[2 * mid]) high = mid - 1;
    else if (timeS >= schedule[2 * mid + 1]) low = mid + 1;
    else return mid;
  }
  return -1;
}

/** True when the emitter is transmitting at `timeS` (start inclusive, end exclusive). */
export function isTransmittingAt(schedule: Float64Array, timeS: number): boolean {
  return transmissionIndexAt(schedule, timeS) >= 0;
}

/** Seconds of transmission inside [fromS, toS). */
export function transmitOverlapS(schedule: Float64Array, fromS: number, toS: number): number {
  let totalS = 0;
  for (let i = 0; i < schedule.length; i += 2) {
    if (schedule[i] >= toS) break;
    const overlapS = Math.min(toS, schedule[i + 1]) - Math.max(fromS, schedule[i]);
    if (overlapS > 0) totalS += overlapS;
  }
  return totalS;
}

/** End of the first transmission that ends at or after `timeS`, or null when there is none. */
export function transmissionEndAfterS(schedule: Float64Array, timeS: number): number | null {
  for (let i = 0; i < schedule.length; i += 2) {
    if (schedule[i + 1] >= timeS) return schedule[i + 1];
  }
  return null;
}

// ---------------------------------------------------------------------------
// Frequency hopping
// ---------------------------------------------------------------------------

/** The channels of one hopping net and how it moves between them. */
export interface HopSet {
  /** Channel centre frequencies (MHz), ascending, all distinct. */
  readonly channelsMhz: Float64Array;
  /** Time on each channel (ms). */
  readonly dwellMs: number;
  /** Seed of the hop sequence. */
  readonly seed: number;
}

/**
 * Picks `channelCount` distinct channels on a raster of `spacingMhz` inside
 * [bandMinMhz, bandMaxMhz], scattered across the band, fixed for the mission.
 * Raster channel k is centred at bandMinMhz + (k + 0.5) * spacingMhz.
 */
export function buildHopSet(
  seed: number,
  bandMinMhz: number,
  bandMaxMhz: number,
  channelCount: number,
  spacingMhz: number,
  dwellMs: number,
): HopSet {
  const rasterCount = Math.floor((bandMaxMhz - bandMinMhz) / spacingMhz + 1e-9);
  if (!(channelCount >= 1) || channelCount > rasterCount) {
    throw new Error(`buildHopSet: cannot pick ${channelCount} channels from a raster of ${rasterCount}`);
  }
  if (!(dwellMs > 0)) throw new Error('buildHopSet: dwellMs must be positive');
  // Partial Fisher-Yates shuffle of the raster indices, driven by the seed.
  const indices = new Int32Array(rasterCount);
  for (let i = 0; i < rasterCount; i += 1) indices[i] = i;
  const pickSeed = streamSeed(seed, 'hop-channels');
  for (let i = 0; i < channelCount; i += 1) {
    const j = i + Math.floor(uniform01(pickSeed, i) * (rasterCount - i));
    const swap = indices[i];
    indices[i] = indices[j];
    indices[j] = swap;
  }
  const chosen = Array.from(indices.subarray(0, channelCount)).sort((a, b) => a - b);
  const channelsMhz = new Float64Array(channelCount);
  for (let i = 0; i < channelCount; i += 1) channelsMhz[i] = bandMinMhz + (chosen[i] + 0.5) * spacingMhz;
  return { channelsMhz, dwellMs, seed: streamSeed(seed, 'hop-sequence') };
}

/** Index of the dwell in progress at `timeMs`: floor(timeMs / dwellMs). */
export function hopIndexAt(hopSet: HopSet, timeMs: number): number {
  return Math.floor(timeMs / hopSet.dwellMs);
}

/** Index into `channelsMhz` of the channel used during dwell `hopIndex`. */
export function hopChannelIndex(hopSet: HopSet, hopIndex: number): number {
  return hashCoords(hopSet.seed, hopIndex) % hopSet.channelsMhz.length;
}

/**
 * Channel indices of the dwells that START inside [fromMs, toMs), in time order,
 * written to `out` (cleared first). One 50 ms tick with a 10 ms dwell gives
 * exactly five entries. Returns `out`.
 */
export function hopChannelsDuring(hopSet: HopSet, fromMs: number, toMs: number, out: number[] = []): number[] {
  out.length = 0;
  const firstHop = Math.ceil(fromMs / hopSet.dwellMs - 1e-9);
  for (let hop = firstHop; hop * hopSet.dwellMs < toMs - 1e-9; hop += 1) {
    out.push(hopChannelIndex(hopSet, hop));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Frequency assignment
// ---------------------------------------------------------------------------

/**
 * A fixed operating frequency for an emitter, drawn from the seed on a raster
 * inside [bandMinMhz, bandMaxMhz], keeping the whole signal inside the band.
 */
export function chooseFrequencyMhz(
  seed: number,
  bandMinMhz: number,
  bandMaxMhz: number,
  bandwidthHz: number,
  rasterMhz: number,
): number {
  const halfBandwidthMhz = bandwidthHz / 2e6;
  const lowMhz = bandMinMhz + halfBandwidthMhz;
  const highMhz = bandMaxMhz - halfBandwidthMhz;
  if (!(highMhz > lowMhz)) return (bandMinMhz + bandMaxMhz) / 2;
  const steps = Math.max(1, Math.floor((highMhz - lowMhz) / rasterMhz));
  const step = Math.floor(uniform01(streamSeed(seed, 'frequency')) * (steps + 1));
  return lowMhz + Math.min(step, steps) * rasterMhz;
}

// ---------------------------------------------------------------------------
// Movement
// ---------------------------------------------------------------------------

export interface PositionM {
  xM: number;
  yM: number;
}

/** A scripted path flown or driven at constant speed. */
export interface MovementPath {
  /** At least one waypoint (m). */
  readonly waypoints: readonly PositionM[];
  readonly speedMps: number;
  /** True: after the last waypoint the path returns to the first and repeats. */
  readonly loop: boolean;
  /** Mission time at which movement starts (s). Before it the emitter sits at the first waypoint. */
  readonly startS: number;
}

/** Total length of the path (m), including the closing leg when it loops. */
export function pathLengthM(path: MovementPath): number {
  const points = path.waypoints;
  let lengthM = 0;
  for (let i = 1; i < points.length; i += 1) {
    lengthM += Math.hypot(points[i].xM - points[i - 1].xM, points[i].yM - points[i - 1].yM);
  }
  if (path.loop && points.length > 1) {
    lengthM += Math.hypot(points[0].xM - points[points.length - 1].xM, points[0].yM - points[points.length - 1].yM);
  }
  return lengthM;
}

/** Position on the path at mission time `timeS`. A non-looping path ends at its last waypoint. */
export function positionOnPath(path: MovementPath, timeS: number): PositionM {
  const points = path.waypoints;
  if (points.length === 0) throw new Error('positionOnPath: a path needs at least one waypoint');
  const totalM = pathLengthM(path);
  if (points.length === 1 || !(totalM > 0) || timeS <= path.startS) return { xM: points[0].xM, yM: points[0].yM };

  let travelledM = (timeS - path.startS) * path.speedMps;
  if (path.loop) travelledM %= totalM;
  else if (travelledM >= totalM) {
    const last = points[points.length - 1];
    return { xM: last.xM, yM: last.yM };
  }
  const legCount = path.loop ? points.length : points.length - 1;
  for (let leg = 0; leg < legCount; leg += 1) {
    const from = points[leg];
    const to = points[(leg + 1) % points.length];
    const legM = Math.hypot(to.xM - from.xM, to.yM - from.yM);
    if (travelledM <= legM && legM > 0) {
      const fraction = travelledM / legM;
      return { xM: from.xM + (to.xM - from.xM) * fraction, yM: from.yM + (to.yM - from.yM) * fraction };
    }
    travelledM -= legM;
  }
  return { xM: points[0].xM, yM: points[0].yM };
}

// ---------------------------------------------------------------------------
// Emitters of a mission
// ---------------------------------------------------------------------------

export type EmitterSide = 'enemy' | 'friendly' | 'neutral';

/** A transmitter in the mission simulation (enemy emitter or background clutter). */
export interface SimEmitter {
  readonly id: string;
  readonly label: string;
  readonly side: EmitterSide;
  /** `ThreatType.id` for enemy emitters, null for clutter. */
  readonly threatId: string | null;
  /** Short description of the signal, e.g. 'voice net', 'broadcast FM'. */
  readonly signalType: string;
  /** Position at mission start (m). Use `emitterPositionAt` for moving emitters. */
  readonly xM: number;
  readonly yM: number;
  readonly antennaHeightM: number;
  readonly antennaGainDbi: number;
  readonly txPowerDbm: number;
  /** Occupied bandwidth of the signal on one channel (Hz). */
  readonly bandwidthHz: number;
  /** Centre frequency (MHz). For a hopper: the centre of its hop set, used for the link budget. */
  readonly freqMhz: number;
  /** Null for fixed-frequency emitters. */
  readonly hopSet: HopSet | null;
  /** Flat [startS, endS) pairs, see `buildSchedule`. */
  readonly schedule: Float64Array;
  /** Null for static emitters. */
  readonly path: MovementPath | null;
}

/** Position of an emitter at mission time `timeS`. */
export function emitterPositionAt(emitter: SimEmitter, timeS: number): PositionM {
  if (emitter.path === null) return { xM: emitter.xM, yM: emitter.yM };
  return positionOnPath(emitter.path, timeS);
}

/** Lowest and highest frequency the emitter ever occupies (MHz), signal bandwidth included. */
export function emitterBandMhz(emitter: SimEmitter): { minMhz: number; maxMhz: number } {
  const halfBandwidthMhz = emitter.bandwidthHz / 2e6;
  if (emitter.hopSet === null) {
    return { minMhz: emitter.freqMhz - halfBandwidthMhz, maxMhz: emitter.freqMhz + halfBandwidthMhz };
  }
  const channels = emitter.hopSet.channelsMhz;
  return { minMhz: channels[0] - halfBandwidthMhz, maxMhz: channels[channels.length - 1] + halfBandwidthMhz };
}

/** Seed of everything random about one emitter of a mission. */
export function emitterSeed(scenarioSeed: number, emitterId: string): number {
  return mixHash(streamSeed(scenarioSeed, 'emitter'), streamSeed(0, emitterId));
}

// ---------------------------------------------------------------------------
// Relocation
// ---------------------------------------------------------------------------

/** The schedule with everything inside [fromS, toS) removed (transmissions are cut at the edges). */
export function silenceSchedule(schedule: Float64Array, fromS: number, toS: number): Float64Array {
  const pairs: number[] = [];
  for (let i = 0; i < schedule.length; i += 2) {
    const startS = schedule[i];
    const endS = schedule[i + 1];
    if (endS <= fromS || startS >= toS) {
      pairs.push(startS, endS);
      continue;
    }
    if (startS < fromS) pairs.push(startS, fromS);
    if (endS > toS) pairs.push(toS, endS);
  }
  return Float64Array.from(pairs);
}

/**
 * The emitter relocating: from `from` it moves in a straight line to `to` at
 * `speedMps`, starting at `startS`, and stays silent while on the move.
 * Returns the new emitter and its arrival time.
 */
export function relocateEmitter(
  emitter: SimEmitter,
  from: PositionM,
  to: PositionM,
  startS: number,
  speedMps: number,
): { emitter: SimEmitter; arrivesAtS: number } {
  const distM = Math.hypot(to.xM - from.xM, to.yM - from.yM);
  const arrivesAtS = startS + distM / speedMps;
  return {
    emitter: {
      ...emitter,
      xM: from.xM,
      yM: from.yM,
      schedule: silenceSchedule(emitter.schedule, startS, arrivesAtS),
      path: { waypoints: [from, to], speedMps, loop: false, startS },
    },
    arrivesAtS,
  };
}
