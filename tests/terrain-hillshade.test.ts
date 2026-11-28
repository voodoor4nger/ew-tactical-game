import { describe, expect, it } from 'vitest';
import type { Terrain } from '../src/data/types';
import { generateTerrain } from '../src/terrain/generate';
import {
  DEFAULT_SUN_ALTITUDE_DEG,
  DEFAULT_SUN_AZIMUTH_DEG,
  DEFAULT_VERTICAL_EXAGGERATION,
  computeHillshade,
  padRasterByExtrapolation,
} from '../src/terrain/hillshade';
import { computeSlopeDeg } from '../src/terrain/landcover';

const CELL_M = 30;

/** Terrain from a per-cell elevation function; land cover is irrelevant for shading. */
function terrainFrom(
  widthCells: number,
  heightCells: number,
  elevationAtM: (col: number, row: number) => number,
  cellSizeM: number = CELL_M,
): Terrain {
  const elevationM = new Float32Array(widthCells * heightCells);
  let minElevationM = Infinity;
  let maxElevationM = -Infinity;
  for (let row = 0; row < heightCells; row += 1) {
    for (let col = 0; col < widthCells; col += 1) {
      const index = row * widthCells + col;
      elevationM[index] = elevationAtM(col, row);
      minElevationM = Math.min(minElevationM, elevationM[index]);
      maxElevationM = Math.max(maxElevationM, elevationM[index]);
    }
  }
  return {
    seed: 0,
    widthCells,
    heightCells,
    cellSizeM,
    elevationM,
    landCover: new Uint8Array(widthCells * heightCells),
    minElevationM,
    maxElevationM,
  };
}

/** Plane rising `riseEastM` per cell towards the east and `riseSouthM` per cell towards the south. */
function plane(riseEastM: number, riseSouthM: number, sizeCells = 24): Terrain {
  return terrainFrom(sizeCells, sizeCells, (col, row) => 1000 + riseEastM * col + riseSouthM * row);
}

function expectUniform(shade: Uint8Array): number {
  for (let i = 1; i < shade.length; i += 1) expect(shade[i]).toBe(shade[0]);
  return shade[0];
}

/** The Lambertian hillshade of a plane with the given gradients, by the textbook formula. */
function expectedShade(
  gradientEast: number,
  gradientSouth: number,
  sunAzimuthDeg: number,
  sunAltitudeDeg: number,
  verticalExaggeration: number,
): number {
  const azimuthRad = (sunAzimuthDeg * Math.PI) / 180;
  const altitudeRad = (sunAltitudeDeg * Math.PI) / 180;
  const slopeX = gradientEast * verticalExaggeration;
  const slopeY = gradientSouth * verticalExaggeration;
  const lambert =
    (Math.sin(altitudeRad) -
      slopeX * Math.sin(azimuthRad) * Math.cos(altitudeRad) +
      slopeY * Math.cos(azimuthRad) * Math.cos(altitudeRad)) /
    Math.sqrt(1 + slopeX * slopeX + slopeY * slopeY);
  return Math.max(0, Math.round(255 * lambert));
}

