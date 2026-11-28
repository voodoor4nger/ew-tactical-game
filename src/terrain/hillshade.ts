/**
 * Analytical hillshading of the elevation raster. Pure function, no DOM: the
 * renderer turns the returned grey levels into a texture.
 *
 * Gradients use Horn's method (B. K. P. Horn, "Hill shading and the reflectance
 * map", Proc. IEEE 69(1), 1981): the third-order finite difference over the 3 x 3
 * neighbourhood with weights 1-2-1. The shade is the Lambertian term, i.e. the
 * dot product of the (vertically exaggerated) surface normal with the direction
 * to the sun, which is the usual GIS hillshade formula
 *   cos(zenith) * cos(slope) + sin(zenith) * sin(slope) * cos(azimuth - aspect).
 */
import type { Terrain } from '../data/types';

export interface HillshadeOptions {
  /** Direction the light comes from, degrees clockwise from north. Default 315 (north-west). */
  sunAzimuthDeg?: number;
  /** Sun elevation above the horizon in degrees. Default 45. */
  sunAltitudeDeg?: number;
  /** Factor applied to elevation differences before shading. Default 2. */
  verticalExaggeration?: number;
}

export const DEFAULT_SUN_AZIMUTH_DEG = 315;
export const DEFAULT_SUN_ALTITUDE_DEG = 45;
/**
 * Default vertical exaggeration. The terrain's typical slopes (5 to 15 deg at
 * 30 m cells) are too gentle to read at 1x; 2x separates lit and shaded flanks
 * clearly without sending the steepest ridge flanks to black.
 */
export const DEFAULT_VERTICAL_EXAGGERATION = 2;

const DEG_TO_RAD = Math.PI / 180;

/**
 * Copies a row-major raster into a (widthCells + 2) x (heightCells + 2) raster
 * with a one-cell border filled by linear extrapolation (border = 2 * edge -
 * next-inner). A 3 x 3 gradient stencil can then run over every real cell
 * without bounds checks, and a planar surface keeps its exact gradient right up
 * to the map edge (no darker or lighter one-cell frame). Where the raster is
 * only one cell wide or high the border replicates the edge instead.
 */
export function padRasterByExtrapolation(
  values: Float32Array,
  widthCells: number,
  heightCells: number,
): Float32Array {
  const paddedWidth = widthCells + 2;
  const paddedHeight = heightCells + 2;
  const padded = new Float32Array(paddedWidth * paddedHeight);

  for (let row = 0; row < heightCells; row += 1) {
    const sourceOffset = row * widthCells;
    const targetOffset = (row + 1) * paddedWidth + 1;
    for (let col = 0; col < widthCells; col += 1) {
      padded[targetOffset + col] = values[sourceOffset + col];
    }
  }

  // North and south border rows (interior columns only; the corners follow below).
  const lastRowOffset = heightCells * paddedWidth;
  for (let col = 1; col <= widthCells; col += 1) {
    const north = padded[paddedWidth + col];
    const south = padded[lastRowOffset + col];
    if (heightCells >= 2) {
      padded[col] = 2 * north - padded[2 * paddedWidth + col];
      padded[lastRowOffset + paddedWidth + col] = 2 * south - padded[lastRowOffset - paddedWidth + col];
    } else {
      padded[col] = north;
      padded[lastRowOffset + paddedWidth + col] = south;
    }
  }

  // West and east border columns for every padded row, which also fills the corners.
  for (let row = 0; row < paddedHeight; row += 1) {
    const offset = row * paddedWidth;
    const west = padded[offset + 1];
    const east = padded[offset + widthCells];
    if (widthCells >= 2) {
      padded[offset] = 2 * west - padded[offset + 2];
      padded[offset + widthCells + 1] = 2 * east - padded[offset + widthCells - 1];
    } else {
      padded[offset] = west;
      padded[offset + widthCells + 1] = east;
    }
  }
  return padded;
}

/**
 * Hillshade of a terrain: one grey level 0..255 per cell, row-major (row 0 is
 * the north edge). Flat ground gets round(255 * sin(sunAltitude)), 180 by
 * default; slopes facing the sun are brighter, slopes facing away darker, and
 * self-shadowed facets clamp to 0. Cast shadows are not modelled.
 *
 * With the default azimuth of 315 deg the sun is in the north-west, so slopes
 * facing the top-left of the screen are lit.
 */
export function computeHillshade(terrain: Terrain, options: HillshadeOptions = {}): Uint8Array {
  const { widthCells, heightCells, cellSizeM } = terrain;
  const sunAzimuthRad = (options.sunAzimuthDeg ?? DEFAULT_SUN_AZIMUTH_DEG) * DEG_TO_RAD;
  const sunAltitudeRad = (options.sunAltitudeDeg ?? DEFAULT_SUN_ALTITUDE_DEG) * DEG_TO_RAD;
  const verticalExaggeration = options.verticalExaggeration ?? DEFAULT_VERTICAL_EXAGGERATION;

  // Unit vector from the ground towards the sun in map axes (+x east, +y south, +z up).
  const sunX = Math.sin(sunAzimuthRad) * Math.cos(sunAltitudeRad);
  const sunY = -Math.cos(sunAzimuthRad) * Math.cos(sunAltitudeRad);
  const sunZ = Math.sin(sunAltitudeRad);

  const shade = new Uint8Array(widthCells * heightCells);
  if (shade.length === 0) return shade;

  const padded = padRasterByExtrapolation(terrain.elevationM, widthCells, heightCells);
  const paddedWidth = widthCells + 2;
  // Horn: weighted difference of the two outer columns / rows over 8 cell sizes.
  const gradientScale = verticalExaggeration / (8 * cellSizeM);

  for (let row = 0; row < heightCells; row += 1) {
    const north = row * paddedWidth;
    const middle = north + paddedWidth;
    const south = middle + paddedWidth;
    const outOffset = row * widthCells;
    for (let col = 0; col < widthCells; col += 1) {
      const northWest = padded[north + col];
      const northMid = padded[north + col + 1];
      const northEast = padded[north + col + 2];
      const west = padded[middle + col];
      const east = padded[middle + col + 2];
      const southWest = padded[south + col];
      const southMid = padded[south + col + 1];
      const southEast = padded[south + col + 2];

      // d(elevation)/dx (towards the east) and /dy (towards the south), exaggerated.
      const slopeX = (northEast + 2 * east + southEast - (northWest + 2 * west + southWest)) * gradientScale;
      const slopeY = (southWest + 2 * southMid + southEast - (northWest + 2 * northMid + northEast)) * gradientScale;

      // Surface normal is (-slopeX, -slopeY, 1) / length.
      const lambert = (sunZ - slopeX * sunX - slopeY * sunY) / Math.sqrt(1 + slopeX * slopeX + slopeY * slopeY);
      shade[outOffset + col] = lambert > 0 ? Math.round(255 * lambert) : 0;
    }
  }
  return shade;
}
