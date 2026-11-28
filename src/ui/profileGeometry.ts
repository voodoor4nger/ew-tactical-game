/**
 * Scale and geometry calculations of the path profile chart. Pure functions (no
 * DOM, no canvas), so they are unit-tested; src/ui/profileChart.ts draws from them.
 *
 * Chart coordinates are CSS pixels with the origin in the top-left corner of the
 * canvas. The horizontal axis is the ground distance from the TX end of the
 * profile (the emitter), the vertical axis elevation above the map datum. The
 * vertical scale is exaggerated (a 10 km path with 300 m of relief would be a
 * hairline otherwise): heights are true, slopes are not.
 */
import type { DiffractionEdge, PathProfile } from '../data/types';
import { fresnelRadiusM } from '../rf/fresnel';

// --- layout constants (CSS px) ------------------------------------------------
export const CHART_MARGIN_LEFT_PX = 50;
export const CHART_MARGIN_RIGHT_PX = 12;
export const CHART_MARGIN_TOP_PX = 8;
export const CHART_MARGIN_BOTTOM_PX = 34;
/** Free space between the plot frame and the two ends of the path, so the antenna markers are not clipped. */
export const CHART_INSET_X_PX = 9;
/** The elevation axis never spans less than this (m): a flat 300 m link must not look like mountains. */
export const MIN_ELEVATION_SPAN_M = 20;
/** Head room above the highest drawn thing and terrain body below the lowest ground, as fractions of the span. */
const RANGE_PAD_TOP = 0.1;
const RANGE_PAD_BOTTOM = 0.12;

// ---------------------------------------------------------------------------
// Ticks
// ---------------------------------------------------------------------------

/**
 * The smallest step of the form 1, 2 or 5 times a power of ten that divides `span`
 * into at most `maxIntervals` intervals. A non-positive or non-finite span gives 1.
 */
export function niceStep(span: number, maxIntervals: number): number {
  if (!(span > 0) || !Number.isFinite(span) || !(maxIntervals >= 1)) return 1;
  const rawStep = span / maxIntervals;
  const power = 10 ** Math.floor(Math.log10(rawStep));
  // Rounding noise must not push 0.05 / 0.01 = 4.999999 or 5.000001 over a boundary.
  const fraction = Number((rawStep / power).toPrecision(10));
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return nice * power;
}

export interface AxisTicks {
  readonly step: number;
  /** Tick values inside [min, max], ascending, free of floating-point noise. */
  readonly values: readonly number[];
  /** Decimals needed to print the values. */
  readonly decimals: number;
}

/** Ticks at the multiples of a nice step inside [min, max]. */
export function axisTicks(min: number, max: number, maxIntervals: number): AxisTicks {
  const step = niceStep(max - min, maxIntervals);
  const decimals = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
  const values: number[] = [];
  const first = Math.ceil(min / step - 1e-9);
  const last = Math.floor(max / step + 1e-9);
  for (let k = first; k <= last; k += 1) values.push(Number((k * step).toFixed(decimals)));
  return { step, values, decimals };
}

// ---------------------------------------------------------------------------
// Profile quantities
// ---------------------------------------------------------------------------

/**
 * First Fresnel zone radius r1 at every profile sample (m), by `fresnelRadiusM`
 * (the function the link budget uses). 0 at both ends.
 */
export function fresnelRadiiM(profile: PathProfile, freqMhz: number): Float64Array {
  const count = profile.count;
  const radiiM = new Float64Array(count);
  const totalDistM = profile.totalDistM;
  if (!(totalDistM > 0)) return radiiM;
  for (let i = 1; i < count - 1; i += 1) {
    const d1M = profile.distM[i];
    radiiM[i] = fresnelRadiusM(d1M / 1000, (totalDistM - d1M) / 1000, freqMhz / 1000);
  }
  return radiiM;
}

function isVegetationClass(landCover: number): boolean {
  return landCover === 1 || landCover === 2;
}

/**
 * The elevation range the chart shows (m above datum): from below the lowest
 * ground to above the highest of terrain + bulge (+ canopy over woodland), the ray
 * with its antenna tips and the upper edge of the first Fresnel zone, padded, and
 * never narrower than `MIN_ELEVATION_SPAN_M`. The lower edge of the Fresnel zone
 * does not extend the range: where it dips below the frame it is under ground.
 */
