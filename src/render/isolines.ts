/**
 * Marching squares: the line segments along which a raster crosses a level.
 * Pure (no DOM, no PixiJS). The quad kernel `marchQuad` is shared by the terrain
 * contours (contours.ts, many levels) and the Pd = 0.5 contour of the coverage
 * heatmap (one level, `computeIsolineSegments` / `latticeIsolineSegments`).
 *
 * A corner counts as "above" when its value is >= the level, so a plateau lying
 * exactly on the level produces a line along its outside only. Crossing points are
 * linearly interpolated along the quad edges; the two ambiguous saddle cases are
 * resolved with the mean of the four corners.
 */

/** Growable flat list of segments, 4 numbers each: x0, y0, x1, y1. */
export class SegmentBuffer {
  private values: Float32Array;
  private length = 0;

  constructor(initialCapacity = 1 << 16) {
    this.values = new Float32Array(Math.max(4, initialCapacity));
  }

  /** Number of segments pushed so far. */
  get segmentCount(): number {
    return this.length / 4;
  }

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

  /** A copy of the segments pushed so far. */
  toArray(): Float32Array {
    return this.values.slice(0, this.length);
  }
}

/**
 * Emits the 0, 1 or 2 segments of `level` inside one quad of unit size whose
 * north-west corner sample sits at (westX, northY); +x = east, +y = south.
 *
 * @param northWest  sample at (westX, northY)
 * @param northEast  sample at (westX + 1, northY)
 * @param southEast  sample at (westX + 1, northY + 1)
 * @param southWest  sample at (westX, northY + 1)
 */
export function marchQuad(
  northWest: number,
  northEast: number,
  southEast: number,
  southWest: number,
  level: number,
  westX: number,
  northY: number,
  out: SegmentBuffer,
): void {
  const mask =
    (northWest >= level ? 1 : 0) |
    (northEast >= level ? 2 : 0) |
    (southEast >= level ? 4 : 0) |
    (southWest >= level ? 8 : 0);
  if (mask === 0 || mask === 15) return;

  const eastX = westX + 1;
  const southY = northY + 1;
  // Crossing points on the four quad edges (only read where a crossing exists).
  const northX = westX + (level - northWest) / (northEast - northWest);
  const southX = westX + (level - southWest) / (southEast - southWest);
  const westYCross = northY + (level - northWest) / (southWest - northWest);
  const eastYCross = northY + (level - northEast) / (southEast - northEast);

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
      const centreAbove = (northWest + northEast + southEast + southWest) / 4 >= level;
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

/**
 * The isoline `values == level` of a row-major grid of `cols` x `rows` samples, as
 * segments (x0, y0, x1, y1) in SAMPLE coordinates: sample (col, row) sits at
 * (col, row). A quad with a non-finite corner (NaN, +/-Infinity) is skipped, so the
 * line simply stops there.
 */
export function computeIsolineSegments(
  values: ArrayLike<number>,
  cols: number,
  rows: number,
  level: number,
  out: SegmentBuffer = new SegmentBuffer(1 << 12),
): Float32Array {
  if (values.length < cols * rows) {
    throw new Error(`computeIsolineSegments: ${values.length} values for a ${cols} x ${rows} grid`);
  }
  for (let row = 0; row + 1 < rows; row += 1) {
    const northOffset = row * cols;
    const southOffset = northOffset + cols;
    for (let col = 0; col + 1 < cols; col += 1) {
      const northWest = values[northOffset + col];
      const northEast = values[northOffset + col + 1];
      const southEast = values[southOffset + col + 1];
      const southWest = values[southOffset + col];
      // The sum is finite only when all four corners are (opposite infinities give NaN).
      if (!Number.isFinite(northWest + northEast + southEast + southWest)) continue;
      marchQuad(northWest, northEast, southEast, southWest, level, col, row, out);
    }
  }
  return out.toArray();
}

/**
 * The lattice of stride `stride` of a full-resolution raster: value (c, r) =
 * raster[r * stride][c * stride], ceil(width / stride) x ceil(height / stride)
 * samples. This is what a progressive pass of that stride has computed exactly.
 */
export function extractLattice(
  raster: Float32Array,
  widthCells: number,
  heightCells: number,
  stride: number,
): { values: Float32Array; cols: number; rows: number } {
  if (!Number.isInteger(stride) || stride < 1) throw new Error(`extractLattice: bad stride ${stride}`);
  const cols = Math.ceil(widthCells / stride);
  const rows = Math.ceil(heightCells / stride);
  if (stride === 1) return { values: raster, cols, rows };
  const values = new Float32Array(cols * rows);
  let outIndex = 0;
  for (let r = 0; r < rows; r += 1) {
    const rowOffset = r * stride * widthCells;
    for (let c = 0; c < cols; c += 1) {
      values[outIndex] = raster[rowOffset + c * stride];
      outIndex += 1;
    }
  }
  return { values, cols, rows };
}

/**
 * The isoline `raster == level` computed on the lattice of stride `stride` (not on
 * the blocks the raster holds while it is coarse, which would give staircases), as
 * segments (x0, y0, x1, y1) in WORLD METRES: lattice sample (c, r) is the centre of
 * cell (c * stride, r * stride), at ((c * stride + 0.5) * cellSizeM, ...).
 */
export function latticeIsolineSegments(
  raster: Float32Array,
  widthCells: number,
  heightCells: number,
  stride: number,
  level: number,
  cellSizeM: number,
): Float32Array {
  const lattice = extractLattice(raster, widthCells, heightCells, stride);
  const segments = computeIsolineSegments(lattice.values, lattice.cols, lattice.rows, level);
  const scaleM = stride * cellSizeM;
  const offsetM = 0.5 * cellSizeM;
  for (let i = 0; i < segments.length; i += 1) segments[i] = segments[i] * scaleM + offsetM;
  return segments;
}
