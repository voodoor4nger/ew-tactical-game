/**
 * All of the sim worker's logic, free of worker globals: `createSimHandler(post)`
 * returns an object whose `handle(message)` processes one `MainToWorker` message and
 * answers through `post(message, transfer)`. worker.ts connects it to the worker
 * global scope; tests drive it with a fake `post`.
 *
 * Scheduling
 * ----------
 * Each job kind ('viewshed', 'coverage') has one runner. A request becomes the
 * kind's pending request, replacing an older one that has not started yet, and the
 * kind's latest job id. The runner takes the pending request, runs it with
 * `runProgressive` (time-sliced, see progressive.ts) and repeats. A running job
 *  - stops at once (at its next yield point) when its kind is cancelled or a new
 *    'init' replaces the terrain: generation counter;
 *  - gives way to a newer job of its kind at its next yield point, but only after
 *    its stride-4 pass is complete and posted: latest-job-id counter.
 * The runners of the two kinds interleave slice by slice.
 */
import type { Terrain, VegetationTable } from '../data/types';
import type { CoverageBackend } from './coverage';
import { CpuCoverageBackend } from './coverage';
import type {
  CoverageRequest,
  InitMessage,
  MainToWorker,
  SimJobKind,
  ViewshedRequest,
  WorkerToMain,
} from './messages';
import type { LatticePass, ProgressiveOutcome, ProgressiveTask } from './progressive';
import {
  DEFAULT_POST_INTERVAL_MS,
  DEFAULT_SLICE_BUDGET_MS,
  extractLatticeRows,
  latticePasses,
  runProgressive,
} from './progressive';
import { computeViewshedRows } from './viewshed';

/** Sends one message to the main thread; `transfer` lists the buffers to transfer. */
export type SimPost = (message: WorkerToMain, transfer: Transferable[]) => void;

export interface SimHandlerOptions {
  /** Monotonic clock (ms). Default: performance.now(). */
  nowMs?: () => number;
  /**
   * Resolves after the event loop had the chance to deliver pending messages.
   * Default: a zero-delay timer. worker.ts passes a MessageChannel-based one, which
   * is not subject to the browsers' 4 ms clamp on nested timers.
   */
  yieldToEventLoop?: () => Promise<void>;
  /** Default 12 ms. */
  sliceBudgetMs?: number;
  /** Default 100 ms. */
  postIntervalMs?: number;
  /** Default: CpuCoverageBackend. */
  coverageBackend?: CoverageBackend;
  /** Lattice strides, coarse to fine. Default 4, 2, 1. */
  strides?: readonly number[];
}

export interface SimHandler {
  /** Process one message from the main thread. Never throws: failures are posted as 'error'. */
  handle(message: MainToWorker): void;
  /** Resolves when no job is running or pending. For tests and benchmarks. */
  idle(): Promise<void>;
}

interface PendingJob {
  jobId: number;
  request: ViewshedRequest | CoverageRequest;
}

interface KindState {
  /** Newest job id requested for this kind. */
  latestJobId: number;
  /** Incremented by 'cancel' and by 'init': a job started under an older value stops. */
  generation: number;
  /** Newest request that has not started yet. */
  pending: PendingJob | null;
  /** The runner loop of this kind, while it is active. */
  runner: Promise<void> | null;
}

const KINDS: readonly SimJobKind[] = ['viewshed', 'coverage'];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultYieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

function terrainFromInit(message: InitMessage): Terrain {
  const { widthCells, heightCells, cellSizeM, elevationM, landCover } = message;
  if (!Number.isInteger(widthCells) || !Number.isInteger(heightCells) || widthCells < 1 || heightCells < 1) {
    throw new Error(`init: bad terrain size ${widthCells} x ${heightCells}`);
  }
  if (!(cellSizeM > 0)) throw new Error(`init: bad cell size ${cellSizeM}`);
  const cellCount = widthCells * heightCells;
  if (!(elevationM instanceof Float32Array) || elevationM.length !== cellCount) {
    throw new Error(`init: elevationM must be a Float32Array of ${cellCount} values`);
  }
  if (!(landCover instanceof Uint8Array) || landCover.length !== cellCount) {
    throw new Error(`init: landCover must be a Uint8Array of ${cellCount} values`);
  }
  return {
    seed: message.seed,
    widthCells,
    heightCells,
    cellSizeM,
    elevationM,
    landCover,
    minElevationM: message.minElevationM,
    maxElevationM: message.maxElevationM,
  };
}

