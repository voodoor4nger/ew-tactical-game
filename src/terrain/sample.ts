/**
 * Terrain raster sampling. Pure functions, no DOM or rendering dependencies:
 * used by the physics in src/rf/, by the sim worker and by unit tests.
 *
 * Raster samples sit at cell centres, so world position (xM, yM) maps to the
 * continuous raster coordinate (xM / cellSizeM - 0.5, yM / cellSizeM - 0.5).
 */
import type { Terrain } from '../data/types';

/** Row-major raster index of cell (col, row). No bounds check. */
export function cellIndex(terrain: Terrain, col: number, row: number): number {
  return row * terrain.widthCells + col;
}

export function mapWidthM(terrain: Terrain): number {
  return terrain.widthCells * terrain.cellSizeM;
}

export function mapHeightM(terrain: Terrain): number {
  return terrain.heightCells * terrain.cellSizeM;
}

/** True when the world position lies inside the map rectangle. */
export function isInsideMap(terrain: Terrain, xM: number, yM: number): boolean {
  return xM >= 0 && yM >= 0 && xM < mapWidthM(terrain) && yM < mapHeightM(terrain);
}

/** Column of the cell containing world x, clamped to the map. */
export function worldToCol(terrain: Terrain, xM: number): number {
  const col = Math.floor(xM / terrain.cellSizeM);
  if (col < 0) return 0;
  const maxCol = terrain.widthCells - 1;
  return col > maxCol ? maxCol : col;
}

/** Row of the cell containing world y, clamped to the map. */
export function worldToRow(terrain: Terrain, yM: number): number {
  const row = Math.floor(yM / terrain.cellSizeM);
  if (row < 0) return 0;
  const maxRow = terrain.heightCells - 1;
  return row > maxRow ? maxRow : row;
}

/** World x of the centre of column `col` (m). */
export function cellCenterXM(terrain: Terrain, col: number): number {
  return (col + 0.5) * terrain.cellSizeM;
}

/** World y of the centre of row `row` (m). */
export function cellCenterYM(terrain: Terrain, row: number): number {
  return (row + 0.5) * terrain.cellSizeM;
}

/**
 * Ground elevation (m above datum) at a world position by bilinear interpolation
 * of the four surrounding cell-centre samples. Positions outside the ring of
 * outermost cell centres are clamped to it (no extrapolation).
 */
export function sampleElevationM(terrain: Terrain, xM: number, yM: number): number {
  const widthCells = terrain.widthCells;
  const heightCells = terrain.heightCells;
  const elevationM = terrain.elevationM;

  let u = xM / terrain.cellSizeM - 0.5;
  let v = yM / terrain.cellSizeM - 0.5;
  const maxU = widthCells - 1;
  const maxV = heightCells - 1;
  if (u < 0) u = 0;
  else if (u > maxU) u = maxU;
  if (v < 0) v = 0;
  else if (v > maxV) v = maxV;

  const col0 = Math.floor(u);
  const row0 = Math.floor(v);
  const col1 = col0 < maxU ? col0 + 1 : col0;
  const row1 = row0 < maxV ? row0 + 1 : row0;
  const fracU = u - col0;
  const fracV = v - row0;

  const rowOffset0 = row0 * widthCells;
  const rowOffset1 = row1 * widthCells;
  const e00 = elevationM[rowOffset0 + col0];
  const e10 = elevationM[rowOffset0 + col1];
  const e01 = elevationM[rowOffset1 + col0];
  const e11 = elevationM[rowOffset1 + col1];

  const top = e00 + (e10 - e00) * fracU;
  const bottom = e01 + (e11 - e01) * fracU;
  return top + (bottom - top) * fracV;
}

/** Land-cover class (`LandCover` value) of the cell containing a world position (nearest cell, clamped). */
export function sampleLandCover(terrain: Terrain, xM: number, yM: number): number {
  return terrain.landCover[worldToRow(terrain, yM) * terrain.widthCells + worldToCol(terrain, xM)];
}
