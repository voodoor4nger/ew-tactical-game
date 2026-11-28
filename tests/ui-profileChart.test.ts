/**
 * Milestone 6 pure logic: the scale and geometry calculations of the path profile
 * chart (src/ui/profileGeometry.ts). The canvas drawing itself is checked in the
 * browser, not here.
 */
import { describe, expect, it } from 'vitest';
import { LandCover } from '../src/data/types';
import { deygoutDiffraction } from '../src/rf/diffraction';
import { fresnelRadiusM, minFresnelClearance } from '../src/rf/fresnel';
import { buildPathProfile } from '../src/rf/profile';
import { vegetationAlongProfile, vegetationSampleMask } from '../src/rf/vegetation';
import {
  CHART_INSET_X_PX,
  CHART_MARGIN_LEFT_PX,
  CHART_MARGIN_RIGHT_PX,
  MIN_ELEVATION_SPAN_M,
  axisTicks,
  createChartScale,
  distToXPx,
  elevToYPx,
  fresnelRadiiM,
  layoutProfileChart,
  niceStep,
  profileElevationRangeM,
  profileReadoutAt,
  vegetationRuns,
  verticalExaggeration,
  xPxToDistM,
} from '../src/ui/profileGeometry';
import {
  cellCenterM,
  evenDistancesM,
  flatTerrain,
  manualProfile,
  rxStation,
  specVegetationTable,
  txStation,
  withLandCoverBlock,
  withRidges,
} from './helpers/syntheticTerrain';

const WIDTH_PX = 408;
const HEIGHT_PX = 250;

describe('axis ticks', () => {
  it('niceStep picks 1, 2 or 5 times a power of ten', () => {
    expect(niceStep(0.3, 6)).toBeCloseTo(0.05, 12);
    expect(niceStep(20, 6)).toBe(5);
    expect(niceStep(8.57, 5)).toBe(2);
    expect(niceStep(550, 5)).toBe(200);
    expect(niceStep(22, 5)).toBe(5);
    expect(niceStep(0, 5)).toBe(1);
    expect(niceStep(Number.NaN, 5)).toBe(1);
  });

  it('axisTicks gives clean values inside the range for a 300 m and a 20 km path', () => {
    const short = axisTicks(0, 0.3, 6);
    expect(short.values).toEqual([0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3]);
    expect(short.decimals).toBe(2);
    const long = axisTicks(0, 20, 6);
    expect(long.values).toEqual([0, 5, 10, 15, 20]);
    expect(long.decimals).toBe(0);
    const elevation = axisTicks(187.3, 612.9, 5);
    expect(elevation.values).toEqual([200, 300, 400, 500, 600]);
  });
});