describe('computeHillshade', () => {
  it('has the documented defaults', () => {
    expect(DEFAULT_SUN_AZIMUTH_DEG).toBe(315);
    expect(DEFAULT_SUN_ALTITUDE_DEG).toBe(45);
    expect(DEFAULT_VERTICAL_EXAGGERATION).toBeGreaterThanOrEqual(1);
  });

  it('returns one byte per cell, row-major', () => {
    const terrain = terrainFrom(7, 5, (col, row) => col * row);
    const shade = computeHillshade(terrain);
    expect(shade).toBeInstanceOf(Uint8Array);
    expect(shade.length).toBe(35);
  });

  it('shades flat terrain uniformly with 255 * sin(sun altitude)', () => {
    const flat = terrainFrom(16, 12, () => 321);
    const flatShade = (sunAltitudeDeg: number): number => Math.round(255 * Math.sin((sunAltitudeDeg * Math.PI) / 180));
    expect(expectUniform(computeHillshade(flat))).toBe(180);
    expect(expectUniform(computeHillshade(flat))).toBe(flatShade(45));
    expect(expectUniform(computeHillshade(flat, { sunAltitudeDeg: 30 }))).toBe(flatShade(30));
    expect(expectUniform(computeHillshade(flat, { sunAltitudeDeg: 60 }))).toBe(221);
    expect(expectUniform(computeHillshade(flat, { sunAltitudeDeg: 90 }))).toBe(255);
    expect(expectUniform(computeHillshade(flat, { sunAzimuthDeg: 135, verticalExaggeration: 7 }))).toBe(180);
  });

  it('lights slopes that face the default north-west sun and darkens those facing away', () => {
    const flatShade = expectUniform(computeHillshade(plane(0, 0)));
    // Rising to the south-east means the surface faces north-west (up-left on screen).
    const facingSun = expectUniform(computeHillshade(plane(3, 3)));
    const facingAway = expectUniform(computeHillshade(plane(-3, -3)));
    expect(facingSun).toBeGreaterThan(flatShade + 20);
    expect(facingAway).toBeLessThan(flatShade - 20);
    // Slopes facing north-east and south-west are side-lit: between the two.
    const sideLit = expectUniform(computeHillshade(plane(-3, 3)));
    expect(sideLit).toBeLessThan(facingSun);
    expect(sideLit).toBeGreaterThan(facingAway);
  });

  it('follows the sun azimuth: bearings are clockwise from north, row 0 is north', () => {
    const westFacing = plane(3, 0); // rises to the east, so it faces west
    const eastFacing = plane(-3, 0);
    const northFacing = plane(0, 3); // rises to the south, so it faces north
    const southFacing = plane(0, -3);
    const shade = (terrain: Terrain, sunAzimuthDeg: number): number =>
      expectUniform(computeHillshade(terrain, { sunAzimuthDeg }));

    expect(shade(westFacing, 270)).toBeGreaterThan(shade(eastFacing, 270));
    expect(shade(eastFacing, 90)).toBeGreaterThan(shade(westFacing, 90));
    expect(shade(northFacing, 0)).toBeGreaterThan(shade(southFacing, 0));
    expect(shade(southFacing, 180)).toBeGreaterThan(shade(northFacing, 180));
    // Symmetry: a mirrored slope under a mirrored sun gets the same shade.
    expect(shade(westFacing, 270)).toBe(shade(eastFacing, 90));
    expect(shade(northFacing, 0)).toBe(shade(southFacing, 180));
    expect(shade(westFacing, 270)).toBe(shade(northFacing, 0));
    // Azimuth 360 is the same direction as 0.
    expect(shade(northFacing, 360)).toBe(shade(northFacing, 0));
  });

  it('matches the Lambertian formula on planes, right up to the map edge', () => {
    const cases: Array<[number, number, number, number, number]> = [
      // rise east (m/cell), rise south (m/cell), azimuth, altitude, exaggeration
      [3, 0, 315, 45, 1],
      [0, 6, 315, 45, 1],
      [3, 3, 315, 45, 2],
      [-6, 3, 200, 30, 1.5],
      [1.5, -4.5, 45, 60, 3],
      [9, 9, 135, 20, 1],
    ];
    for (const [riseEastM, riseSouthM, sunAzimuthDeg, sunAltitudeDeg, verticalExaggeration] of cases) {
      const shade = computeHillshade(plane(riseEastM, riseSouthM), {
        sunAzimuthDeg,
        sunAltitudeDeg,
        verticalExaggeration,
      });
      const expected = expectedShade(
        riseEastM / CELL_M,
        riseSouthM / CELL_M,
        sunAzimuthDeg,
        sunAltitudeDeg,
        verticalExaggeration,
      );
      // Every cell, border cells included, has the plane's exact shade.
      expect(expectUniform(shade)).toBe(expected);
    }
  });

  it('clamps self-shadowed slopes to 0 and never exceeds 255', () => {
    // 45 deg slope facing away from a sun 20 deg above the horizon.
    const steepAway = computeHillshade(plane(-30, -30), { sunAltitudeDeg: 20 });
    expect(expectUniform(steepAway)).toBe(0);
    // A slope exactly perpendicular to the sun's rays is fully lit.
    const perpendicular = terrainFrom(12, 12, (col) => 30 * col);
    expect(expectUniform(computeHillshade(perpendicular, { sunAzimuthDeg: 270, verticalExaggeration: 1 }))).toBe(255);
  });

  it('gains contrast with vertical exaggeration and loses all of it at zero', () => {
    const lit = plane(3, 3);
    const shaded = plane(-3, -3);
    const contrast = (verticalExaggeration: number): number =>
      computeHillshade(lit, { verticalExaggeration })[0] - computeHillshade(shaded, { verticalExaggeration })[0];
    expect(contrast(0)).toBe(0);
    expect(contrast(1)).toBeGreaterThan(0);
    expect(contrast(2)).toBeGreaterThan(contrast(1));
    expect(contrast(4)).toBeGreaterThan(contrast(2));
    expect(computeHillshade(lit, { verticalExaggeration: 0 })[0]).toBe(180);
  });

  it('uses the cell size: the same rise over wider cells is a gentler slope', () => {
    const narrow = terrainFrom(8, 8, (col) => 5 * col, 10);
    const wide = terrainFrom(8, 8, (col) => 5 * col, 100);
    const shadeNarrow = expectUniform(computeHillshade(narrow));
    const shadeWide = expectUniform(computeHillshade(wide));
    expect(shadeNarrow).toBeGreaterThan(shadeWide);
    expect(shadeWide).toBeGreaterThan(180);
  });

  it('shades a ridge: lit on the sunward flank, dark on the far flank, flat value beside it', () => {
    // A north-south ridge, 200 m high, 20 cells wide at its foot.
    const ridge = terrainFrom(64, 16, (col) => Math.max(0, 200 - 20 * Math.abs(col - 32)));
    const shade = computeHillshade(ridge);
    const at = (col: number): number => shade[8 * 64 + col];
    expect(at(5)).toBe(180);
    expect(at(60)).toBe(180);
    expect(at(27)).toBeGreaterThan(180); // west flank faces the north-west sun
    expect(at(37)).toBeLessThan(100); // east flank is in shade
  });

  it('handles degenerate rasters', () => {
    expect(computeHillshade(terrainFrom(1, 1, () => 5))).toEqual(new Uint8Array([180]));
    expect(Array.from(computeHillshade(terrainFrom(1, 4, (_col, row) => row * 30)))).toHaveLength(4);
    expect(Array.from(computeHillshade(terrainFrom(4, 1, (col) => col * 30)))).toHaveLength(4);
    const empty: Terrain = { ...terrainFrom(1, 1, () => 0), widthCells: 0, heightCells: 0, elevationM: new Float32Array(0) };
    expect(computeHillshade(empty).length).toBe(0);
  });

  it('gives readable relief on generated terrain with the default settings', () => {
    const terrain = generateTerrain(1337, { widthCells: 128, heightCells: 128, cellSizeM: 120 });
    const shade = computeHillshade(terrain);
    const histogram = new Array<number>(256).fill(0);
    for (const value of shade) histogram[value] += 1;
    let brighter = 0;
    let darker = 0;
    for (let value = 0; value < 256; value += 1) {
      if (value >= 200) brighter += histogram[value];
      if (value <= 150) darker += histogram[value];
    }
    // Plenty of clearly lit and clearly shaded slopes, and little pure black or white.
    expect(brighter / shade.length).toBeGreaterThan(0.1);
    expect(darker / shade.length).toBeGreaterThan(0.1);
    expect(histogram[0] / shade.length).toBeLessThan(0.05);
    expect(histogram[255] / shade.length).toBeLessThan(0.05);
    // Water is flat, so it gets exactly the flat shade.
    for (let i = 0; i < shade.length; i += 1) {
      if (terrain.landCover[i] === 3 && isInteriorWater(terrain, i)) expect(shade[i]).toBe(180);
    }
  });

  it('is deterministic and does not modify the terrain', () => {
    const terrain = generateTerrain(7, { widthCells: 64, heightCells: 64 });
    const before = terrain.elevationM.slice();
    const first = computeHillshade(terrain);
    const second = computeHillshade(terrain);
    expect(second).toEqual(first);
    expect(terrain.elevationM).toEqual(before);
  });

  it('shades the default 512 x 512 map in well under 50 ms', () => {
    const terrain = generateTerrain(1337);
    let bestMs = Infinity;
    for (let run = 0; run < 5; run += 1) {
      const startMs = performance.now();
      computeHillshade(terrain);
      bestMs = Math.min(bestMs, performance.now() - startMs);
    }
    expect(bestMs).toBeLessThan(50);
  });
});

