/**
 * The mission simulation: clock, emitters, teams with their tasks, cues,
 * exposure, bearings and fixes. No DOM and no rendering: the UI wraps it
 * (missionRuntime.ts) and tests drive it directly, tick by tick.
 *
 * Deterministic: everything random comes from the scenario seed, so the same seed
 * and the same sequence of calls give the same tracks, bearings, fixes and events.
 */
import { sensorStation } from '../data/stations';
import type { Emitter, GameData, LinkResult, MapPoint, MissionSettings, PlacedSensor, Station, Terrain } from '../data/types';
import { densestHopWindowCenterMhz, takeBearing } from '../df/bearing';
import type { BearingFailure, Lob } from '../df/bearing';
import { fixFromLobs } from '../df/fix';
import type { Fix } from '../df/fix';
import { Emitter as EventEmitter } from '../render/emitter';
import type { Unsubscribe } from '../render/emitter';
import { bearingDeg } from '../rf/antenna';
import { combineJnrDb, hopCoverageShare, jamDesensitisationDb, jamEffectOf, jamInBandCorrectionDb, jammedSinrDb } from '../rf/jamming';
import type { JamEffect } from '../rf/jamming';
import { computeLink } from '../rf/linkBudget';
import type { ClutterDefinition } from '../sim/clutter';
import { emitterPositionAt, relocateEmitter, silenceSchedule, transmissionEndAfterS } from '../sim/emitters';
import type { MovementPath, SimEmitter } from '../sim/emitters';
import { LinkCache, SimEngine } from '../sim/engine';
import { buildMissionEmitters, defaultScenarioSeed } from '../sim/mission';
import { hashText, streamSeed, uniform01 } from '../sim/random';
import { computeSpectrumTick } from '../spectrum/computeSpectrum';
import type { SpectrumSource } from '../spectrum/computeSpectrum';
import { SPECTRUM_BIN_COUNT, clampTuning } from '../spectrum/receiver';
import type { ReceiverSpec, ReceiverTuning } from '../spectrum/receiver';
import { traceMedianDbm } from '../spectrum/tracks';
import { isInsideMap, mapHeightM, mapWidthM, sampleLandCover } from '../terrain/sample';
import { LandCover } from '../data/types';
import type { GameState } from '../ui/gameState';
import { OWN_RADIO, enemyBearing, enemyDfRules, enemyFix, enemyThreatLevel, recentEnemyBearings, strikeHits } from './enemyDf';
import type { EnemyDfRules, EnemyDfSettings, EnemyDfSite, EnemyDfTeamStatus } from './enemyDf';
import { flightStep, racetrackOnMap, racetrackPlan } from './flight';
import type { FlightPlan } from './flight';
import { DEFAULT_EXPOSURE_SETTINGS, exposureRatePerS, jamExposureRatePerS } from './exposure';
import { DEFAULT_LINK_SNR_DB, DEFAULT_REQUIRED_SNR_DB, VICTIM_NOISE_FIGURE_DB, jamCreditRate, jamObjectivePoints, jamObjectives, locateEmitterIds } from './objectives';
import type { JamObjective } from './objectives';
import { isFriendlySide, supportDeadlineS } from './operation';
import { DEFAULT_SCORING_SETTINGS, scoreMission } from './scoring';
import type { MissionScore } from './scoring';
import { threatPriority } from './threatCards';
import type { ThreatCard } from './threatCards';
import type { ExposureSettings } from './exposure';
import { jamBandwidthMhz, kitReceiverSpec } from './kit';
import type { KitCatalogue, KitReceiver } from './kit';
import { MissionState } from './missionState';
import {
  IDLE_TASK,
  SCAN_HOPPING_PEAKS,
  SCAN_SWEEP_RATE_FACTOR,
  TEAM_SPEED_MPS,
  WATCH_BEARING_INTERVAL_S,
  confirmPeaks,
  findPeaks,
  mergeHoppingActivity,
  mergePossibleSignal,
  moveStep,
  relocationTarget,
} from './tasks';
import type { PossibleSignal, TeamTask } from './tasks';
import { isOut, isReceiving, newTeamStatus } from './teams';
import type { MissionEvent, MissionEventKind, TeamStatus } from './teams';

/** Moving emitters get a fresh link at most this often (ms of mission time). */
export const MOVING_LINK_REFRESH_MS = 500;
/** How often a team's line of sight to the enemy positions is re-evaluated for exposure (ticks). */
const EXPOSURE_LOS_REFRESH_TICKS = 40;
/** A moving team's map position is updated this often (ticks). */
const MOVE_UPDATE_TICKS = 20;
/** A flying drone's map position (and with it every link to it) is updated this often (ticks). */
const AIR_UPDATE_TICKS = 10;
/**
 * A drone's site bias (multipath on its airframe and along the path) is the same within
 * a square of this size and independent from one square to the next (m). The fix treats
 * bearings from different places as independent, which a single bias for the whole
 * flight would not be.
 */
const AIR_BIAS_CELL_M = 150;
/** RBW of a tasked receiver (Hz). */
const TASK_RBW_HZ = 25_000;
/** A fix this tight can make its emitter relocate (CEP50, m). */
export const RELOCATION_CEP_M = 300;
/** Relocating emitters move at 5 km/h, 1 to 3 km. */
const EMITTER_SPEED_MPS = 5000 / 3600;
const EMITTER_RELOCATION_MIN_M = 1000;
const EMITTER_RELOCATION_MAX_M = 3000;
/** Forced team relocations go 1 to 1.5 km. */
const TEAM_RELOCATION_MIN_M = 1000;
const TEAM_RELOCATION_MAX_M = 1500;

/** The jamming state of the targets is re-evaluated this often (ticks). */
const JAM_EVAL_TICKS = 20;
/** A jammer's own receiver hears its transmitter this far below the transmit power (dB). */
const JAM_SELF_COUPLING_DB = 20;

/** A team that is radiating noise right now. */
export interface ActiveJam {
  readonly teamId: string;
  readonly trackId: string;
  readonly mode: 'spot' | 'barrage';
  readonly centerMhz: number;
  readonly bandwidthMhz: number;
  readonly txPowerDbm: number;
}

/** Where a jamming objective stands. */
export interface JamObjectiveStatus {
  readonly objective: JamObjective;
  /** Label of the target emitter (ground truth: for the debrief). */
  readonly label: string;
  /** Effect on the target's link right now. */
  readonly effect: JamEffect;
  /** Share of the target's channels the jamming reaches (1 for a fixed frequency, 0 when nothing reaches it). */
  readonly coverageShare: number;
  /** Jammer-to-noise ratio at the target's receiver (dB); -Infinity when not jammed. */
  readonly jnrDb: number;
  /** SINR of the target's link (dB). */
  readonly sinrDb: number;
  /** Objective time earned so far (s). */
  readonly effectiveS: number;
  readonly complete: boolean;
  /** The target has been overrun: nothing left to jam. */
  readonly overrun: boolean;
}

/** A stored bearing, or why none could be taken. */
export type TeamBearingResult =
  | { readonly ok: true; readonly lob: Lob }
  | { readonly ok: false; readonly reason: BearingFailure | 'no-track' | 'not-ready'; readonly snrDb: number | null };

export interface MissionSimOptions {
  readonly data: GameData;
  readonly kit: KitCatalogue;
  readonly clutter: readonly ClutterDefinition[];
  readonly settings: MissionSettings;
  /** The store that holds the teams (placed sensors). */
  readonly state: GameState;
  readonly exposure?: ExposureSettings;
  /**
   * The enemy's DF network. Absent: the scenario's (`settings.enemyDf`). Null: none,
   * teams are found by the exposure meter.
   */
  readonly enemyDf?: EnemyDfSettings | null;
  /** Chance that an emitter relocates after a tight fix on it (0..1). */
  readonly relocationChance?: number;
  /** Scripted movement of emitters by id (drone loiter paths). */
  readonly paths?: ReadonlyMap<string, MovementPath>;
}

export class MissionSim {
  readonly engine: SimEngine;
  readonly mission = new MissionState();
  readonly linkCache = new LinkCache();
  readonly settings: MissionSettings;
  readonly kit: KitCatalogue;
  readonly exposureSettings: ExposureSettings;
  /** The enemy's DF network, or null when the exposure meter is used instead. */
  readonly enemyDf: EnemyDfRules | null;
  readonly relocationChance: number;

