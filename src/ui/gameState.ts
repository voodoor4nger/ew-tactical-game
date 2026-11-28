/**
 * The game state store: what the player has placed and chosen. Pure TypeScript
 * (no DOM, no PixiJS), so it is unit-tested and could run anywhere.
 *
 * Views never mutate the state directly: they call an operation and subscribe to
 * the typed change events.
 *
 *   const state = new GameState({ sensorTypes: data.sensors, maxSensors: 4, mapWidthM, mapHeightM,
 *                                 threatTypes: data.threats, defaultThreatId: data.scenario.defaultThreatId });
 *   state.on('sensorChanged', ({ sensor, change }) => marker.moveTo(sensor.xM, sensor.yM));
 *   state.armPlacement('SENTRY-O');
 *   state.placeArmedSensor(xM, yM);          // adds S1, selects it, disarms
 *
 * An operation that changes nothing emits nothing. Events are emitted after the
 * state is consistent, so a listener may read the whole store or call further
 * operations.
 *
 * Emitters and detections. The store holds the scenario emitters resolved against
 * the current terrain, the latest `DetectionState` and the ground-truth toggle, but
 * it never computes them: the detection controller (src/ui/detectionController.ts)
 * evaluates and calls `setEmitters` / `setDetections`. The store owns the one rule
 * every view follows: an emitter is VISIBLE while a sensor detects it or while the
 * ground-truth toggle is on (`isEmitterVisible`, `visibleEmitters`). A hidden
 * emitter cannot be selected, and a selected one that becomes hidden is deselected.
 *
 * The current sensor / emitter pair (what the link inspector shows) is
 * `state.selectedPair`: the selected sensor, the selected emitter and their entry in
 * `state.detections`, or null unless both are selected. It can change with
 * 'selectionChanged', 'emitterSelectionChanged' and 'detectionsChanged'. Views
 * choose a pair with `inspectEmitter` (marker or list row) and `inspectPair` (link
 * line); clearing the emitter selection ends it.
 *
 * Extending the store: add the field, a setter that compares and emits, and an
 * entry in `GameStateEvents`.
 */
import type { Emitter, PlacedSensor, SensorType, ThreatType } from '../data/types';
import { Emitter as EventEmitter } from '../render/emitter';
import type { Unsubscribe } from '../render/emitter';
// Types only (erased at build time): the store never calls into the sim.
import type { DetectionState, EmitterDetection, PairDetection } from '../sim/detection';

export type OverlayMode = 'none' | 'viewshed' | 'coverage';

export const DEFAULT_TARGET_HEIGHT_M = 2;
export const MIN_TARGET_HEIGHT_M = 0;
export const MAX_TARGET_HEIGHT_M = 500;

/** What changed on a sensor that stays placed. */
export type SensorChangeKind = 'move' | 'rotate' | 'kit';

export interface SensorChange {
  readonly sensor: Readonly<PlacedSensor>;
  readonly change: SensorChangeKind;
}

/** The selected sensor together with the selected emitter: what the link inspector shows. */
export interface SelectedPair {
  readonly sensor: Readonly<PlacedSensor>;
  readonly emitter: Emitter;
  /**
   * The pair's entry in `GameState.detections` (in band, link budget, detected);
   * null when the stored detections do not cover the pair.
   */
  readonly detection: PairDetection | null;
}

/** Event name -> payload. */
export interface GameStateEvents {
  /** A sensor was placed. */
  sensorAdded: Readonly<PlacedSensor>;
  /** A sensor was removed. If it was the selected one, 'selectionChanged' (null) follows. */
  sensorRemoved: Readonly<PlacedSensor>;
  /** A placed sensor moved or was rotated. */
  sensorChanged: SensorChange;
  /** Id of the selected sensor, or null. */
  selectionChanged: string | null;
  /** Sensor type id armed for placement, or null. */
  armedTypeChanged: string | null;
  overlayModeChanged: OverlayMode;
  targetHeightChanged: number;
  /** Id of the threat profile the coverage heatmap is computed for. */
  threatProfileChanged: string;
  /** The log-normal shadowing term was switched on (true) or off. */
  shadowingChanged: boolean;
  /** The scenario emitters were resolved again (new terrain). 'detectionsChanged' always follows. */
  emittersChanged: readonly Emitter[];
  /** A new detection state was stored (after any change of sensors, emitters, terrain or shadowing). */
  detectionsChanged: DetectionState;
  /** The ground-truth (reveal all emitters) toggle was switched on (true) or off. */
  groundTruthChanged: boolean;
  /** Id of the selected emitter, or null. */
  emitterSelectionChanged: string | null;
  /** Placement was locked (true: the mission is running) or unlocked. */
  placementLockChanged: boolean;
  /** Automatic detection (emitters appear when Pd > 0.5) was switched on or off. */
  autoDetectChanged: boolean;
}

