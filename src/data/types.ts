/**
 * Shared type contract for the EW tactical prototype.
 *
 * Pure data only: nothing in this file may touch the DOM, PixiJS or the worker
 * global scope, so it can be imported from the main thread, the sim worker and
 * unit tests alike.
 *
 * Conventions used across the whole code base
 * -------------------------------------------
 * Units     Every numeric name carries its unit: Dbm, Dbi, Db, Mhz, Hz, M (metres),
 *           Km, Deg, Ms. Ratios, counts and indices are unit-less.
 * World     Local metres on a flat grid (no lat/lon). Origin = north-west (top-left)
 *           corner of the map, +x = east (increasing column), +y = south (increasing row).
 * Rasters   Row-major typed arrays, index = row * widthCells + col. Cell (col,row)
 *           covers [col*cellSizeM, (col+1)*cellSizeM) x [row*cellSizeM, (row+1)*cellSizeM)
 *           and its sample value sits at the cell centre.
 * Bearings  Degrees clockwise from north (north = -y = up on the map), in [0, 360).
 * Heights   "ElevM" = metres above the map datum; "HeightM" = metres above local ground.
 */

// ---------------------------------------------------------------------------
// Map / terrain
// ---------------------------------------------------------------------------

/** Default map size from the spec: 512 x 512 cells at 30 m (about 15 x 15 km). */
export const MAP_WIDTH_CELLS = 512;
export const MAP_HEIGHT_CELLS = 512;
export const CELL_SIZE_M = 30;

/** Land-cover classes stored in `Terrain.landCover`. */
export const LandCover = {
  /** Open ground / grass. No vegetation loss. */
  Open: 0,
  /** Light woodland. Vegetation loss applies. */
  LightWoodland: 1,
  /** Dense forest. Vegetation loss applies. */
  DenseForest: 2,
  /** Water. Treated as open for propagation. */
  Water: 3,
  /** Built-up. Treated as open for propagation in this prototype; rendered distinctly. */
  BuiltUp: 4,
} as const;

export type LandCoverClass = (typeof LandCover)[keyof typeof LandCover];

export const LAND_COVER_COUNT = 5;

/** Human-readable names, indexed by land-cover class. */
export const LAND_COVER_NAMES: readonly string[] = [
  'open / grass',
  'light woodland',
  'dense forest',
  'water',
  'built-up',
];

/**
 * Procedural terrain. Rasters are typed arrays (never per-cell objects) so they
 * can be transferred to the sim worker.
 */
export interface Terrain {
  /** Seed the terrain was generated from (unsigned 32-bit integer). */
  readonly seed: number;
  readonly widthCells: number;
  readonly heightCells: number;
  readonly cellSizeM: number;
  /** Ground elevation above datum (m), row-major, length widthCells * heightCells. */
  readonly elevationM: Float32Array;
  /** Land-cover class per cell (`LandCover` values), row-major, same length. */
  readonly landCover: Uint8Array;
  readonly minElevationM: number;
  readonly maxElevationM: number;
  /** Large-scale landform the generator built (for example 'riverValley', 'coast'). */
  readonly archetype?: string;
  /** Land-cover character of the map (for example 'temperate', 'boreal'). */
  readonly biome?: string;
}

// ---------------------------------------------------------------------------
// Stations and antennas
// ---------------------------------------------------------------------------

/** Omnidirectional antenna: constant gain at every azimuth. */
export interface OmniAntennaSpec {
  readonly kind: 'omni';
  readonly gainDbi: number;
}

/**
 * Directional antenna with a cosine-power azimuth pattern.
 * G(theta) = gainDbi + 10 * n * log10(cos(theta)) for |theta| < 90 deg, where n is
 * chosen so that the half-power (-3 dB) full beamwidth equals `beamwidthDeg`; the
 * pattern is floored at gainDbi - frontToBackDb (side/back lobes). Elevation
 * pattern is out of scope.
 */
export interface DirectionalAntennaSpec {
  readonly kind: 'directional';
  /** Peak (boresight) gain. */
  readonly gainDbi: number;
  /** Full half-power beamwidth in azimuth. */
  readonly beamwidthDeg: number;
  /** Peak gain minus the side/back-lobe floor. */
  readonly frontToBackDb: number;
}

export type AntennaSpec = OmniAntennaSpec | DirectionalAntennaSpec;

