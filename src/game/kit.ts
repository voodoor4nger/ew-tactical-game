/**
 * The kit catalogue (public/data/kit.json): fictional receivers with a point cost
 * and the mast extension. Pure: validation and the conversions to the sensor and
 * receiver models the rest of the code uses.
 */
import type { AntennaSpec, SensorType } from '../data/types';
import type { DfCapability, ReceiverSpec } from '../spectrum/receiver';

/** How a kit item takes bearings, with its error model parameters (see src/df/bearing.ts). */
export type KitDf =
  | { readonly kind: 'none' }
  | { readonly kind: 'manual' | 'instantaneous'; readonly sigmaMinDeg: number; readonly kDeg: number };

export interface KitReceiver {
  readonly id: string;
  readonly role: string;
  readonly costPoints: number;
  readonly freqMinMhz: number;
  readonly freqMaxMhz: number;
  readonly ibwMhz: number;
  readonly rbwOptionsHz: readonly number[];
  readonly maxSweepRateMhzPerS: number;
  readonly noiseFigureDb: number;
  readonly snrReqDb: number;
  /** Antenna height above ground without a mast kit (m). */
  readonly antennaHeightM: number;
  readonly antenna: AntennaSpec;
  readonly df: KitDf;
  /** Present on a jammer: the kit can radiate noise through its antenna. */
  readonly jammer?: KitJammer;
  /** Present when the kit flies: a drone carrying the receiver (and jammer) as a pod. */
  readonly platform?: KitPlatform;
}

/**
 * An unmanned aircraft that carries the kit. It flies at the kit's `antennaHeightM`
 * above the ground, crosses the forward line of own troops, needs no time to set up,
 * and comes down when its endurance is used up.
 */
export interface KitPlatform {
  readonly kind: 'air';
  readonly speedMps: number;
  /** Flight time from the start of the mission (s). */
  readonly enduranceS: number;
}

/** The transmitter of a noise jammer. Its power is spread evenly over the chosen bandwidth. */
export interface KitJammer {
  readonly txPowerDbm: number;
  /** Narrow mode: all the power on one signal (MHz). */
  readonly spotBandwidthMhz: number;
  /** Wide mode: covers a band, for hoppers, at a much lower power density (MHz). */
  readonly barrageBandwidthMhz: number;
}

export type JamMode = 'spot' | 'barrage';

/** Jamming bandwidth of a mode (MHz). */
export function jamBandwidthMhz(jammer: KitJammer, mode: JamMode): number {
  return mode === 'spot' ? jammer.spotBandwidthMhz : jammer.barrageBandwidthMhz;
}

export interface KitMast {
  readonly id: string;
  readonly role: string;
  readonly costPoints: number;
  readonly extensionM: number;
}

export interface KitCatalogue {
  readonly version: number;
  readonly receivers: readonly KitReceiver[];
  readonly mast: KitMast;
}

export const KIT_SCHEMA_VERSION = 1;

function fail(path: string, problem: string): never {
  throw new Error(`kit.json: ${path} ${problem}`);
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
function nonNegative(value: unknown, path: string): number {
  const result = finite(value, path);
  if (result < 0) fail(path, `must not be negative, got ${result}`);
  return result;
}
function text(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim() === '') fail(path, 'must be a non-empty string');
  return value;
}

function parseAntenna(value: unknown, path: string): AntennaSpec {
  const raw = record(value, path);
  const gainDbi = finite(raw.gainDbi, `${path}.gainDbi`);
  if (raw.kind === 'omni') return { kind: 'omni', gainDbi };
  if (raw.kind !== 'directional') fail(`${path}.kind`, "must be 'omni' or 'directional'");
  const beamwidthDeg = positive(raw.beamwidthDeg, `${path}.beamwidthDeg`);
  if (beamwidthDeg > 180) fail(`${path}.beamwidthDeg`, 'must be at most 180');
  return { kind: 'directional', gainDbi, beamwidthDeg, frontToBackDb: nonNegative(raw.frontToBackDb, `${path}.frontToBackDb`) };
}

function parseDf(value: unknown, path: string): KitDf {
  const raw = record(value, path);
  if (raw.kind === 'none') return { kind: 'none' };
  if (raw.kind !== 'manual' && raw.kind !== 'instantaneous') {
    fail(`${path}.kind`, "must be 'none', 'manual' or 'instantaneous'");
  }
  return {
    kind: raw.kind,
    sigmaMinDeg: positive(raw.sigmaMinDeg, `${path}.sigmaMinDeg`),
    kDeg: positive(raw.kDeg, `${path}.kDeg`),
  };
}

function parsePlatform(value: unknown, path: string): KitPlatform {
  const raw = record(value, path);
  if (raw.kind !== 'air') fail(`${path}.kind`, "must be 'air'");
  return { kind: 'air', speedMps: positive(raw.speedMps, `${path}.speedMps`), enduranceS: positive(raw.enduranceS, `${path}.enduranceS`) };
}

function parseJammer(value: unknown, path: string): KitJammer {
  const raw = record(value, path);
  const spotBandwidthMhz = positive(raw.spotBandwidthMhz, `${path}.spotBandwidthMhz`);
  const barrageBandwidthMhz = positive(raw.barrageBandwidthMhz, `${path}.barrageBandwidthMhz`);
  if (!(barrageBandwidthMhz > spotBandwidthMhz)) fail(`${path}.barrageBandwidthMhz`, 'must be greater than spotBandwidthMhz');
  return { txPowerDbm: finite(raw.txPowerDbm, `${path}.txPowerDbm`), spotBandwidthMhz, barrageBandwidthMhz };
}

