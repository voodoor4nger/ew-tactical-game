import { describe, expect, it } from 'vitest';
import type { LatticePass, ProgressiveEnv, ProgressiveTask } from '../src/sim/progressive';
import {
  PROGRESSIVE_STRIDES,
  extractLatticeRows,
  latticePasses,
  paintLatticeRows,
  runProgressive,
} from '../src/sim/progressive';

interface Post {
  stride: number;
  rowStart: number;
  rowCount: number;
}

/**
 * A scripted job on a fake clock: every computed lattice row advances the clock by
 * `rowCostMs`; `onYield(yieldIndex)` runs while the job is suspended (this is where
 * "messages arrive" and flip the stop flags).
 */
function harness(
  widthCells: number,
  heightCells: number,
  config: {
    rowCostMs?: number;
    sliceBudgetMs?: number;
    postIntervalMs?: number;
    onYield?: (yieldIndex: number, state: { cancelled: boolean; superseded: boolean }) => void;
    asyncRows?: boolean;
  } = {},
) {
  const state = { cancelled: false, superseded: false };
  let clockMs = 1000;
  let yieldCount = 0;
  const computeCounts = new Uint8Array(widthCells * heightCells);
  const computedRows: Array<{ stride: number; latticeRow: number }> = [];
  const posts: Post[] = [];
  const events: string[] = [];

  const computeRow = (pass: LatticePass, latticeRow: number): number => {
    computedRows.push({ stride: pass.stride, latticeRow });
    const row = latticeRow * pass.stride;
    let cells = 0;
    for (let col = 0; col < widthCells; col += pass.stride) {
      if (pass.skipStride > 0 && row % pass.skipStride === 0 && col % pass.skipStride === 0) continue;
      computeCounts[row * widthCells + col] += 1;
      cells += 1;
    }
    clockMs += config.rowCostMs ?? 5;
    return cells;
  };

  const task: ProgressiveTask = {
    passes: latticePasses(widthCells, heightCells),
    computeRow: config.asyncRows
      ? (pass, latticeRow) => Promise.resolve().then(() => computeRow(pass, latticeRow))
      : computeRow,
    postRows: (pass, rowStart, rowCount) => {
      posts.push({ stride: pass.stride, rowStart, rowCount });
      events.push(`post:${pass.stride}`);
    },
    isCancelled: () => state.cancelled,
    isSuperseded: () => state.superseded,
  };
  const env: ProgressiveEnv = {
    nowMs: () => clockMs,
    yieldToEventLoop: () => {
      const yieldIndex = yieldCount;
      yieldCount += 1;
      events.push('yield');
      return Promise.resolve().then(() => config.onYield?.(yieldIndex, state));
    },
    sliceBudgetMs: config.sliceBudgetMs ?? 12,
    postIntervalMs: config.postIntervalMs ?? 0,
  };
  return { task, env, state, computeCounts, computedRows, posts, events, yields: () => yieldCount };
}

describe('latticePasses', () => {
  it('gives the 128 / 256 / 512 lattices for the default map, with no cell in two passes', () => {
    const passes = latticePasses(512, 512);
    expect(passes.map((pass) => pass.stride)).toEqual([4, 2, 1]);
    expect(passes.map((pass) => pass.stride)).toEqual([...PROGRESSIVE_STRIDES]);
    expect(passes.map((pass) => pass.skipStride)).toEqual([0, 4, 2]);
    expect(passes.map((pass) => [pass.cols, pass.rows])).toEqual([
      [128, 128],
      [256, 256],
      [512, 512],
    ]);
    expect(passes.map((pass) => pass.newCellCount)).toEqual([16384, 49152, 196608]);
    expect(passes.reduce((sum, pass) => sum + pass.newCellCount, 0)).toBe(512 * 512);
  });

  it('rounds lattice sizes up when the raster is not a multiple of the stride', () => {
    const passes = latticePasses(10, 7);
    expect(passes.map((pass) => [pass.cols, pass.rows])).toEqual([
      [3, 2],
      [5, 4],
      [10, 7],
    ]);
    expect(passes.reduce((sum, pass) => sum + pass.newCellCount, 0)).toBe(70);
  });

  it('rejects strides that do not nest', () => {
    expect(() => latticePasses(8, 8, [4, 3, 1])).toThrow();
    expect(() => latticePasses(8, 8, [2, 4])).toThrow();
    expect(() => latticePasses(8, 8, [])).toThrow();
    expect(() => latticePasses(0, 8)).toThrow();
  });
});

