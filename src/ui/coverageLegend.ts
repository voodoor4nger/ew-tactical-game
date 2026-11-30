/**
 * Legend of the coverage heatmap for the sidebar: the colour bar of the SNR scale
 * (-10 to +30 dB, both ends clamped) with tick labels, and a marker at the selected
 * sensor's required SNR, which is where the Pd = 0.5 contour runs on the map.
 */
import {
  COLORMAP_SIZE,
  SNR_CLAMP_MAX_DB,
  SNR_CLAMP_MIN_DB,
  VIRIDIS_LUT,
  snrToUnit,
} from '../render/colormap';

/** SNR values that get a tick and a label (dB). */
export const LEGEND_TICKS_DB: readonly number[] = [-10, 0, 10, 20, 30];

/** Position of an SNR along the colour bar, in percent of its width (clamped to the bar). */
export function legendPositionPercent(snrDb: number): number {
  return snrToUnit(snrDb) * 100;
}

/** Tick label ("−10" with a real minus sign); the two ends say that everything beyond them has the end colour. */
export function legendTickLabel(snrDb: number): string {
  const signed = snrDb > 0 ? `+${snrDb}` : snrDb < 0 ? `−${-snrDb}` : '0';
  if (snrDb <= SNR_CLAMP_MIN_DB) return `≤ ${signed}`;
  if (snrDb >= SNR_CLAMP_MAX_DB) return `≥ ${signed}`;
  return signed;
}

export interface CoverageLegendInfo {
  readonly sensorId: string;
  readonly sensorTypeId: string;
  /** The sensor's required SNR (dB): the Pd = 0.5 level. */
  readonly snrReqDb: number;
  readonly threatId: string;
  /**
   * With shadowing on, the contour is drawn for the median (shadowing-free) SNR,
   * because the isoline of the speckled raster itself is unreadable.
   */
  readonly shadowingEnabled: boolean;
}

export interface CoverageLegend {
  readonly element: HTMLElement;
  /** Sets the title and moves the Pd = 0.5 marker. */
  update(info: CoverageLegendInfo): void;
  setVisible(visible: boolean): void;
}

function create(tag: string, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** The colour bar: one canvas pixel per table entry, stretched by CSS. */
function colorBar(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.className = 'coverage-legend-bar';
  canvas.width = COLORMAP_SIZE;
  canvas.height = 1;
  const context = canvas.getContext('2d');
  if (context) {
    const image = context.createImageData(COLORMAP_SIZE, 1);
    for (let i = 0; i < COLORMAP_SIZE; i += 1) {
      image.data[i * 4] = VIRIDIS_LUT[i * 3];
      image.data[i * 4 + 1] = VIRIDIS_LUT[i * 3 + 1];
      image.data[i * 4 + 2] = VIRIDIS_LUT[i * 3 + 2];
      image.data[i * 4 + 3] = 255;
    }
    context.putImageData(image, 0, 0);
  }
  return canvas;
}

/** Creates the legend (hidden until `setVisible(true)`). */
export function createCoverageLegend(): CoverageLegend {
  const element = create('div', 'coverage-legend');
  element.id = 'coverage-legend';
  element.hidden = true;

  const title = create('div', 'coverage-legend-title');

  const scale = create('div', 'coverage-legend-scale');
  const marker = create('div', 'coverage-legend-marker');
  marker.id = 'coverage-legend-marker';
  scale.append(colorBar(), marker);

  const ticks = create('div', 'coverage-legend-ticks');
  for (const tickDb of LEGEND_TICKS_DB) {
    const tick = create('span', 'coverage-legend-tick', legendTickLabel(tickDb));
    const percent = legendPositionPercent(tickDb);
    tick.style.left = `${percent}%`;
    if (percent === 0) tick.classList.add('is-first');
    if (percent === 100) tick.classList.add('is-last');
    ticks.append(tick);
  }

  const caption = create('div', 'coverage-legend-caption');
  const swatch = create('span', 'coverage-legend-swatch');
  const captionText = create('span', 'coverage-legend-caption-text');
  caption.append(swatch, captionText);

  element.append(title, scale, ticks, caption);

  return {
    element,
    update(info: CoverageLegendInfo): void {
      title.textContent = `How strongly ${info.sensorId} would hear ${info.threatId} from each point (signal over noise, dB)`;
      const percent = legendPositionPercent(info.snrReqDb);
      marker.style.left = `${percent}%`;
      marker.dataset.snrReqDb = String(info.snrReqDb);
      marker.title = `Pd = 0.5 at ${info.snrReqDb} dB`;
      captionText.textContent =
        `White line: where ${info.sensorTypeId} just detects it (${info.snrReqDb} dB). ` +
        'On the brighter side it is detected more often than not.' +
        (info.shadowingEnabled
          ? ' With shadowing on, the line follows the median SNR (shadowing left out); the colours include it.'
          : '');
    },
    setVisible(visible: boolean): void {
      element.hidden = !visible;
    },
  };
}
