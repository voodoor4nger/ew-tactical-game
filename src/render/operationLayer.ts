/**
 * The supported manoeuvre on the map: the forward line of own troops (FLOT), phase
 * lines, the axis of advance, the objective, and the manoeuvre unit's marker moving
 * along the axis.
 */
import { Container, Graphics, Text } from 'pixi.js';
import type { MapPoint, OperationSettings } from '../data/types';
import { flotAt, unitPositionAt } from '../game/operation';
import type { Camera } from './camera';

const FRIENDLY_COLOR = 0x6fb8ff;
const PHASE_LINE_COLOR = 0xe8e8e8;
const OBJECTIVE_COLOR = 0xff6b6b;
const CASING_COLOR = 0x05070a;

function label(text: string, color: number, bold = true): Text {
  const node = new Text({
    text,
    style: {
      fontFamily: 'ui-monospace, Menlo, monospace',
      fontSize: 11,
      fontWeight: bold ? '700' : '500',
      fill: color,
      stroke: { color: CASING_COLOR, width: 3 },
    },
  });
  node.anchor.set(0.5);
  return node;
}

/** Strokes a polyline as dashes of `dashM` with gaps of `gapM` (world metres). */
function dashedLine(graphics: Graphics, line: readonly MapPoint[], dashM: number, gapM: number): void {
  let carryM = 0;
  let drawing = true;
  for (let i = 1; i < line.length; i += 1) {
    const a = line[i - 1];
    const b = line[i];
    const segmentM = Math.hypot(b.xM - a.xM, b.yM - a.yM);
    if (!(segmentM > 0)) continue;
    let atM = 0;
    while (atM < segmentM) {
      const wantM = (drawing ? dashM : gapM) - carryM;
      const stepM = Math.min(wantM, segmentM - atM);
      if (drawing) {
        const t0 = atM / segmentM;
        const t1 = (atM + stepM) / segmentM;
        graphics.moveTo(a.xM + (b.xM - a.xM) * t0, a.yM + (b.yM - a.yM) * t0).lineTo(a.xM + (b.xM - a.xM) * t1, a.yM + (b.yM - a.yM) * t1);
      }
      atM += stepM;
      carryM += stepM;
      if (carryM >= (drawing ? dashM : gapM) - 1e-9) {
        carryM = 0;
        drawing = !drawing;
      }
    }
  }
}

function solidLine(graphics: Graphics, line: readonly MapPoint[]): void {
  graphics.moveTo(line[0].xM, line[0].yM);
  for (let i = 1; i < line.length; i += 1) graphics.lineTo(line[i].xM, line[i].yM);
}

export class OperationLayer {
  private readonly root = new Container();
  private readonly staticGraphics = new Graphics();
  private readonly flotGraphics = new Graphics();
  private readonly unit = new Container();
  private readonly unitGraphics = new Graphics();
  private readonly labels: Array<{ node: Text; at: MapPoint; offsetPx: number }> = [];
  private readonly flotLabel = label('FLOT', FRIENDLY_COLOR);
  private readonly unitLabel: Text;
  private timeS = 0;
  private readonly unsubscribe: () => void;

  constructor(
    parent: Container,
    private readonly camera: Camera,
    private readonly operation: OperationSettings,
  ) {
    this.root.label = 'operation-layer';
    this.root.eventMode = 'none';
    this.unitLabel = label(operation.unitName, FRIENDLY_COLOR, false);
    this.unit.addChild(this.unitGraphics, this.unitLabel);
    this.root.addChild(this.staticGraphics, this.flotGraphics, this.flotLabel, this.unit);
    for (const phaseLine of operation.phaseLines) {
      const node = label(phaseLine.name, PHASE_LINE_COLOR, false);
      this.labels.push({ node, at: phaseLine.line[phaseLine.line.length - 2], offsetPx: -10 });
      this.root.addChild(node);
    }
    const objective = label(operation.objective.name, OBJECTIVE_COLOR);
    this.labels.push({ node: objective, at: operation.objective, offsetPx: -34 });
    this.root.addChild(objective);
    // Under the bearings and markers: add at the bottom of the overlay layer.
    parent.addChildAt(this.root, 0);
    this.unsubscribe = camera.onChange(() => this.redraw());
    this.redraw();
  }

