/**
 * Land cover derived from elevation, slope and seeded noise. Pure functions, no
 * DOM: they run on the main thread and in unit tests.
 *
 * Classes (see `LandCover` in ../data/types):
 *   3 water           the lowest ground: every cell at or below the elevation of
 *                     the lowest 1.5 % of cells. `generateTerrain` flattens its
 *                     river and lakes to exactly the map minimum, so on generated
 *                     terrain this is precisely the flat water surface.
 *   4 built-up        a few compact clusters on flat, low ground close to water.
 *   2 dense forest    the best-scoring part of a smooth "woodedness" field that
 *                     favours moderate slopes and avoids crests, steep faces and
 *                     the flat valley floor.
 *   1 light woodland  the next-best part of the same field (so it mostly fringes
 *                     the forest) plus copses of its own.
 *   0 open / grass    everything else, in particular ridge crests and steep slopes.
 *
 * Forest, woodland and built-up areas are sized by quantile, so the class mix is
 * stable from seed to seed. A final sieve merges any patch smaller than about a
 * hectare into its surroundings: there is no single-cell speckle.
 *
 * Length-like parameters are in metres and converted with the cell size, so the
 * same landscape classified at another resolution gives the same picture. For a
 * raster whose shorter side is below the 15.36 km reference extent they shrink
 * in proportion, matching the scale-model rule of `generateTerrain`.
 */
import { CELL_SIZE_M, LandCover, MAP_HEIGHT_CELLS, MAP_WIDTH_CELLS } from '../data/types';
import { padRasterByExtrapolation } from './hillshade';
import { createSimplex2D, fbm2D } from './noise';
import { hashUint32, mulberry32 } from './rng';

const RAD_TO_DEG = 180 / Math.PI;

/** Multipliers on the default (temperate) shares of forest, woodland and built-up land: the biome. */
export interface LandCoverMixInput {
  readonly forestScale: number;
  readonly woodlandScale: number;
  readonly builtScale: number;
}
const DEFAULT_MIX: LandCoverMixInput = { forestScale: 1, woodlandScale: 1, builtScale: 1 };

/** Shorter map side at which the metre-valued parameters below apply unscaled (m). */
const REFERENCE_EXTENT_M = Math.min(MAP_WIDTH_CELLS, MAP_HEIGHT_CELLS) * CELL_SIZE_M;

// --- Water -------------------------------------------------------------------
/** Share of cells that defines the water level (cells tied at that level are water too). */
const WATER_LEVEL_QUANTILE = 0.015;
/** If more than this share of the map sits at or below the water level, the low ground is a plain, not a water body. */
const WATER_MAX_FRACTION = 0.25;
/** Terrain with less relief than this is treated as flat: no water (m). */
const WATER_MIN_RELIEF_M = 1;

// --- Built-up ----------------------------------------------------------------
/** Target share of the map, drawn per seed from this range. */
const BUILT_FRACTION_MIN = 0.014;
const BUILT_FRACTION_MAX = 0.022;
/** Map area per cluster (km^2); the cluster count is area / this, +/-1, clamped to 1..6. */
const BUILT_AREA_PER_CLUSTER_KM2 = 60;
/** Slope (deg) up to which ground is fully suitable, and from which it is unsuitable. */
const BUILT_FLAT_SLOPE_DEG = 4;
const BUILT_MAX_SLOPE_DEG = 9;
/** Height above the water level as a share of the map relief: fully suitable below / unsuitable above. */
const BUILT_LOW_RELIEF_SHARE = 0.1;
const BUILT_HIGH_RELIEF_SHARE = 0.2;
/** Distance to water (m): fully suitable up to / unsuitable beyond. */
const BUILT_NEAR_WATER_M = 600;
const BUILT_FAR_WATER_M = 1300;
/** Width of the open bank kept between water and buildings (cells). */
const BUILT_BANK_CELLS = 1.5;
/** A cluster centre needs at least this suitability, and its neighbourhood this mean suitability. */
const BUILT_CENTRE_MIN_SUITABILITY = 0.5;
const BUILT_SITE_MIN_SCORE = 0.05;
/** Wavelength of the noise that varies which suitable sites are preferred (m). */
const BUILT_SITE_NOISE_WAVELENGTH_M = 2600;
/** Clusters keep at least this distance between centres (m), or this share of the map extent if larger. */
const BUILT_MIN_SEPARATION_M = 3000;
const BUILT_MIN_SEPARATION_EXTENT_SHARE = 0.2;
/** A cluster may grow to at most this multiple of its nominal radius where the terrain squeezes it. */
const BUILT_MAX_RADIUS_FACTOR = 1.6;
/** Outline noise: wavelength (m) and strength relative to the cluster radius. */
const BUILT_OUTLINE_WAVELENGTH_M = 420;
const BUILT_OUTLINE_STRENGTH = 0.3;
/** Extra normalised distance charged to fully unsuitable ground. */
const BUILT_UNSUITABILITY_COST = 1.2;

// --- Vegetation --------------------------------------------------------------
/** Target shares of the map, drawn per seed from these ranges. */
const FOREST_FRACTION_MIN = 0.19;
const FOREST_FRACTION_MAX = 0.23;
const WOODLAND_FRACTION_MIN = 0.16;
const WOODLAND_FRACTION_MAX = 0.2;
/** Forest patch noise: wavelength of the largest octave (m) and octave count. */
const FOREST_NOISE_WAVELENGTH_M = 3400;
const FOREST_NOISE_OCTAVES = 4;
/** Independent woodland noise, added to the forest score with this weight. */
const WOODLAND_NOISE_WAVELENGTH_M = 2100;
const WOODLAND_NOISE_OCTAVES = 3;
const WOODLAND_NOISE_WEIGHT = 0.45;
/** Spacing of the lattice on which the smooth vegetation noise is evaluated (m). */
const NOISE_LATTICE_SPACING_M = 60;
/**
 * Slopes (deg): woodedness rises between the first pair and collapses between the second;
 * ground steeper than the last value is never wooded.
 */