export type GameStateEventName = keyof GameStateEvents;

export interface GameStateOptions {
  /** The sensor catalogue (`GameData.sensors`). */
  readonly sensorTypes: readonly SensorType[];
  /** `Scenario.maxSensors`. */
  readonly maxSensors: number;
  readonly mapWidthM: number;
  readonly mapHeightM: number;
  /** The threat catalogue (`GameData.threats`). Default: none (no threat profile). */
  readonly threatTypes?: readonly ThreatType[];
  /**
   * `Scenario.defaultThreatId`: the threat profile chosen at the start. Default (and
   * for an id that is not in the catalogue): the first threat.
   */
  readonly defaultThreatId?: string;
  /** Kit budget. Default: none (placement is limited by `maxSensors` only). */
  readonly budget?: SensorBudget;
  /**
   * Where a sensor may be placed or moved by hand (for example: only on the friendly
   * side of the FLOT). Default: anywhere on the map.
   */
  readonly placementFilter?: (xM: number, yM: number) => boolean;
}

/** The point budget that limits what the player can field. */
export interface SensorBudget {
  readonly points: number;
  /** Cost of a sensor of a type, without mast. */
  costOf(typeId: string): number;
  readonly mastCostPoints: number;
  /** Antenna height a mast kit adds (m). */
  readonly mastExtensionM: number;
}

/** Normalises an angle to [0, 360). Non-finite input gives 0. */
export function normalizeAzimuthDeg(azimuthDeg: number): number {
  if (!Number.isFinite(azimuthDeg)) return 0;
  const wrappedDeg = azimuthDeg % 360;
  const positiveDeg = wrappedDeg < 0 ? wrappedDeg + 360 : wrappedDeg;
  // -1e-15 % 360 + 360 rounds to exactly 360; +0 instead of -0.
  return positiveDeg >= 360 || positiveDeg === 0 ? 0 : positiveDeg;
}

function clamp(value: number, minValue: number, maxValue: number): number {
  if (!(value > minValue)) return minValue; // also catches NaN
  return value > maxValue ? maxValue : value;
}

/** Number n of a sensor id "Sn". */
function sensorNumber(id: string): number {
  return Number(id.slice(1));
}

type EmitterMap = { [K in GameStateEventName]: EventEmitter<GameStateEvents[K]> };

export class GameState {
  readonly maxSensors: number;

  /** The threat catalogue, in file order. */
  readonly threatTypes: readonly ThreatType[];

  private readonly sensorTypesById = new Map<string, SensorType>();
  /** Sorted by sensor number (S1, S2, ...). */
  private placed: PlacedSensor[] = [];
  private selectedId: string | null = null;
  private armedType: string | null = null;
  private overlay: OverlayMode = 'none';
  private targetHeight = DEFAULT_TARGET_HEIGHT_M;
  private chosenThreat: ThreatType | null;
  private shadowing = false;
  private scenarioEmitters: readonly Emitter[] = [];
  /** Before the first evaluation: no pairs, no emitters. */
  private detectionState: DetectionState = { pairs: [], emitters: [] };
  private groundTruth = false;
  private selectedEmitterIdValue: string | null = null;
  private readonly budget: SensorBudget | null;
  private readonly placementFilter: ((xM: number, yM: number) => boolean) | null;
  private locked = false;
  private autoDetect = true;
  private mapWidth: number;
  private mapHeight: number;