describe('extractLatticeRows / paintLatticeRows', () => {
  it('extracts lattice values and paints them back as blocks, clipped at the edges', () => {
    const widthCells = 10;
    const heightCells = 7;
    const full = new Float32Array(widthCells * heightCells);
    for (let i = 0; i < full.length; i += 1) full[i] = i;

    const [coarse] = latticePasses(widthCells, heightCells);
    const data = extractLatticeRows(full, widthCells, 4, 0, coarse.rows, coarse.cols, (n) => new Float32Array(n));
    expect(Array.from(data)).toEqual([0, 4, 8, 40, 44, 48]);

    const painted = new Float32Array(widthCells * heightCells).fill(-1);
    const endRow = paintLatticeRows(painted, widthCells, heightCells, 4, 0, coarse.rows, coarse.cols, data);
    expect(endRow).toBe(7);
    for (let row = 0; row < heightCells; row += 1) {
      for (let col = 0; col < widthCells; col += 1) {
        const expected = full[Math.floor(row / 4) * 4 * widthCells + Math.floor(col / 4) * 4];
        expect(painted[row * widthCells + col]).toBe(expected);
      }
    }
  });

  it('paints a partial run of rows only into its own band, and stride 1 is a plain copy', () => {
    const widthCells = 6;
    const heightCells = 6;
    const painted = new Uint8Array(widthCells * heightCells);
    // Lattice row 1 of the stride-2 lattice covers full-resolution rows 2 and 3.
    const endRow = paintLatticeRows(painted, widthCells, heightCells, 2, 1, 1, 3, Uint8Array.of(7, 8, 9));
    expect(endRow).toBe(4);
    expect(Array.from(painted.subarray(0, 12))).toEqual(new Array(12).fill(0));
    expect(Array.from(painted.subarray(12, 18))).toEqual([7, 7, 8, 8, 9, 9]);
    expect(Array.from(painted.subarray(18, 24))).toEqual([7, 7, 8, 8, 9, 9]);
    expect(Array.from(painted.subarray(24))).toEqual(new Array(12).fill(0));

    const rows = Uint8Array.of(1, 2, 3, 4, 5, 6, 11, 12, 13, 14, 15, 16);
    expect(paintLatticeRows(painted, widthCells, heightCells, 1, 4, 2, 6, rows)).toBe(6);
    expect(Array.from(painted.subarray(24))).toEqual(Array.from(rows));
  });
});

