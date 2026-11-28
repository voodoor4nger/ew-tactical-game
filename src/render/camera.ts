/**
 * Map camera: owns the transform of the world container (whose local
 * coordinates are world metres) and turns pointer input into pan, zoom, click
 * and hover.
 *
 *   screen px = world metres * scale + offset        (north up, +x right, +y down)
 *
 * Screen coordinates are CSS pixels relative to the top-left corner of the
 * canvas, the same space as PixiJS `event.global` and `app.screen`.
 *
 * Input wiring
 *  - Pan: PixiJS federated pointer events on the stage. A pointerdown reaches the
 *    stage only if no interactive child stopped its propagation, so a sprite
 *    that handles its own drag calls `event.stopPropagation()` in its pointerdown
 *    handler and the camera then neither pans nor reports a click.
 *  - Zoom: a non-passive DOM wheel listener on the canvas, zooming about the cursor.
 *  - Hover: DOM pointermove / pointerleave on the canvas.
 *  - The browser context menu is suppressed on the canvas.
 *  - Cursor over the bare map: `idleCursor` ('grab' by default; a placement mode
 *    sets 'crosshair'), 'grabbing' while panning. An interactive display object
 *    that runs its own drag takes the cursor with `setCursorOverride`.
 */
import type { Application, Container, FederatedPointerEvent } from 'pixi.js';
import { Emitter } from './emitter';
import type { Unsubscribe } from './emitter';

/** Closest zoom: metres of world per screen pixel. */
export const MIN_METRES_PER_PX = 3;
/** Margin kept around the map by `fit()` (px on each side). */
export const FIT_MARGIN_PX = 24;
/** A press-drag-release that moved at least this far is a pan, not a click (px). */
export const CLICK_MOVE_TOLERANCE_PX = 4;
/** Zoom factor per wheel pixel is exp(-deltaY * WHEEL_ZOOM_RATE). */
const WHEEL_ZOOM_RATE = 0.0015;
/** Time constant of the zoom easing (ms). */
const ZOOM_EASE_MS = 70;

export interface ScreenPoint {
  xPx: number;
  yPx: number;
}

export interface WorldPoint {
  xM: number;
  yM: number;
}

/** A pointer position on the map view, reported to click and hover listeners. */
export interface MapPointerEvent {
  /** World position (m). May lie outside the map rectangle: see `insideMap`. */
  readonly xM: number;
  readonly yM: number;
  /** Screen position (CSS px relative to the canvas). */
  readonly xPx: number;
  readonly yPx: number;
  /** True when (xM, yM) is inside the map rectangle. */
  readonly insideMap: boolean;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
}

export interface CameraOptions {
  /** The PixiJS application (stage, canvas, screen size, ticker and resize events are taken from it). */
  app: Application;
  /** Container whose local coordinates are world metres; the camera sets its position and scale. */
  world: Container;
  mapWidthM: number;
  mapHeightM: number;
}

interface ModifierKeys {
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
}

const NO_MODIFIERS: ModifierKeys = { shiftKey: false, ctrlKey: false, altKey: false };

export class Camera {
  private readonly app: Application;
  private readonly world: Container;
  private readonly canvas: HTMLCanvasElement;
  private mapWidthM: number;
  private mapHeightM: number;

  /** Screen px per world metre. */
  private scalePxPerM = 1;
  /** Screen position of the world origin (px). */
  private offsetXPx = 0;
  private offsetYPx = 0;
  private viewWidthPx: number;
  private viewHeightPx: number;
  /** True while the view is the one `fit()` produced; a resize then re-fits. */
  private fitted = false;

  // Zoom easing state.
  private targetScalePxPerM = 1;
  private zoomAnchorXPx = 0;
  private zoomAnchorYPx = 0;

  // Pan / click state.
  private pressed = false;
  private dragging = false;
  private pressXPx = 0;
  private pressYPx = 0;
  private lastDragXPx = 0;
  private lastDragYPx = 0;

  // Cursor state.
  private idleCursorName = 'grab';
  private cursorOverride: string | null = null;

  /** Last pointer position over the canvas (px), or null when the pointer is elsewhere. */
  private hoverPx: ScreenPoint | null = null;
  private hoverModifiers: ModifierKeys = NO_MODIFIERS;

  private readonly changeEmitter = new Emitter<Camera>();
  private readonly clickEmitter = new Emitter<MapPointerEvent>();
  private readonly hoverEmitter = new Emitter<MapPointerEvent | null>();
  private readonly disposers: Array<() => void> = [];

  constructor(options: CameraOptions) {
    this.app = options.app;
    this.world = options.world;
    this.canvas = options.app.canvas;
    this.mapWidthM = options.mapWidthM;
    this.mapHeightM = options.mapHeightM;
    this.viewWidthPx = this.app.screen.width;
    this.viewHeightPx = this.app.screen.height;

    this.bindStageEvents();
    this.bindCanvasEvents();
    this.bindResize();
    this.bindTicker();
    this.fit();
  }

