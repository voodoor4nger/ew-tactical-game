/**
 * The mission in the app: owns the headless `MissionSim`, feeds it wall-clock time
 * from the render loop and rebuilds it when the scenario emitters change
 * (start-up, terrain regeneration, going back to planning).
 */
import type { ExternalNoiseEnvironment, LinkResult, MissionSettings, PlacedSensor } from '../data/types';
import { Emitter as EventEmitter } from '../render/emitter';
import type { Unsubscribe } from '../render/emitter';
import type { ClutterFile } from '../sim/clutter';
import type { SimEmitter } from '../sim/emitters';
import { DEFAULT_MISSION_LENGTH_S } from '../sim/engine';
import type { LinkCache, SimEngine } from '../sim/engine';
import type { SpectrumSource } from '../spectrum/computeSpectrum';
import type { ReceiverSpec, ReceiverTuning } from '../spectrum/receiver';
import type { AppContext } from '../ui/appContext';
import type { KitCatalogue, KitReceiver } from './kit';
import { MissionSim } from './missionSim';
import type { TeamBearingResult } from './missionSim';
import type { MissionState } from './missionState';

export type { TeamBearingResult } from './missionSim';

/** Mission settings used when scenario.json has no mission block (schema version 1). */
export const DEFAULT_MISSION_SETTINGS: MissionSettings = {
  budgetPoints: 100,
  maxTeams: 4,
  missionLengthS: DEFAULT_MISSION_LENGTH_S,
  setupTimeS: 180,
  externalNoise: 'rural',
  seed: null,
};

export interface MissionRuntime {
  /** The simulation itself: teams, tasks, cues, exposure, events. */
  readonly sim: MissionSim;
  readonly engine: SimEngine;
  /** Tracks, bearings and fixes the player has built up. Reset with the mission. */
  readonly state: MissionState;
  /** Enemy emitters first, then clutter. Replaced on every rebuild. */
  readonly emitters: readonly SimEmitter[];
  readonly scenarioSeed: number;
  readonly externalNoise: ExternalNoiseEnvironment;
  readonly settings: MissionSettings;
  readonly kit: KitCatalogue;
  readonly linkCache: LinkCache;
  getTuning(sensorId: string): ReceiverTuning | null;
  setTuning(sensorId: string, tuning: ReceiverTuning): void;
  linkFor(sensor: Readonly<PlacedSensor>, emitter: SimEmitter): LinkResult;
  takeBearing(sensorId: string, trackId: string): TeamBearingResult;
  kitFor(sensor: Readonly<PlacedSensor>): KitReceiver;
  receiverFor(sensor: Readonly<PlacedSensor>): ReceiverSpec;
  sourcesFor(sensor: Readonly<PlacedSensor>): SpectrumSource[];
  /** Leaves planning: locks placement, hides the planning overlays and starts the clock at 1x. */
  startMission(): boolean;
  /** Back to planning: stops and resets the clock and everything built up during the mission. */
  backToPlan(): void;
  /** Retunes the receiver the player is operating (set by the spectrum panel; null until it exists). */
  tuneSelectedTo: ((centerMhz: number, spanMhz?: number) => void) | null;
  /** Fires after the mission was rebuilt and the clock reset. */
  onRebuilt(listener: () => void): Unsubscribe;
}

export function addMissionRuntime(
  context: AppContext,
  clutter: ClutterFile,
  kit: KitCatalogue,
  source?: { readonly clutter: ClutterFile; onChange(listener: (what: 'emitters' | 'clutter') => void): unknown },
): MissionRuntime {
  const { state, data } = context;
  const settings = data.scenario.mission ?? DEFAULT_MISSION_SETTINGS;
  const rebuilt = new EventEmitter<void>();
  const sim = new MissionSim({ data, kit, clutter: clutter.emitters, settings, state }, context.terrain, state.emitters);

  const rebuild = (): void => {
    sim.rebuild(context.terrain, state.emitters);
    state.setPlacementLocked(false);
    rebuilt.emit();
  };
  state.on('emittersChanged', rebuild);
  // The sandbox editor changed the clutter: a new mission with it.
  source?.onChange((what) => {
    if (what !== 'clutter') return;
    sim.setClutter(source.clutter.emitters);
    rebuild();
  });

  // The render loop feeds wall-clock time into the mission clock.
  context.pixi.ticker.add((ticker) => {
    sim.engine.advance(ticker.deltaMS);
  });

  const runtime: MissionRuntime = {
    sim,
    engine: sim.engine,
    state: sim.mission,
    get emitters() {
      return sim.emitters;
    },
    get scenarioSeed() {
      return sim.scenarioSeed;
    },
    externalNoise: settings.externalNoise,
    settings,
    kit,
    linkCache: sim.linkCache,
    getTuning: (sensorId) => sim.getTuning(sensorId),
    setTuning: (sensorId, tuning) => sim.setTuning(sensorId, tuning),
    linkFor: (sensor, emitter) => sim.linkFor(sensor, emitter),
    takeBearing: (sensorId, trackId) => sim.takeBearing(sensorId, trackId),
    kitFor: (sensor) => sim.kitFor(sensor),
    receiverFor: (sensor) => sim.receiverFor(sensor),
    sourcesFor: (sensor) => sim.sourcesFor(sensor),
    startMission: () => sim.start(),
    backToPlan: rebuild,
    tuneSelectedTo: null,
    onRebuilt: (listener) => rebuilt.on(listener),
  };

  context.addDebugProbe('mission', () => ({
    phase: sim.mission.phase,
    timeS: sim.engine.timeS,
    tickIndex: sim.engine.tickIndex,
    speed: sim.engine.speed,
    scenarioSeed: sim.scenarioSeed,
    emitters: sim.emitters.map((emitter) => ({
      id: emitter.id,
      side: emitter.side,
      freqMhz: emitter.freqMhz,
      hopping: emitter.hopSet !== null,
      bandwidthHz: emitter.bandwidthHz,
      transmissions: emitter.schedule.length / 2,
    })),
    cache: { size: sim.linkCache.size, hits: sim.linkCache.hits, misses: sim.linkCache.misses },
    tracks: sim.mission.tracks,
    lobs: sim.mission.lobs,
    currentFixes: sim.mission.currentFixes,
    nominatedFixes: sim.mission.nominatedFixes,
    selectedTrackId: sim.mission.selectedTrackId,
    teams: sim.teams,
    possibleSignals: sim.possibleSignals,
    events: sim.events,
    pendingCues: sim.pendingCues,
  }));
  context.addDebugProbe('sim', () => sim);
  return runtime;
}
