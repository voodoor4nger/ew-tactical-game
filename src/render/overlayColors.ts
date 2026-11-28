/**
 * Conversions from a sim result raster to the RGBA pixels of the overlay texture:
 * the viewshed veil and the coverage heatmap (SNR through the viridis table of
 * colormap.ts). Pure functions (no DOM, no PixiJS), so they are unit-tested.
 *
 * A conversion has the `RasterToRgba` shape and is handed to `RasterOverlay.paint`
 * (overlays.ts). The output is PREMULTIPLIED alpha, 4 bytes per cell, row-major:
 * the colour channels are already multiplied by alpha / 255, which is what the
 * overlay texture ('premultiplied-alpha') and PixiJS's blending expect.
 */

import { SNR_CLAMP_MAX_DB, SNR_CLAMP_MIN_DB, VIRIDIS_LUT } from './colormap';

/**
 * Converts rows [rowStart, rowEnd) of `raster` (row-major, `widthCells` wide) into
 * the same rows of `outRgba` (premultiplied RGBA, 4 bytes per cell).
 */
export type RasterToRgba<TRaster> = (
  raster: TRaster,
  outRgba: Uint8Array,
  widthCells: number,
  rowStart: number,
  rowEnd: number,
) => void;

/** Packs a straight-alpha colour into premultiplied RGBA bytes. */
export function premultipliedRgba(
  red: number,
  green: number,
  blue: number,
  alpha: number,
): readonly [number, number, number, number] {
  const alphaByte = Math.round(Math.min(1, Math.max(0, alpha)) * 255);
  const factor = alphaByte / 255;
  return [Math.round(red * factor), Math.round(green * factor), Math.round(blue * factor), alphaByte];
}

/**
 * Viewshed shade: terrain WITHOUT line of sight is covered with this dark blue-grey
 * veil; visible terrain stays completely clear, so the hillshade, the land-cover
 * tint and the contours remain readable exactly where the sensor can see.
 */
export const VIEWSHED_HIDDEN_RGBA = premultipliedRgba(6, 10, 18, 0.58);

/** Viewshed raster (1 = visible, 0 = not visible) -> clear / dark veil. */
export const viewshedToRgba: RasterToRgba<Uint8Array> = (raster, outRgba, widthCells, rowStart, rowEnd) => {
  const [red, green, blue, alpha] = VIEWSHED_HIDDEN_RGBA;
  const end = rowEnd * widthCells;
  for (let i = rowStart * widthCells; i < end; i += 1) {
    const out = i * 4;
    if (raster[i] !== 0) {
      outRgba[out] = 0;
      outRgba[out + 1] = 0;
      outRgba[out + 2] = 0;
      outRgba[out + 3] = 0;
    } else {
      outRgba[out] = red;
      outRgba[out + 1] = green;
      outRgba[out + 2] = blue;
      outRgba[out + 3] = alpha;
    }
  }
};

/** Number of non-zero cells of a viewshed raster (visible cells). */
export function countVisibleCells(raster: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < raster.length; i += 1) {
    if (raster[i] !== 0) count += 1;
  }
  return count;
}

// ---------------------------------------------------------------------------
// Coverage heatmap
// ---------------------------------------------------------------------------

/**
 * Opacity of the coverage heatmap. High enough that a colour on the map can be
 * matched against the legend bar, low enough that the hillshade and the contour
 * lines of the terrain below stay faintly readable.
 */
export const HEATMAP_ALPHA = 0.8;

/** Premultiplied RGBA table (256 x 4 bytes) of a colormap table (256 x 3 bytes) at one opacity. */
export function premultipliedLut(lut: Uint8Array, alpha: number): Uint8Array {
  const entryCount = lut.length / 3;
  const out = new Uint8Array(entryCount * 4);
  for (let i = 0; i < entryCount; i += 1) {
    out.set(premultipliedRgba(lut[i * 3], lut[i * 3 + 1], lut[i * 3 + 2], alpha), i * 4);
  }
  return out;
}

/** Builds the SNR -> heatmap colour conversion for a colormap table and an opacity. */
export function makeSnrToRgba(lut: Uint8Array, alpha: number): RasterToRgba<Float32Array> {
  const table = premultipliedLut(lut, alpha);
  const lastIndex = lut.length / 3 - 1;
  const scale = lastIndex / (SNR_CLAMP_MAX_DB - SNR_CLAMP_MIN_DB);
  return (raster, outRgba, widthCells, rowStart, rowEnd) => {
    const end = rowEnd * widthCells;
    for (let i = rowStart * widthCells; i < end; i += 1) {
      const out = i * 4;
      const snrDb = raster[i];
      // `snrDb !== snrDb` is the NaN test: a cell without a value stays clear.
      if (snrDb !== snrDb) {
        outRgba[out] = 0;
        outRgba[out + 1] = 0;
        outRgba[out + 2] = 0;
        outRgba[out + 3] = 0;
        continue;
      }
      // Clamp to -10 .. +30 dB, then the nearest table entry.
      const position = (snrDb - SNR_CLAMP_MIN_DB) * scale;
      const index = position <= 0 ? 0 : position >= lastIndex ? lastIndex : (position + 0.5) | 0;
      const entry = index * 4;
      outRgba[out] = table[entry];
      outRgba[out + 1] = table[entry + 1];
      outRgba[out + 2] = table[entry + 2];
      outRgba[out + 3] = table[entry + 3];
    }
  };
}

/**
 * Coverage raster (SNR in dB) -> viridis at `HEATMAP_ALPHA`, the SNR clamped to
 * -10 .. +30 dB. NaN cells stay transparent.
 */
export const snrToRgba: RasterToRgba<Float32Array> = makeSnrToRgba(VIRIDIS_LUT, HEATMAP_ALPHA);

/** Fraction (0 to 1) of the cells of `raster` whose value is above `threshold`. An empty raster gives 0. */
export function fractionAbove(raster: Float32Array, threshold: number): number {
  if (raster.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < raster.length; i += 1) {
    if (raster[i] > threshold) count += 1;
  }
  return count / raster.length;
}