  // -------------------------------------------------------------------------
  // Read-only state
  // -------------------------------------------------------------------------

  /** Screen pixels per world metre. */
  get scale(): number {
    return this.scalePxPerM;
  }

  /** World metres per screen pixel (1 / scale). */
  get metresPerPx(): number {
    return 1 / this.scalePxPerM;
  }

  /** Smallest allowed scale: the whole map fits the viewport with the fit margin. */
  get minScale(): number {
    const usableWidthPx = Math.max(16, this.viewWidthPx - 2 * FIT_MARGIN_PX);
    const usableHeightPx = Math.max(16, this.viewHeightPx - 2 * FIT_MARGIN_PX);
    const fitScale = Math.min(usableWidthPx / this.mapWidthM, usableHeightPx / this.mapHeightM);
    return Math.min(fitScale, this.maxScale);
  }

  /** Largest allowed scale (closest zoom). */
  get maxScale(): number {
    return 1 / MIN_METRES_PER_PX;
  }

  get viewportWidthPx(): number {
    return this.viewWidthPx;
  }

  get viewportHeightPx(): number {
    return this.viewHeightPx;
  }

  /** True while a pan drag is in progress. */
  get isDragging(): boolean {
    return this.dragging;
  }

  /** CSS cursor shown over the bare map while nothing is being dragged. Default 'grab'. */
  get idleCursor(): string {
    return this.idleCursorName;
  }

  set idleCursor(cursor: string) {
    if (cursor === this.idleCursorName) return;
    this.idleCursorName = cursor;
    this.refreshCursor();
  }

  /**
   * Forces a cursor over the bare map until it is cleared with `null`. For display
   * objects that run their own drag (the pointer may leave the object meanwhile).
   */
  setCursorOverride(cursor: string | null): void {
    if (cursor === this.cursorOverride) return;
    this.cursorOverride = cursor;
    this.refreshCursor();
  }

  worldToScreen(xM: number, yM: number): ScreenPoint {
    return {
      xPx: xM * this.scalePxPerM + this.offsetXPx,
      yPx: yM * this.scalePxPerM + this.offsetYPx,
    };
  }

  screenToWorld(xPx: number, yPx: number): WorldPoint {
    return {
      xM: (xPx - this.offsetXPx) / this.scalePxPerM,
      yM: (yPx - this.offsetYPx) / this.scalePxPerM,
    };
  }

  /** True when the world position lies inside the map rectangle. */
  isInsideMap(xM: number, yM: number): boolean {
    return xM >= 0 && yM >= 0 && xM < this.mapWidthM && yM < this.mapHeightM;
  }

  // -------------------------------------------------------------------------
  // View control
  // -------------------------------------------------------------------------

  /** Shows the whole map, centred, with a small margin. */
  fit(): void {
    this.setView(this.mapWidthM / 2, this.mapHeightM / 2, this.minScale);
    this.fitted = true;
  }

  /**
   * Sets the view immediately (no easing): the world point (centreXM, centreYM)
   * goes to the centre of the viewport at `scalePxPerM` (default: keep the
   * current scale). Scale and position are clamped to the allowed range.
   */
  setView(centreXM: number, centreYM: number, scalePxPerM: number = this.scalePxPerM): void {
    this.fitted = false;
    this.scalePxPerM = this.clampScale(scalePxPerM);
    this.targetScalePxPerM = this.scalePxPerM;
    this.offsetXPx = this.viewWidthPx / 2 - centreXM * this.scalePxPerM;
    this.offsetYPx = this.viewHeightPx / 2 - centreYM * this.scalePxPerM;
    this.apply();
  }

  /**
   * Multiplies the zoom by `factor`, keeping the world point under the screen
   * point (xPx, yPx) fixed. With `animate` the change is eased over a few frames.
   */
  zoomAt(xPx: number, yPx: number, factor: number, animate = false): void {
    if (!(factor > 0) || !Number.isFinite(factor)) return;
    this.fitted = false;
    this.zoomAnchorXPx = xPx;
    this.zoomAnchorYPx = yPx;
    this.targetScalePxPerM = this.clampScale(this.targetScalePxPerM * factor);
    if (!animate) this.applyScaleAboutAnchor(this.targetScalePxPerM);
  }

  /** Moves the view by a screen-space delta (positive dx moves the map right). */
  panBy(dxPx: number, dyPx: number): void {
    if (dxPx === 0 && dyPx === 0) return;
    this.fitted = false;
    this.offsetXPx += dxPx;
    this.offsetYPx += dyPx;
    this.apply();
  }

