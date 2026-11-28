import { describe, expect, it } from 'vitest';
import type { Station, Terrain } from '../src/data/types';
import { computeLink } from '../src/rf/linkBudget';
import type { CoverageBackend } from '../src/sim/coverage';
import {
  CpuCoverageBackend,
  computeCoverage,
  coverageLinkOptions,
  coverageTxStation,
  medianSnrLattice,
} from '../src/sim/coverage';
import { createSimHandler } from '../src/sim/handler';
import type { CoverageRequest, RowsMessage, WorkerToMain } from '../src/sim/messages';
import { latticePasses, paintLatticeRows, runProgressive } from '../src/sim/progressive';
import { generateTerrain } from '../src/terrain/generate';
import { cellCenterM, mulberry32, rollingTerrain, specVegetationTable } from './helpers/syntheticTerrain';

const VEGETATION = specVegetationTable();

/** KESTREL-7 profile from the spec's sample data. */
const KESTREL = { txPowerDbm: 37, antennaGainDbi: 0, antennaHeightM: 2, freqMhz: 59, bandwidthHz: 25_000 };
/** MAGPIE-3 profile. */
const MAGPIE = { txPowerDbm: 43, antennaGainDbi: 3, antennaHeightM: 8, freqMhz: 350, bandwidthHz: 200_000 };

const OMNI_SENSOR: Omit<Station, 'xM' | 'yM'> = {
  antennaHeightM: 3,
  antenna: { kind: 'omni', gainDbi: 0 },
  noiseFigureDb: 8,
  snrReqDb: 10,
};
const DIRECTIONAL_SENSOR: Omit<Station, 'xM' | 'yM'> = {
  antennaHeightM: 3,
  antenna: { kind: 'directional', gainDbi: 10, beamwidthDeg: 30, frontToBackDb: 20 },
  azimuthDeg: 250,
  noiseFigureDb: 6,
  snrReqDb: 8,
};

/** The reference: an independent computeLink call (no shared workspace) for one cell. */
function directSnrDb(terrain: Terrain, request: CoverageRequest, col: number, row: number): number {
  const tx: Station = {
    xM: cellCenterM(col, terrain.cellSizeM),
    yM: cellCenterM(row, terrain.cellSizeM),
    antennaHeightM: request.antennaHeightM,
    antenna: { kind: 'omni', gainDbi: request.antennaGainDbi },
    txPowerDbm: request.txPowerDbm,
  };
  return computeLink(tx, request.rx, request.freqMhz, terrain, {
    bandwidthHz: request.bandwidthHz,
    vegetation: VEGETATION,
    shadowingEnabled: request.shadowingEnabled,
    miscLossDb: request.miscLossDb,
  }).snrDb;
}

function directCoverage(terrain: Terrain, request: CoverageRequest): Float32Array {
  const snrDb = new Float32Array(terrain.widthCells * terrain.heightCells);
  for (let row = 0; row < terrain.heightCells; row += 1) {
    for (let col = 0; col < terrain.widthCells; col += 1) {
      snrDb[row * terrain.widthCells + col] = directSnrDb(terrain, request, col, row);
    }
  }
  return snrDb;
}

/** Bit-for-bit comparison of two float rasters (NaN-safe, distinguishes -0). */
function countBitDifferences(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return Math.max(a.length, b.length);
  const bitsA = new Uint32Array(a.buffer, a.byteOffset, a.length);
  const bitsB = new Uint32Array(b.buffer, b.byteOffset, b.length);
  let differences = 0;
  for (let i = 0; i < bitsA.length; i += 1) if (bitsA[i] !== bitsB[i]) differences += 1;
  return differences;
}

const instantEnv = {
  nowMs: () => 0,
  yieldToEventLoop: () => Promise.resolve(),
  sliceBudgetMs: 12,
  postIntervalMs: 0,
};

/** Run all progressive passes of a coverage job with a backend, without a handler. */
async function progressiveCoverage(
  terrain: Terrain,
  request: CoverageRequest,
  backend: CoverageBackend,
): Promise<{ snrDb: Float32Array; cellsComputed: number }> {
  const snrDb = new Float32Array(terrain.widthCells * terrain.heightCells).fill(Number.NaN);
  const outcome = await runProgressive(
    {
      passes: latticePasses(terrain.widthCells, terrain.heightCells),
      computeRow: (pass, latticeRow) =>
        backend.computeRows(
          terrain,
          VEGETATION,
          request,
          { stride: pass.stride, skipStride: pass.skipStride, rowStart: latticeRow, rowCount: 1 },
          snrDb,
        ),
      postRows: () => {},
      isCancelled: () => false,
      isSuperseded: () => false,
    },
    instantEnv,
  );
  return { snrDb, cellsComputed: outcome.cellsComputed };
}

