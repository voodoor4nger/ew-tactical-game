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
 * Extending the store (detections, ground-truth toggle in later milestones): add
 * the field, a setter that compares and emits, and an entry in `GameStateEvents`.
 */
import type { PlacedSensor, SensorType, ThreatType } from '../data/types';
import { Emitter } from '../render/emitter';
import type { Unsubscribe } from '../render/emitter';

export type OverlayMode = 'none' | 'viewshed' | 'coverage';

export const DEFAULT_TARGET_HEIGHT_M = 2;
export const MIN_TARGET_HEIGHT_M = 0;
export const MAX_TARGET_HEIGHT_M = 500;

/** What changed on a sensor that stays placed. */
export type SensorChangeKind = 'move' | 'rotate';

export interface SensorChange {
  readonly sensor: Readonly<PlacedSensor>;
  readonly change: SensorChangeKind;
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

type EmitterMap = { [K in GameStateEventName]: Emitter<GameStateEvents[K]> };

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
  private mapWidth: number;
  private mapHeight: number;

  private readonly emitters: EmitterMap = {
    sensorAdded: new Emitter(),
    sensorRemoved: new Emitter(),
    sensorChanged: new Emitter(),
    selectionChanged: new Emitter(),
    armedTypeChanged: new Emitter(),
    overlayModeChanged: new Emitter(),
    targetHeightChanged: new Emitter(),
    threatProfileChanged: new Emitter(),
    shadowingChanged: new Emitter(),
  };
  private readonly anyChange = new Emitter<GameStateEventName>();

  constructor(options: GameStateOptions) {
    for (const sensorType of options.sensorTypes) this.sensorTypesById.set(sensorType.id, sensorType);
    this.maxSensors = Math.max(0, Math.floor(options.maxSensors));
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
    return this.emitters[event].on(listener);
  }

  /** Subscribes to every change; the listener gets the event name. Runs after the event's own listeners. */
  onAnyChange(listener: (event: GameStateEventName) => void): Unsubscribe {
    return this.anyChange.on(listener);
  }

  // -------------------------------------------------------------------------
  // Read access
  // -------------------------------------------------------------------------

  /** The placed sensors, ordered S1, S2, ... The array and its objects are live: do not mutate them. */
  get sensors(): readonly Readonly<PlacedSensor>[] {
    return this.placed;
  }

  get sensorCount(): number {
    return this.placed.length;
  }

  /** True when another sensor can be placed. */
  get canAddSensor(): boolean {
    return this.placed.length < this.maxSensors;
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

  get mapWidthM(): number {
    return this.mapWidth;
  }

  get mapHeightM(): number {
    return this.mapHeight;
  }

  getSensor(id: string): Readonly<PlacedSensor> | undefined {
    return this.placed.find((sensor) => sensor.id === id);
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
    if (!this.canAddSensor || !this.sensorTypesById.has(typeId)) return null;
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
  removeSensor(id: string): boolean {
    const index = this.placed.findIndex((sensor) => sensor.id === id);
    if (index < 0) return false;
    const [removed] = this.placed.splice(index, 1);
    const wasSelected = this.selectedId === id;
    if (wasSelected) this.selectedId = null;
    this.emit('sensorRemoved', removed);
    if (wasSelected) this.emit('selectionChanged', null);
    return true;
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
    if (!this.sensorTypesById.has(typeId) || !this.canAddSensor) return false;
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

  private findMutable(id: string): PlacedSensor | undefined {
    return this.placed.find((sensor) => sensor.id === id);
  }

  private emit<K extends GameStateEventName>(event: K, payload: GameStateEvents[K]): void {
    this.emitters[event].emit(payload);
    this.anyChange.emit(event);
  }
}