  private readonly data: GameData;
  private readonly state: GameState;
  private clutter: readonly ClutterDefinition[];
  private readonly paths: ReadonlyMap<string, MovementPath>;
  private terrain: Terrain;
  private emitterList: SimEmitter[] = [];
  private seed = 0;
  private readonly sensorVersions = new Map<string, number>();
  private readonly emitterVersions = new Map<string, number>();
  private readonly tunings = new Map<string, ReceiverTuning>();
  private readonly receiverSpecs = new Map<string, ReceiverSpec>();
  private readonly teamStatus = new Map<string, TeamStatus>();
  private readonly teamPositions = new Map<string, { xM: number; yM: number }>();
  private readonly losShares = new Map<string, number>();
  private readonly traces = new Map<string, Float32Array>();
  private readonly scanStreaks = new Map<string, Map<number, number>>();
  private possible: PossibleSignal[] = [];
  private eventLog: MissionEvent[] = [];
  private pendingRelocations: Array<{ emitterId: string; trackId: string; afterS: number; number: number }> = [];
  private relocationCount = 0;
  private readonly overrun = new Set<string>();
  /** Jamming objectives by target emitter id. */
  private jamTargets: JamObjective[] = [];
  /** Objective time earned per target emitter id (s). */
  private readonly jamEffectiveS = new Map<string, number>();
  /** Latest evaluation per target emitter id. */
  private readonly jamNow = new Map<string, { effect: JamEffect; coverageShare: number; jnrDb: number; sinrDb: number }>();
  /** Strongest effect logged so far per target emitter id. */
  private readonly jamLogged = new Map<string, JamEffect>();
  private jamDirty = true;
  /** Whole jammer power arriving at an own receiver (dBm), by 'jammer|receiver'. */
  private readonly jamAtSensor = new Map<string, { stamp: string; prDbm: number }>();
  private readonly jamSources = new Map<string, { stamp: string; emitter: SimEmitter }>();
  private readonly objectivesChanged = new EventEmitter<void>();
  private readonly tuningChanged = new EventEmitter<string>();
  /** Links jammed for their own sake, not for points: the reporting links of enemy DF sites. */
  private jamHiddenTargets: JamObjective[] = [];
  /** The enemy's bearings on each team (as lobs: team = DF site, track = the player's team). */
  private readonly enemyBearings = new Map<string, Lob[]>();
  private enemyBearingSerial = 0;
  /** Fire on its way to where the enemy believes a team is. */
  private readonly pendingStrikes = new Map<string, { atS: number; xM: number; yM: number }>();
  private readonly lastJamBearingS = new Map<string, number>();
  /** Where each enemy emitter was at mission start (deadlines refer to this). */
  private readonly startPositions = new Map<string, { xM: number; yM: number }>();
  private readonly teamsChanged = new EventEmitter<void>();
  private readonly eventsChanged = new EventEmitter<MissionEvent>();
  private readonly possibleChanged = new EventEmitter<void>();

  constructor(options: MissionSimOptions, terrain: Terrain, enemyEmitters: readonly Emitter[]) {
    this.data = options.data;
    this.kit = options.kit;
    this.clutter = options.clutter;
    this.settings = options.settings;
    this.state = options.state;
    this.exposureSettings = options.exposure ?? options.settings.exposure ?? DEFAULT_EXPOSURE_SETTINGS;
    const enemyDfSettings = options.enemyDf !== undefined ? options.enemyDf : (options.settings.enemyDf ?? null);
    this.enemyDf = enemyDfSettings === null ? null : enemyDfRules(enemyDfSettings);
    this.relocationChance = options.relocationChance ?? options.settings.relocationChance ?? 0.5;
    this.paths =
      options.paths ??
      new Map(
        (options.settings.paths ?? []).map((path) => [
          path.emitterId,
          { waypoints: path.waypoints, speedMps: path.speedMps, loop: path.loop, startS: 0 },
        ]),
      );
    this.terrain = terrain;
    this.engine = new SimEngine(this.settings.missionLengthS);

    this.state.on('sensorChanged', ({ sensor }) => this.bumpSensor(sensor.id));
    this.state.on('sensorRemoved', (sensor) => {
      this.sensorVersions.delete(sensor.id);
      this.linkCache.forget(sensor.id);
      this.teamStatus.delete(sensor.id);
      this.enemyBearings.delete(sensor.id);
      this.pendingStrikes.delete(sensor.id);
      this.teamsChanged.emit();
    });
    this.state.on('shadowingChanged', () => {
      this.linkCache.clear();
      this.jamAtSensor.clear();
      this.jamDirty = true;
    });
    // Every track's current fix follows its bearings.
    this.mission.on('lobsChanged', () => {
      for (const track of this.mission.tracks) {
        const lobs = this.mission.lobsOfTrack(track.id);
        if (lobs.length >= 2) this.mission.setCurrentFix(track.id, fixFromLobs(lobs));
      }
    });
    this.engine.onTick((tickIndex) => this.tick(tickIndex));
    this.rebuild(terrain, enemyEmitters);
  }

  // --- set-up ---------------------------------------------------------------------

  /** Starts a fresh mission on a terrain: new emitters, clock at zero, everything built up forgotten. */
  rebuild(terrain: Terrain, enemyEmitters: readonly Emitter[]): void {
    this.terrain = terrain;
    this.seed = this.settings.seed ?? defaultScenarioSeed(terrain.seed);
    this.emitterList = buildMissionEmitters(
      enemyEmitters,
      this.data.threats,
      this.clutter,
      this.seed,
      this.engine.missionLengthS,
      this.paths,
    );
    this.linkCache.clear();
    this.emitterVersions.clear();
    this.tunings.clear();
    this.traces.clear();
    this.scanStreaks.clear();
    this.teamStatus.clear();
    this.teamPositions.clear();
    this.losShares.clear();
    this.possible = [];
    this.eventLog = [];
    this.pendingRelocations = [];
    this.relocationCount = 0;
    this.overrun.clear();
    this.jamTargets = jamObjectives(this.settings.objectives, () => 0);
    // The reporting links of the enemy DF sites can be jammed too, without being objectives.
    this.jamHiddenTargets = [];
    for (const site of this.enemyDf?.sites ?? []) {
      const emitterId = site.reportsVia;
      if (emitterId === undefined) continue;
      if ([...this.jamTargets, ...this.jamHiddenTargets].some((target) => target.emitterId === emitterId)) continue;
      this.jamHiddenTargets.push({
        emitterId,
        task: 'disrupt',
        points: 0,
        durationS: Infinity,
        linkSnrDb: DEFAULT_LINK_SNR_DB,
        requiredSnrDb: DEFAULT_REQUIRED_SNR_DB,
        description: null,
      });
    }
    this.enemyBearings.clear();
    this.enemyBearingSerial = 0;
    this.pendingStrikes.clear();
    this.lastJamBearingS.clear();
    this.jamEffectiveS.clear();
    this.jamNow.clear();
    this.jamLogged.clear();
    this.jamAtSensor.clear();
    this.jamSources.clear();
    this.jamDirty = true;
    this.startPositions.clear();
    for (const emitter of this.emitterList) {
      if (emitter.side === 'enemy') this.startPositions.set(emitter.id, emitterPositionAt(emitter, 0));
    }
    this.engine.reset();
    this.mission.reset();
    this.mission.setPhase('plan');
    this.teamsChanged.emit();
    this.possibleChanged.emit();
    this.objectivesChanged.emit();
  }

  /** Replaces the background clutter; takes effect with the next `rebuild`. */
  setClutter(clutter: readonly ClutterDefinition[]): void {
    this.clutter = clutter;
  }

  // --- read access ------------------------------------------------------------------

  get scenarioSeed(): number {
    return this.seed;
  }

  /** Enemy emitters first, then clutter. */
  get emitters(): readonly SimEmitter[] {
    return this.emitterList;
  }

  get possibleSignals(): readonly PossibleSignal[] {
    return this.possible;
  }

  get events(): readonly MissionEvent[] {
    return this.eventLog;
  }

  /** Status of a team (created on first use for a placed sensor). */
  team(teamId: string): TeamStatus {
    let status = this.teamStatus.get(teamId);
    if (status === undefined) {
      status = newTeamStatus(teamId);
      this.teamStatus.set(teamId, status);
    }
    return status;
  }

  get teams(): TeamStatus[] {
    return this.state.sensors.map((sensor) => this.team(sensor.id));
  }

  onTeamsChanged(listener: () => void): Unsubscribe {
    return this.teamsChanged.on(listener);
  }

  onEvent(listener: (event: MissionEvent) => void): Unsubscribe {
    return this.eventsChanged.on(listener);
  }

  onPossibleSignalsChanged(listener: () => void): Unsubscribe {
    return this.possibleChanged.on(listener);
  }

  onObjectivesChanged(listener: () => void): Unsubscribe {
    return this.objectivesChanged.on(listener);
  }