export function profileElevationRangeM(
  profile: PathProfile,
  radiiM: Float64Array,
  canopyHeightM: number,
): { minElevM: number; maxElevM: number } {
  let lowM = Infinity;
  let highM = -Infinity;
  for (let i = 0; i < profile.count; i += 1) {
    const groundM = profile.groundElevM[i];
    const topM = groundM + profile.bulgeM[i] + (isVegetationClass(profile.landCover[i]) ? canopyHeightM : 0);
    const rayTopM = profile.rayElevM[i] + radiiM[i];
    if (groundM < lowM) lowM = groundM;
    if (topM > highM) highM = topM;
    if (rayTopM > highM) highM = rayTopM;
  }
  if (!(highM >= lowM)) return { minElevM: 0, maxElevM: MIN_ELEVATION_SPAN_M };
  const spanM = Math.max(highM - lowM, MIN_ELEVATION_SPAN_M);
  return { minElevM: lowM - RANGE_PAD_BOTTOM * spanM, maxElevM: lowM + spanM * (1 + RANGE_PAD_TOP) };
}

/** Linear interpolation of a per-sample quantity at `distM` from the TX (clamped to the path). */
export function interpolateAlongProfile(values: ArrayLike<number>, profile: PathProfile, distM: number): number {
  const lastIndex = profile.count - 1;
  if (!(distM > 0) || !(profile.stepM > 0)) return values[0];
  if (distM >= profile.totalDistM) return values[lastIndex];
  const position = distM / profile.stepM;
  const index = Math.min(lastIndex - 1, Math.floor(position));
  const fraction = position - index;
  return values[index] + (values[index + 1] - values[index]) * fraction;
}

/** What the hover crosshair reads out at one distance. */
export interface ProfileReadout {
  /** Distance from the TX end (the emitter), clamped to the path (m). */
  readonly distM: number;
  /** Ground elevation, without earth bulge (m above datum). */
  readonly groundElevM: number;
  /** Earth bulge at this distance (m). */
  readonly bulgeM: number;
  /** Elevation of the direct ray (m above datum). */
  readonly rayElevM: number;
  /** Ray above terrain + bulge (m); negative = the ray is under ground. */
  readonly clearanceM: number;
  /** First Fresnel zone radius here (m); 0 at the ends. */
  readonly r1M: number;
  /** clearanceM / r1M; NaN at the ends, where r1 is 0. */
  readonly fresnelRatio: number;
  /** Land-cover class of the nearest sample. */
  readonly landCover: number;
}

export function profileReadoutAt(profile: PathProfile, distM: number, freqMhz: number): ProfileReadout {
  const totalDistM = profile.totalDistM;
  const clampedM = !(distM > 0) ? 0 : distM > totalDistM ? totalDistM : distM;
  const groundElevM = interpolateAlongProfile(profile.groundElevM, profile, clampedM);
  const bulgeM = interpolateAlongProfile(profile.bulgeM, profile, clampedM);
  const rayElevM = interpolateAlongProfile(profile.rayElevM, profile, clampedM);
  const clearanceM = rayElevM - (groundElevM + bulgeM);
  const r1M =
    clampedM > 0 && clampedM < totalDistM
      ? fresnelRadiusM(clampedM / 1000, (totalDistM - clampedM) / 1000, freqMhz / 1000)
      : 0;
  const nearestIndex = profile.stepM > 0 ? Math.min(profile.count - 1, Math.round(clampedM / profile.stepM)) : 0;
  return {
    distM: clampedM,
    groundElevM,
    bulgeM,
    rayElevM,
    clearanceM,
    r1M,
    fresnelRatio: r1M > 0 ? clearanceM / r1M : Number.NaN,
    landCover: profile.landCover[nearestIndex],
  };
}

/** A stretch of the path over one vegetation class. */
export interface VegetationRun {
  /** First and last profile sample of the run (inclusive). */
  readonly startIndex: number;
  readonly endIndex: number;
  /** The stretch of path the samples stand for (m from the TX): half a step either side, clipped to the path. */
  readonly startDistM: number;
  readonly endDistM: number;
  /** 1 = light woodland, 2 = dense forest. */
  readonly landCover: number;
  /** True when the samples count as "in vegetation" (the ray is below the canopy there). */
  readonly counted: boolean;
}

