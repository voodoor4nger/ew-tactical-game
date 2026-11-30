/**
 * Status bar along the bottom of the map: hover read-out on the left (position,
 * cell, elevation, land cover, plus what the shown overlay says about the hovered
 * cell), an optional message in the middle, and the map facts (zoom, seed, size)
 * on the right.
 */
import { ARCHETYPE_NAMES, BIOME_NAMES } from '../terrain/landforms';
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

/** One extra field of the hover read-out, supplied by a feature (see `StatusBar.setOverlayReadout`). */
export interface StatusItem {
  /** Field name: `data-field` of the value element and part of its CSS class (`status-<name>`). */
  readonly name: string;
  /** Short caption in front of the value, for example 'snr'. */
  readonly caption: string;
  readonly text: string;
}

/** SNR for the read-out: one decimal, "12.3 dB". */
export function formatSnrDb(snrDb: number): string {
  return Number.isFinite(snrDb) ? `${snrDb.toFixed(1)} dB` : NO_VALUE_TEXT;
}

/** Probability of detection for the read-out: two decimals, "0.82". */
export function formatPd(pd: number): string {
  return Number.isFinite(pd) ? pd.toFixed(2) : NO_VALUE_TEXT;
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

const ARCHETYPE_LABELS: Readonly<Record<string, string>> = ARCHETYPE_NAMES;
const BIOME_LABELS: Readonly<Record<string, string>> = BIOME_NAMES;

export class StatusBar {
  private readonly xValue: HTMLElement;
  private readonly yValue: HTMLElement;
  private readonly cellValue: HTMLElement;
  private readonly elevationValue: HTMLElement;
  private readonly coverValue: HTMLElement;
  private readonly overlayGroup: HTMLElement;
  /** Value elements of the overlay read-out, in order, with the names they were built for. */
  private overlayValues: HTMLElement[] = [];
  private overlayNames = '';
  private readonly messageElement: HTMLElement;
  private readonly scaleValue: HTMLElement;
  private readonly seedValue: HTMLElement;
  private readonly sizeValue: HTMLElement;
  private worldFactsVisible = true;
  private mapText = { player: '', seed: '', size: '' };

  /** @param element  the #status-bar container; its previous content is replaced */
  constructor(readonly element: HTMLElement) {
    const hover = document.createElement('div');
    hover.className = 'status-group status-hover';
    this.xValue = field(hover, 'x', 'X', 'status-coordinate');
    this.yValue = field(hover, 'y', 'Y', 'status-coordinate');
    this.cellValue = field(hover, 'cell', 'cell', 'status-cell');
    this.elevationValue = field(hover, 'elevation', 'elev', 'status-elevation');
    this.coverValue = field(hover, 'cover', '', 'status-cover');
    this.overlayGroup = document.createElement('span');
    this.overlayGroup.className = 'status-group status-overlay';
    this.overlayGroup.hidden = true;
    hover.append(this.overlayGroup);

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

  /**
   * Shows what the visible overlay says about the hovered cell, after the land
   * cover: for example SNR and Pd of the coverage heatmap. An empty list removes
   * the fields. The elements are rebuilt only when the set of names changes.
   */
  setOverlayReadout(items: readonly StatusItem[]): void {
    const names = items.map((item) => item.name).join(' ');
    if (names !== this.overlayNames) {
      this.overlayNames = names;
      this.overlayGroup.replaceChildren();
      this.overlayValues = items.map((item) =>
        field(this.overlayGroup, item.name, item.caption, `status-${item.name}`),
      );
      this.overlayGroup.hidden = items.length === 0;
    }
    items.forEach((item, index) => {
      const value = this.overlayValues[index];
      if (value.textContent !== item.text) value.textContent = item.text;
    });
  }

  /** Shows the seed and the size of the map. */
  setMapInfo(terrain: Terrain): void {
    const widthKm = mapWidthM(terrain) / 1000;
    const heightKm = mapHeightM(terrain) / 1000;
    // The landform and biome follow the seed (see src/terrain/landforms.ts).
    const character = [terrain.archetype, terrain.biome]
      .map((id, index) => (id === undefined ? undefined : (index === 0 ? ARCHETYPE_LABELS : BIOME_LABELS)[id] ?? id))
      .filter((label): label is string => label !== undefined);
    const km = `${widthKm.toFixed(1)} × ${heightKm.toFixed(1)} km`;
    this.mapText = {
      player: character.length > 0 ? `${character.join(', ')}, ${km}` : km,
      seed: character.length > 0 ? `${terrain.seed} (${character.join(', ')})` : String(terrain.seed),
      size:
        `${terrain.widthCells} × ${terrain.heightCells} cells, ` +
        `${widthKm.toFixed(2)} × ${heightKm.toFixed(2)} km, ${terrain.cellSizeM} m/cell`,
    };
    this.renderMapInfo();
  }

  private renderMapInfo(): void {
    // Playing: what kind of ground and how big. Building a world: the seed and the grid as well.
    this.seedValue.textContent = this.mapText.seed;
    this.sizeValue.textContent = this.worldFactsVisible ? this.mapText.size : this.mapText.player;
  }

  /**
   * Shows or hides the facts about the generated world (cell index under the pointer,
   * seed, grid size). They matter when building a scenario, not when playing one;
   * the kind of ground and the size of the map in km stay.
   */
  setWorldFactsVisible(visible: boolean): void {
    this.worldFactsVisible = visible;
    for (const value of [this.cellValue, this.seedValue]) {
      const item = value.parentElement;
      if (item !== null) item.hidden = !visible;
    }
    this.renderMapInfo();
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
