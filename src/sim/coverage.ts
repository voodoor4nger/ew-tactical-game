/**
 * Coverage raster: the SNR (dB) a receiver would see from a transmitter of a given
 * threat profile standing at each cell centre.
 *
 * `CoverageBackend` is the seam for alternative implementations (WebGL / WebGPU):
 * the worker only talks to this interface. `CpuCoverageBackend` is the reference
 * implementation; it calls `computeLink` for every cell, so the physics has a single
 * source of truth in src/rf/.
 */
import type { LinkOptions, PathProfile, Station, Terrain, VegetationTable } from '../data/types';
import { computeLink } from '../rf/linkBudget';
import { createPathProfile, profileSampleCount } from '../rf/profile';
import { shadowingDb } from '../rf/shadowing';
import { cellCenterXM, cellCenterYM, worldToCol, worldToRow } from '../terrain/sample';
import type { CoverageRequest } from './messages';
import type { LatticeRowSpan } from './progressive';

export interface CoverageBackend {
  /** Short identifier for logs and reports, e.g. 'cpu'. */
  readonly name: string;
  /**
   * Compute the cells of a run of lattice rows that earlier passes have not computed
   * (cells (col, row) with col % stride == 0 and row % stride == 0, minus those with
   * col % skipStride == 0 and row % skipStride == 0 when skipStride > 0), writing
   * the SNR in dB into the full-resolution raster `outSnrDb` (row-major, widthCells *
   * heightCells) at index row * widthCells + col. Other entries must not be touched.
   *
   * Returns the number of cells computed, synchronously or as a promise. The same
   * `terrain` and `vegetation` objects are passed for every call until the worker is
   * re-initialised, so a backend may cache derived data (textures) by identity.
   */
  computeRows(
    terrain: Terrain,
    vegetation: VegetationTable,
    request: CoverageRequest,
    rows: LatticeRowSpan,
    outSnrDb: Float32Array,
  ): number | Promise<number>;
  /** Release backend resources. Optional. */
  dispose?(): void;
}

/** The omni transmit station of a coverage request, standing at (xM, yM). */
export function coverageTxStation(request: CoverageRequest, xM: number, yM: number): Station {
  return {
    xM,
    yM,
    antennaHeightM: request.antennaHeightM,
    antenna: { kind: 'omni', gainDbi: request.antennaGainDbi },
    txPowerDbm: request.txPowerDbm,
  };
}

/** The link options of a coverage request. */
export function coverageLinkOptions(
  request: CoverageRequest,
  vegetation: VegetationTable,
  workspace?: PathProfile,
): LinkOptions {
  const options: LinkOptions = {
    bandwidthHz: request.bandwidthHz,
    vegetation,
    shadowingEnabled: request.shadowingEnabled,
    miscLossDb: request.miscLossDb,
  };
  if (request.externalNoise !== undefined && request.externalNoise !== 'none') options.externalNoise = request.externalNoise;
  if (workspace !== undefined) options.workspace = workspace;
  return options;
}

/** CPU reference backend: one `computeLink` call per cell with a reused profile workspace. */
export class CpuCoverageBackend implements CoverageBackend {
  readonly name = 'cpu';

  private workspace: PathProfile | null = null;

  computeRows(
    terrain: Terrain,
    vegetation: VegetationTable,
    request: CoverageRequest,
    rows: LatticeRowSpan,
    outSnrDb: Float32Array,
  ): number {
    const widthCells = terrain.widthCells;
    const heightCells = terrain.heightCells;
    const stride = rows.stride;
    const skipStride = rows.skipStride;

    if (this.workspace === null) {
      // Long enough for the map diagonal; computeLink grows it if it ever is not.
      const diagonalM = Math.hypot(widthCells, heightCells) * terrain.cellSizeM;
      this.workspace = createPathProfile(profileSampleCount(diagonalM, terrain.cellSizeM));
    }
    const rx = request.rx;
    const freqMhz = request.freqMhz;
    const tx = coverageTxStation(request, 0, 0);
    const options = coverageLinkOptions(request, vegetation, this.workspace);

    let cellsComputed = 0;
    const latticeRowEnd = rows.rowStart + rows.rowCount;
    for (let latticeRow = rows.rowStart; latticeRow < latticeRowEnd; latticeRow += 1) {
      const row = latticeRow * stride;
      if (row >= heightCells) break;
      const rowIsOnCoarserLattice = skipStride > 0 && row % skipStride === 0;
      tx.yM = cellCenterYM(terrain, row);
      const rowOffset = row * widthCells;
      for (let col = 0; col < widthCells; col += stride) {
        if (rowIsOnCoarserLattice && col % skipStride === 0) continue;
        tx.xM = cellCenterXM(terrain, col);
        outSnrDb[rowOffset + col] = computeLink(tx, rx, freqMhz, terrain, options).snrDb;
        cellsComputed += 1;
      }
    }
    return cellsComputed;
  }
}

/**
 * Median (shadowing-free) SNR of a coverage raster that was computed with shadowing
 * on, for the cells of the stride-`stride` lattice (cells with col % stride == 0 and
 * row % stride == 0); other entries of `outSnrDb` are left alone.
 *
 * The link budget subtracts the deterministic shadowing term of each link
 * (`shadowingDb` of the transmitter cell, the receiver cell and the frequency band),
 * so adding the same term back gives the SNR the link would have without shadowing,
 * which is the median of the log-normal model. The Pd = 0.5 isoline of the shadowed
 * raster itself is speckle; the isoline of this field is a readable line.
 *
 * Valid for rasters computed with the default shadowing sigma, as coverage requests are.
 */
export function medianSnrLattice(
  snrDb: Float32Array,
  terrain: Terrain,
  request: CoverageRequest,
  stride: number,
  outSnrDb: Float32Array = new Float32Array(snrDb.length),
): Float32Array {
  const widthCells = terrain.widthCells;
  const heightCells = terrain.heightCells;
  const rxCol = worldToCol(terrain, request.rx.xM);
  const rxRow = worldToRow(terrain, request.rx.yM);
  const freqMhz = request.freqMhz;
  for (let row = 0; row < heightCells; row += stride) {
    const rowOffset = row * widthCells;
    for (let col = 0; col < widthCells; col += stride) {
      const index = rowOffset + col;
      outSnrDb[index] = snrDb[index] + shadowingDb(col, row, rxCol, rxRow, freqMhz);
    }
  }
  return outSnrDb;
}

/**
 * Full-resolution coverage in one go with the given backend (default: CPU). For
 * tests and non-progressive callers.
 */
export async function computeCoverage(
  terrain: Terrain,
  vegetation: VegetationTable,
  request: CoverageRequest,
  backend: CoverageBackend = new CpuCoverageBackend(),
): Promise<Float32Array> {
  const snrDb = new Float32Array(terrain.widthCells * terrain.heightCells);
  await backend.computeRows(
    terrain,
    vegetation,
    request,
    { stride: 1, skipStride: 0, rowStart: 0, rowCount: terrain.heightCells },
    snrDb,
  );
  return snrDb;
}
