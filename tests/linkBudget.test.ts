import { describe, expect, it } from 'vitest';
import { LandCover } from '../src/data/types';
import type { DirectionalAntennaSpec, LinkOptions, LinkResult, Station, Terrain } from '../src/data/types';
import { angleDiffDeg, antennaGainDbi, bearingDeg } from '../src/rf/antenna';
import { deygoutDiffraction } from '../src/rf/diffraction';
import { minFresnelClearance } from '../src/rf/fresnel';
import { fsplDb } from '../src/rf/fspl';
import { computeLink, detectionProbability, noiseFloorDbm } from '../src/rf/linkBudget';
import { buildPathProfile, createPathProfile, pathProfileCapacity } from '../src/rf/profile';
import { shadowingDb } from '../src/rf/shadowing';
import { vegetationAlongProfile } from '../src/rf/vegetation';
import { sampleElevationM, worldToCol, worldToRow } from '../src/terrain/sample';
import {
  cellCenterM,
  flatTerrain,
  makeTerrain,
  mulberry32,
  rollingTerrain,
  rxStation,
  specVegetationTable,
  txStation,
  withLandCoverBlock,
  withRidges,
} from './helpers/syntheticTerrain';

const VEGETATION = specVegetationTable();
const ROW_Y_M = cellCenterM(4);

function options(overrides: Partial<LinkOptions> = {}): LinkOptions {
  return { bandwidthHz: 25_000, vegetation: VEGETATION, shadowingEnabled: false, ...overrides };
}

/** Flat, open 400 x 8 terrain at 100 m. */
function plain(): Terrain {
  return flatTerrain(400, 8, 100);
}

/** Plain with a 90 m ridge at column 200, dense forest at columns 60..99 and light woodland at 300..319. */
function ridgeAndForest(): Terrain {
  let terrain = withRidges(plain(), [{ col: 200, heightM: 90, halfWidthCells: 6 }]);
  terrain = withLandCoverBlock(terrain, { col0: 60, col1: 99, row0: 0, row1: 7, landCover: LandCover.DenseForest });
  terrain = withLandCoverBlock(terrain, { col0: 300, col1: 319, row0: 0, row1: 7, landCover: LandCover.LightWoodland });
  return terrain;
}

const SENTRY_D: DirectionalAntennaSpec = {
  kind: 'directional',
  gainDbi: 10,
  beamwidthDeg: 30,
  frontToBackDb: 25,
};

const LINK_RESULT_KEYS = [
  'bandwidthHz',
  'bearingRxToTxDeg',
  'bearingTxToRxDeg',
  'diffractionDb',
  'diffractionEdges',
  'distM',
  'freqMhz',
  'fsplDb',
  'geometricLos',
  'losClear',
  'minFresnelDistM',
  'minFresnelRatio',
  'miscLossDb',
  'noiseDbm',
  'pd',
  'prDbm',
  'rxGainDbi',
  'shadowDb',
  'slantDistM',
  'snrDb',
  'snrReqDb',
  'txGainDbi',
  'txPowerDbm',
  'vegDenseDistM',
  'vegDistM',
  'vegLightDistM',
  'vegetationDb',
];

/** Every numeric field must be a real number (minFresnelRatio alone may be +Infinity). */
function expectNoNaN(result: LinkResult): void {
  for (const [key, value] of Object.entries(result)) {
    if (typeof value !== 'number') continue;
    expect(Number.isNaN(value), `${key} is NaN`).toBe(false);
    if (key !== 'minFresnelRatio') expect(Number.isFinite(value), `${key} is not finite`).toBe(true);
  }
  for (const edge of result.diffractionEdges) {
    for (const [key, value] of Object.entries(edge)) {
      if (typeof value === 'number') expect(Number.isFinite(value), `edge.${key}`).toBe(true);
    }
  }
}

function expectBudgetIdentity(result: LinkResult): void {
  const signedSumDbm =
    result.txPowerDbm +
    result.txGainDbi +
    result.rxGainDbi -
    result.fsplDb -
    result.diffractionDb -
    result.vegetationDb -
    result.shadowDb -
    result.miscLossDb;
  expect(result.prDbm).toBeCloseTo(signedSumDbm, 9);
  expect(result.snrDb).toBeCloseTo(result.prDbm - result.noiseDbm, 9);
  expect(result.pd).toBeCloseTo(1 / (1 + Math.exp(-(result.snrDb - result.snrReqDb) / 1.5)), 12);
  let edgeSumDb = 0;
  for (const edge of result.diffractionEdges) edgeSumDb += edge.lossDb;
  expect(result.diffractionDb).toBeCloseTo(edgeSumDb, 9);
  expect(result.vegDistM).toBeCloseTo(result.vegLightDistM + result.vegDenseDistM, 9);
  expect(result.losClear).toBe(result.minFresnelRatio >= 0.6);
  expect(result.geometricLos).toBe(result.minFresnelRatio > 0);
}

describe('noiseFloorDbm (thermal noise kTB + noise figure)', () => {
  it('[spec] Noise floor: 25 kHz BW with NF 8 dB gives about -122 dBm', () => {
    expect(Math.abs(noiseFloorDbm(25_000, 8) - -122)).toBeLessThan(0.1);
    expect(noiseFloorDbm(25_000, 8)).toBeCloseTo(-122.0206, 3);
  });

  it('is -174 + 10 log10(BW_Hz) + NF', () => {
    expect(noiseFloorDbm(1, 0)).toBe(-174);
    expect(noiseFloorDbm(200_000, 6)).toBeCloseTo(-174 + 10 * Math.log10(200_000) + 6, 12);
    expect(noiseFloorDbm(2_000_000, 8)).toBeCloseTo(-102.9897, 3);
    expect(noiseFloorDbm(250_000, 8) - noiseFloorDbm(25_000, 8)).toBeCloseTo(10, 9);
    expect(noiseFloorDbm(25_000, 11) - noiseFloorDbm(25_000, 8)).toBeCloseTo(3, 12);
  });
});

describe('detectionProbability (logistic in SNR)', () => {
  it('is 0.5 at SNR = SNR_req', () => {
    expect(detectionProbability(10, 10)).toBe(0.5);
    expect(detectionProbability(-3.2, -3.2)).toBe(0.5);
  });

  it('is 1 / (1 + exp(-(SNR - SNR_req) / 1.5))', () => {
    expect(detectionProbability(11.5, 10)).toBeCloseTo(0.7310585786300049, 12);
    expect(detectionProbability(7, 10)).toBeCloseTo(0.11920292202211755, 12);
    expect(detectionProbability(8 + 4.2, 8)).toBeCloseTo(1 / (1 + Math.exp(-4.2 / 1.5)), 12);
    // symmetric about the threshold
    expect(detectionProbability(13, 10) + detectionProbability(7, 10)).toBeCloseTo(1, 12);
  });

  it('increases monotonically with SNR and saturates at 0 and 1 without NaN', () => {
    let previous = 0;
    for (let snrDb = -20; snrDb <= 40; snrDb += 0.25) {
      const pd = detectionProbability(snrDb, 10);
      expect(pd).toBeGreaterThan(previous);
      expect(pd).toBeLessThanOrEqual(1);
      previous = pd;
    }
    expect(detectionProbability(-5000, 10)).toBe(0);
    expect(detectionProbability(5000, 10)).toBe(1);
    expect(detectionProbability(-Infinity, 10)).toBe(0);
    expect(detectionProbability(Infinity, 10)).toBe(1);
  });
});