/**
 * One end of a radio link. The same shape is used for the transmitter and the
 * receiver; role-specific fields are only read for the role the station plays in
 * a given `computeLink` call (and `computeLink` throws if a required one is missing).
 */
export interface Station {
  xM: number;
  yM: number;
  /** Antenna height above local ground (m). */
  antennaHeightM: number;
  antenna: AntennaSpec;
  /** Boresight azimuth for directional antennas (deg clockwise from north). Default 0. */
  azimuthDeg?: number;
  /** Transmitter output power (dBm). Required when the station is the TX end. */
  txPowerDbm?: number;
  /** Receiver noise figure (dB). Required when the station is the RX end. */
  noiseFigureDb?: number;
  /** SNR at which Pd = 0.5 (dB). Required when the station is the RX end. */
  snrReqDb?: number;
}

// ---------------------------------------------------------------------------
// Vegetation table (game-tuned, not authoritative)
// ---------------------------------------------------------------------------

export interface VegetationBand {
  readonly freqMinMhz: number;
  readonly freqMaxMhz: number;
  /** Specific attenuation for short vegetated paths (dB/m). */
  readonly gammaDbPerM: number;
  /** Maximum (saturated) excess attenuation (dB). */
  readonly aMaxDb: number;
}

export interface VegetationClassEntry {
  /** `LandCover.LightWoodland` (1) or `LandCover.DenseForest` (2). */
  readonly landCover: number;
  readonly name: string;
  /** Bands sorted by ascending frequency, non-overlapping. */
  readonly bands: readonly VegetationBand[];
}

export interface VegetationTable {
  /** Provenance note. The values are game-tuned, not authoritative. */
  readonly note: string;
  /** Canopy height: the ray is "in vegetation" when it is lower than this above ground (m). */
  readonly canopyHeightM: number;
  readonly classes: readonly VegetationClassEntry[];
}

// ---------------------------------------------------------------------------
// Path profile and link budget
// ---------------------------------------------------------------------------

/**
 * Terrain profile sampled along the straight TX -> RX line (struct of arrays).
 * Instances are reusable as scratch workspaces: `count` says how many leading
 * entries of each array are valid.
 *
 * The obstacle elevation that the ray has to clear at sample i is
 * `groundElevM[i] + bulgeM[i]` (terrain plus earth bulge, effective earth radius).
 */
export interface PathProfile {
  /** Number of valid samples (>= 2). The arrays may be longer than this. */
  count: number;
  /** Horizontal TX -> RX distance (m). */
  totalDistM: number;
  /** Sample spacing (m) = totalDistM / (count - 1); never more than one terrain cell. */
  stepM: number;
  /** TX antenna elevation above datum (m): ground at TX + antenna height. */
  txAntennaElevM: number;
  /** RX antenna elevation above datum (m): ground at RX + antenna height. */
  rxAntennaElevM: number;
  /** Horizontal distance of each sample from the TX (m). distM[0] = 0. */
  distM: Float64Array;
  /** Bilinear ground elevation at each sample (m above datum), without earth curvature. */
  groundElevM: Float64Array;
  /** Earth bulge at each sample for the full path (m): d1*d2 / (2*k*R). Zero at both ends. */
  bulgeM: Float64Array;
  /** Elevation of the straight TX -> RX ray at each sample (m above datum). */
  rayElevM: Float64Array;
  /** Land-cover class of the cell under each sample (nearest cell). */
  landCover: Uint8Array;
}

export interface LinkOptions {
  /** Receiver noise bandwidth, taken equal to the emitter's signal bandwidth (Hz). */
  bandwidthHz: number;
  /** Vegetation attenuation table. */
  vegetation: VegetationTable;
  /** Apply the deterministic log-normal shadowing term. */
  shadowingEnabled: boolean;
  /** Shadowing standard deviation (dB). Default 6. */
  shadowingSigmaDb?: number;
  /** L_misc: fixed miscellaneous losses (dB). Default 0. */
  miscLossDb?: number;
  /** Effective-earth-radius factor k. Default 4/3. */
  kFactor?: number;
  /** Maximum number of knife edges for the Deygout construction. Default 3. */
  maxDiffractionEdges?: number;
  /**
   * External (man-made) noise environment, ITU-R P.372. Default 'none': the noise
   * floor is thermal noise plus the receiver noise figure only.
   */
  externalNoise?: ExternalNoiseEnvironment;
  /**
   * Optional reusable profile buffers. Pass one in hot loops (coverage) to avoid
   * allocating per call; `computeLink` grows or replaces it if it is too small.
   */
  workspace?: PathProfile;
}

