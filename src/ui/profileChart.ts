/**
 * The path profile chart of the link inspector: a canvas drawn with the 2-D
 * context (no chart library), plus a hover read-out line and a legend in plain DOM.
 *
 * What it draws, from the same profile the link budget was computed on:
 *   terrain           filled silhouette of the ground elevation
 *   earth bulge       the band between ground and ground + bulge and a line along
 *                     its top: the obstacle elevation the ray has to clear
 *   canopy            the vegetation canopy over light woodland / dense forest in
 *                     two greens; bright and outlined where the ray runs below the
 *                     canopy top (the samples `vegetationSampleMask` counts), faint
 *                     elsewhere.
 *                     The same stretches are repeated as a strip along the bottom,
 *                     where they stay visible whatever the vertical scale
 *   Fresnel zone      the first Fresnel zone around the ray (ray +/- r1) and the
 *                     dashed 0.6 r1 line below the ray the terrain must stay under
 *   ray and masts     the direct ray between the two antenna tips, the masts and
 *                     the labels of the two ends (emitter on the left = TX)
 *   knife edges       the edges of the Deygout construction on the terrain with
 *                     their loss, and the construction lines over the main edge
 *   min clearance     where the Fresnel clearance ratio is smallest
 *   crosshair         distance, ground, ray and clearance under the pointer
 *
 * The backing store is scaled by devicePixelRatio; the chart redraws when its
 * element is resized and when the pixel ratio changes. All positions come from
 * `layoutProfileChart` (src/ui/profileGeometry.ts).
 */
import type { DiffractionEdge, PathProfile } from '../data/types';
import { FRESNEL_CLEARANCE_THRESHOLD } from '../rf/fresnel';
import { formatDistance, formatFixed, formatSigned } from './linkBudgetRows';
import {
  distToXPx,
  elevToYPx,
  interpolateAlongProfile,
  layoutProfileChart,
  profileReadoutAt,
  xPxToDistM,
} from './profileGeometry';
import type { ChartScale, ProfileChartLayout, ProfileReadout } from './profileGeometry';

// --- colours (the panel tokens of style.css, as canvas colours) -----------------
const PLOT_BACKGROUND = '#0d1219'; // --color-input
const FRAME_COLOR = '#263241'; // --color-border
const GRID_COLOR = 'rgba(132, 147, 165, 0.16)';
const AXIS_TEXT_COLOR = '#8493a5'; // --color-text-muted
const LABEL_TEXT_COLOR = '#d5dde6'; // --color-text
const HALO_COLOR = 'rgba(7, 10, 14, 0.9)';
const TERRAIN_FILL = '#2f3b4a';
const TERRAIN_LINE = '#6c7b8e';
const BULGE_COLOR = '#c59bff';
const RAY_COLOR = '#f4f7fa';
const FRESNEL_FILL = 'rgba(98, 176, 255, 0.14)';
const FRESNEL_LINE = 'rgba(98, 176, 255, 0.8)';
const FRESNEL_LIMIT_LINE = '#62b0ff';
const EDGE_COLOR = '#f2b84b'; // --color-warning
const LIGHT_WOODLAND_RGB = '176, 222, 110';
const DENSE_FOREST_RGB = '46, 160, 96';
const EMITTER_COLOR = '#ff8a3d'; // --color-threat
const SENSOR_COLOR = '#62d9ff'; // --color-sensor
const OK_COLOR = '#6cd37a'; // --color-ok
const DANGER_COLOR = '#ef5b5b'; // --color-danger
const CROSSHAIR_COLOR = 'rgba(213, 221, 230, 0.75)';

const FONT_FAMILY = "ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";
const AXIS_FONT = `10px ${FONT_FAMILY}`;
const LABEL_FONT = `600 10px ${FONT_FAMILY}`;
/** Height of the land-cover strip along the bottom of the plot (px). */
const STRIP_HEIGHT_PX = 5;

const EDGE_SHORT_NAMES: Readonly<Record<DiffractionEdge['role'], string>> = {
  main: 'main',
  txSide: 'TX side',
  rxSide: 'RX side',
};

