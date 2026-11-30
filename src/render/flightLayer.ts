/**
 * Flight plans of the drones on the map: the line to the point a drone is flying
 * to, its racetrack, and the racetrack being drawn (first end set, second end
 * under the pointer).
 */
import { Container, Graphics } from 'pixi.js';
import type { MapPoint } from '../data/types';
import { racetrackOutline, racetrackPoint } from '../game/flight';
import type { FlightPlan, Racetrack } from '../game/flight';
import type { Camera } from './camera';

const CASING_COLOR = 0x05070a;

/** One drone's plan as the layer draws it. */
export interface FlightDrawSpec {
  readonly teamId: string;
  readonly color: number;
  /** Where the drone is now. */
  readonly xM: number;
  readonly yM: number;
  readonly plan: FlightPlan;
}

/** A racetrack being drawn: its first end, and the track to the pointer once there is one. */
export interface FlightPreview {
  readonly color: number;
  readonly first: MapPoint;
  readonly track: Racetrack | null;
}

function polyline(graphics: Graphics, points: readonly MapPoint[]): void {
  graphics.moveTo(points[0].xM, points[0].yM);
  for (let i = 1; i < points.length; i += 1) graphics.lineTo(points[i].xM, points[i].yM);
}

/** A straight line as dashes (world metres). */
function dashes(graphics: Graphics, from: MapPoint, to: MapPoint, dashM: number, gapM: number): void {
  const lengthM = Math.hypot(to.xM - from.xM, to.yM - from.yM);
  if (!(lengthM > 0)) return;
  const ux = (to.xM - from.xM) / lengthM;
  const uy = (to.yM - from.yM) / lengthM;
  for (let atM = 0; atM < lengthM; atM += dashM + gapM) {
    const endM = Math.min(lengthM, atM + dashM);
    graphics.moveTo(from.xM + ux * atM, from.yM + uy * atM).lineTo(from.xM + ux * endM, from.yM + uy * endM);
  }
}

export class FlightLayer {
  private readonly root = new Container();
  private readonly graphics = new Graphics();
  private specs: readonly FlightDrawSpec[] = [];
  private preview: FlightPreview | null = null;
  private readonly unsubscribe: () => void;

  constructor(
    parent: Container,
    private readonly camera: Camera,
  ) {
    this.root.label = 'flight-layer';
    this.root.eventMode = 'none';
    this.root.addChild(this.graphics);
    parent.addChild(this.root);
    this.unsubscribe = camera.onChange(() => this.redraw());
  }

  /** The plans to draw (replaces the previous set). */
  setFlights(specs: readonly FlightDrawSpec[]): void {
    this.specs = specs;
    this.redraw();
  }

  setPreview(preview: FlightPreview | null): void {
    this.preview = preview;
    this.redraw();
  }

  /** What is drawn right now (for tests and the debug probes). */
  get drawn(): { flights: readonly FlightDrawSpec[]; preview: FlightPreview | null } {
    return { flights: this.specs, preview: this.preview };
  }

  destroy(): void {
    this.unsubscribe();
    this.root.destroy({ children: true, context: true });
  }

  private racetrack(track: Racetrack, color: number, alpha: number, metresPerPx: number): void {
    const graphics = this.graphics;
    const outline = racetrackOutline(track);
    polyline(graphics, outline);
    graphics.stroke({ width: 4 * metresPerPx, color: CASING_COLOR, alpha: 0.5 * alpha, join: 'round' });
    polyline(graphics, outline);
    graphics.stroke({ width: 1.8 * metresPerPx, color, alpha, join: 'round' });
    // The two ends the player set.
    graphics.circle(track.aXM, track.aYM, 3 * metresPerPx).circle(track.bXM, track.bYM, 3 * metresPerPx).fill({ color, alpha });
  }

  private redraw(): void {
    const metresPerPx = 1 / this.camera.scale;
    const graphics = this.graphics;
    graphics.clear();
    for (const spec of this.specs) {
      const { plan } = spec;
      const here = { xM: spec.xM, yM: spec.yM };
      if (plan.kind === 'goto') {
        const to = { xM: plan.toXM, yM: plan.toYM };
        dashes(graphics, here, to, 8 * metresPerPx, 6 * metresPerPx);
        graphics.stroke({ width: 1.6 * metresPerPx, color: spec.color, alpha: 0.9 });
        graphics.circle(to.xM, to.yM, 6 * metresPerPx).stroke({ width: 1.6 * metresPerPx, color: spec.color, alpha: 0.9 });
        continue;
      }
      this.racetrack(plan.track, spec.color, 0.9, metresPerPx);
      if (plan.alongM === null) {
        dashes(graphics, here, racetrackPoint(plan.track, plan.joinAlongM), 8 * metresPerPx, 6 * metresPerPx);
        graphics.stroke({ width: 1.6 * metresPerPx, color: spec.color, alpha: 0.9 });
      }
    }
    const preview = this.preview;
    if (preview !== null) {
      if (preview.track !== null) this.racetrack(preview.track, preview.color, 0.6, metresPerPx);
      graphics.circle(preview.first.xM, preview.first.yM, 5 * metresPerPx).stroke({ width: 2 * metresPerPx, color: preview.color });
    }
  }
}
