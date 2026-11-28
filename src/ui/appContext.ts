/**
 * The app context: one object that holds the long-lived parts of the app (game
 * data, current terrain, PixiJS application, scene layers, camera, UI parts) and
 * the single place where "the terrain changed" is announced.
 *
 * Feature modules take the context, add their sidebar sections / display objects
 * and subscribe to what they need:
 *
 *   export function addSensorFeature(context: AppContext): void {
 *     const section = context.sidebar.addSection('sensors', 'Sensors');
 *     context.onTerrainChanged((terrain) => { ...recompute... });
 *     context.camera.onClick((event) => { ...place a sensor at event.xM, event.yM... });
 *   }
 */
import type { Application } from 'pixi.js';
import type { GameData, Terrain } from '../data/types';
import type { Camera } from '../render/camera';
import { Emitter } from '../render/emitter';
import type { Unsubscribe } from '../render/emitter';
import type { MapLayer } from '../render/mapLayer';
import type { Scene } from '../render/scene';
import type { Sidebar } from './sidebar';
import type { StatusBar } from './statusBar';

export interface AppContext {
  /** Catalogue loaded from public/data (threats, sensors, vegetation table, scenario). */
  readonly data: GameData;
  /** The current terrain. Replaced (never mutated) by `setTerrain`. */
  readonly terrain: Terrain;
  readonly pixi: Application;
  /** Layer containers: world > baseMap, contours, overlays, markers. */
  readonly scene: Scene;
  readonly camera: Camera;
  readonly mapLayer: MapLayer;
  readonly sidebar: Sidebar;
  readonly statusBar: StatusBar;
  /** The #map element that hosts the canvas. */
  readonly mapElement: HTMLElement;
  /** The right-hand #inspector container (hidden until a later milestone fills it). */
  readonly inspectorElement: HTMLElement;

  /**
   * Replaces the terrain and announces it to every `onTerrainChanged` listener,
   * in subscription order (the map layer subscribes first, so textures are
   * already rebuilt when later listeners run).
   */
  setTerrain(terrain: Terrain): void;
  /** Subscribes to terrain replacements. Returns the unsubscribe function. */
  onTerrainChanged(listener: (terrain: Terrain) => void): Unsubscribe;
}

/** Everything the context holds besides the terrain plumbing. */
export type AppParts = Omit<AppContext, 'terrain' | 'setTerrain' | 'onTerrainChanged'>;

/** Creates the context around `parts` with `initialTerrain` as the current terrain (not announced). */
export function createAppContext(parts: AppParts, initialTerrain: Terrain): AppContext {
  const terrainChanged = new Emitter<Terrain>();
  let currentTerrain = initialTerrain;
  return {
    ...parts,
    get terrain(): Terrain {
      return currentTerrain;
    },
    setTerrain(terrain: Terrain): void {
      currentTerrain = terrain;
      terrainChanged.emit(terrain);
    },
    onTerrainChanged(listener: (terrain: Terrain) => void): Unsubscribe {
      return terrainChanged.on(listener);
    },
  };
}

/** Read-only handle published as `window.__ew` for browser tests and debugging. */
export interface DebugHandle {
  readonly context: AppContext;
  readonly data: GameData;
  /** Always the current terrain. */
  readonly terrain: Terrain;
  readonly camera: Camera;
  readonly pixi: Application;
  readonly scene: Scene;
}

declare global {
  interface Window {
    __ew?: DebugHandle;
  }
}

/** Publishes the debug handle on `window.__ew`. */
export function installDebugHandle(context: AppContext): void {
  const handle: DebugHandle = {
    context,
    data: context.data,
    get terrain(): Terrain {
      return context.terrain;
    },
    camera: context.camera,
    pixi: context.pixi,
    scene: context.scene,
  };
  window.__ew = Object.freeze(handle);
}
