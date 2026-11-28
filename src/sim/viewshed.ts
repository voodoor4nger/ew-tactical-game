/**
 * Viewshed: geometric line of sight between an observer antenna and the top of a
 * target standing at each cell centre.
 *
 * The path geometry is the link budget's (src/rf/profile.ts, `buildPathProfile`),
 * with the target as the TX end and the observer as the RX end: samples spaced at
 * most one cell apart along the straight line, bilinear ground, earth bulge for
 * k = 4/3, a straight ray between the two antenna tips. A cell is visible when the
 * ray is strictly above terrain + bulge at every interior sample. The arithmetic
 * mirrors `buildPathProfile` expression by expression, so the result is identical
 * to `computeLink(target, observer, ...).geometricLos` (see tests/sim-viewshed).
 *
 * Pure functions: no DOM, no worker globals, no allocation per cell.
 */
import type { Terrain } from '../data/types';
import { DEGENERATE_LINK_DIST_M } from '../rf/linkBudget';
import { DEFAULT_K_FACTOR, earthBulgeM, profileSampleCount } from '../rf/profile';
import { cellCenterXM, cellCenterYM, sampleElevationM } from '../terrain/sample';
import type { ViewshedRequest } from './messages';
import type { LatticeRowSpan } from './progressive';

/**
 * True when the straight ray from the top of a target at (targetXM, targetYM) to the
 * observer antenna clears terrain + earth bulge at every interior profile sample.
 * `observerAntennaElevM` is the observer's antenna elevation above datum (ground at
 * the observer + mast height). Exits on the first obstruction.
 */
export function hasGeometricLos(
  terrain: Terrain,
  targetXM: number,
  targetYM: number,
  targetHeightM: number,
  observerXM: number,
  observerYM: number,
  observerAntennaElevM: number,
  kFactor: number = DEFAULT_K_FACTOR,
): boolean {
  const dxM = observerXM - targetXM;
  const dyM = observerYM - targetYM;
  const totalDistM = Math.sqrt(dxM * dxM + dyM * dyM);
  if (totalDistM < DEGENERATE_LINK_DIST_M) return true;

  const lastIndex = profileSampleCount(totalDistM, terrain.cellSizeM) - 1;
  const targetTopElevM = sampleElevationM(terrain, targetXM, targetYM) + targetHeightM;
  const antennaRiseM = observerAntennaElevM - targetTopElevM;

  // Sample positions are interpolated from the same canonical end of the path as in
  // buildPathProfile (the end with the smaller yM, then the smaller xM), so the
  // ground samples are bit-identical to the link budget's whichever way the link runs.
  const targetIsOrigin =
    targetYM < observerYM || (targetYM === observerYM && targetXM <= observerXM);
  const originXM = targetIsOrigin ? targetXM : observerXM;
  const originYM = targetIsOrigin ? targetYM : observerYM;
  const spanXM = targetIsOrigin ? dxM : -dxM;
  const spanYM = targetIsOrigin ? dyM : -dyM;

  for (let i = 1; i < lastIndex; i += 1) {
    const fraction = i / lastIndex;
    const originFraction = (targetIsOrigin ? i : lastIndex - i) / lastIndex;
    const d1M = totalDistM * fraction;
    const groundElevM = sampleElevationM(
      terrain,
      originXM + spanXM * originFraction,
      originYM + spanYM * originFraction,
    );
    const rayElevM = targetTopElevM + antennaRiseM * fraction;
    const clearanceM = rayElevM - (groundElevM + earthBulgeM(d1M, totalDistM - d1M, kFactor));
    if (!(clearanceM > 0)) return false;
  }
  return true;
}

/**
 * Compute the cells of a run of lattice rows that earlier passes have not computed,
 * writing 1 (visible) or 0 into the full-resolution raster `outVisible` (row-major,
 * widthCells * heightCells). Returns the number of cells computed.
 */
export function computeViewshedRows(
  terrain: Terrain,
  request: ViewshedRequest,
  rows: LatticeRowSpan,
  outVisible: Uint8Array,
): number {
  const widthCells = terrain.widthCells;
  const heightCells = terrain.heightCells;
  const stride = rows.stride;
  const skipStride = rows.skipStride;
  const observerXM = request.observerXM;
  const observerYM = request.observerYM;
  const targetHeightM = request.targetHeightM;
  const observerAntennaElevM =
    sampleElevationM(terrain, observerXM, observerYM) + request.observerAntennaHeightM;

  let cellsComputed = 0;
  const latticeRowEnd = rows.rowStart + rows.rowCount;
  for (let latticeRow = rows.rowStart; latticeRow < latticeRowEnd; latticeRow += 1) {
    const row = latticeRow * stride;
    if (row >= heightCells) break;
    const rowIsOnCoarserLattice = skipStride > 0 && row % skipStride === 0;
    const targetYM = cellCenterYM(terrain, row);
    const rowOffset = row * widthCells;
    for (let col = 0; col < widthCells; col += stride) {
      if (rowIsOnCoarserLattice && col % skipStride === 0) continue;
      outVisible[rowOffset + col] = hasGeometricLos(
        terrain,
        cellCenterXM(terrain, col),
        targetYM,
        targetHeightM,
        observerXM,
        observerYM,
        observerAntennaElevM,
      )
        ? 1
        : 0;
      cellsComputed += 1;
    }
  }
  return cellsComputed;
}

/** Full-resolution viewshed in one go (1 = visible, 0 = not). For tests and non-progressive callers. */
export function computeViewshed(terrain: Terrain, request: ViewshedRequest): Uint8Array {
  const visible = new Uint8Array(terrain.widthCells * terrain.heightCells);
  computeViewshedRows(
    terrain,
    request,
    { stride: 1, skipStride: 0, rowStart: 0, rowCount: terrain.heightCells },
    visible,
  );
  return visible;
}
