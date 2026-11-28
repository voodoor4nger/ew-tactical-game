/**
 * Scenario emitter placement.
 *
 * The terrain is procedural, so a scenario cannot name exact emitter cells: each
 * scenario emitter has a nominal position plus a snap rule (`EmitterSnapRule`)
 * that adapts it to whatever terrain the seed produced. Everything here is a pure
 * function of its arguments (no DOM, no randomness), so the same terrain always
 * gives the same emitter positions.
 *
 * Snap rules
 *   'none'        the nominal position, untouched (airborne emitters)
 *   'land'        centre of the nearest cell that is not water
 *   'denseForest' centre of the nearest dense-forest cell that is well inside the
 *                 forest: every cell within FOREST_INTERIOR_RADIUS_M (a square
 *                 window) is dense forest. Falls back to any dense-forest cell,
 *                 then light woodland, then land.
 *   'masked'      centre of the most terrain-sheltered land cell within
 *                 MASKED_SEARCH_RADIUS_M of the nominal position: the cell with
 *                 the lowest topographic position index (TPI), ties broken by
 *                 distance to the nominal position. Falls back to 'land' when
 *                 there is no land cell in range.
 *
 * "Nearest" is measured from the nominal position to cell centres; exact ties go
 * to the first cell in row-major order.
 */
import { LandCover } from '../data/types';
import type { Emitter, EmitterSnapRule, Scenario, Terrain, ThreatType } from '../data/types';
import { cellCenterXM, cellCenterYM } from '../terrain/sample';

/** A dense-forest cell is "well inside the forest" when all cells within this distance are dense forest (m). */
export const FOREST_INTERIOR_RADIUS_M = 90;
/** The 'masked' rule searches land cells within this distance of the nominal position (m). */
export const MASKED_SEARCH_RADIUS_M = 1500;
/** Half-side of the square neighbourhood whose mean elevation the TPI compares a cell with (m). */
export const TPI_RADIUS_M = 600;

/** A world position (m). */
export interface PositionM {
  xM: number;
  yM: number;
}

/**
 * Summed-area table of a per-cell value: `table[(row) * (widthCells + 1) + col]`
 * is the sum over all cells above and to the left of (col, row), exclusive.
 */
function summedAreaTable(
  terrain: Terrain,
  valueAtIndex: (index: number) => number,
): Float64Array {
  const widthCells = terrain.widthCells;
  const heightCells = terrain.heightCells;
  const stride = widthCells + 1;
  const table = new Float64Array(stride * (heightCells + 1));
  for (let row = 0; row < heightCells; row += 1) {
    let rowSum = 0;
    const outOffset = (row + 1) * stride;
    const aboveOffset = row * stride;
    const cellOffset = row * widthCells;
    for (let col = 0; col < widthCells; col += 1) {
      rowSum += valueAtIndex(cellOffset + col);
      table[outOffset + col + 1] = table[aboveOffset + col + 1] + rowSum;
    }
  }
  return table;
}

/** Sum of the table's value over the inclusive cell rectangle [col0, col1] x [row0, row1]. */
function windowSum(
  table: Float64Array,
  stride: number,
  col0: number,
  row0: number,
  col1: number,
  row1: number,
): number {
  return (
    table[(row1 + 1) * stride + col1 + 1] -
    table[row0 * stride + col1 + 1] -
    table[(row1 + 1) * stride + col0] +
    table[row0 * stride + col0]
  );
}

function radiusCellsFor(radiusM: number, cellSizeM: number): number {
  return Math.max(1, Math.round(radiusM / cellSizeM));
}

/**
 * Topographic position index of every cell (m): the cell's elevation minus the
 * mean elevation of the square neighbourhood of half-side `radiusM` around it
 * (clipped to the map). Negative = lower than its surroundings (hollow, valley
 * floor), positive = higher (crest, summit). Row-major, one value per cell.
 */
export function topographicPositionIndexM(
  terrain: Terrain,
  radiusM: number = TPI_RADIUS_M,
): Float32Array {
  const widthCells = terrain.widthCells;
  const heightCells = terrain.heightCells;
  const elevationM = terrain.elevationM;
  const stride = widthCells + 1;
  const table = summedAreaTable(terrain, (index) => elevationM[index]);
  const radiusCells = radiusCellsFor(radiusM, terrain.cellSizeM);
  const tpiM = new Float32Array(widthCells * heightCells);
  for (let row = 0; row < heightCells; row += 1) {
    const row0 = Math.max(0, row - radiusCells);
    const row1 = Math.min(heightCells - 1, row + radiusCells);
    for (let col = 0; col < widthCells; col += 1) {
      const col0 = Math.max(0, col - radiusCells);
      const col1 = Math.min(widthCells - 1, col + radiusCells);
      const cellCount = (col1 - col0 + 1) * (row1 - row0 + 1);
      const meanElevationM = windowSum(table, stride, col0, row0, col1, row1) / cellCount;
      const index = row * widthCells + col;
      tpiM[index] = elevationM[index] - meanElevationM;
    }
  }
  return tpiM;
}

