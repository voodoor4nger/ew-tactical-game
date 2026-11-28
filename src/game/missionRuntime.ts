/**
 * The running mission: the sim clock, the emitters with their behaviour, and the
 * cached link budgets between the player's receivers and every emitter. Rebuilt
 * whenever the scenario emitters change (start-up, terrain regeneration).
 */
import { sensorStation } from '../data/stations';
import type { ExternalNoiseEnvironment, MissionSettings, PlacedSensor, Station } from '../data/types';
import { Emitter as EventEmitter } from '../render/emitter';
import type { Unsubscribe } from '../render/emitter';
import { computeLink } from '../rf/linkBudget';
import type { ClutterFile } from '../sim/clutter';
import { emitterPositionAt } from '../sim/emitters';
import type { SimEmitter } from '../sim/emitters';
import { DEFAULT_MISSION_LENGTH_S, LinkCache, SimEngine } from '../sim/engine';

/** Mission settings used when scenario.json has no mission block (schema version 1). */
export const DEFAULT_MISSION_SETTINGS: MissionSettings = {
  budgetPoints: 100,
  maxTeams: 4,
  missionLengthS: DEFAULT_MISSION_LENGTH_S,
  setupTimeS: 180,
  externalNoise: 'rural',
  seed: null,
};
import { buildMissionEmitters, defaultScenarioSeed } from '../sim/mission';
import type { SpectrumSource } from '../spectrum/computeSpectrum';
import type { ReceiverSpec } from '../spectrum/receiver';
import { kitReceiverSpec } from './kit';
import type { KitCatalogue, KitReceiver } from './kit';
import type { AppContext } from '../ui/appContext';
import { MissionState } from './missionState';

/** Moving emitters get a fresh link at most this often (ms of mission time). */
export const MOVING_LINK_REFRESH_MS = 500;

export interface MissionRuntime {
  readonly engine: SimEngine;
  /** Tracks (and later bearings and fixes) the player has built up. Reset with the mission. */
  readonly state: MissionState;
  /** Enemy emitters first, then clutter. Replaced on every rebuild. */
  readonly emitters: readonly SimEmitter[];
  readonly scenarioSeed: number;
  readonly externalNoise: ExternalNoiseEnvironment;
  readonly settings: MissionSettings;
  readonly kit: KitCatalogue;
  readonly linkCache: LinkCache;
  /** The kit receiver a placed sensor (team) carries. */
  kitFor(sensor: Readonly<PlacedSensor>): KitReceiver;
  /** Its receiver model for the spectrum display. */
  receiverFor(sensor: Readonly<PlacedSensor>): ReceiverSpec;
  /** Leaves planning: locks placement, hides the planning overlays and starts the clock at 1x. */
  startMission(): boolean;
  /** Back to planning: stops and resets the clock and everything built up during the mission. */
  backToPlan(): void;
  /** What a receiver at the placed sensor hears from every emitter right now (received power per emitter). */
  sourcesFor(sensor: Readonly<PlacedSensor>): SpectrumSource[];
  /** Fires after the emitters were rebuilt and the clock reset. */
  onRebuilt(listener: () => void): Unsubscribe;
}

