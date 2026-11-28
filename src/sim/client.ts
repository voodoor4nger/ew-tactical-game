/**
 * Main-thread client of the propagation sim worker.
 *
 *   const sim = new SimClient();
 *   await sim.init(terrain, data.vegetation);
 *   sim.requestCoverage(coverageRequestFor(rx, threat, { shadowingEnabled, miscLossDb }), {
 *     onUpdate: (snrDb, info) => heatmap.upload(snrDb),
 *   });
 *
 * Per job kind ('viewshed', 'coverage') the newest request wins. The client numbers
 * the jobs, assembles the worker's lattice rows into one full-resolution raster per
 * kind and drops stale messages:
 *  - everything from before the last `init`, `cancel(kind)` or `dispose`;
 *  - everything from a job older than the newest job that has already delivered a
 *    result (results never go back in time).
 * A job that was replaced by a newer request while it was running still delivers its
 * coarse (stride-4) picture, flagged `info.superseded`, so a drag shows a steady
 * stream of coarse results; it never reports `onDone`.
 */
import type { ExternalNoiseEnvironment, Station, Terrain, ThreatType, VegetationTable } from '../data/types';
import type {
  CoverageRequest,
  MainToWorker,
  RowsMessage,
  SimJobKind,
  ViewshedRequest,
  WorkerToMain,
} from './messages';
import { paintLatticeRows } from './progressive';

/** What the client needs from a Worker. Tests inject an object wired straight to a handler. */
export interface SimWorkerLike {
  postMessage(message: MainToWorker, transfer: Transferable[]): void;
  onmessage: ((event: { readonly data: WorkerToMain }) => void) | null;
  /** Set by the client; call it when the worker itself fails (script error, load failure). */
  onerror?: ((message: string) => void) | null;
  terminate(): void;
}

export interface SimUpdateInfo {
  readonly kind: SimJobKind;
  readonly jobId: number;
  readonly widthCells: number;
  readonly heightCells: number;
  /**
   * Lattice stride of the pass this update belongs to: 4 = coarse (128 x 128 on the
   * default map), 2, then 1 = full resolution. The raster always has full size; for
   * strides above 1 the repainted rows hold stride x stride blocks.
   */
  readonly stride: number;
  /** True when this update completes the pass of that stride. */
  readonly passComplete: boolean;
  /** Fraction of the job's cells computed so far, 0 to 1. Reaches 1 with the last update. */
  readonly progress: number;
  /** Full-resolution rows repainted by this update: [dirtyRowStart, dirtyRowEnd). */
  readonly dirtyRowStart: number;
  readonly dirtyRowEnd: number;
  /** True when a newer request of this kind has been made since this job was requested. */
  readonly superseded: boolean;
}

export interface SimDoneInfo {
  readonly kind: SimJobKind;
  readonly jobId: number;
  /** Worker-side wall-clock time of the job (ms). */
  readonly elapsedMs: number;
  readonly cellsComputed: number;
}

export interface SimJobCallbacks<TRaster extends Uint8Array | Float32Array> {
  /**
   * Called after every accepted 'rows' message. `raster` is the full-resolution,
   * row-major raster of the job's kind (viewshed: Uint8Array, 1 = visible;
   * coverage: Float32Array, SNR in dB). It is owned by the client and reused: the
   * same array is handed to every update of this kind until the next `init`, and it
   * is repainted in place, so copy it if a snapshot is needed.
   */
  onUpdate(raster: TRaster, info: SimUpdateInfo): void;
  /** The job computed every cell. Not called for superseded or cancelled jobs. */
  onDone?(info: SimDoneInfo): void;
  /** The worker rejected or failed this job. */
  onError?(message: string): void;
}

/** Coverage request for a receiver station and a threat type from the catalogue. */
export function coverageRequestFor(
  rx: Station,
  threat: ThreatType,
  options: { shadowingEnabled: boolean; miscLossDb: number; freqMhz?: number; externalNoise?: ExternalNoiseEnvironment },
): CoverageRequest {
  return {
    ...(options.externalNoise === undefined || options.externalNoise === 'none' ? {} : { externalNoise: options.externalNoise }),
    rx,
    txPowerDbm: threat.txPowerDbm,
    antennaGainDbi: threat.antennaGainDbi,
    antennaHeightM: threat.antennaHeightM,
    freqMhz: options.freqMhz ?? threat.nominalFreqMhz,
    bandwidthHz: threat.bandwidthHz,
    shadowingEnabled: options.shadowingEnabled,
    miscLossDb: options.miscLossDb,
  };
}

interface JobRecord {
  readonly jobId: number;
  readonly onUpdate: (raster: never, info: SimUpdateInfo) => void;
  readonly onDone: ((info: SimDoneInfo) => void) | undefined;
  readonly onError: ((message: string) => void) | undefined;
  /** Cells known at the end of the last completed pass. */
  knownCellCount: number;
}