describe('profile quantities', () => {
  it('fresnelRadiiM is fresnelRadiusM per sample: zero at the ends, widest mid-path', () => {
    // 10 km at 1 GHz: r1 at the midpoint is about 27.4 m (spec test value).
    const profile = manualProfile({ distM: evenDistancesM(101, 100), groundElevM: new Array<number>(101).fill(0), txAntennaHeightM: 50, rxAntennaHeightM: 50 });
    const radiiM = fresnelRadiiM(profile, 1000);
    expect(radiiM[0]).toBe(0);
    expect(radiiM[100]).toBe(0);
    expect(radiiM[50]).toBeCloseTo(27.39, 1);
    expect(radiiM[50]).toBe(fresnelRadiusM(5, 5, 1));
    expect(Math.max(...radiiM)).toBe(radiiM[50]);
    expect(radiiM[20]).toBe(fresnelRadiusM(2, 8, 1));
    expect(radiiM[20]).toBeCloseTo(radiiM[80], 9);
  });

  it('the elevation range covers terrain, canopy, the ray and the upper Fresnel edge, with a minimum span', () => {
    // A 300 m link over flat ground at 100 m with 2 m and 3 m masts, at 1300 MHz.
    const short = manualProfile({ distM: evenDistancesM(11, 30), groundElevM: new Array<number>(11).fill(100), txAntennaHeightM: 2, rxAntennaHeightM: 3 });
    const shortRange = profileElevationRangeM(short, fresnelRadiiM(short, 1300), 15);
    expect(shortRange.maxElevM - shortRange.minElevM).toBeGreaterThanOrEqual(MIN_ELEVATION_SPAN_M);
    expect(shortRange.minElevM).toBeLessThan(100);
    expect(shortRange.maxElevM).toBeGreaterThan(103);

    // A 120 m airborne emitter: the ray and its Fresnel zone are far above the terrain.
    const airborne = manualProfile({ distM: evenDistancesM(301, 30), groundElevM: new Array<number>(301).fill(200), txAntennaHeightM: 120, rxAntennaHeightM: 3 });
    const airborneRadiiM = fresnelRadiiM(airborne, 1300);
    const airborneRange = profileElevationRangeM(airborne, airborneRadiiM, 15);
    expect(airborneRange.maxElevM).toBeGreaterThan(320);
    expect(airborneRange.minElevM).toBeLessThan(200);
    for (let i = 0; i < airborne.count; i += 1) expect(airborne.rayElevM[i] + airborneRadiiM[i]).toBeLessThan(airborneRange.maxElevM);

    // A ray far below the terrain: both the 400 m hill and the antennas are inside the range.
    const ground = evenDistancesM(101, 30).map((distM) => 100 + 400 * Math.exp(-(((distM - 1500) / 400) ** 2)));
    const buried = manualProfile({ distM: evenDistancesM(101, 30), groundElevM: ground, txAntennaHeightM: 2, rxAntennaHeightM: 3 });
    const buriedRange = profileElevationRangeM(buried, fresnelRadiiM(buried, 350), 15);
    expect(buriedRange.maxElevM).toBeGreaterThan(500);
    expect(buriedRange.minElevM).toBeLessThan(100);

    // Canopy over woodland raises the top.
    const wooded = manualProfile({
      distM: evenDistancesM(11, 30),
      groundElevM: new Array<number>(11).fill(100),
      txAntennaHeightM: 2,
      rxAntennaHeightM: 3,
      landCover: new Array<number>(11).fill(LandCover.DenseForest),
    });
    const woodedRange = profileElevationRangeM(wooded, new Float64Array(11), 30);
    expect(woodedRange.maxElevM).toBeGreaterThan(130);
  });

  it('profileReadoutAt interpolates ground, ray and clearance and clamps to the path', () => {
    const profile = manualProfile({ distM: [0, 100, 200], groundElevM: [100, 140, 100], txAntennaHeightM: 10, rxAntennaHeightM: 30 });
    const mid = profileReadoutAt(profile, 50, 300);
    expect(mid.distM).toBe(50);
    expect(mid.groundElevM).toBeCloseTo(120, 9);
    expect(mid.rayElevM).toBeCloseTo(115, 9);
    expect(mid.clearanceM).toBeCloseTo(-5, 9);
    expect(mid.r1M).toBeCloseTo(fresnelRadiusM(0.05, 0.15, 0.3), 12);
    expect(mid.fresnelRatio).toBeCloseTo(-5 / mid.r1M, 9);

    const start = profileReadoutAt(profile, -40, 300);
    expect(start).toMatchObject({ distM: 0, groundElevM: 100, rayElevM: 110, clearanceM: 10, r1M: 0 });
    expect(start.fresnelRatio).toBeNaN();
    const end = profileReadoutAt(profile, 999, 300);
    expect(end).toMatchObject({ distM: 200, groundElevM: 100, rayElevM: 130, clearanceM: 30 });
  });

  it('vegetationRuns: the counted stretches add up to the vegetation distances of the link', () => {
    let terrain = flatTerrain(120, 5, 100);
    terrain = withLandCoverBlock(terrain, { col0: 0, col1: 14, row0: 0, row1: 4, landCover: LandCover.DenseForest });
    // The ray climbs 88 m over 3.24 km: it leaves the 15 m canopy about 480 m out.
    terrain = withLandCoverBlock(terrain, { col0: 15, col1: 17, row0: 0, row1: 4, landCover: LandCover.LightWoodland });
    terrain = withLandCoverBlock(terrain, { col0: 40, col1: 49, row0: 0, row1: 4, landCover: LandCover.LightWoodland });
    // The far forest lies under a ray that is well above the canopy there: not counted.
    terrain = withLandCoverBlock(terrain, { col0: 90, col1: 99, row0: 0, row1: 4, landCover: LandCover.DenseForest });
    const table = specVegetationTable();
    const profile = buildPathProfile(txStation(cellCenterM(2), cellCenterM(2), 2), rxStation(cellCenterM(110), cellCenterM(2), 90), terrain);
    const mask = vegetationSampleMask(profile, table.canopyHeightM);
    const runs = vegetationRuns(profile, mask);
    const expected = vegetationAlongProfile(profile, table, 350);

    const length = (landCover: number, counted: boolean): number =>
      runs.filter((run) => run.landCover === landCover && run.counted === counted).reduce((sum, run) => sum + (run.endDistM - run.startDistM), 0);
    expect(expected.denseDistM).toBeGreaterThan(0);
    expect(expected.lightDistM).toBeGreaterThan(0);
    expect(length(LandCover.DenseForest, true)).toBeCloseTo(expected.denseDistM, 6);
    expect(length(LandCover.LightWoodland, true)).toBeCloseTo(expected.lightDistM, 6);
    // The far forest block is a run of its own, drawn but not counted.
    const far = runs[runs.length - 1];
    expect(far).toMatchObject({ landCover: LandCover.DenseForest, counted: false });
    expect(far.startDistM).toBeGreaterThan(2500);
    // The first run starts at the emitter (half a step, clipped to the path).
    expect(runs[0].startDistM).toBe(0);
    // Runs are disjoint and ordered.
    for (let i = 1; i < runs.length; i += 1) expect(runs[i].startDistM).toBeGreaterThanOrEqual(runs[i - 1].endDistM);
  });
});