const VEG_GENTLE_SLOPE_DEG = 1.5;
const VEG_MODERATE_SLOPE_DEG = 7;
const VEG_STEEP_SLOPE_DEG = 24;
const VEG_CLIFF_SLOPE_DEG = 33;
const VEG_SLOPE_WEIGHT = 0.55;
const VEG_STEEP_PENALTY = 1.8;
/** Radius of the neighbourhood mean used for the crest test (m). */
const CREST_NEIGHBOURHOOD_RADIUS_M = 320;
/** Height above the neighbourhood mean, as a share of the map relief, where a crest starts / is fully bare. */
const CREST_START_RELIEF_SHARE = 0.035;
const CREST_FULL_RELIEF_SHARE = 0.075;
/** Normalised elevation where the crest penalty starts to grow / is at full strength. */
const CREST_HIGH_START = 0.5;
const CREST_HIGH_FULL = 0.8;
/** Share of the crest penalty that applies even to low crests. */
const CREST_LOW_SHARE = 0.35;
const CREST_PENALTY = 1.4;
/** Penalty for flat valley-floor ground, kept as open farmland: normalised elevation and slope (deg) limits. */
const VALLEY_FLOOR_PENALTY = 0.5;
const VALLEY_FLOOR_LOW_SHARE = 0.05;
const VALLEY_FLOOR_HIGH_SHARE = 0.15;
const VALLEY_FLOOR_FLAT_SLOPE_DEG = 2;
const VALLEY_FLOOR_MAX_SLOPE_DEG = 6;

// --- Clean-up ----------------------------------------------------------------
/** Radius of the slope smoothing window (m). */
const SLOPE_SMOOTHING_RADIUS_M = 60;
/** Patches smaller than this are merged into their surroundings (m^2); never fewer than 2 cells. */
const MIN_PATCH_AREA_M2 = 10800;
const MAX_SIEVE_PASSES = 8;

function smoothstep(edge0: number, edge1: number, value: number): number {
  if (value <= edge0) return 0;
  if (value >= edge1) return 1;
  const t = (value - edge0) / (edge1 - edge0);
  return t * t * (3 - 2 * t);
}

function assertRaster(elevationM: Float32Array, widthCells: number, heightCells: number, cellSizeM: number): void {
  if (!Number.isInteger(widthCells) || !Number.isInteger(heightCells) || widthCells < 0 || heightCells < 0) {
    throw new RangeError(`raster size must be non-negative integers, got ${widthCells} x ${heightCells}`);
  }
  if (elevationM.length !== widthCells * heightCells) {
    throw new RangeError(
      `elevation raster has ${elevationM.length} cells, expected ${widthCells} x ${heightCells}`,
    );
  }
  if (!(cellSizeM > 0) || !Number.isFinite(cellSizeM)) {
    throw new RangeError(`cellSizeM must be a positive finite number, got ${cellSizeM}`);
  }
}

/**
 * Terrain slope in degrees (0 = flat) for every cell, row-major, from Horn's
 * 3 x 3 gradient (the same stencil as the hillshade). Map-edge cells use
 * linearly extrapolated neighbours, so a planar surface has one uniform slope.
 */
export function computeSlopeDeg(
  elevationM: Float32Array,
  widthCells: number,
  heightCells: number,
  cellSizeM: number,
): Float32Array {
  assertRaster(elevationM, widthCells, heightCells, cellSizeM);
  const slopeDeg = new Float32Array(widthCells * heightCells);
  if (slopeDeg.length === 0) return slopeDeg;

  const padded = padRasterByExtrapolation(elevationM, widthCells, heightCells);
  const paddedWidth = widthCells + 2;
  const gradientScale = 1 / (8 * cellSizeM);
  for (let row = 0; row < heightCells; row += 1) {
    const north = row * paddedWidth;
    const middle = north + paddedWidth;
    const south = middle + paddedWidth;
    const outOffset = row * widthCells;
    for (let col = 0; col < widthCells; col += 1) {
      const northWest = padded[north + col];
      const northEast = padded[north + col + 2];
      const southWest = padded[south + col];
      const southEast = padded[south + col + 2];
      const gradientX =
        (northEast + 2 * padded[middle + col + 2] + southEast - (northWest + 2 * padded[middle + col] + southWest)) *
        gradientScale;
      const gradientY =
        (southWest + 2 * padded[south + col + 1] + southEast - (northWest + 2 * padded[north + col + 1] + northEast)) *
        gradientScale;
      slopeDeg[outOffset + col] = Math.atan(Math.sqrt(gradientX * gradientX + gradientY * gradientY)) * RAD_TO_DEG;
    }
  }
  return slopeDeg;
}

/**
 * The k-th smallest value (k = 0 is the minimum) of `values`, which is left
 * untouched. Deterministic quickselect with a median-of-three pivot (the classic
 * "select" of Numerical Recipes), O(n) on average. `k` is clamped to the valid
 * range. Values must not contain NaN; +/-Infinity is fine.
 */
