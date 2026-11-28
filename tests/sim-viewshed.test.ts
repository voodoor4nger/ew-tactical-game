import { describe, expect, it } from 'vitest';
import type { Terrain } from '../src/data/types';
import { computeLink } from '../src/rf/linkBudget';
import type { ViewshedRequest } from '../src/sim/messages';
import { latticePasses } from '../src/sim/progressive';
import { computeViewshed, computeViewshedRows, hasGeometricLos } from '../src/sim/viewshed';
import { generateTerrain } from '../src/terrain/generate';
import { sampleElevationM } from '../src/terrain/sample';
import {
  cellCenterM,
  flatTerrain,
  mulberry32,
  rollingTerrain,
  rxStation,
  specVegetationTable,
  txStation,
  withRidges,
} from './helpers/syntheticTerrain';

const VEGETATION = specVegetationTable();

/** Geometric LOS of the link budget for a target of the given height at a cell centre. */
function linkBudgetLos(terrain: Terrain, request: ViewshedRequest, col: number, row: number): boolean {
  const target = txStation(cellCenterM(col, terrain.cellSizeM), cellCenterM(row, terrain.cellSizeM), request.targetHeightM);
  const observer = rxStation(request.observerXM, request.observerYM, request.observerAntennaHeightM);
  return computeLink(target, observer, 100, terrain, {
    bandwidthHz: 25_000,
    vegetation: VEGETATION,
    shadowingEnabled: false,
  }).geometricLos;
}

/** Centre of the highest cell at least `marginCells` from every edge. */
function highGroundM(terrain: Terrain, marginCells: number): { xM: number; yM: number } {
  let bestElevationM = -Infinity;
  let bestCol = 0;
  let bestRow = 0;
  for (let row = marginCells; row < terrain.heightCells - marginCells; row += 1) {
    for (let col = marginCells; col < terrain.widthCells - marginCells; col += 1) {
      const elevationM = terrain.elevationM[row * terrain.widthCells + col];
      if (elevationM > bestElevationM) {
        bestElevationM = elevationM;
        bestCol = col;
        bestRow = row;
      }
    }
  }
  return { xM: cellCenterM(bestCol, terrain.cellSizeM), yM: cellCenterM(bestRow, terrain.cellSizeM) };
}

describe('viewshed on synthetic terrain', () => {
  it('sees every cell of a flat plain', () => {
    const terrain = flatTerrain(60, 40, 100);
    const visible = computeViewshed(terrain, {
      observerXM: cellCenterM(10),
      observerYM: cellCenterM(20),
      observerAntennaHeightM: 3,
      targetHeightM: 2,
    });
    expect(visible.length).toBe(60 * 40);
    expect(Array.from(visible).every((value) => value === 1)).toBe(true);
  });

  it('a ridge hides low targets behind it, but not tall ones', () => {
    const terrain = withRidges(flatTerrain(120, 9, 100), [{ col: 60, heightM: 50, halfWidthCells: 4 }]);
    const request: ViewshedRequest = {
      observerXM: cellCenterM(10),
      observerYM: cellCenterM(4),
      observerAntennaHeightM: 3,
      targetHeightM: 2,
    };
    const visible = computeViewshed(terrain, request);
    const at = (raster: Uint8Array, col: number, row: number): number => raster[row * terrain.widthCells + col];
    expect(at(visible, 30, 4)).toBe(1); // in front of the ridge
    expect(at(visible, 60, 4)).toBe(1); // the crest itself
    expect(at(visible, 80, 4)).toBe(0); // in the shadow
    expect(at(visible, 110, 4)).toBe(0);

    // The ray from 103 m over the 150 m crest (50 cells on) is at 197 m at column 110.
    const tall = computeViewshed(terrain, { ...request, targetHeightM: 120 });
    expect(at(tall, 110, 4)).toBe(1);
    const short = computeViewshed(terrain, { ...request, targetHeightM: 80 });
    expect(at(short, 110, 4)).toBe(0);
  });

  it('sees less from a lower mast', () => {
    const terrain = rollingTerrain(96, 96);
    const base = { observerXM: cellCenterM(40), observerYM: cellCenterM(50), targetHeightM: 2 };
    const count = (raster: Uint8Array): number => raster.reduce((sum, value) => sum + value, 0);
    const low = computeViewshed(terrain, { ...base, observerAntennaHeightM: 2 });
    const high = computeViewshed(terrain, { ...base, observerAntennaHeightM: 40 });
    expect(count(high)).toBeGreaterThan(count(low));
    expect(count(low)).toBeGreaterThan(0);
    expect(count(high)).toBeLessThan(96 * 96);
  });

  it('treats the observer cell and its neighbours as visible (no interior samples)', () => {
    const terrain = rollingTerrain(32, 32);
    const request: ViewshedRequest = {
      observerXM: cellCenterM(16),
      observerYM: cellCenterM(16),
      observerAntennaHeightM: 0,
      targetHeightM: 0,
    };
    const visible = computeViewshed(terrain, request);
    expect(visible[16 * 32 + 16]).toBe(1);
    expect(visible[16 * 32 + 17]).toBe(1);
    expect(visible[15 * 32 + 16]).toBe(1);
  });
});

