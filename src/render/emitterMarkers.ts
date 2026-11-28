/**
 * Emitter markers and link lines on the map.
 *
 * The layer draws exactly the markers it is given (`setMarkers`): a hidden emitter
 * has no display object at all, so nothing about it can be seen, hovered or
 * clicked. Two containers are added to `parent` (scene.markers) with negative
 * z-indices, so both stay below the sensor markers:
 *
 *   link-lines       one thin line per detecting sensor / emitter pair, constant
 *                    width on screen (redrawn when the zoom changes), and on top
 *                    of them the INSPECTED link (the pair the link inspector
 *                    shows): a strong white line, solid when that sensor detects
 *                    the emitter and dashed when it does not. It is drawn for any
 *                    pair, detection or not.
 *   emitter-markers  one marker per shown emitter, scaled by 1 / camera.scale so it
 *                    is drawn in SCREEN pixels like the sensor markers
 *
 * Marker styles (sensors are cyan discs; emitters use the warm threat colour and
 * angular shapes):
 *   detected, ground     filled diamond
 *   detected, airborne   filled triangle pointing up
 *   undetected           the same outline, hollow and in a dimmed grey-brown
 *                        (ground truth only); the label says "undetected"
 *   selected             white ring; highlighted (hover): light ring
 * Next to the marker sits a label on a dark plate: the title, then detail lines.
 *
 * Interaction: a primary-button press on a marker reports `onSelect` and stops
 * propagation (the camera neither pans nor reports a map click); pointer over /
 * out report `onHover`. The link lines are not display objects of their own:
 * `linkAt` hit-tests a map position against them (the owner calls it from the
 * camera's click and hover events). The layer never changes the game state itself.
 */
import { Circle, Container, Graphics, Text } from 'pixi.js';
import type { FederatedPointerEvent } from 'pixi.js';
import type { Camera } from './camera';
import { nearestLink } from './linkHitTest';
import type { LinkSegment } from './linkHitTest';

// --- geometry, all in screen pixels -----------------------------------------
/** Centre to corner of the diamond. */
const DIAMOND_RADIUS_PX = 10;
/** Centre to corner of the airborne triangle. */
const TRIANGLE_RADIUS_PX = 12;
const RING_RADIUS_PX = 16.5;
const HIT_RADIUS_PX = 13;
/** Gap between the marker centre and the label plate. */
const LABEL_OFFSET_PX = 18;
const LABEL_PADDING_X_PX = 5;
const LABEL_PADDING_Y_PX = 3;
const LABEL_LINE_GAP_PX = 1;
/** A label keeps this far away from the centre of a point to avoid (a sensor marker). */
const LABEL_AVOID_MARGIN_PX = 14;
/** Screen widths of the link lines. */
const LINK_WIDTH_PX = 1.25;
const LINK_EMPHASIS_WIDTH_PX = 2.25;
const LINK_CASING_EXTRA_PX = 2;
/** The inspected link: width, and the dash pattern of a pair that is not a detection. */
const INSPECTED_WIDTH_PX = 3.25;
const INSPECTED_CASING_EXTRA_PX = 3.5;
const INSPECTED_DASH_PX = 10;
const INSPECTED_GAP_PX = 7;

// --- colours -----------------------------------------------------------------
/** The threat colour: --color-threat in style.css. */
export const THREAT_COLOR = 0xff8a3d;
/** Undetected (ground truth only) emitters: --color-threat-dim in style.css. */
export const THREAT_DIM_COLOR = 0xb39a8c;
const THREAT_DARK_COLOR = 0x241003;
const OUTLINE_COLOR = 0x02060a;
const RING_COLOR = 0xffffff;
const HIGHLIGHT_RING_COLOR = 0xffd9bd;
const INSPECTED_COLOR = 0xffffff;
const PLATE_COLOR = 0x070a0e;
const DETAIL_TEXT_COLOR = 0xe3e9f0;
const DETAIL_DIM_TEXT_COLOR = 0xa3afbc;
const LABEL_FONT_FAMILY = "ui-monospace, 'SF Mono', Menlo, Consolas, monospace";