export function selectKthSmallest(values: Float32Array, k: number): number {
  const count = values.length;
  if (count === 0) throw new RangeError('selectKthSmallest: empty input');
  const target = Math.min(count - 1, Math.max(0, Math.floor(k)));
  const work = values.slice();
  let low = 0;
  let high = count - 1;
  for (;;) {
    if (high <= low + 1) {
      if (high === low + 1 && work[high] < work[low]) {
        const swapped = work[low];
        work[low] = work[high];
        work[high] = swapped;
      }
      return work[target];
    }
    // Median of three into work[low + 1], with sentinels at both ends.
    const middle = (low + high) >> 1;
    let swapped = work[middle];
    work[middle] = work[low + 1];
    work[low + 1] = swapped;
    if (work[low] > work[high]) {
      swapped = work[low];
      work[low] = work[high];
      work[high] = swapped;
    }
    if (work[low + 1] > work[high]) {
      swapped = work[low + 1];
      work[low + 1] = work[high];
      work[high] = swapped;
    }
    if (work[low] > work[low + 1]) {
      swapped = work[low];
      work[low] = work[low + 1];
      work[low + 1] = swapped;
    }
    let left = low + 1;
    let right = high;
    const pivot = work[low + 1];
    for (;;) {
      do {
        left += 1;
      } while (work[left] < pivot);
      do {
        right -= 1;
      } while (work[right] > pivot);
      if (right < left) break;
      swapped = work[left];
      work[left] = work[right];
      work[right] = swapped;
    }
    work[low + 1] = work[right];
    work[right] = pivot;
    if (right >= target) high = right - 1;
    if (right <= target) low = left;
  }
}

/** Separable box blur with replicated edges; a radius below one cell returns a copy. */
function boxBlur(source: Float32Array, widthCells: number, heightCells: number, radiusCells: number): Float32Array {
  const radius = Math.floor(radiusCells);
  if (radius < 1) return source.slice();
  const windowCells = 2 * radius + 1;
  const lastCol = widthCells - 1;
  const lastRow = heightCells - 1;

  const horizontal = new Float32Array(source.length);
  for (let row = 0; row < heightCells; row += 1) {
    const offset = row * widthCells;
    let sum = 0;
    for (let k = -radius; k <= radius; k += 1) {
      sum += source[offset + (k < 0 ? 0 : k > lastCol ? lastCol : k)];
    }
    for (let col = 0; col < widthCells; col += 1) {
      horizontal[offset + col] = sum / windowCells;
      const entering = col + radius + 1;
      const leaving = col - radius;
      sum += source[offset + (entering > lastCol ? lastCol : entering)] - source[offset + (leaving < 0 ? 0 : leaving)];
    }
  }

  const blurred = new Float32Array(source.length);
  const columnSums = new Float64Array(widthCells);
  for (let k = -radius; k <= radius; k += 1) {
    const offset = (k < 0 ? 0 : k > lastRow ? lastRow : k) * widthCells;
    for (let col = 0; col < widthCells; col += 1) columnSums[col] += horizontal[offset + col];
  }
  for (let row = 0; row < heightCells; row += 1) {
    const offset = row * widthCells;
    const entering = row + radius + 1;
    const leaving = row - radius;
    const enteringOffset = (entering > lastRow ? lastRow : entering) * widthCells;
    const leavingOffset = (leaving < 0 ? 0 : leaving) * widthCells;
    for (let col = 0; col < widthCells; col += 1) {
      blurred[offset + col] = columnSums[col] / windowCells;
      columnSums[col] += horizontal[enteringOffset + col] - horizontal[leavingOffset + col];
    }
  }
  return blurred;
}

/**
 * Distance (in cells) from every cell to the nearest water cell, by a two-pass
 * chamfer transform with weights 1 and sqrt(2) (within about 8 % of Euclidean).
 * All +Infinity when the map has no water.
 */
function distanceToWaterCells(landCover: Uint8Array, widthCells: number, heightCells: number): Float32Array {
  const distanceCells = new Float32Array(landCover.length);
  for (let i = 0; i < landCover.length; i += 1) {
    distanceCells[i] = landCover[i] === LandCover.Water ? 0 : Infinity;
  }
  const diagonal = Math.SQRT2;
  const lastCol = widthCells - 1;
  const lastRow = heightCells - 1;
  for (let row = 0; row < heightCells; row += 1) {
    for (let col = 0; col < widthCells; col += 1) {
      const index = row * widthCells + col;
      let best = distanceCells[index];
      if (best === 0) continue;
      if (col > 0 && distanceCells[index - 1] + 1 < best) best = distanceCells[index - 1] + 1;
      if (row > 0) {
        const up = index - widthCells;
        if (distanceCells[up] + 1 < best) best = distanceCells[up] + 1;
        if (col > 0 && distanceCells[up - 1] + diagonal < best) best = distanceCells[up - 1] + diagonal;
        if (col < lastCol && distanceCells[up + 1] + diagonal < best) best = distanceCells[up + 1] + diagonal;
      }
      distanceCells[index] = best;
    }
  }
  for (let row = lastRow; row >= 0; row -= 1) {
    for (let col = lastCol; col >= 0; col -= 1) {
      const index = row * widthCells + col;
      let best = distanceCells[index];
      if (best === 0) continue;
      if (col < lastCol && distanceCells[index + 1] + 1 < best) best = distanceCells[index + 1] + 1;
      if (row < lastRow) {
        const down = index + widthCells;
        if (distanceCells[down] + 1 < best) best = distanceCells[down] + 1;
        if (col < lastCol && distanceCells[down + 1] + diagonal < best) best = distanceCells[down + 1] + diagonal;
        if (col > 0 && distanceCells[down - 1] + diagonal < best) best = distanceCells[down - 1] + diagonal;
      }
      distanceCells[index] = best;
    }
  }
  return distanceCells;
}

