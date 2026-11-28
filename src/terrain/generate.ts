/**
 * Procedural terrain: seeded elevation plus land cover. Pure function, no DOM.
 *
 * The elevation is composed from, in this order:
 *   1. Hills: fractal simplex noise under one shared domain warp. Two octaves of
 *      plain noise give broad swells; a five-octave ridged multifractal on top
 *      gives a network of hill crests with smoother hollows between them.
 *   2. Two ridgelines added on top of the hills: a major and a minor one, each a
 *      meandering crest several km long with saddles, tapered ends and spurs.
 *   3. One valley cut through everything: a meandering corridor that crosses the
 *      whole map, with a flat floodplain and a river that widens into lakes. The
 *      water surface is flat and is the lowest ground of the map.
 *   4. A vertical rescale about the water level so that the highest summit lands
 *      exactly on the design maximum.
 *
 * Every feature dimension is in metres (never in cells), and the layout is
 * placed relative to the map's size in metres, so any grid works:
 *   - the same seed and the same physical extent give the same landscape at any
 *     cell size (for a fast but representative test terrain use, for example,
 *     128 x 128 cells of 120 m);
 *   - an extent smaller than the 15.36 km reference gives a scale model of that
 *     landscape: every horizontal and vertical dimension shrinks in proportion,
 *     so slopes, land-cover mix and line-of-sight structure are preserved.
 */
import type { Terrain } from '../data/types';
import { CELL_SIZE_M, LandCover, MAP_HEIGHT_CELLS, MAP_WIDTH_CELLS } from '../data/types';
import { classifyLandCover, minPatchCellCount, selectKthSmallest, sievePatches } from './landcover';
import { BIOME_MIX, archetypeOfSeed, biomeOfSeed, buildLandform } from './landforms';
import type { LandCoverMix, TerrainArchetype, TerrainBiome } from './landforms';
import { createSimplex2D } from './noise';
import { hashUint32, mulberry32 } from './rng';

export interface TerrainOptions {
  /** Grid width in cells. Default MAP_WIDTH_CELLS (512). */
  widthCells?: number;
  /** Grid height in cells. Default MAP_HEIGHT_CELLS (512). */
  heightCells?: number;
  /** Cell size in metres. Default CELL_SIZE_M (30). */
  cellSizeM?: number;
  /** Landform to build. Default: chosen by the seed (`archetypeOfSeed`). */
  archetype?: TerrainArchetype;
  /** Land-cover character. Default: chosen by the seed (`biomeOfSeed`). */
  biome?: TerrainBiome;
}

/** Elevation of the water surface, which is the lowest ground of every generated map (m). */
export const TERRAIN_MIN_ELEVATION_M = 50;
/**
 * Elevation of the highest summit of a map whose shorter side is at least
 * TERRAIN_REFERENCE_EXTENT_M (m). Smaller maps are scale models: their summit is at
 * TERRAIN_MIN_ELEVATION_M + (TERRAIN_MAX_ELEVATION_M - TERRAIN_MIN_ELEVATION_M) * extent / reference.
 */
export const TERRAIN_MAX_ELEVATION_M = 600;
/** Shorter map side for which the landscape is at full size: the default map, 15 360 m. */
export const TERRAIN_REFERENCE_EXTENT_M = Math.min(MAP_WIDTH_CELLS, MAP_HEIGHT_CELLS) * CELL_SIZE_M;

// All lengths and heights below are design values for a map at least as large as the
// reference extent, before the final vertical rescale (which changes heights by roughly 0 to 20 %).

// --- Hills -------------------------------------------------------------------
const HILL_MEAN_ELEVATION_M = 215;
/** Broad swells: two octaves of plain simplex noise. */
const SWELL_AMPLITUDE_M = 55;
const SWELL_WAVELENGTH_M = 6000;
/** Dissected relief: ridged multifractal (crisp crests, smooth hollows). */
const RELIEF_AMPLITUDE_M = 95;
const RELIEF_WAVELENGTH_M = 3400;
const RELIEF_OCTAVES = 5;
const RELIEF_LACUNARITY = 2;
const RELIEF_GAIN = 0.47;
/** Feedback of each octave into the next one's weight (the "gain" of Musgrave's ridged multifractal). */
const RELIEF_FEEDBACK = 2;
/** Typical value of the normalised relief field; relief is measured from here. */
const RELIEF_DATUM = 0.4;
/** Extra relief amplitude per metre of ridge body, so the ridges carry spurs and summits. */
const RELIEF_ON_RIDGE = 0.25;
/**
 * Crest rounding: |noise| is replaced by sqrt(noise^2 + r^2) - r. The radius r grows from
 * octave to octave, so the big crests stay crisp while the finer ones are soft.
 */
const RELIEF_CREST_ROUNDING = 0.1;
const RELIEF_CREST_ROUNDING_GROWTH = 2.2;
/** Octaves below this index are ridged; the finer ones are plain noise (smooth bumps, no creases). */
const RELIEF_RIDGED_OCTAVES = 3;
/** Domain warp shared by swells and relief. */
const WARP_AMPLITUDE_M = 450;
const WARP_WAVELENGTH_M = 7000;
/** Rotation (a 3-4-5 triangle) and offset between successive octaves, hiding the noise lattice. */
const OCTAVE_ROTATION_COS = 0.8;
const OCTAVE_ROTATION_SIN = 0.6;
const OCTAVE_OFFSET_X = 19.19;
const OCTAVE_OFFSET_Y = 7.31;

// --- Layout ------------------------------------------------------------------
/** Half-width of the band of strike directions around NW-SE that is never used (deg). */
const STRIKE_EXCLUSION_DEG = 25;

