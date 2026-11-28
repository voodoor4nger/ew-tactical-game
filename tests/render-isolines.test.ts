/**
 * Single-level marching squares (src/render/isolines.ts) and the terrain contours
 * that share its quad kernel (src/render/contours.ts).
 */
import { describe, expect, it } from 'vitest';
import { computeContourSegments } from '../src/render/contours';
import {
  SegmentBuffer,
  computeIsolineSegments,
  extractLattice,
  latticeIsolineSegments,
  marchQuad,
} from '../src/render/isolines';
import { paintLatticeRows } from '../src/sim/progressive';

/** Segments as arrays of [x0, y0, x1, y1]. */
function segmentsOf(flat: Float32Array): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < flat.length; i += 4) out.push(Array.from(flat.subarray(i, i + 4)));
  return out;
}

function grid(cols: number, rows: number, valueAt: (col: number, row: number) => number): Float32Array {
  const values = new Float32Array(cols * rows);
  for (let row = 0; row < rows; row += 1) for (let col = 0; col < cols; col += 1) values[row * cols + col] = valueAt(col, row);
  return values;
}

describe('computeIsolineSegments', () => {
  it('gives nothing when every sample is on one side of the level', () => {
    expect(computeIsolineSegments(grid(4, 4, () => 3), 4, 4, 5).length).toBe(0);
    expect(computeIsolineSegments(grid(4, 4, () => 7), 4, 4, 5).length).toBe(0);
    // A plateau exactly on the level counts as above: no line inside it.
    expect(computeIsolineSegments(grid(4, 4, () => 5), 4, 4, 5).length).toBe(0);
  });

  it('cuts one corner of a quad at the interpolated crossings', () => {
    // NW = 10 is above the level 4, the other corners are 0: crossings at 0.6 along both edges.
    const segments = segmentsOf(computeIsolineSegments(new Float32Array([10, 0, 0, 0]), 2, 2, 4));
    expect(segments).toHaveLength(1);
    const [x0, y0, x1, y1] = segments[0];
    expect([x0, y0]).toEqual([0, expect.closeTo(0.6, 6)]);
    expect([x1, y1]).toEqual([expect.closeTo(0.6, 6), 0]);
  });

  it('follows a vertical front: a ramp in x gives one straight line at the crossing', () => {
    // value = 2 * col: the level 5 is crossed at x = 2.5 in every row.
    const segments = segmentsOf(computeIsolineSegments(grid(6, 5, (col) => 2 * col), 6, 5, 5));
    expect(segments).toHaveLength(4); // one per quad row
    for (const [x0, y0, x1, y1] of segments) {
      expect(x0).toBeCloseTo(2.5, 6);
      expect(x1).toBeCloseTo(2.5, 6);
      expect(Math.abs(y1 - y0)).toBeCloseTo(1, 6);
    }
  });

  it('resolves a saddle with the mean of the four corners', () => {
    // NW and SE high, NE and SW low. Mean 5.5 >= 5: the high corners are connected.
    const joined = segmentsOf(computeIsolineSegments(new Float32Array([10, 1, 1, 10]), 2, 2, 5));
    expect(joined).toHaveLength(2);
    // The two segments cut off the LOW corners (NE and SW).
    expect(joined[0][0]).toBeGreaterThan(0.5); // north edge crossing, east of the middle
    expect(joined[0][2]).toBe(1); // ends on the east edge
    // Mean 3.25 < 5: the high corners are separated, each one is cut off.
    const apart = segmentsOf(computeIsolineSegments(new Float32Array([10, 1, 1, 1]), 2, 2, 5));
    expect(apart).toHaveLength(1);
    const split = segmentsOf(computeIsolineSegments(new Float32Array([6, 0, 0, 6]), 2, 2, 5));
    expect(split).toHaveLength(2);
    expect(split[0][0]).toBe(0); // starts on the west edge: the NW corner is cut off
    expect(split[0][3]).toBe(0); // and ends on the north edge
  });

  it('skips quads with a non-finite corner', () => {
    const values = grid(4, 3, (col) => 2 * col);
    values[1 * 4 + 2] = Number.NaN;
    const segments = segmentsOf(computeIsolineSegments(values, 4, 3, 3));
    // The crossing lies between col 1 and col 2: both quads there touch the NaN sample.
    expect(segments).toHaveLength(0);
    values[1 * 4 + 2] = Number.NEGATIVE_INFINITY;
    expect(computeIsolineSegments(values, 4, 3, 3).length).toBe(0);
  });

  it('rejects a grid that is larger than its data', () => {
    expect(() => computeIsolineSegments(new Float32Array(5), 3, 2, 0)).toThrow(/3 x 2/);
  });

  it('puts every segment end on the level of the bilinear surface (a radial field)', () => {
    const size = 40;
    const radius = 11.3;
    const values = grid(size, size, (col, row) => Math.hypot(col - 19.5, row - 19.5));
    const segments = segmentsOf(computeIsolineSegments(values, size, size, radius));
    expect(segments.length).toBeGreaterThan(60);
    for (const [x0, y0, x1, y1] of segments) {
      expect(Math.hypot(x0 - 19.5, y0 - 19.5)).toBeCloseTo(radius, 1);
      expect(Math.hypot(x1 - 19.5, y1 - 19.5)).toBeCloseTo(radius, 1);
    }
    // A closed loop: every end point is shared by exactly two segments.
    const uses = new Map<string, number>();
    for (const [x0, y0, x1, y1] of segments) {
      for (const key of [`${x0.toFixed(4)},${y0.toFixed(4)}`, `${x1.toFixed(4)},${y1.toFixed(4)}`]) {
        uses.set(key, (uses.get(key) ?? 0) + 1);
      }
    }
    expect([...uses.values()].every((count) => count === 2)).toBe(true);
  });
});