describe('chart scale and layout', () => {
  it('maps the two ends of the path just inside the plot frame and back', () => {
    const scale = createChartScale(WIDTH_PX, HEIGHT_PX, 8570, 40, 640);
    expect(distToXPx(scale, 0)).toBe(CHART_MARGIN_LEFT_PX + CHART_INSET_X_PX);
    expect(distToXPx(scale, 8570)).toBeCloseTo(WIDTH_PX - CHART_MARGIN_RIGHT_PX - CHART_INSET_X_PX, 9);
    expect(elevToYPx(scale, 640)).toBe(scale.plotTopPx);
    expect(elevToYPx(scale, 40)).toBeCloseTo(scale.plotTopPx + scale.plotHeightPx, 9);
    // Higher ground is further up the canvas.
    expect(elevToYPx(scale, 500)).toBeLessThan(elevToYPx(scale, 100));
    expect(xPxToDistM(scale, distToXPx(scale, 3210))).toBeCloseTo(3210, 6);
    expect(xPxToDistM(scale, 0)).toBe(0);
    expect(xPxToDistM(scale, 10000)).toBe(8570);
    expect(verticalExaggeration(scale)).toBeCloseTo(scale.pxPerElevM / scale.pxPerDistM, 12);
    expect(verticalExaggeration(scale)).toBeGreaterThan(1);
  });

  it('lays out a blocked link: the ray joins the antenna tips and the edges sit on the terrain', () => {
    const terrain = withRidges(flatTerrain(300, 5, 100), [
      { col: 80, heightM: 60, halfWidthCells: 6 },
      { col: 150, heightM: 120, halfWidthCells: 8 },
      { col: 230, heightM: 50, halfWidthCells: 5 },
    ]);
    const profile = buildPathProfile(txStation(cellCenterM(5), cellCenterM(2), 8), rxStation(cellCenterM(290), cellCenterM(2), 3), terrain);
    const freqMhz = 350;
    const { edges } = deygoutDiffraction(profile, freqMhz);
    expect(edges.map((candidate) => candidate.role)).toEqual(['main', 'txSide', 'rxSide']);
    const layout = layoutProfileChart(
      { profile, freqMhz, edges, vegetationMask: vegetationSampleMask(profile, 15), canopyHeightM: 15 },
      WIDTH_PX,
      HEIGHT_PX,
    );
    const { scale } = layout;

    // The ray's two ends are the antenna tips, the masts stand on the ground under them.
    expect(layout.txTip).toEqual({ xPx: distToXPx(scale, 0), yPx: elevToYPx(scale, profile.txAntennaElevM) });
    expect(layout.rxTip).toEqual({ xPx: distToXPx(scale, profile.totalDistM), yPx: elevToYPx(scale, profile.rxAntennaElevM) });
    expect(layout.txFoot.yPx - layout.txTip.yPx).toBeCloseTo(8 * scale.pxPerElevM, 9);
    expect(layout.rxFoot.yPx - layout.rxTip.yPx).toBeCloseTo(3 * scale.pxPerElevM, 9);

    // Every edge mark is on terrain + bulge at its sample; the main edge is the crest of the middle ridge
    // and the point of least Fresnel clearance.
    for (const [index, mark] of layout.edges.entries()) {
      const sample = edges[index].sampleIndex;
      expect(mark.obstacleElevM).toBe(profile.groundElevM[sample] + profile.bulgeM[sample]);
      expect(mark.xPx).toBeCloseTo(distToXPx(scale, profile.distM[sample]), 9);
      expect(mark.yPx).toBeCloseTo(elevToYPx(scale, mark.obstacleElevM), 9);
    }
    expect(edges[0].distM).toBeCloseTo(cellCenterM(150) - cellCenterM(5), 0);
    expect(minFresnelClearance(profile, freqMhz).minRatioIndex).toBe(edges[0].sampleIndex);
    expect(layout.edges[0].yPx).toBeLessThan(layout.txTip.yPx); // above the ray's start: the ray is blocked

    // Everything drawn fits the frame vertically.
    expect(layout.edges[0].yPx).toBeGreaterThan(scale.plotTopPx);
    expect(layout.txFoot.yPx).toBeLessThan(scale.plotTopPx + scale.plotHeightPx);
    expect(layout.maxR1M).toBeCloseTo(fresnelRadiusM(profile.totalDistM / 2000, profile.totalDistM / 2000, 0.35), 1);
    // The bulge is largest mid-path: d^2 / (8 k R).
    expect(layout.maxBulgeM).toBeCloseTo(profile.totalDistM ** 2 / (8 * (4 / 3) * 6_371_000), 3);
  });

  it('keeps a sensible number of ticks for a 300 m and a 20 km link', () => {
    for (const [count, stepM] of [
      [11, 30],
      [668, 30],
    ] as const) {
      const ground = evenDistancesM(count, stepM).map((distM) => 200 + 80 * Math.sin(distM / 900));
      const profile = manualProfile({ distM: evenDistancesM(count, stepM), groundElevM: ground, txAntennaHeightM: 2, rxAntennaHeightM: 3, kFactor: 4 / 3 });
      const layout = layoutProfileChart(
        { profile, freqMhz: 350, edges: [], vegetationMask: new Uint8Array(count), canopyHeightM: 15 },
        WIDTH_PX,
        HEIGHT_PX,
      );
      expect(layout.distTicksKm.values.length).toBeGreaterThanOrEqual(3);
      expect(layout.distTicksKm.values.length).toBeLessThanOrEqual(8);
      expect(layout.elevTicksM.values.length).toBeGreaterThanOrEqual(2);
      expect(layout.elevTicksM.values.length).toBeLessThanOrEqual(8);
      expect(layout.distTicksKm.values[0]).toBe(0);
      expect(layout.exaggeration).toBeGreaterThan(0);
      expect(layout.scale.maxElevM - layout.scale.minElevM).toBeGreaterThanOrEqual(MIN_ELEVATION_SPAN_M);
    }
  });
});