// --- Valley ------------------------------------------------------------------
/** The valley axis passes within this share of the map extent of the map centre. */
const VALLEY_OFFSET_EXTENT_SHARE = 0.08;
const VALLEY_SWING_AMPLITUDE_M = 850;
const VALLEY_SWING_WAVELENGTH_M = 9000;
const VALLEY_WIGGLE_AMPLITUDE_M = 220;
const VALLEY_WIGGLE_WAVELENGTH_M = 2800;
const VALLEY_MAX_BEND_PER_M = 2.5e-5;
/** Half-width of the river away from the lakes (m); never less than RIVER_MIN_HALF_WIDTH_CELLS. */
const RIVER_HALF_WIDTH_M = 70;
const RIVER_MIN_HALF_WIDTH_CELLS = 1.5;
const RIVER_WIDTH_VARIATION = 0.25;
const RIVER_WIDTH_VARIATION_WAVELENGTH_M = 1300;
/** Lakes: extra half-width and along-valley length scale of the widening (m). */
const LAKE_EXTRA_HALF_WIDTH_MIN_M = 300;
const LAKE_EXTRA_HALF_WIDTH_MAX_M = 480;
const LAKE_LENGTH_SCALE_MIN_M = 800;
const LAKE_LENGTH_SCALE_MAX_M = 1400;
/**
 * Shoreline irregularity: two octaves of noise (wavelengths in m) displace the shore by up to
 * about this share of the local water half-width, so lakes get bays and the river stays tidy.
 */
const SHORE_NOISE_WAVELENGTH_M = 900;
const SHORE_DETAIL_WAVELENGTH_M = 380;
const SHORE_DETAIL_WEIGHT = 0.45;
const SHORE_NOISE_STRENGTH = 0.3;
/** Target share of the map under water, drawn per seed from this range. */
const WATER_FRACTION_MIN = 0.024;
const WATER_FRACTION_MAX = 0.032;
/** The water widths are scaled by a factor in this range to meet the target share. */
const WATER_WIDTH_SCALE_MIN = 1;
const WATER_WIDTH_SCALE_MAX = 2;
/** Bank: height above the water (m) and the distance over which it is reached (m). */
const BANK_HEIGHT_M = 3;
const BANK_RISE_DISTANCE_M = 40;
/** Height above the water to which a pond too small to keep is filled (m). */
const POND_FILL_HEIGHT_M = 1.5;
/** Rise of the floodplain away from the bank (m per m). */
const FLOODPLAIN_GRADE = 0.008;
/** Width of the flat floodplain beyond the shoreline (m). */
const FLOODPLAIN_WIDTH_MIN_M = 150;
const FLOODPLAIN_WIDTH_MAX_M = 300;
const FLOODPLAIN_WIDTH_WAVELENGTH_M = 2300;
/** A few wider flats along the valley (room for settlements): count, extra width, length scale (m). */
const FLAT_COUNT = 3;
const FLAT_EXTRA_WIDTH_MIN_M = 300;
const FLAT_EXTRA_WIDTH_MAX_M = 500;
const FLAT_LENGTH_SCALE_MIN_M = 600;
const FLAT_LENGTH_SCALE_MAX_M = 950;
/** Width of the valley side between the floodplain and the untouched terrain (m). */
const VALLEY_SIDE_WIDTH_MIN_M = 800;
const VALLEY_SIDE_WIDTH_MAX_M = 1400;
const VALLEY_SIDE_WIDTH_WAVELENGTH_M = 3100;

// --- Ridges ------------------------------------------------------------------
const RIDGE_SWING_AMPLITUDE_M = 600;
const RIDGE_SWING_WAVELENGTH_M = 6500;
const RIDGE_WIGGLE_AMPLITUDE_M = 100;
const RIDGE_WIGGLE_WAVELENGTH_M = 2600;
const RIDGE_MAX_BEND_PER_M = 6e-5;
/** Spurs: relative modulation of the flank width, fast along the crest and slow across it. */
const RIDGE_SPUR_STRENGTH = 0.25;
const RIDGE_SPUR_ALONG_WAVELENGTH_M = 1100;
const RIDGE_SPUR_ACROSS_WAVELENGTH_M = 2600;
/** Relative height variation along the crest (peaks and minor dips) and its wavelength (m). */
const RIDGE_CREST_VARIATION = 0.14;
const RIDGE_CREST_VARIATION_WAVELENGTH_M = 2200;
/** Exponent e of the cross-section (1 - r^e)^2: below 2 the crest is sharper than a parabola. */
const RIDGE_PROFILE_EXPONENT = 1.5;
const RIDGE_END_TAPER_M = 1800;
/** Saddles: share of the crest height they remove, and their along-crest length scale (m). */
const SADDLE_DEPTH_MIN = 0.4;
const SADDLE_DEPTH_MAX = 0.6;
const SADDLE_LENGTH_SCALE_MIN_M = 350;
const SADDLE_LENGTH_SCALE_MAX_M = 550;

/** Per-ridge layout ranges; lengths and offsets are shares of the map extent. */
interface RidgeRecipe {
  readonly offsetShareMin: number;
  readonly offsetShareMax: number;
  readonly alongShiftShare: number;
  readonly maxDeviationDeg: number;
  readonly halfLengthShareMin: number;
  readonly halfLengthShareMax: number;
  readonly heightMinM: number;
  readonly heightMaxM: number;
  readonly halfWidthMinM: number;
  readonly halfWidthMaxM: number;
  readonly maxSaddles: number;
}

const MAJOR_RIDGE: RidgeRecipe = {
  offsetShareMin: 0.24,
  offsetShareMax: 0.31,
  alongShiftShare: 0.1,
  maxDeviationDeg: 12,
  halfLengthShareMin: 0.38,
  halfLengthShareMax: 0.48,
  heightMinM: 235,
  heightMaxM: 270,
  halfWidthMinM: 800,
  halfWidthMaxM: 1000,
  maxSaddles: 2,
};

const MINOR_RIDGE: RidgeRecipe = {
  offsetShareMin: 0.2,
  offsetShareMax: 0.27,
  alongShiftShare: 0.16,
  maxDeviationDeg: 22,
  halfLengthShareMin: 0.26,
  halfLengthShareMax: 0.36,
  heightMinM: 190,
  heightMaxM: 230,
  halfWidthMinM: 650,
  halfWidthMaxM: 850,
  maxSaddles: 1,
};

/** Flank asymmetry: one flank is this factor wider and the other narrower. */
const RIDGE_ASYMMETRY_MIN = 0.8;
const RIDGE_ASYMMETRY_MAX = 1.25;