/** What the layer needs to know to draw one emitter. */
export interface EmitterMarkerSpec {
  readonly id: string;
  readonly xM: number;
  readonly yM: number;
  /** First label line (the emitter label). */
  readonly title: string;
  /** Further label lines (best sensor and SNR, status, airborne height). */
  readonly detailLines: readonly string[];
  readonly airborne: boolean;
  /** False: drawn in the dimmed "undetected" style. */
  readonly detected: boolean;
}

/** One link line: a sensor that detects an emitter. */
export interface LinkLineSpec {
  readonly sensorId: string;
  readonly emitterId: string;
  readonly sensorXM: number;
  readonly sensorYM: number;
  readonly emitterXM: number;
  readonly emitterYM: number;
  /** The sensor is the emitter's best sensor: drawn a little stronger. */
  readonly best: boolean;
}

/** The link the inspector shows: drawn on top of the link lines, whether or not it is a detection. */
export interface InspectedLinkSpec {
  readonly sensorId: string;
  readonly emitterId: string;
  readonly sensorXM: number;
  readonly sensorYM: number;
  readonly emitterXM: number;
  readonly emitterYM: number;
  /** The sensor detects the emitter: solid line. False: dashed. */
  readonly detected: boolean;
}

export interface EmitterMarkerCallbacks {
  onSelect(id: string): void;
  /** The pointer entered the marker with this id, or left it (null). */
  onHover(id: string | null): void;
}

export interface EmitterMarkerLayerOptions {
  /** Container in world metres that receives the two sub-layers (scene.markers). */
  parent: Container;
  camera: Camera;
  callbacks: EmitterMarkerCallbacks;
}

/** One shown marker as the layer draws it now, for the debug probe. */
export interface EmitterMarkerSnapshot {
  readonly id: string;
  readonly xM: number;
  readonly yM: number;
  readonly style: 'detected' | 'undetected';
  readonly airborne: boolean;
  readonly title: string;
  readonly detailLines: readonly string[];
  readonly selected: boolean;
  readonly highlighted: boolean;
  /** Side of the marker the label plate sits on. */
  readonly labelSide: 'left' | 'right';
}

function textResolution(): number {
  // Sharp at any device pixel ratio: the marker is never magnified.
  return Math.max(2, Math.ceil(window.devicePixelRatio || 1));
}

class EmitterMarker {
  readonly root = new Container();
  readonly hit = new Container();
  private readonly glyph = new Graphics();
  private readonly plate = new Graphics();
  private readonly title: Text;
  private readonly detail: Text;
  private selectedFlag = false;
  private highlightedFlag = false;
  private side: 'left' | 'right' = 'right';
  /** Size of the label plate (px), set by `layoutLabel`. */
  private plateWidthPx = 0;
  private plateHeightPx = 0;
  spec: EmitterMarkerSpec;

  constructor(spec: EmitterMarkerSpec) {
    this.spec = spec;
    this.root.label = `emitter-${spec.id}`;
    const resolution = textResolution();
    this.title = new Text({
      text: '',
      style: { fontFamily: LABEL_FONT_FAMILY, fontSize: 11, fontWeight: '700', fill: THREAT_COLOR },
      resolution,
    });
    this.detail = new Text({
      text: '',
      style: { fontFamily: LABEL_FONT_FAMILY, fontSize: 11, fontWeight: '500', fill: DETAIL_TEXT_COLOR, lineHeight: 14 },
      resolution,
    });

    this.hit.label = 'hit';
    this.hit.eventMode = 'static';
    this.hit.cursor = 'pointer';
    this.hit.hitArea = new Circle(0, 0, HIT_RADIUS_PX);

    this.root.addChild(this.plate, this.title, this.detail, this.glyph, this.hit);
    this.apply(spec, true);
  }

  get selected(): boolean {
    return this.selectedFlag;
  }