describe('coverage on a small terrain', () => {
  // 45 x 34 cells: not a multiple of the strides; has forest patches and hills.
  const terrain = rollingTerrain(45, 34);

  const requests: Array<{ name: string; request: CoverageRequest }> = [
    {
      name: 'omni sensor, VHF profile',
      request: {
        rx: { ...OMNI_SENSOR, xM: cellCenterM(12), yM: cellCenterM(20) },
        ...KESTREL,
        shadowingEnabled: false,
        miscLossDb: 0,
      },
    },
    {
      name: 'directional sensor off the cell centre, UHF profile, shadowing and misc loss',
      request: {
        rx: { ...DIRECTIONAL_SENSOR, xM: 901.5, yM: 333.25 },
        ...MAGPIE,
        shadowingEnabled: true,
        miscLossDb: 2.5,
      },
    },
  ];

  for (const { name, request } of requests) {
    it(`the complete progressive result equals a direct computeLink loop bit for bit: ${name}`, async () => {
      const expected = directCoverage(terrain, request);
      const { snrDb, cellsComputed } = await progressiveCoverage(terrain, request, new CpuCoverageBackend());
      expect(cellsComputed).toBe(45 * 34);
      expect(countBitDifferences(snrDb, expected)).toBe(0);
      expect(expected.every((value) => Number.isFinite(value))).toBe(true);
    });
  }

  it('computeCoverage (one full-resolution pass) gives the same raster', async () => {
    const request = requests[1].request;
    const snrDb = await computeCoverage(terrain, VEGETATION, request);
    expect(countBitDifferences(snrDb, directCoverage(terrain, request))).toBe(0);
  });

  it('a pass touches only its own lattice cells', () => {
    const request = requests[0].request;
    const backend = new CpuCoverageBackend();
    const snrDb = new Float32Array(45 * 34).fill(Number.NaN);
    const [, middle] = latticePasses(45, 34);
    const computed = backend.computeRows(
      terrain,
      VEGETATION,
      request,
      { stride: middle.stride, skipStride: middle.skipStride, rowStart: 0, rowCount: middle.rows },
      snrDb,
    );
    expect(computed).toBe(middle.newCellCount);
    for (let row = 0; row < 34; row += 1) {
      for (let col = 0; col < 45; col += 1) {
        const onLattice = row % 2 === 0 && col % 2 === 0;
        const onCoarserLattice = row % 4 === 0 && col % 4 === 0;
        expect(Number.isNaN(snrDb[row * 45 + col])).toBe(!(onLattice && !onCoarserLattice));
      }
    }
  });

  it('the shadowing flag, the misc loss and the receiver antenna reach the link budget', async () => {
    const base = requests[0].request;
    const plain = await computeCoverage(terrain, VEGETATION, base);
    const withMisc = await computeCoverage(terrain, VEGETATION, { ...base, miscLossDb: 7 });
    const withShadowing = await computeCoverage(terrain, VEGETATION, { ...base, shadowingEnabled: true });
    const withGain = await computeCoverage(terrain, VEGETATION, {
      ...base,
      rx: { ...base.rx, antenna: { kind: 'omni', gainDbi: 6 } },
    });
    const index = 5 * 45 + 30;
    expect(withMisc[index]).toBeCloseTo(plain[index] - 7, 4);
    expect(withGain[index]).toBeCloseTo(plain[index] + 6, 4);
    expect(countBitDifferences(withShadowing, plain)).toBeGreaterThan(45 * 34 * 0.9);
  });

  it('medianSnrLattice undoes the shadowing term on the cells of the lattice', async () => {
    for (const { request } of requests) {
      const shadowed = await computeCoverage(terrain, VEGETATION, { ...request, shadowingEnabled: true });
      const plain = await computeCoverage(terrain, VEGETATION, { ...request, shadowingEnabled: false });

      // Full resolution: every cell matches the shadowing-free raster (float32 rounding only).
      const median = medianSnrLattice(shadowed, terrain, { ...request, shadowingEnabled: true }, 1);
      let worstDb = 0;
      let changedCells = 0;
      for (let i = 0; i < plain.length; i += 1) {
        worstDb = Math.max(worstDb, Math.abs(median[i] - plain[i]));
        if (Math.abs(shadowed[i] - plain[i]) > 0.5) changedCells += 1;
      }
      expect(worstDb).toBeLessThan(1e-3);
      // ... and shadowing really had moved most cells by more than that.
      expect(changedCells).toBeGreaterThan(plain.length * 0.8);

      // Stride 4: only the lattice cells are written, the rest of the output is left alone.
      const out = new Float32Array(plain.length).fill(Number.NaN);
      medianSnrLattice(shadowed, terrain, { ...request, shadowingEnabled: true }, 4, out);
      for (let row = 0; row < 34; row += 1) {
        for (let col = 0; col < 45; col += 1) {
          const value = out[row * 45 + col];
          if (row % 4 === 0 && col % 4 === 0) expect(value).toBeCloseTo(plain[row * 45 + col], 3);
          else expect(Number.isNaN(value)).toBe(true);
        }
      }
    }
  });

  it('builds the transmitter and the link options from the request', () => {
    const request = requests[1].request;
    expect(coverageTxStation(request, 10, 20)).toEqual({
      xM: 10,
      yM: 20,
      antennaHeightM: 8,
      antenna: { kind: 'omni', gainDbi: 3 },
      txPowerDbm: 43,
    });
    expect(coverageLinkOptions(request, VEGETATION)).toEqual({
      bandwidthHz: 200_000,
      vegetation: VEGETATION,
      shadowingEnabled: true,
      miscLossDb: 2.5,
    });
  });

  it('an asynchronous backend can replace the CPU one behind the interface', async () => {
    const cpu = new CpuCoverageBackend();
    const asyncBackend: CoverageBackend = {
      name: 'async-test',
      computeRows: (t, vegetation, request, rows, outSnrDb) =>
        new Promise<number>((resolve) => {
          setTimeout(() => resolve(cpu.computeRows(t, vegetation, request, rows, outSnrDb)), 0);
        }),
    };
    const request = requests[0].request;
    const { snrDb, cellsComputed } = await progressiveCoverage(terrain, request, asyncBackend);
    expect(cellsComputed).toBe(45 * 34);
    expect(countBitDifferences(snrDb, directCoverage(terrain, request))).toBe(0);
  });
});