/** What the chart shows. The chart keeps the references: give it arrays that are not rewritten afterwards. */
export interface ProfileChartData {
  /** The profile from the emitter (TX, distance 0) to the sensor (RX). */
  readonly profile: PathProfile;
  readonly freqMhz: number;
  readonly edges: readonly DiffractionEdge[];
  /** `vegetationSampleMask(profile, canopyHeightM)`. */
  readonly vegetationMask: Uint8Array;
  readonly canopyHeightM: number;
  /** `LinkResult.minFresnelRatio` and where it occurs (m from the emitter). */
  readonly minFresnelRatio: number;
  readonly minFresnelDistM: number;
  /** Short names of the two ends: "E2", "S1". */
  readonly emitterName: string;
  readonly sensorName: string;
  /** The emitter is airborne: its "mast" is drawn dashed (height above ground, not a mast). */
  readonly emitterAirborne: boolean;
}

/** The chart as drawn now, for the debug probe. */
export interface ProfileChartSnapshot {
  readonly hasData: boolean;
  readonly cssWidthPx: number;
  readonly cssHeightPx: number;
  readonly backingWidthPx: number;
  readonly backingHeightPx: number;
  readonly pixelRatio: number;
  readonly drawCount: number;
  readonly scale: ChartScale | null;
  readonly distTicksKm: readonly number[];
  readonly elevTicksM: readonly number[];
  readonly maxR1M: number;
  readonly maxBulgeM: number;
  readonly exaggeration: number;
  readonly txTip: { xPx: number; yPx: number } | null;
  readonly rxTip: { xPx: number; yPx: number } | null;
  readonly edges: readonly { role: string; xPx: number; yPx: number; lossDb: number }[];
  readonly runs: readonly { startDistM: number; endDistM: number; landCover: number; counted: boolean }[];
  readonly hover: ProfileReadout | null;
  readonly readoutText: string;
}

function create<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

interface LabelBox {
  readonly leftPx: number;
  readonly topPx: number;
  readonly rightPx: number;
  readonly bottomPx: number;
}

function overlaps(a: LabelBox, b: LabelBox): boolean {
  return a.leftPx < b.rightPx && b.leftPx < a.rightPx && a.topPx < b.bottomPx && b.topPx < a.bottomPx;
}

export class ProfileChart {
  /** The chart's root element: canvas, read-out line and legend. */
  readonly element: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  private readonly frame: HTMLElement;
  private readonly readout: HTMLElement;
  private readonly bulgeLegend: HTMLElement;
  private readonly fresnelLegend: HTMLElement;
  private readonly context2d: CanvasRenderingContext2D;
  private readonly resizeObserver: ResizeObserver;
  private pixelRatioQuery: MediaQueryList | null = null;
  private readonly onPixelRatioChange = (): void => {
    this.watchPixelRatio();
    this.resize();
  };

  private data: ProfileChartData | null = null;
  private layout: ProfileChartLayout | null = null;
  private cssWidthPx = 0;
  private cssHeightPx = 0;
  private pixelRatio = 1;
  /** Chart x of the pointer while it is over the canvas (CSS px), else null. */
  private hoverXPx: number | null = null;
  private hover: ProfileReadout | null = null;
  private drawCount = 0;