  get highlighted(): boolean {
    return this.highlightedFlag;
  }

  get labelSide(): 'left' | 'right' {
    return this.side;
  }

  /** Width the label needs beside the marker centre (px). */
  get labelReachPx(): number {
    return LABEL_OFFSET_PX + this.plateWidthPx;
  }

  /** Height of the label plate (px); it is centred on the marker. */
  get labelHeightPx(): number {
    return this.plateHeightPx;
  }

  /** Takes over a new spec, redrawing only what changed. */
  apply(spec: EmitterMarkerSpec, force = false): void {
    const previous = this.spec;
    this.spec = spec;
    this.root.position.set(spec.xM, spec.yM);

    const detailText = spec.detailLines.join('\n');
    const styleChanged = force || spec.detected !== previous.detected || spec.airborne !== previous.airborne;
    const textChanged = force || spec.title !== this.title.text || detailText !== this.detail.text;
    if (textChanged) {
      this.title.text = spec.title;
      this.detail.text = detailText;
    }
    if (styleChanged) {
      this.title.style.fill = spec.detected ? THREAT_COLOR : THREAT_DIM_COLOR;
      this.detail.style.fill = spec.detected ? DETAIL_TEXT_COLOR : DETAIL_DIM_TEXT_COLOR;
      this.drawGlyph();
    }
    if (styleChanged || textChanged) this.layoutLabel();
  }

  setSelected(selected: boolean): void {
    if (selected === this.selectedFlag) return;
    this.selectedFlag = selected;
    this.root.zIndex = selected ? 1 : 0;
    this.drawGlyph();
  }

  setHighlighted(highlighted: boolean): void {
    if (highlighted === this.highlightedFlag) return;
    this.highlightedFlag = highlighted;
    this.drawGlyph();
  }

  setLabelSide(side: 'left' | 'right'): void {
    if (side === this.side) return;
    this.side = side;
    this.layoutLabel();
  }

  /** The marker's outline as a closed path on `glyph`, grown by `growPx`. */
  private outline(growPx: number): Graphics {
    if (this.spec.airborne) {
      const radiusPx = TRIANGLE_RADIUS_PX + growPx;
      // Pointing up, centred on its centroid.
      const halfWidthPx = radiusPx * Math.cos(Math.PI / 6);
      const baseYPx = radiusPx * Math.sin(Math.PI / 6);
      return this.glyph.poly([0, -radiusPx, halfWidthPx, baseYPx, -halfWidthPx, baseYPx], true);
    }
    const radiusPx = DIAMOND_RADIUS_PX + growPx;
    return this.glyph.poly([0, -radiusPx, radiusPx, 0, 0, radiusPx, -radiusPx, 0], true);
  }

  /** Each fill or stroke gets its own path: a PixiJS path is consumed by the paint call after it. */
  private drawGlyph(): void {
    const glyph = this.glyph;
    const detected = this.spec.detected;
    glyph.clear();

    if (this.selectedFlag || this.highlightedFlag) {
      const ringColor = this.selectedFlag ? RING_COLOR : HIGHLIGHT_RING_COLOR;
      const ringWidthPx = this.selectedFlag ? 2.5 : 1.5;
      glyph.circle(0, 0, RING_RADIUS_PX).stroke({ width: ringWidthPx + 2.5, color: OUTLINE_COLOR, alpha: 0.6 });
      glyph.circle(0, 0, RING_RADIUS_PX).stroke({ width: ringWidthPx, color: ringColor });
    }

    // Dark casing so the shape separates from the terrain and from the heatmap.
    this.outline(0).stroke({ width: 5, color: OUTLINE_COLOR, alpha: detected ? 0.6 : 0.45, join: 'round' });
    if (detected) {
      this.outline(0)
        .fill({ color: THREAT_COLOR })
        .stroke({ width: 1.5, color: THREAT_DARK_COLOR, join: 'round' });
      glyph.circle(0, this.spec.airborne ? 1 : 0, 2.5).fill({ color: THREAT_DARK_COLOR });
    } else {
      this.outline(0)
        .fill({ color: PLATE_COLOR, alpha: 0.45 })
        .stroke({ width: 2, color: THREAT_DIM_COLOR, join: 'round' });
    }
  }

