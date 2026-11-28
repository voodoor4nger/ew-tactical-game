/**
 * Catalogue data: loading and validation.
 *
 * The catalogue (threat types, sensor types, the vegetation table and the
 * scenario) lives in public/data/*.json. It is fetched at run time and never
 * bundled. Every system described in it is fictional.
 *
 *   loadGameData      fetches the four files and validates them. `fetch` of
 *                     same-origin static files is the only I/O in this module.
 *   validateGameData  pure: checks shapes, types and sanity rules and returns a
 *                     typed, deeply frozen copy of the input. No DOM, so it also
 *                     runs in the sim worker and in unit tests.
 *
 * A validation error names the file and the field, for example
 *
 *   threats.json: [1].freqMinMhz (400) must be less than freqMaxMhz (300)
 *   scenario.json: emitters[2].threatId "OSPREY-9" does not match any id in threats.json (...)
 *
 * Paths are relative to the top level of the file. Validation stops at the first
 * problem; the files are checked in the order threats, sensors, vegetation,
 * scenario.
 */
import { CELL_SIZE_M, LAND_COVER_NAMES, LandCover, MAP_HEIGHT_CELLS, MAP_WIDTH_CELLS } from './types';
import type {
  AntennaSpec,
  DirectionalAntennaSpec,
  EmitterSnapRule,
  GameData,
  HoppingSpec,
  OmniAntennaSpec,
  Scenario,
  ScenarioEmitter,
  ScenarioTerrain,
  SensorType,
  ThreatType,
  VegetationBand,
  VegetationClassEntry,
  VegetationTable,
  MissionSettings,
} from './types';
import { TERRAIN_ARCHETYPES, TERRAIN_BIOMES } from '../terrain/landforms';
import {
  parseBriefing,
  parseChance,
  parseEmitterOverrides,
  parseEnemyDf,
  parseExposure,
  parseObjectives,
  parseOperation,
  parsePaths,
  parseScoring,
} from './missionSchema';

/** The parsed but unchecked contents of the four catalogue files. */
export interface RawGameData {
  /** Contents of threats.json. */
  threats: unknown;
  /** Contents of sensors.json. */
  sensors: unknown;
  /** Contents of vegetation.json. */
  vegetation: unknown;
  /** Contents of scenario.json. */
  scenario: unknown;
}

type CatalogueFile = 'threats.json' | 'sensors.json' | 'vegetation.json' | 'scenario.json';

const THREATS_FILE: CatalogueFile = 'threats.json';
const SENSORS_FILE: CatalogueFile = 'sensors.json';
const VEGETATION_FILE: CatalogueFile = 'vegetation.json';
const SCENARIO_FILE: CatalogueFile = 'scenario.json';

/** Directory of the catalogue files, relative to the app's base URL. */
const DATA_DIR = 'data/';

/** Scenario emitters must sit inside the default map (see ./types). */
const MAP_WIDTH_M = MAP_WIDTH_CELLS * CELL_SIZE_M;
const MAP_HEIGHT_M = MAP_HEIGHT_CELLS * CELL_SIZE_M;

/** Terrain seeds are unsigned 32-bit integers (see `Terrain.seed`). */
const MAX_SEED = 0xffffffff;

// ---------------------------------------------------------------------------
// Known fields per object. Anything else is rejected, so that a misspelt
// optional field (for example "freqMHz") cannot be silently ignored.
// ---------------------------------------------------------------------------

const THREAT_KEYS = [
  'id',
  'description',
  'freqMinMhz',
  'freqMaxMhz',
  'nominalFreqMhz',
  'txPowerDbm',
  'antennaGainDbi',
  'antennaHeightM',
  'airborne',
  'bandwidthHz',
  'hopping',
] as const satisfies readonly (keyof ThreatType)[];

const HOPPING_KEYS = ['channels', 'dwellMs'] as const satisfies readonly (keyof HoppingSpec)[];

const SENSOR_KEYS = [
  'id',
  'description',
  'freqMinMhz',
  'freqMaxMhz',
  'antenna',
  'noiseFigureDb',
  'snrReqDb',
  'antennaHeightM',
  'rotatable',
] as const satisfies readonly (keyof SensorType)[];