interface KindRecords {
  /** Jobs that may still deliver results, by job id. */
  readonly jobs: Map<number, JobRecord>;
  /** Newest job id requested for this kind, -1 when none. */
  latestJobId: number;
  raster: Uint8Array | Float32Array | null;
}

interface PendingInit {
  resolve(): void;
  reject(error: Error): void;
}

/** Adapt a real Worker to `SimWorkerLike`. */
function wrapWorker(worker: Worker): SimWorkerLike {
  const wrapped: SimWorkerLike = {
    postMessage: (message, transfer) => worker.postMessage(message, transfer),
    onmessage: null,
    onerror: null,
    terminate: () => worker.terminate(),
  };
  worker.onmessage = (event: MessageEvent<WorkerToMain>) => wrapped.onmessage?.(event);
  worker.onerror = (event: ErrorEvent) => wrapped.onerror?.(event.message || 'sim worker failed');
  worker.onmessageerror = () => wrapped.onerror?.('sim worker sent a message that could not be decoded');
  return wrapped;
}

export class SimClient {
  /**
   * Errors that belong to no live job: a failing worker, an error for an unknown
   * job. Defaults to console.error.
   */
  onError: (message: string) => void = (message) => {
    console.error(`[sim] ${message}`);
  };

  private readonly worker: SimWorkerLike;
  private readonly kinds: Record<SimJobKind, KindRecords> = {
    viewshed: { jobs: new Map(), latestJobId: -1, raster: null },
    coverage: { jobs: new Map(), latestJobId: -1, raster: null },
  };
  private readonly pendingInits = new Map<number, PendingInit>();
  private nextJobId = 1;
  private nextInitId = 1;
  private widthCells = 0;
  private heightCells = 0;
  private initialised = false;
  private disposed = false;

  /**
   * @param worker Worker-like object to talk to. Default: the sim worker
   * (./worker.ts), started as a module worker.
   */
  constructor(worker?: SimWorkerLike) {
    this.worker =
      worker ?? wrapWorker(new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' }));
    this.worker.onmessage = (event) => this.receive(event.data);
    this.worker.onerror = (message) => this.onError(message);
  }

  /**
   * Send the terrain and the vegetation table to the worker. Call it once at start
   * and again whenever the terrain is regenerated: it cancels every job, and results
   * of earlier requests are no longer delivered. The terrain's rasters are copied;
   * the copies are transferred, the caller's arrays stay usable. Resolves when the
   * worker is ready; requests may be issued without waiting for that.
   */
  init(terrain: Terrain, vegetation: VegetationTable): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('SimClient: disposed'));
    const cellCount = terrain.widthCells * terrain.heightCells;
    if (terrain.elevationM.length !== cellCount || terrain.landCover.length !== cellCount) {
      return Promise.reject(new Error('SimClient.init: terrain rasters do not match its dimensions'));
    }
    for (const kind of ['viewshed', 'coverage'] as const) {
      const records = this.kinds[kind];
      records.jobs.clear();
      records.latestJobId = -1;
      records.raster = null;
    }
    this.widthCells = terrain.widthCells;
    this.heightCells = terrain.heightCells;
    this.initialised = true;