describe('computeLink: required spec scenarios', () => {
  it('[spec] Flat terrain with tall masts: computeLink reports LOS clear and zero diffraction loss', () => {
    // "Tall" is relative to the first Fresnel zone: at the middle of this 9.99 km path
    // r1 is 112 m at 60 MHz, 46 m at 350 MHz and 24 m at 1300 MHz.
    const cases = [
      { freqMhz: 60, mastHeightM: 150 },
      { freqMhz: 350, mastHeightM: 60 },
      { freqMhz: 1300, mastHeightM: 60 },
    ];
    for (const { freqMhz, mastHeightM } of cases) {
      const tx = txStation(cellCenterM(10), ROW_Y_M, mastHeightM);
      const rx = rxStation(cellCenterM(343), ROW_Y_M, mastHeightM);
      const result = computeLink(tx, rx, freqMhz, plain(), options());
      expect(result.losClear).toBe(true);
      expect(result.geometricLos).toBe(true);
      expect(result.minFresnelRatio).toBeGreaterThanOrEqual(0.6);
      expect(result.diffractionDb).toBe(0);
      expect(result.diffractionEdges).toEqual([]);
      // nothing but free-space loss between the antennas
      expect(result.prDbm).toBeCloseTo(37 - (20 * Math.log10(9.99) + 20 * Math.log10(freqMhz) + 32.44), 9);
      expectBudgetIdentity(result);
      expectNoNaN(result);
    }

    // The same masts are not tall enough at 60 MHz: still geometric LOS, but inside 0.6 F1.
    const marginal = computeLink(
      txStation(cellCenterM(10), ROW_Y_M, 60),
      rxStation(cellCenterM(343), ROW_Y_M, 60),
      60,
      plain(),
      options(),
    );
    expect(marginal.geometricLos).toBe(true);
    expect(marginal.losClear).toBe(false);
  });

  it('[spec] A synthetic ridge between TX and RX produces nonzero diffraction loss and losClear = false', () => {
    const terrain = withRidges(plain(), [{ col: 180, heightM: 80, halfWidthCells: 6 }]);
    const tx = txStation(cellCenterM(10), ROW_Y_M, 10);
    const rx = rxStation(cellCenterM(343), ROW_Y_M, 10);
    for (const freqMhz of [60, 350, 1300]) {
      const result = computeLink(tx, rx, freqMhz, terrain, options());
      expect(result.losClear).toBe(false);
      expect(result.geometricLos).toBe(false);
      expect(result.minFresnelRatio).toBeLessThan(0);
      expect(result.minFresnelDistM).toBeCloseTo(170 * 30, 6);
      expect(result.diffractionDb).toBeGreaterThan(6);
      expect(result.diffractionEdges.length).toBeGreaterThanOrEqual(1);
      expect(result.diffractionEdges[0].role).toBe('main');
      expect(result.diffractionEdges[0].sampleIndex).toBe(170);
      expect(result.diffractionEdges[0].groundElevM).toBeCloseTo(180, 6);
      expectBudgetIdentity(result);
      expectNoNaN(result);

      // the ridge costs exactly its diffraction loss relative to the same link without it
      const open = computeLink(tx, rx, freqMhz, plain(), options({ maxDiffractionEdges: 0 }));
      expect(result.prDbm).toBeCloseTo(open.prDbm - result.diffractionDb, 9);
    }
  });

  it('two ridges lose at least as much as the dominant ridge alone (Deygout through computeLink)', () => {
    const tx = txStation(cellCenterM(10), ROW_Y_M, 10);
    const rx = rxStation(cellCenterM(390), ROW_Y_M, 10);
    const oneRidge = withRidges(plain(), [{ col: 150, heightM: 120, halfWidthCells: 5 }]);
    const twoRidges = withRidges(plain(), [
      { col: 150, heightM: 120, halfWidthCells: 5 },
      { col: 290, heightM: 80, halfWidthCells: 5 },
    ]);
    const single = computeLink(tx, rx, 350, oneRidge, options());
    const double = computeLink(tx, rx, 350, twoRidges, options());
    expect(single.diffractionEdges.map((edge) => edge.role)).toEqual(['main']);
    expect(double.diffractionEdges.map((edge) => edge.role)).toEqual(['main', 'rxSide']);
    expect(double.diffractionEdges.map((edge) => edge.sampleIndex)).toEqual([140, 280]);
    expect(double.diffractionEdges[0].lossDb).toBeCloseTo(single.diffractionDb, 9);
    expect(double.diffractionDb).toBeGreaterThanOrEqual(single.diffractionDb);
    expect(double.diffractionDb).toBeCloseTo(single.diffractionDb + double.diffractionEdges[1].lossDb, 9);
    // the second ridge is a real obstacle on the RX-side sub-path (above its line, so > 6 dB)
    expect(double.diffractionEdges[1].heightAboveRayM).toBeGreaterThan(0);
    expect(double.diffractionEdges[1].lossDb).toBeGreaterThan(6);
    expect(double.snrDb).toBeCloseTo(single.snrDb - double.diffractionEdges[1].lossDb, 9);
  });
});

