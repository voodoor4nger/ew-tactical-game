/**
 * The layered scene graph of the map view.
 *
 *   stage
 *     world            transform owned by the Camera; local coordinates = world metres
 *       baseMap        hillshaded, land-cover tinted terrain image
 *       contours       contour-line sprite
 *       overlays       viewshed / coverage rasters (empty in milestone 1)
 *       markers        sortable by z-index: link lines (-2), emitter markers (-1),
 *                      sensor markers (0, selected 1)
 *
 * Everything under `world` is positioned in metres (+x east, +y south). A marker
 * that should keep a constant size on screen sets `scale.set(1 / camera.scale)`
 * from a `camera.onChange` listener.
 */
import { Container } from 'pixi.js';

export interface Scene {
  /** Root of everything in world metres. The Camera sets its position and scale. */
  readonly world: Container;
  readonly baseMap: Container;
  readonly contours: Container;
  /** Raster overlays above the map and below the markers. */
  readonly overlays: Container;
  /** Sensors, emitters and other interactive markers, drawn on top. */
  readonly markers: Container;
}

function layer(label: string): Container {
  const container = new Container();
  container.label = label;
  return container;
}

/** Creates the layer containers and attaches `world` to `stage`. */
export function createScene(stage: Container): Scene {
  const scene: Scene = {
    world: layer('world'),
    baseMap: layer('base-map-layer'),
    contours: layer('contour-layer'),
    overlays: layer('overlay-layer'),
    markers: layer('marker-layer'),
  };
  scene.world.addChild(scene.baseMap, scene.contours, scene.overlays, scene.markers);
  stage.addChild(scene.world);
  return scene;
}
