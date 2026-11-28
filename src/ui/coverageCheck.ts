/**
 * Cross-check of a coverage raster against the reference physics: recomputes a
 * sample of cells with `computeLink` on the calling thread and reports the largest
 * difference. Pure (no DOM); the overlay controller publishes it as the
 * 'coverageCheck' debug probe so a browser test can verify what the worker delivered.
 *
 * The stations and options are built here from the catalogue (not taken from the
 * coverage request), so the check also covers the request the UI sent.
 */
import { linkOptionsFor, threatStation } from '../data/stations';
import type { GameData, Station, Terrain, ThreatType } from '../data/types';
import { computeLink } from '../rf/linkBudget';
import { cellCenterXM, cellCenterYM } from '../terrain/sample';

export interface CoverageCheckResult {
  /** Number of cells recomputed. */
  readonly sampleCount: number;
  /** Largest |raster - computeLink| over the sample (dB). Values are compared as 32-bit floats. */
  readonly maxAbsDiffDb: number;
  /** Cell with the largest difference. */
  readonly worstCol: number;
  readonly worstRow: number;
  readonly worstRasterDb: number;
  readonly worstExpectedDb: number;
  /** Smallest and largest SNR among the recomputed cells (dB): shows the sample is not trivial. */
  readonly minExpectedDb: number;
  readonly maxExpectedDb: number;
}

/**
 * Recomputes `sampleCount` cells spread over the whole raster (a fixed
 * pseudo-random sequence) and compares them with `snrDb`.
 *
 * @param snrDb             full-resolution coverage raster (SNR in dB, row-major)
 * @param rx                the receiving station the raster was requested for
 * @param threat            the threat profile the raster was requested for
 * @param shadowingEnabled  the shadowing setting the raster was requested with
 */
export function checkCoverageRaster(
  snrDb: Float32Array,
  terrain: Terrain,
  data: GameData,
  rx: Station,
  threat: ThreatType,
  shadowingEnabled: boolean,
  sampleCount = 400,
): CoverageCheckResult {
  const cellCount = terrain.widthCells * terrain.heightCells;
  if (snrDb.length !== cellCount) {
    throw new Error(`checkCoverageRaster: raster has ${snrDb.length} values, the terrain ${cellCount} cells`);
  }
  const options = linkOptionsFor(threat, data, shadowingEnabled);
  const tx = threatStation(threat, 0, 0);
  let maxAbsDiffDb = 0;
  let worstIndex = 0;
  let worstExpectedDb = Number.NaN;
  let minExpectedDb = Number.POSITIVE_INFINITY;
  let maxExpectedDb = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < sampleCount; i += 1) {
    // Knuth's multiplicative hash scatters the sample over the raster.
    const index = Math.imul(i + 1, 2654435761) % cellCount;
    const cell = index < 0 ? index + cellCount : index;
    const col = cell % terrain.widthCells;
    const row = (cell - col) / terrain.widthCells;
    tx.xM = cellCenterXM(terrain, col);
    tx.yM = cellCenterYM(terrain, row);
    const expectedDb = Math.fround(computeLink(tx, rx, threat.nominalFreqMhz, terrain, options).snrDb);
    if (expectedDb < minExpectedDb) minExpectedDb = expectedDb;
    if (expectedDb > maxExpectedDb) maxExpectedDb = expectedDb;
    const diffDb = Math.abs(expectedDb - snrDb[cell]);
    // `!(diff <= max)` also catches a NaN on either side.
    if (!(diffDb <= maxAbsDiffDb)) {
      maxAbsDiffDb = Number.isNaN(diffDb) ? Number.POSITIVE_INFINITY : diffDb;
      worstIndex = cell;
      worstExpectedDb = expectedDb;
    }
  }
  const worstCol = worstIndex % terrain.widthCells;
  return {
    sampleCount,
    maxAbsDiffDb,
    worstCol,
    worstRow: (worstIndex - worstCol) / terrain.widthCells,
    worstRasterDb: snrDb[worstIndex],
    worstExpectedDb,
    minExpectedDb,
    maxExpectedDb,
  };
}
