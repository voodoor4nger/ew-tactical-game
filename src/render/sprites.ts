/**
 * Sensor markers on the map.
 *
 * A marker is a container at the sensor's world position whose scale is kept at
 * 1 / camera.scale, so everything inside it is drawn in SCREEN pixels and keeps its
 * size at every zoom:
 *
 *   omni         disc with the id, inside a thin ring (it listens all round)
 *   directional  disc with the id, plus a wedge of the antenna's beamwidth along the
 *                boresight; when selected, a round rotation handle at a fixed screen
 *                distance beyond the wedge
 *   selected     filled bright disc, white outer ring, drawn above the others
 *
 * Interaction (PixiJS federated events; the layer only reports, it never changes a
 * sensor itself):
 *   - primary button down on a marker: `onSelect`, then a drag reports `onMove` with
 *     the new world position for every pointer move;
 *   - secondary button down on a marker: `onRemove`;
 *   - primary button down on the rotation handle: a drag reports `onRotate` with the
 *     bearing from the sensor to the pointer.
 * Every handled pointerdown stops propagation, so the camera neither pans nor
 * reports a map click.
 */
import { Circle, Container, Graphics, Text } from 'pixi.js';
import type { FederatedPointerEvent } from 'pixi.js';
import { bearingDeg } from '../rf/antenna';
import type { Camera } from './camera';

// --- geometry, all in screen pixels -----------------------------------------
const BODY_RADIUS_PX = 11;
const SELECTION_RING_RADIUS_PX = 15.5;
const OMNI_RING_RADIUS_PX = 19;
const BEAM_LENGTH_PX = 64;
/** Distance of the rotation handle from the sensor, along the boresight. */
export const ROTATION_HANDLE_DISTANCE_PX = 82;
const HANDLE_RADIUS_PX = 6.5;
/** Pointer targets are a little larger than what is drawn. */
const BODY_HIT_RADIUS_PX = 14;
const HANDLE_HIT_RADIUS_PX = 12;
/** A press that moves less than this does not move the sensor (it only selects). */
const DRAG_START_TOLERANCE_PX = 3;

// --- colours -----------------------------------------------------------------
const SENSOR_COLOR = 0x62d9ff;
const SENSOR_DARK_COLOR = 0x08141f;
const SELECTED_RING_COLOR = 0xffffff;
const OUTLINE_COLOR = 0x02060a;
const LABEL_FONT_FAMILY = "ui-monospace, 'SF Mono', Menlo, Consolas, monospace";

const DEG_TO_RAD = Math.PI / 180;

/** What the layer needs to know to draw one sensor. */
export interface SensorMarkerSpec {
  /** Sensor id; also the label drawn on the marker. */
  readonly id: string;
  readonly xM: number;
  readonly yM: number;
  /** Boresight azimuth (deg clockwise from north). Ignored for omni sensors. */
  readonly azimuthDeg: number;
  readonly antennaKind: 'omni' | 'directional';
  /** Full half-power beamwidth of a directional antenna (deg). */
  readonly beamwidthDeg: number;
  /** True when the marker gets a rotation handle while selected. */
  readonly rotatable: boolean;
}

export interface SensorMarkerCallbacks {
  onSelect(id: string): void;
  /** The marker was dragged to this world position (not clamped). */
  onMove(id: string, xM: number, yM: number): void;
  onRotate(id: string, azimuthDeg: number): void;
  onRemove(id: string): void;
}

export interface SensorMarkerLayerOptions {
  /** Container in world metres that receives the markers (scene.markers). */
  parent: Container;
  /** The stage: drags listen to its global pointer events. */
  stage: Container;
  camera: Camera;
  callbacks: SensorMarkerCallbacks;
}

type Drag =
  | {
      readonly kind: 'move';
      readonly id: string;
      /** Marker position minus pointer position at the press (m): the marker does not jump under the pointer. */
      readonly grabOffsetXM: number;
      readonly grabOffsetYM: number;
      readonly pressXPx: number;
      readonly pressYPx: number;
      moving: boolean;
    }
  | { readonly kind: 'rotate'; readonly id: string };

class SensorMarker {
  readonly root = new Container();
  /** Rotates with the boresight: beam wedge and rotation handle. */
  private readonly rotor = new Container();
  private readonly beam = new Graphics();
  private readonly body = new Graphics();
  private readonly label: Text;
  readonly grip = new Container();
  readonly handle: Graphics | null;
  private selected = false;