const OMNI_ANTENNA_KEYS = ['kind', 'gainDbi'] as const satisfies readonly (keyof OmniAntennaSpec)[];

const DIRECTIONAL_ANTENNA_KEYS = [
  'kind',
  'gainDbi',
  'beamwidthDeg',
  'frontToBackDb',
] as const satisfies readonly (keyof DirectionalAntennaSpec)[];

const VEGETATION_KEYS = [
  'note',
  'canopyHeightM',
  'classes',
] as const satisfies readonly (keyof VegetationTable)[];

const VEGETATION_CLASS_KEYS = [
  'landCover',
  'name',
  'bands',
] as const satisfies readonly (keyof VegetationClassEntry)[];

const VEGETATION_BAND_KEYS = [
  'freqMinMhz',
  'freqMaxMhz',
  'gammaDbPerM',
  'aMaxDb',
] as const satisfies readonly (keyof VegetationBand)[];

const MISSION_KEYS = ['budgetPoints', 'maxTeams', 'missionLengthS', 'setupTimeS', 'externalNoise', 'seed', 'operation', 'briefing', 'exposure', 'scoring', 'relocationChance', 'paths', 'objectives', 'enemyDf'] as const;

const SCENARIO_KEYS = [
  'version',
  'mission',
  'name',
  'defaultSeed',
  'maxSensors',
  'miscLossDb',
  'defaultThreatId',
  'emitters',
  'terrain',
] as const satisfies readonly (keyof Scenario)[];

const EMITTER_KEYS = [
  'id',
  'threatId',
  'label',
  'xM',
  'yM',
  'freqMhz',
  'snap',
  'overrides',
] as const satisfies readonly (keyof ScenarioEmitter)[];

/** Every snap rule; the Record type makes the compiler insist that none is missing. */
const SNAP_RULES: Readonly<Record<EmitterSnapRule, true>> = {
  none: true,
  land: true,
  denseForest: true,
  masked: true,
};

// ---------------------------------------------------------------------------
// Error reporting and field readers
// ---------------------------------------------------------------------------

/** Throws the validation error for the field at `path` ('' = the top level of the file). */
function fail(file: CatalogueFile, path: string, problem: string): never {
  throw new Error(path === '' ? `${file}: ${problem}` : `${file}: ${path} ${problem}`);
}

/** Renders a value for an error message. */
function show(value: unknown): string {
  if (typeof value === 'string') {
    return JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}...` : value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'an array';
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`;
}

function keyPath(parentPath: string, key: string): string {
  return parentPath === '' ? key : `${parentPath}.${key}`;
}

function indexPath(parentPath: string, index: number): string {
  return `${parentPath}[${index}]`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Throws "is missing" or "must be ..., got ..." for a value of the wrong type. */
function failType(file: CatalogueFile, path: string, value: unknown, expected: string): never {
  if (value === undefined) fail(file, path, `is missing (expected ${expected})`);
  fail(file, path, `must be ${expected}, got ${show(value)}`);
}

/** A JSON object that passed the shape check, with its location for error messages. */
interface ObjectNode {
  readonly file: CatalogueFile;
  readonly path: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

/** Checks that `value` is an object whose fields are all in `knownKeys`. */
function openObject(
  file: CatalogueFile,
  path: string,
  value: unknown,
  knownKeys: readonly string[],
): ObjectNode {
  if (!isPlainObject(value)) failType(file, path, value, 'an object');
  for (const key of Object.keys(value)) {
    if (!knownKeys.includes(key)) {
      fail(file, keyPath(path, key), `is not a known field (known fields: ${knownKeys.join(', ')})`);
    }
  }
  return { file, path, fields: value };
}

/** The value of an own field, or undefined when it is absent. */
function field(node: ObjectNode, key: string): unknown {
  return Object.hasOwn(node.fields, key) ? node.fields[key] : undefined;
}

function failField(node: ObjectNode, key: string, problem: string): never {
  fail(node.file, keyPath(node.path, key), problem);
}

function readNumber(node: ObjectNode, key: string): number {
  const value = field(node, key);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    failType(node.file, keyPath(node.path, key), value, 'a finite number');
  }
  return value;
}

/** A finite number greater than zero. */
function readPositive(node: ObjectNode, key: string): number {
  const value = readNumber(node, key);
  if (value <= 0) failField(node, key, `must be greater than 0, got ${value}`);
  return value;
}

/** A finite number greater than or equal to zero. */
function readNonNegative(node: ObjectNode, key: string): number {
  const value = readNumber(node, key);
  if (value < 0) failField(node, key, `must not be negative, got ${value}`);
  return value;
}

/** An integer in [minValue, maxValue]. */
function readInteger(
  node: ObjectNode,
  key: string,
  minValue: number,
  maxValue: number = Number.MAX_SAFE_INTEGER,
): number {
  const expected =
    maxValue === Number.MAX_SAFE_INTEGER
      ? `an integer >= ${minValue}`
      : `an integer from ${minValue} to ${maxValue}`;
  const value = field(node, key);
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minValue || value > maxValue) {
    failType(node.file, keyPath(node.path, key), value, expected);
  }
  return value;
}

