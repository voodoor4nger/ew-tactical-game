/**
 * Validation of the optional blocks of scenario.json's mission settings (the
 * supported operation). Pure; throws an Error that names the field.
 */
import type {
  EmitterOverrides,
  EmitterPathSettings,
  EnemyDfSettings,
  EnemyDfSite,
  ExposureSettings,
  MissionObjective,
  FlotKeyframe,
  MapPoint,
  OperationSettings,
  PhaseLine,
  ScoringSettings,
  TransmitBehaviorSettings,
} from './types';

function fail(path: string, problem: string): never {
  throw new Error(`scenario.json: ${path} ${problem}`);
}
function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'must be an object');
  return value as Record<string, unknown>;
}
function finite(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, `must be a finite number, got ${String(value)}`);
  return value;
}
function text(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim() === '') fail(path, 'must be a non-empty string');
  return value;
}
function point(value: unknown, path: string): MapPoint {
  const raw = record(value, path);
  return { xM: finite(raw.xM, `${path}.xM`), yM: finite(raw.yM, `${path}.yM`) };
}
function line(value: unknown, path: string, minPoints: number): MapPoint[] {
  if (!Array.isArray(value) || value.length < minPoints) fail(path, `must be an array of at least ${minPoints} points`);
  return value.map((entry, index) => point(entry, `${path}[${index}]`));
}

const OPERATION_KEYS = new Set([
  'name', 'unitName', 'echelon', 'summary', 'friendlyReference', 'flot', 'axis', 'objective', 'phaseLines', 'supportDistanceM',
]);

/** Validates the `mission.operation` block. */
export function parseOperation(value: unknown, path = 'mission.operation'): OperationSettings {
  const raw = record(value, path);
  for (const key of Object.keys(raw)) {
    if (!OPERATION_KEYS.has(key)) fail(`${path}.${key}`, 'is not a known field');
  }
  if (raw.echelon !== 'BN' && raw.echelon !== 'BDE') fail(`${path}.echelon`, "must be 'BN' or 'BDE'");
  if (!Array.isArray(raw.flot) || raw.flot.length === 0) fail(`${path}.flot`, 'must be a non-empty array of keyframes');
  const flot = raw.flot.map((entry, index): FlotKeyframe => {
    const keyframe = record(entry, `${path}.flot[${index}]`);
    return {
      timeS: finite(keyframe.timeS, `${path}.flot[${index}].timeS`),
      line: line(keyframe.line, `${path}.flot[${index}].line`, 2),
    };
  });
  for (let i = 1; i < flot.length; i += 1) {
    if (!(flot[i].timeS > flot[i - 1].timeS)) fail(`${path}.flot[${i}].timeS`, 'must be later than the keyframe before it');
    if (flot[i].line.length !== flot[0].line.length) {
      fail(`${path}.flot[${i}].line`, `must have ${flot[0].line.length} points like the first keyframe`);
    }
  }
  if (!(flot[0].timeS >= 0)) fail(`${path}.flot[0].timeS`, 'must not be negative');
  const objectiveRaw = record(raw.objective, `${path}.objective`);
  const phaseLinesRaw = raw.phaseLines ?? [];
  if (!Array.isArray(phaseLinesRaw)) fail(`${path}.phaseLines`, 'must be an array');
  const phaseLines = phaseLinesRaw.map((entry, index): PhaseLine => {
    const phaseLine = record(entry, `${path}.phaseLines[${index}]`);
    return {
      name: text(phaseLine.name, `${path}.phaseLines[${index}].name`),
      line: line(phaseLine.line, `${path}.phaseLines[${index}].line`, 2),
    };
  });
  const supportDistanceM = finite(raw.supportDistanceM, `${path}.supportDistanceM`);
  if (!(supportDistanceM > 0)) fail(`${path}.supportDistanceM`, 'must be greater than 0');
  return {
    name: text(raw.name, `${path}.name`),
    unitName: text(raw.unitName, `${path}.unitName`),
    echelon: raw.echelon,
    summary: text(raw.summary, `${path}.summary`),
    friendlyReference: point(raw.friendlyReference, `${path}.friendlyReference`),
    flot,
    axis: line(raw.axis, `${path}.axis`, 2),
    objective: { ...point(objectiveRaw, `${path}.objective`), name: text(objectiveRaw.name, `${path}.objective.name`) },
    phaseLines,
    supportDistanceM,
  };
}