/**
 * Mask (1 / 0 per cell) of the dense-forest cells that are well inside the
 * forest: every cell of the square window of half-side `radiusM` around them
 * (clipped to the map) is dense forest.
 */
export function forestInteriorMask(
  terrain: Terrain,
  radiusM: number = FOREST_INTERIOR_RADIUS_M,
): Uint8Array {
  const widthCells = terrain.widthCells;
  const heightCells = terrain.heightCells;
  const landCover = terrain.landCover;
  const stride = widthCells + 1;
  const table = summedAreaTable(terrain, (index) =>
    landCover[index] === LandCover.DenseForest ? 1 : 0,
  );
  const radiusCells = radiusCellsFor(radiusM, terrain.cellSizeM);
  const mask = new Uint8Array(widthCells * heightCells);
  for (let row = 0; row < heightCells; row += 1) {
    const row0 = Math.max(0, row - radiusCells);
    const row1 = Math.min(heightCells - 1, row + radiusCells);
    for (let col = 0; col < widthCells; col += 1) {
      const index = row * widthCells + col;
      if (landCover[index] !== LandCover.DenseForest) continue;
      const col0 = Math.max(0, col - radiusCells);
      const col1 = Math.min(widthCells - 1, col + radiusCells);
      const cellCount = (col1 - col0 + 1) * (row1 - row0 + 1);
      if (windowSum(table, stride, col0, row0, col1, row1) === cellCount) mask[index] = 1;
    }
  }
  return mask;
}

/**
 * Centre of the cell nearest to (xM, yM) that satisfies `accept`, or null when
 * no cell does. Exact distance ties go to the first cell in row-major order.
 */
function nearestCellCenter(
  terrain: Terrain,
  xM: number,
  yM: number,
  accept: (index: number) => boolean,
): PositionM | null {
  const widthCells = terrain.widthCells;
  const heightCells = terrain.heightCells;
  let bestDistSqM2 = Infinity;
  let bestCol = -1;
  let bestRow = -1;
  for (let row = 0; row < heightCells; row += 1) {
    const dyM = cellCenterYM(terrain, row) - yM;
    const dySqM2 = dyM * dyM;
    if (dySqM2 >= bestDistSqM2) continue;
    const rowOffset = row * widthCells;
    for (let col = 0; col < widthCells; col += 1) {
      const dxM = cellCenterXM(terrain, col) - xM;
      const distSqM2 = dxM * dxM + dySqM2;
      if (distSqM2 < bestDistSqM2 && accept(rowOffset + col)) {
        bestDistSqM2 = distSqM2;
        bestCol = col;
        bestRow = row;
      }
    }
  }
  if (bestCol < 0) return null;
  return { xM: cellCenterXM(terrain, bestCol), yM: cellCenterYM(terrain, bestRow) };
}

/** Lazily built per-terrain rasters shared by the emitters of one scenario. */
interface SnapCache {
  tpiM: Float32Array | null;
  forestInterior: Uint8Array | null;
}

function snapLand(terrain: Terrain, xM: number, yM: number): PositionM {
  const landCover = terrain.landCover;
  return (
    nearestCellCenter(terrain, xM, yM, (index) => landCover[index] !== LandCover.Water) ?? {
      xM,
      yM,
    }
  );
}

function snapDenseForest(terrain: Terrain, xM: number, yM: number, cache: SnapCache): PositionM {
  const landCover = terrain.landCover;
  const interior = (cache.forestInterior ??= forestInteriorMask(terrain));
  return (
    nearestCellCenter(terrain, xM, yM, (index) => interior[index] === 1) ??
    nearestCellCenter(terrain, xM, yM, (index) => landCover[index] === LandCover.DenseForest) ??
    nearestCellCenter(terrain, xM, yM, (index) => landCover[index] === LandCover.LightWoodland) ??
    snapLand(terrain, xM, yM)
  );
}