function readBoolean(node: ObjectNode, key: string): boolean {
  const value = field(node, key);
  if (typeof value !== 'boolean') failType(node.file, keyPath(node.path, key), value, 'true or false');
  return value;
}

/** Any string, the empty string included. */
function readString(node: ObjectNode, key: string): string {
  const value = field(node, key);
  if (typeof value !== 'string') failType(node.file, keyPath(node.path, key), value, 'a string');
  return value;
}

/** A string with at least one non-whitespace character (names, labels, notes). */
function readNonBlankString(node: ObjectNode, key: string): string {
  const value = readString(node, key);
  if (value.trim() === '') failField(node, key, `must not be blank, got ${show(value)}`);
  return value;
}

/** An identifier: a non-empty string without leading or trailing whitespace. */
function readId(node: ObjectNode, key: string): string {
  const value = readString(node, key);
  if (value === '') failField(node, key, 'must not be empty');
  if (value.trim() !== value) {
    failField(node, key, `must not start or end with whitespace, got ${show(value)}`);
  }
  return value;
}

/**
 * Checks that the value at `path` is a non-empty array and parses each element
 * with `parseItem`, which gets the element and the element's path.
 */
function parseList<T>(
  file: CatalogueFile,
  path: string,
  value: unknown,
  parseItem: (item: unknown, itemPath: string) => T,
): T[] {
  if (!Array.isArray(value)) failType(file, path, value, 'a non-empty array');
  const items: readonly unknown[] = value;
  if (items.length === 0) fail(file, path, 'must not be an empty array');
  // Array.from, unlike map, also visits the holes of a sparse array (as undefined).
  return Array.from(items, (item, index) => parseItem(item, indexPath(path, index)));
}

/** Reads freqMinMhz and freqMaxMhz and checks 0 < freqMinMhz < freqMaxMhz. */
function readFreqRangeMhz(node: ObjectNode): { freqMinMhz: number; freqMaxMhz: number } {
  const freqMinMhz = readPositive(node, 'freqMinMhz');
  const freqMaxMhz = readPositive(node, 'freqMaxMhz');
  if (freqMinMhz >= freqMaxMhz) {
    failField(node, 'freqMinMhz', `(${freqMinMhz}) must be less than freqMaxMhz (${freqMaxMhz})`);
  }
  return { freqMinMhz, freqMaxMhz };
}

/**
 * Records that `key` is used by the field at `path`; throws if another field
 * already uses it. `what` names the kind of key ("threat ids") for the message.
 */
function claimUnique<K>(
  usedBy: Map<K, string>,
  key: K,
  file: CatalogueFile,
  path: string,
  what: string,
): void {
  const firstPath = usedBy.get(key);
  if (firstPath !== undefined) {
    fail(file, path, `${show(key)} is already used by ${firstPath}: ${what} must be unique`);
  }
  usedBy.set(key, path);
}

// ---------------------------------------------------------------------------
// threats.json
// ---------------------------------------------------------------------------

function parseHopping(path: string, value: unknown): HoppingSpec | null {
  if (value === null) return null;
  if (value === undefined) {
    fail(
      THREATS_FILE,
      path,
      'is missing (expected null for a fixed-frequency emitter, or { channels, dwellMs })',
    );
  }
  const node = openObject(THREATS_FILE, path, value, HOPPING_KEYS);
  // A hop set needs at least two channels; a fixed-frequency emitter has hopping: null.
  const channels = readInteger(node, 'channels', 2);
  const dwellMs = readPositive(node, 'dwellMs');
  return { channels, dwellMs };
}