export function createSimHandler(post: SimPost, options: SimHandlerOptions = {}): SimHandler {
  const nowMs = options.nowMs ?? (() => performance.now());
  const yieldToEventLoop = options.yieldToEventLoop ?? defaultYieldToEventLoop;
  const env = {
    nowMs,
    yieldToEventLoop,
    sliceBudgetMs: options.sliceBudgetMs ?? DEFAULT_SLICE_BUDGET_MS,
    postIntervalMs: options.postIntervalMs ?? DEFAULT_POST_INTERVAL_MS,
  };
  const coverageBackend = options.coverageBackend ?? new CpuCoverageBackend();

  let terrain: Terrain | null = null;
  let vegetation: VegetationTable | null = null;
  let passes: LatticePass[] = [];

  const kinds: Record<SimJobKind, KindState> = {
    viewshed: { latestJobId: -1, generation: 0, pending: null, runner: null },
    coverage: { latestJobId: -1, generation: 0, pending: null, runner: null },
  };

  function cancelKind(kind: SimJobKind): void {
    const state = kinds[kind];
    state.generation += 1;
    state.pending = null;
  }

  function runViewshedJob(
    jobTerrain: Terrain,
    jobPasses: readonly LatticePass[],
    jobId: number,
    request: ViewshedRequest,
    stop: Pick<ProgressiveTask, 'isCancelled' | 'isSuperseded'>,
  ): Promise<ProgressiveOutcome> {
    const widthCells = jobTerrain.widthCells;
    const visible = new Uint8Array(widthCells * jobTerrain.heightCells);
    return runProgressive(
      {
        passes: jobPasses,
        computeRow: (pass, latticeRow) =>
          computeViewshedRows(
            jobTerrain,
            request,
            { stride: pass.stride, skipStride: pass.skipStride, rowStart: latticeRow, rowCount: 1 },
            visible,
          ),
        postRows: (pass, rowStart, rowCount) => {
          const data = extractLatticeRows(
            visible,
            widthCells,
            pass.stride,
            rowStart,
            rowCount,
            pass.cols,
            (length) => new Uint8Array(length),
          );
          post(
            { type: 'rows', kind: 'viewshed', jobId, stride: pass.stride, rowStart, rowCount, cols: pass.cols, data },
            [data.buffer],
          );
        },
        isCancelled: stop.isCancelled,
        isSuperseded: stop.isSuperseded,
      },
      env,
    );
  }

  function runCoverageJob(
    jobTerrain: Terrain,
    jobVegetation: VegetationTable,
    jobPasses: readonly LatticePass[],
    jobId: number,
    request: CoverageRequest,
    stop: Pick<ProgressiveTask, 'isCancelled' | 'isSuperseded'>,
  ): Promise<ProgressiveOutcome> {
    const widthCells = jobTerrain.widthCells;
    const snrDb = new Float32Array(widthCells * jobTerrain.heightCells);
    return runProgressive(
      {
        passes: jobPasses,
        computeRow: (pass, latticeRow) =>
          coverageBackend.computeRows(
            jobTerrain,
            jobVegetation,
            request,
            { stride: pass.stride, skipStride: pass.skipStride, rowStart: latticeRow, rowCount: 1 },
            snrDb,
          ),
        postRows: (pass, rowStart, rowCount) => {
          const data = extractLatticeRows(
            snrDb,
            widthCells,
            pass.stride,
            rowStart,
            rowCount,
            pass.cols,
            (length) => new Float32Array(length),
          );
          post(
            { type: 'rows', kind: 'coverage', jobId, stride: pass.stride, rowStart, rowCount, cols: pass.cols, data },
            [data.buffer],
          );
        },
        isCancelled: stop.isCancelled,
        isSuperseded: stop.isSuperseded,
      },
      env,
    );
  }

  async function runKind(kind: SimJobKind): Promise<void> {
    const state = kinds[kind];
    for (;;) {
      // Let queued messages in first, so that of several queued requests only the
      // newest one starts.
      await yieldToEventLoop();
      const job = state.pending;
      const jobTerrain = terrain;
      const jobVegetation = vegetation;
      if (job === null || jobTerrain === null || jobVegetation === null) {
        state.runner = null;
        return;
      }
      state.pending = null;
      const generation = state.generation;
      const stop = {
        isCancelled: () => state.generation !== generation,
        isSuperseded: () => state.latestJobId !== job.jobId,
      };
      try {
        const outcome =
          kind === 'viewshed'
            ? await runViewshedJob(jobTerrain, passes, job.jobId, job.request as ViewshedRequest, stop)
            : await runCoverageJob(
                jobTerrain,
                jobVegetation,
                passes,
                job.jobId,
                job.request as CoverageRequest,
                stop,
              );
        if (outcome.status === 'completed') {
          post(
            {
              type: 'done',
              kind,
              jobId: job.jobId,
              elapsedMs: outcome.elapsedMs,
              cellsComputed: outcome.cellsComputed,
            },
            [],
          );
        }
      } catch (error) {
        if (!stop.isCancelled()) {
          post({ type: 'error', message: errorText(error), kind, jobId: job.jobId }, []);
        }
      }
    }
  }

  function submit(kind: SimJobKind, jobId: number, request: ViewshedRequest | CoverageRequest): void {
    if (terrain === null) {
      post({ type: 'error', message: `${kind} request before init`, kind, jobId }, []);
      return;
    }
    const state = kinds[kind];
    state.latestJobId = jobId;
    state.pending = { jobId, request };
    if (state.runner === null) state.runner = runKind(kind);
  }

  function handle(message: MainToWorker): void {
    try {
      switch (message.type) {
        case 'init': {
          // Whatever happens next, jobs of the previous terrain are dead.
          for (const kind of KINDS) cancelKind(kind);
          try {
            const nextTerrain = terrainFromInit(message);
            const nextPasses = latticePasses(nextTerrain.widthCells, nextTerrain.heightCells, options.strides);
            terrain = nextTerrain;
            vegetation = message.vegetation;
            passes = nextPasses;
          } catch (error) {
            terrain = null;
            vegetation = null;
            passes = [];
            post({ type: 'error', message: errorText(error), initId: message.initId }, []);
            return;
          }
          post({ type: 'ready', initId: message.initId }, []);
          return;
        }
        case 'viewshed':
          submit('viewshed', message.jobId, message.request);
          return;
        case 'coverage':
          submit('coverage', message.jobId, message.request);
          return;
        case 'cancel':
          cancelKind(message.kind);
          return;
      }
    } catch (error) {
      post({ type: 'error', message: errorText(error) }, []);
    }
  }

  async function idle(): Promise<void> {
    for (;;) {
      const runners = KINDS.map((kind) => kinds[kind].runner).filter((runner) => runner !== null);
      if (runners.length === 0) return;
      await Promise.all(runners);
    }
  }

  return { handle, idle };
}