/**
 * External noise environment (ITU-R P.372 man-made noise curves):
 *  - 'none'        no external noise
 *  - 'rural'       Fa = 67.2 - 27.7 log10(f_MHz) dB
 *  - 'quietRural'  Fa = 53.6 - 28.6 log10(f_MHz) dB
 */
export type ExternalNoiseEnvironment = 'none' | 'rural' | 'quietRural';

/** One knife edge selected by the Deygout construction. */
export interface DiffractionEdge {
  /** 'main' = dominant edge of the full path; the others are the sub-path edges. */
  role: 'main' | 'txSide' | 'rxSide';
  /** Index of the profile sample acting as the edge. */
  sampleIndex: number;
  /** Horizontal distance of the edge from the TX (m). */
  distM: number;
  /** Ground elevation at the edge (m above datum), without earth bulge. */
  groundElevM: number;
  /** Edge height above the ray of its (sub-)path, earth bulge included (m). Negative = below the ray. */
  heightAboveRayM: number;
  /** Fresnel-Kirchhoff diffraction parameter of the edge. */
  v: number;
  /** Knife-edge loss J(v) of the edge (dB). */
  lossDb: number;
}

/**
 * Every term of the link budget, reported separately so the UI can show the full
 * breakdown:
 *
 *   prDbm = txPowerDbm + txGainDbi + rxGainDbi
 *           - fsplDb - diffractionDb - vegetationDb - shadowDb - miscLossDb
 *   snrDb = prDbm - noiseDbm
 */
export interface LinkResult {
  // --- geometry -----------------------------------------------------------
  freqMhz: number;
  /** Horizontal (ground) distance TX -> RX (m). */
  distM: number;
  /** 3-D distance between the antennas (m). Used for free-space loss. */
  slantDistM: number;
  /** Bearing from TX to RX (deg clockwise from north). */
  bearingTxToRxDeg: number;
  /** Bearing from RX to TX (deg clockwise from north). */
  bearingRxToTxDeg: number;

  // --- budget terms -------------------------------------------------------
  txPowerDbm: number;
  /** TX antenna gain toward the RX (dBi). */
  txGainDbi: number;
  /** RX antenna gain toward the TX (dBi). */
  rxGainDbi: number;
  /** Free-space path loss (dB). */
  fsplDb: number;
  /** Total terrain diffraction loss (dB), sum over `diffractionEdges`. */
  diffractionDb: number;
  /** Knife edges used by the Deygout construction (0 to 3). */
  diffractionEdges: DiffractionEdge[];
  /** Vegetation (foliage) loss (dB). */
  vegetationDb: number;
  /** Total path length inside vegetation (m) = vegLightDistM + vegDenseDistM. */
  vegDistM: number;
  /** Path length inside light woodland (m). */
  vegLightDistM: number;
  /** Path length inside dense forest (m). */
  vegDenseDistM: number;
  /** Shadowing as a signed loss (dB): positive = extra loss. 0 when disabled. */
  shadowDb: number;
  /** L_misc (dB). */
  miscLossDb: number;

  // --- results ------------------------------------------------------------
  /** Received power (dBm). */
  prDbm: number;
  /**
   * Receiver noise floor (dBm) = -174 + 10 log10(BW_Hz) + NF, or with an external
   * noise environment -174 + 10 log10(BW_Hz) + 10 log10(F_sys).
   */
  noiseDbm: number;
  /** External noise figure Fa (dB) at the link frequency. Present only when an environment other than 'none' is set. */
  externalNoiseFaDb?: number;
  bandwidthHz: number;
  snrDb: number;
  /** Receiver's required SNR (dB), the Pd = 0.5 point. */
  snrReqDb: number;
  /** Probability of detection, logistic in (snrDb - snrReqDb). */
  pd: number;

  // --- clearance ----------------------------------------------------------
  /** Radio line of sight: true when minFresnelRatio >= 0.6 (below 0.6 means obstructed). */
  losClear: boolean;
  /** Geometric line of sight: the straight ray clears terrain + earth bulge everywhere. */
  geometricLos: boolean;
  /**
   * Minimum over the path of (ray clearance above terrain + bulge) / (first Fresnel
   * zone radius). Negative when the ray is blocked. +Infinity for degenerate
   * (shorter than one sample step) paths.
   */
  minFresnelRatio: number;
  /** Distance from the TX at which the minimum ratio occurs (m). */
  minFresnelDistM: number;
}