  kitFor(sensor: Readonly<PlacedSensor>): KitReceiver {
    const receiver = this.kit.receivers.find((candidate) => candidate.id === sensor.typeId);
    if (receiver === undefined) throw new Error(`No kit receiver "${sensor.typeId}" for ${sensor.id}`);
    return receiver;
  }

  receiverFor(sensor: Readonly<PlacedSensor>): ReceiverSpec {
    let spec = this.receiverSpecs.get(sensor.typeId);
    if (spec === undefined) {
      spec = kitReceiverSpec(this.kitFor(sensor));
      this.receiverSpecs.set(sensor.typeId, spec);
    }
    return spec;
  }

  getTuning(sensorId: string): ReceiverTuning | null {
    return this.tunings.get(sensorId) ?? null;
  }

  setTuning(sensorId: string, tuning: ReceiverTuning): void {
    this.tunings.set(sensorId, tuning);
    this.traces.get(sensorId)?.fill(Number.NaN);
    this.scanStreaks.delete(sensorId);
  }

  // --- links and spectra --------------------------------------------------------------

  /** Link budget (cached) between a team and an emitter right now, external noise included. */
  linkFor(sensor: Readonly<PlacedSensor>, emitter: SimEmitter): LinkResult {
    const rxVersion = this.sensorVersions.get(sensor.id) ?? 0;
    const txVersion =
      (this.emitterVersions.get(emitter.id) ?? 0) * 1_000_000 +
      (emitter.path === null ? 0 : Math.floor(this.engine.timeMs / MOVING_LINK_REFRESH_MS));
    return this.linkCache.get(sensor.id, rxVersion, emitter.id, txVersion, () => {
      const rx: Station = sensorStation(this.state.sensorTypeOf(sensor.id), sensor);
      const position = emitterPositionAt(emitter, this.engine.timeS);
      const tx: Station = {
        xM: position.xM,
        yM: position.yM,
        antennaHeightM: emitter.antennaHeightM,
        antenna: { kind: 'omni', gainDbi: emitter.antennaGainDbi },
        txPowerDbm: emitter.txPowerDbm,
      };
      return computeLink(tx, rx, emitter.freqMhz, this.terrain, {
        bandwidthHz: emitter.bandwidthHz,
        vegetation: this.data.vegetation,
        shadowingEnabled: this.state.shadowingEnabled,
        miscLossDb: this.data.scenario.miscLossDb,
        externalNoise: this.settings.externalNoise,
      });
    });
  }

  /** What a team's receiver hears from every emitter right now. */
  sourcesFor(sensor: Readonly<PlacedSensor>): SpectrumSource[] {
    const sources: SpectrumSource[] = [];
    for (const emitter of this.emitterList) sources.push({ emitter, prDbm: this.linkFor(sensor, emitter).prDbm });
    // Own jammers are on the air too: they bury whatever they jam in every own receiver in reach.
    for (const jam of this.activeJams()) sources.push({ emitter: this.jamSource(jam), prDbm: this.jamPowerAtSensor(jam, sensor) });
    return sources;
  }

  // --- jamming --------------------------------------------------------------------------

  /** The teams that are radiating right now: on a jam task, set up, and on an existing track. */
  activeJams(): ActiveJam[] {
    const jams: ActiveJam[] = [];
    const timeS = this.engine.timeS;
    for (const sensor of this.state.sensors) {
      const status = this.teamStatus.get(sensor.id);
      if (status === undefined || status.task.kind !== 'jam' || !isReceiving(status, timeS)) continue;
      const jammer = this.kitFor(sensor).jammer;
      const track = this.mission.getTrack(status.task.trackId);
      if (jammer === undefined || track === undefined) continue;
      jams.push({
        teamId: sensor.id,
        trackId: track.id,
        mode: status.task.mode,
        centerMhz: track.freqMhz,
        bandwidthMhz: jamBandwidthMhz(jammer, status.task.mode),
        txPowerDbm: jammer.txPowerDbm,
      });
    }
    return jams;
  }

  /** The jammer's transmit station: the team's antenna (mast and azimuth included) with the jammer's power. */
  private jamStation(jam: ActiveJam): Station | null {
    const sensor = this.state.getSensor(jam.teamId);
    if (sensor === undefined) return null;
    return { ...sensorStation(this.state.sensorTypeOf(sensor.id), sensor), txPowerDbm: jam.txPowerDbm };
  }

  /** The jamming as a signal for the spectrum display: a flat block of noise as wide as the jamming band. */
  private jamSource(jam: ActiveJam): SimEmitter {
    const stamp = `${jam.centerMhz}:${jam.bandwidthMhz}:${this.sensorVersions.get(jam.teamId) ?? 0}`;
    const known = this.jamSources.get(jam.teamId);
    if (known !== undefined && known.stamp === stamp) return known.emitter;
    const sensor = this.state.getSensor(jam.teamId);
    const station = this.jamStation(jam);
    const emitter: SimEmitter = {
      id: `JAM:${jam.teamId}`,
      label: `own jammer ${jam.teamId}`,
      side: 'friendly',
      threatId: null,
      signalType: 'noise jamming',
      xM: sensor?.xM ?? 0,
      yM: sensor?.yM ?? 0,
      antennaHeightM: station?.antennaHeightM ?? 0,
      antennaGainDbi: station?.antenna.gainDbi ?? 0,
      txPowerDbm: jam.txPowerDbm,
      bandwidthHz: jam.bandwidthMhz * 1e6,
      freqMhz: jam.centerMhz,
      hopSet: null,
      schedule: Float64Array.of(0, Number.MAX_VALUE),
      path: null,
    };
    this.jamSources.set(jam.teamId, { stamp, emitter });
    return emitter;
  }

  private linkOptions(bandwidthHz: number): Parameters<typeof computeLink>[4] {
    return {
      bandwidthHz,
      vegetation: this.data.vegetation,
      shadowingEnabled: this.state.shadowingEnabled,
      miscLossDb: this.data.scenario.miscLossDb,
      externalNoise: this.settings.externalNoise,
    };
  }

  /** Whole jammer power arriving at one of the player's own receivers (dBm). */
  private jamPowerAtSensor(jam: ActiveJam, sensor: Readonly<PlacedSensor>): number {
    if (sensor.id === jam.teamId) return jam.txPowerDbm - JAM_SELF_COUPLING_DB;
    const stamp = `${this.sensorVersions.get(jam.teamId) ?? 0}:${this.sensorVersions.get(sensor.id) ?? 0}:${jam.centerMhz}:${jam.txPowerDbm}`;
    const key = `${jam.teamId}|${sensor.id}`;
    const known = this.jamAtSensor.get(key);
    if (known !== undefined && known.stamp === stamp) return known.prDbm;
    const tx = this.jamStation(jam);
    const rx: Station = sensorStation(this.state.sensorTypeOf(sensor.id), sensor);
    const prDbm = tx === null ? -Infinity : computeLink(tx, rx, jam.centerMhz, this.terrain, this.linkOptions(jam.bandwidthMhz * 1e6)).prDbm;
    this.jamAtSensor.set(key, { stamp, prDbm });
    return prDbm;
  }

  /**
   * How a jamming band lies on an emitter's signal: the correction (dB) from the whole
   * jammer power to the part inside one channel of the signal, and the share of the
   * emitter's channels the band reaches.
   */
  private jamOverlap(jam: ActiveJam, emitter: SimEmitter): { correctionDb: number; share: number } {
    const channelMhz = emitter.bandwidthHz / 1e6;
    if (emitter.hopSet === null) {
      const correctionDb = jamInBandCorrectionDb(jam.centerMhz, jam.bandwidthMhz, emitter.freqMhz, channelMhz);
      return { correctionDb, share: correctionDb > -Infinity ? 1 : 0 };
    }
    const share = hopCoverageShare(emitter.hopSet.channelsMhz, channelMhz, jam.centerMhz, jam.bandwidthMhz);
    return { correctionDb: share > 0 ? 10 * Math.log10(Math.min(1, channelMhz / jam.bandwidthMhz)) : -Infinity, share };
  }

  /**
   * How much own jamming pushes down the SNR of an emitter's signal in a team's
   * receiver (dB, never negative). A jammer that reaches only a minority of a
   * hopper's channels leaves enough of it clean and counts as none.
   */
  jamDesensitisationAt(sensor: Readonly<PlacedSensor>, emitter: SimEmitter, noiseDbm: number): number {
    const jnrs: number[] = [];
    for (const jam of this.activeJams()) {
      const { correctionDb, share } = this.jamOverlap(jam, emitter);
      if (share < 0.5) continue;
      jnrs.push(this.jamPowerAtSensor(jam, sensor) + correctionDb - noiseDbm);
    }
    return jamDesensitisationDb(combineJnrDb(jnrs));
  }

