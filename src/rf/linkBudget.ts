/**
 * Link budget: received power, noise floor, SNR and probability of detection for
 * one TX -> RX link over terrain.
 *
 * Pure functions, no DOM / rendering / worker dependencies: the same code runs on
 * the main thread, in the sim worker and in unit tests.
 */
import type { DiffractionEdge, LinkOptions, LinkResult, Station, Terrain } from '../data/types';
import { sampleElevationM, worldToCol, worldToRow } from '../terrain/sample';
import { antennaGainDbi, bearingDeg } from './antenna';
import { MAX_DEYGOUT_EDGES, deygoutDiffraction } from './diffraction';
import { FRESNEL_CLEARANCE_THRESHOLD, minFresnelClearance } from './fresnel';
import { fsplDb } from './fspl';
import { externalNoiseFigureDb, systemNoiseFloorDbm } from './noise';
import {
  DEFAULT_K_FACTOR,
  buildPathProfile,
  ensurePathProfileCapacity,
  profileSampleCount,
} from './profile';
import { DEFAULT_SHADOWING_SIGMA_DB, shadowingDb } from './shadowing';
import { vegetationAlongProfile } from './vegetation';

/** Thermal noise power density kT at the reference temperature T0 = 290 K (dBm/Hz). */
export const THERMAL_NOISE_DBM_PER_HZ = -174;

/** Slope parameter of the logistic detection curve (dB). */
export const DETECTION_LOGISTIC_SCALE_DB = 1.5;

/** Below this horizontal distance (m) a link is treated as degenerate (co-located stations). */
export const DEGENERATE_LINK_DIST_M = 1e-6;

/** The free-space term never uses a slant distance shorter than this (m). */
export const MIN_FSPL_DIST_M = 1;

/**
 * Receiver noise floor (dBm).
 *
 *   N_dBm = -174 + 10 log10(BW_Hz) + NF_dB
 *
 * Source: thermal noise power kTB; at the reference temperature T0 = 290 K (the
 * reference used for noise figures, e.g. in Recommendation ITU-R P.372, "Radio
 * noise"), kT = -174 dBm/Hz. NF is the receiver noise figure. External (man-made,
 * galactic) noise is not modelled.
 */
export function noiseFloorDbm(bandwidthHz: number, noiseFigureDb: number): number {
  return THERMAL_NOISE_DBM_PER_HZ + 10 * Math.log10(bandwidthHz) + noiseFigureDb;
}

/**
 * Probability of detection: logistic in SNR,
 *
 *   Pd = 1 / (1 + exp(-(SNR - SNR_req) / 1.5))
 *
 * so Pd = 0.5 at SNR = SNR_req. A game model from the spec, not a detection-theory
 * result.
 */
export function detectionProbability(snrDb: number, snrReqDb: number): number {
  return 1 / (1 + Math.exp(-(snrDb - snrReqDb) / DETECTION_LOGISTIC_SCALE_DB));
}

/**
 * Full link budget of the link `tx` -> `rx` at `freqMhz` over `terrain`.
 *
 *   Pr_dBm = Pt_dBm + Gt_dBi + Gr_dBi - FSPL - L_diff - L_veg - L_shadow - L_misc
 *   SNR_dB = Pr_dBm - N_dBm,   Pd = logistic(SNR - SNR_req)
 *
 * Geometry: the horizontal distance drives the terrain profile, the Fresnel
 * clearance and the diffraction geometry; the free-space term uses the 3-D slant
 * distance between the antenna tips, clamped to at least 1 m, and is itself clamped
 * to at least 0 dB. `slantDistM` in the result is the unclamped geometric value.
 *
 * Clearance: `minFresnelRatio` is the minimum over the interior profile samples of
 * (ray clearance above terrain + earth bulge) / (first Fresnel zone radius);
 * losClear = ratio >= 0.6, geometricLos = ratio > 0.
 *
 * Shadowing is the deterministic signed term of `shadowingDb` for the two stations'
 * terrain cells, exactly 0 when `opts.shadowingEnabled` is false.
 *
 * A degenerate link (horizontal distance below 1e-6 m, e.g. the coverage cell the
 * sensor itself stands in) has no diffraction, no vegetation loss, an infinite
 * Fresnel ratio, clear LOS and both bearings 0; it never produces NaN.
 *
 * Throws when `tx.txPowerDbm`, `rx.noiseFigureDb` or `rx.snrReqDb` is undefined, or
 * when `freqMhz` or `opts.bandwidthHz` is not a positive finite number.
 *
 * Hot path: pass `opts.workspace` (see `createPathProfile`) to make the call free
 * of typed-array allocations; it is grown in place when too small. The per-sample
 * loops allocate nothing.
 */