  constructor(readonly spec: SensorMarkerSpec) {
    this.root.label = `sensor-${spec.id}`;
    this.root.position.set(spec.xM, spec.yM);

    this.label = new Text({
      text: spec.id,
      style: { fontFamily: LABEL_FONT_FAMILY, fontSize: 11, fontWeight: '700', fill: SENSOR_COLOR },
      // Sharp at any device pixel ratio: the marker is never magnified.
      resolution: Math.max(2, Math.ceil(window.devicePixelRatio || 1)),
    });
    this.label.anchor.set(0.5);

    this.grip.label = 'grip';
    this.grip.eventMode = 'static';
    this.grip.cursor = 'move';
    this.grip.hitArea = new Circle(0, 0, BODY_HIT_RADIUS_PX);

    if (spec.antennaKind === 'directional' && spec.rotatable) {
      const handle = new Graphics();
      handle.label = 'rotation-handle';
      handle.eventMode = 'static';
      handle.cursor = 'grab';
      handle.hitArea = new Circle(0, -ROTATION_HANDLE_DISTANCE_PX, HANDLE_HIT_RADIUS_PX);
      handle.visible = false;
      this.handle = handle;
    } else {
      this.handle = null;
    }

    this.rotor.addChild(this.beam);
    if (this.handle) this.rotor.addChild(this.handle);
    this.root.addChild(this.rotor, this.body, this.label, this.grip);
    this.setAzimuthDeg(spec.azimuthDeg);
    this.draw();
  }

  setPosition(xM: number, yM: number): void {
    this.root.position.set(xM, yM);
  }

  setAzimuthDeg(azimuthDeg: number): void {
    // PixiJS rotates clockwise on screen for positive angles, like a bearing.
    this.rotor.rotation = azimuthDeg * DEG_TO_RAD;
  }

  setSelected(selected: boolean): void {
    if (selected === this.selected) return;
    this.selected = selected;
    this.root.zIndex = selected ? 1 : 0;
    if (this.handle) this.handle.visible = selected;
    this.draw();
  }

  /**
   * Redraws the graphics for the current selection state. Each fill or stroke gets
   * its own path: a PixiJS path is consumed by the first paint call after it (plus
   * one directly following stroke-after-fill).
   */
  private draw(): void {
    const selected = this.selected;
    const { beam, body, handle, spec } = this;

    beam.clear();
    if (spec.antennaKind === 'directional') {
      // The wedge is drawn pointing north (up); the rotor turns it to the boresight.
      const halfBeamRad = 0.5 * spec.beamwidthDeg * DEG_TO_RAD;
      const northRad = -Math.PI / 2;
      const wedge = (): Graphics =>
        beam
          .moveTo(0, 0)
          .arc(0, 0, BEAM_LENGTH_PX, northRad - halfBeamRad, northRad + halfBeamRad)
          .closePath();
      wedge().stroke({ width: 3.5, color: OUTLINE_COLOR, alpha: 0.5, join: 'round' });
      wedge()
        .fill({ color: SENSOR_COLOR, alpha: selected ? 0.36 : 0.24 })
        .stroke({ width: 1.5, color: SENSOR_COLOR, alpha: selected ? 1 : 0.9, join: 'round' });
      if (selected && handle) {
        // Boresight line from the wedge to the handle.
        const stem = (): Graphics =>
          beam.moveTo(0, -BEAM_LENGTH_PX).lineTo(0, -ROTATION_HANDLE_DISTANCE_PX + HANDLE_RADIUS_PX);
        stem().stroke({ width: 3.5, color: OUTLINE_COLOR, alpha: 0.5 });
        stem().stroke({ width: 1.5, color: SELECTED_RING_COLOR, alpha: 0.95 });
      }
    }

    if (handle) {
      handle
        .clear()
        .circle(0, -ROTATION_HANDLE_DISTANCE_PX, HANDLE_RADIUS_PX)
        .fill({ color: SELECTED_RING_COLOR })
        .stroke({ width: 2, color: SENSOR_DARK_COLOR });
    }

    body.clear();
    if (spec.antennaKind === 'omni') {
      body.circle(0, 0, OMNI_RING_RADIUS_PX).stroke({ width: 3.5, color: OUTLINE_COLOR, alpha: 0.45 });
      body.circle(0, 0, OMNI_RING_RADIUS_PX).stroke({ width: 1.5, color: SENSOR_COLOR, alpha: selected ? 1 : 0.85 });
    }
    if (selected) {
      body.circle(0, 0, SELECTION_RING_RADIUS_PX).stroke({ width: 5, color: OUTLINE_COLOR, alpha: 0.6 });
      body.circle(0, 0, SELECTION_RING_RADIUS_PX).stroke({ width: 2.5, color: SELECTED_RING_COLOR });
    }
    body
      .circle(0, 0, BODY_RADIUS_PX)
      .fill({ color: selected ? SENSOR_COLOR : SENSOR_DARK_COLOR })
      .stroke({ width: 2, color: selected ? SENSOR_DARK_COLOR : SENSOR_COLOR });
    this.label.style.fill = selected ? SENSOR_DARK_COLOR : SENSOR_COLOR;
  }

  destroy(): void {
    // Children and their graphics contexts included (`context: true`: otherwise PixiJS keeps a
    // destroyed Graphics' context and its GPU geometry until the renderer's garbage collector
    // gets to it); the label's text texture goes with the Text.
    this.root.destroy({ children: true, context: true });
  }
}

export class SensorMarkerLayer {
  private readonly parent: Container;
  private readonly stage: Container;
  private readonly camera: Camera;
  private readonly callbacks: SensorMarkerCallbacks;
  private readonly markers = new Map<string, SensorMarker>();
  private selectedId: string | null = null;
  private drag: Drag | null = null;
  private readonly disposers: Array<() => void> = [];

