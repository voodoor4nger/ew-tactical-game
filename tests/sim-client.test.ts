/**
 * SimClient and the worker handler wired back to back through a fake worker: no real
 * Worker, but every message crosses a structuredClone with its transfer list, as it
 * would between threads, and is delivered asynchronously.
 */
import { describe, expect, it } from 'vitest';
import type { Station, Terrain } from '../src/data/types';
import type { SimDoneInfo, SimUpdateInfo, SimWorkerLike } from '../src/sim/client';
import { SimClient, coverageRequestFor } from '../src/sim/client';
import { computeCoverage } from '../src/sim/coverage';
import type { SimHandler } from '../src/sim/handler';
import { createSimHandler } from '../src/sim/handler';
import type { CoverageRequest, MainToWorker, ViewshedRequest, WorkerToMain } from '../src/sim/messages';
import { computeViewshed } from '../src/sim/viewshed';
import { cellCenterM, rollingTerrain, specVegetationTable } from './helpers/syntheticTerrain';

const VEGETATION = specVegetationTable();

interface Sent<T> {
  message: T;
  /** Number of buffers in the transfer list. */
  transferCount: number;
  /** Every typed array in the message had its buffer in the transfer list. */
  buffersTransferred: boolean;
}

function typedArraysOf(message: MainToWorker | WorkerToMain): Array<Uint8Array | Float32Array> {
  if (message.type === 'init') return [message.elevationM, message.landCover];
  if (message.type === 'rows') return [message.data];
  return [];
}