/**
 * Evaluates a smooth function of position for every cell. The function is
 * sampled on a lattice about NOISE_LATTICE_SPACING_M apart and interpolated
 * bilinearly in between, which is several times cheaper than a call per cell
 * and, for fields that vary over hundreds of metres, indistinguishable from it.
 */
function sampleSmoothField(
  widthCells: number,
  heightCells: number,
  cellSizeM: number,
  evaluate: (xM: number, yM: number) => number,
): Float32Array {
  const field = new Float32Array(widthCells * heightCells);
  const stepCells = Math.max(1, Math.floor(NOISE_LATTICE_SPACING_M / cellSizeM));
  if (stepCells === 1) {
    for (let row = 0; row < heightCells; row += 1) {
      const yM = (row + 0.5) * cellSizeM;
      for (let col = 0; col < widthCells; col += 1) {
        field[row * widthCells + col] = evaluate((col + 0.5) * cellSizeM, yM);
      }
    }
    return field;
  }

  // Lattice node (i, j) sits on the centre of cell (i * stepCells, j * stepCells).
  const nodeCols = Math.ceil((widthCells - 1) / stepCells) + 1;
  const nodeRows = Math.ceil((heightCells - 1) / stepCells) + 1;
  const nodes = new Float32Array(nodeCols * nodeRows);
  for (let j = 0; j < nodeRows; j += 1) {
    const yM = (j * stepCells + 0.5) * cellSizeM;
    for (let i = 0; i < nodeCols; i += 1) {
      nodes[j * nodeCols + i] = evaluate((i * stepCells + 0.5) * cellSizeM, yM);
    }
  }
  const lastNodeCol = nodeCols - 1;
  const lastNodeRow = nodeRows - 1;
  for (let row = 0; row < heightCells; row += 1) {
    const j0 = Math.floor(row / stepCells);
    const j1 = j0 < lastNodeRow ? j0 + 1 : j0;
    const fractionY = (row - j0 * stepCells) / stepCells;
    const upper = j0 * nodeCols;
    const lower = j1 * nodeCols;
    for (let col = 0; col < widthCells; col += 1) {
      const i0 = Math.floor(col / stepCells);
      const i1 = i0 < lastNodeCol ? i0 + 1 : i0;
      const fractionX = (col - i0 * stepCells) / stepCells;
      const top = nodes[upper + i0] + (nodes[upper + i1] - nodes[upper + i0]) * fractionX;
      const bottom = nodes[lower + i0] + (nodes[lower + i1] - nodes[lower + i0]) * fractionX;
      field[row * widthCells + col] = top + (bottom - top) * fractionY;
    }
  }
  return field;
}

/**
 * Indices of the cells that can be reached from the start cells through
 * 4-connected cells whose value is at most `limit` (start cells above the limit
 * are skipped).
 */
function floodBelow(values: Float32Array, widthCells: number, startCells: readonly number[], limit: number): Int32Array {
  const cellCount = values.length;
  const visited = new Uint8Array(cellCount);
  const queue = new Int32Array(cellCount);
  const lastCol = widthCells - 1;
  let size = 0;
  for (const start of startCells) {
    if (start < 0 || start >= cellCount || visited[start] === 1 || !(values[start] <= limit)) continue;
    visited[start] = 1;
    queue[size] = start;
    size += 1;
  }
  for (let head = 0; head < size; head += 1) {
    const cell = queue[head];
    const col = cell % widthCells;
    if (col > 0 && visited[cell - 1] === 0 && values[cell - 1] <= limit) {
      visited[cell - 1] = 1;
      queue[size] = cell - 1;
      size += 1;
    }
    if (col < lastCol && visited[cell + 1] === 0 && values[cell + 1] <= limit) {
      visited[cell + 1] = 1;
      queue[size] = cell + 1;
      size += 1;
    }
    const up = cell - widthCells;
    if (up >= 0 && visited[up] === 0 && values[up] <= limit) {
      visited[up] = 1;
      queue[size] = up;
      size += 1;
    }
    const down = cell + widthCells;
    if (down < cellCount && visited[down] === 0 && values[down] <= limit) {
      visited[down] = 1;
      queue[size] = down;
      size += 1;
    }
  }
  return queue.slice(0, size);
}

/** Everything the classification stages share. */
interface ClassificationContext {
  readonly elevationM: Float32Array;
  readonly widthCells: number;
  readonly heightCells: number;
  /**
   * Cell size used for every metre-valued parameter (m). Equal to the real cell size on maps of
   * at least the reference extent; larger on smaller maps, which are treated as scale models.
   */
  readonly designCellSizeM: number;
  readonly seed: number;
  /** Biome: multipliers on the default shares of forest, woodland and built-up land. */
  readonly mix: LandCoverMixInput;
  readonly landCover: Uint8Array;
  readonly minElevationM: number;
  readonly reliefM: number;
  /** Slope (deg) averaged over a small window, so class edges do not follow single-cell slope noise. */
  readonly smoothSlopeDeg: Float32Array;
}

