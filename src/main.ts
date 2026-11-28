/**
 * Composition root: loads the data, creates the terrain, the PixiJS application,
 * the scene, the camera and the UI parts, and wires them together through the
 * app context. Rendering code lives in src/render, DOM code in src/ui.
 */
import { Application } from 'pixi.js';
import { loadGameData } from './data/loaders';
import { Camera } from './render/camera';
import { MapLayer } from './render/mapLayer';
import { createScene } from './render/scene';
import { generateTerrain } from './terrain/generate';
import { mapHeightM, mapWidthM } from './terrain/sample';
import { createAppContext, installDebugHandle } from './ui/appContext';
import { showFatalError } from './ui/fatalError';
import { addMapSection, addTerrainSection } from './ui/mapControls';
import { Sidebar } from './ui/sidebar';
import { StatusBar, connectStatusBar } from './ui/statusBar';

function requireElement(id: string): HTMLElement {
  const found = document.getElementById(id);
  if (!found) throw new Error(`index.html is missing the #${id} element`);
  return found;
}

async function start(): Promise<void> {
  const mapElement = requireElement('map');
  const sidebar = new Sidebar(requireElement('sidebar'));
  const statusBar = new StatusBar(requireElement('status-bar'));
  const inspectorElement = requireElement('inspector');

  const data = await loadGameData();
  const terrain = generateTerrain(data.scenario.defaultSeed);

  const pixi = new Application();
  await pixi.init({
    // WebGL everywhere, so behaviour does not depend on WebGPU availability.
    preference: 'webgl',
    resizeTo: mapElement,
    background: getComputedStyle(document.documentElement).getPropertyValue('--color-map-bg').trim() || '#070a0e',
    antialias: true,
    resolution: window.devicePixelRatio || 1,
    autoDensity: true,
  });
  mapElement.append(pixi.canvas);
  // The map element also changes size without a window resize (inspector opening).
  new ResizeObserver(() => pixi.queueResize()).observe(mapElement);

  const scene = createScene(pixi.stage);
  const mapLayer = new MapLayer(scene.baseMap, scene.contours);
  const camera = new Camera({
    app: pixi,
    world: scene.world,
    mapWidthM: mapWidthM(terrain),
    mapHeightM: mapHeightM(terrain),
  });

  const context = createAppContext(
    { data, pixi, scene, camera, mapLayer, sidebar, statusBar, mapElement, inspectorElement },
    terrain,
  );

  // The one place terrain changes fan out from. The map subscribes first, so its
  // textures are rebuilt before any later subscriber runs.
  context.onTerrainChanged((changed) => {
    mapLayer.setTerrain(changed);
    camera.setMapSize(mapWidthM(changed), mapHeightM(changed));
  });

  sidebar.setTitle('EW Tactical', data.scenario.name);
  addMapSection(context);
  addTerrainSection(context);
  connectStatusBar(context);

  // Announce the initial terrain through the same path a regeneration takes.
  context.setTerrain(terrain);
  installDebugHandle(context);
}

start().catch(showFatalError);
