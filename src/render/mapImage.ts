/**
 * Base map image: land-cover tint, hypsometric lightening and hillshade combined
 * into one RGBA raster. Pure function of the terrain (no DOM, no PixiJS), so it
 * can be rendered and checked outside the browser.
 */
import { LAND_COVER_COUNT, LandCover } from '../data/types';
import type { Terrain } from '../data/types';
import { computeHillshade } from '../terrain/hillshade';

type Rgb = readonly [number, number, number];

/** Base colour per land-cover class before hypsometric tint and hillshade. */
export const LAND_COVER_BASE_RGB: readonly Rgb[] = [
  [164, 180, 108], // open / grass: light olive green
  [104, 152, 84], // light woodland: mid green
  [42, 96, 58], // dense forest: dark green
  [58, 112, 172], // water: blue
  [172, 160, 150], // built-up: warm grey
];

/** Colour the land classes drift towards with height (pale rock / dry grass). */
const HIGH_GROUND_RGB: Rgb = [232, 226, 200];
/** Blend towards HIGH_GROUND_RGB at the highest elevation of the map. */
const HYPSOMETRIC_STRENGTH = 0.3;
/** Brightness factor at the lowest elevation (1 at the highest). */
const LOW_GROUND_BRIGHTNESS = 0.9;
/** Hillshade grey level of flat ground with the default 45 deg sun (255 * sin 45 deg). */
const FLAT_SHADE_LEVEL = 180;
/** How strongly the hillshade modulates the tint (0 = none, 1 = full multiply). */
const HILLSHADE_STRENGTH = 0.85;
/** Highlights (lit slopes) are compressed by this factor so they do not wash out to white. */
const HIGHLIGHT_GAIN = 0.6;
/** Darkest light factor, so the tint stays readable in the deepest shade. */
const MIN_LIGHT = 0.3;

/**
 * Builds the base map image: RGBA, 4 bytes per cell, row-major, row 0 = north.
 * Per cell: land-cover base colour, lightened with elevation, multiplied by the
 * hillshade normalised so that flat ground keeps the base colour.
 */
export function buildMapImage(terrain: Terrain, hillshade?: Uint8Array): Uint8ClampedArray {
  const cellCount = terrain.widthCells * terrain.heightCells;
  const shade = hillshade ?? computeHillshade(terrain);
  const rgba = new Uint8ClampedArray(cellCount * 4);
  const elevationM = terrain.elevationM;
  const landCover = terrain.landCover;
  const minElevationM = terrain.minElevationM;
  const elevationRangeM = Math.max(1, terrain.maxElevationM - minElevationM);

  for (let i = 0; i < cellCount; i += 1) {
    const cover = landCover[i];
    const base = LAND_COVER_BASE_RGB[cover < LAND_COVER_COUNT ? cover : LandCover.Open];
    let heightFraction = (elevationM[i] - minElevationM) / elevationRangeM;
    if (heightFraction < 0) heightFraction = 0;
    else if (heightFraction > 1) heightFraction = 1;

    // Water keeps its colour; land gets the hypsometric lightening.
    const blend = cover === LandCover.Water ? 0 : HYPSOMETRIC_STRENGTH * heightFraction;
    const brightness =
      cover === LandCover.Water ? 1 : LOW_GROUND_BRIGHTNESS + (1 - LOW_GROUND_BRIGHTNESS) * heightFraction;
    let light = 1 + HILLSHADE_STRENGTH * (shade[i] / FLAT_SHADE_LEVEL - 1);
    if (light > 1) light = 1 + (light - 1) * HIGHLIGHT_GAIN;
    else if (light < MIN_LIGHT) light = MIN_LIGHT;
    light *= brightness;

    const out = i * 4;
    rgba[out] = (base[0] + (HIGH_GROUND_RGB[0] - base[0]) * blend) * light;
    rgba[out + 1] = (base[1] + (HIGH_GROUND_RGB[1] - base[1]) * blend) * light;
    rgba[out + 2] = (base[2] + (HIGH_GROUND_RGB[2] - base[2]) * blend) * light;
    rgba[out + 3] = 255;
  }
  return rgba;
}