describe('computeLink: budget', () => {
  it('reproduces a hand-computed free-space budget', () => {
    // 9.99 km at 300 MHz, 37 dBm, 0 dBi both ends, 60 m masts on flat ground, 25 kHz, NF 8
    const tx = txStation(cellCenterM(10), ROW_Y_M, 60);
    const rx = rxStation(cellCenterM(343), ROW_Y_M, 60);
    const result = computeLink(tx, rx, 300, plain(), options());
    const expectedFsplDb = 20 * Math.log10(9.99) + 20 * Math.log10(300) + 32.44; // 101.974 dB
    expect(result.freqMhz).toBe(300);
    expect(result.distM).toBeCloseTo(9990, 9);
    expect(result.slantDistM).toBeCloseTo(9990, 9);
    expect(result.txPowerDbm).toBe(37);
    expect(result.txGainDbi).toBe(0);
    expect(result.rxGainDbi).toBe(0);
    expect(result.fsplDb).toBeCloseTo(expectedFsplDb, 9);
    expect(result.fsplDb).toBeCloseTo(101.974, 2);
    expect(result.diffractionDb).toBe(0);
    expect(result.vegetationDb).toBe(0);
    expect(result.vegDistM).toBe(0);
    expect(result.shadowDb).toBe(0);
    expect(result.miscLossDb).toBe(0);
    expect(result.prDbm).toBeCloseTo(37 - expectedFsplDb, 9);
    expect(result.bandwidthHz).toBe(25_000);
    expect(result.noiseDbm).toBeCloseTo(-122.0206, 3);
    expect(result.snrDb).toBeCloseTo(37 - expectedFsplDb + 122.02059991327963, 9);
    expect(result.snrReqDb).toBe(10);
    expect(result.pd).toBeGreaterThan(0.999999);
    expect(result.bearingTxToRxDeg).toBeCloseTo(90, 9);
    expect(result.bearingRxToTxDeg).toBeCloseTo(270, 9);
  });

  it('fills every LinkResult field', () => {
    const tx = txStation(cellCenterM(20), ROW_Y_M, 2);
    const rx = rxStation(cellCenterM(380), ROW_Y_M, 3);
    const result = computeLink(tx, rx, 350, ridgeAndForest(), options({ shadowingEnabled: true }));
    expect(Object.keys(result).sort()).toEqual(LINK_RESULT_KEYS);
    for (const [key, value] of Object.entries(result)) {
      expect(value, key).not.toBeUndefined();
    }
    expect(typeof result.losClear).toBe('boolean');
    expect(typeof result.geometricLos).toBe('boolean');
    expect(Array.isArray(result.diffractionEdges)).toBe(true);
    for (const edge of result.diffractionEdges) {
      expect(Object.keys(edge).sort()).toEqual([
        'distM',
        'groundElevM',
        'heightAboveRayM',
        'lossDb',
        'role',
        'sampleIndex',
        'v',
      ]);
    }
    expectNoNaN(result);
  });

  it('satisfies the budget identity with every term active', () => {
    const tx = txStation(cellCenterM(20), ROW_Y_M, 2, { txPowerDbm: 43, antenna: { kind: 'omni', gainDbi: 3 } });
    const rx = rxStation(cellCenterM(380), ROW_Y_M, 3, {
      antenna: SENTRY_D,
      azimuthDeg: 262,
      noiseFigureDb: 6,
      snrReqDb: 8,
    });
    const result = computeLink(
      tx,
      rx,
      350,
      ridgeAndForest(),
      options({ bandwidthHz: 200_000, shadowingEnabled: true, miscLossDb: 2.5 }),
    );
    expect(result.txGainDbi).toBe(3);
    expect(result.rxGainDbi).toBeLessThan(10); // 8 degrees off boresight
    expect(result.rxGainDbi).toBeGreaterThan(8);
    expect(result.diffractionDb).toBeGreaterThan(0);
    expect(result.vegetationDb).toBeGreaterThan(0);
    expect(result.vegDenseDistM).toBeGreaterThan(0);
    expect(result.vegLightDistM).toBeGreaterThan(0);
    expect(result.shadowDb).not.toBe(0);
    expect(result.miscLossDb).toBe(2.5);
    expect(result.txPowerDbm).toBe(43);
    expect(result.snrReqDb).toBe(8);
    expect(result.noiseDbm).toBeCloseTo(noiseFloorDbm(200_000, 6), 12);
    expectBudgetIdentity(result);
    expectNoNaN(result);
  });

  it('satisfies the budget identity and the wiring of every term on random links', () => {
    const terrain = rollingTerrain(256, 256);
    const mapSizeM = 256 * 30;
    const random = mulberry32(31337);
    for (let n = 0; n < 300; n += 1) {
      const tx = txStation(random() * mapSizeM, random() * mapSizeM, 1 + random() * 30, {
        txPowerDbm: 20 + random() * 30,
        antenna: n % 3 === 0 ? { ...SENTRY_D, beamwidthDeg: 60 } : { kind: 'omni', gainDbi: 2 },
        azimuthDeg: random() * 360,
      });
      const rx = rxStation(random() * mapSizeM, random() * mapSizeM, 1 + random() * 30, {
        antenna: n % 2 === 0 ? SENTRY_D : { kind: 'omni', gainDbi: 0 },
        azimuthDeg: random() * 360,
        noiseFigureDb: 4 + random() * 6,
        snrReqDb: 6 + random() * 6,
      });
      const freqMhz = 30 * 100 ** random();
      const opts = options({
        bandwidthHz: 10 ** (4 + 2.5 * random()),
        shadowingEnabled: n % 4 !== 0,
        miscLossDb: n % 5 === 0 ? 3 : 0,
      });
      const result = computeLink(tx, rx, freqMhz, terrain, opts);
      expectBudgetIdentity(result);
      expectNoNaN(result);

      // each term equals the corresponding building block
      const profile = buildPathProfile(tx, rx, terrain);
      const slantDistM = Math.hypot(profile.totalDistM, profile.rxAntennaElevM - profile.txAntennaElevM);
      const clearance = minFresnelClearance(profile, freqMhz);
      const diffraction = deygoutDiffraction(profile, freqMhz);
      const vegetation = vegetationAlongProfile(profile, VEGETATION, freqMhz);
      const txToRxDeg = bearingDeg(tx.xM, tx.yM, rx.xM, rx.yM);
      const rxToTxDeg = bearingDeg(rx.xM, rx.yM, tx.xM, tx.yM);
      expect(result.distM).toBeCloseTo(profile.totalDistM, 9);
      expect(result.slantDistM).toBeCloseTo(slantDistM, 9);
      expect(result.fsplDb).toBeCloseTo(Math.max(0, fsplDb(Math.max(slantDistM, 1) / 1000, freqMhz)), 9);
      expect(result.bearingTxToRxDeg).toBe(txToRxDeg);
      expect(result.bearingRxToTxDeg).toBe(rxToTxDeg);
      expect(result.txGainDbi).toBe(antennaGainDbi(tx.antenna, tx.azimuthDeg ?? 0, txToRxDeg));
      expect(result.rxGainDbi).toBe(antennaGainDbi(rx.antenna, rx.azimuthDeg ?? 0, rxToTxDeg));
      expect(result.minFresnelRatio).toBe(clearance.minRatio);
      expect(result.minFresnelDistM).toBe(clearance.minRatioDistM);
      expect(result.diffractionDb).toBe(diffraction.totalLossDb);
      expect(result.diffractionEdges).toEqual(diffraction.edges);
      expect(result.vegetationDb).toBe(vegetation.lossDb);
      expect(result.vegDistM).toBe(vegetation.vegDistM);
      expect(result.vegLightDistM).toBe(vegetation.lightDistM);
      expect(result.vegDenseDistM).toBe(vegetation.denseDistM);
      expect(result.shadowDb).toBe(
        opts.shadowingEnabled
          ? shadowingDb(
              worldToCol(terrain, tx.xM),
              worldToRow(terrain, tx.yM),
              worldToCol(terrain, rx.xM),
              worldToRow(terrain, rx.yM),
              freqMhz,
            )
          : 0,
      );
      expect(result.noiseDbm).toBe(noiseFloorDbm(opts.bandwidthHz, rx.noiseFigureDb ?? Number.NaN));
      expect(result.pd).toBe(detectionProbability(result.snrDb, rx.snrReqDb ?? Number.NaN));
    }
  });

  it('gives Pd = 0.5 when the SNR equals the required SNR', () => {
    const tx = txStation(cellCenterM(20), ROW_Y_M, 2);
    const rx = rxStation(cellCenterM(380), ROW_Y_M, 3);
    const first = computeLink(tx, rx, 350, ridgeAndForest(), options());
    const atThreshold = computeLink(tx, { ...rx, snrReqDb: first.snrDb }, 350, ridgeAndForest(), options());
    expect(atThreshold.pd).toBe(0.5);
    const above = computeLink(tx, { ...rx, snrReqDb: first.snrDb - 3 }, 350, ridgeAndForest(), options());
    const below = computeLink(tx, { ...rx, snrReqDb: first.snrDb + 3 }, 350, ridgeAndForest(), options());
    expect(above.pd).toBeGreaterThan(0.5);
    expect(below.pd).toBeLessThan(0.5);
  });

  it('is deterministic and does not modify its inputs', () => {
    const tx = txStation(cellCenterM(20), ROW_Y_M, 2);
    const rx = rxStation(cellCenterM(380), ROW_Y_M, 3, { antenna: SENTRY_D, azimuthDeg: 270 });
    const opts = options({ shadowingEnabled: true });
    const txBefore = JSON.stringify(tx);
    const rxBefore = JSON.stringify(rx);
    const optsBefore = JSON.stringify(opts);
    const terrain = ridgeAndForest();
    const first = computeLink(tx, rx, 350, terrain, opts);
    const second = computeLink(tx, rx, 350, terrain, opts);
    expect(second).toEqual(first);
    expect(JSON.stringify(tx)).toBe(txBefore);
    expect(JSON.stringify(rx)).toBe(rxBefore);
    expect(JSON.stringify(opts)).toBe(optsBefore);
  });
});

