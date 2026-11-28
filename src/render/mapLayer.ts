/**
 * Base map rendering: a land-cover tinted, hillshaded image of the terrain plus
 * a contour-line sprite above it. Both are textures on sprites scaled to world
 * metres, north up (raster row 0 at the top, +x to the right).
 */
import { BufferImageSource, CanvasSource, Sprite, Texture } from 'pixi.js';
import type { Container } from 'pixi.js';
import type { Terrain } from '../data/types';
import { mapHeightM, mapWidthM } from '../terrain/sample';
import { drawContourCanvas } from './contours';
import { buildMapImage } from './mapImage';

function destroyTexture(texture: Texture): void {
  if (texture === Texture.EMPTY) return;
  const resource: unknown = texture.source.resource;
  // Destroys the texture and its source, which releases the GPU texture.
  texture.destroy(true);
  // Shrinking a canvas frees its backing store without waiting for the GC.
  if (resource instanceof HTMLCanvasElement) {
    resource.width = 0;
    resource.height = 0;
  }
}

/**
 * Owns the base-map sprite and the contour sprite and their textures.
 * Call `setTerrain` whenever the terrain is replaced; the previous textures are
 * destroyed.
 */
export class MapLayer {
  readonly baseSprite: Sprite;
  readonly contourSprite: Sprite;

  /**
   * @param baseParent     container (in world metres) that receives the base map sprite
   * @param contourParent  container (in world metres) that receives the contour sprite
   */
  constructor(baseParent: Container, contourParent: Container) {
    this.baseSprite = new Sprite(Texture.EMPTY);
    this.baseSprite.label = 'base-map';
    this.contourSprite = new Sprite(Texture.EMPTY);
    this.contourSprite.label = 'contours';
    baseParent.addChild(this.baseSprite);
    contourParent.addChild(this.contourSprite);
  }

  get contoursVisible(): boolean {
    return this.contourSprite.visible;
  }

  set contoursVisible(visible: boolean) {
    this.contourSprite.visible = visible;
  }

  /** Rebuilds both textures for `terrain` and destroys the old ones. */
  setTerrain(terrain: Terrain): void {
    const rgba = buildMapImage(terrain);
    const baseTexture = new Texture({
      source: new BufferImageSource({
        // Same bytes viewed as Uint8Array, the type WebGL expects for UNSIGNED_BYTE uploads.
        resource: new Uint8Array(rgba.buffer),
        width: terrain.widthCells,
        height: terrain.heightCells,
        format: 'rgba8unorm',
        alphaMode: 'no-premultiply-alpha',
        scaleMode: 'linear',
        addressMode: 'clamp-to-edge',
        label: 'base-map',
      }),
    });

    const contourTexture = new Texture({
      source: new CanvasSource({
        resource: drawContourCanvas(terrain),
        scaleMode: 'linear',
        addressMode: 'clamp-to-edge',
        // The contour canvas is minified when the whole map is in view; mipmaps
        // keep the thin lines continuous instead of shimmering.
        autoGenerateMipmaps: true,
        label: 'contours',
      }),
    });

    const oldBaseTexture = this.baseSprite.texture;
    const oldContourTexture = this.contourSprite.texture;
    this.baseSprite.texture = baseTexture;
    this.contourSprite.texture = contourTexture;
    // Setting the size after the texture makes the sprite cover the map rectangle in metres.
    this.baseSprite.setSize(mapWidthM(terrain), mapHeightM(terrain));
    this.contourSprite.setSize(mapWidthM(terrain), mapHeightM(terrain));
    destroyTexture(oldBaseTexture);
    destroyTexture(oldContourTexture);
  }

  destroy(): void {
    const baseTexture = this.baseSprite.texture;
    const contourTexture = this.contourSprite.texture;
    this.baseSprite.destroy();
    this.contourSprite.destroy();
    destroyTexture(baseTexture);
    destroyTexture(contourTexture);
  }
}