function unit(value: unknown, path: string): number {
  const result = finite(value, path);
  if (result < 0 || result > 1) fail(path, `must be between 0 and 1, got ${result}`);
  return result;
}
function nonNegative(value: unknown, path: string): number {
  const result = finite(value, path);
  if (result < 0) fail(path, `must not be negative, got ${result}`);
  return result;
}
function knownKeys(raw: Record<string, unknown>, keys: readonly string[], path: string): void {
  for (const key of Object.keys(raw)) if (!keys.includes(key)) fail(`${path}.${key}`, 'is not a known field');
}

/** Validates the `mission.exposure` block. */
export function parseExposure(value: unknown, path = 'mission.exposure'): ExposureSettings {
  const raw = record(value, path);
  knownKeys(raw, ['baseRatePerMin', 'losFactor', 'transmitJump', 'threshold', 'penalty', 'afterRelocation', 'jamRatePerMin'], path);
  if (raw.penalty !== 'relocate' && raw.penalty !== 'lost') fail(`${path}.penalty`, "must be 'relocate' or 'lost'");
  const threshold = finite(raw.threshold, `${path}.threshold`);
  if (!(threshold > 0)) fail(`${path}.threshold`, 'must be greater than 0');
  return {
    baseRatePerMin: nonNegative(raw.baseRatePerMin, `${path}.baseRatePerMin`),
    losFactor: nonNegative(raw.losFactor, `${path}.losFactor`),
    transmitJump: nonNegative(raw.transmitJump, `${path}.transmitJump`),
    threshold,
    penalty: raw.penalty,
    afterRelocation: nonNegative(raw.afterRelocation, `${path}.afterRelocation`),
    ...(raw.jamRatePerMin === undefined ? {} : { jamRatePerMin: nonNegative(raw.jamRatePerMin, `${path}.jamRatePerMin`) }),
  };
}

/** Validates the `mission.scoring` block. */
export function parseScoring(value: unknown, path = 'mission.scoring'): ScoringSettings {
  const raw = record(value, path);
  knownKeys(raw, ['tightEllipseKm2', 'minAccuracyFactor', 'lateFactor', 'misidentificationPenalty', 'lostTeamPenalty', 'forcedRelocationPenalty'], path);
  const tightEllipseKm2 = finite(raw.tightEllipseKm2, `${path}.tightEllipseKm2`);
  if (!(tightEllipseKm2 > 0)) fail(`${path}.tightEllipseKm2`, 'must be greater than 0');
  return {
    tightEllipseKm2,
    minAccuracyFactor: unit(raw.minAccuracyFactor, `${path}.minAccuracyFactor`),
    lateFactor: unit(raw.lateFactor, `${path}.lateFactor`),
    misidentificationPenalty: nonNegative(raw.misidentificationPenalty, `${path}.misidentificationPenalty`),
    lostTeamPenalty: nonNegative(raw.lostTeamPenalty, `${path}.lostTeamPenalty`),
    forcedRelocationPenalty: nonNegative(raw.forcedRelocationPenalty, `${path}.forcedRelocationPenalty`),
  };
}

/** Validates the `mission.paths` list; every path must belong to a scenario emitter. */
export function parsePaths(value: unknown, emitterIds: ReadonlySet<string>, path = 'mission.paths'): EmitterPathSettings[] {
  if (!Array.isArray(value)) fail(path, 'must be an array');
  return value.map((entry, index): EmitterPathSettings => {
    const itemPath = `${path}[${index}]`;
    const raw = record(entry, itemPath);
    knownKeys(raw, ['emitterId', 'speedMps', 'loop', 'waypoints'], itemPath);
    const emitterId = text(raw.emitterId, `${itemPath}.emitterId`);
    if (!emitterIds.has(emitterId)) fail(`${itemPath}.emitterId`, `"${emitterId}" is not a scenario emitter`);
    const speedMps = finite(raw.speedMps, `${itemPath}.speedMps`);
    if (!(speedMps > 0)) fail(`${itemPath}.speedMps`, 'must be greater than 0');
    if (typeof raw.loop !== 'boolean') fail(`${itemPath}.loop`, 'must be true or false');
    return { emitterId, speedMps, loop: raw.loop, waypoints: line(raw.waypoints, `${itemPath}.waypoints`, 2) };
  });
}