  private readonly events: EmitterMap = {
    sensorAdded: new EventEmitter(),
    sensorRemoved: new EventEmitter(),
    sensorChanged: new EventEmitter(),
    selectionChanged: new EventEmitter(),
    armedTypeChanged: new EventEmitter(),
    overlayModeChanged: new EventEmitter(),
    targetHeightChanged: new EventEmitter(),
    threatProfileChanged: new EventEmitter(),
    shadowingChanged: new EventEmitter(),
    emittersChanged: new EventEmitter(),
    detectionsChanged: new EventEmitter(),
    groundTruthChanged: new EventEmitter(),
    emitterSelectionChanged: new EventEmitter(),
    placementLockChanged: new EventEmitter(),
    autoDetectChanged: new EventEmitter(),
  };
  private readonly anyChange = new EventEmitter<GameStateEventName>();

  constructor(options: GameStateOptions) {
    for (const sensorType of options.sensorTypes) this.sensorTypesById.set(sensorType.id, sensorType);
    this.maxSensors = Math.max(0, Math.floor(options.maxSensors));
    this.budget = options.budget ?? null;
    this.placementFilter = options.placementFilter ?? null;
    this.mapWidth = options.mapWidthM;
    this.mapHeight = options.mapHeightM;
    this.threatTypes = options.threatTypes ?? [];
    this.chosenThreat =
      this.threatTypes.find((threat) => threat.id === options.defaultThreatId) ?? this.threatTypes[0] ?? null;
  }

  // -------------------------------------------------------------------------
  // Subscriptions
  // -------------------------------------------------------------------------

  /** Subscribes to one kind of change. Returns the unsubscribe function. */
  on<K extends GameStateEventName>(event: K, listener: (payload: GameStateEvents[K]) => void): Unsubscribe {
    return this.events[event].on(listener);
  }

  /** Subscribes to every change; the listener gets the event name. Runs after the event's own listeners. */
  onAnyChange(listener: (event: GameStateEventName) => void): Unsubscribe {
    return this.anyChange.on(listener);
  }

  // -------------------------------------------------------------------------
  // Read access
  // -------------------------------------------------------------------------

  /** The sensor types that can be placed, in catalogue order. */
  get sensorTypes(): readonly SensorType[] {
    return [...this.sensorTypesById.values()];
  }

  /** Cost in points of a sensor type without mast (0 without a budget). */
  costOf(typeId: string): number {
    return this.budget === null ? 0 : this.budget.costOf(typeId);
  }

  /** The placed sensors, ordered S1, S2, ... The array and its objects are live: do not mutate them. */
  get sensors(): readonly Readonly<PlacedSensor>[] {
    return this.placed;
  }

  get sensorCount(): number {
    return this.placed.length;
  }

  /** True when another sensor can be placed (count limit and placement lock; see `canAfford` for the budget). */
  get canAddSensor(): boolean {
    return !this.locked && this.placed.length < this.maxSensors;
  }

  /** Budget in points, or null when there is none. */
  get budgetPoints(): number | null {
    return this.budget === null ? null : this.budget.points;
  }

  /** Points spent on the placed sensors and their masts (0 without a budget). */
  get spentPoints(): number {
    if (this.budget === null) return 0;
    let spent = 0;
    for (const sensor of this.placed) {
      spent += this.budget.costOf(sensor.typeId) + (this.hasMast(sensor) ? this.budget.mastCostPoints : 0);
    }
    return spent;
  }

  /** Points left (Infinity without a budget). */
  get remainingPoints(): number {
    return this.budget === null ? Infinity : this.budget.points - this.spentPoints;
  }

  /** True when one more sensor of the type fits the budget. */
  canAfford(typeId: string): boolean {
    return this.budget === null || this.budget.costOf(typeId) <= this.remainingPoints;
  }

  /** True when a sensor may be placed or moved by hand to (xM, yM) (see `placementFilter`). */
  canPlaceAt(xM: number, yM: number): boolean {
    return this.placementFilter === null || this.placementFilter(xM, yM);
  }

  hasMast(sensor: Readonly<PlacedSensor>): boolean {
    return (sensor.mastExtensionM ?? 0) > 0;
  }

  /** True while placement is locked: sensors cannot be added, moved by hand, removed or re-equipped. */
  get placementLocked(): boolean {
    return this.locked;
  }

  /** True while emitters appear automatically when a sensor's Pd exceeds 0.5 (sandbox behaviour). */
  get autoDetectEnabled(): boolean {
    return this.autoDetect;
  }

  get selectedSensorId(): string | null {
    return this.selectedId;
  }

  get selectedSensor(): Readonly<PlacedSensor> | null {
    return this.selectedId === null ? null : (this.getSensor(this.selectedId) ?? null);
  }