function nextTick(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

/**
 * A worker-like object that runs the handler in the same thread. The handler runs on
 * a fake clock that advances 5 ms per reading, so with the 12 ms budget a job yields
 * after every third lattice row; partial rows are posted at every yield.
 */
class LoopbackWorker implements SimWorkerLike {
  onmessage: ((event: { readonly data: WorkerToMain }) => void) | null = null;
  onerror: ((message: string) => void) | null = null;
  readonly toWorker: Array<Sent<MainToWorker>> = [];
  readonly toMain: Array<Sent<WorkerToMain>> = [];
  readonly handler: SimHandler;
  terminated = false;
  /** Number of times the handler has yielded to the event loop. */
  yieldCount = 0;
  /** Called at every handler yield with the running yield count. */
  onYield: ((yieldCount: number) => void) | null = null;

  constructor() {
    let clockMs = 0;
    this.handler = createSimHandler(
      (message, transfer) => {
        const arrays = typedArraysOf(message);
        this.toMain.push({
          message,
          transferCount: transfer.length,
          buffersTransferred: arrays.every((array) => transfer.includes(array.buffer)),
        });
        const clone = structuredClone(message, { transfer });
        setTimeout(() => {
          if (!this.terminated) this.onmessage?.({ data: clone });
        }, 0);
      },
      {
        nowMs: () => {
          clockMs += 5;
          return clockMs;
        },
        yieldToEventLoop: () => {
          this.yieldCount += 1;
          this.onYield?.(this.yieldCount);
          return nextTick();
        },
        postIntervalMs: 0,
      },
    );
  }

  postMessage(message: MainToWorker, transfer: Transferable[]): void {
    const arrays = typedArraysOf(message);
    this.toWorker.push({
      message,
      transferCount: transfer.length,
      buffersTransferred: arrays.every((array) => transfer.includes(array.buffer)),
    });
    const clone = structuredClone(message, { transfer });
    setTimeout(() => {
      if (!this.terminated) this.handler.handle(clone);
    }, 0);
  }

  terminate(): void {
    this.terminated = true;
  }

  /** Wait until the handler is idle and everything it posted has been delivered. */
  async settle(): Promise<void> {
    for (let i = 0; i < 4; i += 1) await nextTick();
    await this.handler.idle();
    for (let i = 0; i < 4; i += 1) await nextTick();
  }

  rowsPostedFor(jobId: number): Array<Sent<WorkerToMain>> {
    return this.toMain.filter((sent) => sent.message.type === 'rows' && sent.message.jobId === jobId);
  }
}

/** Records the callbacks of one job. */
function recorder<TRaster extends Uint8Array | Float32Array>() {
  const updates: SimUpdateInfo[] = [];
  const rasters: TRaster[] = [];
  const done: SimDoneInfo[] = [];
  const errors: string[] = [];
  return {
    updates,
    rasters,
    done,
    errors,
    callbacks: {
      onUpdate: (raster: TRaster, info: SimUpdateInfo) => {
        rasters.push(raster);
        updates.push(info);
      },
      onDone: (info: SimDoneInfo) => {
        done.push(info);
      },
      onError: (message: string) => {
        errors.push(message);
      },
    },
  };
}

const TERRAIN = rollingTerrain(40, 28);
const OTHER_TERRAIN = rollingTerrain(24, 20, 60);

const SENSOR: Station = {
  xM: cellCenterM(9),
  yM: cellCenterM(17),
  antennaHeightM: 3,
  antenna: { kind: 'directional', gainDbi: 10, beamwidthDeg: 30, frontToBackDb: 20 },
  azimuthDeg: 70,
  noiseFigureDb: 6,
  snrReqDb: 8,
};

function viewshedRequest(col: number, row: number): ViewshedRequest {
  return { observerXM: cellCenterM(col), observerYM: cellCenterM(row), observerAntennaHeightM: 3, targetHeightM: 2 };
}

function coverageRequest(overrides: Partial<CoverageRequest> = {}): CoverageRequest {
  return {
    rx: SENSOR,
    txPowerDbm: 37,
    antennaGainDbi: 0,
    antennaHeightM: 2,
    freqMhz: 59,
    bandwidthHz: 25_000,
    shadowingEnabled: true,
    miscLossDb: 1,
    ...overrides,
  };
}

async function setup(terrain: Terrain = TERRAIN): Promise<{ worker: LoopbackWorker; client: SimClient }> {
  const worker = new LoopbackWorker();
  const client = new SimClient(worker);
  await client.init(terrain, VEGETATION);
  return { worker, client };
}

function sameBits(a: Float32Array, b: Float32Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (!Object.is(a[i], b[i])) return false;
  return true;
}

describe('SimClient.init', () => {
  it('sends copies of the terrain rasters as transferables and leaves the originals usable', async () => {
    const elevationBefore = TERRAIN.elevationM.slice();
    const { worker } = await setup();

    expect(worker.toWorker.length).toBe(1);
    const sent = worker.toWorker[0];
    expect(sent.message.type).toBe('init');
    expect(sent.transferCount).toBe(2);
    expect(sent.buffersTransferred).toBe(true);
    if (sent.message.type !== 'init') throw new Error('unreachable');
    // The sender's copies are detached by the transfer; the caller's terrain is not.
    expect(sent.message.elevationM.buffer.byteLength).toBe(0);
    expect(sent.message.landCover.buffer.byteLength).toBe(0);
    expect(sent.message.elevationM.buffer).not.toBe(TERRAIN.elevationM.buffer);
    expect(TERRAIN.elevationM.length).toBe(40 * 28);
    expect(TERRAIN.landCover.length).toBe(40 * 28);
    expect(TERRAIN.elevationM).toEqual(elevationBefore);
    expect([sent.message.widthCells, sent.message.heightCells, sent.message.cellSizeM]).toEqual([40, 28, 30]);
    expect(sent.message.vegetation).toEqual(VEGETATION);

    expect(worker.toMain.map((entry) => entry.message)).toEqual([{ type: 'ready', initId: 1 }]);
  });

  it('rejects when the worker refuses the terrain, and requests need an init first', async () => {
    const worker = new LoopbackWorker();
    const client = new SimClient(worker);
    expect(() => client.requestViewshed(viewshedRequest(1, 1), recorder<Uint8Array>().callbacks)).toThrow(/init/);
    await expect(client.init({ ...TERRAIN, cellSizeM: 0 }, VEGETATION)).rejects.toThrow(/cell size/);
    await expect(client.init({ ...TERRAIN, widthCells: 41 }, VEGETATION)).rejects.toThrow(/dimensions/);
  });

  it('the handler answers a job request before init with an error for that job', () => {
    const posted: WorkerToMain[] = [];
    const handler = createSimHandler((message) => posted.push(message));
    handler.handle({ type: 'viewshed', jobId: 3, request: viewshedRequest(1, 1) });
    expect(posted).toEqual([{ type: 'error', message: 'viewshed request before init', kind: 'viewshed', jobId: 3 }]);
  });
});

describe('a full job', () => {
  it('viewshed: coarse first, then refinement, one reused raster, equal to the direct result', async () => {
    const { worker, client } = await setup();
    const request = viewshedRequest(22, 9);
    const job = recorder<Uint8Array>();
    const jobId = client.requestViewshed(request, job.callbacks);
    await worker.settle();

    expect(job.errors).toEqual([]);
    expect(job.done.length).toBe(1);
    expect(job.done[0]).toMatchObject({ kind: 'viewshed', jobId, cellsComputed: 40 * 28 });
    expect(job.done[0].elapsedMs).toBeGreaterThan(0);

    // First update: the whole stride-4 pass in one piece.
    expect(job.updates[0]).toMatchObject({
      kind: 'viewshed',
      jobId,
      widthCells: 40,
      heightCells: 28,
      stride: 4,
      passComplete: true,
      dirtyRowStart: 0,
      dirtyRowEnd: 28,
      superseded: false,
    });
    expect(job.updates[0].progress).toBeCloseTo((10 * 7) / (40 * 28), 10);
    // Strides only go down, progress only goes up and ends at exactly 1.
    const strides = job.updates.map((info) => info.stride);
    expect(strides).toEqual([...strides].sort((a, b) => b - a));
    expect(new Set(strides)).toEqual(new Set([4, 2, 1]));
    for (let i = 1; i < job.updates.length; i += 1) {
      expect(job.updates[i].progress).toBeGreaterThan(job.updates[i - 1].progress);
    }
    const last = job.updates[job.updates.length - 1];
    expect(last).toMatchObject({ stride: 1, passComplete: true, progress: 1, dirtyRowEnd: 28 });
    // The fake clock forces partial deliveries of the refinement passes.
    expect(job.updates.filter((info) => info.stride === 1).length).toBeGreaterThan(3);
    expect(job.updates.filter((info) => info.stride === 2 && info.passComplete).length).toBe(1);

    // One raster object for all updates, equal to the direct computation at the end.
    expect(new Set(job.rasters).size).toBe(1);
    expect(job.rasters[0]).toEqual(computeViewshed(TERRAIN, request));

    // Every 'rows' message transferred its data buffer.
    const rows = worker.rowsPostedFor(jobId);
    expect(rows.length).toBe(job.updates.length);
    expect(rows.every((sent) => sent.transferCount === 1 && sent.buffersTransferred)).toBe(true);
    expect(rows.every((sent) => sent.message.type === 'rows' && sent.message.data.buffer.byteLength === 0)).toBe(true);
  });

  it('coverage: the assembled raster equals the direct result bit for bit', async () => {
    const { worker, client } = await setup();
    const request = coverageRequest();
    const job = recorder<Float32Array>();
    const jobId = client.requestCoverage(request, job.callbacks);
    await worker.settle();

    expect(job.errors).toEqual([]);
    expect(job.done.map((info) => [info.kind, info.jobId, info.cellsComputed])).toEqual([['coverage', jobId, 40 * 28]]);
    expect(job.updates[0]).toMatchObject({ stride: 4, passComplete: true });
    expect(job.updates[job.updates.length - 1]).toMatchObject({ stride: 1, passComplete: true, progress: 1 });
    expect(sameBits(job.rasters[0], await computeCoverage(TERRAIN, VEGETATION, request))).toBe(true);
    expect(worker.rowsPostedFor(jobId).every((sent) => sent.transferCount === 1 && sent.buffersTransferred)).toBe(true);
  });

  it('the coarse update paints 4 x 4 blocks of the lattice values', async () => {
    const { worker, client } = await setup();
    const request = coverageRequest();
    let coarse: Float32Array | null = null;
    client.requestCoverage(request, {
      onUpdate: (raster, info) => {
        if (info.stride === 4) coarse = raster.slice();
      },
    });
    await worker.settle();
    const full = await computeCoverage(TERRAIN, VEGETATION, request);
    const blocks = new Float32Array(40 * 28);
    for (let row = 0; row < 28; row += 1) {
      for (let col = 0; col < 40; col += 1) {
        blocks[row * 40 + col] = full[Math.floor(row / 4) * 4 * 40 + Math.floor(col / 4) * 4];
      }
    }
    expect(coarse).not.toBeNull();
    expect(sameBits(coarse as unknown as Float32Array, blocks)).toBe(true);
  });

  it('viewshed and coverage jobs run side by side', async () => {
    const { worker, client } = await setup();
    const viewshed = recorder<Uint8Array>();
    const coverage = recorder<Float32Array>();
    client.requestViewshed(viewshedRequest(5, 5), viewshed.callbacks);
    client.requestCoverage(coverageRequest(), coverage.callbacks);
    await worker.settle();
    expect(viewshed.done.length).toBe(1);
    expect(coverage.done.length).toBe(1);
    expect(viewshed.rasters[0]).toEqual(computeViewshed(TERRAIN, viewshedRequest(5, 5)));
    expect(sameBits(coverage.rasters[0], await computeCoverage(TERRAIN, VEGETATION, coverageRequest()))).toBe(true);
    // The two jobs interleaved: neither kind's messages form one contiguous block.
    const kindsInOrder = worker.toMain
      .map((sent) => (sent.message.type === 'rows' ? sent.message.kind : null))
      .filter((kind) => kind !== null);
    const switches = kindsInOrder.filter((kind, index) => index > 0 && kind !== kindsInOrder[index - 1]).length;
    expect(switches).toBeGreaterThan(2);
  });

  it('a failing job reports through onError', async () => {
    const { worker, client } = await setup();
    const job = recorder<Float32Array>();
    client.requestCoverage(coverageRequest({ freqMhz: 0 }), job.callbacks);
    await worker.settle();
    expect(job.errors.length).toBe(1);
    expect(job.errors[0]).toMatch(/freqMhz/);
    expect(job.updates).toEqual([]);
    expect(job.done).toEqual([]);

    // The worker is still usable afterwards.
    const next = recorder<Float32Array>();
    client.requestCoverage(coverageRequest(), next.callbacks);
    await worker.settle();
    expect(next.done.length).toBe(1);
  });
});

describe('superseded and cancelled jobs', () => {
  it('a job replaced while running still delivers its coarse pass, then the newer job takes over', async () => {
    const { worker, client } = await setup();
    const first = recorder<Uint8Array>();
    const second = recorder<Uint8Array>();
    const order: string[] = [];
    const firstRequest = viewshedRequest(4, 4);
    const secondRequest = viewshedRequest(30, 20);
    let secondJobId = -1;

    // Yield 1 is the runner's start-up yield; yield 2 happens inside the first job's
    // stride-4 pass (7 lattice rows, a yield after every third).
    worker.onYield = (yieldCount) => {
      if (yieldCount !== 2) return;
      secondJobId = client.requestViewshed(secondRequest, {
        ...second.callbacks,
        onUpdate: (raster, info) => {
          order.push('second');
          second.callbacks.onUpdate(raster, info);
        },
      });
    };
    let firstCoarse: Uint8Array | null = null;
    const firstJobId = client.requestViewshed(firstRequest, {
      ...first.callbacks,
      onUpdate: (raster, info) => {
        order.push('first');
        firstCoarse = raster.slice();
        first.callbacks.onUpdate(raster, info);
      },
    });
    await worker.settle();

    // The first job: exactly its coarse pass, flagged superseded, no done.
    expect(first.updates.length).toBe(1);
    expect(first.updates[0]).toMatchObject({ jobId: firstJobId, stride: 4, passComplete: true, superseded: true });
    expect(first.done).toEqual([]);
    expect(worker.rowsPostedFor(firstJobId).length).toBe(1);
    expect(worker.toMain.some((sent) => sent.message.type === 'done' && sent.message.jobId === firstJobId)).toBe(false);
    const firstFull = computeViewshed(TERRAIN, firstRequest);
    const coarse = firstCoarse as unknown as Uint8Array;
    for (let row = 0; row < 28; row += 4) {
      for (let col = 0; col < 40; col += 4) expect(coarse[row * 40 + col]).toBe(firstFull[row * 40 + col]);
    }

    // The second job: everything, after the first job's coarse picture.
    expect(order[0]).toBe('first');
    expect(order.slice(1).every((entry) => entry === 'second')).toBe(true);
    expect(second.updates.every((info) => info.jobId === secondJobId && !info.superseded)).toBe(true);
    expect(second.done.length).toBe(1);
    expect(second.rasters[0]).toEqual(computeViewshed(TERRAIN, secondRequest));

    // A late message of the old job is ignored: results never go back in time.
    worker.onmessage?.({
      data: { type: 'rows', kind: 'viewshed', jobId: firstJobId, stride: 4, rowStart: 0, rowCount: 7, cols: 10, data: new Uint8Array(70).fill(9) },
    });
    worker.onmessage?.({ data: { type: 'done', kind: 'viewshed', jobId: firstJobId, elapsedMs: 1, cellsComputed: 1 } });
    expect(first.updates.length).toBe(1);
    expect(first.done).toEqual([]);
    expect(second.rasters[0]).toEqual(computeViewshed(TERRAIN, secondRequest));
  });

  it('of several requests made before the worker gets to them, only the newest runs', async () => {
    const { worker, client } = await setup();
    const jobs = [recorder<Float32Array>(), recorder<Float32Array>(), recorder<Float32Array>()];
    const requests = [
      coverageRequest({ rx: { ...SENSOR, xM: 100 } }),
      coverageRequest({ rx: { ...SENSOR, xM: 400 } }),
      coverageRequest({ rx: { ...SENSOR, xM: 700 } }),
    ];
    const jobIds = requests.map((request, index) => client.requestCoverage(request, jobs[index].callbacks));
    await worker.settle();

    expect(jobIds[0]).toBeLessThan(jobIds[1]);
    expect(jobIds[1]).toBeLessThan(jobIds[2]);
    expect(jobs[0].updates.length + jobs[1].updates.length).toBe(0);
    expect(worker.rowsPostedFor(jobIds[0]).length + worker.rowsPostedFor(jobIds[1]).length).toBe(0);
    expect(jobs[2].done.length).toBe(1);
    expect(sameBits(jobs[2].rasters[0], await computeCoverage(TERRAIN, VEGETATION, requests[2]))).toBe(true);
  });

  it('cancel stops a running job at once: no rows, no done, no callbacks', async () => {
    const { worker, client } = await setup();
    const job = recorder<Uint8Array>();
    worker.onYield = (yieldCount) => {
      if (yieldCount === 2) client.cancel('viewshed');
    };
    const jobId = client.requestViewshed(viewshedRequest(4, 4), job.callbacks);
    await worker.settle();

    expect(worker.yieldCount).toBeGreaterThanOrEqual(2);
    expect(job.updates).toEqual([]);
    expect(job.done).toEqual([]);
    expect(job.errors).toEqual([]);
    expect(worker.rowsPostedFor(jobId)).toEqual([]);
    expect(worker.toMain.some((sent) => sent.message.type === 'done')).toBe(false);

    // The kind works again after a cancel.
    worker.onYield = null;
    const next = recorder<Uint8Array>();
    client.requestViewshed(viewshedRequest(4, 4), next.callbacks);
    await worker.settle();
    expect(next.done.length).toBe(1);
  });

  it('cancel after the coarse pass was posted but before it is delivered suppresses the callback', async () => {
    const { worker, client } = await setup();
    const job = recorder<Uint8Array>();
    const jobId = client.requestViewshed(viewshedRequest(4, 4), job.callbacks);
    // Cancel as soon as the worker has posted the first rows message (not yet delivered).
    worker.onYield = () => {
      if (worker.rowsPostedFor(jobId).length > 0) {
        worker.onYield = null;
        client.cancel('viewshed');
      }
    };
    await worker.settle();
    expect(worker.rowsPostedFor(jobId).length).toBeGreaterThan(0);
    expect(job.updates).toEqual([]);
    expect(job.done).toEqual([]);
  });
});

describe('re-initialisation and disposal', () => {
  it('init with a new terrain cancels running jobs and later jobs use the new terrain', async () => {
    const { worker, client } = await setup();
    const stale = recorder<Float32Array>();
    const fresh = recorder<Float32Array>();
    const request = coverageRequest({ rx: { ...SENSOR, xM: 500, yM: 600 } });
    let reinit: Promise<void> | null = null;
    worker.onYield = (yieldCount) => {
      if (yieldCount !== 2) return;
      reinit = client.init(OTHER_TERRAIN, VEGETATION);
      client.requestCoverage(request, fresh.callbacks);
    };
    const staleJobId = client.requestCoverage(coverageRequest(), stale.callbacks);
    await worker.settle();
    await reinit;

    expect(stale.updates).toEqual([]);
    expect(stale.done).toEqual([]);
    expect(worker.rowsPostedFor(staleJobId)).toEqual([]);

    expect(fresh.done.length).toBe(1);
    expect(fresh.done[0].cellsComputed).toBe(24 * 20);
    expect(fresh.updates[0]).toMatchObject({ widthCells: 24, heightCells: 20, stride: 4, passComplete: true });
    expect(fresh.rasters[0].length).toBe(24 * 20);
    expect(sameBits(fresh.rasters[0], await computeCoverage(OTHER_TERRAIN, VEGETATION, request))).toBe(true);
    expect(worker.toMain.filter((sent) => sent.message.type === 'ready').length).toBe(2);
  });

  it('results posted before a re-init are dropped when they arrive after it', async () => {
    const { worker, client } = await setup();
    const stale = recorder<Uint8Array>();
    const jobId = client.requestViewshed(viewshedRequest(4, 4), stale.callbacks);
    worker.onYield = () => {
      if (worker.rowsPostedFor(jobId).length > 0) {
        worker.onYield = null;
        void client.init(OTHER_TERRAIN, VEGETATION);
      }
    };
    await worker.settle();
    expect(worker.rowsPostedFor(jobId).length).toBeGreaterThan(0);
    expect(stale.updates).toEqual([]);
    expect(stale.done).toEqual([]);
  });

  it('dispose terminates the worker, silences callbacks and rejects a pending init', async () => {
    const worker = new LoopbackWorker();
    const client = new SimClient(worker);
    const pending = client.init(TERRAIN, VEGETATION);
    const job = recorder<Uint8Array>();
    client.requestViewshed(viewshedRequest(4, 4), job.callbacks);
    client.dispose();
    await expect(pending).rejects.toThrow(/disposed/);
    await worker.settle();
    expect(worker.terminated).toBe(true);
    expect(job.updates).toEqual([]);
    expect(() => client.requestViewshed(viewshedRequest(4, 4), job.callbacks)).toThrow(/disposed/);
  });
});

describe('coverageRequestFor', () => {
  it('copies the threat profile numbers and defaults to the nominal frequency', () => {
    const threat = {
      id: 'TEST-1',
      description: 'fictional',
      freqMinMhz: 30,
      freqMaxMhz: 88,
      nominalFreqMhz: 59,
      txPowerDbm: 37,
      antennaGainDbi: 0,
      antennaHeightM: 2,
      airborne: false,
      bandwidthHz: 25_000,
      hopping: null,
    };
    expect(coverageRequestFor(SENSOR, threat, { shadowingEnabled: true, miscLossDb: 1 })).toEqual(coverageRequest());
    expect(coverageRequestFor(SENSOR, threat, { shadowingEnabled: false, miscLossDb: 0, freqMhz: 44 }).freqMhz).toBe(44);
  });
});