  /** Call when the map size changes (a terrain with different dimensions). Re-fits the view. */
  setMapSize(mapWidthM: number, mapHeightM: number): void {
    if (mapWidthM === this.mapWidthM && mapHeightM === this.mapHeightM) return;
    this.mapWidthM = mapWidthM;
    this.mapHeightM = mapHeightM;
    this.fit();
  }

  // -------------------------------------------------------------------------
  // Subscriptions
  // -------------------------------------------------------------------------

  /** Fires after every change of scale or position (including resizes). */
  onChange(listener: (camera: Camera) => void): Unsubscribe {
    return this.changeEmitter.on(listener);
  }

  /**
   * Fires for a primary-button press and release on the map view that moved less
   * than CLICK_MOVE_TOLERANCE_PX and whose pointerdown was not consumed by an
   * interactive display object. Coordinates are world metres; check `insideMap`.
   */
  onClick(listener: (event: MapPointerEvent) => void): Unsubscribe {
    return this.clickEmitter.on(listener);
  }

  /**
   * Fires when the pointer moves over the canvas, and again when the view
   * changes under a resting pointer. `null` = the pointer left the canvas.
   */
  onHover(listener: (event: MapPointerEvent | null) => void): Unsubscribe {
    return this.hoverEmitter.on(listener);
  }