describe('runProgressive', () => {
  it('computes every cell exactly once, coarse to fine, and delivers every lattice row once', async () => {
    const h = harness(22, 13);
    const outcome = await runProgressive(h.task, h.env);

    expect(outcome.status).toBe('completed');
    expect(outcome.passesCompleted).toBe(3);
    expect(outcome.cellsComputed).toBe(22 * 13);
    expect(Array.from(h.computeCounts).every((count) => count === 1)).toBe(true);

    // Passes run in order 4, 2, 1, each over all of its lattice rows in order.
    const strideOrder = h.computedRows.map((entry) => entry.stride);
    expect(strideOrder).toEqual([...strideOrder].sort((a, b) => b - a));
    for (const pass of h.task.passes) {
      const rows = h.computedRows.filter((entry) => entry.stride === pass.stride).map((entry) => entry.latticeRow);
      expect(rows).toEqual(Array.from({ length: pass.rows }, (_, index) => index));
      // Posted rows of the pass are contiguous and cover it exactly.
      let nextRow = 0;
      for (const post of h.posts.filter((entry) => entry.stride === pass.stride)) {
        expect(post.rowStart).toBe(nextRow);
        expect(post.rowCount).toBeGreaterThan(0);
        nextRow += post.rowCount;
      }
      expect(nextRow).toBe(pass.rows);
    }
  });

  it('yields whenever a slice has used up its budget', async () => {
    // 5 ms per row and a 12 ms budget: a yield after every third row.
    const h = harness(16, 16, { rowCostMs: 5, sliceBudgetMs: 12 });
    const outcome = await runProgressive(h.task, h.env);
    const totalRows = 4 + 8 + 16;
    expect(outcome.status).toBe('completed');
    expect(outcome.yieldCount).toBe(h.yields());
    expect(h.yields()).toBe(Math.floor((totalRows - 1) / 3));
    expect(outcome.elapsedMs).toBe(totalRows * 5);
  });

  it('never yields when the whole job fits into one slice', async () => {
    const h = harness(16, 16, { rowCostMs: 0.1, sliceBudgetMs: 12 });
    const outcome = await runProgressive(h.task, h.env);
    expect(outcome.status).toBe('completed');
    expect(h.yields()).toBe(0);
    expect(h.posts).toEqual([
      { stride: 4, rowStart: 0, rowCount: 4 },
      { stride: 2, rowStart: 0, rowCount: 8 },
      { stride: 1, rowStart: 0, rowCount: 16 },
    ]);
  });

  it('delivers the first pass as one message and refinement passes in pieces', async () => {
    const h = harness(64, 64, { rowCostMs: 13, sliceBudgetMs: 12, postIntervalMs: 0 });
    await runProgressive(h.task, h.env);
    expect(h.posts.filter((post) => post.stride === 4)).toEqual([{ stride: 4, rowStart: 0, rowCount: 16 }]);
    // The first pass yields after every row, but posts nothing before it is complete.
    expect(h.events.slice(0, 16)).toEqual([...new Array<string>(15).fill('yield'), 'post:4']);
    expect(h.posts.filter((post) => post.stride === 2).length).toBe(32);
    expect(h.posts.filter((post) => post.stride === 1).length).toBe(64);
  });

  it('throttles partial posts to the post interval', async () => {
    const h = harness(64, 64, { rowCostMs: 13, sliceBudgetMs: 12, postIntervalMs: 100 });
    await runProgressive(h.task, h.env);
    const fine = h.posts.filter((post) => post.stride === 1);
    // 64 rows of 13 ms = 832 ms: a post about every 100 ms (8 rows), not one per yield.
    expect(fine.length).toBeGreaterThanOrEqual(7);
    expect(fine.length).toBeLessThanOrEqual(9);
    expect(fine.reduce((sum, post) => sum + post.rowCount, 0)).toBe(64);
  });

  it('a job superseded during its first pass still completes and delivers that pass, then stops', async () => {
    const h = harness(64, 64, {
      rowCostMs: 13,
      onYield: (yieldIndex, state) => {
        if (yieldIndex === 2) state.superseded = true;
      },
    });
    const outcome = await runProgressive(h.task, h.env);
    expect(outcome.status).toBe('superseded');
    expect(outcome.passesCompleted).toBe(1);
    expect(outcome.cellsComputed).toBe(16 * 16);
    expect(h.posts).toEqual([{ stride: 4, rowStart: 0, rowCount: 16 }]);
    expect(h.computedRows.every((entry) => entry.stride === 4)).toBe(true);
  });

  it('a job superseded during a refinement pass stops at that yield point', async () => {
    const h = harness(64, 64, {
      rowCostMs: 13,
      onYield: (yieldIndex, state) => {
        // Yields 0..14 fall inside the first pass, yield 15 right after it, and yield
        // 15 + 5 after the 5th stride-2 row.
        if (yieldIndex === 20) state.superseded = true;
      },
    });
    const outcome = await runProgressive(h.task, h.env);
    expect(outcome.status).toBe('superseded');
    expect(outcome.passesCompleted).toBe(1);
    expect(h.computedRows.filter((entry) => entry.stride === 2).length).toBe(5);
    expect(h.computedRows.filter((entry) => entry.stride === 1).length).toBe(0);
    // Nothing is delivered after the job has seen that it is stale.
    expect(h.events[h.events.length - 1]).toBe('yield');
    expect(h.posts.filter((post) => post.stride === 2).reduce((sum, post) => sum + post.rowCount, 0)).toBe(5);
  });

  it('a cancelled job stops at the next yield point, even inside its first pass, and delivers nothing', async () => {
    const h = harness(64, 64, {
      rowCostMs: 13,
      onYield: (yieldIndex, state) => {
        if (yieldIndex === 2) state.cancelled = true;
      },
    });
    const outcome = await runProgressive(h.task, h.env);
    expect(outcome.status).toBe('cancelled');
    expect(outcome.passesCompleted).toBe(0);
    expect(h.computedRows.length).toBe(3);
    expect(h.posts).toEqual([]);
  });

  it('accepts an asynchronous computeRow', async () => {
    const h = harness(22, 13, { asyncRows: true });
    const outcome = await runProgressive(h.task, h.env);
    expect(outcome.status).toBe('completed');
    expect(outcome.cellsComputed).toBe(22 * 13);
    expect(Array.from(h.computeCounts).every((count) => count === 1)).toBe(true);
  });
});