function parseThreat(path: string, value: unknown): ThreatType {
  const node = openObject(THREATS_FILE, path, value, THREAT_KEYS);
  const id = readId(node, 'id');
  const description = readString(node, 'description');
  const { freqMinMhz, freqMaxMhz } = readFreqRangeMhz(node);
  const nominalFreqMhz = readNumber(node, 'nominalFreqMhz');
  if (nominalFreqMhz < freqMinMhz || nominalFreqMhz > freqMaxMhz) {
    failField(
      node,
      'nominalFreqMhz',
      `(${nominalFreqMhz}) must be inside freqMinMhz to freqMaxMhz (${freqMinMhz} to ${freqMaxMhz})`,
    );
  }
  const txPowerDbm = readNumber(node, 'txPowerDbm');
  const antennaGainDbi = readNumber(node, 'antennaGainDbi');
  const antennaHeightM = readPositive(node, 'antennaHeightM');
  const airborne = readBoolean(node, 'airborne');
  const bandwidthHz = readPositive(node, 'bandwidthHz');
  const hopping = parseHopping(keyPath(path, 'hopping'), field(node, 'hopping'));
  return {
    id,
    description,
    freqMinMhz,
    freqMaxMhz,
    nominalFreqMhz,
    txPowerDbm,
    antennaGainDbi,
    antennaHeightM,
    airborne,
    bandwidthHz,
    hopping,
  };
}

function parseThreats(value: unknown): ThreatType[] {
  const idUsedBy = new Map<string, string>();
  return parseList(THREATS_FILE, '', value, (item, path) => {
    const threat = parseThreat(path, item);
    claimUnique(idUsedBy, threat.id, THREATS_FILE, keyPath(path, 'id'), 'threat ids');
    return threat;
  });
}

// ---------------------------------------------------------------------------
// sensors.json
// ---------------------------------------------------------------------------

function parseAntenna(path: string, value: unknown): AntennaSpec {
  if (!isPlainObject(value)) failType(SENSORS_FILE, path, value, 'an object');
  const kind = Object.hasOwn(value, 'kind') ? value.kind : undefined;
  if (kind === 'omni') {
    const node = openObject(SENSORS_FILE, path, value, OMNI_ANTENNA_KEYS);
    return { kind, gainDbi: readNumber(node, 'gainDbi') };
  }
  if (kind === 'directional') {
    const node = openObject(SENSORS_FILE, path, value, DIRECTIONAL_ANTENNA_KEYS);
    const gainDbi = readNumber(node, 'gainDbi');
    const beamwidthDeg = readNumber(node, 'beamwidthDeg');
    if (beamwidthDeg <= 0 || beamwidthDeg > 180) {
      failField(node, 'beamwidthDeg', `must be greater than 0 and at most 180, got ${beamwidthDeg}`);
    }
    const frontToBackDb = readNonNegative(node, 'frontToBackDb');
    return { kind, gainDbi, beamwidthDeg, frontToBackDb };
  }
  failType(SENSORS_FILE, keyPath(path, 'kind'), kind, '"omni" or "directional"');
}

function parseSensor(path: string, value: unknown): SensorType {
  const node = openObject(SENSORS_FILE, path, value, SENSOR_KEYS);
  const id = readId(node, 'id');
  const description = readString(node, 'description');
  const { freqMinMhz, freqMaxMhz } = readFreqRangeMhz(node);
  const antenna = parseAntenna(keyPath(path, 'antenna'), field(node, 'antenna'));
  const noiseFigureDb = readNonNegative(node, 'noiseFigureDb');
  const snrReqDb = readNumber(node, 'snrReqDb');
  const antennaHeightM = readPositive(node, 'antennaHeightM');
  const rotatable = readBoolean(node, 'rotatable');
  if (rotatable && antenna.kind === 'omni') {
    failField(node, 'rotatable', 'must be false for an omni antenna (it has no boresight to rotate)');
  }
  return {
    id,
    description,
    freqMinMhz,
    freqMaxMhz,
    antenna,
    noiseFigureDb,
    snrReqDb,
    antennaHeightM,
    rotatable,
  };
}