/** Marks the water cells and returns the water level (the map minimum when there is no water). */
function markWater(context: ClassificationContext): number {
  const { elevationM, landCover, minElevationM, reliefM } = context;
  const cellCount = elevationM.length;
  if (!(reliefM >= WATER_MIN_RELIEF_M)) return minElevationM;

  const rank = Math.max(0, Math.round(WATER_LEVEL_QUANTILE * cellCount) - 1);
  const waterLevelM = selectKthSmallest(elevationM, rank);
  let waterCells = 0;
  for (let i = 0; i < cellCount; i += 1) {
    if (elevationM[i] <= waterLevelM) waterCells += 1;
  }
  // The allowance of one cell keeps the rule usable on rasters of only a few cells.
  if (waterCells > Math.max(1, WATER_MAX_FRACTION * cellCount)) return minElevationM;
  for (let i = 0; i < cellCount; i += 1) {
    if (elevationM[i] <= waterLevelM) landCover[i] = LandCover.Water;
  }
  return waterLevelM;
}

/** Places a few compact built-up clusters on flat, low ground near (not in) water. */
function markBuiltUp(context: ClassificationContext, waterLevelM: number, distanceToWater: Float32Array): void {
  const { elevationM, widthCells, heightCells, designCellSizeM, seed, landCover, reliefM, smoothSlopeDeg } = context;
  const cellCount = elevationM.length;
  const cellAreaM2 = designCellSizeM * designCellSizeM;
  const random = mulberry32(hashUint32(seed ^ 0x62756c74));
  const targetFraction =
    (BUILT_FRACTION_MIN + (BUILT_FRACTION_MAX - BUILT_FRACTION_MIN) * random()) * context.mix.builtScale;
  const clusterJitter = random() * 2 - 1;
  const targetCells = Math.round(targetFraction * cellCount);
  if (targetCells < 1) return;

  // Suitability 0..1: flat, low, near water but behind an open bank.
  const hasWater = distanceToWater[0] !== Infinity;
  const suitability = new Float32Array(cellCount);
  let anySuitable = false;
  for (let i = 0; i < cellCount; i += 1) {
    if (landCover[i] !== LandCover.Open) continue;
    const flat = 1 - smoothstep(BUILT_FLAT_SLOPE_DEG, BUILT_MAX_SLOPE_DEG, smoothSlopeDeg[i]);
    if (flat <= 0) continue;
    const heightShare = reliefM > 0 ? (elevationM[i] - waterLevelM) / reliefM : 0;
    const low = 1 - smoothstep(BUILT_LOW_RELIEF_SHARE, BUILT_HIGH_RELIEF_SHARE, heightShare);
    if (low <= 0) continue;
    let near = 1;
    if (hasWater) {
      const distanceCells = distanceToWater[i];
      if (distanceCells < BUILT_BANK_CELLS) continue;
      near = 1 - smoothstep(BUILT_NEAR_WATER_M, BUILT_FAR_WATER_M, distanceCells * designCellSizeM);
      if (near <= 0) continue;
    }
    suitability[i] = flat * low * near;
    anySuitable = true;
  }
  if (!anySuitable) return;

  const mapAreaKm2 = (cellCount * cellAreaM2) / 1e6;
  const clusterCount = Math.min(6, Math.max(1, Math.round(mapAreaKm2 / BUILT_AREA_PER_CLUSTER_KM2 + clusterJitter)));
  const nominalRadiusM = Math.sqrt((targetCells * cellAreaM2) / (clusterCount * Math.PI));
  const extentM = Math.min(widthCells, heightCells) * designCellSizeM;
  const minSeparationM = Math.max(BUILT_MIN_SEPARATION_M, BUILT_MIN_SEPARATION_EXTENT_SHARE * extentM);

  // Cluster centres: greedily take the cell whose surroundings are most suitable
  // (weighted by seeded noise so the choice varies), keeping the centres apart.
  const neighbourhood = boxBlur(
    suitability,
    widthCells,
    heightCells,
    Math.max(1, Math.round((0.5 * nominalRadiusM) / designCellSizeM)),
  );
  const siteNoise = createSimplex2D(hashUint32(seed ^ 0x73697465));
  const siteScore = new Float32Array(cellCount);
  for (let row = 0; row < heightCells; row += 1) {
    const yM = (row + 0.5) * designCellSizeM;
    for (let col = 0; col < widthCells; col += 1) {
      const index = row * widthCells + col;
      if (suitability[index] < BUILT_CENTRE_MIN_SUITABILITY) continue;
      const xM = (col + 0.5) * designCellSizeM;
      const preference =
        0.8 + 0.2 * siteNoise(xM / BUILT_SITE_NOISE_WAVELENGTH_M, yM / BUILT_SITE_NOISE_WAVELENGTH_M);
      siteScore[index] = neighbourhood[index] * preference;
    }
  }
  const centreXM: number[] = [];
  const centreYM: number[] = [];
  const centreRadiusM: number[] = [];
  for (let cluster = 0; cluster < clusterCount; cluster += 1) {
    let bestScore = BUILT_SITE_MIN_SCORE;
    let bestIndex = -1;
    for (let row = 0; row < heightCells; row += 1) {
      const yM = (row + 0.5) * designCellSizeM;
      for (let col = 0; col < widthCells; col += 1) {
        const index = row * widthCells + col;
        if (siteScore[index] <= bestScore) continue;
        const xM = (col + 0.5) * designCellSizeM;
        let clear = true;
        for (let other = 0; other < centreXM.length; other += 1) {
          const dxM = xM - centreXM[other];
          const dyM = yM - centreYM[other];
          if (dxM * dxM + dyM * dyM < minSeparationM * minSeparationM) {
            clear = false;
            break;
          }
        }
        if (!clear) continue;
        bestScore = siteScore[index];
        bestIndex = index;
      }
    }
    if (bestIndex < 0) break;
    centreXM.push(((bestIndex % widthCells) + 0.5) * designCellSizeM);
    centreYM.push((Math.floor(bestIndex / widthCells) + 0.5) * designCellSizeM);
    centreRadiusM.push(nominalRadiusM * (0.8 + 0.45 * random()));
  }
  if (centreXM.length === 0) return;

  // Growth cost: normalised distance from the nearest centre, roughened by noise and raised
  // on less suitable ground. The cheapest `targetCells` cells are built on.
  const outlineNoise = createSimplex2D(hashUint32(seed ^ 0x6f75746c));
  const cost = new Float32Array(cellCount).fill(Infinity);
  for (let cluster = 0; cluster < centreXM.length; cluster += 1) {
    const radiusM = centreRadiusM[cluster];
    const reachM = radiusM * (BUILT_MAX_RADIUS_FACTOR + BUILT_OUTLINE_STRENGTH);
    const colMin = Math.max(0, Math.floor((centreXM[cluster] - reachM) / designCellSizeM));
    const colMax = Math.min(widthCells - 1, Math.ceil((centreXM[cluster] + reachM) / designCellSizeM));
    const rowMin = Math.max(0, Math.floor((centreYM[cluster] - reachM) / designCellSizeM));
    const rowMax = Math.min(heightCells - 1, Math.ceil((centreYM[cluster] + reachM) / designCellSizeM));
    for (let row = rowMin; row <= rowMax; row += 1) {
      const yM = (row + 0.5) * designCellSizeM;
      for (let col = colMin; col <= colMax; col += 1) {
        const index = row * widthCells + col;
        const suitable = suitability[index];
        if (suitable <= 0.02) continue;
        const xM = (col + 0.5) * designCellSizeM;
        const cellCost =
          Math.hypot(xM - centreXM[cluster], yM - centreYM[cluster]) / radiusM +
          BUILT_OUTLINE_STRENGTH * outlineNoise(xM / BUILT_OUTLINE_WAVELENGTH_M, yM / BUILT_OUTLINE_WAVELENGTH_M) +
          BUILT_UNSUITABILITY_COST * (1 - suitable);
        if (cellCost < cost[index]) cost[index] = cellCost;
      }
    }
  }

  // Only ground connected to a centre is built on, so a cluster stays in one piece instead of
  // throwing slivers across the water or over a spur. The cost limit is the quantile that
  // gives the target area among the cells a cluster can reach at all.
  const centreCells = centreXM.map(
    (xM, cluster) =>
      Math.floor(centreYM[cluster] / designCellSizeM) * widthCells + Math.floor(xM / designCellSizeM),
  );
  const reachable = floodBelow(cost, widthCells, centreCells, BUILT_MAX_RADIUS_FACTOR);
  if (reachable.length === 0) return;
  let costLimit = BUILT_MAX_RADIUS_FACTOR;
  if (reachable.length > targetCells) {
    const reachableCosts = new Float32Array(reachable.length);
    for (let k = 0; k < reachable.length; k += 1) reachableCosts[k] = cost[reachable[k]];
    costLimit = selectKthSmallest(reachableCosts, targetCells - 1);
  }
  const built = floodBelow(cost, widthCells, centreCells, costLimit);
  for (let k = 0; k < built.length; k += 1) landCover[built[k]] = LandCover.BuiltUp;
}

