/**
 * A set of line segments given in world metres, drawn with a CONSTANT width in
 * screen pixels at every zoom: a dark casing with a light core, so the line reads
 * over every colour of the heatmap and of the map below.
 *
 * How: one instanced quad per segment. The vertex shader transforms the segment's
 * two end points to screen pixels and builds the quad around them there, so the
 * camera changes nothing but a matrix: no geometry is rebuilt when the view zooms.
 * The fragment shader shades the quad as a capsule (round caps, so neighbouring
 * marching-squares segments join without gaps) with a one-pixel anti-aliased edge.
 * Casing and core are two meshes over the same geometry; the casing is drawn first
 * for all segments, so no casing ever covers a neighbouring segment's core.
 *
 * WebGL only (the app runs PixiJS with `preference: 'webgl'`).
 */
import { Buffer, BufferUsage, Geometry, Mesh, Shader } from 'pixi.js';
import type { Container } from 'pixi.js';

export interface IsolineStyle {
  /** Width of the light core (screen px). */
  readonly coreWidthPx: number;
  /** Total width of the dark casing under the core (screen px). */
  readonly casingWidthPx: number;
  /** Straight-alpha RGBA, each 0 to 1. */
  readonly coreRgba: readonly [number, number, number, number];
  readonly casingRgba: readonly [number, number, number, number];
}

/** White core on a near-black casing: the Pd = 0.5 contour of the coverage heatmap. */
export const PD_CONTOUR_STYLE: IsolineStyle = {
  coreWidthPx: 1.8,
  casingWidthPx: 4.4,
  coreRgba: [1, 1, 1, 1],
  casingRgba: [0.02, 0.03, 0.05, 0.92],
};

const VERTEX_SOURCE = `
in vec2 aPosition;
in vec4 aSegment;

uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform mat3 uTransformMatrix;
// Declared in both stages: the precision must be the same in both.
uniform highp float uHalfWidthPx;

out vec2 vOffsetPx;
out float vLengthPx;

void main() {
    mat3 toScreen = uWorldTransformMatrix * uTransformMatrix;
    vec2 startPx = (toScreen * vec3(aSegment.xy, 1.0)).xy;
    vec2 endPx = (toScreen * vec3(aSegment.zw, 1.0)).xy;
    vec2 delta = endPx - startPx;
    float lengthPx = length(delta);
    vec2 along = lengthPx > 0.00001 ? delta / lengthPx : vec2(1.0, 0.0);
    vec2 across = vec2(-along.y, along.x);

    // The quad reaches one pixel beyond the capsule for the anti-aliased edge.
    float reachPx = uHalfWidthPx + 1.0;
    float alongPx = mix(-reachPx, lengthPx + reachPx, aPosition.x);
    float acrossPx = aPosition.y * reachPx;
    vec2 screenPx = startPx + along * alongPx + across * acrossPx;

    vOffsetPx = vec2(alongPx, acrossPx);
    vLengthPx = lengthPx;
    gl_Position = vec4((uProjectionMatrix * vec3(screenPx, 1.0)).xy, 0.0, 1.0);
}
`;

const FRAGMENT_SOURCE = `
in vec2 vOffsetPx;
in float vLengthPx;

// Declared in both stages: the precision must be the same in both.
uniform highp float uHalfWidthPx;
uniform float uPixelRatio;
uniform vec4 uLineColor;

out vec4 finalColor;

void main() {
    // Distance to the segment (a capsule), in screen pixels.
    float beyondPx = max(max(-vOffsetPx.x, vOffsetPx.x - vLengthPx), 0.0);
    float distPx = length(vec2(beyondPx, vOffsetPx.y));
    float coverage = clamp((uHalfWidthPx - distPx) * uPixelRatio + 0.5, 0.0, 1.0);
    float alpha = uLineColor.a * coverage;
    // Premultiplied alpha, as PixiJS blends.
    finalColor = vec4(uLineColor.rgb * alpha, alpha);
}
`;