  /** Positions the two text blocks and the plate behind them on the current side. */
  private layoutLabel(): void {
    const hasDetail = this.detail.text !== '';
    const titleWidthPx = this.title.width;
    const titleHeightPx = this.title.height;
    const detailWidthPx = hasDetail ? this.detail.width : 0;
    const detailHeightPx = hasDetail ? this.detail.height : 0;
    this.detail.visible = hasDetail;

    const contentWidthPx = Math.max(titleWidthPx, detailWidthPx);
    const contentHeightPx = titleHeightPx + (hasDetail ? LABEL_LINE_GAP_PX + detailHeightPx : 0);
    const plateWidthPx = Math.ceil(contentWidthPx + 2 * LABEL_PADDING_X_PX);
    const plateHeightPx = Math.ceil(contentHeightPx + 2 * LABEL_PADDING_Y_PX);
    this.plateWidthPx = plateWidthPx;
    this.plateHeightPx = plateHeightPx;

    const plateXPx = this.side === 'right' ? LABEL_OFFSET_PX : -LABEL_OFFSET_PX - plateWidthPx;
    const plateYPx = -Math.round(plateHeightPx / 2);
    const textXPx = plateXPx + LABEL_PADDING_X_PX;
    this.title.position.set(textXPx, plateYPx + LABEL_PADDING_Y_PX);
    this.detail.position.set(textXPx, plateYPx + LABEL_PADDING_Y_PX + titleHeightPx + LABEL_LINE_GAP_PX);

    const detected = this.spec.detected;
    this.plate
      .clear()
      .roundRect(plateXPx, plateYPx, plateWidthPx, plateHeightPx, 3)
      .fill({ color: PLATE_COLOR, alpha: detected ? 0.84 : 0.76 })
      .stroke({ width: 1, color: detected ? THREAT_COLOR : THREAT_DIM_COLOR, alpha: detected ? 0.55 : 0.4 });
  }

  destroy(): void {
    // Children and their graphics contexts included. Without `context: true` PixiJS keeps a
    // destroyed Graphics' context (and its GPU geometry) until the renderer's garbage collector
    // gets to it; the text textures go with the Text objects.
    this.root.destroy({ children: true, context: true });
  }
}

export class EmitterMarkerLayer {
  private readonly camera: Camera;
  private readonly callbacks: EmitterMarkerCallbacks;
  private readonly linkContainer = new Container();
  private readonly linkGraphics = new Graphics();
  private readonly markerContainer = new Container();
  private readonly markers = new Map<string, EmitterMarker>();
  private links: readonly LinkLineSpec[] = [];
  private inspected: InspectedLinkSpec | null = null;
  /** World positions the labels should not cover (the sensor markers). */
  private avoidPoints: readonly { readonly xM: number; readonly yM: number }[] = [];
  private selectedId: string | null = null;
  private highlightedId: string | null = null;
  /** Marker the pointer is over, to report the leave when that marker goes away. */
  private pointerOverId: string | null = null;
  private interactiveFlag = true;
  /** Camera scale the link lines were last drawn for. */
  private linkScale = Number.NaN;
  private readonly disposers: Array<() => void> = [];

  constructor(options: EmitterMarkerLayerOptions) {
    this.camera = options.camera;
    this.callbacks = options.callbacks;

    // Below the sensor markers (z-index 0 and 1), links below the emitters.
    options.parent.sortableChildren = true;
    this.linkContainer.label = 'link-lines';
    this.linkContainer.zIndex = -2;
    this.linkContainer.addChild(this.linkGraphics);
    this.markerContainer.label = 'emitter-markers';
    this.markerContainer.zIndex = -1;
    this.markerContainer.sortableChildren = true;
    options.parent.addChild(this.linkContainer, this.markerContainer);

    this.disposers.push(this.camera.onChange(() => this.onCameraChange()));
  }

