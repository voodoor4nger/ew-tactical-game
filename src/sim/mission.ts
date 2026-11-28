/**
 * Builds the emitters of a mission (enemy emitters with their behaviour, plus
 * background clutter) from the scenario, the catalogue and a scenario seed. Pure.
 */
import type { Emitter, ThreatType } from '../data/types';
import { buildClutterEmitters } from './clutter';
import type { ClutterDefinition } from './clutter';
import {
  CONTINUOUS_BEHAVIOR,
  DATALINK_BEHAVIOR,
  VOICE_NET_BEHAVIOR,
  buildHopSet,
  buildSchedule,
  chooseFrequencyMhz,
  emitterSeed,
} from './emitters';
import type { MovementPath, SimEmitter, TransmitBehavior } from './emitters';
import { streamSeed } from './random';

/** Channel raster of the VHF hopping nets and of fixed-frequency assignments (MHz). */
export const CHANNEL_RASTER_MHZ = 0.025;

/** Scenario seed used when the scenario does not set one: derived from the terrain seed. */
export function defaultScenarioSeed(terrainSeed: number): number {
  return streamSeed(terrainSeed, 'scenario');
}

/** Transmit behaviour of a threat type: hoppers are voice nets, airborne links are continuous, the rest datalinks. */
export function threatBehavior(threat: ThreatType): TransmitBehavior {
  if (threat.hopping !== null) return VOICE_NET_BEHAVIOR;
  if (threat.airborne) return CONTINUOUS_BEHAVIOR;
  return DATALINK_BEHAVIOR;
}

/** Signal description shown to the player's tools (never the exact frequency). */
export function threatSignalType(threat: ThreatType): string {
  if (threat.hopping !== null) return 'hopping voice net';
  if (threat.airborne) return 'airborne control link';
  return 'datalink';
}

/**
 * One enemy emitter of a mission. The actual frequency (or hop set) is drawn from
 * the scenario seed inside the threat type's band, so it differs from scenario to
 * scenario and is not on the threat card. `path` moves the emitter (drone loiter).
 */
export function buildEnemyEmitter(
  emitter: Emitter,
  threat: ThreatType,
  scenarioSeed: number,
  missionLengthS: number,
  path: MovementPath | null = null,
): SimEmitter {
  const seed = emitterSeed(scenarioSeed, emitter.id);
  const overrides = emitter.overrides ?? {};
  const hopSet =
    threat.hopping === null
      ? null
      : buildHopSet(
          seed,
          threat.freqMinMhz,
          threat.freqMaxMhz,
          overrides.hopChannels ?? threat.hopping.channels,
          Math.max(CHANNEL_RASTER_MHZ, threat.bandwidthHz / 1e6),
          threat.hopping.dwellMs,
        );
  const freqMhz =
    hopSet !== null
      ? (hopSet.channelsMhz[0] + hopSet.channelsMhz[hopSet.channelsMhz.length - 1]) / 2
      : (overrides.freqMhz ??
        chooseFrequencyMhz(seed, threat.freqMinMhz, threat.freqMaxMhz, threat.bandwidthHz, CHANNEL_RASTER_MHZ));
  return {
    id: emitter.id,
    label: emitter.label,
    side: 'enemy',
    threatId: threat.id,
    signalType: threatSignalType(threat),
    xM: emitter.xM,
    yM: emitter.yM,
    antennaHeightM: threat.antennaHeightM,
    antennaGainDbi: threat.antennaGainDbi,
    txPowerDbm: overrides.txPowerDbm ?? threat.txPowerDbm,
    bandwidthHz: threat.bandwidthHz,
    freqMhz,
    hopSet,
    schedule: buildSchedule(overrides.behavior ?? threatBehavior(threat), missionLengthS, streamSeed(seed, 'schedule')),
    path,
  };
}

/** All emitters of a mission: the enemy emitters first, then the clutter. */
export function buildMissionEmitters(
  enemyEmitters: readonly Emitter[],
  threats: readonly ThreatType[],
  clutter: readonly ClutterDefinition[],
  scenarioSeed: number,
  missionLengthS: number,
  paths: ReadonlyMap<string, MovementPath> = new Map(),
): SimEmitter[] {
  const enemies = enemyEmitters.map((emitter) => {
    const threat = threats.find((candidate) => candidate.id === emitter.threatId);
    if (threat === undefined) throw new Error(`buildMissionEmitters: unknown threat "${emitter.threatId}"`);
    return buildEnemyEmitter(emitter, threat, scenarioSeed, missionLengthS, paths.get(emitter.id) ?? null);
  });
  return [...enemies, ...buildClutterEmitters(clutter, scenarioSeed, missionLengthS)];
}
