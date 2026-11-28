/**
 * Drawing of the spectrum trace and the waterfall on 2-D canvases, plus the small
 * pure helpers behind them (level to colour, peak search, auto range).
 */
import { COLORMAP_SIZE, VIRIDIS_LUT } from '../render/colormap';
import { SPECTRUM_BIN_COUNT } from './receiver';

/** Rows of waterfall history. One row per two ticks (100 ms): 300 rows = 30 s. */
export const WATERFALL_ROWS = 300;
export const TICKS_PER_WATERFALL_ROW = 2;
/** Level span of the display below the reference level (dB). */
export const DISPLAY_RANGE_DB = 90;

/** Colour table index (0 .. COLORMAP_SIZE - 1) of a level for a reference level at the top of the range. */
export function levelToLutIndex(levelDbm: number, refLevelDbm: number, rangeDb: number = DISPLAY_RANGE_DB): number {
  const unit = (levelDbm - (refLevelDbm - rangeDb)) / rangeDb;
  if (!(unit > 0)) return 0;
  if (unit >= 1) return COLORMAP_SIZE - 1;
  return Math.floor(unit * COLORMAP_SIZE);
}

/**
 * Bin of the highest level within `reachBins` of `bin` (the peak a click was aimed at).
 * Bins holding NaN (never observed) are skipped; returns `bin` when all are.
 */
export function nearestPeakBin(trace: Float32Array, bin: number, reachBins: number): number {
  let best = bin;
  let bestLevel = -Infinity;
  const from = Math.max(0, bin - reachBins);
  const to = Math.min(trace.length - 1, bin + reachBins);
  for (let i = from; i <= to; i += 1) {
    if (trace[i] > bestLevel) {
      bestLevel = trace[i];
      best = i;
    }
  }
  return best;
}

/**
 * Reference level that puts the strongest observed level about 10 dB below the top,
 * rounded to 10 dB. Returns `fallbackDbm` when nothing has been observed.
 */
export function autoRefLevelDbm(trace: Float32Array, fallbackDbm: number): number {
  let peak = -Infinity;
  for (let i = 0; i < trace.length; i += 1) if (trace[i] > peak) peak = trace[i];
  if (!Number.isFinite(peak)) return fallbackDbm;
  return Math.ceil((peak + 10) / 10) * 10;
}

/** -3 dB style width estimate around a peak: the run of bins within `dropDb` of the peak level, in bins. */
export function peakWidthBins(trace: Float32Array, peakBin: number, dropDb: number): number {
  const threshold = trace[peakBin] - dropDb;
  let low = peakBin;
  let high = peakBin;
  while (low > 0 && trace[low - 1] >= threshold) low -= 1;
  while (high < trace.length - 1 && trace[high + 1] >= threshold) high += 1;
  return high - low + 1;
}

/** The waterfall: a scrolling picture, newest row at the top. */
export class WaterfallView {
  readonly canvas: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D;
  private readonly row: ImageData;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = SPECTRUM_BIN_COUNT;
    this.canvas.height = WATERFALL_ROWS;
    this.canvas.className = 'spectrum-waterfall';
    const context = this.canvas.getContext('2d', { willReadFrequently: false });
    if (context === null) throw new Error('WaterfallView: no 2-D canvas context');
    this.context = context;
    this.row = context.createImageData(SPECTRUM_BIN_COUNT, 1);
    this.clear();
  }

  clear(): void {
    this.context.fillStyle = '#05070a';
    this.context.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }

  /**
   * Scrolls the history down one row and paints `levels` as the new top row.
   * Bins with NaN (not observed during the row) are drawn dark.
   */
  pushRow(levels: Float32Array, refLevelDbm: number): void {
    this.context.drawImage(this.canvas, 0, 0, SPECTRUM_BIN_COUNT, WATERFALL_ROWS - 1, 0, 1, SPECTRUM_BIN_COUNT, WATERFALL_ROWS - 1);
    const pixels = this.row.data;
    for (let bin = 0; bin < SPECTRUM_BIN_COUNT; bin += 1) {
      const level = levels[bin];
      const offset = bin * 4;
      if (Number.isNaN(level)) {
        pixels[offset] = 5;
        pixels[offset + 1] = 7;
        pixels[offset + 2] = 10;
      } else {
        const index = levelToLutIndex(level, refLevelDbm) * 3;
        pixels[offset] = VIRIDIS_LUT[index];
        pixels[offset + 1] = VIRIDIS_LUT[index + 1];
        pixels[offset + 2] = VIRIDIS_LUT[index + 2];
      }
      pixels[offset + 3] = 255;
    }
    this.context.putImageData(this.row, 0, 0);
  }
}