/** Spacing of the tabulated along-axis profiles, in cells. */
const PROFILE_STEP_CELLS = 0.25;

function smootherstep01(t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/** A one-dimensional function of along-axis distance, tabulated for fast lookup in the per-cell loops. */
interface AxisProfile {
  readonly startM: number;
  readonly inverseStepM: number;
  readonly values: Float64Array;
  readonly maxValue: number;
}

function tabulateProfile(
  startM: number,
  endM: number,
  stepM: number,
  evaluate: (alongM: number) => number,
): AxisProfile {
  const count = Math.max(2, Math.ceil((endM - startM) / stepM) + 2);
  const values = new Float64Array(count);
  let maxValue = -Infinity;
  for (let i = 0; i < count; i += 1) {
    values[i] = evaluate(startM + i * stepM);
    if (values[i] > maxValue) maxValue = values[i];
  }
  return { startM, inverseStepM: 1 / stepM, values, maxValue };
}

/** Linear interpolation in a tabulated profile; clamps outside the tabulated range. */
function sampleProfile(profile: AxisProfile, alongM: number): number {
  const position = (alongM - profile.startM) * profile.inverseStepM;
  const values = profile.values;
  if (position <= 0) return values[0];
  const last = values.length - 1;
  if (position >= last) return values[last];
  const index = Math.floor(position);
  const lower = values[index];
  return lower + (values[index + 1] - lower) * (position - index);
}

/**
 * A straight axis through the map plus a smooth lateral offset: the centreline
 * of a valley or ridge is the curve across = centreOffset(along). Because the
 * offset is a function of the along-axis distance only, the curve never folds
 * back on itself.
 */
interface MeanderAxis {
  readonly originXM: number;
  readonly originYM: number;
  /** Unit vector along the axis. */
  readonly alongX: number;
  readonly alongY: number;
  /** Unit vector across the axis (along rotated by +90 deg). */
  readonly acrossX: number;
  readonly acrossY: number;
  /** Lateral offset of the centreline as a function of along-axis distance (m). */
  readonly centreOffsetM: AxisProfile;
}

interface ValleyPlan {
  readonly axis: MeanderAxis;
  /** Half-width of the water at width scale 1 (m). */
  readonly waterHalfWidthM: AxisProfile;
  /** Width of the floodplain beyond the shoreline (m). */
  readonly floodplainWidthM: AxisProfile;
  /** Width of the valley side beyond the floodplain (m). */
  readonly sideWidthM: AxisProfile;
  /** Target share of the map under water. */
  readonly waterFraction: number;
  /** Cells farther than this from the centreline are never touched by the valley (m). */
  readonly reachM: number;
}

interface RidgePlan {
  readonly axis: MeanderAxis;
  readonly halfLengthM: number;
  /** Flank half-widths on the positive and negative across side (m). */
  readonly halfWidthPositiveM: number;
  readonly halfWidthNegativeM: number;
  /** Crest height above the surrounding hills as a function of along-axis distance (m). */
  readonly crestHeightM: AxisProfile;
  /** Row of the spur noise, so the two ridges do not share spurs. */
  readonly spurNoiseRow: number;
}

interface TerrainPlan {
  readonly valley: ValleyPlan;
  readonly ridges: readonly RidgePlan[];
}

/** Along-axis interval covered by the map rectangle, with a margin (m). */
function axisRange(
  originXM: number,
  originYM: number,
  alongX: number,
  alongY: number,
  mapWidthM: number,
  mapHeightM: number,
  marginM: number,
): { startM: number; endM: number } {
  let startM = Infinity;
  let endM = -Infinity;
  for (let corner = 0; corner < 4; corner += 1) {
    const cornerXM = corner & 1 ? mapWidthM : 0;
    const cornerYM = corner & 2 ? mapHeightM : 0;
    const alongM = (cornerXM - originXM) * alongX + (cornerYM - originYM) * alongY;
    if (alongM < startM) startM = alongM;
    if (alongM > endM) endM = alongM;
  }
  return { startM: startM - marginM, endM: endM + marginM };
}

/**
 * Derives the whole structural layout from the seed: where the valley and the
 * ridges run, how high and wide they are, where the lakes, flats and saddles sit.
 * All arguments and results are design metres (see `generateTerrain`).
 */
function planTerrain(seed: number, mapWidthM: number, mapHeightM: number, cellSizeM: number): TerrainPlan {
  const random = mulberry32(hashUint32(seed ^ 0x6c61796f));
  const between = (min: number, max: number): number => min + (max - min) * random();
  const lineNoise = createSimplex2D(hashUint32(seed ^ 0x6c696e65));
  const extentM = Math.min(mapWidthM, mapHeightM);
  const centreXM = mapWidthM / 2;
  const centreYM = mapHeightM / 2;
  const profileStepM = PROFILE_STEP_CELLS * cellSizeM;
  // Each tabulated profile reads its own row of the line noise.
  let noiseRow = 0;
  const nextNoiseRow = (): number => {
    noiseRow += 23.71;
    return noiseRow;
  };

  // Strike: the direction the valley runs in; the ridges roughly follow it. Directions within
  // STRIKE_EXCLUSION_DEG of the NW-SE diagonal are left out: a ridge running along the default
  // hillshade light (azimuth 315) has both flanks equally lit and all but vanishes from the map.
  const strikeRad = (between(45 + STRIKE_EXCLUSION_DEG, 225 - STRIKE_EXCLUSION_DEG) * Math.PI) / 180;
  const strikeX = Math.cos(strikeRad);
  const strikeY = Math.sin(strikeRad);
  const dipX = -strikeY;
  const dipY = strikeX;

  // --- Valley ---
  const valleyOffsetM = between(-1, 1) * VALLEY_OFFSET_EXTENT_SHARE * extentM;
  const valleyOriginXM = centreXM + dipX * valleyOffsetM;
  const valleyOriginYM = centreYM + dipY * valleyOffsetM;
  const valleyRange = axisRange(
    valleyOriginXM,
    valleyOriginYM,
    strikeX,
    strikeY,
    mapWidthM,
    mapHeightM,
    2 * cellSizeM,
  );
  const valleyBendPerM = between(-1, 1) * VALLEY_MAX_BEND_PER_M;
  const valleySwingRow = nextNoiseRow();
  const valleyWiggleRow = nextNoiseRow();
  const valleyAxis: MeanderAxis = {
    originXM: valleyOriginXM,
    originYM: valleyOriginYM,
    alongX: strikeX,
    alongY: strikeY,
    acrossX: dipX,
    acrossY: dipY,
    centreOffsetM: tabulateProfile(
      valleyRange.startM,
      valleyRange.endM,
      profileStepM,
      (alongM) =>
        VALLEY_SWING_AMPLITUDE_M * lineNoise(alongM / VALLEY_SWING_WAVELENGTH_M, valleySwingRow) +
        VALLEY_WIGGLE_AMPLITUDE_M * lineNoise(alongM / VALLEY_WIGGLE_WAVELENGTH_M, valleyWiggleRow) +
        0.5 * valleyBendPerM * alongM * alongM,
    ),
  };

  // One or two lakes: Gaussian widenings of the river.
  const lakeCount = random() < 0.55 ? 2 : 1;
  const lakeAlongM: number[] = [];
  const lakeExtraHalfWidthM: number[] = [];
  const lakeLengthScaleM: number[] = [];
  const firstLakeAlongM = between(-0.3, 0.3) * extentM;
  for (let lake = 0; lake < lakeCount; lake += 1) {
    if (lake === 0) {
      lakeAlongM.push(firstLakeAlongM);
    } else {
      // The second lake sits at least a quarter of the extent along the valley, on the roomier side.
      const direction = firstLakeAlongM > 0 ? -1 : 1;
      lakeAlongM.push(firstLakeAlongM + direction * between(0.25, 0.37) * extentM);
    }
    lakeExtraHalfWidthM.push(between(LAKE_EXTRA_HALF_WIDTH_MIN_M, LAKE_EXTRA_HALF_WIDTH_MAX_M));
    lakeLengthScaleM.push(between(LAKE_LENGTH_SCALE_MIN_M, LAKE_LENGTH_SCALE_MAX_M));
  }

  // Wider flats, one per third of the valley's central stretch.
  const flatAlongM: number[] = [];
  const flatExtraWidthM: number[] = [];
  const flatLengthScaleM: number[] = [];
  for (let flat = 0; flat < FLAT_COUNT; flat += 1) {
    flatAlongM.push((((flat + random()) / FLAT_COUNT) * 2 - 1) * 0.4 * extentM);
    flatExtraWidthM.push(between(FLAT_EXTRA_WIDTH_MIN_M, FLAT_EXTRA_WIDTH_MAX_M));
    flatLengthScaleM.push(between(FLAT_LENGTH_SCALE_MIN_M, FLAT_LENGTH_SCALE_MAX_M));
  }

  const riverHalfWidthM = Math.max(RIVER_HALF_WIDTH_M, RIVER_MIN_HALF_WIDTH_CELLS * cellSizeM);
  const riverRow = nextNoiseRow();
  const floodplainRow = nextNoiseRow();
  const sideRow = nextNoiseRow();
  const waterHalfWidthM = tabulateProfile(valleyRange.startM, valleyRange.endM, profileStepM, (alongM) => {
    let halfWidthM =
      riverHalfWidthM *
      (1 + RIVER_WIDTH_VARIATION * lineNoise(alongM / RIVER_WIDTH_VARIATION_WAVELENGTH_M, riverRow));
    for (let lake = 0; lake < lakeCount; lake += 1) {
      const offset = (alongM - lakeAlongM[lake]) / lakeLengthScaleM[lake];
      halfWidthM += lakeExtraHalfWidthM[lake] * Math.exp(-offset * offset);
    }
    return halfWidthM;
  });
  const floodplainWidthM = tabulateProfile(valleyRange.startM, valleyRange.endM, profileStepM, (alongM) => {
    let widthM =
      FLOODPLAIN_WIDTH_MIN_M +
      (FLOODPLAIN_WIDTH_MAX_M - FLOODPLAIN_WIDTH_MIN_M) *
        0.5 *
        (1 + lineNoise(alongM / FLOODPLAIN_WIDTH_WAVELENGTH_M, floodplainRow));
    for (let flat = 0; flat < FLAT_COUNT; flat += 1) {
      const offset = (alongM - flatAlongM[flat]) / flatLengthScaleM[flat];
      widthM += flatExtraWidthM[flat] * Math.exp(-offset * offset);
    }
    return widthM;
  });
  const sideWidthM = tabulateProfile(
    valleyRange.startM,
    valleyRange.endM,
    profileStepM,
    (alongM) =>
      VALLEY_SIDE_WIDTH_MIN_M +
      (VALLEY_SIDE_WIDTH_MAX_M - VALLEY_SIDE_WIDTH_MIN_M) *
        0.5 *
        (1 + lineNoise(alongM / VALLEY_SIDE_WIDTH_WAVELENGTH_M, sideRow)),
  );
  const valley: ValleyPlan = {
    axis: valleyAxis,
    waterHalfWidthM,
    floodplainWidthM,
    sideWidthM,
    waterFraction: between(WATER_FRACTION_MIN, WATER_FRACTION_MAX),
    reachM:
      WATER_WIDTH_SCALE_MAX * waterHalfWidthM.maxValue * (1 + SHORE_NOISE_STRENGTH * (1 + SHORE_DETAIL_WEIGHT)) +
      floodplainWidthM.maxValue +
      sideWidthM.maxValue,
  };

  // --- Ridges: the major one on the roomier side of the valley, the minor one opposite. ---
  const majorSide = valleyOffsetM > 0 ? -1 : 1;
  const ridges: RidgePlan[] = [];
  for (const recipe of [MAJOR_RIDGE, MINOR_RIDGE]) {
    const side = recipe === MAJOR_RIDGE ? majorSide : -majorSide;
    const offsetFromValleyM = between(recipe.offsetShareMin, recipe.offsetShareMax) * extentM;
    const alongShiftM = between(-1, 1) * recipe.alongShiftShare * extentM;
    const deviationRad = (between(-1, 1) * recipe.maxDeviationDeg * Math.PI) / 180;
    const halfLengthM = between(recipe.halfLengthShareMin, recipe.halfLengthShareMax) * extentM;
    const heightM = between(recipe.heightMinM, recipe.heightMaxM);
    const halfWidthM = between(recipe.halfWidthMinM, recipe.halfWidthMaxM);
    const asymmetry = between(RIDGE_ASYMMETRY_MIN, RIDGE_ASYMMETRY_MAX);
    const bendPerM = between(-1, 1) * RIDGE_MAX_BEND_PER_M;

    const alongX = Math.cos(strikeRad + deviationRad);
    const alongY = Math.sin(strikeRad + deviationRad);
    const acrossShiftM = valleyOffsetM + side * offsetFromValleyM;
    const originXM = centreXM + dipX * acrossShiftM + strikeX * alongShiftM;
    const originYM = centreYM + dipY * acrossShiftM + strikeY * alongShiftM;

    // Saddles, spread over separate stretches of the crest.
    const saddleCount = recipe.maxSaddles > 1 && random() < 0.5 ? 2 : 1;
    const saddleAlongM: number[] = [];
    const saddleDepth: number[] = [];
    const saddleLengthScaleM: number[] = [];
    for (let saddle = 0; saddle < saddleCount; saddle += 1) {
      const slot = (saddle + random()) / saddleCount;
      saddleAlongM.push((slot * 2 - 1) * 0.6 * halfLengthM);
      saddleDepth.push(between(SADDLE_DEPTH_MIN, SADDLE_DEPTH_MAX));
      saddleLengthScaleM.push(between(SADDLE_LENGTH_SCALE_MIN_M, SADDLE_LENGTH_SCALE_MAX_M));
    }

    const swingRow = nextNoiseRow();
    const wiggleRow = nextNoiseRow();
    const crestRow = nextNoiseRow();
    const taperM = Math.min(RIDGE_END_TAPER_M, 0.6 * halfLengthM);
    const startM = -halfLengthM - 2 * cellSizeM;
    const endM = halfLengthM + 2 * cellSizeM;
    ridges.push({
      axis: {
        originXM,
        originYM,
        alongX,
        alongY,
        acrossX: -alongY,
        acrossY: alongX,
        centreOffsetM: tabulateProfile(
          startM,
          endM,
          profileStepM,
          (alongM) =>
            RIDGE_SWING_AMPLITUDE_M * lineNoise(alongM / RIDGE_SWING_WAVELENGTH_M, swingRow) +
            RIDGE_WIGGLE_AMPLITUDE_M * lineNoise(alongM / RIDGE_WIGGLE_WAVELENGTH_M, wiggleRow) +
            0.5 * bendPerM * alongM * alongM,
        ),
      },
      halfLengthM,
      halfWidthPositiveM: halfWidthM * asymmetry,
      halfWidthNegativeM: halfWidthM / asymmetry,
      crestHeightM: tabulateProfile(startM, endM, profileStepM, (alongM) => {
        let relative = smootherstep01((halfLengthM - Math.abs(alongM)) / taperM);
        for (let saddle = 0; saddle < saddleCount; saddle += 1) {
          const offset = (alongM - saddleAlongM[saddle]) / saddleLengthScaleM[saddle];
          relative *= 1 - saddleDepth[saddle] * Math.exp(-offset * offset);
        }
        relative *=
          1 + RIDGE_CREST_VARIATION * lineNoise(alongM / RIDGE_CREST_VARIATION_WAVELENGTH_M, crestRow);
        return heightM * relative;
      }),
      spurNoiseRow: nextNoiseRow(),
    });
  }

  return { valley, ridges };
}

function assertTerrainOptions(widthCells: number, heightCells: number, cellSizeM: number): void {
  if (!Number.isInteger(widthCells) || !Number.isInteger(heightCells) || widthCells < 1 || heightCells < 1) {
    throw new RangeError(`terrain size must be positive integers, got ${widthCells} x ${heightCells} cells`);
  }
  if (!(cellSizeM > 0) || !Number.isFinite(cellSizeM)) {
    throw new RangeError(`cellSizeM must be a positive finite number, got ${cellSizeM}`);
  }
}

/**
 * Generates the terrain for a seed. Deterministic: the same seed and options
 * give bit-identical rasters; different seeds give different valleys, ridges,
 * hills and land cover. The seed is used as an unsigned 32-bit integer
 * (`seed >>> 0`), which is also what `Terrain.seed` reports.
 *
 * Guarantees on the result, for any seed and size:
 *  - elevations are finite;
 *  - `minElevationM` is TERRAIN_MIN_ELEVATION_M, the flat water surface: every
 *    cell of the river and lakes has exactly this elevation, all other ground is higher;
 *  - `maxElevationM` is TERRAIN_MAX_ELEVATION_M when the shorter map side is at
 *    least TERRAIN_REFERENCE_EXTENT_M, and proportionally lower on smaller maps;
 *  - `landCover` equals `classifyLandCover(elevationM, widthCells, heightCells, cellSizeM, seed)`.
 */
export function generateTerrain(seed: number, options: TerrainOptions = {}): Terrain {
  const widthCells = options.widthCells ?? MAP_WIDTH_CELLS;
  const heightCells = options.heightCells ?? MAP_HEIGHT_CELLS;
  const cellSizeM = options.cellSizeM ?? CELL_SIZE_M;
  assertTerrainOptions(widthCells, heightCells, cellSizeM);

  const seedUint32 = seed >>> 0;
  const cellCount = widthCells * heightCells;
  const archetype = options.archetype ?? archetypeOfSeed(seedUint32);
  const biome = options.biome ?? biomeOfSeed(seedUint32);
  if (archetype !== 'riverValley') {
    return generateLandformTerrain(seedUint32, archetype, biome, widthCells, heightCells, cellSizeM);
  }

  // Maps smaller than the reference extent are scale models. The landscape is built in
  // "design" metres, in which the shorter map side is at least the reference extent; the
  // heights are scaled back at the very end. From here on every length is a design length.
  const landscapeScale = Math.min(1, (Math.min(widthCells, heightCells) * cellSizeM) / TERRAIN_REFERENCE_EXTENT_M);
  const designCellSizeM = cellSizeM / landscapeScale;

  const { valley, ridges } = planTerrain(
    seedUint32,
    widthCells * designCellSizeM,
    heightCells * designCellSizeM,
    designCellSizeM,
  );

  const swellNoise = createSimplex2D(hashUint32(seedUint32 ^ 0x7377656c));
  const reliefNoise = createSimplex2D(hashUint32(seedUint32 ^ 0x72656c66));
  const warpNoise = createSimplex2D(hashUint32(seedUint32 ^ 0x77617270));
  const spurNoise = createSimplex2D(hashUint32(seedUint32 ^ 0x73707572));
  const shoreNoise = createSimplex2D(hashUint32(seedUint32 ^ 0x73686f72));

  let reliefAmplitudeSum = 0;
  for (let octave = 0, amplitude = 1; octave < RELIEF_OCTAVES; octave += 1, amplitude *= RELIEF_GAIN) {
    reliefAmplitudeSum += amplitude;
  }

  // Pass 1: the land surface without the valley, and the valley coordinates of every cell.
  const elevationM = new Float32Array(cellCount);
  /** Distance from the (noise-roughened) valley centreline (m); Infinity beyond the valley's reach. */
  const valleyDistanceM = new Float32Array(cellCount);
  /** Along-axis position in the valley (m); valid where valleyDistanceM is finite. */
  const valleyAlongM = new Float32Array(cellCount);
  const valleyAxis = valley.axis;

  for (let row = 0; row < heightCells; row += 1) {
    const yM = (row + 0.5) * designCellSizeM;
    for (let col = 0; col < widthCells; col += 1) {
      const xM = (col + 0.5) * designCellSizeM;
      const index = row * widthCells + col;

      // Shared domain warp, so swells and relief bend together.
      const warpU = xM / WARP_WAVELENGTH_M;
      const warpV = yM / WARP_WAVELENGTH_M;
      const warpedXM = xM + WARP_AMPLITUDE_M * warpNoise(warpU, warpV);
      const warpedYM = yM + WARP_AMPLITUDE_M * warpNoise(warpU + 57.3, warpV - 31.9);

      // Broad swells: two octaves of plain noise, in -1..1.
      const swellU = warpedXM / SWELL_WAVELENGTH_M;
      const swellV = warpedYM / SWELL_WAVELENGTH_M;
      const swell =
        (swellNoise(swellU, swellV) +
          0.5 *
            swellNoise(
              (OCTAVE_ROTATION_COS * swellU - OCTAVE_ROTATION_SIN * swellV) * 2 + OCTAVE_OFFSET_X,
              (OCTAVE_ROTATION_SIN * swellU + OCTAVE_ROTATION_COS * swellV) * 2 + OCTAVE_OFFSET_Y,
            )) /
        1.5;

      // Relief: ridged multifractal in 0..1 after F. K. Musgrave ("Texturing & Modeling: A
      // Procedural Approach", ch. 16). A ridged octave is (1 - |noise|)^2; every octave is
      // weighted by the one below it, so detail gathers on the crests and the hollows stay smooth.
      let sampleX = warpedXM / RELIEF_WAVELENGTH_M;
      let sampleY = warpedYM / RELIEF_WAVELENGTH_M;
      let noiseValue = reliefNoise(sampleX, sampleY);
      let rounding = RELIEF_CREST_ROUNDING;
      let signal = 1 + rounding - Math.sqrt(noiseValue * noiseValue + rounding * rounding);
      signal *= signal;
      let reliefSum = signal;
      let amplitude = 1;
      for (let octave = 1; octave < RELIEF_OCTAVES; octave += 1) {
        const rotatedX = OCTAVE_ROTATION_COS * sampleX - OCTAVE_ROTATION_SIN * sampleY;
        const rotatedY = OCTAVE_ROTATION_SIN * sampleX + OCTAVE_ROTATION_COS * sampleY;
        sampleX = rotatedX * RELIEF_LACUNARITY + OCTAVE_OFFSET_X;
        sampleY = rotatedY * RELIEF_LACUNARITY + OCTAVE_OFFSET_Y;
        amplitude *= RELIEF_GAIN;
        const weight = signal * RELIEF_FEEDBACK > 1 ? 1 : signal * RELIEF_FEEDBACK;
        noiseValue = reliefNoise(sampleX, sampleY);
        if (octave < RELIEF_RIDGED_OCTAVES) {
          rounding *= RELIEF_CREST_ROUNDING_GROWTH;
          signal = 1 + rounding - Math.sqrt(noiseValue * noiseValue + rounding * rounding);
          signal *= signal * weight;
        } else {
          signal = (0.5 + 0.5 * noiseValue) * weight;
        }
        reliefSum += amplitude * signal;
      }
      const relief = reliefSum / reliefAmplitudeSum - RELIEF_DATUM;

      // Ridge bodies: smooth swells along the two crest lines.
      let ridgeBodyM = 0;
      for (let ridgeIndex = 0; ridgeIndex < ridges.length; ridgeIndex += 1) {
        const ridge = ridges[ridgeIndex];
        const axis = ridge.axis;
        const relXM = xM - axis.originXM;
        const relYM = yM - axis.originYM;
        const alongM = relXM * axis.alongX + relYM * axis.alongY;
        if (alongM <= -ridge.halfLengthM || alongM >= ridge.halfLengthM) continue;
        const acrossM = relXM * axis.acrossX + relYM * axis.acrossY;
        const offsetM = acrossM - sampleProfile(axis.centreOffsetM, alongM);
        const baseHalfWidthM = offsetM >= 0 ? ridge.halfWidthPositiveM : ridge.halfWidthNegativeM;
        if (Math.abs(offsetM) >= baseHalfWidthM * (1 + RIDGE_SPUR_STRENGTH)) continue;
        const spur = spurNoise(
          alongM / RIDGE_SPUR_ALONG_WAVELENGTH_M,
          acrossM / RIDGE_SPUR_ACROSS_WAVELENGTH_M + ridge.spurNoiseRow,
        );
        const relative = Math.abs(offsetM) / (baseHalfWidthM * (1 + RIDGE_SPUR_STRENGTH * spur));
        if (relative >= 1) continue;
        const shoulder = 1 - Math.pow(relative, RIDGE_PROFILE_EXPONENT);
        ridgeBodyM += sampleProfile(ridge.crestHeightM, alongM) * shoulder * shoulder;
      }

      elevationM[index] =
        HILL_MEAN_ELEVATION_M +
        SWELL_AMPLITUDE_M * swell +
        ridgeBodyM +
        (RELIEF_AMPLITUDE_M + RELIEF_ON_RIDGE * ridgeBodyM) * relief;

      // Valley coordinates.
      const relXM = xM - valleyAxis.originXM;
      const relYM = yM - valleyAxis.originYM;
      const alongM = relXM * valleyAxis.alongX + relYM * valleyAxis.alongY;
      const offsetM =
        relXM * valleyAxis.acrossX + relYM * valleyAxis.acrossY - sampleProfile(valleyAxis.centreOffsetM, alongM);
      if (Math.abs(offsetM) < valley.reachM) {
        const shoreDisplacementM =
          SHORE_NOISE_STRENGTH *
          sampleProfile(valley.waterHalfWidthM, alongM) *
          (shoreNoise(xM / SHORE_NOISE_WAVELENGTH_M, yM / SHORE_NOISE_WAVELENGTH_M) +
            SHORE_DETAIL_WEIGHT *
              shoreNoise(xM / SHORE_DETAIL_WAVELENGTH_M + 71.3, yM / SHORE_DETAIL_WAVELENGTH_M - 28.6));
        valleyDistanceM[index] = Math.abs(offsetM + shoreDisplacementM);
        valleyAlongM[index] = alongM;
      } else {
        valleyDistanceM[index] = Infinity;
      }
    }
  }

  // Water width scale: the river and lakes are widened until they cover the target share of the map.
  let valleyCells = 0;
  for (let i = 0; i < cellCount; i += 1) {
    if (valleyDistanceM[i] !== Infinity) valleyCells += 1;
  }
  let waterWidthScale = WATER_WIDTH_SCALE_MIN;
  const targetWaterCells = Math.min(valleyCells, Math.round(valley.waterFraction * cellCount));
  if (targetWaterCells >= 1) {
    const relativeDistance = new Float32Array(valleyCells);
    let cursor = 0;
    for (let i = 0; i < cellCount; i += 1) {
      if (valleyDistanceM[i] !== Infinity) {
        relativeDistance[cursor] = valleyDistanceM[i] / sampleProfile(valley.waterHalfWidthM, valleyAlongM[i]);
        cursor += 1;
      }
    }
    waterWidthScale = Math.min(
      WATER_WIDTH_SCALE_MAX,
      Math.max(WATER_WIDTH_SCALE_MIN, selectKthSmallest(relativeDistance, targetWaterCells - 1)),
    );
  }

  // Pass 2: cut the valley. Inside the shoreline the surface is the flat water level; beyond it
  // come a low bank and the floodplain, then the valley side blending smoothly into the land.
  for (let i = 0; i < cellCount; i += 1) {
    const distanceM = valleyDistanceM[i];
    if (distanceM !== Infinity) {
      const alongM = valleyAlongM[i];
      const beyondShoreM = distanceM - waterWidthScale * sampleProfile(valley.waterHalfWidthM, alongM);
      if (beyondShoreM <= 0) {
        elevationM[i] = TERRAIN_MIN_ELEVATION_M;
      } else {
        const sideProgress =
          (beyondShoreM - sampleProfile(valley.floodplainWidthM, alongM)) / sampleProfile(valley.sideWidthM, alongM);
        if (sideProgress < 1) {
          const floorM =
            TERRAIN_MIN_ELEVATION_M +
            BANK_HEIGHT_M * (1 - Math.exp(-beyondShoreM / BANK_RISE_DISTANCE_M)) +
            FLOODPLAIN_GRADE * beyondShoreM;
          elevationM[i] = floorM + (elevationM[i] - floorM) * smootherstep01(sideProgress);
        }
      }
    }
  }

  // Tidy the water outline exactly as the land-cover sieve would: an islet too small to survive
  // as a land patch is flooded, a pond too small to survive as a water patch is filled to bank
  // level. "Water cell" and "cell at the minimum elevation" therefore stay the same set.
  const waterOutline = new Uint8Array(cellCount);
  for (let i = 0; i < cellCount; i += 1) {
    waterOutline[i] = elevationM[i] <= TERRAIN_MIN_ELEVATION_M ? LandCover.Water : LandCover.Open;
  }
  const tidiedOutline = waterOutline.slice();
  sievePatches(tidiedOutline, widthCells, minPatchCellCount(designCellSizeM));
  let highestM = TERRAIN_MIN_ELEVATION_M;
  for (let i = 0; i < cellCount; i += 1) {
    if (tidiedOutline[i] !== waterOutline[i]) {
      elevationM[i] =
        tidiedOutline[i] === LandCover.Water ? TERRAIN_MIN_ELEVATION_M : TERRAIN_MIN_ELEVATION_M + POND_FILL_HEIGHT_M;
    }
    // Compare the stored (single-precision) value so the rescale below hits the maximum exactly.
    const storedM = elevationM[i];
    if (storedM > highestM) highestM = storedM;
  }

  // Vertical rescale about the water level: the summit lands exactly on the design maximum,
  // scaled down with the landscape on maps smaller than the reference extent.
  const designReliefM = highestM - TERRAIN_MIN_ELEVATION_M;
  const verticalScale =
    designReliefM > 0
      ? (landscapeScale * (TERRAIN_MAX_ELEVATION_M - TERRAIN_MIN_ELEVATION_M)) / designReliefM
      : landscapeScale;
  let minElevationM = Infinity;
  let maxElevationM = -Infinity;
  for (let i = 0; i < cellCount; i += 1) {
    elevationM[i] = TERRAIN_MIN_ELEVATION_M + (elevationM[i] - TERRAIN_MIN_ELEVATION_M) * verticalScale;
    const storedM = elevationM[i];
    if (storedM < minElevationM) minElevationM = storedM;
    if (storedM > maxElevationM) maxElevationM = storedM;
  }

  const landCover = classifyLandCover(elevationM, widthCells, heightCells, cellSizeM, seedUint32, BIOME_MIX[biome]);
  return {
    seed: seedUint32,
    widthCells,
    heightCells,
    cellSizeM,
    elevationM,
    landCover,
    minElevationM,
    maxElevationM,
    archetype,
    biome,
  };
}

/** Height of the lowest dry ground above the water surface, before the vertical rescale (design m). */
const SHORE_STEP_M = 0.5;
/** Least share of the map that must be water for the land-cover water rule to pick exactly the flooded cells. */
const FLOOD_MIN_WATER_FRACTION = 0.017;
/** Most water a flooded landform may have: safely under the land-cover limit. */
const FLOOD_MAX_WATER_FRACTION = 0.22;

/**
 * A map of any landform other than the river valley: the landform's design surface is
 * flooded up to an elevation quantile (sea, lake or tarns), the shoreline is tidied like
 * the river's, and the heights are rescaled to the same range. The guarantees listed at
 * `generateTerrain` hold for these maps too.
 */
function generateLandformTerrain(
  seedUint32: number,
  archetype: Exclude<TerrainArchetype, 'riverValley'>,
  biome: TerrainBiome,
  widthCells: number,
  heightCells: number,
  cellSizeM: number,
): Terrain {
  const cellCount = widthCells * heightCells;
  const landscapeScale = Math.min(1, (Math.min(widthCells, heightCells) * cellSizeM) / TERRAIN_REFERENCE_EXTENT_M);
  const designCellSizeM = cellSizeM / landscapeScale;
  const field = buildLandform(archetype, seedUint32, widthCells, heightCells, designCellSizeM);
  const designM = field.elevationM;
  const minPatchCells = minPatchCellCount(designCellSizeM);

  // Flood the lowest ground. Small ponds do not survive the tidy-up, so the level is raised
  // until enough water remains for the land-cover rule to agree with the flooded set.
  let waterFraction = Math.min(FLOOD_MAX_WATER_FRACTION, Math.max(FLOOD_MIN_WATER_FRACTION, field.waterFraction));
  let waterLevelM = 0;
  let outline = new Uint8Array(cellCount);
  let tidied = outline;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const rank = Math.min(cellCount - 1, Math.max(0, Math.round(waterFraction * cellCount) - 1));
    waterLevelM = selectKthSmallest(designM, rank);
    outline = new Uint8Array(cellCount);
    for (let i = 0; i < cellCount; i += 1) {
      outline[i] = designM[i] <= waterLevelM ? LandCover.Water : LandCover.Open;
    }
    tidied = outline.slice();
    sievePatches(tidied, widthCells, minPatchCells);
    let waterCells = 0;
    for (let i = 0; i < cellCount; i += 1) {
      if (tidied[i] === LandCover.Water) waterCells += 1;
    }
    if (waterCells >= FLOOD_MIN_WATER_FRACTION * cellCount || waterFraction >= FLOOD_MAX_WATER_FRACTION) break;
    waterFraction = Math.min(FLOOD_MAX_WATER_FRACTION, waterFraction * 1.4);
  }

  // Heights above the water surface, in design metres: water is 0, the lowest shore one step up.
  const elevationM = new Float32Array(cellCount);
  let highestM = 0;
  let lowestM = Infinity;
  for (let i = 0; i < cellCount; i += 1) {
    let aboveWaterM = 0;
    if (tidied[i] !== LandCover.Water) {
      aboveWaterM =
        outline[i] === LandCover.Water ? POND_FILL_HEIGHT_M : SHORE_STEP_M + (designM[i] - waterLevelM);
    }
    elevationM[i] = aboveWaterM;
    if (elevationM[i] > highestM) highestM = elevationM[i];
    if (elevationM[i] < lowestM) lowestM = elevationM[i];
  }
  // A raster of a few cells can lose all its water in the tidy-up: its lowest ground then
  // takes the place of the water surface, so the minimum elevation is the same on every map.
  if (lowestM > 0) {
    for (let i = 0; i < cellCount; i += 1) elevationM[i] -= lowestM;
    highestM -= lowestM;
  }

  const verticalScale =
    highestM > 0 ? (landscapeScale * (TERRAIN_MAX_ELEVATION_M - TERRAIN_MIN_ELEVATION_M)) / highestM : landscapeScale;
  let minElevationM = Infinity;
  let maxElevationM = -Infinity;
  for (let i = 0; i < cellCount; i += 1) {
    elevationM[i] = TERRAIN_MIN_ELEVATION_M + elevationM[i] * verticalScale;
    const storedM = elevationM[i];
    if (storedM < minElevationM) minElevationM = storedM;
    if (storedM > maxElevationM) maxElevationM = storedM;
  }

  const mix: LandCoverMix = BIOME_MIX[biome];
  const landCover = classifyLandCover(elevationM, widthCells, heightCells, cellSizeM, seedUint32, mix);

  // The land-cover sieve works on all classes at once and can still move the shoreline by a
  // cell here and there (an islet split between two vegetation classes, say). The ground
  // follows the final water mask, so "water" and "at the minimum elevation" stay the same set.
  const dryShoreM = TERRAIN_MIN_ELEVATION_M + Math.min(POND_FILL_HEIGHT_M * verticalScale, maxElevationM - TERRAIN_MIN_ELEVATION_M);
  for (let i = 0; i < cellCount; i += 1) {
    if (landCover[i] === LandCover.Water) {
      elevationM[i] = TERRAIN_MIN_ELEVATION_M;
    } else if (elevationM[i] <= TERRAIN_MIN_ELEVATION_M && minElevationM < maxElevationM) {
      elevationM[i] = dryShoreM;
    }
  }
  return {
    seed: seedUint32,
    widthCells,
    heightCells,
    cellSizeM,
    elevationM,
    landCover,
    minElevationM,
    maxElevationM,
    archetype,
    biome,
  };
}

