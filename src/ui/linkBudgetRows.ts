/**
 * The link inspector's view model: a `LinkResult` turned into the rows of the
 * budget table and into the verdict shown in the header. Pure functions (no DOM,
 * no PixiJS, no sim calls), so the table is unit-tested.
 *
 * The table has three sections, in budget order:
 *
 *   budget     TX power, TX gain, RX gain, free-space loss, terrain diffraction
 *              (+ one row per knife edge), vegetation (+ one row per class),
 *              shadowing, miscellaneous loss, = received power
 *   detection  noise floor, SNR, required SNR, margin, Pd
 *   clearance  minimum Fresnel clearance ratio, losClear, geometricLos
 *
 * The 'term' rows carry their signed contribution to the received power
 * (`contributionDb`: gains positive, losses negative), and those contributions sum
 * to `LinkResult.prDbm`. The emitter is the TX end of the link, the sensor the RX
 * end, so "from the emitter" distances are distances from the TX.
 */
import { LandCover } from '../data/types';
import type {
  AntennaSpec,
  DiffractionEdge,
  GameData,
  LinkResult,
  PlacedSensor,
  SensorType,
  VegetationTable,
} from '../data/types';
import { sensorCoversFreq } from '../data/stations';
import { angleDiffDeg } from '../rf/antenna';
import { FRESNEL_CLEARANCE_THRESHOLD, fresnelRadiusM } from '../rf/fresnel';
import { DEFAULT_SHADOWING_SIGMA_DB } from '../rf/shadowing';
import { vegetationParams } from '../rf/vegetation';

/** Shown in place of a value that does not exist (for example the clearance of a zero-length link). */
const NO_VALUE_TEXT = '–';

/** A sensor detects an emitter when Pd is strictly above this (`DETECTION_PD_THRESHOLD` in src/sim/detection.ts). */
export const DETECTED_PD_THRESHOLD = 0.5;

/** What the inspector knows about a link besides its `LinkResult`. */
export interface LinkContext {
  /** `SensorType.id` of the receiving sensor. */
  readonly sensorTypeId: string;
  /** The sensor type's antenna. */
  readonly sensorAntenna: AntennaSpec;
  /** Boresight azimuth of the placed sensor (deg clockwise from north). */
  readonly sensorAzimuthDeg: number;
  /** Tuning range of the sensor type (MHz). */
  readonly sensorFreqMinMhz: number;
  readonly sensorFreqMaxMhz: number;
  /** Noise figure of the sensor type (dB). */
  readonly noiseFigureDb: number;
  /** The emitter's frequency is inside the sensor's tuning range. */
  readonly inBand: boolean;
  /** The shadowing term was enabled when the link was computed. */
  readonly shadowingEnabled: boolean;
  /** The vegetation table the link was computed with (gamma / A_max, canopy height). */
  readonly vegetation: VegetationTable;
}