describe('computeLink: validation and defaults', () => {
  const terrain = flatTerrain(60, 8, 100);
  const tx = txStation(cellCenterM(5), ROW_Y_M, 10);
  const rx = rxStation(cellCenterM(50), ROW_Y_M, 10);

  it('throws a clear error when a role-specific station field is missing', () => {
    const { txPowerDbm: _txPowerDbm, ...txWithoutPower } = tx;
    const { noiseFigureDb: _noiseFigureDb, ...rxWithoutNoiseFigure } = rx;
    const { snrReqDb: _snrReqDb, ...rxWithoutSnrReq } = rx;
    expect(() => computeLink(txWithoutPower, rx, 300, terrain, options())).toThrow(/txPowerDbm/);
    expect(() => computeLink(tx, rxWithoutNoiseFigure, 300, terrain, options())).toThrow(/noiseFigureDb/);
    expect(() => computeLink(tx, rxWithoutSnrReq, 300, terrain, options())).toThrow(/snrReqDb/);
    // the fields are only required for the role the station plays
    expect(() => computeLink(tx, rx, 300, terrain, options())).not.toThrow();
    expect(() =>
      computeLink({ ...rx, txPowerDbm: 30 }, { ...tx, noiseFigureDb: 5, snrReqDb: 9 }, 300, terrain, options()),
    ).not.toThrow();
  });

  it('rejects non-positive or non-finite frequency and bandwidth', () => {
    expect(() => computeLink(tx, rx, 0, terrain, options())).toThrow(/freqMhz/);
    expect(() => computeLink(tx, rx, -300, terrain, options())).toThrow(/freqMhz/);
    expect(() => computeLink(tx, rx, Number.NaN, terrain, options())).toThrow(/freqMhz/);
    expect(() => computeLink(tx, rx, 300, terrain, options({ bandwidthHz: 0 }))).toThrow(/bandwidthHz/);
    expect(() => computeLink(tx, rx, 300, terrain, options({ bandwidthHz: Infinity }))).toThrow(/bandwidthHz/);
  });

  it('defaults: miscLossDb 0, kFactor 4/3, shadowingSigmaDb 6, maxDiffractionEdges 3', () => {
    const scene = ridgeAndForest();
    const a = txStation(cellCenterM(20), ROW_Y_M, 2);
    const b = rxStation(cellCenterM(380), ROW_Y_M, 3);
    const byDefault = computeLink(a, b, 60, scene, options({ shadowingEnabled: true }));
    const explicit = computeLink(
      a,
      b,
      60,
      scene,
      options({
        shadowingEnabled: true,
        miscLossDb: 0,
        kFactor: 4 / 3,
        shadowingSigmaDb: 6,
        maxDiffractionEdges: 3,
      }),
    );
    expect(byDefault).toEqual(explicit);
    expect(byDefault.miscLossDb).toBe(0);
  });

  it('subtracts miscLossDb exactly', () => {
    const base = computeLink(tx, rx, 300, terrain, options());
    const lossy = computeLink(tx, rx, 300, terrain, options({ miscLossDb: 4 }));
    expect(lossy.miscLossDb).toBe(4);
    expect(lossy.prDbm).toBeCloseTo(base.prDbm - 4, 12);
    expect(lossy.snrDb).toBeCloseTo(base.snrDb - 4, 12);
  });

  it('applies kFactor to the earth bulge', () => {
    // 30 km over flat ground with 20 m masts: clear on a flat earth, blocked by the bulge at k = 4/3
    const longTerrain = flatTerrain(1010, 3);
    const farTx = txStation(cellCenterM(4), cellCenterM(1), 20);
    const farRx = rxStation(cellCenterM(1004), cellCenterM(1), 20);
    const standard = computeLink(farTx, farRx, 1000, longTerrain, options());
    const flatEarth = computeLink(farTx, farRx, 1000, longTerrain, options({ kFactor: Infinity }));
    const superRefractive = computeLink(farTx, farRx, 1000, longTerrain, options({ kFactor: 4 }));
    expect(standard.minFresnelRatio).toBeCloseTo((20 - 13.243603829854028) / (17.32 * Math.sqrt(7.5)), 9);
    expect(flatEarth.minFresnelRatio).toBeCloseTo(20 / (17.32 * Math.sqrt(7.5)), 9);
    expect(standard.minFresnelRatio).toBeLessThan(superRefractive.minFresnelRatio);
    expect(superRefractive.minFresnelRatio).toBeLessThan(flatEarth.minFresnelRatio);
    expect(standard.diffractionDb).toBeGreaterThan(flatEarth.diffractionDb);
    expect(standard.fsplDb).toBe(flatEarth.fsplDb);
  });

  it('limits the Deygout construction with maxDiffractionEdges', () => {
    const scene = withRidges(plain(), [
      { col: 100, heightM: 70, halfWidthCells: 4 },
      { col: 200, heightM: 130, halfWidthCells: 4 },
      { col: 300, heightM: 70, halfWidthCells: 4 },
    ]);
    const a = txStation(cellCenterM(20), ROW_Y_M, 10);
    const b = rxStation(cellCenterM(380), ROW_Y_M, 10);
    const three = computeLink(a, b, 1300, scene, options());
    const two = computeLink(a, b, 1300, scene, options({ maxDiffractionEdges: 2 }));
    const one = computeLink(a, b, 1300, scene, options({ maxDiffractionEdges: 1 }));
    const zero = computeLink(a, b, 1300, scene, options({ maxDiffractionEdges: 0 }));
    expect(three.diffractionEdges.map((edge) => edge.role)).toEqual(['main', 'txSide', 'rxSide']);
    expect(three.diffractionEdges.map((edge) => edge.sampleIndex)).toEqual([180, 80, 280]);
    expect(two.diffractionEdges.length).toBe(2);
    expect(one.diffractionEdges.map((edge) => edge.role)).toEqual(['main']);
    expect(zero.diffractionEdges).toEqual([]);
    expect(zero.diffractionDb).toBe(0);
    expect(three.diffractionDb).toBeGreaterThan(two.diffractionDb);
    expect(two.diffractionDb).toBeGreaterThan(one.diffractionDb);
    expect(one.diffractionDb).toBe(three.diffractionEdges[0].lossDb);
    // the clearance report does not depend on the edge limit
    expect(zero.losClear).toBe(false);
    expect(zero.minFresnelRatio).toBe(three.minFresnelRatio);
  });
});