  /** Sensor type id armed for placement, or null. */
  get armedTypeId(): string | null {
    return this.armedType;
  }

  get overlayMode(): OverlayMode {
    return this.overlay;
  }

  /** Viewshed target height above ground (m). */
  get targetHeightM(): number {
    return this.targetHeight;
  }

  /** Id of the chosen threat profile; null only when the catalogue is empty. */
  get threatProfileId(): string | null {
    return this.chosenThreat === null ? null : this.chosenThreat.id;
  }

  /** The chosen threat profile (what the coverage heatmap is computed for); null only when the catalogue is empty. */
  get threatProfile(): ThreatType | null {
    return this.chosenThreat;
  }

  /** True when the deterministic log-normal shadowing term is applied to links. Default false. */
  get shadowingEnabled(): boolean {
    return this.shadowing;
  }

  /**
   * The scenario emitters resolved against the current terrain, in scenario order:
   * GROUND TRUTH, including the ones the player has not found. Views show
   * `visibleEmitters` instead.
   */
  get emitters(): readonly Emitter[] {
    return this.scenarioEmitters;
  }

  /** The latest detection state (every sensor / emitter pair and a summary per emitter). */
  get detections(): DetectionState {
    return this.detectionState;
  }

  /** True while the debug toggle "reveal all emitters" is on. Default false. */
  get groundTruthEnabled(): boolean {
    return this.groundTruth;
  }

  /** The emitters a view may show: the detected ones, or all of them while ground truth is on. */
  get visibleEmitters(): readonly Emitter[] {
    return this.scenarioEmitters.filter((emitter) => this.isEmitterVisible(emitter.id));
  }

  /** Number of emitters at least one sensor detects. */
  get detectedEmitterCount(): number {
    let count = 0;
    for (const emitter of this.scenarioEmitters) {
      if (this.emitterDetection(emitter.id)?.detected === true) count += 1;
    }
    return count;
  }

  get selectedEmitterId(): string | null {
    return this.selectedEmitterIdValue;
  }

  get selectedEmitter(): Emitter | null {
    return this.selectedEmitterIdValue === null ? null : (this.getEmitter(this.selectedEmitterIdValue) ?? null);
  }

  /**
   * The current sensor / emitter pair: the selected sensor, the selected emitter
   * and their detection entry. null unless both a sensor and an emitter are selected.
   */
  get selectedPair(): SelectedPair | null {
    const sensor = this.selectedSensor;
    const emitter = this.selectedEmitter;
    if (sensor === null || emitter === null) return null;
    return { sensor, emitter, detection: this.pairDetection(sensor.id, emitter.id) ?? null };
  }

  get mapWidthM(): number {
    return this.mapWidth;
  }

  get mapHeightM(): number {
    return this.mapHeight;
  }

  getSensor(id: string): Readonly<PlacedSensor> | undefined {
    return this.placed.find((sensor) => sensor.id === id);
  }

  getEmitter(id: string): Emitter | undefined {
    return this.scenarioEmitters.find((emitter) => emitter.id === id);
  }

  /** The per-emitter summary of the stored detections, or undefined when they do not cover the emitter. */
  emitterDetection(emitterId: string): EmitterDetection | undefined {
    return this.detectionState.emitters.find((entry) => entry.emitterId === emitterId);
  }

  /** The stored detection entry of a sensor / emitter pair, or undefined. */
  pairDetection(sensorId: string, emitterId: string): PairDetection | undefined {
    return this.detectionState.pairs.find((pair) => pair.sensorId === sensorId && pair.emitterId === emitterId);
  }

  /**
   * True when a view may show the emitter: it exists and either a sensor detects it
   * or ground truth is on. Everything else about a hidden emitter stays out of the UI.
   */
  isEmitterVisible(emitterId: string): boolean {
    if (this.getEmitter(emitterId) === undefined) return false;
    return this.groundTruth || (this.autoDetect && this.emitterDetection(emitterId)?.detected === true);
  }

  /** Catalogue entry of a sensor type id. */
  getSensorType(typeId: string): SensorType | undefined {
    return this.sensorTypesById.get(typeId);
  }