/** True when the cell and its eight neighbours are all water (so its 3 x 3 stencil is flat). */
function isInteriorWater(terrain: Terrain, index: number): boolean {
  const { widthCells, heightCells, landCover } = terrain;
  const col = index % widthCells;
  const row = Math.floor(index / widthCells);
  if (col === 0 || row === 0 || col === widthCells - 1 || row === heightCells - 1) return false;
  for (let dRow = -1; dRow <= 1; dRow += 1) {
    for (let dCol = -1; dCol <= 1; dCol += 1) {
      if (landCover[(row + dRow) * widthCells + col + dCol] !== 3) return false;
    }
  }
  return true;
}

describe('padRasterByExtrapolation', () => {
  it('adds a one-cell border that continues a plane exactly', () => {
    const widthCells = 4;
    const heightCells = 3;
    const values = new Float32Array(widthCells * heightCells);
    for (let row = 0; row < heightCells; row += 1) {
      for (let col = 0; col < widthCells; col += 1) values[row * widthCells + col] = 10 + 2 * col - 5 * row;
    }
    const padded = padRasterByExtrapolation(values, widthCells, heightCells);
    expect(padded.length).toBe((widthCells + 2) * (heightCells + 2));
    for (let row = -1; row <= heightCells; row += 1) {
      for (let col = -1; col <= widthCells; col += 1) {
        expect(padded[(row + 1) * (widthCells + 2) + col + 1]).toBe(10 + 2 * col - 5 * row);
      }
    }
  });

  it('replicates the edge where the raster is a single cell wide or high', () => {
    const column = padRasterByExtrapolation(new Float32Array([1, 2, 4]), 1, 3);
    // 3 x 5 padded raster: every row repeats its single value.
    expect(Array.from(column)).toEqual([0, 0, 0, 1, 1, 1, 2, 2, 2, 4, 4, 4, 6, 6, 6]);
    const single = padRasterByExtrapolation(new Float32Array([7]), 1, 1);
    expect(Array.from(single)).toEqual(new Array<number>(9).fill(7));
  });
});