describe('computeLink: shadowing', () => {
  const terrain = flatTerrain(200, 200, 100);
  const tx = txStation(cellCenterM(37), cellCenterM(112), 20);
  const rx = rxStation(cellCenterM(160), cellCenterM(41), 20);

  it('is exactly 0 when disabled', () => {
    const result = computeLink(tx, rx, 350, terrain, options({ shadowingEnabled: false, shadowingSigmaDb: 9 }));
    expect(result.shadowDb).toBe(0);
  });

  it('uses the stations\' terrain cells and enters the budget as minus shadowDb', () => {
    const off = computeLink(tx, rx, 350, terrain, options());
    const on = computeLink(tx, rx, 350, terrain, options({ shadowingEnabled: true }));
    expect(on.shadowDb).toBe(shadowingDb(37, 112, 160, 41, 350));
    expect(on.shadowDb).not.toBe(0);
    expect(on.prDbm).toBeCloseTo(off.prDbm - on.shadowDb, 12);
    expect(on.snrDb).toBeCloseTo(off.snrDb - on.shadowDb, 12);
    // nothing else changes
    expect({ ...on, shadowDb: 0, prDbm: 0, snrDb: 0, pd: 0 }).toEqual({ ...off, shadowDb: 0, prDbm: 0, snrDb: 0, pd: 0 });
  });

  it('does not flicker when a station moves inside its cell, and changes with the cell', () => {
    const on = computeLink(tx, rx, 350, terrain, options({ shadowingEnabled: true }));
    const nudged = computeLink({ ...tx, xM: tx.xM + 9, yM: tx.yM - 11 }, rx, 350, terrain, options({ shadowingEnabled: true }));
    const nextCell = computeLink({ ...tx, xM: tx.xM + 30 }, rx, 350, terrain, options({ shadowingEnabled: true }));
    expect(nudged.shadowDb).toBe(on.shadowDb);
    expect(nextCell.shadowDb).not.toBe(on.shadowDb);
    expect(nextCell.shadowDb).toBe(shadowingDb(38, 112, 160, 41, 350));
  });

  it('scales with shadowingSigmaDb', () => {
    const six = computeLink(tx, rx, 350, terrain, options({ shadowingEnabled: true }));
    const three = computeLink(tx, rx, 350, terrain, options({ shadowingEnabled: true, shadowingSigmaDb: 3 }));
    expect(three.shadowDb).toBeCloseTo(six.shadowDb / 2, 12);
  });
});

