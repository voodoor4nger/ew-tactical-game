import { describe, expect, it } from 'vitest';
import type { Terrain } from '../src/data/types';
import { sampleElevationM, sampleLandCover, worldToCol } from '../src/terrain/sample';

function tinyTerrain(): Terrain {
  // 2 x 2 cells, 10 m each: elevations 0, 10 / 20, 30
  return {
    seed: 1,
    widthCells: 2,
    heightCells: 2,
    cellSizeM: 10,
    elevationM: new Float32Array([0, 10, 20, 30]),
    landCover: new Uint8Array([0, 1, 2, 3]),
    minElevationM: 0,
    maxElevationM: 30,
  };
}

describe('terrain sampling', () => {
  it('returns the cell value at a cell centre', () => {
    const terrain = tinyTerrain();
    expect(sampleElevationM(terrain, 5, 5)).toBeCloseTo(0, 6);
    expect(sampleElevationM(terrain, 15, 5)).toBeCloseTo(10, 6);
    expect(sampleElevationM(terrain, 5, 15)).toBeCloseTo(20, 6);
    expect(sampleElevationM(terrain, 15, 15)).toBeCloseTo(30, 6);
  });

  it('interpolates bilinearly between cell centres', () => {
    const terrain = tinyTerrain();
    expect(sampleElevationM(terrain, 10, 10)).toBeCloseTo(15, 6);
    expect(sampleElevationM(terrain, 10, 5)).toBeCloseTo(5, 6);
  });

  it('clamps outside the map', () => {
    const terrain = tinyTerrain();
    expect(sampleElevationM(terrain, -100, -100)).toBeCloseTo(0, 6);
    expect(sampleElevationM(terrain, 1000, 1000)).toBeCloseTo(30, 6);
    expect(worldToCol(terrain, -5)).toBe(0);
    expect(worldToCol(terrain, 500)).toBe(1);
  });

  it('samples land cover by nearest cell', () => {
    const terrain = tinyTerrain();
    expect(sampleLandCover(terrain, 1, 1)).toBe(0);
    expect(sampleLandCover(terrain, 19, 1)).toBe(1);
    expect(sampleLandCover(terrain, 1, 19)).toBe(2);
    expect(sampleLandCover(terrain, 19, 19)).toBe(3);
  });
});