function lineShader(widthPx: number, rgba: readonly [number, number, number, number]): Shader {
  return Shader.from({
    gl: { vertex: VERTEX_SOURCE, fragment: FRAGMENT_SOURCE, name: 'isoline' },
    resources: {
      lineUniforms: {
        uHalfWidthPx: { value: widthPx / 2, type: 'f32' },
        uPixelRatio: { value: 1, type: 'f32' },
        uLineColor: { value: new Float32Array(rgba), type: 'vec4<f32>' },
      },
    },
  });
}

export class IsolineLayer {
  private readonly geometry: Geometry;
  private readonly segmentBuffer: Buffer;
  private readonly casing: Mesh<Geometry, Shader>;
  private readonly core: Mesh<Geometry, Shader>;
  private readonly shaders: Shader[];
  private segmentsM: Float32Array = new Float32Array(0);
  private shown = false;

  /**
   * @param parent  container in world metres (scene.overlays); the lines are added on top of its children
   */
  constructor(parent: Container, label = 'isoline', style: IsolineStyle = PD_CONTOUR_STYLE) {
    // Placeholder data: a buffer is never uploaded empty.
    this.segmentBuffer = new Buffer({
      data: new Float32Array(4),
      usage: BufferUsage.VERTEX | BufferUsage.COPY_DST,
      label: `${label}-segments`,
    });
    this.geometry = new Geometry({
      attributes: {
        // Quad corner: x = 0 at the segment's start, 1 at its end; y = side (-1, +1).
        aPosition: { buffer: new Float32Array([0, -1, 1, -1, 1, 1, 0, 1]), format: 'float32x2' },
        // One per instance: start x, start y, end x, end y (world metres).
        aSegment: { buffer: this.segmentBuffer, format: 'float32x4', instance: true },
      },
      indexBuffer: new Uint16Array([0, 1, 2, 0, 2, 3]),
      instanceCount: 0,
    });

    const casingShader = lineShader(style.casingWidthPx, style.casingRgba);
    const coreShader = lineShader(style.coreWidthPx, style.coreRgba);
    this.shaders = [casingShader, coreShader];
    this.casing = new Mesh({ geometry: this.geometry, shader: casingShader, label: `${label}-casing` });
    this.core = new Mesh({ geometry: this.geometry, shader: coreShader, label: `${label}-core` });
    for (const mesh of [this.casing, this.core]) {
      mesh.eventMode = 'none';
      mesh.visible = false;
      parent.addChild(mesh);
    }
  }

  /** Number of segments currently held. */
  get segmentCount(): number {
    return this.segmentsM.length / 4;
  }

  /** The segments currently held: x0, y0, x1, y1 in world metres. Do not modify. */
  get segments(): Float32Array {
    return this.segmentsM;
  }

  /** True when the lines are shown and there is something to draw. */
  get visible(): boolean {
    return this.shown && this.segmentCount > 0;
  }

  set visible(visible: boolean) {
    this.shown = visible;
    this.apply();
  }

  /**
   * Device pixels per screen pixel (the renderer's resolution): keeps the
   * anti-aliased edge one device pixel wide.
   */
  set pixelRatio(pixelRatio: number) {
    for (const shader of this.shaders) {
      const uniforms = shader.resources.lineUniforms.uniforms as { uPixelRatio: number };
      uniforms.uPixelRatio = pixelRatio;
    }
  }

  /**
   * Replaces the segments (x0, y0, x1, y1 per segment, world metres). The array is
   * kept and uploaded as is: do not modify it afterwards.
   */
  setSegments(segmentsM: Float32Array): void {
    this.segmentsM = segmentsM;
    const count = segmentsM.length / 4;
    if (count > 0) this.segmentBuffer.data = segmentsM;
    this.geometry.instanceCount = count;
    this.apply();
  }

  /** Drops the segments; nothing is drawn until `setSegments` is called again. */
  clear(): void {
    this.segmentsM = new Float32Array(0);
    this.geometry.instanceCount = 0;
    this.apply();
  }

  destroy(): void {
    this.casing.destroy();
    this.core.destroy();
    this.geometry.destroy(true);
    for (const shader of this.shaders) shader.destroy();
  }

  private apply(): void {
    const visible = this.visible;
    this.casing.visible = visible;
    this.core.visible = visible;
  }
}