  /** Number of markers shown. */
  get count(): number {
    return this.markers.size;
  }

  /** The shown markers, in the order they were last given. */
  get shown(): EmitterMarkerSnapshot[] {
    return [...this.markers.values()].map((marker) => ({
      id: marker.spec.id,
      xM: marker.spec.xM,
      yM: marker.spec.yM,
      style: marker.spec.detected ? 'detected' : 'undetected',
      airborne: marker.spec.airborne,
      title: marker.spec.title,
      detailLines: [...marker.spec.detailLines],
      selected: marker.selected,
      highlighted: marker.highlighted,
      labelSide: marker.labelSide,
    }));
  }

  /** The link lines drawn now. */
  get shownLinks(): readonly LinkLineSpec[] {
    return this.links;
  }

  /** False: the markers ignore the pointer (a click goes to the map, for example to place a sensor). */
  get interactive(): boolean {
    return this.interactiveFlag;
  }

  set interactive(interactive: boolean) {
    if (interactive === this.interactiveFlag) return;
    this.interactiveFlag = interactive;
    for (const marker of this.markers.values()) marker.hit.eventMode = interactive ? 'static' : 'none';
    if (!interactive) this.leavePointer(this.pointerOverId);
  }

  /**
   * Shows exactly these emitters: markers of other ids are destroyed, new ids get a
   * marker, existing ones are updated in place.
   */
  setMarkers(specs: readonly EmitterMarkerSpec[]): void {
    const wanted = new Set(specs.map((spec) => spec.id));
    for (const [id, marker] of this.markers) {
      if (wanted.has(id)) continue;
      this.markers.delete(id);
      marker.destroy();
      this.leavePointer(id);
    }
    // Re-inserted in the given order, so `shown` follows it.
    const previous = new Map(this.markers);
    this.markers.clear();
    for (const spec of specs) {
      let marker = previous.get(spec.id);
      if (marker) {
        marker.apply(spec);
        this.placeLabel(marker);
      } else {
        marker = this.createMarker(spec);
        this.markerContainer.addChild(marker.root);
      }
      this.markers.set(spec.id, marker);
    }
  }

  /**
   * World positions the labels should not cover (the sensor markers, which are
   * drawn on top): a label moves to the other side of its marker when that helps.
   */
  setAvoidPoints(points: readonly { readonly xM: number; readonly yM: number }[]): void {
    this.avoidPoints = points.map((point) => ({ xM: point.xM, yM: point.yM }));
    for (const marker of this.markers.values()) this.placeLabel(marker);
  }

  /** Draws exactly these link lines. */
  setLinks(links: readonly LinkLineSpec[]): void {
    this.links = links.map((link) => ({ ...link }));
    this.drawLinks();
  }

  /** The link the inspector shows (null: none). Drawn on top of the link lines. */
  setInspectedLink(link: InspectedLinkSpec | null): void {
    const previous = this.inspected;
    if (
      previous === link ||
      (previous !== null &&
        link !== null &&
        previous.sensorId === link.sensorId &&
        previous.emitterId === link.emitterId &&
        previous.sensorXM === link.sensorXM &&
        previous.sensorYM === link.sensorYM &&
        previous.emitterXM === link.emitterXM &&
        previous.emitterYM === link.emitterYM &&
        previous.detected === link.detected)
    ) {
      return;
    }
    this.inspected = link === null ? null : { ...link };
    this.drawLinks();
  }

  /** The inspected link drawn now, or null. */
  get inspectedLink(): InspectedLinkSpec | null {
    return this.inspected;
  }

