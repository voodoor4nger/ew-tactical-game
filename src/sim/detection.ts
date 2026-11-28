/**
 * Detection logic: which scenario emitters the player's sensors detect.
 *
 * A sensor detects an emitter when the emitter's frequency is inside the sensor
 * type's tuning range and the link's probability of detection exceeds
 * DETECTION_PD_THRESHOLD (strictly). Pure functions over `computeLink`, no DOM
 * and no worker: a handful of links is cheap enough for the main thread.
 */
import {
  emitterStation,
  linkOptionsFor,
  sensorCoversFreq,
  sensorStation,
} from '../data/stations';
import type {
  Emitter,
  GameData,
  LinkResult,
  PathProfile,
  PlacedSensor,
  SensorType,
  Terrain,
  ThreatType,
} from '../data/types';
import { computeLink } from '../rf/linkBudget';
import { createPathProfile, profileSampleCount } from '../rf/profile';

/** A sensor detects an emitter when the link's Pd is strictly above this. */
export const DETECTION_PD_THRESHOLD = 0.5;

/** One sensor / emitter pair. */
export interface PairDetection {
  sensorId: string;
  emitterId: string;
  /** The emitter's frequency is inside the sensor type's tuning range. */
  inBand: boolean;
  /** Link budget emitter -> sensor; null when the pair is out of band. */
  link: LinkResult | null;
  /** In band and link.pd > DETECTION_PD_THRESHOLD. */
  detected: boolean;
}

/** Per-emitter summary over all sensors. */
export interface EmitterDetection {
  emitterId: string;
  /** Detected by at least one sensor. */
  detected: boolean;
  /**
   * The sensor to show the emitter with: among the sensors that detect it (or,
   * when none does, among all in-band sensors) the one with the highest SNR;
   * the earlier sensor wins a tie. null when no sensor is in band.
   */
  bestSensorId: string | null;
  /** SNR of the best sensor's link (dB); -Infinity when there is none. */
  bestSnrDb: number;
  /** Pd of the best sensor's link; 0 when there is none. */
  bestPd: number;
}

export interface DetectionState {
  /** Every sensor / emitter pair, emitters in the outer loop: index = emitterIndex * sensorCount + sensorIndex. */
  pairs: PairDetection[];
  /** One entry per emitter, in the order of the `emitters` argument. */
  emitters: EmitterDetection[];
}

function findThreat(data: GameData, emitter: Emitter): ThreatType {
  const threat = data.threats.find((candidate) => candidate.id === emitter.threatId);
  if (threat === undefined) {
    throw new Error(`detection: emitter "${emitter.id}" has unknown threat type "${emitter.threatId}"`);
  }
  return threat;
}

function findSensorType(data: GameData, sensor: PlacedSensor): SensorType {
  const sensorType = data.sensors.find((candidate) => candidate.id === sensor.typeId);
  if (sensorType === undefined) {
    throw new Error(`detection: sensor "${sensor.id}" has unknown sensor type "${sensor.typeId}"`);
  }
  return sensorType;
}

/** A profile workspace long enough for any link across `terrain`. */
function createLinkWorkspace(terrain: Terrain): PathProfile {
  const diagonalM = Math.hypot(terrain.widthCells, terrain.heightCells) * terrain.cellSizeM;
  return createPathProfile(profileSampleCount(diagonalM, terrain.cellSizeM));
}

/** True when a probability of detection counts as a detection (strictly above the threshold). */
export function isDetectedPd(pd: number): boolean {
  return pd > DETECTION_PD_THRESHOLD;
}

/**
 * Link budget of one emitter -> sensor link with the conventions of
 * `evaluateDetections`: the emitter transmits with its threat type's station at
 * `emitter.freqMhz`, the sensor receives with its sensor type's station and
 * boresight azimuth, the noise bandwidth is the threat's signal bandwidth, and
 * L_misc and the vegetation table come from the catalogue.
 *
 * The link is computed whether or not the emitter is inside the sensor's tuning
 * range (the link inspector can show an out-of-band pair); use `sensorCoversFreq`
 * for the band check. Throws on an unknown threat or sensor type id.
 */
export function computeSensorEmitterLink(
  sensor: PlacedSensor,
  emitter: Emitter,
  data: GameData,
  terrain: Terrain,
  shadowingEnabled: boolean,
  workspace?: PathProfile,
): LinkResult {
  const threat = findThreat(data, emitter);
  const sensorType = findSensorType(data, sensor);
  return computeLink(
    emitterStation(emitter, threat),
    sensorStation(sensorType, sensor),
    emitter.freqMhz,
    terrain,
    linkOptionsFor(threat, data, shadowingEnabled, workspace),
  );
}

/**
 * Evaluate every sensor / emitter pair and summarise per emitter.
 *
 * Deterministic: the result depends only on the arguments (shadowing, when
 * enabled, is the deterministic per-link term of `computeLink`). Throws when a
 * sensor or an emitter names a type that is not in the catalogue.
 */
export function evaluateDetections(
  sensors: readonly PlacedSensor[],
  emitters: readonly Emitter[],
  data: GameData,
  terrain: Terrain,
  shadowingEnabled: boolean,
): DetectionState {
  const sensorTypes = sensors.map((sensor) => findSensorType(data, sensor));
  const workspace = sensors.length > 0 && emitters.length > 0 ? createLinkWorkspace(terrain) : undefined;

  const pairs: PairDetection[] = [];
  const emitterStates: EmitterDetection[] = [];

  for (const emitter of emitters) {
    const threat = findThreat(data, emitter);
    const tx = emitterStation(emitter, threat);
    const options = linkOptionsFor(threat, data, shadowingEnabled, workspace);

    let anyDetected = false;
    let bestSensorId: string | null = null;
    let bestSnrDb = -Infinity;
    let bestPd = 0;
    let bestDetected = false;

    for (let sensorIndex = 0; sensorIndex < sensors.length; sensorIndex += 1) {
      const sensor = sensors[sensorIndex];
      const sensorType = sensorTypes[sensorIndex];
      const inBand = sensorCoversFreq(sensorType, emitter.freqMhz);
      if (!inBand) {
        pairs.push({ sensorId: sensor.id, emitterId: emitter.id, inBand, link: null, detected: false });
        continue;
      }
      const link = computeLink(tx, sensorStation(sensorType, sensor), emitter.freqMhz, terrain, options);
      const detected = isDetectedPd(link.pd);
      pairs.push({ sensorId: sensor.id, emitterId: emitter.id, inBand, link, detected });
      if (detected) anyDetected = true;

      // A detecting sensor always outranks a non-detecting one; otherwise the higher SNR wins.
      const better =
        bestSensorId === null ||
        (detected && !bestDetected) ||
        (detected === bestDetected && link.snrDb > bestSnrDb);
      if (better) {
        bestSensorId = sensor.id;
        bestSnrDb = link.snrDb;
        bestPd = link.pd;
        bestDetected = detected;
      }
    }

    emitterStates.push({
      emitterId: emitter.id,
      detected: anyDetected,
      bestSensorId,
      bestSnrDb,
      bestPd,
    });
  }

  return { pairs, emitters: emitterStates };
}

/** The pair entry of a sensor / emitter pair, or undefined when the state has none. */
export function findPairDetection(
  state: DetectionState,
  sensorId: string,
  emitterId: string,
): PairDetection | undefined {
  return state.pairs.find((pair) => pair.sensorId === sensorId && pair.emitterId === emitterId);
}
