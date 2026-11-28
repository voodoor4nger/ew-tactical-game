/** A headless mission on the generated default terrain, for tests. */
import clutterJson from '../../public/data/clutter.json';
import kitJson from '../../public/data/kit.json';
import scenarioJson from '../../public/data/scenario.json';
import sensorsJson from '../../public/data/sensors.json';
import threatsJson from '../../public/data/threats.json';
import vegetationJson from '../../public/data/vegetation.json';
import { validateGameData } from '../../src/data/loaders';
import type { EnemyDfSettings, GameData, Terrain } from '../../src/data/types';
import type { ExposureSettings } from '../../src/game/exposure';
import { kitSensorType, validateKit } from '../../src/game/kit';
import { MissionSim } from '../../src/game/missionSim';
import { validateClutter } from '../../src/sim/clutter';
import { resolveScenarioEmitters } from '../../src/sim/scenario';
import { frequencyToBin } from '../../src/spectrum/computeSpectrum';
import { SPECTRUM_BIN_COUNT, clampTuning } from '../../src/spectrum/receiver';
import { generateTerrain } from '../../src/terrain/generate';
import { mapHeightM, mapWidthM } from '../../src/terrain/sample';
import { GameState } from '../../src/ui/gameState';

export const KIT = validateKit(kitJson);
export const CLUTTER = validateClutter(clutterJson);
const CATALOGUE = validateGameData({ threats: threatsJson, sensors: sensorsJson, vegetation: vegetationJson, scenario: scenarioJson });
export const DATA: GameData = { ...CATALOGUE, sensors: KIT.receivers.map(kitSensorType) };

let cachedTerrain: Terrain | null = null;
export function defaultTerrain(): Terrain {
  cachedTerrain ??= generateTerrain(DATA.scenario.defaultSeed);
  return cachedTerrain;
}

export interface World {
  sim: MissionSim;
  state: GameState;
  terrain: Terrain;
  /** Runs the clock for a number of seconds of mission time. */
  run(seconds: number): void;
  /** Tunes a team to an emitter, lets the display fill, tags the peak and returns the track id. */
  tagEmitter(teamId: string, emitterId: string): string;
}

export function newWorld(
  options: { exposure?: ExposureSettings; relocationChance?: number; budget?: number; enemyDf?: EnemyDfSettings | null } = {},
): World {
  const terrain = defaultTerrain();
  const state = new GameState({
    sensorTypes: DATA.sensors,
    maxSensors: 4,
    mapWidthM: mapWidthM(terrain),
    mapHeightM: mapHeightM(terrain),
    threatTypes: DATA.threats,
    budget: {
      points: options.budget ?? 100,
      costOf: (typeId) => KIT.receivers.find((receiver) => receiver.id === typeId)?.costPoints ?? 0,
      mastCostPoints: KIT.mast.costPoints,
      mastExtensionM: KIT.mast.extensionM,
    },
  });
  const emitters = resolveScenarioEmitters(DATA.scenario, DATA.threats, terrain);
  const sim = new MissionSim(
    {
      data: DATA,
      kit: KIT,
      clutter: CLUTTER.emitters,
      settings: DATA.scenario.mission!,
      state,
      exposure: options.exposure,
      // Tests that set exposure rules, or ask for it, play with the exposure meter instead of enemy DF.
      ...(options.exposure !== undefined || options.enemyDf === null ? { enemyDf: null } : options.enemyDf !== undefined ? { enemyDf: options.enemyDf } : {}),
      relocationChance: options.relocationChance,
    },
    terrain,
    emitters,
  );
  const run = (seconds: number): void => {
    const ticks = Math.round((seconds * 1000) / sim.engine.tickMs);
    for (let i = 0; i < ticks; i += 1) sim.engine.step();
  };
  const tagEmitter = (teamId: string, emitterId: string): string => {
    const sensor = state.getSensor(teamId)!;
    const emitter = sim.emitters.find((candidate) => candidate.id === emitterId)!;
    const receiver = sim.receiverFor(sensor);
    const tuning = clampTuning(receiver, {
      centerMhz: emitter.freqMhz,
      spanMhz: receiver.ibwMhz,
      rbwHz: 25_000,
      sweepStartMs: sim.engine.timeMs,
      sweepRateFactor: 1,
    });
    sim.setTuning(teamId, tuning);
    const trace = new Float32Array(SPECTRUM_BIN_COUNT).fill(Number.NaN);
    for (let i = 0; i < 4; i += 1) {
      sim.engine.step();
      sim.spectrumTick(teamId, sim.engine.tickIndex, trace);
    }
    const track = sim.mission.tagSignal({
      trace,
      tuning,
      markerBin: frequencyToBin(tuning, emitter.freqMhz),
      hopping: false,
      timeS: sim.engine.timeS,
      sensorId: teamId,
      sources: sim.sourcesFor(sensor),
    });
    return track.id;
  };
  return { sim, state, terrain, run, tagEmitter };
}

/** The three-team placement used by most tests. */
export function placeDefaultTeams(world: World): void {
  world.state.addSensor('VECTOR-DF', 9435, 11025);
  world.state.addSensor('VECTOR-DF', 5235, 4455);
  world.state.addSensor('SWEEP-W', 10875, 2955);
}