// ---------------------------------------------------------------------------
// Catalogue data loaded from public/data/*.json (all systems are fictional)
// ---------------------------------------------------------------------------

/** Frequency-hopping parameters. Metadata only in this prototype. */
export interface HoppingSpec {
  readonly channels: number;
  readonly dwellMs: number;
}

/** A fictional enemy emitter type (`threats.json`). */
export interface ThreatType {
  readonly id: string;
  readonly description: string;
  readonly freqMinMhz: number;
  readonly freqMaxMhz: number;
  /** Frequency used for link and coverage calculations (MHz). */
  readonly nominalFreqMhz: number;
  readonly txPowerDbm: number;
  readonly antennaGainDbi: number;
  /** Antenna height above ground (m). */
  readonly antennaHeightM: number;
  readonly airborne: boolean;
  /** Occupied signal bandwidth (Hz). */
  readonly bandwidthHz: number;
  /** null = fixed frequency. */
  readonly hopping: HoppingSpec | null;
}

/** A player sensor type (`sensors.json`). */
export interface SensorType {
  readonly id: string;
  readonly description: string;
  readonly freqMinMhz: number;
  readonly freqMaxMhz: number;
  readonly antenna: AntennaSpec;
  readonly noiseFigureDb: number;
  /** SNR at which Pd = 0.5 (dB). */
  readonly snrReqDb: number;
  /** Mast height above ground (m). */
  readonly antennaHeightM: number;
  /** True when the player can rotate the antenna boresight. */
  readonly rotatable: boolean;
}

/**
 * How a scenario emitter's nominal position is adjusted to the generated terrain:
 *  - 'none'        use the nominal position as is (e.g. airborne emitters)
 *  - 'land'        nearest cell that is not water
 *  - 'denseForest' nearest dense-forest cell
 *  - 'masked'      most terrain-sheltered land cell near the nominal position
 */
export type EmitterSnapRule = 'none' | 'land' | 'denseForest' | 'masked';

/**
 * When an emitter is on the air.
 *  - 'continuous': always.
 *  - 'intervals': alternating transmissions and silences with uniformly distributed
 *    lengths (a voice net: short transmissions, long silences; a datalink: the reverse).
 */
export type TransmitBehaviorSettings =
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

/** Per-emitter departures from its threat type, set in the scenario editor. */
export interface EmitterOverrides {
  /** Fixed operating frequency (MHz) instead of one drawn from the seed. Ignored for hoppers. */
  readonly freqMhz?: number;
  readonly txPowerDbm?: number;
  readonly behavior?: TransmitBehaviorSettings;
  /** Number of channels in the hop set (hoppers only). */
  readonly hopChannels?: number;
}

/** An emitter as authored in `scenario.json`. */
export interface ScenarioEmitter {
  readonly id: string;
  /** `ThreatType.id` */
  readonly threatId: string;
  readonly label: string;
  /** Nominal position (m). */
  readonly xM: number;
  readonly yM: number;
  /** Operating frequency (MHz). Defaults to the threat type's nominal frequency. */
  readonly freqMhz?: number;
  readonly snap: EmitterSnapRule;
  /** Departures from the threat type for the mission simulation. */
  readonly overrides?: EmitterOverrides;
}

/** A point in world metres. */
export interface MapPoint {
  readonly xM: number;
  readonly yM: number;
}

/** The forward line of own troops at one moment of the mission. */
export interface FlotKeyframe {
  /** Mission time (s). */
  readonly timeS: number;
  /** The line, vertex by vertex. Every keyframe has the same number of vertices. */
  readonly line: readonly MapPoint[];
}

export interface PhaseLine {
  readonly name: string;
  readonly line: readonly MapPoint[];
}

/**
 * The friendly manoeuvre the EW teams support (fictional, high level): a unit
 * advancing along an axis to an objective, with the forward line of own troops
 * (FLOT) moving between keyframes as the mission clock runs.
 */