  /** Catalogue entry of a placed sensor's type. Throws for an id that is not placed. */
  sensorTypeOf(sensorId: string): SensorType {
    const sensor = this.getSensor(sensorId);
    const sensorType = sensor === undefined ? undefined : this.sensorTypesById.get(sensor.typeId);
    if (sensorType === undefined) throw new Error(`GameState: no placed sensor "${sensorId}"`);
    return sensorType;
  }

  // -------------------------------------------------------------------------
  // Sensors
  // -------------------------------------------------------------------------

  /**
   * Places a sensor of type `typeId` at (xM, yM), clamped to the map. The id is
   * "S<n>" with the lowest free n. Returns the new sensor, or null when the
   * maximum is reached or the type is unknown (nothing changes). Does not change
   * the selection.
   */
  addSensor(typeId: string, xM: number, yM: number, azimuthDeg = 0): Readonly<PlacedSensor> | null {
    if (!this.canAddSensor || !this.sensorTypesById.has(typeId) || !this.canAfford(typeId)) return null;
    if (!this.canPlaceAt(this.clampXM(xM), this.clampYM(yM))) return null;
    let number = 1;
    while (this.placed.some((sensor) => sensorNumber(sensor.id) === number)) number += 1;
    const sensor: PlacedSensor = {
      id: `S${number}`,
      typeId,
      xM: this.clampXM(xM),
      yM: this.clampYM(yM),
      azimuthDeg: normalizeAzimuthDeg(azimuthDeg),
    };
    this.placed.push(sensor);
    this.placed.sort((a, b) => sensorNumber(a.id) - sensorNumber(b.id));
    this.emit('sensorAdded', sensor);
    // Nothing more can be placed: an armed type would be a dead end.
    if (!this.canAddSensor) this.disarmPlacement();
    return sensor;
  }

  /**
   * Places a sensor of the armed type at (xM, yM), selects it and disarms.
   * Returns null (and changes nothing) when no type is armed or the maximum is reached.
   */
  placeArmedSensor(xM: number, yM: number): Readonly<PlacedSensor> | null {
    if (this.armedType === null) return null;
    const sensor = this.addSensor(this.armedType, xM, yM);
    if (sensor === null) return null;
    this.disarmPlacement();
    this.selectSensor(sensor.id);
    return sensor;
  }

  /** Moves a sensor to (xM, yM), clamped to the map. Returns false for an unknown id. */
  moveSensor(id: string, xM: number, yM: number): boolean {
    if (this.locked || !this.canPlaceAt(this.clampXM(xM), this.clampYM(yM))) return false;
    return this.relocateSensor(id, xM, yM);
  }

  /** Moves a sensor regardless of the placement lock (a team relocating during the mission). */
  relocateSensor(id: string, xM: number, yM: number): boolean {
    const sensor = this.findMutable(id);
    if (sensor === undefined) return false;
    const clampedXM = this.clampXM(xM);
    const clampedYM = this.clampYM(yM);
    if (clampedXM === sensor.xM && clampedYM === sensor.yM) return true;
    sensor.xM = clampedXM;
    sensor.yM = clampedYM;
    this.emit('sensorChanged', { sensor, change: 'move' });
    return true;
  }

  /** Sets a sensor's boresight azimuth, normalised to [0, 360). Returns false for an unknown id. */
  rotateSensor(id: string, azimuthDeg: number): boolean {
    const sensor = this.findMutable(id);
    if (sensor === undefined) return false;
    const normalizedDeg = normalizeAzimuthDeg(azimuthDeg);
    if (normalizedDeg === sensor.azimuthDeg) return true;
    sensor.azimuthDeg = normalizedDeg;
    this.emit('sensorChanged', { sensor, change: 'rotate' });
    return true;
  }

  /** Removes a sensor; clears the selection if it was selected. Returns false for an unknown id. */
  removeSensor(id: string, force = false): boolean {
    if (this.locked && !force) return false;
    const index = this.placed.findIndex((sensor) => sensor.id === id);
    if (index < 0) return false;
    const [removed] = this.placed.splice(index, 1);
    const wasSelected = this.selectedId === id;
    if (wasSelected) this.selectedId = null;
    this.emit('sensorRemoved', removed);
    if (wasSelected) this.emit('selectionChanged', null);
    return true;
  }

