/**
 * Status bar along the bottom of the map: hover read-out on the left (position,
 * cell, elevation, land cover), an optional message in the middle, and the map
 * facts (zoom, seed, size) on the right.
 */
import { LAND_COVER_NAMES } from '../data/types';
import type { Terrain } from '../data/types';
import { isInsideMap, mapHeightM, mapWidthM, worldToCol, worldToRow } from '../terrain/sample';
import type { MapPointerEvent } from '../render/camera';
import type { AppContext } from './appContext';

/** Shown in place of a value when the pointer is off the map. */
export const NO_VALUE_TEXT = '–';

/** What the status bar shows for one map position. */
export interface HoverReadout {
  readonly xM: number;
  readonly yM: number;
  readonly col: number;
  readonly row: number;
  /** Elevation of the hovered cell (the raster value, not interpolated) (m). */
  readonly elevationM: number;
  readonly landCover: number;
  readonly landCoverName: string;
}

/** Read-out for a world position, or null when it is outside the map. Pure. */
export function hoverReadout(terrain: Terrain, xM: number, yM: number): HoverReadout | null {
  if (!isInsideMap(terrain, xM, yM)) return null;
  const col = worldToCol(terrain, xM);
  const row = worldToRow(terrain, yM);
  const index = row * terrain.widthCells + col;
  const landCover = terrain.landCover[index];
  return {
    xM,
    yM,
    col,
    row,
    elevationM: terrain.elevationM[index],
    landCover,
    landCoverName: LAND_COVER_NAMES[landCover] ?? `class ${landCover}`,
  };
}

function field(parent: HTMLElement, name: string, caption: string, extraClass = ''): HTMLElement {
  const wrapper = document.createElement('span');
  wrapper.className = `status-field ${extraClass}`.trim();
  if (caption) {
    const captionElement = document.createElement('span');
    captionElement.className = 'status-caption';
    captionElement.textContent = caption;
    wrapper.append(captionElement);
  }
  const value = document.createElement('span');
  value.className = 'status-value';
  value.dataset.field = name;
  value.textContent = NO_VALUE_TEXT;
  wrapper.append(value);
  parent.append(wrapper);
  return value;
}

export class StatusBar {
  private readonly xValue: HTMLElement;
  private readonly yValue: HTMLElement;
  private readonly cellValue: HTMLElement;
  private readonly elevationValue: HTMLElement;
  private readonly coverValue: HTMLElement;
  private readonly messageElement: HTMLElement;
  private readonly scaleValue: HTMLElement;
  private readonly seedValue: HTMLElement;
  private readonly sizeValue: HTMLElement;

  /** @param element  the #status-bar container; its previous content is replaced */
  constructor(readonly element: HTMLElement) {
    const hover = document.createElement('div');
    hover.className = 'status-group status-hover';
    this.xValue = field(hover, 'x', 'X', 'status-coordinate');
    this.yValue = field(hover, 'y', 'Y', 'status-coordinate');
    this.cellValue = field(hover, 'cell', 'cell', 'status-cell');
    this.elevationValue = field(hover, 'elevation', 'elev', 'status-elevation');
    this.coverValue = field(hover, 'cover', '', 'status-cover');

    this.messageElement = document.createElement('div');
    this.messageElement.className = 'status-group status-message';
    this.messageElement.dataset.field = 'message';

    const facts = document.createElement('div');
    facts.className = 'status-group status-facts';
    this.scaleValue = field(facts, 'scale', 'zoom');
    this.seedValue = field(facts, 'seed', 'seed');
    this.sizeValue = field(facts, 'size', 'map');

    element.replaceChildren(hover, this.messageElement, facts);
  }

  /** Shows the hover read-out, or dashes for `null` (pointer off the map). */
  setHover(readout: HoverReadout | null): void {
    if (!readout) {
      this.xValue.textContent = NO_VALUE_TEXT;
      this.yValue.textContent = NO_VALUE_TEXT;
      this.cellValue.textContent = NO_VALUE_TEXT;
      this.elevationValue.textContent = NO_VALUE_TEXT;
      this.coverValue.textContent = NO_VALUE_TEXT;
      return;
    }
    this.xValue.textContent = `${Math.floor(readout.xM)} m`;
    this.yValue.textContent = `${Math.floor(readout.yM)} m`;
    this.cellValue.textContent = `${readout.col}, ${readout.row}`;
    this.elevationValue.textContent = `${readout.elevationM.toFixed(1)} m`;
    this.coverValue.textContent = readout.landCoverName;
  }

  /** Shows the seed and the size of the map. */
  setMapInfo(terrain: Terrain): void {
    const widthKm = mapWidthM(terrain) / 1000;
    const heightKm = mapHeightM(terrain) / 1000;
    this.seedValue.textContent = String(terrain.seed);
    this.sizeValue.textContent =
      `${terrain.widthCells} × ${terrain.heightCells} cells, ` +
      `${widthKm.toFixed(2)} × ${heightKm.toFixed(2)} km, ${terrain.cellSizeM} m/cell`;
  }

  /** Shows the current zoom as metres per screen pixel. */
  setScale(metresPerPx: number): void {
    this.scaleValue.textContent = `${metresPerPx.toFixed(1)} m/px`;
  }

  /** Free-form message in the middle of the bar (progress, hints). Empty string clears it. */
  setMessage(text: string): void {
    this.messageElement.textContent = text;
  }
}

/**
 * Keeps the app's status bar in sync with the camera and the terrain: hover
 * read-out, zoom and map facts.
 */
export function connectStatusBar(context: AppContext): void {
  const { statusBar, camera } = context;
  let lastHover: MapPointerEvent | null = null;

  const showHover = (): void => {
    statusBar.setHover(lastHover ? hoverReadout(context.terrain, lastHover.xM, lastHover.yM) : null);
  };

  camera.onHover((event) => {
    lastHover = event;
    showHover();
  });
  camera.onChange(() => statusBar.setScale(camera.metresPerPx));
  context.onTerrainChanged((terrain) => {
    statusBar.setMapInfo(terrain);
    showHover();
  });
  statusBar.setScale(camera.metresPerPx);
  statusBar.setMapInfo(context.terrain);
}