  /** Re-evaluates the effect of the active jammers on every jamming objective's target. */
  private evaluateJamming(): void {
    this.jamDirty = false;
    const jams = this.activeJams();
    const timeS = this.engine.timeS;
    let changed = false;
    for (const objective of [...this.jamTargets, ...this.jamHiddenTargets]) {
      const hidden = this.jamHiddenTargets.includes(objective);
      const emitter = this.emitterList.find((candidate) => candidate.id === objective.emitterId);
      let jnrDb = -Infinity;
      let coverageShare = 0;
      if (emitter !== undefined && !this.overrun.has(emitter.id) && jams.length > 0) {
        const position = emitterPositionAt(emitter, timeS);
        // The target station as a receiver: its own antenna, at its own site.
        const rx: Station = {
          xM: position.xM,
          yM: position.yM,
          antennaHeightM: emitter.antennaHeightM,
          antenna: { kind: 'omni', gainDbi: emitter.antennaGainDbi },
          noiseFigureDb: VICTIM_NOISE_FIGURE_DB,
          snrReqDb: objective.requiredSnrDb,
        };
        const jnrs: number[] = [];
        for (const jam of jams) {
          const { correctionDb, share } = this.jamOverlap(jam, emitter);
          const tx = this.jamStation(jam);
          if (!(share > 0) || tx === null) continue;
          const link = computeLink(tx, rx, emitter.freqMhz, this.terrain, this.linkOptions(emitter.bandwidthHz));
          jnrs.push(link.prDbm + correctionDb - link.noiseDbm);
          coverageShare = Math.max(coverageShare, share);
        }
        jnrDb = combineJnrDb(jnrs);
      }
      const sinrDb = jammedSinrDb(objective.linkSnrDb, jnrDb);
      const effect = jamEffectOf(sinrDb, objective.requiredSnrDb);
      const before = this.jamNow.get(objective.emitterId);
      if (before === undefined || before.effect !== effect || before.coverageShare !== coverageShare) changed = true;
      this.jamNow.set(objective.emitterId, { effect, coverageShare, jnrDb, sinrDb });
      // The log notes the first time a target's link is degraded, and the first time it is disrupted.
      const logged = this.jamLogged.get(objective.emitterId) ?? 'none';
      if (effect !== 'none' && (logged === 'none' || (logged === 'degraded' && effect === 'disrupted'))) {
        this.jamLogged.set(objective.emitterId, effect);
        const by = jams.map((jam) => jam.teamId).join(', ');
        // A hidden target is a DF site's reporting link: only cutting it matters.
        if (!hidden) this.log('jam-effect', jams[0]?.teamId ?? null, `Jamming by ${by} takes effect: a target link is ${effect}`);
        else if (effect === 'disrupted') this.log('jam-effect', jams[0]?.teamId ?? null, `Jamming by ${by} has cut the reporting link of an enemy DF site`);
      }
    }
    if (changed) this.objectivesChanged.emit();
  }

  /** Where every jamming objective stands. */
  get jamObjectiveStatus(): JamObjectiveStatus[] {
    return this.jamTargets.map((objective) => {
      const now = this.jamNow.get(objective.emitterId);
      const effectiveS = this.jamEffectiveS.get(objective.emitterId) ?? 0;
      return {
        objective,
        label: this.emitterList.find((emitter) => emitter.id === objective.emitterId)?.label ?? objective.emitterId,
        effect: now?.effect ?? 'none',
        coverageShare: now?.coverageShare ?? 0,
        jnrDb: now?.jnrDb ?? -Infinity,
        sinrDb: now?.sinrDb ?? objective.linkSnrDb,
        effectiveS,
        complete: effectiveS >= objective.durationS,
        overrun: this.overrun.has(objective.emitterId),
      };
    });
  }

  /**
   * Computes the display trace of a team's receiver for the tick that just ended
   * into `outDbm`. Returns the bins written, or null when the receiver is not
   * working (team moving, setting up or lost) or not tuned.
   */
  spectrumTick(sensorId: string, tickIndex: number, outDbm: Float32Array): Array<[number, number]> | null {
    const sensor = this.state.getSensor(sensorId);
    const tuning = this.tunings.get(sensorId);
    if (sensor === undefined || tuning === undefined) return null;
    if (!isReceiving(this.team(sensorId), this.engine.timeS)) return null;
    return computeSpectrumTick(
      {
        receiver: this.receiverFor(sensor),
        tuning,
        externalNoise: this.settings.externalNoise,
        sources: this.sourcesFor(sensor),
        tickStartMs: (tickIndex - 1) * this.engine.tickMs,
        tickMs: this.engine.tickMs,
        noiseSeed: streamSeed(this.seed, `noise:${sensorId}`),
      },
      outDbm,
    ).liveBinRanges;
  }

  // --- player actions -----------------------------------------------------------------

  /** Leaves planning and starts the clock at 1x. False without teams or outside the brief and plan phases. */
  start(): boolean {
    const phase = this.mission.phase;
    if ((phase !== 'plan' && phase !== 'brief') || this.state.sensorCount === 0) return false;
    this.state.setOverlayMode('none');
    this.state.setPlacementLocked(true);
    this.mission.setPhase('execute');
    this.engine.speed = 1;
    return true;
  }

  /** Ends the mission: stops the clock and moves to the debrief. False outside the execute phase. */
  end(): boolean {
    if (this.mission.phase !== 'execute') return false;
    this.engine.speed = 0;
    this.mission.setPhase('debrief');
    return true;
  }

  /** Scores the mission as it stands (see src/game/scoring.ts). Priorities come from the threat cards. */
  score(cards: readonly ThreatCard[]): MissionScore {
    const operation = this.settings.operation;
    const firstBearingS = new Map<string, number>();
    for (const lob of this.mission.lobs) {
      const known = firstBearingS.get(lob.truthEmitterId);
      if (known === undefined || lob.timeS < known) firstBearingS.set(lob.truthEmitterId, lob.timeS);
    }
    const enemyIds = this.emitterList.filter((emitter) => emitter.side === 'enemy').map((emitter) => emitter.id);
    const locateIds = new Set(locateEmitterIds(this.settings.objectives, enemyIds));
    const priorityOf = (emitterId: string): number =>
      threatPriority(cards, this.emitterList.find((emitter) => emitter.id === emitterId)?.threatId ?? null);
    const status = this.jamObjectiveStatus;
    return scoreMission({
      jamming: jamObjectives(this.settings.objectives, priorityOf).map((objective, index) => ({
        emitterId: objective.emitterId,
        label: status[index]?.label ?? objective.emitterId,
        task: objective.task,
        description: objective.description,
        maxPoints: objective.points,
        requiredS: objective.durationS,
        effectiveS: status[index]?.effectiveS ?? 0,
        points: jamObjectivePoints(objective, status[index]?.effectiveS ?? 0),
      })),
      targets: this.emitterList
        .filter((emitter) => emitter.side === 'enemy' && locateIds.has(emitter.id))
        .map((emitter) => {
          const start = this.startPositions.get(emitter.id) ?? { xM: emitter.xM, yM: emitter.yM };
          return {
            emitterId: emitter.id,
            label: emitter.label,
            threatId: emitter.threatId,
            priority: threatPriority(cards, emitter.threatId),
            deadlineS: operation === undefined ? null : supportDeadlineS(operation, start.xM, start.yM),
            positionAt: (timeS: number) => emitterPositionAt(emitter, timeS),
          };
        }),
      tracks: this.mission.tracks,
      nominatedFixes: this.mission.nominatedFixes,
      firstBearingS,
      events: this.eventLog,
      settings: this.settings.scoring ?? DEFAULT_SCORING_SETTINGS,
    });
  }