/** Validates the parsed content of kit.json. Throws an Error naming the field on any problem. */
export function validateKit(raw: unknown): KitCatalogue {
  const file = record(raw, '(root)');
  if (file.version !== KIT_SCHEMA_VERSION) fail('version', `must be ${KIT_SCHEMA_VERSION}, got ${String(file.version)}`);
  if (!Array.isArray(file.receivers) || file.receivers.length === 0) fail('receivers', 'must be a non-empty array');
  const seen = new Set<string>();
  const receivers = file.receivers.map((entry, index): KitReceiver => {
    const path = `receivers[${index}]`;
    const item = record(entry, path);
    const id = text(item.id, `${path}.id`);
    if (seen.has(id)) fail(`${path}.id`, `"${id}" is used more than once`);
    seen.add(id);
    const freqMinMhz = positive(item.freqMinMhz, `${path}.freqMinMhz`);
    const freqMaxMhz = positive(item.freqMaxMhz, `${path}.freqMaxMhz`);
    if (!(freqMaxMhz > freqMinMhz)) fail(`${path}.freqMaxMhz`, 'must be greater than freqMinMhz');
    if (!Array.isArray(item.rbwOptionsHz) || item.rbwOptionsHz.length === 0) {
      fail(`${path}.rbwOptionsHz`, 'must be a non-empty array');
    }
    const rbwOptionsHz = item.rbwOptionsHz.map((value, i) => positive(value, `${path}.rbwOptionsHz[${i}]`));
    for (let i = 1; i < rbwOptionsHz.length; i += 1) {
      if (!(rbwOptionsHz[i] > rbwOptionsHz[i - 1])) fail(`${path}.rbwOptionsHz`, 'must be in ascending order');
    }
    return {
      id,
      role: text(item.role, `${path}.role`),
      costPoints: nonNegative(item.costPoints, `${path}.costPoints`),
      freqMinMhz,
      freqMaxMhz,
      ibwMhz: positive(item.ibwMhz, `${path}.ibwMhz`),
      rbwOptionsHz,
      maxSweepRateMhzPerS: positive(item.maxSweepRateMhzPerS, `${path}.maxSweepRateMhzPerS`),
      noiseFigureDb: nonNegative(item.noiseFigureDb, `${path}.noiseFigureDb`),
      snrReqDb: finite(item.snrReqDb, `${path}.snrReqDb`),
      antennaHeightM: positive(item.antennaHeightM, `${path}.antennaHeightM`),
      antenna: parseAntenna(item.antenna, `${path}.antenna`),
      df: parseDf(item.df, `${path}.df`),
      ...(item.jammer === undefined ? {} : { jammer: parseJammer(item.jammer, `${path}.jammer`) }),
      ...(item.platform === undefined ? {} : { platform: parsePlatform(item.platform, `${path}.platform`) }),
    };
  });
  const mastRaw = record(file.mast, 'mast');
  const mast: KitMast = {
    id: text(mastRaw.id, 'mast.id'),
    role: text(mastRaw.role, 'mast.role'),
    costPoints: nonNegative(mastRaw.costPoints, 'mast.costPoints'),
    extensionM: positive(mastRaw.extensionM, 'mast.extensionM'),
  };
  return { version: KIT_SCHEMA_VERSION, receivers, mast };
}

/** The kit receiver as a sensor type, so placement, markers, viewshed and coverage work with it. */
export function kitSensorType(receiver: KitReceiver): SensorType {
  return {
    id: receiver.id,
    description: receiver.role,
    freqMinMhz: receiver.freqMinMhz,
    freqMaxMhz: receiver.freqMaxMhz,
    antenna: receiver.antenna,
    noiseFigureDb: receiver.noiseFigureDb,
    snrReqDb: receiver.snrReqDb,
    antennaHeightM: receiver.antennaHeightM,
    rotatable: receiver.antenna.kind === 'directional',
  };
}

/** The kit receiver as the spectrum display's receiver model. */
export function kitReceiverSpec(receiver: KitReceiver): ReceiverSpec {
  const df: DfCapability = receiver.df.kind;
  return {
    id: receiver.id,
    freqMinMhz: receiver.freqMinMhz,
    freqMaxMhz: receiver.freqMaxMhz,
    ibwMhz: receiver.ibwMhz,
    rbwOptionsHz: receiver.rbwOptionsHz,
    noiseFigureDb: receiver.noiseFigureDb,
    snrReqDb: receiver.snrReqDb,
    maxSweepRateMhzPerS: receiver.maxSweepRateMhzPerS,
    df,
    antenna: receiver.antenna,
  };
}

/** Points a team costs: its receiver plus the mast kit when it has one. */
export function teamCostPoints(kit: KitCatalogue, receiverId: string, hasMast: boolean): number {
  const receiver = kit.receivers.find((candidate) => candidate.id === receiverId);
  if (receiver === undefined) throw new Error(`teamCostPoints: unknown receiver "${receiverId}"`);
  return receiver.costPoints + (hasMast ? kit.mast.costPoints : 0);
}