export interface OperationSettings {
  readonly name: string;
  /** Fictional unit designation, e.g. "2nd Battalion". */
  readonly unitName: string;
  /** Echelon of the manoeuvre unit: battalion or brigade. */
  readonly echelon: 'BN' | 'BDE';
  /** One or two sentences for the brief. */
  readonly summary: string;
  /** Any point on the friendly side of the FLOT (tells the two sides apart). */
  readonly friendlyReference: MapPoint;
  /** At least one keyframe, in ascending time. */
  readonly flot: readonly FlotKeyframe[];
  /** Axis of advance from the line of departure to the objective (at least two points). */
  readonly axis: readonly MapPoint[];
  readonly objective: MapPoint & { readonly name: string };
  readonly phaseLines: readonly PhaseLine[];
  /**
   * A fix on an emitter supports the manoeuvre when it is nominated before the FLOT
   * comes within this distance of the emitter (m).
   */
  readonly supportDistanceM: number;
}

/** How fast a team's exposure meter rises and what crossing the threshold costs. */
export interface ExposureSettings {
  /** Rise per minute while a team is set up and receiving, with no line of sight to any enemy position. */
  readonly baseRatePerMin: number;
  /** Extra rate factor at full line of sight: rate = base * (1 + losFactor * share of enemy positions in sight). */
  readonly losFactor: number;
  /** Jump each time the team transmits (sends a cue or a report). */
  readonly transmitJump: number;
  /** Meter value at which the enemy reacts. */
  readonly threshold: number;
  /** What the reaction does to the team. */
  readonly penalty: 'relocate' | 'lost';
  /** Meter value after a forced relocation. */
  readonly afterRelocation: number;
  /** Extra rise per minute while a team is jamming (a jammer is the loudest thing on the air). Absent: 0.2. */
  readonly jamRatePerMin?: number;
}

/** An enemy direction-finding site. */
export interface EnemyDfSite {
  readonly id: string;
  readonly xM: number;
  readonly yM: number;
  /** Antenna height above ground (m). Absent: 10. */
  readonly antennaHeightM?: number;
  /**
   * `ScenarioEmitter.id` of the link the site reports over. While that link is
   * disrupted by jamming, or once its station is overrun, the site's bearings reach nobody.
   */
  readonly reportsVia?: string;
}

/**
 * The enemy's DF network (see src/game/enemyDf.ts). With this block the enemy finds
 * the player's teams by their transmissions; without it the exposure meter applies.
 * Everything but `sites` is optional and has a built-in default.
 */
export interface EnemyDfSettings {
  readonly sites: readonly EnemyDfSite[];
  readonly sigmaMinDeg?: number;
  readonly kDeg?: number;
  readonly snrReqDb?: number;
  readonly siteBiasSigmaDeg?: number;
  readonly freqMinMhz?: number;
  readonly freqMaxMhz?: number;
  readonly noiseFigureDb?: number;
  readonly antennaGainDbi?: number;
  readonly windowS?: number;
  readonly actionCepM?: number;
  readonly reactionDelayS?: number;
  readonly lethalRadiusM?: number;
  readonly jamBearingIntervalS?: number;
  readonly penalty?: 'relocate' | 'lost';
}

/** What the brief asks for on one enemy emitter. */
export type ObjectiveTask = 'locate' | 'degrade' | 'disrupt';

/** One line of the mission's task list. */
export interface MissionObjective {
  /** `ScenarioEmitter.id` of the target. */
  readonly emitterId: string;
  readonly task: ObjectiveTask;
  /** Points of a jamming objective. Absent: the threat card priority. Ignored for 'locate'. */
  readonly points?: number;
  /** Jamming objectives: total time the effect must be held (s). Absent: 120. */
  readonly durationS?: number;
  /** Jamming objectives: SNR of the target's link without jamming (dB). Absent: 40. */
  readonly linkSnrDb?: number;
  /** Jamming objectives: SNR the target's link needs (dB). Absent: 10. */
  readonly requiredSnrDb?: number;
  /** How the brief describes the target, e.g. "the MAGPIE-3 datalink nearest OBJ FALCON". */
  readonly description?: string;
}

/** Scoring rules of a mission. */
export interface ScoringSettings {
  /** A 95 % ellipse up to this area scores the full accuracy factor (km^2). */
  readonly tightEllipseKm2: number;
  /** Lowest accuracy factor of a fix that contains the truth, however large its ellipse. */
  readonly minAccuracyFactor: number;
  /** Time factor of a fix nominated after its support deadline. */
  readonly lateFactor: number;
  /** Points lost per enemy track identified as friendly or neutral. */
  readonly misidentificationPenalty: number;
  /** Points lost per team lost to the enemy. */
  readonly lostTeamPenalty: number;
  /** Points lost per forced relocation. */
  readonly forcedRelocationPenalty: number;
}