function parseSensors(value: unknown): SensorType[] {
  const idUsedBy = new Map<string, string>();
  return parseList(SENSORS_FILE, '', value, (item, path) => {
    const sensor = parseSensor(path, item);
    claimUnique(idUsedBy, sensor.id, SENSORS_FILE, keyPath(path, 'id'), 'sensor ids');
    return sensor;
  });
}

// ---------------------------------------------------------------------------
// vegetation.json
// ---------------------------------------------------------------------------

function parseVegetationBand(path: string, value: unknown): VegetationBand {
  const node = openObject(VEGETATION_FILE, path, value, VEGETATION_BAND_KEYS);
  const { freqMinMhz, freqMaxMhz } = readFreqRangeMhz(node);
  const gammaDbPerM = readPositive(node, 'gammaDbPerM');
  const aMaxDb = readPositive(node, 'aMaxDb');
  return { freqMinMhz, freqMaxMhz, gammaDbPerM, aMaxDb };
}

function parseVegetationClass(path: string, value: unknown): VegetationClassEntry {
  const node = openObject(VEGETATION_FILE, path, value, VEGETATION_CLASS_KEYS);
  const landCover = field(node, 'landCover');
  if (landCover !== LandCover.LightWoodland && landCover !== LandCover.DenseForest) {
    failType(
      VEGETATION_FILE,
      keyPath(path, 'landCover'),
      landCover,
      `${LandCover.LightWoodland} (${LAND_COVER_NAMES[LandCover.LightWoodland]}) or ` +
        `${LandCover.DenseForest} (${LAND_COVER_NAMES[LandCover.DenseForest]})`,
    );
  }
  const name = readNonBlankString(node, 'name');
  // Bands ascend and must not overlap. Two bands may share an edge frequency;
  // frequencies are positive, so 0 lets the first band through.
  let previousFreqMaxMhz = 0;
  const parseNextBand = (item: unknown, bandPath: string): VegetationBand => {
    const band = parseVegetationBand(bandPath, item);
    if (band.freqMinMhz < previousFreqMaxMhz) {
      fail(
        VEGETATION_FILE,
        keyPath(bandPath, 'freqMinMhz'),
        `(${band.freqMinMhz}) must not be below the previous band's freqMaxMhz ` +
          `(${previousFreqMaxMhz}): bands must be sorted by ascending frequency and must not overlap`,
      );
    }
    previousFreqMaxMhz = band.freqMaxMhz;
    return band;
  };
  const bands = parseList(VEGETATION_FILE, keyPath(path, 'bands'), field(node, 'bands'), parseNextBand);
  return { landCover, name, bands };
}

function parseVegetation(value: unknown): VegetationTable {
  const node = openObject(VEGETATION_FILE, '', value, VEGETATION_KEYS);
  const note = readNonBlankString(node, 'note');
  const canopyHeightM = readPositive(node, 'canopyHeightM');
  const landCoverUsedBy = new Map<number, string>();
  const classes = parseList(VEGETATION_FILE, 'classes', field(node, 'classes'), (item, path) => {
    const entry = parseVegetationClass(path, item);
    claimUnique(
      landCoverUsedBy,
      entry.landCover,
      VEGETATION_FILE,
      keyPath(path, 'landCover'),
      'land-cover classes',
    );
    return entry;
  });
  for (const required of [LandCover.LightWoodland, LandCover.DenseForest]) {
    if (!landCoverUsedBy.has(required)) {
      fail(
        VEGETATION_FILE,
        'classes',
        `must contain an entry with landCover ${required} (${LAND_COVER_NAMES[required]})`,
      );
    }
  }
  return { note, canopyHeightM, classes };
}

// ---------------------------------------------------------------------------
// scenario.json
// ---------------------------------------------------------------------------

function isSnapRule(value: unknown): value is EmitterSnapRule {
  return typeof value === 'string' && Object.hasOwn(SNAP_RULES, value);
}

/** A finite coordinate inside the default map: 0 <= value < mapSizeM. */
function readMapCoordM(node: ObjectNode, key: string, mapSizeM: number): number {
  const coordM = readNumber(node, key);
  if (coordM < 0 || coordM >= mapSizeM) {
    failField(node, key, `must be inside the map, 0 <= ${key} < ${mapSizeM}, got ${coordM}`);
  }
  return coordM;
}