  /** Gives a team a task. A watch task needs DF kit and an existing track. Returns false when refused. */
  setTask(teamId: string, task: TeamTask): boolean {
    const sensor = this.state.getSensor(teamId);
    const status = this.team(teamId);
    if (sensor === undefined || isOut(status)) return false;
    // A team on the move has its kit packed up: it takes a new destination, nothing else.
    // (Another task would replace the move and leave it stranded on the way.)
    if (status.moving && task.kind !== 'move') return false;
    const receiver = this.receiverFor(sensor);
    if (task.kind === 'watch') {
      const track = this.mission.getTrack(task.trackId);
      if (track === undefined || receiver.df === 'none') return false;
      this.setTuning(teamId, clampTuning(receiver, {
        centerMhz: track.freqMhz,
        spanMhz: receiver.ibwMhz,
        rbwHz: TASK_RBW_HZ,
        sweepStartMs: this.engine.timeMs,
        sweepRateFactor: 1,
      }));
    } else if (task.kind === 'jam') {
      const track = this.mission.getTrack(task.trackId);
      const jammer = this.kitFor(sensor).jammer;
      // The jammer must be able to transmit on the track's frequency.
      if (track === undefined || jammer === undefined) return false;
      if (track.freqMhz < receiver.freqMinMhz || track.freqMhz > receiver.freqMaxMhz) return false;
      this.setTuning(teamId, clampTuning(receiver, {
        centerMhz: track.freqMhz,
        spanMhz: receiver.ibwMhz,
        rbwHz: TASK_RBW_HZ,
        sweepStartMs: this.engine.timeMs,
        sweepRateFactor: 1,
      }));
      this.teamStatus.set(teamId, { ...status, task });
      this.jamDirty = true;
      this.log('jam-start', teamId, `${teamId} is jamming ${track.id} (${task.mode}, ${jamBandwidthMhz(jammer, task.mode)} MHz wide)`);
      this.teamsChanged.emit();
      return true;
    } else if (task.kind === 'scan') {
      if (!(task.maxMhz > task.minMhz)) return false;
      this.setTuning(teamId, clampTuning(receiver, {
        centerMhz: (task.minMhz + task.maxMhz) / 2,
        spanMhz: task.maxMhz - task.minMhz,
        rbwHz: TASK_RBW_HZ,
        sweepStartMs: this.engine.timeMs,
        sweepRateFactor: SCAN_SWEEP_RATE_FACTOR,
      }));
    } else if (task.kind === 'move') {
      // A drone flies there and keeps its task: flying is not a task of its own.
      if (this.kitFor(sensor).platform !== undefined) return this.setFlight(teamId, { kind: 'goto', toXM: task.toXM, toYM: task.toYM });
      if (!isInsideMap(this.terrain, task.toXM, task.toYM)) return false;
      // Teams stay on the friendly side of the forward line of own troops.
      const operation = this.settings.operation;
      if (operation !== undefined && !isFriendlySide(operation, this.engine.timeS, task.toXM, task.toYM)) return false;
      this.teamPositions.set(teamId, { xM: sensor.xM, yM: sensor.yM });
      this.teamStatus.set(teamId, { ...status, task, moving: true });
      this.stoppedJamming(teamId, status);
      // On the move the team is no longer where the enemy's bearings point.
      this.enemyBearings.delete(teamId);
      this.teamsChanged.emit();
      return true;
    }
    this.stoppedJamming(teamId, status);
    this.teamStatus.set(teamId, { ...status, task });
    this.teamsChanged.emit();
    return true;
  }

  /**
   * Sends a drone to a point, or onto a racetrack between two points (its ends are moved
   * in from the map edge as far as the turns need). The drone keeps its task and goes on
   * receiving, taking bearings and jamming in flight. False for a team on the ground, a
   * drone that is down, or a point off the map.
   */
  setFlight(teamId: string, order: { kind: 'goto'; toXM: number; toYM: number } | { kind: 'racetrack'; a: MapPoint; b: MapPoint }): boolean {
    const sensor = this.state.getSensor(teamId);
    const status = this.team(teamId);
    if (sensor === undefined || isOut(status) || this.kitFor(sensor).platform === undefined) return false;
    const at = this.positionOf(sensor, status);
    let flight: FlightPlan;
    if (order.kind === 'goto') {
      if (!isInsideMap(this.terrain, order.toXM, order.toYM)) return false;
      flight = { kind: 'goto', toXM: order.toXM, toYM: order.toYM };
    } else {
      if (!isInsideMap(this.terrain, order.a.xM, order.a.yM) || !isInsideMap(this.terrain, order.b.xM, order.b.yM)) return false;
      const track = racetrackOnMap(order.a, order.b, mapWidthM(this.terrain), mapHeightM(this.terrain));
      if (track === null) return false;
      flight = racetrackPlan(track, at.xM, at.yM);
    }
    this.teamPositions.set(teamId, at);
    this.teamStatus.set(teamId, { ...status, flight });
    // Off somewhere else: the enemy's bearings so far no longer point at it.
    this.enemyBearings.delete(teamId);
    this.teamsChanged.emit();
    return true;
  }

  /** Where a team is right now: a drone in flight is tracked between the updates of its map marker. */
  private positionOf(sensor: Readonly<PlacedSensor>, status: TeamStatus): MapPoint {
    if (status.moving || status.flight !== undefined) return this.teamPositions.get(sensor.id) ?? { xM: sensor.xM, yM: sensor.yM };
    return { xM: sensor.xM, yM: sensor.yM };
  }

  /** Notes that a team which was jamming has been given another task. */
  private stoppedJamming(teamId: string, before: TeamStatus): void {
    if (before.task.kind !== 'jam') return;
    this.jamDirty = true;
    this.log('jam-stop', teamId, `${teamId} stopped jamming ${before.task.trackId}`);
  }

  /** True when a team can make a radio call: fielded and not out of the mission. */
  canCall(teamId: string | null): teamId is string {
    return teamId !== null && this.state.getSensor(teamId) !== undefined && !isOut(this.team(teamId));
  }

  /**
   * Sends "DF on this track" from one team to others, in one call. The cued teams
   * start watching at once; the price is the call itself: one transmission by the
   * sending team, which the enemy's DF sites can take a bearing on.
   * Returns the number of teams addressed (0 when the sender cannot call or nobody is addressed).
   */
  sendCue(fromTeamId: string, trackId: string, toTeamIds: readonly string[]): number {
    if (!this.canCall(fromTeamId) || this.mission.getTrack(trackId) === undefined) return 0;
    const addressed = toTeamIds.filter((toTeamId) => toTeamId !== fromTeamId && this.canCall(toTeamId));
    if (addressed.length === 0) return 0;
    this.transmit(fromTeamId);
    this.log('cue-sent', fromTeamId, `${fromTeamId} cued ${addressed.length} team${addressed.length === 1 ? '' : 's'} onto ${trackId}`);
    for (const toTeamId of addressed) {
      const accepted = this.setTask(toTeamId, { kind: 'watch', trackId });
      this.log('cue-arrived', toTeamId, `${toTeamId} ${accepted ? 'is watching' : 'cannot DF'} ${trackId}`);
    }
    return addressed.length;
  }

  /**
   * Puts a team on a track (watch it, or jam it) on the word of the team the player is
   * operating. For that team itself nothing goes on the air. For any other team it is a
   * cue: it takes effect at once, and the calling team has transmitted.
   *
   * 'no-sender': there is no team to make the call from (none operated, or it is out).
   * 'refused': the team cannot do it (no kit for it, out of band, on the move, out);
   * nothing was transmitted.
   */
  cueTeam(
    fromTeamId: string | null,
    toTeamId: string,
    task: Extract<TeamTask, { kind: 'watch' } | { kind: 'jam' }>,
  ): 'ok' | 'no-sender' | 'refused' {
    if (fromTeamId === toTeamId) return this.setTask(toTeamId, task) ? 'ok' : 'refused';
    if (!this.canCall(fromTeamId)) return 'no-sender';
    if (!this.setTask(toTeamId, task)) return 'refused';
    this.transmit(fromTeamId);
    this.log('cue-sent', fromTeamId, `${fromTeamId} cued ${toTeamId} onto ${task.trackId} (${task.kind})`);
    return 'ok';
  }

