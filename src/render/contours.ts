/**
 * Contour lines of the elevation raster.
 *
 * `computeContourSegments` is a pure marching-squares pass (no DOM) over the
 * quads spanned by four neighbouring cell centres; `drawContourCanvas` strokes
 * the result into an offscreen canvas at a multiple of the raster resolution so
 * the lines are thin and anti-aliased rather than cell-shaped.
 */
import type { Terrain } from '../data/types';

/** Vertical spacing of the contour lines (m). */
export const CONTOUR_INTERVAL_M = 50;
/** Every contour at a multiple of this elevation is drawn heavier (m). */
export const CONTOUR_INDEX_INTERVAL_M = 250;
/** Contour canvas pixels per raster cell: 512 cells -> 2048 px. */
export const CONTOUR_CANVAS_SCALE = 4;

export interface ContourSegments {
  /**
   * Line segments of the ordinary contours, 4 numbers each (x0, y0, x1, y1) in
   * raster coordinates measured in cells from the map's north-west corner: the
   * centre of cell (col, row) is (col + 0.5, row + 0.5). Multiply by the cell
   * size for world metres.
   */
  readonly regular: Float32Array;
  /** Segments of the index contours (multiples of the index interval), same layout. */
  readonly index: Float32Array;
}

/** Growable flat list of segment coordinates. */
class SegmentBuffer {
  private values = new Float32Array(1 << 16);
  private length = 0;

  push(x0: number, y0: number, x1: number, y1: number): void {
    if (this.length + 4 > this.values.length) {
      const grown = new Float32Array(this.values.length * 2);
      grown.set(this.values);
      this.values = grown;
    }
    const values = this.values;
    values[this.length] = x0;
    values[this.length + 1] = y0;
    values[this.length + 2] = x1;
    values[this.length + 3] = y1;
    this.length += 4;
  }

  toArray(): Float32Array {
    return this.values.slice(0, this.length);
  }
}

/**
 * Marching squares over the elevation raster.
 *
 * A corner counts as "above" a level when its elevation is >= the level, so a
 * plateau lying exactly on a level (the flat water surface, for example)
 * produces no speckle: the line runs along the outside of the plateau only.
 * Crossing points are linearly interpolated along the quad edges; the two
 * ambiguous saddle cases are resolved with the mean of the four corners.
 *
 * @param elevationM       row-major elevation raster (m)
 * @param widthCells       raster width
 * @param heightCells      raster height
 * @param intervalM        contour spacing (m), > 0
 * @param indexIntervalM   index-contour spacing (m), a multiple of `intervalM`
 */