/** Assigns dense forest and light woodland from a smooth woodedness field; the rest stays open. */
function markVegetation(context: ClassificationContext): void {
  const { elevationM, widthCells, heightCells, designCellSizeM, seed, landCover, minElevationM, reliefM } = context;
  const { smoothSlopeDeg } = context;
  const cellCount = elevationM.length;
  const random = mulberry32(hashUint32(seed ^ 0x76656765));
  const forestFraction =
    (FOREST_FRACTION_MIN + (FOREST_FRACTION_MAX - FOREST_FRACTION_MIN) * random()) * context.mix.forestScale;
  const woodlandFraction =
    (WOODLAND_FRACTION_MIN + (WOODLAND_FRACTION_MAX - WOODLAND_FRACTION_MIN) * random()) * context.mix.woodlandScale;

  // Topographic position: height above the mean of the surrounding few hundred metres.
  const crestRadiusCells = Math.max(1, Math.round(CREST_NEIGHBOURHOOD_RADIUS_M / designCellSizeM));
  const neighbourhoodMeanM = boxBlur(
    boxBlur(elevationM, widthCells, heightCells, crestRadiusCells),
    widthCells,
    heightCells,
    crestRadiusCells,
  );

  const forestNoise = createSimplex2D(hashUint32(seed ^ 0x666f7265));
  const woodlandNoise = createSimplex2D(hashUint32(seed ^ 0x776f6f64));
  const forestPatches = sampleSmoothField(widthCells, heightCells, designCellSizeM, (xM, yM) =>
    fbm2D(forestNoise, xM / FOREST_NOISE_WAVELENGTH_M, yM / FOREST_NOISE_WAVELENGTH_M, FOREST_NOISE_OCTAVES, 2, 0.5),
  );
  const woodlandPatches = sampleSmoothField(widthCells, heightCells, designCellSizeM, (xM, yM) =>
    fbm2D(
      woodlandNoise,
      xM / WOODLAND_NOISE_WAVELENGTH_M,
      yM / WOODLAND_NOISE_WAVELENGTH_M,
      WOODLAND_NOISE_OCTAVES,
      2,
      0.5,
    ),
  );

  const forestScore = new Float32Array(cellCount);
  const woodlandScore = new Float32Array(cellCount);
  const inverseReliefM = reliefM > 0 ? 1 / reliefM : 0;
  let eligibleCount = 0;
  for (let index = 0; index < cellCount; index += 1) {
    const slopeDeg = smoothSlopeDeg[index];
    if (landCover[index] !== LandCover.Open || slopeDeg >= VEG_CLIFF_SLOPE_DEG) {
      // Water, built-up ground and cliffs never carry trees. -Infinity sorts below every real
      // score, so these cells are never selected.
      forestScore[index] = -Infinity;
      woodlandScore[index] = -Infinity;
      continue;
    }
    eligibleCount += 1;
    const heightShare = (elevationM[index] - minElevationM) * inverseReliefM;
    const prominenceShare = (elevationM[index] - neighbourhoodMeanM[index]) * inverseReliefM;
    const crest =
      smoothstep(CREST_START_RELIEF_SHARE, CREST_FULL_RELIEF_SHARE, prominenceShare) *
      (CREST_LOW_SHARE + (1 - CREST_LOW_SHARE) * smoothstep(CREST_HIGH_START, CREST_HIGH_FULL, heightShare));
    const valleyFloor =
      (1 - smoothstep(VALLEY_FLOOR_LOW_SHARE, VALLEY_FLOOR_HIGH_SHARE, heightShare)) *
      (1 - smoothstep(VALLEY_FLOOR_FLAT_SLOPE_DEG, VALLEY_FLOOR_MAX_SLOPE_DEG, slopeDeg));
    const score =
      forestPatches[index] +
      VEG_SLOPE_WEIGHT * (smoothstep(VEG_GENTLE_SLOPE_DEG, VEG_MODERATE_SLOPE_DEG, slopeDeg) - 0.5) -
      VEG_STEEP_PENALTY * smoothstep(VEG_STEEP_SLOPE_DEG, VEG_CLIFF_SLOPE_DEG, slopeDeg) -
      CREST_PENALTY * crest -
      VALLEY_FLOOR_PENALTY * valleyFloor;
    forestScore[index] = score;
    woodlandScore[index] = score + WOODLAND_NOISE_WEIGHT * woodlandPatches[index];
  }
  if (eligibleCount === 0) return;

  const forestCells = Math.min(eligibleCount, Math.round(forestFraction * cellCount));
  if (forestCells > 0) {
    const threshold = selectKthSmallest(forestScore, cellCount - forestCells);
    for (let i = 0; i < cellCount; i += 1) {
      if (landCover[i] === LandCover.Open && forestScore[i] >= threshold) {
        landCover[i] = LandCover.DenseForest;
        woodlandScore[i] = -Infinity;
      }
    }
  }
  const woodlandCells = Math.min(eligibleCount - forestCells, Math.round(woodlandFraction * cellCount));
  if (woodlandCells > 0) {
    const threshold = selectKthSmallest(woodlandScore, cellCount - woodlandCells);
    for (let i = 0; i < cellCount; i += 1) {
      if (landCover[i] === LandCover.Open && woodlandScore[i] >= threshold) landCover[i] = LandCover.LightWoodland;
    }
  }
}