describe('computeSlopeDeg', () => {
  it('is zero on flat ground', () => {
    const slope = computeSlopeDeg(new Float32Array(30).fill(250), 6, 5, CELL_M);
    expect(slope).toBeInstanceOf(Float32Array);
    expect(slope.length).toBe(30);
    for (const value of slope) expect(value).toBe(0);
  });

  it('gives the exact slope of a plane in every cell, whatever its aspect', () => {
    const cases: Array<[number, number]> = [
      [30, 0], // 45 deg
      [0, 30],
      [-30, 0],
      [3, 0], // atan(0.1)
      [3, 4], // gradient magnitude 5 / 30
      [-12, 5],
    ];
    for (const [riseEastM, riseSouthM] of cases) {
      const terrain = plane(riseEastM, riseSouthM, 12);
      const slope = computeSlopeDeg(terrain.elevationM, 12, 12, CELL_M);
      const expectedDeg = (Math.atan(Math.hypot(riseEastM, riseSouthM) / CELL_M) * 180) / Math.PI;
      for (const value of slope) expect(value).toBeCloseTo(expectedDeg, 3);
    }
    const fortyFive = computeSlopeDeg(plane(30, 0, 8).elevationM, 8, 8, CELL_M);
    expect(fortyFive[0]).toBeCloseTo(45, 4);
  });

  it('scales with the cell size', () => {
    const elevationM = plane(10, 0, 8).elevationM;
    expect(computeSlopeDeg(elevationM, 8, 8, 10)[20]).toBeCloseTo(45, 4);
    expect(computeSlopeDeg(elevationM, 8, 8, 100)[20]).toBeCloseTo((Math.atan(0.1) * 180) / Math.PI, 4);
  });

  it('finds the steep flanks of a ridge and its flat surroundings', () => {
    const ridge = terrainFrom(64, 8, (col) => Math.max(0, 300 - 30 * Math.abs(col - 32)));
    const slope = computeSlopeDeg(ridge.elevationM, 64, 8, CELL_M);
    expect(slope[4 * 64 + 5]).toBe(0);
    expect(slope[4 * 64 + 27]).toBeCloseTo(45, 4);
    expect(slope[4 * 64 + 37]).toBeCloseTo(45, 4);
    // The crest cell itself sees equal heights on both sides.
    expect(slope[4 * 64 + 32]).toBeCloseTo(0, 4);
  });

  it('rejects a raster whose length does not match its size', () => {
    expect(() => computeSlopeDeg(new Float32Array(10), 4, 4, CELL_M)).toThrow(RangeError);
    expect(() => computeSlopeDeg(new Float32Array(16), 4, 4, 0)).toThrow(RangeError);
    expect(computeSlopeDeg(new Float32Array(0), 0, 0, CELL_M).length).toBe(0);
  });
});
