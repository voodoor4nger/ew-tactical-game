/**
 * Landforms other than the river valley, and the choice of landform and biome
 * from the seed. Pure functions, no DOM.
 *
 * Each landform builds a "design" elevation field in metres (any datum); the
 * caller floods the lowest ground to make water, tidies the shoreline, rescales
 * the heights to the map's elevation range and classifies the land cover.
 */
import { createSimplex2D, fbm2D } from './noise';
import type { Noise2D } from './noise';
import { hashUint32, mulberry32 } from './rng';

/** The large-scale shape of a map. */
export type TerrainArchetype = 'riverValley' | 'highlands' | 'coast' | 'lakeBasin' | 'plains' | 'escarpment';

/** How wooded and how settled a map is. */
export type TerrainBiome = 'temperate' | 'boreal' | 'steppe' | 'farmland';

/**
 * Order matters: the landform of a seed is entry `hash(seed) % length`. The list
 * is arranged so that the default scenario seed (1337) is the river valley its
 * mission was laid out on.
 */
export const TERRAIN_ARCHETYPES: readonly TerrainArchetype[] = [
  'highlands',
  'coast',
  'lakeBasin',
  'plains',
  'escarpment',
  'riverValley',
];

/** As above: seed 1337 is 'temperate'. */
export const TERRAIN_BIOMES: readonly TerrainBiome[] = ['boreal', 'temperate', 'steppe', 'farmland'];

export const ARCHETYPE_NAMES: Readonly<Record<TerrainArchetype, string>> = {
  riverValley: 'river valley',
  highlands: 'highlands',
  coast: 'coast',
  lakeBasin: 'lake basin',
  plains: 'plains and isolated hills',
  escarpment: 'escarpment',
};

export const BIOME_NAMES: Readonly<Record<TerrainBiome, string>> = {
  temperate: 'temperate mixed',
  boreal: 'boreal forest',
  steppe: 'open steppe',
  farmland: 'settled farmland',
};

/** Landform of a seed. */
export function archetypeOfSeed(seed: number): TerrainArchetype {
  return TERRAIN_ARCHETYPES[hashUint32(((seed >>> 0) ^ 0x61726368) >>> 0) % TERRAIN_ARCHETYPES.length];
}

/** Biome of a seed (independent of its landform). */
export function biomeOfSeed(seed: number): TerrainBiome {
  return TERRAIN_BIOMES[hashUint32(((seed >>> 0) ^ 0x62696f6d) >>> 0) % TERRAIN_BIOMES.length];
}

/** Multipliers on the land-cover shares of the temperate default. */
export interface LandCoverMix {
  readonly forestScale: number;
  readonly woodlandScale: number;
  readonly builtScale: number;
}

export const BIOME_MIX: Readonly<Record<TerrainBiome, LandCoverMix>> = {
  temperate: { forestScale: 1, woodlandScale: 1, builtScale: 1 },
  boreal: { forestScale: 1.7, woodlandScale: 1.15, builtScale: 0.5 },
  steppe: { forestScale: 0.2, woodlandScale: 0.55, builtScale: 0.8 },
  farmland: { forestScale: 0.45, woodlandScale: 0.8, builtScale: 2 },
};

/** What a landform hands back: the design elevations and the share of the map to flood. */
export interface LandformField {
  readonly elevationM: Float32Array;
  /** Share of the cells (the lowest ones) that become water. */
  readonly waterFraction: number;
}

