/**
 * Progressive, time-sliced raster scheduler.
 *
 * A raster job is computed in passes over nested lattices with offset 0: the pass
 * with stride s computes the cells (col, row) with col % s == 0 and row % s == 0
 * that no earlier pass computed. With the default strides 4, 2, 1 on a 512 x 512
 * map the first pass is the 128 x 128 coarse map, and no cell is computed twice.
 *
 * The scheduler knows nothing about workers, physics or real time: the work, the
 * clock and the "yield to the event loop" primitive are injected, so it can be unit
 * tested with a fake clock.
 */

/** Lattice strides of the progressive passes, coarse to fine. */
export const PROGRESSIVE_STRIDES: readonly number[] = [4, 2, 1];

/** A job computes for at most about this long before it yields to the event loop (ms). */
export const DEFAULT_SLICE_BUDGET_MS = 12;

/** Minimum time between two partial 'rows' posts of a refinement pass (ms). */
export const DEFAULT_POST_INTERVAL_MS = 100;

/** One progressive pass. */
export interface LatticePass {
  readonly passIndex: number;
  /** Lattice stride s in cells. */
  readonly stride: number;
  /**
   * Stride of the coarser lattice that earlier passes have already computed, or 0
   * for the first pass. A lattice cell (col, row) of this pass is already known when
   * col % skipStride == 0 and row % skipStride == 0.
   */
  readonly skipStride: number;
  /** Lattice columns = ceil(widthCells / stride). */
  readonly cols: number;
  /** Lattice rows = ceil(heightCells / stride). */
  readonly rows: number;
  /** Number of cells this pass computes (its lattice minus the coarser lattice). */
  readonly newCellCount: number;
}

/** A run of lattice rows of one pass: lattice rows [rowStart, rowStart + rowCount). */
export interface LatticeRowSpan {
  readonly stride: number;
  /** See `LatticePass.skipStride`. */
  readonly skipStride: number;
  readonly rowStart: number;
  readonly rowCount: number;
}

/**
 * The passes for a raster of the given size. `strides` must be positive integers,
 * strictly decreasing, each one dividing the one before it (nested lattices).
 */
export function latticePasses(
  widthCells: number,
  heightCells: number,
  strides: readonly number[] = PROGRESSIVE_STRIDES,
): LatticePass[] {
  if (!Number.isInteger(widthCells) || !Number.isInteger(heightCells) || widthCells < 1 || heightCells < 1) {
    throw new Error(`latticePasses: bad raster size ${widthCells} x ${heightCells}`);
  }
  if (strides.length === 0) throw new Error('latticePasses: at least one stride is required');
  const passes: LatticePass[] = [];
  let skipStride = 0;
  let knownCellCount = 0;
  for (let passIndex = 0; passIndex < strides.length; passIndex += 1) {
    const stride = strides[passIndex];
    if (!Number.isInteger(stride) || stride < 1) {
      throw new Error(`latticePasses: stride must be a positive integer, got ${stride}`);
    }
    if (skipStride !== 0 && (stride >= skipStride || skipStride % stride !== 0)) {
      throw new Error(`latticePasses: stride ${stride} does not nest inside stride ${skipStride}`);
    }
    const cols = Math.ceil(widthCells / stride);
    const rows = Math.ceil(heightCells / stride);
    passes.push({ passIndex, stride, skipStride, cols, rows, newCellCount: cols * rows - knownCellCount });
    knownCellCount = cols * rows;
    skipStride = stride;
  }
  return passes;
}

/**
 * Copy lattice rows out of a full-resolution raster: the returned array holds
 * rowCount * cols values, value (c, r) = full[(rowStart + r) * stride][c * stride].
 */
export function extractLatticeRows<T extends Uint8Array | Float32Array>(
  full: T,
  widthCells: number,
  stride: number,
  rowStart: number,
  rowCount: number,
  cols: number,
  create: (length: number) => T,
): T {
  const data = create(rowCount * cols);
  let outIndex = 0;
  for (let r = 0; r < rowCount; r += 1) {
    const rowOffset = (rowStart + r) * stride * widthCells;
    for (let c = 0; c < cols; c += 1) {
      data[outIndex] = full[rowOffset + c * stride];
      outIndex += 1;
    }
  }
  return data;
}

/**
 * Paint lattice rows into a full-resolution raster: every lattice value fills its
 * stride x stride block of cells (clipped at the raster edge). The inverse of
 * `extractLatticeRows` for stride 1. Returns the exclusive end of the full-resolution
 * rows that were written; the first written row is rowStart * stride.
 */