describe('computeLink: geometry and antennas', () => {
  it('uses the 3-D slant distance between the antenna tips for free-space loss', () => {
    // airborne emitter 120 m above ground, 300 m (10 cells) from a 3 m sensor mast
    const terrain = plain();
    const tx = txStation(cellCenterM(100), ROW_Y_M, 120, { txPowerDbm: 30 });
    const rx = rxStation(cellCenterM(110), ROW_Y_M, 3);
    const result = computeLink(tx, rx, 1300, terrain, options({ bandwidthHz: 2_000_000 }));
    expect(result.distM).toBeCloseTo(300, 9);
    expect(result.slantDistM).toBeCloseTo(Math.hypot(300, 117), 9);
    expect(result.fsplDb).toBeCloseTo(fsplDb(Math.hypot(300, 117) / 1000, 1300), 9);
    expect(result.fsplDb).toBeGreaterThan(fsplDb(0.3, 1300));
    expect(result.losClear).toBe(true);
  });

  it('takes the ground elevation difference into account for the slant distance', () => {
    const terrain = withRidges(plain(), [{ col: 200, heightM: 400, halfWidthCells: 50 }]);
    const tx = txStation(cellCenterM(150), ROW_Y_M, 2); // on the flank, lower
    const rx = rxStation(cellCenterM(200), ROW_Y_M, 3); // on the crest, 500 m elevation
    const result = computeLink(tx, rx, 300, terrain, options());
    const txElevM = sampleElevationM(terrain, tx.xM, tx.yM) + 2;
    const rxElevM = sampleElevationM(terrain, rx.xM, rx.yM) + 3;
    expect(rxElevM - txElevM).toBeGreaterThan(300);
    expect(result.distM).toBeCloseTo(1500, 9);
    expect(result.slantDistM).toBeCloseTo(Math.hypot(1500, rxElevM - txElevM), 9);
    expect(result.slantDistM).toBeGreaterThan(result.distM);
  });

  it('reports bearings clockwise from north for both ends', () => {
    const terrain = flatTerrain(100, 100, 50);
    const centre = cellCenterM(50);
    const tx = txStation(centre, centre, 30);
    const north = computeLink(tx, rxStation(centre, centre - 600, 30), 300, terrain, options());
    const east = computeLink(tx, rxStation(centre + 600, centre, 30), 300, terrain, options());
    const south = computeLink(tx, rxStation(centre, centre + 600, 30), 300, terrain, options());
    const west = computeLink(tx, rxStation(centre - 600, centre, 30), 300, terrain, options());
    expect(north.bearingTxToRxDeg).toBeCloseTo(0, 9);
    expect(north.bearingRxToTxDeg).toBeCloseTo(180, 9);
    expect(east.bearingTxToRxDeg).toBeCloseTo(90, 9);
    expect(east.bearingRxToTxDeg).toBeCloseTo(270, 9);
    expect(south.bearingTxToRxDeg).toBeCloseTo(180, 9);
    expect(south.bearingRxToTxDeg).toBeCloseTo(0, 9);
    expect(west.bearingTxToRxDeg).toBeCloseTo(270, 9);
    expect(west.bearingRxToTxDeg).toBeCloseTo(90, 9);
  });

  it('points a directional receiver with rx.azimuthDeg against the bearing RX -> TX', () => {
    const terrain = flatTerrain(100, 100, 50);
    const centre = cellCenterM(50);
    const tx = txStation(centre + 900, centre, 40); // due east of the receiver
    const receiver = (azimuthDeg?: number): Station =>
      rxStation(centre, centre, 40, { antenna: SENTRY_D, ...(azimuthDeg === undefined ? {} : { azimuthDeg }) });

    const omni = computeLink(tx, rxStation(centre, centre, 40), 350, terrain, options());
    const onTarget = computeLink(tx, receiver(90), 350, terrain, options());
    const halfBeamOff = computeLink(tx, receiver(105), 350, terrain, options());
    const pointingAway = computeLink(tx, receiver(270), 350, terrain, options());
    const defaultAzimuth = computeLink(tx, receiver(), 350, terrain, options()); // boresight north

    expect(onTarget.rxGainDbi).toBeCloseTo(10, 9);
    expect(halfBeamOff.rxGainDbi).toBeCloseTo(10 - 10 * Math.log10(2), 9);
    expect(pointingAway.rxGainDbi).toBe(-15);
    expect(defaultAzimuth.rxGainDbi).toBe(-15); // azimuth defaults to 0 = north, the emitter is east
    expect(onTarget.snrDb).toBeCloseTo(omni.snrDb + 10, 9);
    expect(pointingAway.snrDb).toBeCloseTo(omni.snrDb - 15, 9);
    expect(onTarget.txGainDbi).toBe(0);
  });

  it('points a directional transmitter with tx.azimuthDeg against the bearing TX -> RX', () => {
    const terrain = flatTerrain(100, 100, 50);
    const centre = cellCenterM(50);
    const rx = rxStation(centre, centre + 900, 40); // due south of the transmitter
    const transmitter = (azimuthDeg: number): Station =>
      txStation(centre, centre, 40, { antenna: SENTRY_D, azimuthDeg });
    expect(computeLink(transmitter(180), rx, 350, terrain, options()).txGainDbi).toBeCloseTo(10, 9);
    expect(computeLink(transmitter(165), rx, 350, terrain, options()).txGainDbi).toBeCloseTo(10 - 10 * Math.log10(2), 9);
    expect(computeLink(transmitter(0), rx, 350, terrain, options()).txGainDbi).toBe(-15);
    expect(computeLink(transmitter(180), rx, 350, terrain, options()).rxGainDbi).toBe(0);
    // tx.azimuthDeg defaults to 0 (north): full gain to a receiver due north, the floor to one due south
    const northRx = rxStation(centre, centre - 900, 40);
    const noAzimuth = txStation(centre, centre, 40, { antenna: SENTRY_D });
    expect(computeLink(noAzimuth, northRx, 350, terrain, options()).txGainDbi).toBeCloseTo(10, 9);
    expect(computeLink(noAzimuth, rx, 350, terrain, options()).txGainDbi).toBe(-15);
  });

  it('includes foliage loss when the path runs under the canopy', () => {
    const forest = withLandCoverBlock(plain(), { col0: 100, col1: 119, row0: 0, row1: 7, landCover: LandCover.DenseForest });
    // masts well above the canopy: no vegetation in the path
    const above = computeLink(
      txStation(cellCenterM(60), ROW_Y_M, 60),
      rxStation(cellCenterM(160), ROW_Y_M, 60),
      350,
      forest,
      options(),
    );
    expect(above.vegDistM).toBe(0);
    expect(above.vegetationDb).toBe(0);
    // low antennas: the ray crosses all 600 m of forest
    const through = computeLink(
      txStation(cellCenterM(60), ROW_Y_M, 5),
      rxStation(cellCenterM(160), ROW_Y_M, 5),
      350,
      forest,
      options({ maxDiffractionEdges: 0 }),
    );
    expect(through.vegDenseDistM).toBeCloseTo(600, 6);
    expect(through.vegLightDistM).toBe(0);
    expect(through.vegDistM).toBeCloseTo(600, 6);
    expect(through.vegetationDb).toBeCloseTo(28 * (1 - Math.exp((-600 * 0.12) / 28)), 6);
    const open = computeLink(
      txStation(cellCenterM(60), ROW_Y_M, 5),
      rxStation(cellCenterM(160), ROW_Y_M, 5),
      350,
      plain(),
      options({ maxDiffractionEdges: 0 }),
    );
    expect(through.prDbm).toBeCloseTo(open.prDbm - through.vegetationDb, 9);
  });

  it('rewards high ground: a sensor on the ridge beats one in the valley behind it', () => {
    const terrain = withRidges(plain(), [{ col: 200, heightM: 150, halfWidthCells: 20 }]);
    const emitter = txStation(cellCenterM(40), ROW_Y_M, 2);
    const onRidge = computeLink(emitter, rxStation(cellCenterM(200), ROW_Y_M, 3), 60, terrain, options());
    const inValley = computeLink(emitter, rxStation(cellCenterM(260), ROW_Y_M, 3), 60, terrain, options());
    expect(onRidge.geometricLos).toBe(true);
    expect(inValley.geometricLos).toBe(false);
    expect(inValley.diffractionDb).toBeGreaterThan(onRidge.diffractionDb + 10);
    expect(onRidge.snrDb).toBeGreaterThan(inValley.snrDb + 10);
    expect(onRidge.pd).toBeGreaterThan(inValley.pd);
  });

  it('works for stations outside the map (terrain sampling clamps)', () => {
    const terrain = flatTerrain(50, 50, 80);
    const result = computeLink(txStation(-500, 300, 10), rxStation(2500, 1900, 10), 300, terrain, options({ shadowingEnabled: true }));
    expectNoNaN(result);
    expectBudgetIdentity(result);
  });
});

