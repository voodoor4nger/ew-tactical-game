/**
 * Milestone 6 pure logic: the link inspector's row model (src/ui/linkBudgetRows.ts),
 * the plain-language explanation (src/ui/linkExplanation.ts), the choice of the
 * inspected pair in the game state store and the link-line hit test.
 */
import { describe, expect, it } from 'vitest';
import { LandCover } from '../src/data/types';
import type { AntennaSpec, DiffractionEdge, Emitter, LinkResult, SensorType, ThreatType } from '../src/data/types';
import { nearestLink } from '../src/render/linkHitTest';
import { computeLink, detectionProbability } from '../src/rf/linkBudget';
import type { DetectionState } from '../src/sim/detection';
import { GameState } from '../src/ui/gameState';
import {
  buildLinkRows,
  formatDistance,
  formatPowerWatts,
  formatSigned,
  linkVerdict,
  losStateOf,
  sumContributionsDb,
} from '../src/ui/linkBudgetRows';
import type { LinkContext, LinkRow } from '../src/ui/linkBudgetRows';
import { explainLink } from '../src/ui/linkExplanation';
import {
  cellCenterM,
  flatTerrain,
  rxStation,
  specVegetationTable,
  txStation,
  withLandCoverBlock,
  withRidges,
} from './helpers/syntheticTerrain';

const OMNI: AntennaSpec = { kind: 'omni', gainDbi: 0 };
const DIRECTIONAL: AntennaSpec = { kind: 'directional', gainDbi: 10, beamwidthDeg: 30, frontToBackDb: 20 };

function context(overrides: Partial<LinkContext> = {}): LinkContext {
  return {
    sensorTypeId: 'SENTRY-O',
    sensorAntenna: OMNI,
    sensorAzimuthDeg: 0,
    sensorFreqMinMhz: 20,
    sensorFreqMaxMhz: 3000,
    noiseFigureDb: 8,
    inBand: true,
    shadowingEnabled: false,
    vegetation: specVegetationTable(),
    ...overrides,
  };
}

/**
 * A consistent hand-made link result: a 350 MHz, 5 km link that is clear and has a
 * 40 dB margin unless `overrides` add losses. prDbm, snrDb and pd are derived from
 * the terms, so every result obeys the budget equation.
 */
function makeLink(overrides: Partial<LinkResult> = {}): LinkResult {
  const terms = {
    freqMhz: 350,
    distM: 5000,
    slantDistM: 5000,
    bearingTxToRxDeg: 270,
    bearingRxToTxDeg: 90,
    txPowerDbm: 43,
    txGainDbi: 3,
    rxGainDbi: 0,
    fsplDb: 109,
    diffractionDb: 0,
    diffractionEdges: [] as DiffractionEdge[],
    vegetationDb: 0,
    vegDistM: 0,
    vegLightDistM: 0,
    vegDenseDistM: 0,
    shadowDb: 0,
    miscLossDb: 0,
    noiseDbm: -113,
    bandwidthHz: 200000,
    snrReqDb: 10,
    minFresnelRatio: 2.5,
    minFresnelDistM: 2500,
    ...overrides,
  };
  const prDbm =
    terms.txPowerDbm + terms.txGainDbi + terms.rxGainDbi - terms.fsplDb - terms.diffractionDb - terms.vegetationDb - terms.shadowDb - terms.miscLossDb;
  const snrDb = prDbm - terms.noiseDbm;
  return {
    ...terms,
    prDbm,
    snrDb,
    pd: detectionProbability(snrDb, terms.snrReqDb),
    losClear: terms.minFresnelRatio >= 0.6,
    geometricLos: terms.minFresnelRatio > 0,
  };
}

function edge(role: DiffractionEdge['role'], distM: number, heightAboveRayM: number, v: number, lossDb: number): DiffractionEdge {
  return { role, sampleIndex: Math.round(distM / 30), distM, groundElevM: 300, heightAboveRayM, v, lossDb };
}

