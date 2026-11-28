/**
 * Composition root: loads the data, creates the terrain, the PixiJS application,
 * the scene, the camera and the UI parts, and wires them together through the
 * app context. Rendering code lives in src/render, DOM code in src/ui.
 */
import { Application } from 'pixi.js';
import { loadGameData } from './data/loaders';
import { addLobFeature } from './df/lobView';
import type { GameData } from './data/types';
import { loadClutter, loadKit } from './data/missionData';
import { kitSensorType } from './game/kit';
import { DEFAULT_MISSION_SETTINGS } from './game/missionRuntime';
import { addPlanPanel } from './game/planPanel';
import { addTeamPanel } from './game/teamPanel';
import { addMissionRuntime } from './game/missionRuntime';
import { addTimeControls } from './game/timeControls';
import { Camera } from './render/camera';
import { MapLayer } from './render/mapLayer';
import { createScene } from './render/scene';
import { SimClient } from './sim/client';
import { addSignalList } from './spectrum/signalList';
import { addSpectrumFeature } from './spectrum/spectrumPanel';
import { generateTerrain } from './terrain/generate';
import { mapHeightM, mapWidthM } from './terrain/sample';
import { createAppContext, installDebugHandle } from './ui/appContext';
import { addDetectionController } from './ui/detectionController';
import { addDetectionFeature } from './ui/detectionPanel';
import { showFatalError } from './ui/fatalError';
import { GameState } from './ui/gameState';
import { addLinkInspector } from './ui/linkInspector';
import { addMapSection, addTerrainSection } from './ui/mapControls';
import { addOverlayFeature } from './ui/overlayPanel';
import { addSensorFeature } from './ui/sensorPanel';
import { Sidebar } from './ui/sidebar';
import { StatusBar, connectStatusBar } from './ui/statusBar';
import { addThreatFeature } from './ui/threatPanel';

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

  const [catalogue, clutter, kit] = await Promise.all([loadGameData(), loadClutter(), loadKit()]);
  // The player's receivers come from the kit catalogue (kit.json takes over the role of sensors.json).
  const data: GameData = { ...catalogue, sensors: kit.receivers.map(kitSensorType) };
  const missionSettings = data.scenario.mission ?? DEFAULT_MISSION_SETTINGS;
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

  const state = new GameState({
    // The player fields teams from the kit catalogue, within the scenario's budget.
    sensorTypes: data.sensors,
    maxSensors: missionSettings.maxTeams,
    budget: {
      points: missionSettings.budgetPoints,
      costOf: (typeId) => kit.receivers.find((receiver) => receiver.id === typeId)?.costPoints ?? 0,
      mastCostPoints: kit.mast.costPoints,
      mastExtensionM: kit.mast.extensionM,
    },
    mapWidthM: mapWidthM(terrain),
    mapHeightM: mapHeightM(terrain),
    threatTypes: data.threats,
    defaultThreatId: data.scenario.defaultThreatId,
  });
  // One sim worker for the whole session; the context sends it every terrain.
  const sim = new SimClient();

  const context = createAppContext(
    { data, pixi, scene, camera, mapLayer, state, sim, sidebar, statusBar, mapElement, inspectorElement },
    terrain,
  );

  // The one place terrain changes fan out from. The map subscribes first, so its
  // textures are rebuilt before any later subscriber runs.
  context.onTerrainChanged((changed) => {
    mapLayer.setTerrain(changed);
    camera.setMapSize(mapWidthM(changed), mapHeightM(changed));
    // Sensors keep their positions (metres); only a smaller map would move them.
    state.setMapSize(mapWidthM(changed), mapHeightM(changed));
  });

  // Next in line: the scenario emitters and the detections are in the state before
  // any feature's own terrain listener runs.
  addDetectionController(context);

  // The mission clock and emitter behaviour, then the receiver display that runs on it.
  const mainElement = requireElement('main');
  // In the mission game signals are found on the spectrum display, not revealed automatically.
  state.setAutoDetectEnabled(false);
  const mission = addMissionRuntime(context, clutter, kit);
  addTimeControls(
    mainElement,
    mission,
    () => state.sensorCount > 0,
    (listener) => {
      state.on('sensorAdded', listener);
      state.on('sensorRemoved', listener);
    },
  );
  addSpectrumFeature(context, mission, mainElement);

  sidebar.setTitle('EW Tactical', data.scenario.name);
  addSensorFeature(context);
  addPlanPanel(context, mission);
  addDetectionFeature(context);
  addLinkInspector(context);
  addThreatFeature(context);
  addSignalList(context, mission);
  addTeamPanel(context, mission);
  addLobFeature(context, mission);
  addOverlayFeature(context);
  addMapSection(context);
  // Planning aids (viewshed, coverage) are for the plan phase only.
  mission.state.on('phaseChanged', (phase) => {
    sidebar.getSection('overlay')?.setVisible(phase === 'plan');
  });
  addTerrainSection(context);
  connectStatusBar(context);

  // Announce the initial terrain through the same path a regeneration takes.
  context.setTerrain(terrain);
  installDebugHandle(context);
}

start().catch(showFatalError);