/** Validates the `mission.objectives` list; every objective must name a scenario emitter. */
export function parseObjectives(value: unknown, emitterIds: ReadonlySet<string>, path = 'mission.objectives'): MissionObjective[] {
  if (!Array.isArray(value)) fail(path, 'must be an array');
  const seen = new Set<string>();
  return value.map((entry, index): MissionObjective => {
    const itemPath = `${path}[${index}]`;
    const raw = record(entry, itemPath);
    knownKeys(raw, ['emitterId', 'task', 'points', 'durationS', 'linkSnrDb', 'requiredSnrDb', 'description'], itemPath);
    const emitterId = text(raw.emitterId, `${itemPath}.emitterId`);
    if (!emitterIds.has(emitterId)) fail(`${itemPath}.emitterId`, `"${emitterId}" is not a scenario emitter`);
    if (raw.task !== 'locate' && raw.task !== 'degrade' && raw.task !== 'disrupt') {
      fail(`${itemPath}.task`, "must be 'locate', 'degrade' or 'disrupt'");
    }
    // One locate and one jamming objective per emitter at most.
    const key = `${emitterId}/${raw.task === 'locate' ? 'locate' : 'jam'}`;
    if (seen.has(key)) {
      fail(itemPath, `is a second ${raw.task === 'locate' ? 'locate' : 'jamming'} objective for "${emitterId}"`);
    }
    seen.add(key);
    const result: { -readonly [K in keyof MissionObjective]: MissionObjective[K] } = { emitterId, task: raw.task };
    if (raw.task === 'locate') {
      for (const key of ['points', 'durationS', 'linkSnrDb', 'requiredSnrDb'] as const) {
        if (raw[key] !== undefined) fail(`${itemPath}.${key}`, "applies to 'degrade' and 'disrupt' objectives only");
      }
    }
    if (raw.points !== undefined) result.points = nonNegative(raw.points, `${itemPath}.points`);
    if (raw.durationS !== undefined) {
      const durationS = finite(raw.durationS, `${itemPath}.durationS`);
      if (!(durationS > 0)) fail(`${itemPath}.durationS`, `must be greater than 0, got ${durationS}`);
      result.durationS = durationS;
    }
    if (raw.requiredSnrDb !== undefined) result.requiredSnrDb = finite(raw.requiredSnrDb, `${itemPath}.requiredSnrDb`);
    if (raw.linkSnrDb !== undefined) result.linkSnrDb = finite(raw.linkSnrDb, `${itemPath}.linkSnrDb`);
    if (raw.description !== undefined) result.description = text(raw.description, `${itemPath}.description`);
    return result;
  });
}

const ENEMY_DF_NUMBERS = ['sigmaMinDeg', 'kDeg', 'siteBiasSigmaDeg', 'windowS', 'actionCepM', 'reactionDelayS', 'lethalRadiusM', 'jamBearingIntervalS', 'freqMinMhz', 'freqMaxMhz'] as const;

/** Validates the `mission.enemyDf` block; a site's `reportsVia` must name a scenario emitter. */
export function parseEnemyDf(value: unknown, emitterIds: ReadonlySet<string>, path = 'mission.enemyDf'): EnemyDfSettings {
  const raw = record(value, path);
  knownKeys(raw, ['sites', 'snrReqDb', 'noiseFigureDb', 'antennaGainDbi', 'penalty', ...ENEMY_DF_NUMBERS], path);
  if (!Array.isArray(raw.sites) || raw.sites.length === 0) fail(`${path}.sites`, 'must be a non-empty array');
  const seen = new Set<string>();
  const sites = raw.sites.map((entry, index): EnemyDfSite => {
    const itemPath = `${path}.sites[${index}]`;
    const site = record(entry, itemPath);
    knownKeys(site, ['id', 'xM', 'yM', 'antennaHeightM', 'reportsVia'], itemPath);
    const id = text(site.id, `${itemPath}.id`);
    if (seen.has(id)) fail(`${itemPath}.id`, `"${id}" is used more than once`);
    seen.add(id);
    const result: { -readonly [K in keyof EnemyDfSite]: EnemyDfSite[K] } = { id, ...point(site, itemPath) };
    if (site.antennaHeightM !== undefined) {
      const heightM = finite(site.antennaHeightM, `${itemPath}.antennaHeightM`);
      if (!(heightM > 0)) fail(`${itemPath}.antennaHeightM`, `must be greater than 0, got ${heightM}`);
      result.antennaHeightM = heightM;
    }
    if (site.reportsVia !== undefined) {
      const reportsVia = text(site.reportsVia, `${itemPath}.reportsVia`);
      if (!emitterIds.has(reportsVia)) fail(`${itemPath}.reportsVia`, `"${reportsVia}" is not a scenario emitter`);
      result.reportsVia = reportsVia;
    }
    return result;
  });
  const result: { -readonly [K in keyof EnemyDfSettings]: EnemyDfSettings[K] } = { sites };
  for (const key of ENEMY_DF_NUMBERS) {
    if (raw[key] === undefined) continue;
    const number = finite(raw[key], `${path}.${key}`);
    if (!(number > 0)) fail(`${path}.${key}`, `must be greater than 0, got ${number}`);
    result[key] = number;
  }
  for (const key of ['snrReqDb', 'antennaGainDbi'] as const) {
    if (raw[key] !== undefined) result[key] = finite(raw[key], `${path}.${key}`);
  }
  if (raw.noiseFigureDb !== undefined) result.noiseFigureDb = nonNegative(raw.noiseFigureDb, `${path}.noiseFigureDb`);
  if (raw.penalty !== undefined) {
    if (raw.penalty !== 'relocate' && raw.penalty !== 'lost') fail(`${path}.penalty`, "must be 'relocate' or 'lost'");
    result.penalty = raw.penalty;
  }
  if (result.freqMinMhz !== undefined && result.freqMaxMhz !== undefined && !(result.freqMaxMhz > result.freqMinMhz)) {
    fail(`${path}.freqMaxMhz`, 'must be greater than freqMinMhz');
  }
  return result;
}