  /**
   * Adds or removes the mast kit of a sensor. Returns false (unchanged) for an unknown
   * id, without a budget definition, while placement is locked, or when it does not fit the budget.
   */
  setMast(id: string, hasMast: boolean): boolean {
    const sensor = this.findMutable(id);
    if (sensor === undefined || this.budget === null || this.locked) return false;
    if (this.hasMast(sensor) === hasMast) return true;
    if (hasMast && this.budget.mastCostPoints > this.remainingPoints) return false;
    sensor.mastExtensionM = hasMast ? this.budget.mastExtensionM : 0;
    this.emit('sensorChanged', { sensor, change: 'kit' });
    return true;
  }

  /** Locks or unlocks placement (locked while the mission runs). Disarms any armed type when locking. */
  setPlacementLocked(locked: boolean): void {
    if (locked === this.locked) return;
    if (locked) this.disarmPlacement();
    this.locked = locked;
    this.emit('placementLockChanged', locked);
  }

  /** Switches automatic detection on or off. Off: emitters show only with the ground-truth toggle. */
  setAutoDetectEnabled(enabled: boolean): void {
    if (enabled === this.autoDetect) return;
    this.autoDetect = enabled;
    const dropped = this.dropHiddenEmitterSelection();
    this.emit('autoDetectChanged', enabled);
    if (dropped) this.emit('emitterSelectionChanged', null);
  }

  /** Selects a placed sensor, or clears the selection with null. Returns false for an unknown id. */
  selectSensor(id: string | null): boolean {
    if (id !== null && this.getSensor(id) === undefined) return false;
    if (id === this.selectedId) return true;
    this.selectedId = id;
    this.emit('selectionChanged', id);
    return true;
  }

  // -------------------------------------------------------------------------
  // Placement mode
  // -------------------------------------------------------------------------

  /** Arms a sensor type for placement. Returns false (unchanged) for an unknown type or at the maximum. */
  armPlacement(typeId: string): boolean {
    if (!this.sensorTypesById.has(typeId) || !this.canAddSensor || !this.canAfford(typeId)) return false;
    if (this.armedType === typeId) return true;
    this.armedType = typeId;
    this.emit('armedTypeChanged', typeId);
    return true;
  }

  disarmPlacement(): void {
    if (this.armedType === null) return;
    this.armedType = null;
    this.emit('armedTypeChanged', null);
  }

  /** Arms `typeId`, or disarms when it is already the armed type. */
  toggleArmed(typeId: string): void {
    if (this.armedType === typeId) this.disarmPlacement();
    else this.armPlacement(typeId);
  }

  // -------------------------------------------------------------------------
  // Overlay settings
  // -------------------------------------------------------------------------

  setOverlayMode(mode: OverlayMode): void {
    if (mode === this.overlay) return;
    this.overlay = mode;
    this.emit('overlayModeChanged', mode);
  }

  /** Sets the viewshed target height, clamped to [0, 500] m. Non-finite values are ignored. */
  setTargetHeightM(heightM: number): void {
    if (!Number.isFinite(heightM)) return;
    const clampedM = clamp(heightM, MIN_TARGET_HEIGHT_M, MAX_TARGET_HEIGHT_M);
    if (clampedM === this.targetHeight) return;
    this.targetHeight = clampedM;
    this.emit('targetHeightChanged', clampedM);
  }

  // -------------------------------------------------------------------------
  // Threat profile and propagation settings
  // -------------------------------------------------------------------------

  /** Chooses the threat profile by id. Returns false (unchanged) for an id that is not in the catalogue. */
  setThreatProfile(threatId: string): boolean {
    const threat = this.threatTypes.find((candidate) => candidate.id === threatId);
    if (threat === undefined) return false;
    if (threat === this.chosenThreat) return true;
    this.chosenThreat = threat;
    this.emit('threatProfileChanged', threat.id);
    return true;
  }

  setShadowingEnabled(enabled: boolean): void {
    if (enabled === this.shadowing) return;
    this.shadowing = enabled;
    this.emit('shadowingChanged', enabled);
  }

  // -------------------------------------------------------------------------
  // Emitters and detections
  // -------------------------------------------------------------------------