/**
 * The woodland / forest stretches of a profile: maximal runs of consecutive
 * samples with the same vegetation class and the same "in vegetation" flag
 * (`mask` from `vegetationSampleMask`). Every sample stands for one step of path
 * centred on it (the end samples for half a step), as in `vegetationAlongProfile`,
 * so the lengths of the counted runs add up to `LinkResult.vegDistM`.
 */
export function vegetationRuns(profile: PathProfile, mask: ArrayLike<number>): VegetationRun[] {
  const runs: VegetationRun[] = [];
  const count = profile.count;
  const halfStepM = 0.5 * profile.stepM;
  let start = -1;
  const close = (endIndex: number): void => {
    runs.push({
      startIndex: start,
      endIndex,
      startDistM: Math.max(0, profile.distM[start] - halfStepM),
      endDistM: Math.min(profile.totalDistM, profile.distM[endIndex] + halfStepM),
      landCover: profile.landCover[start],
      counted: mask[start] !== 0,
    });
    start = -1;
  };
  for (let i = 0; i < count; i += 1) {
    const vegetated = isVegetationClass(profile.landCover[i]);
    if (start >= 0) {
      const same = vegetated && profile.landCover[i] === profile.landCover[start] && (mask[i] !== 0) === (mask[start] !== 0);
      if (!same) close(i - 1);
    }
    if (start < 0 && vegetated) start = i;
  }
  if (start >= 0) close(count - 1);
  return runs;
}

// ---------------------------------------------------------------------------
// Scale
// ---------------------------------------------------------------------------

/** Maps (distance, elevation) to chart pixels. */
export interface ChartScale {
  /** The plot frame (CSS px). */
  readonly plotLeftPx: number;
  readonly plotTopPx: number;
  readonly plotWidthPx: number;
  readonly plotHeightPx: number;
  /** x of distance 0 and of `totalDistM` (inside the frame by the inset). */
  readonly pathLeftPx: number;
  readonly pathRightPx: number;
  readonly totalDistM: number;
  /** Elevations at the bottom and at the top of the frame (m). */
  readonly minElevM: number;
  readonly maxElevM: number;
  readonly pxPerDistM: number;
  readonly pxPerElevM: number;
}

export function createChartScale(
  widthPx: number,
  heightPx: number,
  totalDistM: number,
  minElevM: number,
  maxElevM: number,
): ChartScale {
  const plotLeftPx = CHART_MARGIN_LEFT_PX;
  const plotTopPx = CHART_MARGIN_TOP_PX;
  const plotWidthPx = Math.max(1, widthPx - CHART_MARGIN_LEFT_PX - CHART_MARGIN_RIGHT_PX);
  const plotHeightPx = Math.max(1, heightPx - CHART_MARGIN_TOP_PX - CHART_MARGIN_BOTTOM_PX);
  const insetPx = Math.min(CHART_INSET_X_PX, plotWidthPx / 4);
  const pathLeftPx = plotLeftPx + insetPx;
  const pathRightPx = plotLeftPx + plotWidthPx - insetPx;
  const distM = totalDistM > 0 ? totalDistM : 1;
  const spanM = maxElevM > minElevM ? maxElevM - minElevM : 1;
  return {
    plotLeftPx,
    plotTopPx,
    plotWidthPx,
    plotHeightPx,
    pathLeftPx,
    pathRightPx,
    totalDistM: distM,
    minElevM,
    maxElevM: minElevM + spanM,
    pxPerDistM: (pathRightPx - pathLeftPx) / distM,
    pxPerElevM: plotHeightPx / spanM,
  };
}

export function distToXPx(scale: ChartScale, distM: number): number {
  return scale.pathLeftPx + distM * scale.pxPerDistM;
}

export function elevToYPx(scale: ChartScale, elevM: number): number {
  return scale.plotTopPx + (scale.maxElevM - elevM) * scale.pxPerElevM;
}