  constructor() {
    this.element = create('div', 'profile-chart');
    this.frame = create('div', 'profile-chart-frame');
    this.canvas = create('canvas', 'profile-chart-canvas');
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', 'Path profile between the emitter and the sensor');
    this.frame.append(this.canvas);
    this.readout = create('div', 'profile-chart-readout');
    this.readout.setAttribute('aria-live', 'off');

    const legend = create('ul', 'legend profile-chart-legend');
    const item = (swatchClass: string, text: string): HTMLElement => {
      const entry = create('li');
      const label = create('span', undefined, text);
      entry.append(create('span', `profile-swatch ${swatchClass}`), label);
      legend.append(entry);
      return label;
    };
    item('is-terrain', 'terrain (ground)');
    this.bulgeLegend = item('is-bulge', 'ground + earth bulge');
    item('is-ray', 'direct ray');
    this.fresnelLegend = item('is-fresnel', '1st Fresnel zone');
    item('is-limit', '0.6 r1 below the ray');
    item('is-edge', 'knife edge, with loss');
    item('is-light', 'light woodland canopy');
    item('is-dense', 'dense forest canopy');
    item('is-counted', 'bright: ray below the canopy');
    item('is-clearance', 'min. clearance (red: blocked)');

    this.element.append(this.frame, this.readout, legend);

    const context2d = this.canvas.getContext('2d');
    if (context2d === null) throw new Error('ProfileChart: the 2-D canvas context is not available');
    this.context2d = context2d;

    this.canvas.addEventListener('pointermove', (event) => {
      const bounds = this.canvas.getBoundingClientRect();
      this.setHoverXPx(event.clientX - bounds.left);
    });
    this.canvas.addEventListener('pointerleave', () => this.setHoverXPx(null));

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.frame);
    this.watchPixelRatio();
    this.renderReadout();
  }

  /** Shows a profile, or clears the chart with null. Redraws at once. */
  setData(data: ProfileChartData | null): void {
    this.data = data;
    this.resize(true);
  }

  /** Moves the crosshair to a distance from the emitter (m), or removes it with null. For tests and the debug probe. */
  setHoverDistM(distM: number | null): void {
    if (distM === null || this.layout === null) this.setHoverXPx(null);
    else this.setHoverXPx(distToXPx(this.layout.scale, distM));
  }

  get snapshot(): ProfileChartSnapshot {
    const layout = this.layout;
    return {
      hasData: this.data !== null,
      cssWidthPx: this.cssWidthPx,
      cssHeightPx: this.cssHeightPx,
      backingWidthPx: this.canvas.width,
      backingHeightPx: this.canvas.height,
      pixelRatio: this.pixelRatio,
      drawCount: this.drawCount,
      scale: layout === null ? null : { ...layout.scale },
      distTicksKm: layout === null ? [] : [...layout.distTicksKm.values],
      elevTicksM: layout === null ? [] : [...layout.elevTicksM.values],
      maxR1M: layout === null ? 0 : layout.maxR1M,
      maxBulgeM: layout === null ? 0 : layout.maxBulgeM,
      exaggeration: layout === null ? 0 : layout.exaggeration,
      txTip: layout === null ? null : { ...layout.txTip },
      rxTip: layout === null ? null : { ...layout.rxTip },
      edges: layout === null ? [] : layout.edges.map((edge) => ({ role: edge.role, xPx: edge.xPx, yPx: edge.yPx, lossDb: edge.lossDb })),
      runs:
        layout === null
          ? []
          : layout.runs.map((run) => ({ startDistM: run.startDistM, endDistM: run.endDistM, landCover: run.landCover, counted: run.counted })),
      hover: this.hover,
      readoutText: this.readout.textContent ?? '',
    };
  }

  destroy(): void {
    this.resizeObserver.disconnect();
    this.pixelRatioQuery?.removeEventListener('change', this.onPixelRatioChange);
    this.pixelRatioQuery = null;
    this.element.remove();
  }

  // -------------------------------------------------------------------------
  // Size
  // -------------------------------------------------------------------------

  /** A resolution media query matches one pixel ratio only: it is renewed after every change. */
  private watchPixelRatio(): void {
    this.pixelRatioQuery?.removeEventListener('change', this.onPixelRatioChange);
    this.pixelRatioQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    this.pixelRatioQuery.addEventListener('change', this.onPixelRatioChange);
  }

  /** Fits the backing store to the element and the pixel ratio, then lays out and draws. */
  private resize(force = false): void {
    const widthPx = Math.floor(this.frame.clientWidth);
    const heightPx = Math.floor(this.frame.clientHeight);
    const pixelRatio = window.devicePixelRatio || 1;
    const changed = widthPx !== this.cssWidthPx || heightPx !== this.cssHeightPx || pixelRatio !== this.pixelRatio;
    if (!changed && !force) return;
    this.cssWidthPx = widthPx;
    this.cssHeightPx = heightPx;
    this.pixelRatio = pixelRatio;
    // Hidden (the inspector is closed): nothing to draw on; the observer calls again when it shows.
    if (widthPx === 0 || heightPx === 0) {
      this.layout = null;
      this.hoverXPx = null;
      this.updateHover();
      this.renderLegend();
      // The old picture (it names the emitter) does not stay in the hidden canvas.
      this.context2d.setTransform(1, 0, 0, 1, 0, 0);
      this.context2d.clearRect(0, 0, this.canvas.width, this.canvas.height);
      return;
    }
    const backingWidthPx = Math.round(widthPx * pixelRatio);
    const backingHeightPx = Math.round(heightPx * pixelRatio);
    if (this.canvas.width !== backingWidthPx) this.canvas.width = backingWidthPx;
    if (this.canvas.height !== backingHeightPx) this.canvas.height = backingHeightPx;

    const data = this.data;
    this.layout = data === null ? null : layoutProfileChart(data, widthPx, heightPx);
    this.updateHover();
    this.renderLegend();
    this.draw();
  }

  // -------------------------------------------------------------------------
  // Hover
  // -------------------------------------------------------------------------

  private setHoverXPx(xPx: number | null): void {
    if (xPx === this.hoverXPx) return;
    this.hoverXPx = xPx;
    this.updateHover();
    this.draw();
  }

  private updateHover(): void {
    const { data, layout, hoverXPx } = this;
    this.hover =
      data === null || layout === null || hoverXPx === null
        ? null
        : profileReadoutAt(data.profile, xPxToDistM(layout.scale, hoverXPx), data.freqMhz);
    this.renderReadout();
  }

  private renderReadout(): void {
    const hover = this.hover;
    let text: string;
    if (hover === null) {
      text =
        this.layout === null
          ? ''
          : `Hover the profile for distance, ground, ray and clearance.\nHeights are drawn ×${formatFixed(this.layout.exaggeration, this.layout.exaggeration < 10 ? 1 : 0)} taller than distances.`;
    } else {
      const ratioText = Number.isFinite(hover.fresnelRatio) ? ` (${formatFixed(hover.fresnelRatio, 2)} r1)` : '';
      text =
        `${formatDistance(hover.distM)} from ${this.data?.emitterName ?? 'the emitter'} · ground ${formatFixed(hover.groundElevM, 0)} m · ` +
        `ray ${formatFixed(hover.rayElevM, 0)} m\nclearance ${formatSigned(hover.clearanceM, 1)} m${ratioText}`;
    }
    if (this.readout.textContent !== text) this.readout.textContent = text;
    this.readout.classList.toggle('is-blocked', hover !== null && hover.clearanceM < 0);
  }

  private renderLegend(): void {
    const layout = this.layout;
    const bulgeText = layout === null ? 'ground + earth bulge' : `ground + earth bulge (max ${formatFixed(layout.maxBulgeM, 1)} m)`;
    const fresnelText = layout === null ? '1st Fresnel zone' : `1st Fresnel zone (r1 max ${formatFixed(layout.maxR1M, 1)} m)`;
    if (this.bulgeLegend.textContent !== bulgeText) this.bulgeLegend.textContent = bulgeText;
    if (this.fresnelLegend.textContent !== fresnelText) this.fresnelLegend.textContent = fresnelText;
  }

  // -------------------------------------------------------------------------
  // Drawing
  // -------------------------------------------------------------------------

  private draw(): void {
    const g = this.context2d;
    const { data, layout } = this;
    if (this.cssWidthPx === 0 || this.cssHeightPx === 0) return;
    this.drawCount += 1;
    g.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0);
    g.clearRect(0, 0, this.cssWidthPx, this.cssHeightPx);
    if (data === null || layout === null) return;

    const { scale } = layout;
    const profile = data.profile;
    const count = profile.count;
    const plotRightPx = scale.plotLeftPx + scale.plotWidthPx;
    const plotBottomPx = scale.plotTopPx + scale.plotHeightPx;
    const x = (distM: number): number => distToXPx(scale, distM);
    const y = (elevM: number): number => elevToYPx(scale, elevM);
    /** Obstacle elevation (ground + bulge) at a distance. */
    const obstacleAt = (distM: number): number =>
      interpolateAlongProfile(profile.groundElevM, profile, distM) + interpolateAlongProfile(profile.bulgeM, profile, distM);

    // --- frame, grid and axes ---------------------------------------------------
    g.fillStyle = PLOT_BACKGROUND;
    g.fillRect(scale.plotLeftPx, scale.plotTopPx, scale.plotWidthPx, scale.plotHeightPx);
    g.font = AXIS_FONT;
    g.fillStyle = AXIS_TEXT_COLOR;
    g.strokeStyle = GRID_COLOR;
    g.lineWidth = 1;
    g.textBaseline = 'middle';
    g.textAlign = 'right';
    for (const elevM of layout.elevTicksM.values) {
      const yPx = Math.round(y(elevM)) + 0.5;
      g.beginPath();
      g.moveTo(scale.plotLeftPx, yPx);
      g.lineTo(plotRightPx, yPx);
      g.stroke();
      g.fillText(elevM.toFixed(layout.elevTicksM.decimals), scale.plotLeftPx - 6, yPx);
    }
    g.textBaseline = 'top';
    g.textAlign = 'center';
    for (const distKm of layout.distTicksKm.values) {
      const xPx = Math.round(x(distKm * 1000)) + 0.5;
      g.beginPath();
      g.moveTo(xPx, scale.plotTopPx);
      g.lineTo(xPx, plotBottomPx + 4);
      g.stroke();
      g.fillText(distKm.toFixed(layout.distTicksKm.decimals), xPx, plotBottomPx + 6);
    }
    g.fillText(`distance from ${data.emitterName} (km)`, scale.plotLeftPx + scale.plotWidthPx / 2, plotBottomPx + 20);
    g.save();
    g.translate(2, scale.plotTopPx + scale.plotHeightPx / 2);
    g.rotate(-Math.PI / 2);
    g.fillText('elevation (m)', 0, 0);
    g.restore();

    // --- everything drawn in data space is clipped to the frame -------------------
    g.save();
    g.beginPath();
    g.rect(scale.plotLeftPx, scale.plotTopPx, scale.plotWidthPx, scale.plotHeightPx);
    g.clip();

    // terrain silhouette (ground elevation)
    g.beginPath();
    g.moveTo(x(0), plotBottomPx);
    for (let i = 0; i < count; i += 1) g.lineTo(x(profile.distM[i]), y(profile.groundElevM[i]));
    g.lineTo(x(profile.totalDistM), plotBottomPx);
    g.closePath();
    g.fillStyle = TERRAIN_FILL;
    g.fill();
    g.beginPath();
    for (let i = 0; i < count; i += 1) {
      if (i === 0) g.moveTo(x(profile.distM[i]), y(profile.groundElevM[i]));
      else g.lineTo(x(profile.distM[i]), y(profile.groundElevM[i]));
    }
    g.strokeStyle = TERRAIN_LINE;
    g.lineWidth = 1;
    g.stroke();

    // earth bulge: the band between ground and ground + bulge, and the obstacle line on its top
    g.beginPath();
    for (let i = 0; i < count; i += 1) {
      const yPx = y(profile.groundElevM[i] + profile.bulgeM[i]);
      if (i === 0) g.moveTo(x(profile.distM[i]), yPx);
      else g.lineTo(x(profile.distM[i]), yPx);
    }
    for (let i = count - 1; i >= 0; i -= 1) g.lineTo(x(profile.distM[i]), y(profile.groundElevM[i]));
    g.closePath();
    g.fillStyle = BULGE_COLOR;
    g.fill();
    g.beginPath();
    for (let i = 0; i < count; i += 1) {
      const yPx = y(profile.groundElevM[i] + profile.bulgeM[i]);
      if (i === 0) g.moveTo(x(profile.distM[i]), yPx);
      else g.lineTo(x(profile.distM[i]), yPx);
    }
    g.strokeStyle = BULGE_COLOR;
    g.lineWidth = 1;
    g.stroke();

    // canopy over woodland and forest, and the same stretches as a strip along the bottom
    for (const run of layout.runs) {
      const rgb = run.landCover === 2 ? DENSE_FOREST_RGB : LIGHT_WOODLAND_RGB;
      const top: Array<[number, number]> = [[run.startDistM, obstacleAt(run.startDistM)]];
      for (let i = run.startIndex; i <= run.endIndex; i += 1) {
        const distM = profile.distM[i];
        if (distM > run.startDistM && distM < run.endDistM) top.push([distM, profile.groundElevM[i] + profile.bulgeM[i]]);
      }
      top.push([run.endDistM, obstacleAt(run.endDistM)]);
      g.beginPath();
      top.forEach(([distM, elevM], index) => {
        if (index === 0) g.moveTo(x(distM), y(elevM + data.canopyHeightM));
        else g.lineTo(x(distM), y(elevM + data.canopyHeightM));
      });
      for (let index = top.length - 1; index >= 0; index -= 1) g.lineTo(x(top[index][0]), y(top[index][1]));
      g.closePath();
      // Translucent, so the ray and the Fresnel zone stay readable on a short link where the canopy is tall.
      g.fillStyle = `rgba(${rgb}, ${run.counted ? 0.55 : 0.2})`;
      g.fill();
      if (run.counted) {
        g.beginPath();
        top.forEach(([distM, elevM], index) => {
          if (index === 0) g.moveTo(x(distM), y(elevM + data.canopyHeightM));
          else g.lineTo(x(distM), y(elevM + data.canopyHeightM));
        });
        g.strokeStyle = `rgb(${rgb})`;
        g.lineWidth = 1.5;
        g.stroke();
      }

      const leftPx = x(run.startDistM);
      const widthPx = Math.max(1, x(run.endDistM) - leftPx);
      g.fillStyle = `rgba(${rgb}, ${run.counted ? 1 : 0.3})`;
      g.fillRect(leftPx, plotBottomPx - STRIP_HEIGHT_PX, widthPx, STRIP_HEIGHT_PX);
    }

    // first Fresnel zone: ray +/- r1
    g.beginPath();
    for (let i = 0; i < count; i += 1) {
      const yPx = y(profile.rayElevM[i] + layout.radiiM[i]);
      if (i === 0) g.moveTo(x(profile.distM[i]), yPx);
      else g.lineTo(x(profile.distM[i]), yPx);
    }
    for (let i = count - 1; i >= 0; i -= 1) g.lineTo(x(profile.distM[i]), y(profile.rayElevM[i] - layout.radiiM[i]));
    g.closePath();
    g.fillStyle = FRESNEL_FILL;
    g.fill();
    g.strokeStyle = FRESNEL_LINE;
    g.lineWidth = 1;
    g.stroke();
    // the 0.6 r1 line below the ray: terrain above it obstructs the path
    g.beginPath();
    for (let i = 0; i < count; i += 1) {
      const yPx = y(profile.rayElevM[i] - FRESNEL_CLEARANCE_THRESHOLD * layout.radiiM[i]);
      if (i === 0) g.moveTo(x(profile.distM[i]), yPx);
      else g.lineTo(x(profile.distM[i]), yPx);
    }
    g.setLineDash([4, 3]);
    g.strokeStyle = FRESNEL_LIMIT_LINE;
    g.stroke();
    g.setLineDash([]);

    // Deygout construction: emitter tip -> top of the main edge -> sensor tip
    const mainEdge = layout.edges.find((edge) => edge.role === 'main');
    if (mainEdge !== undefined) {
      g.beginPath();
      g.moveTo(layout.txTip.xPx, layout.txTip.yPx);
      g.lineTo(mainEdge.xPx, mainEdge.yPx);
      g.lineTo(layout.rxTip.xPx, layout.rxTip.yPx);
      g.setLineDash([1.5, 3]);
      g.strokeStyle = EDGE_COLOR;
      g.globalAlpha = 0.7;
      g.stroke();
      g.globalAlpha = 1;
      g.setLineDash([]);
    }

    // direct ray
    g.beginPath();
    g.moveTo(layout.txTip.xPx, layout.txTip.yPx);
    g.lineTo(layout.rxTip.xPx, layout.rxTip.yPx);
    g.strokeStyle = RAY_COLOR;
    g.lineWidth = 1.5;
    g.stroke();

    // minimum Fresnel clearance: from the obstacle line to the ray, where the ratio is smallest
    if (Number.isFinite(data.minFresnelRatio)) {
      const distM = data.minFresnelDistM;
      const xPx = x(distM);
      const rayYPx = y(interpolateAlongProfile(profile.rayElevM, profile, distM));
      const obstacleYPx = y(obstacleAt(distM));
      g.strokeStyle =
        data.minFresnelRatio >= FRESNEL_CLEARANCE_THRESHOLD ? OK_COLOR : data.minFresnelRatio > 0 ? EDGE_COLOR : DANGER_COLOR;
      g.lineWidth = 1.5;
      g.beginPath();
      g.moveTo(xPx, rayYPx);
      g.lineTo(xPx, obstacleYPx);
      g.moveTo(xPx - 3, rayYPx);
      g.lineTo(xPx + 3, rayYPx);
      g.moveTo(xPx - 3, obstacleYPx);
      g.lineTo(xPx + 3, obstacleYPx);
      g.stroke();
    }

    // masts and antenna tips
    const mast = (foot: { xPx: number; yPx: number }, tip: { xPx: number; yPx: number }, color: string, dashed: boolean): void => {
      g.beginPath();
      g.moveTo(foot.xPx, foot.yPx);
      g.lineTo(tip.xPx, tip.yPx);
      g.strokeStyle = color;
      g.lineWidth = 2;
      if (dashed) g.setLineDash([3, 3]);
      g.stroke();
      g.setLineDash([]);
    };
    mast(layout.txFoot, layout.txTip, EMITTER_COLOR, data.emitterAirborne);
    mast(layout.rxFoot, layout.rxTip, SENSOR_COLOR, false);
    g.lineWidth = 1.5;
    g.strokeStyle = HALO_COLOR;
    // emitter: diamond (the map marker's shape); sensor: disc
    g.beginPath();
    g.moveTo(layout.txTip.xPx, layout.txTip.yPx - 5);
    g.lineTo(layout.txTip.xPx + 5, layout.txTip.yPx);
    g.lineTo(layout.txTip.xPx, layout.txTip.yPx + 5);
    g.lineTo(layout.txTip.xPx - 5, layout.txTip.yPx);
    g.closePath();
    g.fillStyle = EMITTER_COLOR;
    g.fill();
    g.stroke();
    g.beginPath();
    g.arc(layout.rxTip.xPx, layout.rxTip.yPx, 4.5, 0, 2 * Math.PI);
    g.fillStyle = SENSOR_COLOR;
    g.fill();
    g.stroke();

    // knife edges: a triangle standing on the obstacle line
    for (const edge of layout.edges) {
      const sizePx = edge.role === 'main' ? 6 : 4.5;
      g.beginPath();
      g.moveTo(edge.xPx, edge.yPx);
      g.lineTo(edge.xPx - sizePx * 0.8, edge.yPx - sizePx * 1.5);
      g.lineTo(edge.xPx + sizePx * 0.8, edge.yPx - sizePx * 1.5);
      g.closePath();
      g.fillStyle = EDGE_COLOR;
      g.fill();
      g.lineWidth = 1;
      g.strokeStyle = HALO_COLOR;
      g.stroke();
    }

    // crosshair
    const hover = this.hover;
    if (hover !== null) {
      const xPx = Math.round(x(hover.distM)) + 0.5;
      g.beginPath();
      g.moveTo(xPx, scale.plotTopPx);
      g.lineTo(xPx, plotBottomPx);
      g.strokeStyle = CROSSHAIR_COLOR;
      g.lineWidth = 1;
      g.stroke();
      const dot = (elevM: number, color: string): void => {
        g.beginPath();
        g.arc(xPx, y(elevM), 3.5, 0, 2 * Math.PI);
        g.fillStyle = color;
        g.fill();
        g.lineWidth = 1.5;
        g.strokeStyle = HALO_COLOR;
        g.stroke();
      };
      dot(hover.groundElevM + hover.bulgeM, BULGE_COLOR);
      dot(hover.rayElevM, RAY_COLOR);
    }

    // --- labels (inside the frame, kept clear of the markers and of each other) -----
    g.font = LABEL_FONT;
    g.textBaseline = 'alphabetic';
    g.textAlign = 'left';
    g.lineJoin = 'round';
    const labelFloorPx = plotBottomPx - STRIP_HEIGHT_PX - 2;
    const taken: LabelBox[] = [
      { leftPx: layout.txTip.xPx - 6, topPx: layout.txTip.yPx - 6, rightPx: layout.txTip.xPx + 6, bottomPx: layout.txTip.yPx + 6 },
      { leftPx: layout.rxTip.xPx - 6, topPx: layout.rxTip.yPx - 6, rightPx: layout.rxTip.xPx + 6, bottomPx: layout.rxTip.yPx + 6 },
    ];
    for (const edge of layout.edges) {
      taken.push({ leftPx: edge.xPx - 6, topPx: edge.yPx - 10, rightPx: edge.xPx + 6, bottomPx: edge.yPx + 1 });
    }
    /**
     * Draws `text` near the anchor point: at the first free position among rows above
     * (then below) the anchor and the three horizontal alignments, `preferred` first.
     * A label that had to move away from its anchor gets a leader line to it.
     */
    const label = (text: string, color: string, anchorXPx: number, anchorYPx: number, preferred: 'left' | 'center' | 'right'): void => {
      const widthPx = g.measureText(text).width;
      const aligns = [preferred, ...(['center', 'left', 'right'] as const).filter((align) => align !== preferred)];
      let chosen: LabelBox | null = null;
      let fallback: LabelBox | null = null;
      search: for (const offsetYPx of [-8, -21, -34, -47, -60, -73, 17, 30, 43, 56, 69, 82, 95]) {
        for (const align of aligns) {
          const wantLeftPx = align === 'left' ? anchorXPx + 8 : align === 'right' ? anchorXPx - 8 - widthPx : anchorXPx - widthPx / 2;
          const leftPx = Math.min(Math.max(wantLeftPx, scale.plotLeftPx + 3), plotRightPx - widthPx - 3);
          const baselinePx = anchorYPx + offsetYPx;
          const box: LabelBox = { leftPx: leftPx - 2, topPx: baselinePx - 10, rightPx: leftPx + widthPx + 2, bottomPx: baselinePx + 3 };
          if (box.topPx < scale.plotTopPx + 1 || box.bottomPx > labelFloorPx) continue;
          fallback ??= box;
          if (taken.some((other) => overlaps(box, other))) continue;
          chosen = box;
          break search;
        }
      }
      chosen ??= fallback;
      if (chosen === null) return;
      taken.push(chosen);
      // Leader line from the anchor to the nearest point of the label, when they are apart.
      const nearXPx = Math.min(Math.max(anchorXPx, chosen.leftPx), chosen.rightPx);
      const nearYPx = chosen.bottomPx < anchorYPx ? chosen.bottomPx : chosen.topPx > anchorYPx ? chosen.topPx : anchorYPx;
      if (Math.hypot(nearXPx - anchorXPx, nearYPx - anchorYPx) > 9) {
        g.beginPath();
        g.moveTo(anchorXPx, anchorYPx);
        g.lineTo(nearXPx, nearYPx);
        g.lineWidth = 1;
        g.strokeStyle = color;
        g.globalAlpha = 0.7;
        g.stroke();
        g.globalAlpha = 1;
      }
      g.lineWidth = 3;
      g.strokeStyle = HALO_COLOR;
      g.strokeText(text, chosen.leftPx + 2, chosen.bottomPx - 3);
      g.fillStyle = color;
      g.fillText(text, chosen.leftPx + 2, chosen.bottomPx - 3);
    };

    label(`${data.emitterName} emitter`, EMITTER_COLOR, layout.txTip.xPx, layout.txTip.yPx, 'left');
    label(`${data.sensorName} sensor`, SENSOR_COLOR, layout.rxTip.xPx, layout.rxTip.yPx, 'right');
    for (const edge of layout.edges) {
      const text = `${EDGE_SHORT_NAMES[edge.role]} ${formatFixed(edge.lossDb, 1)} dB`;
      // Anchored at the top of the triangle marker: TX-side labels lean toward the emitter, RX-side ones toward the sensor.
      const anchorYPx = edge.yPx - (edge.role === 'main' ? 9 : 6.75);
      label(text, LABEL_TEXT_COLOR, edge.xPx, anchorYPx, edge.role === 'main' ? 'center' : edge.role === 'txSide' ? 'right' : 'left');
    }
    g.restore();

    // frame on top of the clipped drawing
    g.strokeStyle = FRAME_COLOR;
    g.lineWidth = 1;
    g.strokeRect(scale.plotLeftPx + 0.5, scale.plotTopPx + 0.5, scale.plotWidthPx - 1, scale.plotHeightPx - 1);
  }
}