describe('lattice isolines', () => {
  it('extracts the lattice of a stride, rounding the size up', () => {
    const raster = grid(10, 7, (col, row) => row * 100 + col);
    const lattice = extractLattice(raster, 10, 7, 4);
    expect([lattice.cols, lattice.rows]).toEqual([3, 2]);
    expect(Array.from(lattice.values)).toEqual([0, 4, 8, 400, 404, 408]);
    expect(extractLattice(raster, 10, 7, 1).values).toBe(raster);
    expect(() => extractLattice(raster, 10, 7, 0)).toThrow(/bad stride/);
  });

  it('gives world metres: a lattice sample is the centre of its cell', () => {
    // value = col: the level 6 is crossed at the centre of column 6, x = 6.5 cells = 195 m.
    const raster = grid(16, 16, (col) => col);
    for (const stride of [1, 2, 4]) {
      const segments = segmentsOf(latticeIsolineSegments(raster, 16, 16, stride, 6, 30));
      expect(segments.length).toBe(Math.ceil(16 / stride) - 1);
      for (const [x0, , x1] of segments) {
        expect(x0).toBeCloseTo(195, 3);
        expect(x1).toBeCloseTo(195, 3);
      }
      const ysM = segments.flatMap(([, y0, , y1]) => [y0, y1]);
      expect(Math.min(...ysM)).toBeCloseTo(15, 3); // centre of row 0
      expect(Math.max(...ysM)).toBeCloseTo(((Math.ceil(16 / stride) - 1) * stride + 0.5) * 30, 3);
    }
  });

  it('gives no staircase on a coarse raster: blocks painted by a stride-4 pass contour like the lattice itself', () => {
    const size = 64;
    const cellSizeM = 30;
    const centreM = 32 * cellSizeM;
    const radiusM = 600;
    const exact = grid(size, size, (col, row) => Math.hypot((col + 0.5) * cellSizeM - centreM, (row + 0.5) * cellSizeM - centreM));
    // What the sim client holds after the coarse pass: every lattice value fills its 4 x 4 block.
    const lattice = extractLattice(exact, size, size, 4);
    const blocks = new Float32Array(size * size);
    paintLatticeRows(blocks, size, size, 4, 0, lattice.rows, lattice.cols, lattice.values);

    const coarse = segmentsOf(latticeIsolineSegments(blocks, size, size, 4, radiusM, cellSizeM));
    expect(coarse.length).toBeGreaterThan(20);
    for (const [x0, y0, x1, y1] of coarse) {
      // On the circle to within the bilinear error of a 120 m lattice, far below a block (120 m).
      expect(Math.abs(Math.hypot(x0 - centreM, y0 - centreM) - radiusM)).toBeLessThan(8);
      expect(Math.abs(Math.hypot(x1 - centreM, y1 - centreM) - radiusM)).toBeLessThan(8);
    }
    // Marching the blocks at full resolution instead gives axis-parallel steps along the block edges.
    const staircase = segmentsOf(latticeIsolineSegments(blocks, size, size, 1, radiusM, cellSizeM));
    const axisParallel = staircase.filter(([x0, y0, x1, y1]) => Math.abs(x1 - x0) < 1e-3 || Math.abs(y1 - y0) < 1e-3);
    expect(axisParallel.length / staircase.length).toBeGreaterThan(0.6);
    const smoothAxisParallel = coarse.filter(([x0, y0, x1, y1]) => Math.abs(x1 - x0) < 1e-3 || Math.abs(y1 - y0) < 1e-3);
    expect(smoothAxisParallel.length / coarse.length).toBeLessThan(0.1);
  });
});

describe('marchQuad / SegmentBuffer', () => {
  it('grows the buffer and reports the segment count', () => {
    const buffer = new SegmentBuffer(4);
    for (let i = 0; i < 9; i += 1) marchQuad(1, 0, 0, 0, 0.5, i, 0, buffer);
    expect(buffer.segmentCount).toBe(9);
    const flat = buffer.toArray();
    expect(flat.length).toBe(36);
    expect(Array.from(flat.subarray(32))).toEqual([8, 0.5, 8.5, 0]);
  });
});

describe('computeContourSegments (terrain contours on the shared kernel)', () => {
  it('draws one line per level of a ramp, at cell-centre coordinates, and separates the index contours', () => {
    // Elevation = 20 m per column: 50 m at x = 2.5 columns (raster x = 3.0), 100 m at col 5 (x = 5.5), ...
    const elevationM = grid(16, 4, (col) => 20 * col);
    const contours = computeContourSegments(elevationM, 16, 4, 50, 100);
    const regularXs = new Set(segmentsOf(contours.regular).flatMap(([x0, , x1]) => [x0, x1].map((x) => x.toFixed(3))));
    const indexXs = new Set(segmentsOf(contours.index).flatMap(([x0, , x1]) => [x0, x1].map((x) => x.toFixed(3))));
    expect([...regularXs].sort()).toEqual(['13.000', '3.000', '8.000']); // 50, 150, 250 m
    expect([...indexXs].sort()).toEqual(['10.500', '15.500', '5.500']); // 100, 200, 300 m
    // Three quad rows, one segment per level and row.
    expect(contours.regular.length / 4).toBe(9);
    expect(contours.index.length / 4).toBe(9);
    for (const [, y0, , y1] of segmentsOf(contours.regular)) expect(Math.abs(y1 - y0)).toBeCloseTo(1, 6);
  });

  it('draws nothing on flat ground, even exactly on a level', () => {
    const contours = computeContourSegments(new Float32Array(25).fill(100), 5, 5, 50, 250);
    expect(contours.regular.length + contours.index.length).toBe(0);
  });
});