/** The context of a placed sensor receiving at `freqMhz`. `sensorType` must be the sensor's own type. */
export function linkContextFor(
  sensor: Readonly<PlacedSensor>,
  sensorType: SensorType,
  freqMhz: number,
  data: GameData,
  shadowingEnabled: boolean,
): LinkContext {
  return {
    sensorTypeId: sensorType.id,
    sensorAntenna: sensorType.antenna,
    sensorAzimuthDeg: sensor.azimuthDeg,
    sensorFreqMinMhz: sensorType.freqMinMhz,
    sensorFreqMaxMhz: sensorType.freqMaxMhz,
    noiseFigureDb: sensorType.noiseFigureDb,
    inBand: sensorCoversFreq(sensorType, freqMhz),
    shadowingEnabled,
    vegetation: data.vegetation,
  };
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/** A signed number with fixed decimals: "+37.0", "-112.4"; zero has no sign ("0.0"). */
export function formatSigned(value: number, decimals = 1): string {
  if (!Number.isFinite(value)) return NO_VALUE_TEXT;
  const rounded = Math.abs(value).toFixed(decimals);
  if (Number(rounded) === 0) return rounded;
  return `${value < 0 ? '-' : '+'}${rounded}`;
}

/** An unsigned-by-default number with fixed decimals; "-0.0" is written "0.0". */
export function formatFixed(value: number, decimals = 1): string {
  if (!Number.isFinite(value)) return NO_VALUE_TEXT;
  const text = value.toFixed(decimals);
  return Number(text) === 0 ? Math.abs(value).toFixed(decimals) : text;
}

/** A distance: "620 m" below 1 km, "5.23 km" from there on. */
export function formatDistance(distM: number): string {
  if (!Number.isFinite(distM)) return NO_VALUE_TEXT;
  if (Math.abs(distM) < 999.5) return `${Math.round(distM)} m`;
  return `${(distM / 1000).toFixed(2)} km`;
}

/** A frequency: "59 MHz", "1300 MHz", "350.5 MHz". */
export function formatFreqMhz(freqMhz: number): string {
  return `${Number(freqMhz.toFixed(1))} MHz`;
}

/** A bandwidth: "25 kHz", "2 MHz", "500 Hz". */
export function formatBandwidthHz(bandwidthHz: number): string {
  if (bandwidthHz >= 1e6) return `${Number((bandwidthHz / 1e6).toFixed(2))} MHz`;
  if (bandwidthHz >= 1e3) return `${Number((bandwidthHz / 1e3).toFixed(1))} kHz`;
  return `${Math.round(bandwidthHz)} Hz`;
}

/** A bearing as three digits: 7.4 -> "007°". */
export function formatBearingDeg(bearingDeg: number): string {
  return `${String(Math.round(bearingDeg) % 360).padStart(3, '0')}°`;
}

/** Transmit power in watts for the detail text, two significant digits: 37 dBm -> "5 W", 43 dBm -> "20 W", 20 dBm -> "100 mW". */
export function formatPowerWatts(powerDbm: number): string {
  const powerW = 10 ** ((powerDbm - 30) / 10);
  if (powerW >= 0.995) return `${Number(powerW.toPrecision(2))} W`;
  return `${Number((powerW * 1000).toPrecision(2))} mW`;
}

// ---------------------------------------------------------------------------
// Verdict
// ---------------------------------------------------------------------------

/**
 * Line-of-sight state in three levels, from `minFresnelRatio`:
 *   clear     ratio >= 0.6        the first Fresnel zone is clear enough
 *   fresnel   0 < ratio < 0.6     the ray clears the terrain, the Fresnel zone does not
 *   blocked   ratio <= 0          the straight ray is cut by terrain (+ earth bulge)
 */
export type LosState = 'clear' | 'fresnel' | 'blocked';

export function losStateOf(link: LinkResult): LosState {
  if (link.minFresnelRatio >= FRESNEL_CLEARANCE_THRESHOLD) return 'clear';
  return link.minFresnelRatio > 0 ? 'fresnel' : 'blocked';
}

export const LOS_STATE_TEXT: Readonly<Record<LosState, string>> = {
  clear: 'Clear line of sight',
  fresnel: 'Line of sight, first Fresnel zone obstructed',
  blocked: 'Blocked by terrain',
};

/** How far off the sensor's boresight the emitter is (deg, 0 to 180); 0 for an omni antenna. */
export function offBoresightDeg(link: LinkResult, context: LinkContext): number {
  if (context.sensorAntenna.kind !== 'directional') return 0;
  return Math.abs(angleDiffDeg(link.bearingRxToTxDeg, context.sensorAzimuthDeg));
}

/** What the header says about the link. */
export interface LinkVerdict {
  /** In band and Pd above the detection threshold. */
  readonly detected: boolean;
  /** "DETECTED" or "NOT DETECTED". */
  readonly verdictText: string;
  /** "Pd 0.94". */
  readonly pdText: string;
  readonly losState: LosState;
  readonly losText: string;
  /** "" in band; otherwise the sentence saying the sensor cannot tune to the emitter. */
  readonly bandText: string;
}

export function linkVerdict(link: LinkResult, context: LinkContext): LinkVerdict {
  const detected = context.inBand && link.pd > DETECTED_PD_THRESHOLD;
  const losState = losStateOf(link);
  return {
    detected,
    verdictText: detected ? 'DETECTED' : 'NOT DETECTED',
    pdText: `Pd ${formatFixed(link.pd, 2)}`,
    losState,
    losText: LOS_STATE_TEXT[losState],
    bandText: context.inBand
      ? ''
      : `Out of band: ${context.sensorTypeId} tunes ${formatFreqMhz(context.sensorFreqMinMhz).replace(' MHz', '')} to ` +
        `${formatFreqMhz(context.sensorFreqMaxMhz)} and cannot receive ${formatFreqMhz(link.freqMhz)}. ` +
        'The numbers show what the path alone would give.',
  };
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export type LinkRowSection = 'budget' | 'detection' | 'clearance';

/**
 * 'term'    a term of the received-power sum (has `contributionDb`)
 * 'sub'     a breakdown line under the term above it (knife edge, vegetation class)
 * 'result'  a line the rows above add up to (received power, SNR, margin)
 * 'value'   any other quantity
 */
export type LinkRowKind = 'term' | 'sub' | 'result' | 'value';

export type LinkRowTone = 'neutral' | 'good' | 'bad' | 'muted';

export interface LinkRow {
  /** Stable id of the row: 'txPower', 'edge-main', 'vegDense', 'pd', ... */
  readonly key: string;
  readonly section: LinkRowSection;
  readonly kind: LinkRowKind;
  readonly label: string;
  /** The `LinkResult` field the row shows as is, or null (derived rows, knife edges). */
  readonly field: keyof LinkResult | null;
  /** The number (or flag) behind `valueText`, unrounded; null when there is none. */
  readonly value: number | boolean | null;
  /** Signed contribution to the received power (dB): 'term' rows only, else null. */
  readonly contributionDb: number | null;
  /** The value as printed, with its sign: "+37.0", "-112.4", "off", "yes". */
  readonly valueText: string;
  readonly unit: string;
  /** Small print under the label: what the number is made of. */
  readonly detail: string;
  readonly tone: LinkRowTone;
}

const EDGE_LABELS: Readonly<Record<DiffractionEdge['role'], string>> = {
  main: 'main edge',
  txSide: 'TX-side edge',
  rxSide: 'RX-side edge',
};

function edgeHeightText(edge: DiffractionEdge): string {
  const reference = edge.role === 'main' ? 'the ray' : 'its sub-path ray';
  const heightText = formatFixed(Math.abs(edge.heightAboveRayM), 1);
  if (Number(heightText) === 0) return `level with ${reference}`;
  return `${heightText} m ${edge.heightAboveRayM < 0 ? 'below' : 'above'} ${reference}`;
}

function vegetationClassDetail(table: VegetationTable, landCover: number, freqMhz: number): string {
  const params = vegetationParams(table, landCover, freqMhz);
  if (params === null) return 'no table entry: no loss';
  return `γ ${params.gammaDbPerM.toFixed(3)} dB/m · A_max ${formatFixed(params.aMaxDb, 1)} dB`;
}

/**
 * The rows of the link budget table for `link`, in budget order.
 *
 * Signs: gains are printed "+", losses "-", exactly as they enter the received
 * power, so the 'term' rows of the budget section add up to the '= Received power'
 * row: sum(contributionDb) = link.prDbm (to floating-point rounding).
 */
export function buildLinkRows(link: LinkResult, context: LinkContext): LinkRow[] {
  const rows: LinkRow[] = [];
  const add = (
    row: Pick<LinkRow, 'key' | 'section' | 'kind' | 'label' | 'valueText' | 'unit' | 'detail'> & Partial<LinkRow>,
  ): void => {
    rows.push({ field: null, value: null, contributionDb: null, tone: 'neutral', ...row });
  };
  /** A term of the received-power sum; `sign` is +1 for a gain and -1 for a loss. */
  const term = (key: string, label: string, field: keyof LinkResult, sign: 1 | -1, unit: string, detail: string): void => {
    const value = link[field] as number;
    // 0 - x instead of -x: a loss of 0 dB contributes +0, never -0.
    const contributionDb = sign === 1 ? value : 0 - value;
    add({ key, section: 'budget', kind: 'term', label, field, value, contributionDb, valueText: formatSigned(contributionDb), unit, detail });
  };

  // --- budget -----------------------------------------------------------------
  term('txPower', 'TX power', 'txPowerDbm', 1, 'dBm', `emitter output, ${formatPowerWatts(link.txPowerDbm)}`);
  term('txGain', 'TX antenna gain', 'txGainDbi', 1, 'dBi', 'emitter antenna toward the sensor');

  const antenna = context.sensorAntenna;
  term(
    'rxGain',
    'RX antenna gain',
    'rxGainDbi',
    1,
    'dBi',
    antenna.kind === 'directional'
      ? `emitter ${Math.round(offBoresightDeg(link, context))}° off boresight · peak ${formatFixed(antenna.gainDbi, 1)} dBi, ` +
          `${antenna.beamwidthDeg}° beam`
      : 'omni: the same in every direction',
  );
  term('fspl', 'Free-space loss', 'fsplDb', -1, 'dB', `slant ${formatDistance(link.slantDistM)} at ${formatFreqMhz(link.freqMhz)}`);

  const edgeCount = link.diffractionEdges.length;
  term(
    'diffraction',
    'Terrain diffraction',
    'diffractionDb',
    -1,
    'dB',
    edgeCount === 0 ? 'no knife edge reaches into the path' : `${edgeCount} knife edge${edgeCount === 1 ? '' : 's'} (Deygout), summed`,
  );
  for (const edge of link.diffractionEdges) {
    add({
      key: `edge-${edge.role}`,
      section: 'budget',
      kind: 'sub',
      label: `${EDGE_LABELS[edge.role]} J(v)`,
      value: edge.lossDb,
      valueText: formatSigned(0 - edge.lossDb),
      unit: 'dB',
      detail: `${formatDistance(edge.distM)} from the emitter · ${edgeHeightText(edge)} · v = ${formatFixed(edge.v, 2)}`,
    });
  }

  const canopyHeightM = context.vegetation.canopyHeightM;
  term(
    'vegetation',
    'Vegetation',
    'vegetationDb',
    -1,
    'dB',
    link.vegDistM > 0
      ? `${formatDistance(link.vegDistM)} of the ray below the ${canopyHeightM} m canopy`
      : `ray never below the ${canopyHeightM} m canopy over woodland`,
  );
  add({
    key: 'vegLight',
    section: 'budget',
    kind: 'sub',
    label: 'in light woodland',
    field: 'vegLightDistM',
    value: link.vegLightDistM,
    valueText: String(Math.round(link.vegLightDistM)),
    unit: 'm',
    detail: vegetationClassDetail(context.vegetation, LandCover.LightWoodland, link.freqMhz),
    tone: link.vegLightDistM > 0 ? 'neutral' : 'muted',
  });
  add({
    key: 'vegDense',
    section: 'budget',
    kind: 'sub',
    label: 'in dense forest',
    field: 'vegDenseDistM',
    value: link.vegDenseDistM,
    valueText: String(Math.round(link.vegDenseDistM)),
    unit: 'm',
    detail: vegetationClassDetail(context.vegetation, LandCover.DenseForest, link.freqMhz),
    tone: link.vegDenseDistM > 0 ? 'neutral' : 'muted',
  });

  if (context.shadowingEnabled) {
    term('shadowing', 'Shadowing', 'shadowDb', -1, 'dB', `log-normal, σ ${DEFAULT_SHADOWING_SIGMA_DB} dB, fixed for this link`);
  } else {
    add({
      key: 'shadowing',
      section: 'budget',
      kind: 'term',
      label: 'Shadowing',
      field: 'shadowDb',
      value: link.shadowDb,
      contributionDb: 0 - link.shadowDb,
      valueText: 'off',
      unit: '',
      detail: 'switched off (sandbox: Threat profile section)',
      tone: 'muted',
    });
  }
  term('miscLoss', 'Miscellaneous loss', 'miscLossDb', -1, 'dB', 'L_misc of the scenario');
  add({
    key: 'pr',
    section: 'budget',
    kind: 'result',
    label: '= Received power',
    field: 'prDbm',
    value: link.prDbm,
    valueText: formatSigned(link.prDbm),
    unit: 'dBm',
    detail: 'sum of the terms above',
  });

  // --- detection --------------------------------------------------------------
  const marginDb = link.snrDb - link.snrReqDb;
  add({
    key: 'noise',
    section: 'detection',
    kind: 'value',
    label: 'Noise floor',
    field: 'noiseDbm',
    value: link.noiseDbm,
    valueText: formatSigned(link.noiseDbm),
    unit: 'dBm',
    detail: `-174 dBm/Hz · bandwidth ${formatBandwidthHz(link.bandwidthHz)} · noise figure ${formatFixed(context.noiseFigureDb, 1)} dB`,
  });
  add({
    key: 'snr',
    section: 'detection',
    kind: 'result',
    label: 'SNR',
    field: 'snrDb',
    value: link.snrDb,
    valueText: formatSigned(link.snrDb),
    unit: 'dB',
    detail: 'received power minus noise floor',
  });
  add({
    key: 'snrReq',
    section: 'detection',
    kind: 'value',
    label: 'Required SNR',
    field: 'snrReqDb',
    value: link.snrReqDb,
    valueText: formatSigned(link.snrReqDb),
    unit: 'dB',
    detail: `${context.sensorTypeId}: the SNR at which Pd = 0.5`,
  });
  add({
    key: 'margin',
    section: 'detection',
    kind: 'result',
    label: 'Margin',
    value: marginDb,
    valueText: formatSigned(marginDb),
    unit: 'dB',
    detail: 'SNR minus required SNR',
    tone: marginDb > 0 ? 'good' : 'bad',
  });
  add({
    key: 'pd',
    section: 'detection',
    kind: 'result',
    label: 'Pd',
    field: 'pd',
    value: link.pd,
    valueText: formatFixed(link.pd, 2),
    unit: '',
    detail: !context.inBand
      ? 'path only: the sensor cannot tune to this frequency'
      : link.pd > DETECTED_PD_THRESHOLD
        ? 'logistic in the margin · above 0.5: detected'
        : 'logistic in the margin · detection needs more than 0.5',
    tone: context.inBand && link.pd > DETECTED_PD_THRESHOLD ? 'good' : 'bad',
  });

  // --- clearance --------------------------------------------------------------
  const ratio = link.minFresnelRatio;
  const hasRatio = Number.isFinite(ratio);
  const r1AtMinM = hasRatio
    ? fresnelRadiusM(link.minFresnelDistM / 1000, (link.distM - link.minFresnelDistM) / 1000, link.freqMhz / 1000)
    : Number.NaN;
  add({
    key: 'minFresnel',
    section: 'clearance',
    kind: 'value',
    label: 'Min. Fresnel clearance',
    field: 'minFresnelRatio',
    value: ratio,
    valueText: hasRatio ? formatFixed(ratio, 2) : NO_VALUE_TEXT,
    unit: hasRatio ? '× r1' : '',
    detail: hasRatio
      ? `${formatDistance(link.minFresnelDistM)} from the emitter, where r1 = ${formatFixed(r1AtMinM, 1)} m · ` +
        `${FRESNEL_CLEARANCE_THRESHOLD} needed for a clear path`
      : 'the link is too short to have a profile',
    tone: ratio >= FRESNEL_CLEARANCE_THRESHOLD ? 'good' : 'bad',
  });
  add({
    key: 'losClear',
    section: 'clearance',
    kind: 'value',
    label: 'Radio line of sight (losClear)',
    field: 'losClear',
    value: link.losClear,
    valueText: link.losClear ? 'yes' : 'no',
    unit: '',
    detail: `clearance of at least ${FRESNEL_CLEARANCE_THRESHOLD} × r1 everywhere`,
    tone: link.losClear ? 'good' : 'bad',
  });
  add({
    key: 'geometricLos',
    section: 'clearance',
    kind: 'value',
    label: 'Geometric line of sight',
    field: 'geometricLos',
    value: link.geometricLos,
    valueText: link.geometricLos ? 'yes' : 'no',
    unit: '',
    detail: 'the straight ray clears terrain + earth bulge',
    tone: link.geometricLos ? 'good' : 'bad',
  });

  return rows;
}

/** Sum of the signed contributions of the 'term' rows: equals `LinkResult.prDbm`. */
export function sumContributionsDb(rows: readonly LinkRow[]): number {
  let sumDb = 0;
  for (const row of rows) {
    if (row.kind === 'term' && row.contributionDb !== null) sumDb += row.contributionDb;
  }
  return sumDb;
}