  constructor(options: SensorMarkerLayerOptions) {
    this.parent = options.parent;
    this.stage = options.stage;
    this.camera = options.camera;
    this.callbacks = options.callbacks;
    this.parent.sortableChildren = true;

    this.disposers.push(this.camera.onChange(() => this.applyScale()));

    const onMove = (event: FederatedPointerEvent): void => this.onDragMove(event);
    const onEnd = (): void => this.endDrag();
    this.stage.on('globalpointermove', onMove);
    this.stage.on('pointerup', onEnd);
    this.stage.on('pointerupoutside', onEnd);
    this.stage.on('pointercancel', onEnd);
    this.disposers.push(() => {
      this.stage.off('globalpointermove', onMove);
      this.stage.off('pointerup', onEnd);
      this.stage.off('pointerupoutside', onEnd);
      this.stage.off('pointercancel', onEnd);
    });
  }

  /** Id of the sensor being moved or rotated by a drag, or null. */
  get draggedId(): string | null {
    return this.drag === null ? null : this.drag.id;
  }

  /** Number of markers. */
  get count(): number {
    return this.markers.size;
  }

  /** Adds the marker of a sensor. Replaces a marker with the same id. */
  add(spec: SensorMarkerSpec): void {
    this.remove(spec.id);
    const marker = new SensorMarker(spec);
    marker.root.scale.set(1 / this.camera.scale);
    marker.setSelected(spec.id === this.selectedId);

    marker.grip.on('pointerdown', (event: FederatedPointerEvent) => {
      if (event.button === 2) {
        event.stopPropagation();
        this.callbacks.onRemove(spec.id);
        return;
      }
      if (event.button !== 0) return;
      event.stopPropagation();
      const pointer = this.camera.screenToWorld(event.global.x, event.global.y);
      this.drag = {
        kind: 'move',
        id: spec.id,
        grabOffsetXM: marker.root.position.x - pointer.xM,
        grabOffsetYM: marker.root.position.y - pointer.yM,
        pressXPx: event.global.x,
        pressYPx: event.global.y,
        moving: false,
      };
      this.callbacks.onSelect(spec.id);
    });

    marker.handle?.on('pointerdown', (event: FederatedPointerEvent) => {
      if (event.button !== 0) return;
      event.stopPropagation();
      this.drag = { kind: 'rotate', id: spec.id };
      this.camera.setCursorOverride('grabbing');
    });

    this.markers.set(spec.id, marker);
    this.parent.addChild(marker.root);
  }

  /** Moves and turns a marker to the sensor's current state. */
  update(id: string, xM: number, yM: number, azimuthDeg: number): void {
    const marker = this.markers.get(id);
    if (!marker) return;
    marker.setPosition(xM, yM);
    marker.setAzimuthDeg(azimuthDeg);
  }

  /** Removes a marker and frees its display objects. Ends a drag of that marker. */
  remove(id: string): void {
    const marker = this.markers.get(id);
    if (!marker) return;
    if (this.drag?.id === id) this.endDrag();
    this.markers.delete(id);
    marker.destroy();
  }

  /** Highlights the marker with this id (null: none). */
  setSelected(id: string | null): void {
    this.selectedId = id;
    for (const [markerId, marker] of this.markers) marker.setSelected(markerId === id);
  }

  destroy(): void {
    this.endDrag();
    for (const dispose of this.disposers.splice(0)) dispose();
    for (const marker of this.markers.values()) marker.destroy();
    this.markers.clear();
  }

  private applyScale(): void {
    const scale = 1 / this.camera.scale;
    for (const marker of this.markers.values()) marker.root.scale.set(scale);
  }

  private onDragMove(event: FederatedPointerEvent): void {
    const drag = this.drag;
    if (drag === null) return;
    const marker = this.markers.get(drag.id);
    if (!marker) return;
    const pointer = this.camera.screenToWorld(event.global.x, event.global.y);

    if (drag.kind === 'rotate') {
      const sensorXM = marker.root.position.x;
      const sensorYM = marker.root.position.y;
      // No direction to read while the pointer sits on the sensor itself.
      if (pointer.xM === sensorXM && pointer.yM === sensorYM) return;
      this.callbacks.onRotate(drag.id, bearingDeg(sensorXM, sensorYM, pointer.xM, pointer.yM));
      return;
    }

    if (!drag.moving) {
      const movedPx = Math.hypot(event.global.x - drag.pressXPx, event.global.y - drag.pressYPx);
      if (movedPx < DRAG_START_TOLERANCE_PX) return;
      drag.moving = true;
      this.camera.setCursorOverride('grabbing');
    }
    this.callbacks.onMove(drag.id, pointer.xM + drag.grabOffsetXM, pointer.yM + drag.grabOffsetYM);
  }

  private endDrag(): void {
    if (this.drag === null) return;
    this.drag = null;
    this.camera.setCursorOverride(null);
  }
}