export interface TraceStyle {
  readonly background: string;
  readonly grid: string;
  readonly trace: string;
  readonly maxHold: string;
  readonly marker: string;
  readonly text: string;
}

/** Draws the spectrum trace (and optional max-hold trace and marker) on a canvas. */
export function drawTrace(
  canvas: HTMLCanvasElement,
  trace: Float32Array,
  maxHold: Float32Array | null,
  refLevelDbm: number,
  markerBin: number | null,
  highlight: { fromBin: number; toBin: number } | null,
  style: TraceStyle,
): void {
  const context = canvas.getContext('2d');
  if (context === null) return;
  const width = canvas.width;
  const height = canvas.height;
  context.fillStyle = style.background;
  context.fillRect(0, 0, width, height);

  const levelToY = (levelDbm: number): number => ((refLevelDbm - levelDbm) / DISPLAY_RANGE_DB) * height;
  const binToX = (bin: number): number => ((bin + 0.5) / SPECTRUM_BIN_COUNT) * width;

  if (highlight !== null) {
    context.fillStyle = 'rgba(255, 138, 61, 0.16)';
    const x0 = (highlight.fromBin / SPECTRUM_BIN_COUNT) * width;
    const x1 = ((highlight.toBin + 1) / SPECTRUM_BIN_COUNT) * width;
    context.fillRect(x0, 0, Math.max(2, x1 - x0), height);
  }

  // Grid: every 10 dB and every tenth of the span.
  context.strokeStyle = style.grid;
  context.lineWidth = 1;
  context.beginPath();
  for (let db = 10; db < DISPLAY_RANGE_DB; db += 10) {
    const y = Math.round((db / DISPLAY_RANGE_DB) * height) + 0.5;
    context.moveTo(0, y);
    context.lineTo(width, y);
  }
  for (let i = 1; i < 10; i += 1) {
    const x = Math.round((i / 10) * width) + 0.5;
    context.moveTo(x, 0);
    context.lineTo(x, height);
  }
  context.stroke();

  const stroke = (values: Float32Array, color: string): void => {
    context.strokeStyle = color;
    context.beginPath();
    let drawing = false;
    for (let bin = 0; bin < SPECTRUM_BIN_COUNT; bin += 1) {
      const level = values[bin];
      if (Number.isNaN(level)) {
        drawing = false;
        continue;
      }
      const x = binToX(bin);
      const y = Math.min(height, Math.max(0, levelToY(level)));
      if (drawing) context.lineTo(x, y);
      else context.moveTo(x, y);
      drawing = true;
    }
    context.stroke();
  };
  if (maxHold !== null) stroke(maxHold, style.maxHold);
  stroke(trace, style.trace);

  if (markerBin !== null) {
    const x = Math.round(binToX(markerBin)) + 0.5;
    context.strokeStyle = style.marker;
    context.setLineDash([4, 3]);
    context.beginPath();
    context.moveTo(x, 0);
    context.lineTo(x, height);
    context.stroke();
    context.setLineDash([]);
  }

  context.fillStyle = style.text;
  context.font = '10px ui-monospace, Menlo, monospace';
  context.textBaseline = 'top';
  for (let db = 0; db < DISPLAY_RANGE_DB; db += 20) {
    context.fillText(`${refLevelDbm - db}`, 3, (db / DISPLAY_RANGE_DB) * height + 2);
  }
}