  /** Moves the FLOT and the unit marker to mission time `timeS`. */
  setTime(timeS: number): void {
    this.timeS = timeS;
    this.redrawMoving();
  }

  set visible(value: boolean) {
    this.root.visible = value;
  }

  destroy(): void {
    this.unsubscribe();
    this.root.destroy({ children: true, context: true });
  }

  private redraw(): void {
    const metresPerPx = 1 / this.camera.scale;
    const { operation } = this;
    const graphics = this.staticGraphics;
    graphics.clear();

    // Phase lines: thin dashed.
    for (const phaseLine of operation.phaseLines) {
      dashedLine(graphics, phaseLine.line, 14 * metresPerPx, 9 * metresPerPx);
    }
    graphics.stroke({ width: 1.3 * metresPerPx, color: PHASE_LINE_COLOR, alpha: 0.7 });

    // Axis of advance: a broad translucent arrow.
    solidLine(graphics, operation.axis);
    graphics.stroke({ width: 9 * metresPerPx, color: FRIENDLY_COLOR, alpha: 0.22, cap: 'round', join: 'round' });
    const tip = operation.axis[operation.axis.length - 1];
    const before = operation.axis[operation.axis.length - 2];
    const lengthM = Math.hypot(tip.xM - before.xM, tip.yM - before.yM) || 1;
    const ux = (tip.xM - before.xM) / lengthM;
    const uy = (tip.yM - before.yM) / lengthM;
    const headM = 16 * metresPerPx;
    graphics
      .poly([tip.xM + ux * headM, tip.yM + uy * headM, tip.xM - uy * headM * 0.7, tip.yM + ux * headM * 0.7, tip.xM + uy * headM * 0.7, tip.yM - ux * headM * 0.7], true)
      .fill({ color: FRIENDLY_COLOR, alpha: 0.5 });

    // Objective: an ellipse outline.
    graphics.ellipse(operation.objective.xM, operation.objective.yM, 30 * metresPerPx, 20 * metresPerPx).stroke({ width: 2 * metresPerPx, color: OBJECTIVE_COLOR });

    for (const entry of this.labels) {
      entry.node.position.set(entry.at.xM, entry.at.yM + entry.offsetPx * metresPerPx);
      entry.node.scale.set(metresPerPx);
    }
    this.redrawMoving();
  }

  private redrawMoving(): void {
    const metresPerPx = 1 / this.camera.scale;
    const flot = flotAt(this.operation, this.timeS);
    const graphics = this.flotGraphics;
    graphics.clear();
    solidLine(graphics, flot);
    graphics.stroke({ width: 5 * metresPerPx, color: CASING_COLOR, alpha: 0.55, join: 'round' });
    solidLine(graphics, flot);
    graphics.stroke({ width: 2.6 * metresPerPx, color: FRIENDLY_COLOR, join: 'round' });
    const anchor = flot[1];
    this.flotLabel.position.set(anchor.xM, anchor.yM - 11 * metresPerPx);
    this.flotLabel.scale.set(metresPerPx);

    // Unit marker: a friendly frame with the infantry cross and echelon ticks above it.
    const position = unitPositionAt(this.operation, this.timeS);
    this.unit.position.set(position.xM, position.yM);
    this.unit.scale.set(metresPerPx);
    const unit = this.unitGraphics;
    unit.clear();
    unit.rect(-15, -10, 30, 20).fill({ color: 0x0c2740, alpha: 0.9 }).stroke({ width: 2, color: FRIENDLY_COLOR });
    unit.moveTo(-15, -10).lineTo(15, 10).moveTo(-15, 10).lineTo(15, -10).stroke({ width: 1.5, color: FRIENDLY_COLOR });
    if (this.operation.echelon === 'BN') {
      unit.moveTo(-3, -18).lineTo(-3, -12).moveTo(3, -18).lineTo(3, -12).stroke({ width: 2, color: FRIENDLY_COLOR });
    } else {
      unit.moveTo(-4, -19).lineTo(4, -12).moveTo(4, -19).lineTo(-4, -12).stroke({ width: 2, color: FRIENDLY_COLOR });
    }
    this.unitLabel.position.set(0, 20);
  }
}
