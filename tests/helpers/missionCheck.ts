/**
 * Playability figures of a mission on its own map: can every target be heard and
 * crossed from the friendly side, can every jamming objective be reached, are the
 * enemy's DF sites where they can work. Used to author missions and to keep the
 * shipped ones playable.
 */
import { threatStation } from '../../src/data/stations';
import type { GameData, Scenario, Station, Terrain } from '../../src/data/types';
import { kitSensorType } from '../../src/game/kit';
import type { KitCatalogue } from '../../src/game/kit';
import { scenarioTerrain } from '../../src/game/missions';
import { DEFAULT_LINK_SNR_DB, DEFAULT_REQUIRED_SNR_DB, VICTIM_NOISE_FIGURE_DB, jamObjectives } from '../../src/game/objectives';
import { isFriendlySide } from '../../src/game/operation';
import { jamEffectOf, jamInBandCorrectionDb, jammedSinrDb } from '../../src/rf/jamming';
import { computeLink } from '../../src/rf/linkBudget';
import { resolveScenarioEmitters } from '../../src/sim/scenario';
import { sensorStation } from '../../src/data/stations';
import { mapHeightM, mapWidthM, sampleLandCover } from '../../src/terrain/sample';
import { LandCover } from '../../src/data/types';

export interface TargetReport {
  readonly emitterId: string;
  readonly threatId: string;
  readonly xM: number;
  readonly yM: number;
  readonly onLand: boolean;
  readonly enemySideAtStart: boolean;
  /**
   * Friendly-side sites (of `sites`) from which the interferometer hears the target well enough for a
   * bearing. For a target that flies a path: at the waypoint where it is heard from most sites.
   */
  readonly hearingSites: number;
  /** Largest angle (deg, 0..90) at which two hearing sites see the target: 90 is a perfect cross. */
  readonly bestCrossingDeg: number;
}

export interface JamReport {
  readonly emitterId: string;
  readonly task: 'degrade' | 'disrupt';
  /** Friendly-side sites from which a HAMMER-J in spot mode reaches the asked effect (for a flying target: at its best waypoint). */
  readonly effectiveSites: number;
}

export interface MissionReport {
  readonly name: string;
  readonly terrain: Terrain;
  /** Friendly-side land sites examined (a 600 m grid at mission start). */
  readonly sites: number;
  readonly targets: readonly TargetReport[];
  readonly jamming: readonly JamReport[];
  readonly dfSites: ReadonlyArray<{ id: string; onLand: boolean; enemySideAtEnd: boolean; reportsVia: string | null }>;
  readonly objectiveOnLand: boolean;
  readonly objectiveOnEnemySideAtStart: boolean;
  readonly friendlyReferenceOnLand: boolean;
}

const GRID_M = 600;