function row(rows: readonly LinkRow[], key: string): LinkRow {
  const found = rows.find((candidate) => candidate.key === key);
  if (found === undefined) throw new Error(`no row "${key}"`);
  return found;
}

/** A real link over a ridge and through a forest block, received by a directional sensor, shadowing on. */
function ridgeForestLink(): { link: LinkResult; context: LinkContext } {
  let terrain = withRidges(flatTerrain(220, 9, 100), [
    { col: 60, heightM: 70, halfWidthCells: 6 },
    { col: 120, heightM: 110, halfWidthCells: 8 },
    { col: 170, heightM: 60, halfWidthCells: 5 },
  ]);
  terrain = withLandCoverBlock(terrain, { col0: 10, col1: 30, row0: 0, row1: 8, landCover: LandCover.DenseForest });
  terrain = withLandCoverBlock(terrain, { col0: 31, col1: 40, row0: 0, row1: 8, landCover: LandCover.LightWoodland });
  const yM = cellCenterM(4);
  const tx = txStation(cellCenterM(5), yM, 8, { txPowerDbm: 43, antenna: { kind: 'omni', gainDbi: 3 } });
  const rx = rxStation(cellCenterM(210), yM, 3, { antenna: DIRECTIONAL, azimuthDeg: 250, noiseFigureDb: 6, snrReqDb: 8 });
  const link = computeLink(tx, rx, 350, terrain, {
    bandwidthHz: 200000,
    vegetation: specVegetationTable(),
    shadowingEnabled: true,
    miscLossDb: 1.5,
  });
  return {
    link,
    context: context({ sensorTypeId: 'SENTRY-D', sensorAntenna: DIRECTIONAL, sensorAzimuthDeg: 250, noiseFigureDb: 6, shadowingEnabled: true }),
  };
}