    const initId = this.nextInitId;
    this.nextInitId += 1;
    const elevationM = terrain.elevationM.slice();
    const landCover = terrain.landCover.slice();
    const ready = new Promise<void>((resolve, reject) => {
      this.pendingInits.set(initId, { resolve, reject });
    });
    this.worker.postMessage(
      {
        type: 'init',
        initId,
        seed: terrain.seed,
        widthCells: terrain.widthCells,
        heightCells: terrain.heightCells,
        cellSizeM: terrain.cellSizeM,
        minElevationM: terrain.minElevationM,
        maxElevationM: terrain.maxElevationM,
        elevationM,
        landCover,
        vegetation,
      },
      [elevationM.buffer, landCover.buffer],
    );
    return ready;
  }

  /**
   * Request a viewshed; replaces any earlier viewshed request. Returns the job id.
   * The request object is copied at the call.
   */
  requestViewshed(request: ViewshedRequest, callbacks: SimJobCallbacks<Uint8Array>): number {
    const jobId = this.register('viewshed', callbacks);
    this.worker.postMessage({ type: 'viewshed', jobId, request }, []);
    return jobId;
  }

  /**
   * Request a coverage (SNR) raster; replaces any earlier coverage request. Returns
   * the job id. The request object (including `rx`) is copied at the call.
   */
  requestCoverage(request: CoverageRequest, callbacks: SimJobCallbacks<Float32Array>): number {
    const jobId = this.register('coverage', callbacks);
    this.worker.postMessage({ type: 'coverage', jobId, request }, []);
    return jobId;
  }

  /** Stop the jobs of a kind. None of their callbacks is called afterwards. */
  cancel(kind: SimJobKind): void {
    if (this.disposed) return;
    const records = this.kinds[kind];
    records.jobs.clear();
    records.latestJobId = -1;
    this.worker.postMessage({ type: 'cancel', kind }, []);
  }

  /** Terminate the worker. No callback is called afterwards; pending `init` promises reject. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.kinds.viewshed.jobs.clear();
    this.kinds.coverage.jobs.clear();
    this.worker.onmessage = null;
    this.worker.onerror = null;
    this.worker.terminate();
    for (const pending of this.pendingInits.values()) pending.reject(new Error('SimClient: disposed'));
    this.pendingInits.clear();
  }

  private register<TRaster extends Uint8Array | Float32Array>(
    kind: SimJobKind,
    callbacks: SimJobCallbacks<TRaster>,
  ): number {
    if (this.disposed) throw new Error('SimClient: disposed');
    if (!this.initialised) throw new Error('SimClient: call init() before requesting a job');
    const jobId = this.nextJobId;
    this.nextJobId += 1;
    const records = this.kinds[kind];
    records.latestJobId = jobId;
    records.jobs.set(jobId, {
      jobId,
      onUpdate: callbacks.onUpdate.bind(callbacks) as JobRecord['onUpdate'],
      onDone: callbacks.onDone?.bind(callbacks),
      onError: callbacks.onError?.bind(callbacks),
      knownCellCount: 0,
    });
    return jobId;
  }

  private receive(message: WorkerToMain): void {
    if (this.disposed) return;
    switch (message.type) {
      case 'ready': {
        const pending = this.pendingInits.get(message.initId);
        this.pendingInits.delete(message.initId);
        pending?.resolve();
        return;
      }
      case 'rows':
        this.receiveRows(message);
        return;
      case 'done': {
        const records = this.kinds[message.kind];
        const job = records.jobs.get(message.jobId);
        if (job === undefined) return;
        records.jobs.delete(message.jobId);
        job.onDone?.({
          kind: message.kind,
          jobId: message.jobId,
          elapsedMs: message.elapsedMs,
          cellsComputed: message.cellsComputed,
        });
        return;
      }
      case 'error': {
        if (message.initId !== undefined) {
          const pending = this.pendingInits.get(message.initId);
          this.pendingInits.delete(message.initId);
          if (pending !== undefined) pending.reject(new Error(message.message));
          else this.onError(message.message);
          return;
        }
        if (message.kind !== undefined && message.jobId !== undefined) {
          const records = this.kinds[message.kind];
          const job = records.jobs.get(message.jobId);
          // An error of a job that is no longer live is stale, like its results.
          if (job === undefined) return;
          records.jobs.delete(message.jobId);
          if (job.onError !== undefined) job.onError(message.message);
          else this.onError(message.message);
          return;
        }
        this.onError(message.message);
        return;
      }
    }
  }

  private receiveRows(message: RowsMessage): void {
    const records = this.kinds[message.kind];
    const job = records.jobs.get(message.jobId);
    if (job === undefined) return;
    // Results never go back in time: older jobs are dead from now on.
    for (const otherJobId of records.jobs.keys()) {
      if (otherJobId < message.jobId) records.jobs.delete(otherJobId);
    }

    const widthCells = this.widthCells;
    const heightCells = this.heightCells;
    const cellCount = widthCells * heightCells;
    const { stride, rowStart, rowCount, cols } = message;
    const passRows = Math.ceil(heightCells / stride);
    if (
      cols !== Math.ceil(widthCells / stride) ||
      rowStart < 0 ||
      rowStart + rowCount > passRows ||
      message.data.length !== rowCount * cols
    ) {
      this.onError(`malformed rows message for ${message.kind} job ${message.jobId}`);
      return;
    }

    let dirtyRowEnd: number;
    let raster: Uint8Array | Float32Array;
    if (message.kind === 'viewshed') {
      let target = records.raster;
      if (!(target instanceof Uint8Array) || target.length !== cellCount) {
        target = new Uint8Array(cellCount);
        records.raster = target;
      }
      dirtyRowEnd = paintLatticeRows(target, widthCells, heightCells, stride, rowStart, rowCount, cols, message.data);
      raster = target;
    } else {
      let target = records.raster;
      if (!(target instanceof Float32Array) || target.length !== cellCount) {
        target = new Float32Array(cellCount);
        records.raster = target;
      }
      dirtyRowEnd = paintLatticeRows(target, widthCells, heightCells, stride, rowStart, rowCount, cols, message.data);
      raster = target;
    }

    const rowEnd = rowStart + rowCount;
    const passComplete = rowEnd === passRows;
    const passCellCount = cols * passRows;
    const cellsSoFar = job.knownCellCount + (rowEnd / passRows) * (passCellCount - job.knownCellCount);
    if (passComplete) job.knownCellCount = passCellCount;

    job.onUpdate(raster as never, {
      kind: message.kind,
      jobId: message.jobId,
      widthCells,
      heightCells,
      stride,
      passComplete,
      progress: Math.min(1, cellsSoFar / cellCount),
      dirtyRowStart: rowStart * stride,
      dirtyRowEnd,
      superseded: records.latestJobId !== message.jobId,
    });
  }
}