export function computeLink(
  tx: Station,
  rx: Station,
  freqMhz: number,
  terrain: Terrain,
  opts: LinkOptions,
): LinkResult {
  const txPowerDbm = tx.txPowerDbm;
  const noiseFigureDb = rx.noiseFigureDb;
  const snrReqDb = rx.snrReqDb;
  if (txPowerDbm === undefined) {
    throw new Error('computeLink: tx.txPowerDbm is required on the transmitting station');
  }
  if (noiseFigureDb === undefined) {
    throw new Error('computeLink: rx.noiseFigureDb is required on the receiving station');
  }
  if (snrReqDb === undefined) {
    throw new Error('computeLink: rx.snrReqDb is required on the receiving station');
  }
  if (!(freqMhz > 0) || freqMhz === Infinity) {
    throw new Error(`computeLink: freqMhz must be a positive finite number, got ${freqMhz}`);
  }
  const bandwidthHz = opts.bandwidthHz;
  if (!(bandwidthHz > 0) || bandwidthHz === Infinity) {
    throw new Error(`computeLink: opts.bandwidthHz must be a positive finite number, got ${bandwidthHz}`);
  }

  const miscLossDb = opts.miscLossDb ?? 0;
  const kFactor = opts.kFactor ?? DEFAULT_K_FACTOR;
  const shadowingSigmaDb = opts.shadowingSigmaDb ?? DEFAULT_SHADOWING_SIGMA_DB;
  const maxDiffractionEdges = opts.maxDiffractionEdges ?? MAX_DEYGOUT_EDGES;

  const dxM = rx.xM - tx.xM;
  const dyM = rx.yM - tx.yM;
  const distM = Math.sqrt(dxM * dxM + dyM * dyM);

  let txAntennaElevM: number;
  let rxAntennaElevM: number;
  let bearingTxToRxDeg = 0;
  let bearingRxToTxDeg = 0;
  let minFresnelRatio = Infinity;
  let minFresnelDistM = 0;
  let diffractionDb = 0;
  let diffractionEdges: DiffractionEdge[];
  let vegetationDb = 0;
  let vegDistM = 0;
  let vegLightDistM = 0;
  let vegDenseDistM = 0;

  if (distM < DEGENERATE_LINK_DIST_M) {
    // Co-located stations: no profile, no terrain terms.
    txAntennaElevM = sampleElevationM(terrain, tx.xM, tx.yM) + tx.antennaHeightM;
    rxAntennaElevM = sampleElevationM(terrain, rx.xM, rx.yM) + rx.antennaHeightM;
    diffractionEdges = [];
  } else {
    const workspace = opts.workspace;
    if (workspace !== undefined) {
      ensurePathProfileCapacity(workspace, profileSampleCount(distM, terrain.cellSizeM));
    }
    const profile = buildPathProfile(tx, rx, terrain, kFactor, workspace);
    txAntennaElevM = profile.txAntennaElevM;
    rxAntennaElevM = profile.rxAntennaElevM;
    bearingTxToRxDeg = bearingDeg(tx.xM, tx.yM, rx.xM, rx.yM);
    bearingRxToTxDeg = bearingDeg(rx.xM, rx.yM, tx.xM, tx.yM);

    const clearance = minFresnelClearance(profile, freqMhz);
    minFresnelRatio = clearance.minRatio;
    minFresnelDistM = clearance.minRatioDistM;

    const diffraction = deygoutDiffraction(profile, freqMhz, maxDiffractionEdges);
    diffractionDb = diffraction.totalLossDb;
    diffractionEdges = diffraction.edges;

    const vegetation = vegetationAlongProfile(profile, opts.vegetation, freqMhz);
    vegetationDb = vegetation.lossDb;
    vegDistM = vegetation.vegDistM;
    vegLightDistM = vegetation.lightDistM;
    vegDenseDistM = vegetation.denseDistM;
  }

  // Free-space loss over the 3-D slant distance between the antenna tips.
  const antennaRiseM = rxAntennaElevM - txAntennaElevM;
  const slantDistM = Math.sqrt(distM * distM + antennaRiseM * antennaRiseM);
  const fsplDistM = slantDistM > MIN_FSPL_DIST_M ? slantDistM : MIN_FSPL_DIST_M;
  const rawFsplDb = fsplDb(fsplDistM / 1000, freqMhz);
  const freeSpaceLossDb = rawFsplDb > 0 ? rawFsplDb : 0;

  const txGainDbi = antennaGainDbi(tx.antenna, tx.azimuthDeg ?? 0, bearingTxToRxDeg);
  const rxGainDbi = antennaGainDbi(rx.antenna, rx.azimuthDeg ?? 0, bearingRxToTxDeg);

  const shadowDb = opts.shadowingEnabled
    ? shadowingDb(
        worldToCol(terrain, tx.xM),
        worldToRow(terrain, tx.yM),
        worldToCol(terrain, rx.xM),
        worldToRow(terrain, rx.yM),
        freqMhz,
        shadowingSigmaDb,
      )
    : 0;

  const prDbm =
    txPowerDbm +
    txGainDbi +
    rxGainDbi -
    freeSpaceLossDb -
    diffractionDb -
    vegetationDb -
    shadowDb -
    miscLossDb;
  // With no external noise this is exactly noiseFloorDbm(bandwidthHz, noiseFigureDb).
  const externalNoise = opts.externalNoise ?? 'none';
  const noiseDbm =
    externalNoise === 'none'
      ? noiseFloorDbm(bandwidthHz, noiseFigureDb)
      : systemNoiseFloorDbm(bandwidthHz, noiseFigureDb, freqMhz, externalNoise);
  const snrDb = prDbm - noiseDbm;

  const result: LinkResult = {
    freqMhz,
    distM,
    slantDistM,
    bearingTxToRxDeg,
    bearingRxToTxDeg,

    txPowerDbm,
    txGainDbi,
    rxGainDbi,
    fsplDb: freeSpaceLossDb,
    diffractionDb,
    diffractionEdges,
    vegetationDb,
    vegDistM,
    vegLightDistM,
    vegDenseDistM,
    shadowDb,
    miscLossDb,

    prDbm,
    noiseDbm,
    bandwidthHz,
    snrDb,
    snrReqDb,
    pd: detectionProbability(snrDb, snrReqDb),

    losClear: minFresnelRatio >= FRESNEL_CLEARANCE_THRESHOLD,
    geometricLos: minFresnelRatio > 0,
    minFresnelRatio,
    minFresnelDistM,
  };
  if (externalNoise !== 'none') result.externalNoiseFaDb = externalNoiseFigureDb(freqMhz, externalNoise);
  return result;
}