  /**
   * Replaces the emitters together with the detection state evaluated for them (one
   * step, so no listener sees new emitters with old detections). Emits
   * 'emittersChanged', then 'detectionsChanged', then 'emitterSelectionChanged'
   * (null) when the selected emitter is gone or hidden now.
   */
  setEmitters(emitters: readonly Emitter[], detections: DetectionState): void {
    this.scenarioEmitters = [...emitters];
    this.detectionState = detections;
    const deselected = this.dropHiddenEmitterSelection();
    this.emit('emittersChanged', this.scenarioEmitters);
    this.emit('detectionsChanged', detections);
    if (deselected) this.emit('emitterSelectionChanged', null);
  }

  /**
   * Stores a new detection state for the current sensors and emitters. Always emits
   * 'detectionsChanged' (the controller only evaluates when an input changed), then
   * 'emitterSelectionChanged' (null) when the selected emitter is hidden now.
   */
  setDetections(detections: DetectionState): void {
    this.detectionState = detections;
    const deselected = this.dropHiddenEmitterSelection();
    this.emit('detectionsChanged', detections);
    if (deselected) this.emit('emitterSelectionChanged', null);
  }

  /** Switches the ground-truth toggle. Switching it off deselects an emitter no sensor detects. */
  setGroundTruthEnabled(enabled: boolean): void {
    if (enabled === this.groundTruth) return;
    this.groundTruth = enabled;
    const deselected = this.dropHiddenEmitterSelection();
    this.emit('groundTruthChanged', enabled);
    if (deselected) this.emit('emitterSelectionChanged', null);
  }

  /**
   * Selects a visible emitter, or clears the emitter selection with null. Returns
   * false (unchanged) for an unknown id and for an emitter that is hidden.
   */
  selectEmitter(id: string | null): boolean {
    if (id !== null && !this.isEmitterVisible(id)) return false;
    if (id === this.selectedEmitterIdValue) return true;
    this.selectedEmitterIdValue = id;
    this.emit('emitterSelectionChanged', id);
    return true;
  }

  /**
   * Chooses an emitter for the link inspector: selects it and, when no sensor is
   * selected at that moment, also selects the emitter's best sensor
   * (`EmitterDetection.bestSensorId`), so that `selectedPair` exists at once. A
   * selected sensor is kept: the pair is then that sensor with the new emitter.
   * Returns false (unchanged) for an unknown or hidden emitter.
   */
  inspectEmitter(emitterId: string): boolean {
    if (!this.isEmitterVisible(emitterId)) return false;
    if (this.selectedId === null) {
      const bestSensorId = this.emitterDetection(emitterId)?.bestSensorId ?? null;
      if (bestSensorId !== null) this.selectSensor(bestSensorId);
    }
    return this.selectEmitter(emitterId);
  }

  /**
   * Selects both ends of a link (a clicked link line), which makes them the
   * `selectedPair`. Returns false (unchanged) for an unknown sensor and for an
   * unknown or hidden emitter.
   */
  inspectPair(sensorId: string, emitterId: string): boolean {
    if (this.getSensor(sensorId) === undefined || !this.isEmitterVisible(emitterId)) return false;
    this.selectSensor(sensorId);
    return this.selectEmitter(emitterId);
  }

  // -------------------------------------------------------------------------
  // Map
  // -------------------------------------------------------------------------

  /**
   * Call when the terrain is replaced. Sensor positions are metres and stay valid;
   * a sensor outside a smaller map is moved to its edge ('sensorChanged').
   */
  setMapSize(mapWidthM: number, mapHeightM: number): void {
    this.mapWidth = mapWidthM;
    this.mapHeight = mapHeightM;
    for (const sensor of [...this.placed]) this.moveSensor(sensor.id, sensor.xM, sensor.yM);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private clampXM(xM: number): number {
    return clamp(xM, 0, this.mapWidth);
  }

  private clampYM(yM: number): number {
    return clamp(yM, 0, this.mapHeight);
  }

  /** Clears the emitter selection when that emitter is not visible. Returns true when it did. */
  private dropHiddenEmitterSelection(): boolean {
    const selectedId = this.selectedEmitterIdValue;
    if (selectedId === null || this.isEmitterVisible(selectedId)) return false;
    this.selectedEmitterIdValue = null;
    return true;
  }

  private findMutable(id: string): PlacedSensor | undefined {
    return this.placed.find((sensor) => sensor.id === id);
  }

  private emit<K extends GameStateEventName>(event: K, payload: GameStateEvents[K]): void {
    this.events[event].emit(payload);
    this.anyChange.emit(event);
  }
}