function parseEmitter(
  path: string,
  value: unknown,
  threatsById: ReadonlyMap<string, ThreatType>,
): ScenarioEmitter {
  const node = openObject(SCENARIO_FILE, path, value, EMITTER_KEYS);
  const id = readId(node, 'id');
  const threatId = readId(node, 'threatId');
  const threat = threatsById.get(threatId);
  if (threat === undefined) {
    failField(
      node,
      'threatId',
      `${show(threatId)} does not match any id in ${THREATS_FILE} ` +
        `(known ids: ${[...threatsById.keys()].join(', ')})`,
    );
  }
  const label = readNonBlankString(node, 'label');
  const xM = readMapCoordM(node, 'xM', MAP_WIDTH_M);
  const yM = readMapCoordM(node, 'yM', MAP_HEIGHT_M);
  const snap = field(node, 'snap');
  if (!isSnapRule(snap)) {
    const rules = Object.keys(SNAP_RULES).map(show).join(', ');
    failType(SCENARIO_FILE, keyPath(path, 'snap'), snap, `one of ${rules}`);
  }
  const overridesValue = field(node, 'overrides');
  const overrides =
    overridesValue === undefined ? {} : { overrides: parseEmitterOverrides(overridesValue, `${keyPath(path, 'overrides')}`, threat) };
  if (field(node, 'freqMhz') === undefined) {
    // No operating frequency given: the emitter uses the threat type's nominal frequency.
    return { id, threatId, label, xM, yM, snap, ...overrides };
  }
  const freqMhz = readNumber(node, 'freqMhz');
  if (freqMhz < threat.freqMinMhz || freqMhz > threat.freqMaxMhz) {
    failField(
      node,
      'freqMhz',
      `(${freqMhz}) must be inside the ${threat.freqMinMhz} to ${threat.freqMaxMhz} MHz ` +
        `range of threat ${show(threat.id)}`,
    );
  }
  return { id, threatId, label, xM, yM, freqMhz, snap, ...overrides };
}

/** Highest scenario schema version this build reads. Version 1 has no `mission` block. */
export const SCENARIO_SCHEMA_VERSION = 2;

function parseMission(value: unknown, emitterIds: ReadonlySet<string>): MissionSettings {
  const node = openObject(SCENARIO_FILE, 'mission', value, MISSION_KEYS);
  const externalNoise = readString(node, 'externalNoise');
  if (externalNoise !== 'none' && externalNoise !== 'rural' && externalNoise !== 'quietRural') {
    failField(node, 'externalNoise', `must be 'none', 'rural' or 'quietRural', got ${show(externalNoise)}`);
  }
  const seedValue = field(node, 'seed');
  const operationValue = field(node, 'operation');
  return {
    ...(operationValue === undefined ? {} : { operation: parseOperation(operationValue) }),
    ...(field(node, 'briefing') === undefined ? {} : { briefing: parseBriefing(field(node, 'briefing')) }),
    ...(field(node, 'exposure') === undefined ? {} : { exposure: parseExposure(field(node, 'exposure')) }),
    ...(field(node, 'scoring') === undefined ? {} : { scoring: parseScoring(field(node, 'scoring')) }),
    ...(field(node, 'relocationChance') === undefined
      ? {}
      : { relocationChance: parseChance(field(node, 'relocationChance'), 'mission.relocationChance') }),
    ...(field(node, 'paths') === undefined ? {} : { paths: parsePaths(field(node, 'paths'), emitterIds) }),
    ...(field(node, 'objectives') === undefined ? {} : { objectives: parseObjectives(field(node, 'objectives'), emitterIds) }),
    ...(field(node, 'enemyDf') === undefined ? {} : { enemyDf: parseEnemyDf(field(node, 'enemyDf'), emitterIds) }),
    budgetPoints: readInteger(node, 'budgetPoints', 1),
    maxTeams: readInteger(node, 'maxTeams', 1),
    missionLengthS: readPositive(node, 'missionLengthS'),
    setupTimeS: readNonNegative(node, 'setupTimeS'),
    externalNoise,
    seed: seedValue === null ? null : readInteger(node, 'seed', 0, MAX_SEED),
  };
}

