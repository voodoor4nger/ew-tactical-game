/**
 * Background spectrum clutter: fictional neutral and friendly signals loaded from
 * public/data/clutter.json. Clutter emitters have map positions and go through
 * `computeLink` like everything else. Pure functions.
 */
import { buildSchedule, emitterSeed } from './emitters';
import type { EmitterSide, SimEmitter, TransmitBehavior } from './emitters';

/** One clutter emitter as authored in clutter.json. */
export interface ClutterDefinition {
  readonly id: string;
  readonly label: string;
  readonly side: Exclude<EmitterSide, 'enemy'>;
  readonly signalType: string;
  readonly freqMhz: number;
  readonly bandwidthHz: number;
  readonly txPowerDbm: number;
  readonly antennaGainDbi: number;
  readonly antennaHeightM: number;
  readonly xM: number;
  readonly yM: number;
  readonly behavior: TransmitBehavior;
}

export interface ClutterFile {
  readonly version: number;
  readonly note: string;
  readonly emitters: readonly ClutterDefinition[];
}

export const CLUTTER_SCHEMA_VERSION = 1;

function fail(path: string, problem: string): never {
  throw new Error(`clutter.json: ${path} ${problem}`);
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'must be an object');
  return value as Record<string, unknown>;
}

function finite(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, `must be a finite number, got ${String(value)}`);
  return value;
}

function positive(value: unknown, path: string): number {
  const result = finite(value, path);
  if (!(result > 0)) fail(path, `must be greater than 0, got ${result}`);
  return result;
}

function text(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim() === '') fail(path, 'must be a non-empty string');
  return value;
}

/** Validates a transmit behaviour object (shared with the scenario loader). */
export function validateBehavior(value: unknown, path: string): TransmitBehavior {
  const raw = record(value, path);
  if (raw.kind === 'continuous') return { kind: 'continuous' };
  if (raw.kind !== 'intervals') fail(`${path}.kind`, "must be 'continuous' or 'intervals'");
  const onMinS = positive(raw.onMinS, `${path}.onMinS`);
  const onMaxS = positive(raw.onMaxS, `${path}.onMaxS`);
  const offMinS = positive(raw.offMinS, `${path}.offMinS`);
  const offMaxS = positive(raw.offMaxS, `${path}.offMaxS`);
  if (onMaxS < onMinS) fail(`${path}.onMaxS`, 'must not be less than onMinS');
  if (offMaxS < offMinS) fail(`${path}.offMaxS`, 'must not be less than offMinS');
  if (typeof raw.startsOn !== 'boolean') fail(`${path}.startsOn`, 'must be true or false');
  return { kind: 'intervals', onMinS, onMaxS, offMinS, offMaxS, startsOn: raw.startsOn };
}

/** Validates the parsed content of clutter.json. Throws an Error naming the field on any problem. */
export function validateClutter(raw: unknown): ClutterFile {
  const file = record(raw, '(root)');
  if (file.version !== CLUTTER_SCHEMA_VERSION) {
    fail('version', `must be ${CLUTTER_SCHEMA_VERSION}, got ${String(file.version)}`);
  }
  if (!Array.isArray(file.emitters)) fail('emitters', 'must be an array');
  const seenIds = new Set<string>();
  const emitters = file.emitters.map((entry, index): ClutterDefinition => {
    const path = `emitters[${index}]`;
    const item = record(entry, path);
    const id = text(item.id, `${path}.id`);
    if (seenIds.has(id)) fail(`${path}.id`, `"${id}" is used more than once`);
    seenIds.add(id);
    if (item.side !== 'friendly' && item.side !== 'neutral') fail(`${path}.side`, "must be 'friendly' or 'neutral'");
    return {
      id,
      label: text(item.label, `${path}.label`),
      side: item.side,
      signalType: text(item.signalType, `${path}.signalType`),
      freqMhz: positive(item.freqMhz, `${path}.freqMhz`),
      bandwidthHz: positive(item.bandwidthHz, `${path}.bandwidthHz`),
      txPowerDbm: finite(item.txPowerDbm, `${path}.txPowerDbm`),
      antennaGainDbi: finite(item.antennaGainDbi, `${path}.antennaGainDbi`),
      antennaHeightM: positive(item.antennaHeightM, `${path}.antennaHeightM`),
      xM: finite(item.xM, `${path}.xM`),
      yM: finite(item.yM, `${path}.yM`),
      behavior: validateBehavior(item.behavior, `${path}.behavior`),
    };
  });
  return { version: CLUTTER_SCHEMA_VERSION, note: typeof file.note === 'string' ? file.note : '', emitters };
}

/** The clutter emitters of one mission, with their schedules drawn from the scenario seed. */
export function buildClutterEmitters(
  definitions: readonly ClutterDefinition[],
  scenarioSeed: number,
  missionLengthS: number,
): SimEmitter[] {
  return definitions.map((definition) => ({
    id: definition.id,
    label: definition.label,
    side: definition.side,
    threatId: null,
    signalType: definition.signalType,
    xM: definition.xM,
    yM: definition.yM,
    antennaHeightM: definition.antennaHeightM,
    antennaGainDbi: definition.antennaGainDbi,
    txPowerDbm: definition.txPowerDbm,
    bandwidthHz: definition.bandwidthHz,
    freqMhz: definition.freqMhz,
    hopSet: null,
    schedule: buildSchedule(definition.behavior, missionLengthS, emitterSeed(scenarioSeed, definition.id)),
    path: null,
  }));
}
