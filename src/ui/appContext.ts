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
 *     context.state.on('selectionChanged', (sensorId) => { ...highlight... });
 *   }
 */
import type { Application } from 'pixi.js';
import type { Emitter as ScenarioEmitter, GameData, Terrain } from '../data/types';
import type { Camera } from '../render/camera';
import { Emitter } from '../render/emitter';
import type { Unsubscribe } from '../render/emitter';
import type { MapLayer } from '../render/mapLayer';
import type { Scene } from '../render/scene';
import type { SimClient } from '../sim/client';
import type { DetectionState } from '../sim/detection';
import type { GameState } from './gameState';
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
  /** What the player has placed and chosen (sensors, selection, overlay settings). */
  readonly state: GameState;
  /**
   * The one sim worker client. The context initialises it with the terrain and the
   * vegetation table and re-initialises it in `setTerrain`, before the terrain
   * listeners run; wait for `simReady()` before issuing a request.
   */
  readonly sim: SimClient;
  /** The #map element that hosts the canvas. */
  readonly mapElement: HTMLElement;
  /** The right-hand #inspector container: the link inspector (src/ui/linkInspector.ts) fills and shows it. */
  readonly inspectorElement: HTMLElement;

  /**
   * Replaces the terrain and announces it to every `onTerrainChanged` listener,
   * in subscription order (the map layer subscribes first, so textures are
   * already rebuilt when later listeners run).
   */
  setTerrain(terrain: Terrain): void;
  /** Subscribes to terrain replacements. Returns the unsubscribe function. */
  onTerrainChanged(listener: (terrain: Terrain) => void): Unsubscribe;
  /**
   * Resolves when the sim worker holds the current terrain. A new promise after
   * every terrain change: call it at the time of the request, and check after the
   * wait that the request is still wanted.
   */
  simReady(): Promise<void>;
  /**
   * Registers a read-out under `window.__ew.probes[name]` for browser tests and
   * debugging (for example the latest overlay raster).
   */
  addDebugProbe(name: string, read: () => unknown): void;
  /** The registered probes, by name. */
  readonly debugProbes: Readonly<Record<string, () => unknown>>;
}

/** Everything the context holds besides the terrain plumbing. */
export type AppParts = Omit<
  AppContext,
  'terrain' | 'setTerrain' | 'onTerrainChanged' | 'simReady' | 'addDebugProbe' | 'debugProbes'
>;

/**
 * Creates the context around `parts` with `initialTerrain` as the current terrain
 * (not announced) and sends that terrain to the sim worker.
 */
export function createAppContext(parts: AppParts, initialTerrain: Terrain): AppContext {
  const terrainChanged = new Emitter<Terrain>();
  let currentTerrain = initialTerrain;
  const debugProbes: Record<string, () => unknown> = {};
  /** The terrain last sent to the sim worker. */
  let simTerrain = initialTerrain;

  const initSim = (terrain: Terrain): Promise<void> => {
    const ready = parts.sim.init(terrain, parts.data.vegetation);
    // Waiters handle the rejection themselves; this keeps an unobserved one quiet
    // and makes the failure visible.
    ready.catch((error: unknown) => {
      if (terrain !== simTerrain) return; // a newer init replaced this one
      parts.statusBar.setMessage(`Sim worker failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    return ready;
  };
  let simReadyPromise = initSim(initialTerrain);

  return {
    ...parts,
    get terrain(): Terrain {
      return currentTerrain;
    },
    setTerrain(terrain: Terrain): void {
      currentTerrain = terrain;
      // The worker gets the terrain first, so a listener's request always runs on it.
      // (Announcing the initial terrain does not send it a second time.)
      if (terrain !== simTerrain) {
        simTerrain = terrain;
        simReadyPromise = initSim(terrain);
      }
      terrainChanged.emit(terrain);
    },
    onTerrainChanged(listener: (terrain: Terrain) => void): Unsubscribe {
      return terrainChanged.on(listener);
    },
    simReady(): Promise<void> {
      return simReadyPromise;
    },
    addDebugProbe(name: string, read: () => unknown): void {
      debugProbes[name] = read;
    },
    debugProbes,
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
  readonly state: GameState;
  /** Ground truth: every scenario emitter on the current terrain (`state.emitters`). */
  readonly emitters: readonly ScenarioEmitter[];
  /** The current detection state (`state.detections`). */
  readonly detections: DetectionState;
  readonly sim: SimClient;
  /** Read-outs registered with `context.addDebugProbe`, by name. */
  readonly probes: Readonly<Record<string, () => unknown>>;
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
    state: context.state,
    get emitters(): readonly ScenarioEmitter[] {
      return context.state.emitters;
    },
    get detections(): DetectionState {
      return context.state.detections;
    },
    sim: context.sim,
    probes: context.debugProbes,
  };
  window.__ew = Object.freeze(handle);
}