  /** Tries to take a bearing with a team on a track; a success is stored in the mission state. */
  takeBearing(sensorId: string, trackId: string, byTeamItself = false): TeamBearingResult {
    const sensor = this.state.getSensor(sensorId);
    const track = this.mission.getTrack(trackId);
    if (sensor === undefined || track === undefined) return { ok: false, reason: 'no-track', snrDb: null };
    if (!isReceiving(this.team(sensorId), this.engine.timeS)) return { ok: false, reason: 'not-ready', snrDb: null };
    const kitReceiver = this.kitFor(sensor);
    const emitter = this.emitterList.find((candidate) => candidate.id === track.truthEmitterId);
    if (emitter === undefined) {
      // The track was tagged on noise: there is nothing to take a bearing on.
      return { ok: false, reason: kitReceiver.df.kind === 'none' ? 'no-df' : 'no-signal', snrDb: null };
    }
    // On a hopper the DF set is parked where it catches the most channels: a team on its
    // own does that itself; for the operator it is done when the receiver catches none.
    if (emitter.hopSet !== null && kitReceiver.df.kind !== 'none') this.parkOnHopper(sensor, emitter, byTeamItself);
    const tuning = this.tunings.get(sensorId);
    const position = emitterPositionAt(emitter, this.engine.timeS);
    const trueBearingDeg = bearingDeg(sensor.xM, sensor.yM, position.xM, position.yM);
    // A team working a manual DF set on its own (watch task) turns the antenna to the
    // strongest signal first, which is the true direction for this antenna pattern.
    if (byTeamItself && kitReceiver.df.kind === 'manual') this.state.rotateSensor(sensorId, trueBearingDeg);
    const aimed = this.state.getSensor(sensorId) ?? sensor;
    const link = this.linkFor(aimed, emitter);
    const outcome = takeBearing({
      missionSeed: this.seed,
      teamId: sensor.id,
      trackId,
      emitter,
      df:
        kitReceiver.df.kind === 'none'
          ? null
          : { sigmaMinDeg: kitReceiver.df.sigmaMinDeg, kDeg: kitReceiver.df.kDeg, manual: kitReceiver.df.kind === 'manual' },
      snrReqDb: kitReceiver.snrReqDb,
      centerMhz: tuning?.centerMhz ?? Number.NaN,
      ibwMhz: kitReceiver.ibwMhz,
      timeS: this.engine.timeS,
      tickIndex: this.engine.tickIndex,
      originXM: sensor.xM,
      originYM: sensor.yM,
      ...(kitReceiver.platform === undefined
        ? {}
        : { siteKey: `${Math.floor(sensor.xM / AIR_BIAS_CELL_M)},${Math.floor(sensor.yM / AIR_BIAS_CELL_M)}` }),
      trueBearingDeg,
      antennaAzimuthDeg: aimed.azimuthDeg,
      // Own jamming on the signal's frequency raises the noise in the DF set too.
      linkSnrDb: link.snrDb - this.jamDesensitisationAt(aimed, emitter, link.noiseDbm),
      losClear: link.losClear,
    });
    if (!outcome.ok) return outcome;
    return { ok: true, lob: this.mission.addLob(outcome.lob) };
  }

  /**
   * Tunes a team's receiver to the densest part of a hopper's channel set. With
   * `always` false the tuning is left alone as long as it catches at least one channel.
   * Returns the centre frequency parked on, or null when nothing changed.
   */
  private parkOnHopper(sensor: Readonly<PlacedSensor>, emitter: SimEmitter, always: boolean): number | null {
    if (emitter.hopSet === null) return null;
    const receiver = this.receiverFor(sensor);
    const channelMhz = emitter.bandwidthHz / 1e6;
    const current = this.tunings.get(sensor.id);
    if (!always && current !== undefined) {
      const reach = receiver.ibwMhz / 2 - channelMhz / 2;
      const channels = emitter.hopSet.channelsMhz;
      for (let i = 0; i < channels.length; i += 1) if (Math.abs(channels[i] - current.centerMhz) <= reach + 1e-9) return null;
    }
    const centerMhz = densestHopWindowCenterMhz(emitter.hopSet.channelsMhz, channelMhz, receiver.ibwMhz, receiver.freqMinMhz, receiver.freqMaxMhz);
    if (centerMhz === null || (current !== undefined && Math.abs(current.centerMhz - centerMhz) < 1e-6)) return null;
    this.setTuning(sensor.id, clampTuning(receiver, {
      centerMhz,
      spanMhz: receiver.ibwMhz,
      rbwHz: current?.rbwHz ?? TASK_RBW_HZ,
      sweepStartMs: this.engine.timeMs,
      sweepRateFactor: 1,
    }));
    this.tuningChanged.emit(sensor.id);
    return centerMhz;
  }

  /** Fires when the simulation itself retunes a team's receiver (parking a DF set on a hopper). */
  onTuningChanged(listener: (teamId: string) => void): Unsubscribe {
    return this.tuningChanged.on(listener);
  }

  /**
   * Submits the current fix of a track for scoring. The report is a transmission by
   * `reportingTeamId` (when given). A tight fix on a static enemy emitter may make
   * it relocate after its next transmission.
   */
  nominateFix(trackId: string, reportingTeamId: string | null): Fix | null {
    const fix = this.mission.nominateFix(trackId, this.engine.timeS);
    if (fix === null) return null;
    if (reportingTeamId !== null && this.state.getSensor(reportingTeamId) !== undefined) {
      this.transmit(reportingTeamId);
      this.log('report', reportingTeamId, `${reportingTeamId} reported ${fix.id} on ${trackId}`);
    }
    const track = this.mission.getTrack(trackId);
    const emitter = this.emitterList.find((candidate) => candidate.id === track?.truthEmitterId);
    if (
      emitter !== undefined &&
      emitter.side === 'enemy' &&
      emitter.path === null &&
      fix.cep50M < RELOCATION_CEP_M &&
      !this.pendingRelocations.some((pending) => pending.emitterId === emitter.id)
    ) {
      this.relocationCount += 1;
      const roll = uniform01(streamSeed(this.seed, 'relocation'), hashText(emitter.id), this.relocationCount);
      if (roll < this.relocationChance) {
        this.pendingRelocations.push({ emitterId: emitter.id, trackId, afterS: this.engine.timeS, number: this.relocationCount });
      }
    }
    return fix;
  }

  // --- the tick -------------------------------------------------------------------------

  private tick(tickIndex: number): void {
    const timeS = this.engine.timeS;
    const dtS = this.engine.tickMs / 1000;
    let teamsDirty = false;

    // A jammer that has just come on (or gone off) takes effect before anything else this tick,
    // so a DF site whose reporting link it cuts does not get one last bearing through.
    if (this.jamDirty && (this.jamTargets.length > 0 || this.jamHiddenTargets.length > 0)) this.evaluateJamming();

    for (const sensor of this.state.sensors) {
      let status = this.team(sensor.id);
      if (isOut(status)) continue;
      const platform = this.kitFor(sensor).platform;
      // A drone comes down when its endurance is used up.
      if (platform !== undefined && timeS >= platform.enduranceS) {
        this.stoppedJamming(sensor.id, status);
        this.teamStatus.set(sensor.id, { ...status, task: IDLE_TASK, moving: false, recovered: true, flight: undefined });
        this.enemyBearings.delete(sensor.id);
        this.pendingStrikes.delete(sensor.id);
        this.log('air-recovered', sensor.id, `${sensor.id} has used up its endurance and has landed`);
        teamsDirty = true;
        continue;
      }

      // A drone flies its plan and works all the way: the receiver, the DF pod and the jammer are on in flight.
      if (platform !== undefined && status.flight !== undefined) {
        const position = this.positionOf(sensor, status);
        const step = flightStep(status.flight, position.xM, position.yM, platform.speedMps, dtS);
        this.teamPositions.set(sensor.id, { xM: step.xM, yM: step.yM });
        const changed = step.plan === null || step.plan.kind !== status.flight.kind || (step.plan.kind === 'racetrack' && status.flight.kind === 'racetrack' && (step.plan.alongM === null) !== (status.flight.alongM === null));
        if (changed || tickIndex % AIR_UPDATE_TICKS === 0) this.state.relocateSensor(sensor.id, step.xM, step.yM);
        status = { ...status, flight: step.plan ?? undefined };
        this.teamStatus.set(sensor.id, status);
        if (changed) teamsDirty = true;
      }

      if (status.task.kind === 'move') {
        const position = this.teamPositions.get(sensor.id) ?? { xM: sensor.xM, yM: sensor.yM };
        const step = moveStep(position.xM, position.yM, status.task.toXM, status.task.toYM, TEAM_SPEED_MPS, dtS);
        this.teamPositions.set(sensor.id, { xM: step.xM, yM: step.yM });
        if (step.arrived || tickIndex % MOVE_UPDATE_TICKS === 0) this.state.relocateSensor(sensor.id, step.xM, step.yM);
        if (step.arrived) {
          // The team has to set up again.
          status = { ...status, task: IDLE_TASK, moving: false, readyAtS: timeS + this.settings.setupTimeS };
          this.teamStatus.set(sensor.id, status);
          this.losShares.delete(sensor.id);
          teamsDirty = true;
        }
        continue;
      }
      if (!isReceiving(status, timeS)) continue;

      // Exposure: slow while receiving, faster with line of sight to enemy positions.
      if (!this.losShares.has(sensor.id) || tickIndex % EXPOSURE_LOS_REFRESH_TICKS === 0) {
        this.losShares.set(sensor.id, this.enemyLosShare(sensor));
      }
      if (this.enemyDf === null) {
        const exposure =
          status.exposure +
          (exposureRatePerS(this.losShares.get(sensor.id) ?? 0, this.exposureSettings) +
            // A jammer cannot hide: it is the strongest signal on the air.
            (status.task.kind === 'jam' ? jamExposureRatePerS(this.exposureSettings) : 0)) *
            dtS;
        status = { ...status, exposure };
        this.teamStatus.set(sensor.id, status);
      } else if (status.task.kind === 'jam' && timeS - (this.lastJamBearingS.get(sensor.id) ?? -Infinity) >= this.enemyDf.jamBearingIntervalS) {
        // A jammer is on the air all the time: the enemy DF sites keep taking bearings on it.
        const jam = this.activeJams().find((candidate) => candidate.teamId === sensor.id);
        const tx = jam === undefined ? null : this.jamStation(jam);
        if (jam !== undefined && tx !== null) {
          this.lastJamBearingS.set(sensor.id, timeS);
          this.enemyObserve(sensor.id, tx, jam.centerMhz, jam.bandwidthMhz * 1e6);
        }
      }

      if (status.task.kind === 'scan') {
        let trace = this.traces.get(sensor.id);
        if (trace === undefined) {
          trace = new Float32Array(SPECTRUM_BIN_COUNT).fill(Number.NaN);
          this.traces.set(sensor.id, trace);
        }
        const live = this.spectrumTick(sensor.id, tickIndex, trace);
        const tuning = this.tunings.get(sensor.id);
        if (live !== null && tuning !== undefined) {
          const peaks = findPeaks(trace, tuning, live, traceMedianDbm(trace));
          const toleranceMhz = Math.max(0.05, (2 * tuning.spanMhz) / SPECTRUM_BIN_COUNT);
          const binMhz = tuning.spanMhz / SPECTRUM_BIN_COUNT;
          const startMhz = tuning.centerMhz - tuning.spanMhz / 2;
          let streaks = this.scanStreaks.get(sensor.id);
          if (streaks === undefined) {
            streaks = new Map();
            this.scanStreaks.set(sensor.id, streaks);
          }
          // Steady signals are flagged by frequency; scattered short peaks are a hopper.
          const { confirmed, unconfirmed } = confirmPeaks(
            streaks,
            peaks,
            live.map(([from, to]) => [startMhz + from * binMhz, startMhz + to * binMhz] as const),
            toleranceMhz,
          );
          for (const peak of confirmed) {
            this.possible = mergePossibleSignal(this.possible, peak.freqMhz, peak.levelDbm, timeS, sensor.id, toleranceMhz);
          }
          if (unconfirmed.length >= SCAN_HOPPING_PEAKS) {
            let minMhz = Infinity;
            let maxMhz = -Infinity;
            let levelDbm = -Infinity;
            for (const peak of unconfirmed) {
              minMhz = Math.min(minMhz, peak.freqMhz);
              maxMhz = Math.max(maxMhz, peak.freqMhz);
              levelDbm = Math.max(levelDbm, peak.levelDbm);
            }
            this.possible = mergeHoppingActivity(this.possible, minMhz, maxMhz, levelDbm, timeS, sensor.id);
          }
          if (confirmed.length > 0 || unconfirmed.length >= SCAN_HOPPING_PEAKS) this.possibleChanged.emit();
        }
      } else if (status.task.kind === 'watch' && timeS - status.lastBearingS >= WATCH_BEARING_INTERVAL_S) {
        const outcome = this.takeBearing(sensor.id, status.task.trackId, true);
        if (outcome.ok) {
          status = { ...status, lastBearingS: timeS };
          this.teamStatus.set(sensor.id, status);
        }
      }

      if (this.enemyDf === null && status.exposure >= this.exposureSettings.threshold) {
        this.enemyReaction(sensor, status, timeS);
        teamsDirty = true;
      }
    }

    this.processRelocations(timeS);
    if (tickIndex % 20 === 0) this.processOverrun(timeS);
    if (this.enemyDf !== null && this.processEnemyDf(tickIndex, timeS)) teamsDirty = true;
    this.advanceJamming(tickIndex, dtS);
    if (this.engine.finished) this.end();
    // The panel shows meters and countdowns: refresh it once a second.
    if (teamsDirty || tickIndex % 20 === 0) this.teamsChanged.emit();
  }