  /** Removes every listener the camera installed. */
  destroy(): void {
    for (const dispose of this.disposers.splice(0)) dispose();
    this.changeEmitter.clear();
    this.clickEmitter.clear();
    this.hoverEmitter.clear();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /** Writes the cursor for the current state to the stage (PixiJS applies it on the next pointer event). */
  private refreshCursor(): void {
    this.app.stage.cursor = this.cursorOverride ?? (this.dragging ? 'grabbing' : this.idleCursorName);
  }

  private clampScale(scalePxPerM: number): number {
    const minScale = this.minScale;
    const maxScale = this.maxScale;
    if (!(scalePxPerM > minScale)) return minScale;
    return scalePxPerM > maxScale ? maxScale : scalePxPerM;
  }

  /**
   * Keeps the map on screen: the world point at the centre of the viewport must
   * stay inside the map rectangle, so at least a quarter of the viewport always
   * shows map.
   */
  private clampOffset(): void {
    const halfWidthPx = this.viewWidthPx / 2;
    const halfHeightPx = this.viewHeightPx / 2;
    const minOffsetXPx = halfWidthPx - this.mapWidthM * this.scalePxPerM;
    const minOffsetYPx = halfHeightPx - this.mapHeightM * this.scalePxPerM;
    if (this.offsetXPx > halfWidthPx) this.offsetXPx = halfWidthPx;
    else if (this.offsetXPx < minOffsetXPx) this.offsetXPx = minOffsetXPx;
    if (this.offsetYPx > halfHeightPx) this.offsetYPx = halfHeightPx;
    else if (this.offsetYPx < minOffsetYPx) this.offsetYPx = minOffsetYPx;
  }

  /** Clamps, writes the transform to the world container and notifies listeners. */
  private apply(): void {
    this.clampOffset();
    this.world.scale.set(this.scalePxPerM);
    this.world.position.set(this.offsetXPx, this.offsetYPx);
    this.changeEmitter.emit(this);
    if (this.hoverPx) this.emitHover();
  }

  private applyScaleAboutAnchor(scalePxPerM: number): void {
    const anchorXM = (this.zoomAnchorXPx - this.offsetXPx) / this.scalePxPerM;
    const anchorYM = (this.zoomAnchorYPx - this.offsetYPx) / this.scalePxPerM;
    this.scalePxPerM = scalePxPerM;
    this.offsetXPx = this.zoomAnchorXPx - anchorXM * scalePxPerM;
    this.offsetYPx = this.zoomAnchorYPx - anchorYM * scalePxPerM;
    this.apply();
  }

  private pointerEvent(xPx: number, yPx: number, modifiers: ModifierKeys): MapPointerEvent {
    const { xM, yM } = this.screenToWorld(xPx, yPx);
    return {
      xM,
      yM,
      xPx,
      yPx,
      insideMap: this.isInsideMap(xM, yM),
      shiftKey: modifiers.shiftKey,
      ctrlKey: modifiers.ctrlKey,
      altKey: modifiers.altKey,
    };
  }

  private emitHover(): void {
    const hoverPx = this.hoverPx;
    this.hoverEmitter.emit(hoverPx ? this.pointerEvent(hoverPx.xPx, hoverPx.yPx, this.hoverModifiers) : null);
  }

  private bindStageEvents(): void {
    const stage = this.app.stage;
    stage.eventMode = 'static';
    // app.screen is updated in place on resize, so the hit area always covers the viewport.
    stage.hitArea = this.app.screen;
    this.refreshCursor();

    const onPointerDown = (event: FederatedPointerEvent): void => {
      if (event.button !== 0) return;
      this.pressed = true;
      this.dragging = false;
      this.pressXPx = event.global.x;
      this.pressYPx = event.global.y;
      this.lastDragXPx = this.pressXPx;
      this.lastDragYPx = this.pressYPx;
    };

    const onGlobalPointerMove = (event: FederatedPointerEvent): void => {
      if (!this.pressed) return;
      const xPx = event.global.x;
      const yPx = event.global.y;
      if (!this.dragging) {
        if (Math.hypot(xPx - this.pressXPx, yPx - this.pressYPx) < CLICK_MOVE_TOLERANCE_PX) return;
        this.dragging = true;
        this.refreshCursor();
      }
      this.panBy(xPx - this.lastDragXPx, yPx - this.lastDragYPx);
      this.lastDragXPx = xPx;
      this.lastDragYPx = yPx;
    };

    const endPress = (): boolean => {
      const wasClick = this.pressed && !this.dragging;
      this.pressed = false;
      this.dragging = false;
      this.refreshCursor();
      return wasClick;
    };

    const onPointerUp = (event: FederatedPointerEvent): void => {
      if (event.button !== 0) return;
      if (endPress()) this.clickEmitter.emit(this.pointerEvent(event.global.x, event.global.y, event));
    };

    const onPointerCancel = (): void => {
      endPress();
    };

    stage.on('pointerdown', onPointerDown);
    stage.on('globalpointermove', onGlobalPointerMove);
    stage.on('pointerup', onPointerUp);
    stage.on('pointerupoutside', onPointerCancel);
    stage.on('pointercancel', onPointerCancel);
    this.disposers.push(() => {
      stage.off('pointerdown', onPointerDown);
      stage.off('globalpointermove', onGlobalPointerMove);
      stage.off('pointerup', onPointerUp);
      stage.off('pointerupoutside', onPointerCancel);
      stage.off('pointercancel', onPointerCancel);
    });
  }

  private bindCanvasEvents(): void {
    const canvas = this.canvas;

    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      // Normalise line and page deltas to pixels.
      let deltaPx = event.deltaY;
      if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) deltaPx *= 16;
      else if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) deltaPx *= this.viewHeightPx;
      // Trackpad pinch arrives as ctrl+wheel with small deltas.
      const rate = event.ctrlKey ? WHEEL_ZOOM_RATE * 6 : WHEEL_ZOOM_RATE;
      const bounds = canvas.getBoundingClientRect();
      this.zoomAt(event.clientX - bounds.left, event.clientY - bounds.top, Math.exp(-deltaPx * rate), true);
    };

    const onPointerMove = (event: PointerEvent): void => {
      const bounds = canvas.getBoundingClientRect();
      this.hoverPx = { xPx: event.clientX - bounds.left, yPx: event.clientY - bounds.top };
      this.hoverModifiers = { shiftKey: event.shiftKey, ctrlKey: event.ctrlKey, altKey: event.altKey };
      this.emitHover();
    };

    const onPointerLeave = (): void => {
      this.hoverPx = null;
      this.emitHover();
    };

    const onContextMenu = (event: MouseEvent): void => {
      event.preventDefault();
    };

    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerleave', onPointerLeave);
    canvas.addEventListener('contextmenu', onContextMenu);
    this.disposers.push(() => {
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      canvas.removeEventListener('contextmenu', onContextMenu);
    });
  }

  private bindResize(): void {
    const renderer = this.app.renderer;
    const onResize = (widthPx: number, heightPx: number): void => {
      if (widthPx === this.viewWidthPx && heightPx === this.viewHeightPx) return;
      // Keep the world point at the centre of the old viewport at the centre of the new one.
      const centre = this.screenToWorld(this.viewWidthPx / 2, this.viewHeightPx / 2);
      const wasFitted = this.fitted;
      this.viewWidthPx = widthPx;
      this.viewHeightPx = heightPx;
      if (wasFitted) this.fit();
      else this.setView(centre.xM, centre.yM, this.scalePxPerM);
    };
    renderer.on('resize', onResize);
    this.disposers.push(() => {
      renderer.off('resize', onResize);
    });
  }

  private bindTicker(): void {
    const ticker = this.app.ticker;
    const onTick = (): void => {
      const target = this.targetScalePxPerM;
      if (target === this.scalePxPerM) return;
      const logRatio = Math.log(target / this.scalePxPerM);
      if (Math.abs(logRatio) < 0.002) {
        this.applyScaleAboutAnchor(target);
        return;
      }
      const blend = 1 - Math.exp(-ticker.deltaMS / ZOOM_EASE_MS);
      this.applyScaleAboutAnchor(this.scalePxPerM * Math.exp(logRatio * blend));
    };
    ticker.add(onTick);
    this.disposers.push(() => {
      ticker.remove(onTick);
    });
  }
}