function parseScenario(value: unknown, threats: readonly ThreatType[]): Scenario {
  const parsed = parseScenarioCore(value, threats);
  const node = openObject(SCENARIO_FILE, '', value, SCENARIO_KEYS);
  const versionValue = field(node, 'version');
  const version = versionValue === undefined ? 1 : readInteger(node, 'version', 1, SCENARIO_SCHEMA_VERSION);
  const missionValue = field(node, 'mission');
  if (version < 2) {
    if (missionValue !== undefined) failField(node, 'mission', 'needs "version": 2');
    return versionValue === undefined ? parsed : { version, ...parsed };
  }
  if (missionValue === undefined) failField(node, 'mission', 'is required from version 2 on');
  return { version, mission: parseMission(missionValue, new Set(parsed.emitters.map((emitter) => emitter.id))), ...parsed };
}

function parseScenarioCore(value: unknown, threats: readonly ThreatType[]): Scenario {
  const node = openObject(SCENARIO_FILE, '', value, SCENARIO_KEYS);
  const name = readNonBlankString(node, 'name');
  const defaultSeed = readInteger(node, 'defaultSeed', 0, MAX_SEED);
  const maxSensors = readInteger(node, 'maxSensors', 1);
  const miscLossDb = readNonNegative(node, 'miscLossDb');
  const threatsById = new Map(threats.map((threat) => [threat.id, threat]));
  const idUsedBy = new Map<string, string>();
  const emitters = parseList(SCENARIO_FILE, 'emitters', field(node, 'emitters'), (item, path) => {
    const emitter = parseEmitter(path, item, threatsById);
    claimUnique(idUsedBy, emitter.id, SCENARIO_FILE, keyPath(path, 'id'), 'emitter ids');
    return emitter;
  });
  const terrainValue = field(node, 'terrain');
  const terrain = terrainValue === undefined ? {} : { terrain: parseScenarioTerrain(terrainValue) };
  if (field(node, 'defaultThreatId') === undefined) {
    // No default profile given: the UI starts with the first threat of the catalogue.
    return { ...terrain, name, defaultSeed, maxSensors, miscLossDb, emitters };
  }
  const defaultThreatId = readId(node, 'defaultThreatId');
  if (!threatsById.has(defaultThreatId)) {
    failField(
      node,
      'defaultThreatId',
      `${show(defaultThreatId)} does not match any id in ${THREATS_FILE} ` +
        `(known ids: ${[...threatsById.keys()].join(', ')})`,
    );
  }
  return { ...terrain, name, defaultSeed, maxSensors, miscLossDb, defaultThreatId, emitters };
}

