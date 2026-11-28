/**
 * Lines of bearing on the map: a ray from the team along the measured bearing,
 * coloured by team and fading with age; the newest bearing of a team on a track also
 * has a +/- 1 sigma wedge and a label with the track and the time. Fix ellipses are drawn by the same layer.
 */
import { Container, Graphics, Text } from 'pixi.js';
import type { Camera } from './camera';

export interface LobDrawSpec {
  readonly id: string;
  readonly originXM: number;
  readonly originYM: number;
  readonly bearingDeg: number;
  readonly sigmaDeg: number;
  readonly color: number;
  /** 0 .. 1 */
  readonly opacity: number;
  /** Text beside the ray, or null for a bare ray. */
  readonly label: string | null;
  /** Draw the +/- 1 sigma wedge. */
  readonly wedge: boolean;
  /** Emphasised (its track is selected). */
  readonly highlighted: boolean;
}

export interface EllipseDrawSpec {
  readonly id: string;
  readonly xM: number;
  readonly yM: number;
  readonly semiMajorM: number;
  readonly semiMinorM: number;
  /** Direction of the major axis (deg clockwise from north). */
  readonly orientationDeg: number;
  readonly color: number;
  readonly opacity: number;
  readonly label: string;
  /** Dashed outline: the fix is aged or not nominated. */
  readonly dashed: boolean;
}

/** Colours of teams S1..S4 (and beyond, cycling). */
export const TEAM_COLORS: readonly number[] = [0x5fd4ff, 0xffd166, 0xc792ea, 0x7ee787, 0xff9e64, 0xf78fb3];

export function teamColor(teamId: string): number {
  const number = Number(teamId.replace(/\D/g, '')) || 1;
  return TEAM_COLORS[(number - 1) % TEAM_COLORS.length];
}

const DEG_TO_RAD = Math.PI / 180;
/** Rays are drawn this long (m): longer than the map diagonal. */
const RAY_LENGTH_M = 24_000;
const LABEL_DISTANCE_PX = 90;

/** End point of a ray from (xM, yM) along a bearing (deg clockwise from north; +y is south). */
export function rayEnd(xM: number, yM: number, bearingDeg: number, lengthM: number): { xM: number; yM: number } {
  const angle = bearingDeg * DEG_TO_RAD;
  return { xM: xM + Math.sin(angle) * lengthM, yM: yM - Math.cos(angle) * lengthM };
}

/** Outline of an ellipse as a flat [x0, y0, x1, y1, ...] polygon in world metres. */
export function ellipsePolygon(spec: Pick<EllipseDrawSpec, 'xM' | 'yM' | 'semiMajorM' | 'semiMinorM' | 'orientationDeg'>, steps = 48): number[] {
  const angle = spec.orientationDeg * DEG_TO_RAD;
  // Unit vector of the major axis (bearing convention) and of the minor axis.
  const majorX = Math.sin(angle);
  const majorY = -Math.cos(angle);
  const minorX = Math.cos(angle);
  const minorY = Math.sin(angle);
  const points: number[] = [];
  for (let i = 0; i < steps; i += 1) {
    const t = (2 * Math.PI * i) / steps;
    const a = spec.semiMajorM * Math.cos(t);
    const b = spec.semiMinorM * Math.sin(t);
    points.push(spec.xM + a * majorX + b * minorX, spec.yM + a * majorY + b * minorY);
  }
  return points;
}

export class LobLayer {
  private readonly root = new Container();
  private readonly graphics = new Graphics();
  private readonly labels = new Container();
  private readonly labelPool: Text[] = [];
  private lobs: readonly LobDrawSpec[] = [];
  private ellipses: readonly EllipseDrawSpec[] = [];
  private readonly unsubscribe: () => void;

  constructor(
    parent: Container,
    private readonly camera: Camera,
  ) {
    this.root.label = 'lob-layer';
    this.root.eventMode = 'none';
    this.root.addChild(this.graphics, this.labels);
    parent.addChild(this.root);
    this.unsubscribe = camera.onChange(() => this.redraw());
  }