/** Validates `mission.relocationChance`. */
export function parseChance(value: unknown, path: string): number {
  return unit(value, path);
}

/** Validates `mission.briefing`. */
export function parseBriefing(value: unknown, path = 'mission.briefing'): string {
  return text(value, path);
}

/** Validates a transmit behaviour object. */
export function parseBehavior(value: unknown, path: string): TransmitBehaviorSettings {
  const raw = record(value, path);
  if (raw.kind === 'continuous') return { kind: 'continuous' };
  if (raw.kind !== 'intervals') fail(`${path}.kind`, "must be 'continuous' or 'intervals'");
  const positive = (key: string): number => {
    const result = finite(raw[key], `${path}.${key}`);
    if (!(result > 0)) fail(`${path}.${key}`, `must be greater than 0, got ${result}`);
    return result;
  };
  const onMinS = positive('onMinS');
  const onMaxS = positive('onMaxS');
  const offMinS = positive('offMinS');
  const offMaxS = positive('offMaxS');
  if (onMaxS < onMinS) fail(`${path}.onMaxS`, 'must not be less than onMinS');
  if (offMaxS < offMinS) fail(`${path}.offMaxS`, 'must not be less than offMinS');
  if (typeof raw.startsOn !== 'boolean') fail(`${path}.startsOn`, 'must be true or false');
  return { kind: 'intervals', onMinS, onMaxS, offMinS, offMaxS, startsOn: raw.startsOn };
}

/** Validates an emitter's `overrides` block against its threat type's band. */
export function parseEmitterOverrides(
  value: unknown,
  path: string,
  band: { freqMinMhz: number; freqMaxMhz: number },
): EmitterOverrides {
  const raw = record(value, path);
  knownKeys(raw, ['freqMhz', 'txPowerDbm', 'behavior', 'hopChannels'], path);
  const result: { freqMhz?: number; txPowerDbm?: number; behavior?: TransmitBehaviorSettings; hopChannels?: number } = {};
  if (raw.freqMhz !== undefined) {
    const freqMhz = finite(raw.freqMhz, `${path}.freqMhz`);
    if (freqMhz < band.freqMinMhz || freqMhz > band.freqMaxMhz) {
      fail(`${path}.freqMhz`, `(${freqMhz}) must be inside ${band.freqMinMhz} to ${band.freqMaxMhz} MHz`);
    }
    result.freqMhz = freqMhz;
  }
  if (raw.txPowerDbm !== undefined) result.txPowerDbm = finite(raw.txPowerDbm, `${path}.txPowerDbm`);
  if (raw.behavior !== undefined) result.behavior = parseBehavior(raw.behavior, `${path}.behavior`);
  if (raw.hopChannels !== undefined) {
    const hopChannels = finite(raw.hopChannels, `${path}.hopChannels`);
    if (!Number.isInteger(hopChannels) || hopChannels < 2) fail(`${path}.hopChannels`, 'must be an integer of at least 2');
    result.hopChannels = hopChannels;
  }
  return result;
}