describe('viewshed against the link budget', () => {
  const terrain = generateTerrain(1337);
  const summit = highGroundM(terrain, 64);

  const cases: Array<{ name: string; request: ViewshedRequest }> = [
    {
      name: 'sensor on high ground, 2 m target',
      request: { observerXM: summit.xM, observerYM: summit.yM, observerAntennaHeightM: 3, targetHeightM: 2 },
    },
    {
      name: 'sensor off the cell centre in the middle of the map, 2 m target',
      request: { observerXM: 7711.3, observerYM: 6402.9, observerAntennaHeightM: 3, targetHeightM: 2 },
    },
    {
      name: 'sensor near the map corner, 30 m target',
      request: { observerXM: 215, observerYM: 14_990, observerAntennaHeightM: 10, targetHeightM: 30 },
    },
  ];

  for (const { name, request } of cases) {
    it(`agrees with computeLink(...).geometricLos on 1500 random cells: ${name}`, () => {
      // 60 random rows, 25 random cells in each.
      const visible = new Uint8Array(terrain.widthCells * terrain.heightCells);
      const random = mulberry32(0xc0ffee);
      let visibleCount = 0;
      let mismatchCount = 0;
      for (let i = 0; i < 60; i += 1) {
        const row = Math.floor(random() * terrain.heightCells);
        computeViewshedRows(terrain, request, { stride: 1, skipStride: 0, rowStart: row, rowCount: 1 }, visible);
        for (let j = 0; j < 25; j += 1) {
          const col = Math.floor(random() * terrain.widthCells);
          const fromViewshed = visible[row * terrain.widthCells + col] === 1;
          if (fromViewshed) visibleCount += 1;
          if (fromViewshed !== linkBudgetLos(terrain, request, col, row)) mismatchCount += 1;
        }
      }
      expect(mismatchCount).toBe(0);
      // The sample must exercise both outcomes to mean anything.
      expect(visibleCount).toBeGreaterThan(30);
      expect(visibleCount).toBeLessThan(1470);
    });
  }

  it('the three progressive passes together equal the direct full-resolution result', () => {
    const request = cases[0].request;
    const direct = computeViewshed(terrain, request);
    const progressive = new Uint8Array(direct.length).fill(255);
    let cellsComputed = 0;
    for (const pass of latticePasses(terrain.widthCells, terrain.heightCells)) {
      for (let latticeRow = 0; latticeRow < pass.rows; latticeRow += 1) {
        cellsComputed += computeViewshedRows(
          terrain,
          request,
          { stride: pass.stride, skipStride: pass.skipStride, rowStart: latticeRow, rowCount: 1 },
          progressive,
        );
      }
    }
    expect(cellsComputed).toBe(terrain.widthCells * terrain.heightCells);
    expect(progressive).toEqual(direct);
  });

  it('hasGeometricLos takes the observer antenna elevation above datum', () => {
    const request = cases[0].request;
    const observerAntennaElevM =
      sampleElevationM(terrain, request.observerXM, request.observerYM) + request.observerAntennaHeightM;
    const random = mulberry32(7);
    for (let i = 0; i < 200; i += 1) {
      const col = Math.floor(random() * terrain.widthCells);
      const row = Math.floor(random() * terrain.heightCells);
      const los = hasGeometricLos(
        terrain,
        cellCenterM(col),
        cellCenterM(row),
        request.targetHeightM,
        request.observerXM,
        request.observerYM,
        observerAntennaElevM,
      );
      expect(los).toBe(linkBudgetLos(terrain, request, col, row));
    }
  });
});