  setLobs(lobs: readonly LobDrawSpec[]): void {
    this.lobs = lobs;
    this.redraw();
  }

  setEllipses(ellipses: readonly EllipseDrawSpec[]): void {
    this.ellipses = ellipses;
    this.redraw();
  }

  get lobCount(): number {
    return this.lobs.length;
  }

  get ellipseCount(): number {
    return this.ellipses.length;
  }

  set visible(value: boolean) {
    this.root.visible = value;
  }

  destroy(): void {
    this.unsubscribe();
    this.root.destroy({ children: true, context: true });
  }

  private label(index: number): Text {
    let text = this.labelPool[index];
    if (text === undefined) {
      text = new Text({
        text: '',
        style: { fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 10, fill: 0xffffff, stroke: { color: 0x05070a, width: 3 } },
      });
      text.anchor.set(0.5);
      this.labelPool[index] = text;
      this.labels.addChild(text);
    }
    text.visible = true;
    return text;
  }

  private redraw(): void {
    const graphics = this.graphics;
    graphics.clear();
    const metresPerPx = 1 / this.camera.scale;
    let labelIndex = 0;

    for (const lob of this.lobs) {
      const end = rayEnd(lob.originXM, lob.originYM, lob.bearingDeg, RAY_LENGTH_M);
      if (lob.wedge) {
        const low = rayEnd(lob.originXM, lob.originYM, lob.bearingDeg - lob.sigmaDeg, RAY_LENGTH_M);
        const high = rayEnd(lob.originXM, lob.originYM, lob.bearingDeg + lob.sigmaDeg, RAY_LENGTH_M);
        graphics
          .poly([lob.originXM, lob.originYM, low.xM, low.yM, high.xM, high.yM], true)
          .fill({ color: lob.color, alpha: (lob.highlighted ? 0.16 : 0.08) * lob.opacity });
      }
      // The newest bearing of a team on a track is the full-weight line; its predecessors are thinner.
      const widthPx = (lob.wedge ? 1.4 : 0.9) * (lob.highlighted ? 1.6 : 1);
      graphics
        .moveTo(lob.originXM, lob.originYM)
        .lineTo(end.xM, end.yM)
        .stroke({ width: widthPx * metresPerPx, color: lob.color, alpha: lob.opacity });
      if (lob.label === null) continue;

      const text = this.label(labelIndex);
      labelIndex += 1;
      const at = rayEnd(lob.originXM, lob.originYM, lob.bearingDeg, LABEL_DISTANCE_PX * metresPerPx);
      text.text = lob.label;
      text.position.set(at.xM, at.yM);
      text.scale.set(metresPerPx);
      text.alpha = Math.max(0.35, lob.opacity);
      text.tint = lob.color;
    }

    for (const ellipse of this.ellipses) {
      const outline = ellipsePolygon(ellipse);
      graphics.poly(outline, true).fill({ color: ellipse.color, alpha: 0.12 * ellipse.opacity });
      graphics.poly(outline, true).stroke({
        width: (ellipse.dashed ? 1.2 : 2) * metresPerPx,
        color: ellipse.color,
        alpha: (ellipse.dashed ? 0.6 : 1) * ellipse.opacity,
      });
      const cross = 5 * metresPerPx;
      graphics
        .moveTo(ellipse.xM - cross, ellipse.yM)
        .lineTo(ellipse.xM + cross, ellipse.yM)
        .moveTo(ellipse.xM, ellipse.yM - cross)
        .lineTo(ellipse.xM, ellipse.yM + cross)
        .stroke({ width: 1.5 * metresPerPx, color: ellipse.color, alpha: ellipse.opacity });
      const text = this.label(labelIndex);
      labelIndex += 1;
      text.text = ellipse.label;
      text.position.set(ellipse.xM, ellipse.yM - 14 * metresPerPx);
      text.scale.set(metresPerPx);
      text.alpha = Math.max(0.4, ellipse.opacity);
      text.tint = ellipse.color;
    }

    for (let i = labelIndex; i < this.labelPool.length; i += 1) this.labelPool[i].visible = false;
  }
}