describe('link budget rows', () => {
  it('signed budget terms sum to the received power, exactly as computeLink adds them', () => {
    const { link, context: linkContext } = ridgeForestLink();
    // The fixture exercises every term.
    expect(link.diffractionEdges.length).toBe(3);
    expect(link.vegLightDistM).toBeGreaterThan(0);
    expect(link.vegDenseDistM).toBeGreaterThan(0);
    expect(link.shadowDb).not.toBe(0);
    expect(link.rxGainDbi).toBeLessThan(10);

    const rows = buildLinkRows(link, linkContext);
    expect(sumContributionsDb(rows)).toBe(link.prDbm);
    expect(row(rows, 'pr').value).toBe(link.prDbm);
    // Gains are printed with "+", losses with "-".
    expect(row(rows, 'txPower').valueText).toBe('+43.0');
    expect(row(rows, 'fspl').valueText).toBe(formatSigned(-link.fsplDb));
    expect(row(rows, 'fspl').valueText.startsWith('-')).toBe(true);
    expect(row(rows, 'miscLoss').valueText).toBe('-1.5');
    // What is printed adds up too, to the rounding of eight one-decimal terms.
    const printedSumDb = rows
      .filter((candidate) => candidate.kind === 'term')
      .reduce((sum, candidate) => sum + Number(candidate.valueText), 0);
    expect(Math.abs(printedSumDb - link.prDbm)).toBeLessThan(0.45);
  });

  it('lists the terms in budget order, then detection, then clearance', () => {
    const rows = buildLinkRows(makeLink(), context());
    expect(rows.filter((candidate) => candidate.kind !== 'sub').map((candidate) => candidate.key)).toEqual([
      'txPower',
      'txGain',
      'rxGain',
      'fspl',
      'diffraction',
      'vegetation',
      'shadowing',
      'miscLoss',
      'pr',
      'noise',
      'snr',
      'snrReq',
      'margin',
      'pd',
      'minFresnel',
      'losClear',
      'geometricLos',
    ]);
    expect(rows.map((candidate) => candidate.section).filter((section, index, all) => section !== all[index - 1])).toEqual([
      'budget',
      'detection',
      'clearance',
    ]);
  });

  it('shows every budget, result and clearance field of the LinkResult with its own value', () => {
    const { link, context: linkContext } = ridgeForestLink();
    const rows = buildLinkRows(link, linkContext);
    const shownFields = new Set(rows.map((candidate) => candidate.field).filter((field) => field !== null));
    // Geometry (frequency, distances, bearings) is in the header and in the detail texts;
    // the edges have a row each; vegDistM and bandwidthHz are named in detail texts.
    const elsewhere = ['freqMhz', 'distM', 'slantDistM', 'bearingTxToRxDeg', 'bearingRxToTxDeg', 'diffractionEdges', 'vegDistM', 'bandwidthHz', 'minFresnelDistM'];
    for (const field of Object.keys(link)) {
      if (!elsewhere.includes(field)) expect(shownFields.has(field as keyof LinkResult), field).toBe(true);
    }
    for (const candidate of rows) {
      if (candidate.field !== null) expect(candidate.value, candidate.key).toBe(link[candidate.field]);
    }
    expect(row(rows, 'fspl').detail).toContain(formatDistance(link.slantDistM));
    expect(row(rows, 'vegetation').detail).toContain(formatDistance(link.vegDistM));
    expect(row(rows, 'noise').detail).toContain('200 kHz');
    expect(row(rows, 'noise').detail).toContain('noise figure 6.0 dB');
    expect(row(rows, 'minFresnel').detail).toContain(formatDistance(link.minFresnelDistM));
    expect(row(rows, 'margin').value).toBe(link.snrDb - link.snrReqDb);
  });

  it('gives each knife edge a sub-row with role, distance from the emitter, height, v and J(v)', () => {
    const edges = [edge('main', 620, 41.2, 2.31, 20.3), edge('txSide', 410, 6.04, 0.52, 10.4), edge('rxSide', 3150, -0.02, -0.01, 5.9)];
    const rows = buildLinkRows(makeLink({ diffractionDb: 36.6, diffractionEdges: edges, minFresnelRatio: -1.6 }), context());
    const start = rows.findIndex((candidate) => candidate.key === 'diffraction');
    expect(rows.slice(start + 1, start + 4).map((candidate) => candidate.key)).toEqual(['edge-main', 'edge-txSide', 'edge-rxSide']);
    expect(row(rows, 'diffraction').detail).toContain('3 knife edges');

    const main = row(rows, 'edge-main');
    expect(main.kind).toBe('sub');
    expect(main.contributionDb).toBeNull(); // part of the diffraction total, not a term of its own
    expect(main.label).toBe('main edge J(v)');
    expect(main.valueText).toBe('-20.3');
    expect(main.detail).toBe('620 m from the emitter · 41.2 m above the ray · v = 2.31');
    expect(row(rows, 'edge-txSide').detail).toBe('410 m from the emitter · 6.0 m above its sub-path ray · v = 0.52');
    expect(row(rows, 'edge-rxSide').detail).toBe('3.15 km from the emitter · level with its sub-path ray · v = -0.01');
    // A link without edges has no sub-rows.
    expect(buildLinkRows(makeLink(), context()).some((candidate) => candidate.key.startsWith('edge-'))).toBe(false);
  });

  it('prints the vegetation path lengths with the gamma and A_max used at the link frequency', () => {
    const link = makeLink({ vegetationDb: 14.9, vegDistM: 740, vegLightDistM: 120, vegDenseDistM: 620 });
    const rows = buildLinkRows(link, context());
    expect(row(rows, 'vegetation').valueText).toBe('-14.9');
    expect(row(rows, 'vegetation').detail).toBe('740 m of the ray below the 15 m canopy');
    expect(row(rows, 'vegLight')).toMatchObject({ valueText: '120', unit: 'm', detail: 'γ 0.060 dB/m · A_max 18.0 dB' });
    expect(row(rows, 'vegDense')).toMatchObject({ valueText: '620', unit: 'm', detail: 'γ 0.120 dB/m · A_max 28.0 dB' });
    // At 59 MHz the VHF band of the table applies.
    const vhfRows = buildLinkRows(makeLink({ freqMhz: 59 }), context());
    expect(row(vhfRows, 'vegDense').detail).toBe('γ 0.050 dB/m · A_max 15.0 dB');
    expect(row(vhfRows, 'vegDense').tone).toBe('muted');
  });

  it('shows shadowing as "off" when disabled and as a signed loss when enabled', () => {
    const off = row(buildLinkRows(makeLink(), context()), 'shadowing');
    expect(off).toMatchObject({ valueText: 'off', unit: '', contributionDb: 0, kind: 'term' });
    const loss = row(buildLinkRows(makeLink({ shadowDb: 4.25 }), context({ shadowingEnabled: true })), 'shadowing');
    expect(loss).toMatchObject({ valueText: '-4.3', unit: 'dB', contributionDb: -4.25 });
    // Negative shadowing is a gain.
    const gain = row(buildLinkRows(makeLink({ shadowDb: -3.1 }), context({ shadowingEnabled: true })), 'shadowing');
    expect(gain).toMatchObject({ valueText: '+3.1', contributionDb: 3.1 });
  });

  it('says how far off boresight the emitter is for a directional sensor', () => {
    // The emitter is at bearing 90 from the sensor; the antenna points at 155.
    const link = makeLink({ rxGainDbi: -10, bearingRxToTxDeg: 90 });
    const directional = context({ sensorAntenna: DIRECTIONAL, sensorAzimuthDeg: 155, sensorTypeId: 'SENTRY-D' });
    expect(row(buildLinkRows(link, directional), 'rxGain').detail).toBe('emitter 65° off boresight · peak 10.0 dBi, 30° beam');
    expect(row(buildLinkRows(link, directional), 'rxGain').valueText).toBe('-10.0');
    expect(row(buildLinkRows(makeLink(), context()), 'rxGain').detail).toContain('omni');
  });

  it('derives the three line-of-sight levels and the verdict from the result', () => {
    expect(losStateOf(makeLink({ minFresnelRatio: 0.6 }))).toBe('clear');
    expect(losStateOf(makeLink({ minFresnelRatio: Infinity }))).toBe('clear');
    expect(losStateOf(makeLink({ minFresnelRatio: 0.59 }))).toBe('fresnel');
    expect(losStateOf(makeLink({ minFresnelRatio: 0 }))).toBe('blocked');
    expect(losStateOf(makeLink({ minFresnelRatio: -3 }))).toBe('blocked');

    const good = linkVerdict(makeLink(), context());
    expect(good).toMatchObject({ detected: true, verdictText: 'DETECTED', pdText: 'Pd 1.00', losText: 'Clear line of sight', bandText: '' });
    const bad = linkVerdict(makeLink({ diffractionDb: 52, minFresnelRatio: -2 }), context());
    expect(bad).toMatchObject({ detected: false, verdictText: 'NOT DETECTED', pdText: 'Pd 0.00', losState: 'blocked' });
    // Out of band: never detected, whatever the path gives.
    const outOfBand = linkVerdict(makeLink({ freqMhz: 4000 }), context({ inBand: false }));
    expect(outOfBand.detected).toBe(false);
    expect(outOfBand.bandText).toContain('SENTRY-O tunes 20 to 3000 MHz and cannot receive 4000 MHz');
    const pdRow = row(buildLinkRows(makeLink({ freqMhz: 4000 }), context({ inBand: false })), 'pd');
    expect(pdRow.tone).toBe('bad');
  });

  it('formats signs, distances and powers', () => {
    expect(formatSigned(37)).toBe('+37.0');
    expect(formatSigned(-112.44)).toBe('-112.4');
    expect(formatSigned(0)).toBe('0.0');
    expect(formatSigned(-0.04)).toBe('0.0');
    expect(formatDistance(620.4)).toBe('620 m');
    expect(formatDistance(5234)).toBe('5.23 km');
    expect(formatPowerWatts(37)).toBe('5 W');
    expect(formatPowerWatts(43)).toBe('20 W');
    expect(formatPowerWatts(20)).toBe('100 mW');
  });
});