describe('coverage on the generated 512 x 512 terrain', () => {
  it(
    'a full job through the handler starts with the 128 x 128 coarse map and equals computeLink on sampled cells',
    async () => {
      const terrain = generateTerrain(1337);
      const widthCells = terrain.widthCells;
      const heightCells = terrain.heightCells;
      const request: CoverageRequest = {
        rx: { ...DIRECTIONAL_SENSOR, xM: 9435, yM: 11_025, azimuthDeg: 315 },
        ...MAGPIE,
        shadowingEnabled: true,
        miscLossDb: 1,
      };

      const messages: WorkerToMain[] = [];
      const handler = createSimHandler((message) => messages.push(message), {
        yieldToEventLoop: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
      });
      handler.handle({
        type: 'init',
        initId: 1,
        seed: terrain.seed,
        widthCells,
        heightCells,
        cellSizeM: terrain.cellSizeM,
        minElevationM: terrain.minElevationM,
        maxElevationM: terrain.maxElevationM,
        elevationM: terrain.elevationM.slice(),
        landCover: terrain.landCover.slice(),
        vegetation: VEGETATION,
      });
      handler.handle({ type: 'coverage', jobId: 7, request });
      await handler.idle();

      expect(messages.filter((message) => message.type === 'error')).toEqual([]);
      const rows = messages.filter((message): message is RowsMessage => message.type === 'rows');
      const coarse = rows[0];
      expect(coarse.kind).toBe('coverage');
      expect([coarse.stride, coarse.cols, coarse.rowStart, coarse.rowCount]).toEqual([4, 128, 0, 128]);
      expect(coarse.data.length).toBe(128 * 128);
      expect(rows.filter((message) => message.stride === 4).length).toBe(1);
      expect(rows.map((message) => message.stride)).toEqual(
        rows.map((message) => message.stride).sort((a, b) => b - a),
      );
      const last = messages[messages.length - 1];
      expect(last.type === 'done' && last.cellsComputed).toBe(widthCells * heightCells);

      const snrDb = new Float32Array(widthCells * heightCells).fill(Number.NaN);
      for (const message of rows) {
        if (message.kind !== 'coverage') continue;
        paintLatticeRows(
          snrDb,
          widthCells,
          heightCells,
          message.stride,
          message.rowStart,
          message.rowCount,
          message.cols,
          message.data,
        );
      }

      const random = mulberry32(20_261_127);
      let mismatchCount = 0;
      for (let i = 0; i < 1500; i += 1) {
        const col = Math.floor(random() * widthCells);
        const row = Math.floor(random() * heightCells);
        const expected = Math.fround(directSnrDb(terrain, request, col, row));
        if (!Object.is(snrDb[row * widthCells + col], expected)) mismatchCount += 1;
      }
      expect(mismatchCount).toBe(0);
      // The coarse message is the stride-4 sub-lattice of the final raster.
      for (let i = 0; i < 300; i += 1) {
        const c = Math.floor(random() * 128);
        const r = Math.floor(random() * 128);
        expect(Object.is(coarse.data[r * 128 + c], snrDb[r * 4 * widthCells + c * 4])).toBe(true);
      }
    },
    30_000,
  );
});