function smoothstep(edge0: number, edge1: number, value: number): number {
  const t = Math.min(1, Math.max(0, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Ridged multifractal in roughly 0..1, after F. K. Musgrave ("Texturing & Modeling: A Procedural
 * Approach", ch. 16): an octave is (1 - |noise|)^2 with a slightly rounded crest, and every
 * octave is weighted by the one below it, so detail gathers on the ridges and hollows stay smooth.
 */
function ridged(noise: Noise2D, x: number, y: number, octaves: number): number {
  let sampleX = x;
  let sampleY = y;
  let rounding = 0.1;
  let value = noise(sampleX, sampleY);
  let signal = 1 + rounding - Math.sqrt(value * value + rounding * rounding);
  signal *= signal;
  let sum = signal;
  let amplitude = 1;
  let amplitudeSum = 1;
  for (let octave = 1; octave < octaves; octave += 1) {
    // Rotate and offset between octaves to hide the noise lattice.
    const rotatedX = 0.8 * sampleX - 0.6 * sampleY;
    const rotatedY = 0.6 * sampleX + 0.8 * sampleY;
    sampleX = rotatedX * 2.1 + 19.19;
    sampleY = rotatedY * 2.1 + 7.31;
    amplitude *= 0.5;
    rounding *= 1.6;
    const weight = Math.min(1, signal * 2);
    value = noise(sampleX, sampleY);
    signal = 1 + rounding - Math.sqrt(value * value + rounding * rounding);
    signal *= signal * weight;
    sum += amplitude * signal;
    amplitudeSum += amplitude;
  }
  return sum / amplitudeSum;
}

interface Grid {
  readonly widthCells: number;
  readonly heightCells: number;
  /** Cell size in design metres. */
  readonly cellSizeM: number;
}

function forEachCell(grid: Grid, visit: (index: number, xM: number, yM: number) => void): void {
  for (let row = 0; row < grid.heightCells; row += 1) {
    const yM = (row + 0.5) * grid.cellSizeM;
    for (let col = 0; col < grid.widthCells; col += 1) {
      visit(row * grid.widthCells + col, (col + 0.5) * grid.cellSizeM, yM);
    }
  }
}

/** Rugged high country: long sharp ridges, broad massifs and deep glens, with lakes in the lowest hollows. */
function highlands(seed: number, grid: Grid): LandformField {
  const crests = createSimplex2D(hashUint32(seed ^ 0x68696768));
  const swell = createSimplex2D(hashUint32(seed ^ 0x6873776c));
  const warp = createSimplex2D(hashUint32(seed ^ 0x68777270));
  const detail = createSimplex2D(hashUint32(seed ^ 0x68647461));
  const elevationM = new Float32Array(grid.widthCells * grid.heightCells);
  forEachCell(grid, (index, xM, yM) => {
    // A gentle bend, so the ridge lines do not run straight (kept weak: a strong warp shears the crests).
    const warpedXM = xM + 450 * warp(xM / 9000, yM / 9000);
    const warpedYM = yM + 450 * warp(xM / 9000 + 41.7, yM / 9000 - 12.3);
    const massif = 0.5 + 0.5 * fbm2D(swell, xM / 13000, yM / 13000, 2, 2, 0.5);
    const crest = ridged(crests, warpedXM / 6500, warpedYM / 6500, 5);
    elevationM[index] =
      230 * massif +
      // Crests stand highest on the massifs; the glens between them stay lower and smoother.
      430 * crest * (0.4 + 0.6 * massif) +
      40 * fbm2D(detail, xM / 2600, yM / 2600, 4, 2, 0.5);
  });
  return { elevationM, waterFraction: 0.035 };
}

/** A coast: open sea along one side, a coastal plain with bays and headlands, hills rising inland. */
function coast(seed: number, grid: Grid): LandformField {
  const random = mulberry32(hashUint32(seed ^ 0x636f6173));
  const shore = createSimplex2D(hashUint32(seed ^ 0x63736872));
  const hills = createSimplex2D(hashUint32(seed ^ 0x6368696c));
  const crests = createSimplex2D(hashUint32(seed ^ 0x63637273));
  const angle = 2 * Math.PI * random();
  const towardLandX = Math.cos(angle);
  const towardLandY = Math.sin(angle);
  const widthM = grid.widthCells * grid.cellSizeM;
  const heightM = grid.heightCells * grid.cellSizeM;
  const halfSpanM = 0.5 * (Math.abs(towardLandX) * widthM + Math.abs(towardLandY) * heightM);
  const elevationM = new Float32Array(grid.widthCells * grid.heightCells);
  forEachCell(grid, (index, xM, yM) => {
    // Distance inland from the seaward edge of the map, with bays and headlands.
    const acrossM = (xM - widthM / 2) * towardLandX + (yM - heightM / 2) * towardLandY + halfSpanM;
    const inlandM = acrossM + 1500 * fbm2D(shore, xM / 5200, yM / 5200, 3, 2, 0.5);
    const rise = smoothstep(0, 0.75 * 2 * halfSpanM, inlandM);
    elevationM[index] =
      -60 +
      0.012 * inlandM +
      300 * rise * rise +
      (22 + 130 * rise) * fbm2D(hills, xM / 4200, yM / 4200, 4, 2, 0.5) +
      // Coastal ranges: long crests that grow inland.
      360 * rise * ridged(crests, xM / 8000, yM / 8000, 5);
  });
  return { elevationM, waterFraction: 0.13 + 0.06 * random() };
}

/** A basin: a large lake with an irregular shore and islands, ringed by hills. */
function lakeBasin(seed: number, grid: Grid): LandformField {
  const random = mulberry32(hashUint32(seed ^ 0x6c616b65));
  const hills = createSimplex2D(hashUint32(seed ^ 0x6c68696c));
  const crests = createSimplex2D(hashUint32(seed ^ 0x6c637273));
  const floor = createSimplex2D(hashUint32(seed ^ 0x6c666c72));
  const widthM = grid.widthCells * grid.cellSizeM;
  const heightM = grid.heightCells * grid.cellSizeM;
  const centreXM = widthM * (0.35 + 0.3 * random());
  const centreYM = heightM * (0.35 + 0.3 * random());
  const stretch = 0.7 + 0.6 * random();
  const turn = Math.PI * random();
  const radiusM = 0.5 * Math.min(widthM, heightM);
  const elevationM = new Float32Array(grid.widthCells * grid.heightCells);
  forEachCell(grid, (index, xM, yM) => {
    const dx = xM - centreXM;
    const dy = yM - centreYM;
    const alongM = dx * Math.cos(turn) + dy * Math.sin(turn);
    const acrossM = -dx * Math.sin(turn) + dy * Math.cos(turn);
    const rim = Math.min(1.6, Math.hypot(alongM * stretch, acrossM / stretch) / radiusM);
    const bowl = rim * rim;
    elevationM[index] =
      260 * bowl +
      (20 + 90 * bowl) * fbm2D(hills, xM / 4000, yM / 4000, 4, 2, 0.5) +
      // The surrounding hills: crests that rise with distance from the lake.
      340 * Math.min(1, bowl) * ridged(crests, xM / 7500, yM / 7500, 5) +
      30 * fbm2D(floor, xM / 1700, yM / 1700, 3, 2, 0.5);
  });
  return { elevationM, waterFraction: 0.08 + 0.06 * random() };
}

/** Wide, gently rolling plains with low swells and a handful of isolated hills that command long views. */
function plains(seed: number, grid: Grid): LandformField {
  const random = mulberry32(hashUint32(seed ^ 0x706c6169));
  const roll = createSimplex2D(hashUint32(seed ^ 0x70726f6c));
  const ripple = createSimplex2D(hashUint32(seed ^ 0x70726970));
  const rock = createSimplex2D(hashUint32(seed ^ 0x70726f63));
  const widthM = grid.widthCells * grid.cellSizeM;
  const heightM = grid.heightCells * grid.cellSizeM;
  interface Hill {
    xM: number;
    yM: number;
    /** Half-width across the hill's short axis (m). */
    radiusM: number;
    /** Long axis over short axis. */
    aspect: number;
    cos: number;
    sin: number;
    heightM: number;
    /** Share of the radius taken by the summit plateau: large for a mesa, near zero for a rounded hill. */
    flatTop: number;
    noiseRow: number;
  }
  const hills: Hill[] = [];
  const hillCount = 3 + Math.floor(5 * random());
  for (let i = 0; i < hillCount; i += 1) {
    const turn = Math.PI * random();
    const size = random();
    const minorRadiusM = 450 + 950 * size * size;
    hills.push({
      xM: widthM * (0.06 + 0.88 * random()),
      yM: heightM * (0.06 + 0.88 * random()),
      radiusM: minorRadiusM,
      aspect: 1 + 1.8 * random(),
      cos: Math.cos(turn),
      sin: Math.sin(turn),
      // Height goes with girth, so no hill is a needle.
      heightM: Math.min(290, minorRadiusM * (0.2 + 0.12 * random())),
      flatTop: random() < 0.4 ? 0.3 + 0.35 * random() : 0.05 * random(),
      noiseRow: 37.1 * i,
    });
  }
  const elevationM = new Float32Array(grid.widthCells * grid.heightCells);
  forEachCell(grid, (index, xM, yM) => {
    const swellCrest = ridged(roll, xM / 11000 + 5.5, yM / 11000 - 3.1, 3);
    let elevation =
      60 +
      30 * fbm2D(roll, xM / 7000, yM / 7000, 3, 2, 0.5) +
      70 * swellCrest * swellCrest +
      8 * fbm2D(ripple, xM / 1400, yM / 1400, 3, 2, 0.5);
    for (const hill of hills) {
      const dx = xM - hill.xM;
      const dy = yM - hill.yM;
      const alongM = (dx * hill.cos + dy * hill.sin) / hill.aspect;
      const acrossM = -dx * hill.sin + dy * hill.cos;
      const reach = Math.hypot(alongM, acrossM) / hill.radiusM;
      if (reach >= 2) continue;
      // Spurs and re-entrants: the outline swells and shrinks around the hill.
      const outline = 1 + 0.38 * fbm2D(rock, xM / 2300 + hill.noiseRow, yM / 2300, 3, 2, 0.5);
      const body = 1 - smoothstep(hill.flatTop, 1.3, reach / outline);
      if (body <= 0) continue;
      elevation += hill.heightM * body * (0.85 + 0.15 * fbm2D(rock, xM / 1700, yM / 1700 + hill.noiseRow, 3, 2, 0.5));
    }
    elevationM[index] = elevation;
  });
  return { elevationM, waterFraction: 0.02 };
}

/** A high plateau and a lowland, divided by a winding escarpment with embayments, gullies and outlying buttes. */
function escarpment(seed: number, grid: Grid): LandformField {
  const random = mulberry32(hashUint32(seed ^ 0x65736361));
  const wander = createSimplex2D(hashUint32(seed ^ 0x65776e64));
  const gullies = createSimplex2D(hashUint32(seed ^ 0x6563616e));
  const low = createSimplex2D(hashUint32(seed ^ 0x656c6f77));
  const high = createSimplex2D(hashUint32(seed ^ 0x65686967));
  const angle = 2 * Math.PI * random();
  const upX = Math.cos(angle);
  const upY = Math.sin(angle);
  const widthM = grid.widthCells * grid.cellSizeM;
  const heightM = grid.heightCells * grid.cellSizeM;
  const offsetM = (random() - 0.5) * 0.25 * Math.min(widthM, heightM);
  const scarpHeightM = 230 + 110 * random();
  const elevationM = new Float32Array(grid.widthCells * grid.heightCells);
  forEachCell(grid, (index, xM, yM) => {
    // Signed distance from the plateau edge (positive on the plateau). The broad term makes
    // the edge wander, the finer one cuts embayments and leaves promontories and buttes.
    const acrossM =
      (xM - widthM / 2) * upX +
      (yM - heightM / 2) * upY -
      offsetM +
      2100 * fbm2D(wander, xM / 7500, yM / 7500, 2, 2, 0.5) +
      600 * fbm2D(wander, xM / 2600 + 63.2, yM / 2600 - 18.4, 3, 2, 0.5);
    const scarp = smoothstep(-450, 450, acrossM);
    // Gullies: channels that drain the plateau rim and fade out further back.
    const channel = 1 - Math.abs(fbm2D(gullies, xM / 3200, yM / 3200, 2, 2, 0.5));
    const gully = smoothstep(0.55, 0.97, channel) * smoothstep(-300, 500, acrossM) * (1 - smoothstep(600, 2600, acrossM));
    const lowlandM = 34 * fbm2D(low, xM / 4200, yM / 4200, 4, 2, 0.5) + 0.006 * Math.max(0, -acrossM);
    const plateauM =
      scarpHeightM +
      45 * fbm2D(high, xM / 5200, yM / 5200, 4, 2, 0.5) +
      // Rounded tops further back on the plateau.
      90 * smoothstep(1500, 6000, acrossM) * ridged(high, xM / 8000 + 9.1, yM / 8000, 4) +
      0.008 * Math.max(0, acrossM) -
      70 * gully;
    elevationM[index] = 70 + (1 - scarp) * lowlandM + scarp * plateauM;
  });
  return { elevationM, waterFraction: 0.025 };
}

/** Builds the design elevation field of a landform other than the river valley. */
export function buildLandform(
  archetype: Exclude<TerrainArchetype, 'riverValley'>,
  seed: number,
  widthCells: number,
  heightCells: number,
  designCellSizeM: number,
): LandformField {
  const grid: Grid = { widthCells, heightCells, cellSizeM: designCellSizeM };
  switch (archetype) {
    case 'highlands':
      return highlands(seed, grid);
    case 'coast':
      return coast(seed, grid);
    case 'lakeBasin':
      return lakeBasin(seed, grid);
    case 'plains':
      return plains(seed, grid);
    default:
      return escarpment(seed, grid);
  }
}