describe('computeLink: degenerate and very short links', () => {
  it('handles a zero-distance link without NaN', () => {
    const terrain = ridgeAndForest();
    // the sensor's own coverage cell, inside dense forest
    const xM = cellCenterM(80);
    const tx = txStation(xM, ROW_Y_M, 2);
    const rx = rxStation(xM, ROW_Y_M, 3, { antenna: SENTRY_D, azimuthDeg: 135 });
    for (const shadowingEnabled of [false, true]) {
      const result = computeLink(tx, rx, 60, terrain, options({ shadowingEnabled }));
      expectNoNaN(result);
      expectBudgetIdentity(result);
      expect(result.distM).toBe(0);
      expect(result.slantDistM).toBeCloseTo(1, 9); // 1 m of height difference
      expect(result.bearingTxToRxDeg).toBe(0);
      expect(result.bearingRxToTxDeg).toBe(0);
      expect(result.diffractionDb).toBe(0);
      expect(result.diffractionEdges).toEqual([]);
      expect(result.vegetationDb).toBe(0);
      expect(result.vegDistM).toBe(0);
      expect(result.vegLightDistM).toBe(0);
      expect(result.vegDenseDistM).toBe(0);
      expect(result.minFresnelRatio).toBe(Infinity);
      expect(result.minFresnelDistM).toBe(0);
      expect(result.losClear).toBe(true);
      expect(result.geometricLos).toBe(true);
      // FSPL from the clamped (>= 1 m) slant distance: 20 log10(0.001) + 20 log10(60) + 32.44
      expect(result.fsplDb).toBeCloseTo(-60 + 20 * Math.log10(60) + 32.44, 9);
      // both bearings are 0, so the gains follow from the boresight azimuths alone
      expect(result.txGainDbi).toBe(0);
      expect(result.rxGainDbi).toBe(antennaGainDbi(SENTRY_D, 135, 0));
      expect(result.shadowDb).toBe(shadowingEnabled ? shadowingDb(80, 4, 80, 4, 60) : 0);
      expect(result.pd).toBeGreaterThan(0.999);
    }
  });

  it('clamps the free-space term: at least 1 m of distance and never below 0 dB', () => {
    const terrain = flatTerrain(20, 20, 10);
    const tx = txStation(300, 300, 2);
    const coLocated = computeLink(tx, rxStation(300, 300, 2), 20, terrain, options());
    expect(coLocated.slantDistM).toBe(0); // reported unclamped
    // 1 m at 20 MHz would be -1.54 dB by the bare formula
    expect(fsplDb(0.001, 20)).toBeLessThan(0);
    expect(coLocated.fsplDb).toBe(0);
    expect(coLocated.prDbm).toBe(37);

    const halfMetre = computeLink(tx, rxStation(300.5, 300, 2), 300, terrain, options());
    expect(halfMetre.distM).toBeCloseTo(0.5, 12);
    expect(halfMetre.slantDistM).toBeCloseTo(0.5, 12);
    expect(halfMetre.fsplDb).toBeCloseTo(fsplDb(0.001, 300), 9); // as if 1 m apart
    expectNoNaN(halfMetre);
  });

  it('treats a sub-cell link as clear (no interior profile samples)', () => {
    const terrain = ridgeAndForest();
    const tx = txStation(cellCenterM(200) - 8, ROW_Y_M, 2);
    const rx = rxStation(cellCenterM(200) + 8, ROW_Y_M, 3);
    const result = computeLink(tx, rx, 350, terrain, options({ shadowingEnabled: true }));
    expectNoNaN(result);
    expectBudgetIdentity(result);
    expect(result.distM).toBeCloseTo(16, 9);
    expect(result.minFresnelRatio).toBe(Infinity);
    expect(result.losClear).toBe(true);
    expect(result.diffractionDb).toBe(0);
    expect(result.bearingTxToRxDeg).toBeCloseTo(90, 9);
  });

  it('never produces NaN on a sweep of tiny separations', () => {
    const terrain = ridgeAndForest();
    const tx = txStation(cellCenterM(80), ROW_Y_M, 2);
    for (const separationM of [0, 1e-12, 1e-9, 9e-7, 1e-6, 1.1e-6, 1e-3, 0.5, 1, 15, 29.999, 30, 30.001, 45, 60]) {
      for (const angleDeg of [0, 37, 90, 211]) {
        const angleRad = (angleDeg * Math.PI) / 180;
        const rx = rxStation(tx.xM + separationM * Math.sin(angleRad), tx.yM - separationM * Math.cos(angleRad), 3, {
          antenna: SENTRY_D,
          azimuthDeg: 20,
        });
        const result = computeLink(tx, rx, 350, terrain, options({ shadowingEnabled: true }));
        expectNoNaN(result);
        expectBudgetIdentity(result);
        if (separationM < 1e-6) {
          // degenerate: co-located as far as the model is concerned
          expect(result.bearingTxToRxDeg).toBe(0);
          expect(result.bearingRxToTxDeg).toBe(0);
          expect(result.minFresnelRatio).toBe(Infinity);
          expect(result.vegDistM).toBe(0);
          expect(result.vegetationDb).toBe(0);
          expect(result.diffractionEdges).toEqual([]);
        } else if (separationM >= 1e-3) {
          // an ordinary (if very short) link: real bearings, forest under both antennas
          expect(Math.abs(angleDiffDeg(result.bearingTxToRxDeg, angleDeg))).toBeLessThan(1e-3);
          expect(Math.abs(angleDiffDeg(result.bearingRxToTxDeg, angleDeg + 180))).toBeLessThan(1e-3);
          expect(result.vegDistM).toBeGreaterThan(0);
          expect(result.vegDistM).toBeLessThanOrEqual(separationM * (1 + 1e-9));
        }
      }
    }
  });
});