/** Distance from the TX under chart x, clamped to the path. */
export function xPxToDistM(scale: ChartScale, xPx: number): number {
  const distM = (xPx - scale.pathLeftPx) / scale.pxPerDistM;
  return distM < 0 ? 0 : distM > scale.totalDistM ? scale.totalDistM : distM;
}

/** How many times taller than true scale the chart draws heights. */
export function verticalExaggeration(scale: ChartScale): number {
  return scale.pxPerElevM / scale.pxPerDistM;
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

export interface ChartPoint {
  readonly xPx: number;
  readonly yPx: number;
}

export interface EdgeMark extends ChartPoint {
  readonly role: DiffractionEdge['role'];
  readonly lossDb: number;
  /** Elevation of the marked point: ground + bulge at the edge's sample (m). */
  readonly obstacleElevM: number;
}

/** Everything positional about one chart: the scale, the ticks and the key points. */
export interface ProfileChartLayout {
  readonly scale: ChartScale;
  /** Distance ticks (km). */
  readonly distTicksKm: AxisTicks;
  /** Elevation ticks (m). */
  readonly elevTicksM: AxisTicks;
  /** r1 at every sample (m). */
  readonly radiiM: Float64Array;
  readonly maxR1M: number;
  readonly maxBulgeM: number;
  readonly runs: readonly VegetationRun[];
  /** Antenna tips and mast feet of the two ends: TX (emitter) at distance 0, RX (sensor) at the far end. */
  readonly txTip: ChartPoint;
  readonly txFoot: ChartPoint;
  readonly rxTip: ChartPoint;
  readonly rxFoot: ChartPoint;
  readonly edges: readonly EdgeMark[];
  readonly exaggeration: number;
}

export interface ProfileChartInput {
  readonly profile: PathProfile;
  readonly freqMhz: number;
  readonly edges: readonly DiffractionEdge[];
  /** `vegetationSampleMask` of the profile (at least `profile.count` entries). */
  readonly vegetationMask: ArrayLike<number>;
  readonly canopyHeightM: number;
}

/** Lays the chart out for a canvas of `widthPx` x `heightPx` CSS pixels. */
export function layoutProfileChart(input: ProfileChartInput, widthPx: number, heightPx: number): ProfileChartLayout {
  const { profile } = input;
  const lastIndex = profile.count - 1;
  const radiiM = fresnelRadiiM(profile, input.freqMhz);
  const range = profileElevationRangeM(profile, radiiM, input.canopyHeightM);
  const scale = createChartScale(widthPx, heightPx, profile.totalDistM, range.minElevM, range.maxElevM);

  let maxR1M = 0;
  let maxBulgeM = 0;
  for (let i = 0; i < profile.count; i += 1) {
    if (radiiM[i] > maxR1M) maxR1M = radiiM[i];
    if (profile.bulgeM[i] > maxBulgeM) maxBulgeM = profile.bulgeM[i];
  }

  // About one distance tick per 60 px and one elevation tick per 40 px.
  const distTicksKm = axisTicks(0, scale.totalDistM / 1000, Math.max(2, Math.floor(scale.plotWidthPx / 60)));
  const elevTicksM = axisTicks(scale.minElevM, scale.maxElevM, Math.max(2, Math.floor(scale.plotHeightPx / 40)));

  const point = (distM: number, elevM: number): ChartPoint => ({ xPx: distToXPx(scale, distM), yPx: elevToYPx(scale, elevM) });
  return {
    scale,
    distTicksKm,
    elevTicksM,
    radiiM,
    maxR1M,
    maxBulgeM,
    runs: vegetationRuns(profile, input.vegetationMask),
    txTip: point(0, profile.txAntennaElevM),
    txFoot: point(0, profile.groundElevM[0]),
    rxTip: point(profile.totalDistM, profile.rxAntennaElevM),
    rxFoot: point(profile.totalDistM, profile.groundElevM[lastIndex]),
    edges: input.edges.map((edge) => {
      const obstacleElevM = profile.groundElevM[edge.sampleIndex] + profile.bulgeM[edge.sampleIndex];
      return { role: edge.role, lossDb: edge.lossDb, obstacleElevM, ...point(edge.distM, obstacleElevM) };
    }),
    exaggeration: verticalExaggeration(scale),
  };
}