describe('link explanation', () => {
  it('clear line of sight, comfortable detection', () => {
    const explanation = explainLink(makeLink(), context());
    expect(explanation.dominant).toBe('none');
    expect(explanation.detected).toBe(true);
    expect(explanation.sentences).toEqual([
      'Clear line of sight: the first Fresnel zone is unobstructed, so terrain costs nothing.',
      'Comfortable detection: the SNR is 40.0 dB above the required 10.0 dB (Pd 1.00).',
    ]);
    expect(explanation.text).toBe(explanation.sentences.join(' '));
  });

  it('terrain blocked: the knife edges lead, vegetation follows, and the margin is compared with free space', () => {
    const edges = [edge('main', 620, 80, 4, 25), edge('txSide', 410, 9, 1, 14), edge('rxSide', 900, 5, 0.7, 12.1)];
    const link = makeLink({
      fsplDb: 100, // 49 dB margin in free space
      diffractionDb: 51.1,
      diffractionEdges: edges,
      vegetationDb: 9.9,
      vegDistM: 620,
      vegDenseDistM: 620,
      minFresnelRatio: -2.8,
    });
    const explanation = explainLink(link, context());
    expect(explanation.dominant).toBe('terrain');
    expect(explanation.detected).toBe(false);
    expect(explanation.freeSpaceMarginDb).toBeCloseTo(49, 9);
    expect(explanation.text).toBe(
      'Blocked by terrain: 3 knife edges cost 51.1 dB. 620 m of dense forest adds 9.9 dB. ' +
        'In free space this link would have a 49.0 dB margin; it ends 12.0 dB short.',
    );
  });

  it('Fresnel-zone grazing: line of sight with a partly obstructed zone', () => {
    const link = makeLink({ diffractionDb: 3.6, diffractionEdges: [edge('main', 3100, -4.7, -0.54, 3.6)], minFresnelRatio: 0.38 });
    const explanation = explainLink(link, context());
    expect(explanation.dominant).toBe('fresnel');
    expect(explanation.sentences[0]).toBe(
      'Line of sight, but terrain reaches into the first Fresnel zone (clearance 0.38 of r1, 0.6 needed): diffraction costs 3.6 dB.',
    );
    expect(explanation.sentences[explanation.sentences.length - 1]).toContain('Still a comfortable detection');
  });

  it('vegetation dominated failure', () => {
    const link = makeLink({ fsplDb: 123, vegetationDb: 26.4, vegDistM: 1003, vegLightDistM: 509, vegDenseDistM: 494 });
    const explanation = explainLink(link, context());
    expect(explanation.dominant).toBe('vegetation');
    expect(explanation.sentences).toEqual([
      'Vegetation dominates: 509 m of light woodland and 494 m of dense forest cost 26.4 dB.',
      'The path itself is clear line of sight.',
      'In free space this link would have a 26.0 dB margin; it ends 0.4 dB short.',
    ]);
  });

  it('antenna pointing away: a directional sensor off boresight', () => {
    // Gain 20 dB below the 10 dBi peak; on boresight the link would have a 16 dB margin.
    const link = makeLink({ fsplDb: 143, rxGainDbi: -10, bearingRxToTxDeg: 90 });
    const explanation = explainLink(link, context({ sensorAntenna: DIRECTIONAL, sensorAzimuthDeg: 180, sensorTypeId: 'SENTRY-D' }));
    expect(explanation.dominant).toBe('pointing');
    expect(explanation.pointingLossDb).toBe(20);
    expect(explanation.sentences).toEqual([
      'Antenna pointing away: the emitter is 90° off boresight, 20.0 dB below the 10.0 dBi peak.',
      'The path itself is clear line of sight.',
      'Turned onto the emitter the antenna would give a 16.0 dB margin; as it points now the link ends 4.0 dB short.',
    ]);
    // The same antenna pointed at the emitter: nothing to say about pointing.
    const onBoresight = explainLink(makeLink({ rxGainDbi: 10, bearingRxToTxDeg: 90 }), context({ sensorAntenna: DIRECTIONAL, sensorAzimuthDeg: 90 }));
    expect(onBoresight.dominant).toBe('none');
    expect(onBoresight.pointingLossDb).toBe(0);
  });

  it('simply too far: no excess loss and still short', () => {
    const link = makeLink({ distM: 14200, slantDistM: 14200, fsplDb: 152.3 });
    const explanation = explainLink(link, context());
    expect(explanation.dominant).toBe('distance');
    expect(explanation.sentences).toEqual([
      'Clear line of sight: the first Fresnel zone is unobstructed, so terrain costs nothing.',
      'Simply too far: free-space loss over 14.20 km is 152.3 dB, which leaves the signal 3.3 dB short of the required SNR.',
    ]);
  });

  it('out of band comes first and the link is never called detected', () => {
    const explanation = explainLink(makeLink({ freqMhz: 4000 }), context({ inBand: false }));
    expect(explanation.dominant).toBe('outOfBand');
    expect(explanation.detected).toBe(false);
    expect(explanation.sentences[0]).toBe('Out of band: SENTRY-O tunes 20 to 3000 MHz and cannot receive 4000 MHz, whatever the path does.');
    expect(explanation.text).not.toContain('detection');
  });

  it('marginal and ordinary detections, and at most four sentences in every case', () => {
    expect(explainLink(makeLink({ fsplDb: 147 }), context()).text).toContain('Marginal detection: only 2.0 dB above the required SNR');
    expect(explainLink(makeLink({ fsplDb: 143 }), context()).text).toContain('Detected, with 6.0 dB to spare over the required SNR');
    const busy = makeLink({
      fsplDb: 100,
      diffractionDb: 30,
      diffractionEdges: [edge('main', 620, 80, 4, 30)],
      vegetationDb: 12,
      vegDistM: 300,
      vegDenseDistM: 300,
      shadowDb: 5,
      rxGainDbi: -10,
      minFresnelRatio: -1,
    });
    const explanation = explainLink(busy, context({ sensorAntenna: DIRECTIONAL, sensorAzimuthDeg: 180, shadowingEnabled: true }));
    expect(explanation.sentences.length).toBeGreaterThanOrEqual(2);
    expect(explanation.sentences.length).toBeLessThanOrEqual(4);
    expect(explanation.sentences[0]).toBe('Blocked by terrain: 1 knife edge costs 30.0 dB.');
  });
});