export function missionReport(scenario: Scenario, data: Pick<GameData, 'threats' | 'vegetation'>, kit: KitCatalogue): MissionReport {
  const mission = scenario.mission;
  if (mission === undefined || mission.operation === undefined) throw new Error(`${scenario.name}: no mission operation`);
  const operation = mission.operation;
  const terrain = scenarioTerrain(scenario);
  const emitters = resolveScenarioEmitters(scenario, data.threats, terrain);
  const options = { vegetation: data.vegetation, shadowingEnabled: false, miscLossDb: scenario.miscLossDb, externalNoise: mission.externalNoise };
  const df = kit.receivers.find((receiver) => receiver.id === 'VECTOR-DF')!;
  const jammer = kit.receivers.find((receiver) => receiver.id === 'HAMMER-J')!;
  const dfType = kitSensorType(df);
  const jamType = kitSensorType(jammer);

  const sites: Array<{ xM: number; yM: number }> = [];
  for (let yM = GRID_M / 2; yM < mapHeightM(terrain); yM += GRID_M) {
    for (let xM = GRID_M / 2; xM < mapWidthM(terrain); xM += GRID_M) {
      if (!isFriendlySide(operation, 0, xM, yM) || sampleLandCover(terrain, xM, yM) === LandCover.Water) continue;
      sites.push({ xM, yM });
    }
  }

  /** Where an emitter is during the mission: its position, or the waypoints of its flight path. */
  const positionsOf = (emitterId: string, xM: number, yM: number): Array<{ xM: number; yM: number }> =>
    mission.paths?.find((path) => path.emitterId === emitterId)?.waypoints.map((point) => ({ xM: point.xM, yM: point.yM })) ?? [{ xM, yM }];

  const targets = emitters.map((emitter): TargetReport => {
    const threat = data.threats.find((candidate) => candidate.id === emitter.threatId)!;
    let hearing: Array<{ xM: number; yM: number }> = [];
    let heardAt = { xM: emitter.xM, yM: emitter.yM };
    for (const position of positionsOf(emitter.id, emitter.xM, emitter.yM)) {
      const tx = threatStation(threat, position.xM, position.yM);
      const heard: Array<{ xM: number; yM: number }> = [];
      for (const site of sites) {
        const rx = sensorStation(dfType, { id: 'S', typeId: dfType.id, xM: site.xM, yM: site.yM, azimuthDeg: 0 });
        const link = computeLink(tx, rx, emitter.freqMhz, terrain, { ...options, bandwidthHz: threat.bandwidthHz });
        if (link.snrDb >= df.snrReqDb) heard.push(site);
      }
      if (heard.length >= hearing.length) {
        hearing = heard;
        heardAt = position;
      }
    }
    let bestCrossingDeg = 0;
    for (let i = 0; i < hearing.length; i += 7) {
      for (let j = i + 1; j < hearing.length; j += 7) {
        const a = Math.atan2(hearing[i].xM - heardAt.xM, hearing[i].yM - heardAt.yM);
        const b = Math.atan2(hearing[j].xM - heardAt.xM, hearing[j].yM - heardAt.yM);
        let angle = (Math.abs(a - b) * 180) / Math.PI;
        if (angle > 180) angle = 360 - angle;
        if (angle > 90) angle = 180 - angle;
        if (angle > bestCrossingDeg) bestCrossingDeg = angle;
      }
    }
    return {
      emitterId: emitter.id,
      threatId: emitter.threatId,
      xM: emitter.xM,
      yM: emitter.yM,
      onLand: threat.airborne || sampleLandCover(terrain, emitter.xM, emitter.yM) !== LandCover.Water,
      enemySideAtStart: !isFriendlySide(operation, 0, emitter.xM, emitter.yM),
      hearingSites: hearing.length,
      bestCrossingDeg,
    };
  });

  const jamming = jamObjectives(mission.objectives, () => 0).map((objective): JamReport => {
    const emitter = emitters.find((candidate) => candidate.id === objective.emitterId)!;
    const threat = data.threats.find((candidate) => candidate.id === emitter.threatId)!;
    let effectiveSites = 0;
    for (const position of positionsOf(emitter.id, emitter.xM, emitter.yM)) {
    const rx: Station = {
      xM: position.xM,
      yM: position.yM,
      antennaHeightM: threat.antennaHeightM,
      antenna: { kind: 'omni', gainDbi: threat.antennaGainDbi },
      noiseFigureDb: VICTIM_NOISE_FIGURE_DB,
      snrReqDb: objective.requiredSnrDb ?? DEFAULT_REQUIRED_SNR_DB,
    };
    const correctionDb = jamInBandCorrectionDb(emitter.freqMhz, jammer.jammer!.spotBandwidthMhz, emitter.freqMhz, threat.bandwidthHz / 1e6);
    let reached = 0;
    for (const site of sites) {
      const tx: Station = { ...sensorStation(jamType, { id: 'J', typeId: jamType.id, xM: site.xM, yM: site.yM, azimuthDeg: 0 }), txPowerDbm: jammer.jammer!.txPowerDbm };
      const link = computeLink(tx, rx, emitter.freqMhz, terrain, { ...options, bandwidthHz: threat.bandwidthHz });
      const effect = jamEffectOf(jammedSinrDb(objective.linkSnrDb ?? DEFAULT_LINK_SNR_DB, link.prDbm + correctionDb - link.noiseDbm), objective.requiredSnrDb ?? DEFAULT_REQUIRED_SNR_DB);
      if (effect === 'disrupted' || (objective.task === 'degrade' && effect === 'degraded')) reached += 1;
    }
    effectiveSites = Math.max(effectiveSites, reached);
    }
    return { emitterId: objective.emitterId, task: objective.task, effectiveSites };
  });

  return {
    name: scenario.name,
    terrain,
    sites: sites.length,
    targets,
    jamming,
    dfSites: (mission.enemyDf?.sites ?? []).map((site) => ({
      id: site.id,
      onLand: sampleLandCover(terrain, site.xM, site.yM) !== LandCover.Water,
      enemySideAtEnd: !isFriendlySide(operation, mission.missionLengthS, site.xM, site.yM),
      reportsVia: site.reportsVia ?? null,
    })),
    objectiveOnLand: sampleLandCover(terrain, operation.objective.xM, operation.objective.yM) !== LandCover.Water,
    objectiveOnEnemySideAtStart: !isFriendlySide(operation, 0, operation.objective.xM, operation.objective.yM),
    friendlyReferenceOnLand: sampleLandCover(terrain, operation.friendlyReference.xM, operation.friendlyReference.yM) !== LandCover.Water,
  };
}