/** 3 x 3 majority vote among open / woodland / forest cells; water and built-up are left alone. */
function smoothVegetationEdges(landCover: Uint8Array, widthCells: number, heightCells: number): void {
  const before = landCover.slice();
  const votes = [0, 0, 0];
  for (let row = 0; row < heightCells; row += 1) {
    const rowMin = row > 0 ? row - 1 : row;
    const rowMax = row < heightCells - 1 ? row + 1 : row;
    for (let col = 0; col < widthCells; col += 1) {
      const index = row * widthCells + col;
      const current = before[index];
      if (current > LandCover.DenseForest) continue;
      votes[0] = 0;
      votes[1] = 0;
      votes[2] = 0;
      const colMin = col > 0 ? col - 1 : col;
      const colMax = col < widthCells - 1 ? col + 1 : col;
      for (let r = rowMin; r <= rowMax; r += 1) {
        for (let c = colMin; c <= colMax; c += 1) {
          const neighbour = before[r * widthCells + c];
          if (neighbour <= LandCover.DenseForest) votes[neighbour] += 1;
        }
      }
      let winner = current;
      for (let candidate = 0; candidate < 3; candidate += 1) {
        if (votes[candidate] > votes[winner]) winner = candidate;
      }
      landCover[index] = winner;
    }
  }
}

/**
 * Smallest patch, in cells, that the sieve leaves alone, for a given design cell
 * size (the real cell size on maps of at least the reference extent).
 */
export function minPatchCellCount(designCellSizeM: number): number {
  return Math.max(2, Math.round(MIN_PATCH_AREA_M2 / (designCellSizeM * designCellSizeM)));
}

/**
 * Sieve: merges, in place, every 4-connected patch smaller than `minPatchCells`
 * into the neighbouring class it shares the longest edge with. Land only turns
 * into water when a patch is completely enclosed by water (an islet).
 */