  /**
   * The link line under a map position (world metres), or null: the nearest line
   * within `tolerancePx` screen pixels. The inspected link counts as a line too.
   */
  linkAt(xM: number, yM: number, tolerancePx: number): { sensorId: string; emitterId: string } | null {
    const candidates: Array<LinkLineSpec | InspectedLinkSpec> = [...this.links];
    if (this.inspected !== null) candidates.push(this.inspected);
    const hit = nearestLink(candidates, xM, yM, tolerancePx / this.camera.scale);
    return hit === null ? null : { sensorId: hit.sensorId, emitterId: hit.emitterId };
  }

  /** Marks the marker with this id as selected (null: none). */
  setSelected(id: string | null): void {
    if (id === this.selectedId) return;
    this.selectedId = id;
    for (const [markerId, marker] of this.markers) marker.setSelected(markerId === id);
    this.drawLinks();
  }

  /** Highlights the marker with this id, for a hovered list row or marker (null: none). */
  setHighlighted(id: string | null): void {
    if (id === this.highlightedId) return;
    this.highlightedId = id;
    for (const [markerId, marker] of this.markers) marker.setHighlighted(markerId === id);
    this.drawLinks();
  }

  destroy(): void {
    for (const dispose of this.disposers.splice(0)) dispose();
    for (const marker of this.markers.values()) marker.destroy();
    this.markers.clear();
    this.links = [];
    this.inspected = null;
    this.linkContainer.destroy({ children: true, context: true });
    this.markerContainer.destroy({ children: true, context: true });
  }

  private createMarker(spec: EmitterMarkerSpec): EmitterMarker {
    const marker = new EmitterMarker(spec);
    marker.root.scale.set(1 / this.camera.scale);
    marker.setSelected(spec.id === this.selectedId);
    marker.setHighlighted(spec.id === this.highlightedId);
    marker.hit.eventMode = this.interactiveFlag ? 'static' : 'none';
    this.placeLabel(marker);

    marker.hit.on('pointerdown', (event: FederatedPointerEvent) => {
      if (event.button !== 0) return;
      event.stopPropagation();
      this.callbacks.onSelect(spec.id);
    });
    marker.hit.on('pointerover', () => {
      this.pointerOverId = spec.id;
      this.callbacks.onHover(spec.id);
    });
    marker.hit.on('pointerout', () => this.leavePointer(spec.id));
    return marker;
  }

  /** Reports the pointer leaving marker `id` if it was over it. */
  private leavePointer(id: string | null): void {
    if (id === null || this.pointerOverId !== id) return;
    this.pointerOverId = null;
    this.callbacks.onHover(null);
  }

  /**
   * Chooses the side of the marker for the label: the right, unless the label would
   * run out of the viewport there or would cover more avoid points than on the left.
   */
  private placeLabel(marker: EmitterMarker): void {
    const screen = this.camera.worldToScreen(marker.spec.xM, marker.spec.yM);
    const reachPx = marker.labelReachPx;
    const fitsRight = screen.xPx + reachPx <= this.camera.viewportWidthPx - 4;
    const fitsLeft = screen.xPx - reachPx >= 4;
    if (fitsRight !== fitsLeft) {
      marker.setLabelSide(fitsRight ? 'right' : 'left');
      return;
    }

    const halfHeightPx = marker.labelHeightPx / 2 + LABEL_AVOID_MARGIN_PX;
    let coveredRight = 0;
    let coveredLeft = 0;
    for (const point of this.avoidPoints) {
      const pointPx = this.camera.worldToScreen(point.xM, point.yM);
      const dxPx = pointPx.xPx - screen.xPx;
      if (Math.abs(pointPx.yPx - screen.yPx) > halfHeightPx) continue;
      const distancePx = Math.abs(dxPx);
      if (distancePx < LABEL_OFFSET_PX - LABEL_AVOID_MARGIN_PX || distancePx > reachPx + LABEL_AVOID_MARGIN_PX) continue;
      if (dxPx > 0) coveredRight += 1;
      else coveredLeft += 1;
    }
    marker.setLabelSide(coveredLeft < coveredRight ? 'left' : 'right');
  }