/** Scripted movement of a scenario emitter (a drone's loiter path). */
export interface EmitterPathSettings {
  readonly emitterId: string;
  readonly speedMps: number;
  readonly loop: boolean;
  readonly waypoints: readonly MapPoint[];
}

/** Settings of the mission game (phase 2). */
export interface MissionSettings {
  /** Points the player may spend on kit. */
  readonly budgetPoints: number;
  /** Most teams the player may field. */
  readonly maxTeams: number;
  /** Mission length in simulation time (s). */
  readonly missionLengthS: number;
  /** Time a team needs after moving before its receiver works (s). */
  readonly setupTimeS: number;
  /** External noise environment of the area (ITU-R P.372). */
  readonly externalNoise: ExternalNoiseEnvironment;
  /** Seed of the mission's random behaviour; null derives it from the terrain seed. */
  readonly seed: number | null;
  /** The supported manoeuvre. Absent: no FLOT, teams may go anywhere. */
  readonly operation?: OperationSettings;
  /** Mission text for the brief. */
  readonly briefing?: string;
  /** Exposure rules. Absent: built-in defaults. */
  readonly exposure?: ExposureSettings;
  /** Scoring rules. Absent: built-in defaults. */
  readonly scoring?: ScoringSettings;
  /** Chance (0..1) that an emitter relocates after a tight fix on it. Absent: 0.5. */
  readonly relocationChance?: number;
  /** Scripted emitter movement. */
  readonly paths?: readonly EmitterPathSettings[];
  /**
   * The task list: which emitters to locate and which to degrade or disrupt by jamming.
   * Absent: every enemy emitter is to be located and nothing is to be jammed.
   */
  readonly objectives?: readonly MissionObjective[];
  /** The enemy's direction finders. Absent: teams are found by the exposure meter instead. */
  readonly enemyDf?: EnemyDfSettings;
}

/** The landform and biome a scenario is laid out on. Absent parts follow the seed. */
export interface ScenarioTerrain {
  /** One of the landforms of src/terrain/landforms.ts, e.g. 'coast'. */
  readonly archetype?: string;
  /** One of the biomes of src/terrain/landforms.ts, e.g. 'boreal'. */
  readonly biome?: string;
}

export interface Scenario {
  /** The map the scenario was laid out on, beyond its seed. Absent: whatever the seed gives. */
  readonly terrain?: ScenarioTerrain;
  /** Schema version of scenario.json. Absent means version 1 (no mission block). */
  readonly version?: number;
  /** Mission game settings (schema version 2). Absent: defaults apply. */
  readonly mission?: MissionSettings;
  readonly name: string;
  readonly defaultSeed: number;
  readonly maxSensors: number;
  /** L_misc applied to every link (dB). */
  readonly miscLossDb: number;
  /**
   * `ThreatType.id` of the threat profile the coverage heatmap starts with.
   * Default: the first entry of threats.json.
   */
  readonly defaultThreatId?: string;
  readonly emitters: readonly ScenarioEmitter[];
}

export interface GameData {
  readonly threats: readonly ThreatType[];
  readonly sensors: readonly SensorType[];
  readonly vegetation: VegetationTable;
  readonly scenario: Scenario;
}

// ---------------------------------------------------------------------------
// Live game entities
// ---------------------------------------------------------------------------

/** A sensor the player has placed on the map. */
export interface PlacedSensor {
  readonly id: string;
  /** `SensorType.id` */
  readonly typeId: string;
  xM: number;
  yM: number;
  /** Boresight azimuth (deg clockwise from north). Only meaningful for directional sensors. */
  azimuthDeg: number;
  /** Extra antenna height from a mast kit (m). Absent or 0: the type's own mast only. */
  mastExtensionM?: number;
}

/** A scenario emitter resolved against the generated terrain (snap rule applied). */
export interface Emitter {
  readonly id: string;
  /** `ThreatType.id` */
  readonly threatId: string;
  readonly label: string;
  readonly xM: number;
  readonly yM: number;
  readonly freqMhz: number;
  /** Departures from the threat type for the mission simulation. */
  readonly overrides?: EmitterOverrides;
}