export function addMissionRuntime(context: AppContext, clutter: ClutterFile, kit: KitCatalogue): MissionRuntime {
  const { state, data } = context;
  const settings = data.scenario.mission ?? DEFAULT_MISSION_SETTINGS;
  const engine = new SimEngine(settings.missionLengthS);
  const receiverSpecs = new Map<string, ReceiverSpec>();
  const kitFor = (sensor: Readonly<PlacedSensor>): KitReceiver => {
    const receiver = kit.receivers.find((candidate) => candidate.id === sensor.typeId);
    if (receiver === undefined) throw new Error(`No kit receiver "${sensor.typeId}" for ${sensor.id}`);
    return receiver;
  };
  const receiverFor = (sensor: Readonly<PlacedSensor>): ReceiverSpec => {
    let spec = receiverSpecs.get(sensor.typeId);
    if (spec === undefined) {
      spec = kitReceiverSpec(kitFor(sensor));
      receiverSpecs.set(sensor.typeId, spec);
    }
    return spec;
  };
  const linkCache = new LinkCache();
  const missionState = new MissionState();
  const rebuilt = new EventEmitter<void>();
  const sensorVersions = new Map<string, number>();
  let emitters: SimEmitter[] = [];
  let scenarioSeed = 0;

  const rebuild = (): void => {
    scenarioSeed = settings.seed ?? defaultScenarioSeed(context.terrain.seed);
    emitters = buildMissionEmitters(state.emitters, data.threats, clutter.emitters, scenarioSeed, engine.missionLengthS);
    linkCache.clear();
    engine.reset();
    missionState.reset();
    missionState.setPhase('plan');
    state.setPlacementLocked(false);
    rebuilt.emit();
  };

  const bump = (sensorId: string): void => {
    sensorVersions.set(sensorId, (sensorVersions.get(sensorId) ?? 0) + 1);
  };
  state.on('sensorChanged', ({ sensor }) => bump(sensor.id));
  state.on('sensorRemoved', (sensor) => {
    sensorVersions.delete(sensor.id);
    linkCache.forget(sensor.id);
  });
  state.on('shadowingChanged', () => linkCache.clear());
  state.on('emittersChanged', rebuild);
  rebuild();

  // The render loop feeds wall-clock time into the mission clock.
  context.pixi.ticker.add((ticker) => {
    engine.advance(ticker.deltaMS);
  });

  const sourcesFor = (sensor: Readonly<PlacedSensor>): SpectrumSource[] => {
    const sensorType = state.sensorTypeOf(sensor.id);
    const rx: Station = sensorStation(sensorType, sensor);
    const rxVersion = sensorVersions.get(sensor.id) ?? 0;
    const terrain = context.terrain;
    const timeS = engine.timeS;
    const movingVersion = Math.floor(engine.timeMs / MOVING_LINK_REFRESH_MS);
    const sources: SpectrumSource[] = [];
    for (const emitter of emitters) {
      const txVersion = emitter.path === null ? 0 : movingVersion;
      const link = linkCache.get(sensor.id, rxVersion, emitter.id, txVersion, () => {
        const position = emitterPositionAt(emitter, timeS);
        const tx: Station = {
          xM: position.xM,
          yM: position.yM,
          antennaHeightM: emitter.antennaHeightM,
          antenna: { kind: 'omni', gainDbi: emitter.antennaGainDbi },
          txPowerDbm: emitter.txPowerDbm,
        };
        return computeLink(tx, rx, emitter.freqMhz, terrain, {
          bandwidthHz: emitter.bandwidthHz,
          vegetation: data.vegetation,
          shadowingEnabled: state.shadowingEnabled,
          miscLossDb: data.scenario.miscLossDb,
        });
      });
      sources.push({ emitter, prDbm: link.prDbm });
    }
    return sources;
  };

  const runtime: MissionRuntime = {
    engine,
    state: missionState,
    get emitters() {
      return emitters;
    },
    get scenarioSeed() {
      return scenarioSeed;
    },
    externalNoise: settings.externalNoise,
    settings,
    kit,
    linkCache,
    kitFor,
    receiverFor,
    startMission: () => {
      if (missionState.phase !== 'plan' || state.sensorCount === 0) return false;
      state.setOverlayMode('none');
      state.setPlacementLocked(true);
      missionState.setPhase('execute');
      engine.speed = 1;
      return true;
    },
    backToPlan: rebuild,
    sourcesFor,
    onRebuilt: (listener) => rebuilt.on(listener),
  };
  context.addDebugProbe('mission', () => ({
    phase: missionState.phase,
    timeS: engine.timeS,
    tickIndex: engine.tickIndex,
    speed: engine.speed,
    scenarioSeed,
    emitters: emitters.map((emitter) => ({
      id: emitter.id,
      side: emitter.side,
      freqMhz: emitter.freqMhz,
      hopping: emitter.hopSet !== null,
      bandwidthHz: emitter.bandwidthHz,
      transmissions: emitter.schedule.length / 2,
    })),
    cache: { size: linkCache.size, hits: linkCache.hits, misses: linkCache.misses },
    tracks: missionState.tracks,
    selectedTrackId: missionState.selectedTrackId,
  }));
  return runtime;
}