  /** Jamming objectives earn time while their effect holds. */
  private advanceJamming(tickIndex: number, dtS: number): void {
    if (this.jamTargets.length === 0 && this.jamHiddenTargets.length === 0) return;
    if (this.jamDirty || tickIndex % JAM_EVAL_TICKS === 0) this.evaluateJamming();
    let earned = false;
    for (const objective of this.jamTargets) {
      const now = this.jamNow.get(objective.emitterId);
      if (now === undefined) continue;
      const rate = jamCreditRate(objective.task, now.effect, now.coverageShare);
      if (!(rate > 0)) continue;
      const before = this.jamEffectiveS.get(objective.emitterId) ?? 0;
      if (before >= objective.durationS) continue;
      this.jamEffectiveS.set(objective.emitterId, Math.min(objective.durationS, before + rate * dtS));
      earned = true;
    }
    // Progress is shown as whole seconds: once a second is enough.
    if (earned && tickIndex % JAM_EVAL_TICKS === 0) this.objectivesChanged.emit();
  }

  /** Share of the enemy emitters to which a team has geometric line of sight. */
  private enemyLosShare(sensor: Readonly<PlacedSensor>): number {
    let enemies = 0;
    let inSight = 0;
    for (const emitter of this.emitterList) {
      if (emitter.side !== 'enemy') continue;
      enemies += 1;
      if (this.linkFor(sensor, emitter).geometricLos) inSight += 1;
    }
    return enemies === 0 ? 0 : inSight / enemies;
  }

  private transmit(teamId: string): void {
    const status = this.team(teamId);
    const sensor = this.state.getSensor(teamId);
    if (this.enemyDf !== null) {
      // A cue or a report is a short burst on the team's radio: every enemy DF site in reach takes a bearing.
      if (sensor !== undefined) {
        this.enemyObserve(
          teamId,
          {
            xM: sensor.xM,
            yM: sensor.yM,
            // A drone relays from where it flies.
            antennaHeightM: this.kitFor(sensor).platform === undefined ? OWN_RADIO.antennaHeightM : this.kitFor(sensor).antennaHeightM,
            antenna: { kind: 'omni', gainDbi: OWN_RADIO.antennaGainDbi },
            txPowerDbm: OWN_RADIO.txPowerDbm,
          },
          OWN_RADIO.freqMhz,
          OWN_RADIO.bandwidthHz,
        );
      }
    } else {
      this.teamStatus.set(teamId, { ...status, exposure: status.exposure + this.exposureSettings.transmitJump });
    }
    this.teamsChanged.emit();
  }

  // --- enemy direction finding --------------------------------------------------------

  /** True while an enemy DF site works and its bearings reach the enemy's fusion: not overrun, reporting link up. */
  enemySiteActive(site: EnemyDfSite): boolean {
    const operation = this.settings.operation;
    if (operation !== undefined && isFriendlySide(operation, this.engine.timeS, site.xM, site.yM)) return false;
    if (site.reportsVia !== undefined) {
      if (this.overrun.has(site.reportsVia)) return false;
      if (this.jamNow.get(site.reportsVia)?.effect === 'disrupted') return false;
    }
    return true;
  }

  /** Every active enemy DF site that hears a transmission takes a bearing on the transmitting team. */
  private enemyObserve(teamId: string, tx: Station, freqMhz: number, bandwidthHz: number): void {
    const rules = this.enemyDf;
    if (rules === null || freqMhz < rules.freqMinMhz || freqMhz > rules.freqMaxMhz) return;
    const timeS = this.engine.timeS;
    const bearings = recentEnemyBearings(this.enemyBearings.get(teamId) ?? [], timeS, rules.windowS);
    for (const site of rules.sites) {
      if (!this.enemySiteActive(site)) continue;
      const rx: Station = {
        xM: site.xM,
        yM: site.yM,
        antennaHeightM: site.antennaHeightM,
        antenna: { kind: 'omni', gainDbi: rules.antennaGainDbi },
        noiseFigureDb: rules.noiseFigureDb,
        snrReqDb: rules.snrReqDb,
      };
      const link = computeLink(tx, rx, freqMhz, this.terrain, this.linkOptions(bandwidthHz));
      this.enemyBearingSerial += 1;
      const bearing = enemyBearing(
        {
          missionSeed: this.seed,
          siteId: site.id,
          siteXM: site.xM,
          siteYM: site.yM,
          teamId,
          trueBearingDeg: bearingDeg(site.xM, site.yM, tx.xM, tx.yM),
          snrDb: link.snrDb,
          losClear: link.losClear,
          timeS,
          serial: this.enemyBearingSerial,
        },
        rules,
      );
      if (bearing !== null) bearings.push({ id: `X${this.enemyBearingSerial}`, ...bearing });
    }
    this.enemyBearings.set(teamId, bearings);
    // A fix tight enough to act on: fire is on its way to where the enemy believes the team is.
    if (this.pendingStrikes.has(teamId)) return;
    const fix = enemyFix(bearings, timeS, rules.windowS, rules.siteBiasSigmaDeg);
    if (fix !== null && fix.cep50M <= rules.actionCepM) {
      this.pendingStrikes.set(teamId, { atS: timeS + rules.reactionDelayS, xM: fix.xM, yM: fix.yM });
      this.log('enemy-fix', teamId, `The enemy has a fix on ${teamId}: expect fire in about ${Math.round(rules.reactionDelayS / 60)} min`);
    }
  }

