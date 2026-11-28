/**
 * Conversions from a sim result raster to the RGBA pixels of the overlay texture.
 * Pure functions (no DOM, no PixiJS), so they are unit-tested.
 *
 * A conversion has the `RasterToRgba` shape and is handed to `RasterOverlay.paint`
 * (overlays.ts). The output is PREMULTIPLIED alpha, 4 bytes per cell, row-major:
 * the colour channels are already multiplied by alpha / 255, which is what the
 * overlay texture ('premultiplied-alpha') and PixiJS's blending expect.
 */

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