describe('choosing the inspected pair', () => {
  const sensorTypes: SensorType[] = [
    { id: 'SENTRY-O', description: '', freqMinMhz: 20, freqMaxMhz: 3000, antenna: OMNI, noiseFigureDb: 8, snrReqDb: 10, antennaHeightM: 3, rotatable: false },
  ];
  const threats: ThreatType[] = [
    { id: 'MAGPIE-3', description: '', freqMinMhz: 300, freqMaxMhz: 400, nominalFreqMhz: 350, txPowerDbm: 43, antennaGainDbi: 3, antennaHeightM: 8, airborne: false, bandwidthHz: 200000, hopping: null },
  ];
  const emitters: Emitter[] = [
    { id: 'E1', threatId: 'MAGPIE-3', label: 'MAGPIE-3 / E1', xM: 1000, yM: 2000, freqMhz: 350 },
    { id: 'E2', threatId: 'MAGPIE-3', label: 'MAGPIE-3 / E2', xM: 5000, yM: 6000, freqMhz: 350 },
  ];

  /** S1 and S2 placed; E1 is detected by S2 (its best sensor), E2 by nobody (best sensor S1). */
  function createState(): GameState {
    const state = new GameState({ sensorTypes, maxSensors: 4, mapWidthM: 15000, mapHeightM: 15000, threatTypes: threats });
    state.addSensor('SENTRY-O', 100, 100);
    state.addSensor('SENTRY-O', 200, 200);
    const strong = makeLink();
    const weak = makeLink({ fsplDb: 160 });
    const detections: DetectionState = {
      pairs: [
        { sensorId: 'S1', emitterId: 'E1', inBand: true, link: weak, detected: false },
        { sensorId: 'S2', emitterId: 'E1', inBand: true, link: strong, detected: true },
        { sensorId: 'S1', emitterId: 'E2', inBand: true, link: weak, detected: false },
        { sensorId: 'S2', emitterId: 'E2', inBand: true, link: weak, detected: false },
      ],
      emitters: [
        { emitterId: 'E1', detected: true, bestSensorId: 'S2', bestSnrDb: strong.snrDb, bestPd: strong.pd },
        { emitterId: 'E2', detected: false, bestSensorId: 'S1', bestSnrDb: weak.snrDb, bestPd: weak.pd },
      ],
    };
    state.setEmitters(emitters, detections);
    return state;
  }

  it('inspectEmitter selects the best sensor when none is selected, and keeps a selected one', () => {
    const state = createState();
    expect(state.selectedPair).toBeNull();
    expect(state.inspectEmitter('E1')).toBe(true);
    expect(state.selectedPair).toMatchObject({ sensor: { id: 'S2' }, emitter: { id: 'E1' } });
    expect(state.selectedPair?.detection?.detected).toBe(true);

    // A sensor is selected now: another emitter keeps it, even though S1 is that emitter's best sensor.
    state.setGroundTruthEnabled(true);
    expect(state.inspectEmitter('E2')).toBe(true);
    expect(state.selectedPair).toMatchObject({ sensor: { id: 'S2' }, emitter: { id: 'E2' } });

    // Clearing the emitter selection ends the pair and leaves the sensor selected.
    state.selectEmitter(null);
    expect(state.selectedPair).toBeNull();
    expect(state.selectedSensorId).toBe('S2');
  });

  it('inspectEmitter refuses a hidden emitter and changes nothing', () => {
    const state = createState();
    expect(state.inspectEmitter('E2')).toBe(false); // undetected, ground truth off
    expect(state.inspectEmitter('E9')).toBe(false);
    expect(state.selectedSensorId).toBeNull();
    expect(state.selectedEmitterId).toBeNull();
  });

  it('inspectPair selects both ends of a link and switches pairs', () => {
    const state = createState();
    state.setGroundTruthEnabled(true);
    expect(state.inspectPair('S1', 'E2')).toBe(true);
    expect(state.selectedPair).toMatchObject({ sensor: { id: 'S1' }, emitter: { id: 'E2' } });
    expect(state.inspectPair('S2', 'E1')).toBe(true);
    expect(state.selectedPair).toMatchObject({ sensor: { id: 'S2' }, emitter: { id: 'E1' } });
    expect(state.inspectPair('S7', 'E1')).toBe(false);
    expect(state.inspectPair('S1', 'E9')).toBe(false);
    expect(state.selectedPair).toMatchObject({ sensor: { id: 'S2' }, emitter: { id: 'E1' } });
  });
});

describe('link line hit test', () => {
  const links = [
    { id: 'a', sensorXM: 0, sensorYM: 0, emitterXM: 1000, emitterYM: 0 },
    { id: 'b', sensorXM: 0, sensorYM: 100, emitterXM: 1000, emitterYM: 100 },
  ];

  it('returns the nearest line within the tolerance, or null', () => {
    expect(nearestLink(links, 500, 20, 50)?.id).toBe('a');
    expect(nearestLink(links, 500, 70, 50)?.id).toBe('b');
    expect(nearestLink(links, 500, 300, 50)).toBeNull();
    // Beyond the end of a line the distance is measured to its end point.
    expect(nearestLink(links, 1040, 0, 50)?.id).toBe('a');
    expect(nearestLink(links, 1060, 0, 50)).toBeNull();
    expect(nearestLink([], 0, 0, 50)).toBeNull();
  });
});