  /** Lands the fire that is due and refreshes the teams' threat levels. Returns true when a team's state changed. */
  private processEnemyDf(tickIndex: number, timeS: number): boolean {
    const rules = this.enemyDf;
    if (rules === null) return false;
    let changed = false;
    for (const [teamId, strike] of [...this.pendingStrikes]) {
      if (timeS < strike.atS) continue;
      this.pendingStrikes.delete(teamId);
      this.enemyBearings.delete(teamId);
      const sensor = this.state.getSensor(teamId);
      const status = this.teamStatus.get(teamId);
      if (sensor === undefined || status === undefined || isOut(status)) continue;
      const at = this.positionOf(sensor, status);
      const missM = Math.hypot(strike.xM - at.xM, strike.yM - at.yM);
      if (strikeHits(strike.xM, strike.yM, at.xM, at.yM, rules.lethalRadiusM)) {
        this.enemyReaction(sensor, status, timeS);
      } else {
        this.log('enemy-fire-missed', teamId, `Enemy fire aimed at ${teamId} landed ${Math.round(missM / 10) * 10} m away`);
      }
      changed = true;
    }
    // The team panel's meter shows how close the enemy is to acting: once a second is enough.
    if (changed || tickIndex % 20 === 0) {
      for (const sensor of this.state.sensors) {
        const status = this.teamStatus.get(sensor.id);
        if (status === undefined) continue;
        const exposure = this.enemyDfStatus(sensor.id).level * this.exposureSettings.threshold;
        if (exposure !== status.exposure) this.teamStatus.set(sensor.id, { ...status, exposure });
      }
    }
    return changed;
  }

  /** What the enemy knows about a team right now. */
  enemyDfStatus(teamId: string): EnemyDfTeamStatus {
    const rules = this.enemyDf;
    if (rules === null) return { sitesWithBearings: 0, bearingCount: 0, fixCepM: null, strikeInS: null, level: 0 };
    const timeS = this.engine.timeS;
    const bearings = recentEnemyBearings(this.enemyBearings.get(teamId) ?? [], timeS, rules.windowS);
    const sitesWithBearings = new Set(bearings.map((bearing) => bearing.teamId)).size;
    const fix = enemyFix(bearings, timeS, rules.windowS, rules.siteBiasSigmaDeg);
    const strike = this.pendingStrikes.get(teamId);
    return {
      sitesWithBearings,
      bearingCount: bearings.length,
      fixCepM: fix?.cep50M ?? null,
      strikeInS: strike === undefined ? null : Math.max(0, strike.atS - timeS),
      level: strike !== undefined ? 1 : enemyThreatLevel(sitesWithBearings, fix, rules.actionCepM),
    };
  }

  /** The enemy's bearings on a team inside its window (ground truth: for the debrief and tests). */
  enemyBearingsOn(teamId: string): readonly Lob[] {
    return this.enemyDf === null ? [] : recentEnemyBearings(this.enemyBearings.get(teamId) ?? [], this.engine.timeS, this.enemyDf.windowS);
  }

  private enemyReaction(sensor: Readonly<PlacedSensor>, status: TeamStatus, timeS: number): void {
    // A drone that is hit is shot down, whatever the rule for teams on the ground.
    if (this.kitFor(sensor).platform !== undefined || (this.enemyDf?.penalty ?? this.exposureSettings.penalty) === 'lost') {
      this.stoppedJamming(sensor.id, status);
      this.teamStatus.set(sensor.id, { ...status, lost: true, task: IDLE_TASK, flight: undefined });
      this.log('team-lost', sensor.id, this.kitFor(sensor).platform !== undefined ? `${sensor.id} was shot down` : `${sensor.id} was found by the enemy and is lost`);
      return;
    }
    // Forced relocation: 1 to 1.5 km away, on land.
    const seed = streamSeed(this.seed, `team-relocation:${sensor.id}`);
    let target = { xM: sensor.xM, yM: sensor.yM };
    for (let attempt = 0; attempt < 16; attempt += 1) {
      target = relocationTarget(seed, sensor.xM, sensor.yM, TEAM_RELOCATION_MIN_M, TEAM_RELOCATION_MAX_M, mapWidthM(this.terrain), mapHeightM(this.terrain), Math.floor(timeS) * 16 + attempt);
      if (sampleLandCover(this.terrain, target.xM, target.yM) !== LandCover.Water) break;
    }
    this.teamPositions.set(sensor.id, { xM: sensor.xM, yM: sensor.yM });
    this.stoppedJamming(sensor.id, status);
    this.enemyBearings.delete(sensor.id);
    this.teamStatus.set(sensor.id, {
      ...status,
      exposure: this.exposureSettings.afterRelocation,
      task: { kind: 'move', toXM: target.xM, toYM: target.yM },
      moving: true,
    });
    this.log('forced-relocation', sensor.id, `${sensor.id} was located by the enemy and has to relocate`);
  }

  private processRelocations(timeS: number): void {
    if (this.pendingRelocations.length === 0) return;
    const remaining: typeof this.pendingRelocations = [];
    for (const pending of this.pendingRelocations) {
      const index = this.emitterList.findIndex((emitter) => emitter.id === pending.emitterId);
      const emitter = this.emitterList[index];
      const endS = emitter === undefined ? null : transmissionEndAfterS(emitter.schedule, pending.afterS);
      if (emitter === undefined || endS === null) continue; // no further transmission: it stays
      if (timeS < endS) {
        remaining.push(pending);
        continue;
      }
      const from = emitterPositionAt(emitter, timeS);
      const seed = streamSeed(this.seed, `emitter-relocation:${emitter.id}`);
      let to = from;
      for (let attempt = 0; attempt < 16; attempt += 1) {
        to = relocationTarget(seed, from.xM, from.yM, EMITTER_RELOCATION_MIN_M, EMITTER_RELOCATION_MAX_M, mapWidthM(this.terrain), mapHeightM(this.terrain), pending.number * 16 + attempt);
        if (sampleLandCover(this.terrain, to.xM, to.yM) !== LandCover.Water) break;
      }
      const moved = relocateEmitter(emitter, from, to, timeS, EMITTER_SPEED_MPS);
      this.emitterList = [...this.emitterList.slice(0, index), moved.emitter, ...this.emitterList.slice(index + 1)];
      this.emitterVersions.set(emitter.id, (this.emitterVersions.get(emitter.id) ?? 0) + 1);
      // Every nominated fix on this emitter is now stale.
      const staleTracks = this.mission.tracks.filter((track) => track.truthEmitterId === emitter.id).map((track) => track.id);
      this.mission.ageNominatedFixes(staleTracks);
      this.log('emitter-relocated', null, `An emitter went silent and moved; fixes on ${staleTracks.join(', ')} are aged`);
    }
    this.pendingRelocations = remaining;
  }

  /** Static enemy emitters the advance has passed are overrun: they go off the air for good. */
  private processOverrun(timeS: number): void {
    const operation = this.settings.operation;
    if (operation === undefined) return;
    for (let index = 0; index < this.emitterList.length; index += 1) {
      const emitter = this.emitterList[index];
      if (emitter.side !== 'enemy' || emitter.path !== null || this.overrun.has(emitter.id)) continue;
      if (!isFriendlySide(operation, timeS, emitter.xM, emitter.yM)) continue;
      this.overrun.add(emitter.id);
      this.emitterList = [
        ...this.emitterList.slice(0, index),
        { ...emitter, schedule: silenceSchedule(emitter.schedule, timeS, Infinity) },
        ...this.emitterList.slice(index + 1),
      ];
      this.emitterVersions.set(emitter.id, (this.emitterVersions.get(emitter.id) ?? 0) + 1);
      this.log('emitter-overrun', null, `${operation.unitName} overran an enemy position; its emitter is off the air`);
    }
  }

  /** Ids of the enemy emitters the advance has overrun. */
  get overrunEmitterIds(): ReadonlySet<string> {
    return this.overrun;
  }

  private bumpSensor(sensorId: string): void {
    this.sensorVersions.set(sensorId, (this.sensorVersions.get(sensorId) ?? 0) + 1);
    this.jamDirty = true;
  }

  private log(kind: MissionEventKind, teamId: string | null, text: string): void {
    const event: MissionEvent = { timeS: this.engine.timeS, kind, teamId, text };
    this.eventLog = [...this.eventLog, event];
    this.eventsChanged.emit(event);
  }
}