describe('computeLink: reciprocity', () => {
  it('gives the same losses in both directions on a symmetric link', () => {
    const terrain = ridgeAndForest();
    const westXM = cellCenterM(20);
    const eastXM = cellCenterM(380);
    const opts = options({ shadowingEnabled: true });
    for (const freqMhz of [60, 350, 1300]) {
      const forward = computeLink(txStation(westXM, ROW_Y_M, 4), rxStation(eastXM, ROW_Y_M, 4), freqMhz, terrain, opts);
      const reverse = computeLink(txStation(eastXM, ROW_Y_M, 4), rxStation(westXM, ROW_Y_M, 4), freqMhz, terrain, opts);
      expect(reverse.distM).toBeCloseTo(forward.distM, 9);
      expect(reverse.fsplDb).toBeCloseTo(forward.fsplDb, 9);
      expect(reverse.diffractionDb).toBeCloseTo(forward.diffractionDb, 6);
      expect(reverse.vegetationDb).toBeCloseTo(forward.vegetationDb, 9);
      expect(reverse.vegLightDistM).toBeCloseTo(forward.vegLightDistM, 6);
      expect(reverse.vegDenseDistM).toBeCloseTo(forward.vegDenseDistM, 6);
      expect(reverse.shadowDb).toBe(forward.shadowDb);
      expect(reverse.minFresnelRatio).toBeCloseTo(forward.minFresnelRatio, 9);
      expect(reverse.prDbm).toBeCloseTo(forward.prDbm, 6);
      expect(reverse.snrDb).toBeCloseTo(forward.snrDb, 6);
      expect(reverse.losClear).toBe(forward.losClear);
      expect(forward.diffractionDb).toBeGreaterThan(0);
      expect(forward.vegetationDb).toBeGreaterThan(0);
    }
  });

  it('has the same vegetation loss in both directions when profile samples fall on cell boundaries', () => {
    // Dense forest on the even columns; stations on cell corners, so every interior
    // sample lies exactly on a forest / open boundary.
    const terrain = makeTerrain(40, 4, () => 100, (col) => (col % 2 === 0 ? LandCover.DenseForest : LandCover.Open));
    const opts = options();
    for (const [westXM, eastXM] of [[0, 660], [30, 870], [60, 1140]]) {
      const forward = computeLink(txStation(westXM, 45, 3), rxStation(eastXM, 45, 3), 2000, terrain, opts);
      const reverse = computeLink(txStation(eastXM, 45, 3), rxStation(westXM, 45, 3), 2000, terrain, opts);
      expect(forward.vegDistM).toBeGreaterThan(0);
      expect(reverse.vegDistM).toBe(forward.vegDistM);
      expect(reverse.vegDenseDistM).toBe(forward.vegDenseDistM);
      expect(reverse.vegetationDb).toBe(forward.vegetationDb);
      expect(reverse.prDbm).toBeCloseTo(forward.prDbm, 9);
    }
  });

  it('is reciprocal for unequal antenna heights on rough terrain, with mirrored edge roles', () => {
    const terrain = rollingTerrain(256, 256);
    const mapSizeM = 256 * 30;
    const random = mulberry32(777);
    let obstructed = 0;
    for (let n = 0; n < 200; n += 1) {
      const a = { xM: random() * mapSizeM, yM: random() * mapSizeM, heightM: 1 + random() * 40 };
      const b = { xM: random() * mapSizeM, yM: random() * mapSizeM, heightM: 1 + random() * 40 };
      const freqMhz = 30 * 100 ** random();
      const opts = options({ shadowingEnabled: true });
      const forward = computeLink(txStation(a.xM, a.yM, a.heightM), rxStation(b.xM, b.yM, b.heightM), freqMhz, terrain, opts);
      const reverse = computeLink(txStation(b.xM, b.yM, b.heightM), rxStation(a.xM, a.yM, a.heightM), freqMhz, terrain, opts);

      expect(reverse.distM).toBeCloseTo(forward.distM, 9);
      expect(reverse.slantDistM).toBeCloseTo(forward.slantDistM, 9);
      expect(reverse.fsplDb).toBeCloseTo(forward.fsplDb, 9);
      expect(reverse.diffractionDb).toBeCloseTo(forward.diffractionDb, 6);
      expect(reverse.vegetationDb).toBeCloseTo(forward.vegetationDb, 6);
      expect(reverse.vegDistM).toBeCloseTo(forward.vegDistM, 6);
      expect(reverse.shadowDb).toBe(forward.shadowDb);
      expect(reverse.prDbm).toBeCloseTo(forward.prDbm, 6);
      expect(Math.abs(reverse.minFresnelRatio - forward.minFresnelRatio)).toBeLessThan(
        1e-9 * Math.max(1, Math.abs(forward.minFresnelRatio)),
      );
      if (Number.isFinite(forward.minFresnelRatio)) {
        expect(reverse.minFresnelDistM).toBeCloseTo(forward.distM - forward.minFresnelDistM, 6);
      }
      expect(Math.abs(Math.abs(reverse.bearingTxToRxDeg - forward.bearingTxToRxDeg) - 180)).toBeLessThan(1e-9);
      expect(reverse.bearingTxToRxDeg).toBeCloseTo(forward.bearingRxToTxDeg, 9);

      // the same physical edges, with the TX-side and RX-side roles swapped
      expect(reverse.diffractionEdges.length).toBe(forward.diffractionEdges.length);
      const mirroredRole = { main: 'main', txSide: 'rxSide', rxSide: 'txSide' } as const;
      for (const edge of forward.diffractionEdges) {
        const twin = reverse.diffractionEdges.find((candidate) => candidate.role === mirroredRole[edge.role]);
        expect(twin).toBeDefined();
        if (twin === undefined) continue;
        expect(twin.distM).toBeCloseTo(forward.distM - edge.distM, 6);
        expect(twin.v).toBeCloseTo(edge.v, 6);
        expect(twin.lossDb).toBeCloseTo(edge.lossDb, 6);
        expect(twin.groundElevM).toBeCloseTo(edge.groundElevM, 6);
      }
      if (forward.diffractionEdges.length > 0) obstructed += 1;
    }
    expect(obstructed).toBeGreaterThan(80);
  });
});

describe('computeLink: workspace reuse', () => {
  it('gives results identical to calls without a workspace', () => {
    const terrain = rollingTerrain(256, 256);
    const mapSizeM = 256 * 30;
    const random = mulberry32(4242);
    const workspace = createPathProfile(1024);
    const withWorkspace = options({ shadowingEnabled: true, workspace });
    const withoutWorkspace = options({ shadowingEnabled: true });
    let withEdges = 0;
    let withVegetation = 0;
    for (let n = 0; n < 400; n += 1) {
      // mix of long and short paths, so a short path follows a long one in the same buffers
      const reach = n % 3 === 0 ? 0.05 : 1;
      const txXM = random() * mapSizeM;
      const txYM = random() * mapSizeM;
      const tx = txStation(txXM, txYM, 1 + random() * 20);
      const rx = rxStation(
        txXM + (random() - 0.5) * mapSizeM * reach,
        txYM + (random() - 0.5) * mapSizeM * reach,
        1 + random() * 20,
        { antenna: SENTRY_D, azimuthDeg: random() * 360 },
      );
      const freqMhz = 30 * 100 ** random();
      const reused = computeLink(tx, rx, freqMhz, terrain, withWorkspace);
      const fresh = computeLink(tx, rx, freqMhz, terrain, withoutWorkspace);
      expect(reused).toEqual(fresh);
      expectNoNaN(reused);
      if (reused.diffractionEdges.length > 0) withEdges += 1;
      if (reused.vegetationDb > 0) withVegetation += 1;
    }
    expect(withEdges).toBeGreaterThan(100);
    expect(withVegetation).toBeGreaterThan(50);
    expect(withWorkspace.workspace).toBe(workspace);
  });

  it('grows a workspace that is too small, in place, and still gives identical results', () => {
    const terrain = ridgeAndForest();
    const tx = txStation(cellCenterM(20), ROW_Y_M, 2);
    const rx = rxStation(cellCenterM(380), ROW_Y_M, 3);
    const workspace = createPathProfile(2);
    const opts = options({ workspace });
    const reused = computeLink(tx, rx, 350, terrain, opts);
    const fresh = computeLink(tx, rx, 350, terrain, options());
    expect(reused).toEqual(fresh);
    expect(opts.workspace).toBe(workspace);
    expect(pathProfileCapacity(workspace)).toBeGreaterThanOrEqual(361);
    expect(workspace.count).toBe(361);
    // and the grown buffers are reused by the next call
    const distArray = workspace.distM;
    computeLink(tx, rxStation(cellCenterM(300), ROW_Y_M, 3), 350, terrain, opts);
    expect(workspace.distM).toBe(distArray);
    expect(workspace.count).toBe(281);
  });

  it('leaves the result independent of the workspace afterwards', () => {
    const terrain = ridgeAndForest();
    const workspace = createPathProfile(512);
    const opts = options({ workspace });
    const first = computeLink(txStation(cellCenterM(20), ROW_Y_M, 2), rxStation(cellCenterM(380), ROW_Y_M, 3), 350, terrain, opts);
    const snapshot = JSON.stringify(first);
    computeLink(txStation(cellCenterM(150), ROW_Y_M, 9), rxStation(cellCenterM(250), ROW_Y_M, 9), 60, terrain, opts);
    expect(JSON.stringify(first)).toBe(snapshot);
  });
});