export function computeContourSegments(
  elevationM: Float32Array,
  widthCells: number,
  heightCells: number,
  intervalM: number = CONTOUR_INTERVAL_M,
  indexIntervalM: number = CONTOUR_INDEX_INTERVAL_M,
): ContourSegments {
  if (!(intervalM > 0)) throw new Error(`computeContourSegments: intervalM must be > 0, got ${intervalM}`);
  const indexEvery = Math.max(1, Math.round(indexIntervalM / intervalM));
  const regular = new SegmentBuffer();
  const index = new SegmentBuffer();

  for (let row = 0; row + 1 < heightCells; row += 1) {
    const northOffset = row * widthCells;
    const southOffset = northOffset + widthCells;
    // Raster y of the two cell-centre rows bounding this quad row.
    const northY = row + 0.5;
    const southY = row + 1.5;
    for (let col = 0; col + 1 < widthCells; col += 1) {
      const northWestM = elevationM[northOffset + col];
      const northEastM = elevationM[northOffset + col + 1];
      const southEastM = elevationM[southOffset + col + 1];
      const southWestM = elevationM[southOffset + col];

      let lowM = northWestM;
      let highM = northWestM;
      if (northEastM < lowM) lowM = northEastM;
      else if (northEastM > highM) highM = northEastM;
      if (southEastM < lowM) lowM = southEastM;
      else if (southEastM > highM) highM = southEastM;
      if (southWestM < lowM) lowM = southWestM;
      else if (southWestM > highM) highM = southWestM;

      // Levels L with lowM < L <= highM cross this quad.
      const firstLevel = Math.floor(lowM / intervalM) + 1;
      const lastLevel = Math.floor(highM / intervalM);
      if (firstLevel > lastLevel) continue;

      const westX = col + 0.5;
      const eastX = col + 1.5;
      for (let level = firstLevel; level <= lastLevel; level += 1) {
        const levelM = level * intervalM;
        const out = level % indexEvery === 0 ? index : regular;

        const mask =
          (northWestM >= levelM ? 1 : 0) |
          (northEastM >= levelM ? 2 : 0) |
          (southEastM >= levelM ? 4 : 0) |
          (southWestM >= levelM ? 8 : 0);
        if (mask === 0 || mask === 15) continue;

        // Crossing points on the four quad edges (only read where a crossing exists).
        const northX = westX + (levelM - northWestM) / (northEastM - northWestM);
        const southX = westX + (levelM - southWestM) / (southEastM - southWestM);
        const westYCross = northY + (levelM - northWestM) / (southWestM - northWestM);
        const eastYCross = northY + (levelM - northEastM) / (southEastM - northEastM);

        switch (mask) {
          case 1:
          case 14:
            out.push(westX, westYCross, northX, northY);
            break;
          case 2:
          case 13:
            out.push(northX, northY, eastX, eastYCross);
            break;
          case 3:
          case 12:
            out.push(westX, westYCross, eastX, eastYCross);
            break;
          case 4:
          case 11:
            out.push(eastX, eastYCross, southX, southY);
            break;
          case 6:
          case 9:
            out.push(northX, northY, southX, southY);
            break;
          case 7:
          case 8:
            out.push(westX, westYCross, southX, southY);
            break;
          default: {
            // Saddles: 5 = NW and SE above, 10 = NE and SW above.
            const centreAbove = (northWestM + northEastM + southEastM + southWestM) / 4 >= levelM;
            const cutNorthEastAndSouthWest = (mask === 5) === centreAbove;
            if (cutNorthEastAndSouthWest) {
              out.push(northX, northY, eastX, eastYCross);
              out.push(westX, westYCross, southX, southY);
            } else {
              out.push(westX, westYCross, northX, northY);
              out.push(eastX, eastYCross, southX, southY);
            }
          }
        }
      }
    }
  }

  return { regular: regular.toArray(), index: index.toArray() };
}

export interface ContourStyle {
  /** Canvas pixels per raster cell. Default CONTOUR_CANVAS_SCALE. */
  canvasScale?: number;
  regularColor?: string;
  indexColor?: string;
  /** Line widths in canvas pixels. */
  regularWidthPx?: number;
  indexWidthPx?: number;
}

function strokeSegments(
  context: CanvasRenderingContext2D,
  segments: Float32Array,
  color: string,
  lineWidthPx: number,
  canvasScale: number,
): void {
  if (segments.length === 0) return;
  context.beginPath();
  for (let i = 0; i < segments.length; i += 4) {
    context.moveTo(segments[i] * canvasScale, segments[i + 1] * canvasScale);
    context.lineTo(segments[i + 2] * canvasScale, segments[i + 3] * canvasScale);
  }
  context.strokeStyle = color;
  context.lineWidth = lineWidthPx;
  // One stroke for the whole path: overlapping round caps of neighbouring
  // segments are composited once, so joints do not show as darker dots.
  context.stroke();
}

/**
 * Renders the terrain's contour lines into a new transparent canvas of
 * (widthCells * scale) x (heightCells * scale) pixels (2048 x 2048 by default).
 * The canvas covers exactly the map rectangle, north up.
 */
export function drawContourCanvas(terrain: Terrain, style: ContourStyle = {}): HTMLCanvasElement {
  const canvasScale = style.canvasScale ?? CONTOUR_CANVAS_SCALE;
  const canvas = document.createElement('canvas');
  canvas.width = terrain.widthCells * canvasScale;
  canvas.height = terrain.heightCells * canvasScale;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('drawContourCanvas: 2D canvas context is not available');

  const segments = computeContourSegments(terrain.elevationM, terrain.widthCells, terrain.heightCells);
  context.lineCap = 'round';
  context.lineJoin = 'round';
  strokeSegments(
    context,
    segments.regular,
    style.regularColor ?? 'rgba(46, 30, 14, 0.55)',
    style.regularWidthPx ?? 1.5,
    canvasScale,
  );
  strokeSegments(
    context,
    segments.index,
    style.indexColor ?? 'rgba(38, 24, 10, 0.85)',
    style.indexWidthPx ?? 2.4,
    canvasScale,
  );
  return canvas;
}