function snapMasked(terrain: Terrain, xM: number, yM: number, cache: SnapCache): PositionM {
  const widthCells = terrain.widthCells;
  const heightCells = terrain.heightCells;
  const cellSizeM = terrain.cellSizeM;
  const landCover = terrain.landCover;
  const tpiM = (cache.tpiM ??= topographicPositionIndexM(terrain));

  const col0 = Math.max(0, Math.floor((xM - MASKED_SEARCH_RADIUS_M) / cellSizeM));
  const col1 = Math.min(widthCells - 1, Math.floor((xM + MASKED_SEARCH_RADIUS_M) / cellSizeM));
  const row0 = Math.max(0, Math.floor((yM - MASKED_SEARCH_RADIUS_M) / cellSizeM));
  const row1 = Math.min(heightCells - 1, Math.floor((yM + MASKED_SEARCH_RADIUS_M) / cellSizeM));
  const maxDistSqM2 = MASKED_SEARCH_RADIUS_M * MASKED_SEARCH_RADIUS_M;

  let bestTpiM = Infinity;
  let bestDistSqM2 = Infinity;
  let bestCol = -1;
  let bestRow = -1;
  for (let row = row0; row <= row1; row += 1) {
    const dyM = cellCenterYM(terrain, row) - yM;
    for (let col = col0; col <= col1; col += 1) {
      const index = row * widthCells + col;
      if (landCover[index] === LandCover.Water) continue;
      const dxM = cellCenterXM(terrain, col) - xM;
      const distSqM2 = dxM * dxM + dyM * dyM;
      if (distSqM2 > maxDistSqM2) continue;
      const cellTpiM = tpiM[index];
      if (cellTpiM < bestTpiM || (cellTpiM === bestTpiM && distSqM2 < bestDistSqM2)) {
        bestTpiM = cellTpiM;
        bestDistSqM2 = distSqM2;
        bestCol = col;
        bestRow = row;
      }
    }
  }
  if (bestCol < 0) return snapLand(terrain, xM, yM);
  return { xM: cellCenterXM(terrain, bestCol), yM: cellCenterYM(terrain, bestRow) };
}

function applySnapRule(
  terrain: Terrain,
  xM: number,
  yM: number,
  rule: EmitterSnapRule,
  cache: SnapCache,
): PositionM {
  switch (rule) {
    case 'none':
      return { xM, yM };
    case 'land':
      return snapLand(terrain, xM, yM);
    case 'denseForest':
      return snapDenseForest(terrain, xM, yM, cache);
    case 'masked':
      return snapMasked(terrain, xM, yM, cache);
    default: {
      const unknownRule: never = rule;
      throw new Error(`snapEmitterPosition: unknown snap rule "${String(unknownRule)}"`);
    }
  }
}

/**
 * Apply one snap rule to a nominal position on `terrain`. Deterministic. See the
 * file comment for the rules.
 */
export function snapEmitterPosition(
  terrain: Terrain,
  xM: number,
  yM: number,
  rule: EmitterSnapRule,
): PositionM {
  return applySnapRule(terrain, xM, yM, rule, { tpiM: null, forestInterior: null });
}

/**
 * Resolve the scenario's emitters against the generated terrain: apply each
 * emitter's snap rule to its nominal position and fill in its operating
 * frequency (the scenario emitter's `freqMhz`, or else its threat type's
 * `nominalFreqMhz`). The result has one emitter per scenario emitter, in the
 * same order. Throws when an emitter names a threat type that is not in `threats`.
 */
export function resolveScenarioEmitters(
  scenario: Scenario,
  threats: readonly ThreatType[],
  terrain: Terrain,
): Emitter[] {
  const cache: SnapCache = { tpiM: null, forestInterior: null };
  return scenario.emitters.map((scenarioEmitter) => {
    const threat = threats.find((candidate) => candidate.id === scenarioEmitter.threatId);
    if (threat === undefined) {
      throw new Error(
        `resolveScenarioEmitters: emitter "${scenarioEmitter.id}" has unknown threat type "${scenarioEmitter.threatId}"`,
      );
    }
    const position = applySnapRule(
      terrain,
      scenarioEmitter.xM,
      scenarioEmitter.yM,
      scenarioEmitter.snap,
      cache,
    );
    return {
      id: scenarioEmitter.id,
      threatId: scenarioEmitter.threatId,
      label: scenarioEmitter.label,
      xM: position.xM,
      yM: position.yM,
      freqMhz: scenarioEmitter.freqMhz ?? threat.nominalFreqMhz,
      ...(scenarioEmitter.overrides === undefined ? {} : { overrides: scenarioEmitter.overrides }),
    };
  });
}