/** Validates a scenario's `terrain` block against the generator's landforms and biomes. */
function parseScenarioTerrain(value: unknown): ScenarioTerrain {
  const node = openObject(SCENARIO_FILE, 'terrain', value, ['archetype', 'biome'] as const);
  const result: { archetype?: string; biome?: string } = {};
  if (field(node, 'archetype') !== undefined) {
    const archetype = readString(node, 'archetype');
    if (!(TERRAIN_ARCHETYPES as readonly string[]).includes(archetype)) {
      failField(node, 'archetype', `must be one of ${TERRAIN_ARCHETYPES.join(', ')}, got ${show(archetype)}`);
    }
    result.archetype = archetype;
  }
  if (field(node, 'biome') !== undefined) {
    const biome = readString(node, 'biome');
    if (!(TERRAIN_BIOMES as readonly string[]).includes(biome)) {
      failField(node, 'biome', `must be one of ${TERRAIN_BIOMES.join(', ')}, got ${show(biome)}`);
    }
    result.biome = biome;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Recursively freezes plain JSON-like data (objects, arrays and primitives). */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    const children: readonly unknown[] = Array.isArray(value) ? value : Object.values(value);
    for (const child of children) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * Validates the parsed contents of the four catalogue files and returns them as
 * typed `GameData`. Pure: the input is not modified, and the result is a deeply
 * frozen copy that holds the known fields only.
 *
 * Throws an `Error` whose message names the file and the field for the first
 * problem found. Besides shapes and types it checks:
 *  - no unknown fields; ids unique within threats, sensors and scenario emitters
 *  - frequency ranges 0 < freqMinMhz < freqMaxMhz; a threat's nominal frequency
 *    inside its range; bandwidth, dwell time and antenna heights positive
 *  - hopping is null or { channels >= 2, dwellMs > 0 }
 *  - directional beamwidth in (0, 180] deg, front-to-back ratio and noise figure
 *    not negative, an omni sensor not rotatable
 *  - vegetation: canopy height positive; exactly the land-cover classes 1 and 2;
 *    per class at least one band, bands sorted by ascending frequency and not
 *    overlapping (they may share an edge), gamma and A_max positive
 *  - scenario: seed an unsigned 32-bit integer, maxSensors >= 1, L_misc not
 *    negative, defaultThreatId (optional) an existing threat id, at least one
 *    emitter; each emitter references an existing threat
 *    id, sits inside the default map, has a known snap rule and, if it states a
 *    frequency, one inside its threat's range
 */
export function validateGameData(raw: RawGameData): GameData {
  if (!isPlainObject(raw)) {
    throw new Error(
      `game data: expected an object with threats, sensors, vegetation and scenario, got ${show(raw)}`,
    );
  }
  const threats = parseThreats(raw.threats);
  const sensors = parseSensors(raw.sensors);
  const vegetation = parseVegetation(raw.vegetation);
  const scenario = parseScenario(raw.scenario, threats);
  return deepFreeze({ threats, sensors, vegetation, scenario });
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Fetches one catalogue file and parses it as JSON. */
async function fetchJson(dataUrl: string, file: CatalogueFile): Promise<unknown> {
  // The URL named in error messages: the resolved one as soon as there is a response.
  let url = dataUrl + file;
  let text: string;
  try {
    const response = await fetch(url);
    if (response.url !== '') url = response.url;
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`.trimEnd());
    }
    text = await response.text();
  } catch (cause) {
    throw new Error(`${file}: could not fetch ${url} (${errorText(cause)})`, { cause });
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch (cause) {
    // A dev server with an SPA fallback answers a missing file with index.html and status 200.
    const hint = text.trimStart().startsWith('<')
      ? `the server answered with an HTML page; is public/${DATA_DIR}${file} missing?`
      : errorText(cause);
    throw new Error(`${file}: ${url} is not valid JSON (${hint})`, { cause });
  }
}

/**
 * Loads and validates the catalogue: threats.json, sensors.json, vegetation.json
 * and scenario.json from `baseUrl + 'data/'`. These are same-origin static files
 * (public/data/ in the source tree); nothing else is fetched.
 *
 * `baseUrl` defaults to the app's base URL (`import.meta.env.BASE_URL`); a
 * missing trailing slash is added.
 *
 * Call this on the main thread and hand the result to the sim worker in a
 * message. The default base is the relative './' in a production build, which
 * resolves against the page on the main thread but against the worker script
 * (in assets/) inside a worker, where the files are then not found. The dev
 * server's base is '/', which would hide that mistake until the first build, so
 * inside a worker the default is refused outright; an explicit (absolute) base
 * URL is accepted there.
 *
 * Rejects with an `Error` naming the file when a file cannot be fetched, is not
 * valid JSON, or fails `validateGameData`.
 */
export async function loadGameData(baseUrl?: string): Promise<GameData> {
  if (baseUrl === undefined && 'WorkerGlobalScope' in globalThis) {
    throw new Error(
      'loadGameData: no base URL given inside a worker. Load the data on the main thread and post ' +
        'it to the worker, or pass an absolute base URL: the default base is relative to the page, ' +
        'not to the worker script.',
    );
  }
  const base = baseUrl ?? import.meta.env.BASE_URL;
  const dataUrl = (base === '' || base.endsWith('/') ? base : `${base}/`) + DATA_DIR;
  const [threats, sensors, vegetation, scenario] = await Promise.all([
    fetchJson(dataUrl, THREATS_FILE),
    fetchJson(dataUrl, SENSORS_FILE),
    fetchJson(dataUrl, VEGETATION_FILE),
    fetchJson(dataUrl, SCENARIO_FILE),
  ]);
  return validateGameData({ threats, sensors, vegetation, scenario });
}