export function paintLatticeRows<T extends Uint8Array | Float32Array>(
  full: T,
  widthCells: number,
  heightCells: number,
  stride: number,
  rowStart: number,
  rowCount: number,
  cols: number,
  data: T,
): number {
  const firstRow = rowStart * stride;
  const endRow = Math.min(heightCells, (rowStart + rowCount) * stride);
  if (stride === 1 && cols === widthCells) {
    full.set(data.subarray(0, (endRow - firstRow) * widthCells), firstRow * widthCells);
    return endRow;
  }
  for (let r = 0; r < rowCount; r += 1) {
    const blockRow = (rowStart + r) * stride;
    if (blockRow >= heightCells) break;
    const dataOffset = r * cols;
    // Fill the first row of the block band, then copy it down.
    const bandOffset = blockRow * widthCells;
    for (let c = 0; c < cols; c += 1) {
      const value = data[dataOffset + c];
      const colStart = c * stride;
      const colEnd = Math.min(widthCells, colStart + stride);
      for (let col = colStart; col < colEnd; col += 1) full[bandOffset + col] = value;
    }
    const bandEndRow = Math.min(heightCells, blockRow + stride);
    for (let row = blockRow + 1; row < bandEndRow; row += 1) {
      full.copyWithin(row * widthCells, bandOffset, bandOffset + widthCells);
    }
  }
  return endRow;
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

/** The work of one progressive job. */
export interface ProgressiveTask {
  readonly passes: readonly LatticePass[];
  /**
   * Compute the cells of one lattice row of a pass that earlier passes have not
   * computed, and return how many cells were computed. May return a promise (for an
   * asynchronous backend).
   */
  computeRow(pass: LatticePass, latticeRow: number): number | Promise<number>;
  /** Deliver the finished lattice rows [rowStart, rowStart + rowCount) of a pass. */
  postRows(pass: LatticePass, rowStart: number, rowCount: number): void;
  /**
   * Hard stop: the job's kind was cancelled or its terrain was replaced. The job
   * stops at the next yield point and delivers nothing more.
   */
  isCancelled(): boolean;
  /**
   * A newer job of the same kind exists. The job stops at the next yield point,
   * except that its first pass always runs to completion and is delivered first.
   */
  isSuperseded(): boolean;
}

export interface ProgressiveEnv {
  /** Monotonic clock (ms). */
  nowMs(): number;
  /** Resolves after the event loop had the chance to deliver pending messages. */
  yieldToEventLoop(): Promise<void>;
  /** Compute time after which the job yields (ms). */
  sliceBudgetMs: number;
  /** Minimum time between partial posts of a refinement pass (ms). 0 = post at every yield. */
  postIntervalMs: number;
}

export interface ProgressiveOutcome {
  status: 'completed' | 'superseded' | 'cancelled';
  cellsComputed: number;
  passesCompleted: number;
  /** Time from start to return by the injected clock (ms). */
  elapsedMs: number;
  /** Number of times the job yielded to the event loop. */
  yieldCount: number;
}

/**
 * Run a progressive job.
 *
 * The clock is read after every lattice row. When the current slice has used up
 * `sliceBudgetMs`, the job yields to the event loop and then checks whether it has
 * to stop (see `ProgressiveTask.isCancelled` / `isSuperseded`). The granularity is
 * one lattice row, so a slice overruns the budget by at most one row.
 *
 * Posting: the first pass is delivered as a single `postRows` call when it is
 * complete (so the receiver can swap in a whole coarse picture at once). Later
 * passes deliver the rows finished so far at yield points, at most every
 * `postIntervalMs`, and the remainder at the end of the pass. Every lattice row of
 * every completed pass is delivered exactly once, in order.
 */
export async function runProgressive(task: ProgressiveTask, env: ProgressiveEnv): Promise<ProgressiveOutcome> {
  const startMs = env.nowMs();
  let sliceStartMs = startMs;
  let lastPostMs = startMs;
  let cellsComputed = 0;
  let passesCompleted = 0;
  let yieldCount = 0;

  const outcome = (status: ProgressiveOutcome['status']): ProgressiveOutcome => ({
    status,
    cellsComputed,
    passesCompleted,
    elapsedMs: env.nowMs() - startMs,
    yieldCount,
  });

  const passes = task.passes;
  for (let passIndex = 0; passIndex < passes.length; passIndex += 1) {
    const pass = passes[passIndex];
    const isFirstPass = passIndex === 0;
    const isLastPass = passIndex === passes.length - 1;
    let postedRowCount = 0;

    for (let latticeRow = 0; latticeRow < pass.rows; latticeRow += 1) {
      const computed = task.computeRow(pass, latticeRow);
      cellsComputed += typeof computed === 'number' ? computed : await computed;

      const finishedRowCount = latticeRow + 1;
      const passFinished = finishedRowCount === pass.rows;
      if (passFinished) {
        // An asynchronous computeRow may have let a cancellation in.
        if (task.isCancelled()) return outcome('cancelled');
        task.postRows(pass, postedRowCount, pass.rows - postedRowCount);
        lastPostMs = env.nowMs();
        passesCompleted += 1;
        if (isLastPass) break;
        if (task.isSuperseded()) return outcome('superseded');
      }

      const nowMs = env.nowMs();
      if (nowMs - sliceStartMs >= env.sliceBudgetMs) {
        if (!passFinished && !isFirstPass && nowMs - lastPostMs >= env.postIntervalMs) {
          task.postRows(pass, postedRowCount, finishedRowCount - postedRowCount);
          postedRowCount = finishedRowCount;
          lastPostMs = nowMs;
        }
        yieldCount += 1;
        await env.yieldToEventLoop();
        if (task.isCancelled()) return outcome('cancelled');
        if ((passFinished || !isFirstPass) && task.isSuperseded()) return outcome('superseded');
        sliceStartMs = env.nowMs();
      }
    }
  }

  return outcome('completed');
}
