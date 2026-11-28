/**
 * Raster overlay above the base map: ONE sprite with ONE texture of the terrain's
 * size (512 x 512), stretched over the map rectangle in world metres, so a texel
 * centre sits on its cell centre exactly like the base map's.
 *
 * The overlay does not know what it shows. A caller hands `paint` a result raster
 * and a `RasterToRgba` conversion (overlayColors.ts); the conversion fills the
 * texture's pixel buffer in place and the texture is re-uploaded:
 *
 *   overlay.setGrid(terrain.widthCells, terrain.heightCells, mapWidthM(terrain), mapHeightM(terrain));
 *   sim.requestViewshed(request, {
 *     onUpdate: (raster, info) => {
 *       overlay.paint(raster, viewshedToRgba, info.dirtyRowStart, info.dirtyRowEnd);
 *       overlay.visible = true;
 *     },
 *   });
 *
 * A coverage heatmap is the same call with the SNR raster (Float32Array) and an
 * SNR -> colour conversion: `overlay.paint(snrDb, snrToRgba, rowStart, rowEnd)`.
 */
import { BufferImageSource, Sprite, Texture } from 'pixi.js';
import type { Container } from 'pixi.js';
import type { RasterToRgba } from './overlayColors';

export class RasterOverlay {
  readonly sprite: Sprite;

  private widthCells = 0;
  private heightCells = 0;
  /** Premultiplied RGBA pixels of the texture; rewritten in place by `paint`. */
  private rgba: Uint8Array | null = null;
  private source: BufferImageSource | null = null;

  /** @param parent  container in world metres (scene.overlays) that receives the sprite */
  constructor(parent: Container, label = 'raster-overlay') {
    this.sprite = new Sprite(Texture.EMPTY);
    this.sprite.label = label;
    this.sprite.visible = false;
    // The overlay never takes pointer input: markers and the map below stay reachable.
    this.sprite.eventMode = 'none';
    parent.addChild(this.sprite);
  }

  get visible(): boolean {
    return this.sprite.visible;
  }

  set visible(visible: boolean) {
    this.sprite.visible = visible;
  }

  /** Opacity of the whole overlay, 0 to 1. */
  get alpha(): number {
    return this.sprite.alpha;
  }

  set alpha(alpha: number) {
    this.sprite.alpha = alpha;
  }

  /**
   * Sets the raster size and the map rectangle the overlay covers. The texture is
   * re-created (and the old one destroyed) only when the raster size changes; in
   * both cases the pixels are left as they are, so `clear` or `paint` afterwards.
   */
  setGrid(widthCells: number, heightCells: number, mapWidthM: number, mapHeightM: number): void {
    if (widthCells !== this.widthCells || heightCells !== this.heightCells || this.source === null) {
      const rgba = new Uint8Array(widthCells * heightCells * 4);
      const source = new BufferImageSource({
        resource: rgba,
        width: widthCells,
        height: heightCells,
        format: 'rgba8unorm',
        // The conversions write premultiplied pixels (see overlayColors.ts).
        alphaMode: 'premultiplied-alpha',
        scaleMode: 'linear',
        addressMode: 'clamp-to-edge',
        label: this.sprite.label,
      });
      const oldTexture = this.sprite.texture;
      this.sprite.texture = new Texture({ source });
      if (oldTexture !== Texture.EMPTY) oldTexture.destroy(true);
      this.rgba = rgba;
      this.source = source;
      this.widthCells = widthCells;
      this.heightCells = heightCells;
    }
    // After the texture: the sprite covers the map rectangle in metres.
    this.sprite.setSize(mapWidthM, mapHeightM);
  }

  /**
   * Converts rows [rowStart, rowEnd) of `raster` with `toRgba` into the texture's
   * pixels and schedules the upload (once per rendered frame, however often this is
   * called). `raster` must have the size given to `setGrid`. Default: all rows.
   */
  paint<TRaster>(
    raster: TRaster,
    toRgba: RasterToRgba<TRaster>,
    rowStart = 0,
    rowEnd: number = this.heightCells,
  ): void {
    if (this.rgba === null || this.source === null) return;
    const firstRow = Math.max(0, Math.floor(rowStart));
    const lastRow = Math.min(this.heightCells, Math.ceil(rowEnd));
    if (lastRow <= firstRow) return;
    toRgba(raster, this.rgba, this.widthCells, firstRow, lastRow);
    this.source.update();
  }

  /** Makes every pixel transparent. */
  clear(): void {
    if (this.rgba === null || this.source === null) return;
    this.rgba.fill(0);
    this.source.update();
  }

  /** Removes the sprite and frees the texture. */
  destroy(): void {
    const texture = this.sprite.texture;
    this.sprite.destroy();
    if (texture !== Texture.EMPTY) texture.destroy(true);
    this.rgba = null;
    this.source = null;
  }
}