  private onCameraChange(): void {
    const scale = 1 / this.camera.scale;
    for (const marker of this.markers.values()) {
      marker.root.scale.set(scale);
      this.placeLabel(marker);
    }
    if (this.camera.scale !== this.linkScale) this.drawLinks();
  }

  /**
   * A link line is drawn stronger for the hovered emitter and for the selected one.
   * While a link is inspected only that link stands out for the selected emitter:
   * its other links keep the ordinary style.
   */
  private isEmphasised(link: LinkLineSpec): boolean {
    if (link.emitterId === this.highlightedId) return true;
    return this.inspected === null && link.emitterId === this.selectedId;
  }

  /** Redraws the link lines in world metres with widths that give constant screen widths. */
  private drawLinks(): void {
    const graphics = this.linkGraphics;
    const metresPerPx = 1 / this.camera.scale;
    this.linkScale = this.camera.scale;
    graphics.clear();
    const segment = (link: LinkSegment): Graphics =>
      graphics.moveTo(link.sensorXM, link.sensorYM).lineTo(link.emitterXM, link.emitterYM);

    // All casings first, so no casing darkens another line.
    for (const link of this.links) {
      const emphasised = this.isEmphasised(link);
      const widthPx = emphasised ? LINK_EMPHASIS_WIDTH_PX : LINK_WIDTH_PX;
      segment(link).stroke({
        width: (widthPx + LINK_CASING_EXTRA_PX) * metresPerPx,
        color: OUTLINE_COLOR,
        alpha: emphasised ? 0.5 : 0.28,
        cap: 'round',
      });
    }
    for (const link of this.links) {
      const emphasised = this.isEmphasised(link);
      segment(link).stroke({
        width: (emphasised ? LINK_EMPHASIS_WIDTH_PX : LINK_WIDTH_PX) * metresPerPx,
        color: emphasised ? HIGHLIGHT_RING_COLOR : THREAT_COLOR,
        alpha: emphasised ? 1 : link.best ? 0.85 : 0.5,
        cap: 'round',
      });
    }

    // The inspected link on top: dark casing, then the white core (dashed for a pair that is not a detection).
    const inspected = this.inspected;
    if (inspected === null) return;
    const dxM = inspected.emitterXM - inspected.sensorXM;
    const dyM = inspected.emitterYM - inspected.sensorYM;
    const lengthM = Math.hypot(dxM, dyM);
    if (!(lengthM > 0)) return;
    segment(inspected).stroke({
      width: (INSPECTED_WIDTH_PX + INSPECTED_CASING_EXTRA_PX) * metresPerPx,
      color: OUTLINE_COLOR,
      alpha: 0.6,
      cap: 'round',
    });
    if (inspected.detected) {
      segment(inspected).stroke({ width: INSPECTED_WIDTH_PX * metresPerPx, color: INSPECTED_COLOR, cap: 'round' });
      return;
    }
    const dashM = INSPECTED_DASH_PX * metresPerPx;
    const periodM = dashM + INSPECTED_GAP_PX * metresPerPx;
    // The pattern is centred, so both ends of the line start with the same piece of dash.
    const dashCount = Math.max(1, Math.round((lengthM + periodM - dashM) / periodM));
    const offsetM = (lengthM - (dashCount * periodM - (periodM - dashM))) / 2;
    for (let index = 0; index < dashCount; index += 1) {
      const startM = Math.max(0, offsetM + index * periodM);
      const endM = Math.min(lengthM, offsetM + index * periodM + dashM);
      if (!(endM > startM)) continue;
      graphics
        .moveTo(inspected.sensorXM + (dxM * startM) / lengthM, inspected.sensorYM + (dyM * startM) / lengthM)
        .lineTo(inspected.sensorXM + (dxM * endM) / lengthM, inspected.sensorYM + (dyM * endM) / lengthM);
    }
    graphics.stroke({ width: INSPECTED_WIDTH_PX * metresPerPx, color: INSPECTED_COLOR, cap: 'butt' });
  }
}