export function sievePatches(landCover: Uint8Array, widthCells: number, minPatchCells: number): void {
  const cellCount = landCover.length;
  if (minPatchCells <= 1 || cellCount === 0) return;
  const labels = new Int32Array(cellCount);
  const queue = new Int32Array(cellCount);
  const edgeCounts = [0, 0, 0, 0, 0];
  const lastCol = widthCells - 1;

  for (let pass = 0; pass < MAX_SIEVE_PASSES; pass += 1) {
    labels.fill(-1);
    let merged = false;
    let label = 0;
    for (let start = 0; start < cellCount; start += 1) {
      if (labels[start] >= 0) continue;
      // Breadth-first flood fill; the patch ends up in queue[0 .. size).
      const patchClass = landCover[start];
      let size = 1;
      queue[0] = start;
      labels[start] = label;
      for (let head = 0; head < size; head += 1) {
        const cell = queue[head];
        const col = cell % widthCells;
        if (col > 0 && labels[cell - 1] < 0 && landCover[cell - 1] === patchClass) {
          labels[cell - 1] = label;
          queue[size] = cell - 1;
          size += 1;
        }
        if (col < lastCol && labels[cell + 1] < 0 && landCover[cell + 1] === patchClass) {
          labels[cell + 1] = label;
          queue[size] = cell + 1;
          size += 1;
        }
        const up = cell - widthCells;
        if (up >= 0 && labels[up] < 0 && landCover[up] === patchClass) {
          labels[up] = label;
          queue[size] = up;
          size += 1;
        }
        const down = cell + widthCells;
        if (down < cellCount && labels[down] < 0 && landCover[down] === patchClass) {
          labels[down] = label;
          queue[size] = down;
          size += 1;
        }
      }

      if (size < minPatchCells) {
        // Length of the edge shared with each neighbouring class.
        edgeCounts.fill(0);
        for (let k = 0; k < size; k += 1) {
          const cell = queue[k];
          const col = cell % widthCells;
          if (col > 0 && labels[cell - 1] !== label) edgeCounts[landCover[cell - 1]] += 1;
          if (col < lastCol && labels[cell + 1] !== label) edgeCounts[landCover[cell + 1]] += 1;
          const up = cell - widthCells;
          if (up >= 0 && labels[up] !== label) edgeCounts[landCover[up]] += 1;
          const down = cell + widthCells;
          if (down < cellCount && labels[down] !== label) edgeCounts[landCover[down]] += 1;
        }
        let replacement = -1;
        let longestEdge = 0;
        for (let candidate = 0; candidate < edgeCounts.length; candidate += 1) {
          if (candidate === LandCover.Water || candidate === patchClass) continue;
          if (edgeCounts[candidate] > longestEdge) {
            longestEdge = edgeCounts[candidate];
            replacement = candidate;
          }
        }
        if (replacement < 0 && patchClass !== LandCover.Water && edgeCounts[LandCover.Water] > 0) {
          replacement = LandCover.Water;
        }
        if (replacement >= 0) {
          for (let k = 0; k < size; k += 1) landCover[queue[k]] = replacement;
          merged = true;
        }
      }
      label += 1;
    }
    if (!merged) break;
  }
}

/**
 * Classifies every cell of an elevation raster into a `LandCover` class
 * (row-major Uint8Array, same layout as the input). Deterministic in its
 * arguments; `seed` (used as a uint32) drives the vegetation and settlement noise.
 *
 * On terrain from `generateTerrain` the result has, for nearly every seed:
 * water 2.4 to 3.2 %, built-up 1.2 to 2.2 %, dense forest about 19 to 23 %,
 * light woodland about 15 to 20 %, and the rest (over half the map) open.
 * Other input degrades gracefully: no water without relief or when the lowest
 * ground is a wide plain, no built-up without flat low ground.
 */
export function classifyLandCover(
  elevationM: Float32Array,
  widthCells: number,
  heightCells: number,
  cellSizeM: number,
  seed: number,
  mix: LandCoverMixInput = DEFAULT_MIX,
): Uint8Array {
  assertRaster(elevationM, widthCells, heightCells, cellSizeM);
  const cellCount = widthCells * heightCells;
  const landCover = new Uint8Array(cellCount); // all LandCover.Open
  if (cellCount === 0) return landCover;

  let minElevationM = Infinity;
  let maxElevationM = -Infinity;
  for (let i = 0; i < cellCount; i += 1) {
    const elevation = elevationM[i];
    if (elevation < minElevationM) minElevationM = elevation;
    if (elevation > maxElevationM) maxElevationM = elevation;
  }

  // Rasters smaller than the reference extent are scale models (see the file header).
  const lengthScale = Math.min(1, (Math.min(widthCells, heightCells) * cellSizeM) / REFERENCE_EXTENT_M);
  const designCellSizeM = cellSizeM / lengthScale;
  const slopeRadiusCells = Math.max(1, Math.round(SLOPE_SMOOTHING_RADIUS_M / designCellSizeM));
  const context: ClassificationContext = {
    elevationM,
    widthCells,
    heightCells,
    designCellSizeM,
    seed: seed >>> 0,
    mix,
    landCover,
    minElevationM,
    reliefM: maxElevationM - minElevationM,
    smoothSlopeDeg: boxBlur(
      computeSlopeDeg(elevationM, widthCells, heightCells, cellSizeM),
      widthCells,
      heightCells,
      slopeRadiusCells,
    ),
  };

  const waterLevelM = markWater(context);
  markBuiltUp(context, waterLevelM, distanceToWaterCells(landCover, widthCells, heightCells));
  markVegetation(context);

  smoothVegetationEdges(landCover, widthCells, heightCells);
  sievePatches(landCover, widthCells, minPatchCellCount(designCellSizeM));
  return landCover;
}
