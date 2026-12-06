/**
 * Composition root: loads the data, creates the terrain, the PixiJS application,
 * the scene, the camera and the UI parts, and wires them together through the
 * app context. Rendering code lives in src/render, DOM code in src/ui.
 */
import { Application } from 'pixi.js';
import { loadGameData } from './data/loaders';
import { addLobFeature } from './df/lobView';
import { ScenarioDraft } from './editor/draft';
import { addSandbox, loadSessionScenario } from './editor/sandbox';
import { parseScenarioBundle } from './editor/scenarioIO';
import type { ScenarioBundle } from './editor/scenarioIO';
import { missionIdFromQuery, scenarioTerrain } from './game/missions';
import type { GameData, MissionSettings } from './data/types';
import { loadClutter, loadMissionFile, loadMissionIndex, loadKit, loadThreatCards } from './data/missionData';
import { addMissionScreens } from './game/missionScreens';
import { isFriendlySide } from './game/operation';
import { OperationLayer } from './render/operationLayer';
import { kitSensorType } from './game/kit';
import { DEFAULT_MISSION_SETTINGS } from './game/missionRuntime';
import { addObjectivesPanel } from './game/objectivesPanel';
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
import { mapHeightM, mapWidthM } from './terrain/sample';
import { createAppContext, installDebugHandle } from './ui/appContext';
import { addDetectionController } from './ui/detectionController';
import { addDetectionFeature } from './ui/detectionPanel';
import { showFatalError } from './ui/fatalError';
import { GameState } from './ui/gameState';
import { addLinkInspector } from './ui/linkInspector';
import { addMapSection, addTerrainSection } from './ui/mapControls';
import { addOverlayFeature } from './ui/overlayPanel';
import { addPhaseLayout } from './ui/phaseLayout';
import { addSensorFeature } from './ui/sensorPanel';
import { Sidebar } from './ui/sidebar';
import { StatusBar, connectStatusBar } from './ui/statusBar';
import { addThreatFeature } from './ui/threatPanel';
import { addTutorial } from './ui/tutorial';

function missionSettingsOf(data: GameData): MissionSettings {
  return data.scenario.mission ?? DEFAULT_MISSION_SETTINGS;
}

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

  const [shipped, shippedClutter, kit, missions] = await Promise.all([loadGameData(), loadClutter(), loadKit(), loadMissionIndex()]);
  // A scenario loaded from a file in the sandbox replaces everything else for this browser session.
  // Otherwise the address may ask for one of the other missions (?mission=coastal-raid).
  let loaded: ScenarioBundle | null = loadSessionScenario(shipped);
  const wantedMission = missions.find((entry) => entry.id === missionIdFromQuery(window.location.search)) ?? missions[0];
  let currentMissionId: string | null = loaded === null ? missions[0].id : null;
  if (loaded === null && wantedMission.file !== null) {
    loaded = parseScenarioBundle(await loadMissionFile(wantedMission.file), shipped);
    currentMissionId = wantedMission.id;
  }
  const catalogue: GameData = loaded === null ? shipped : { ...shipped, scenario: loaded.scenario };
  const clutter = loaded === null ? shippedClutter : loaded.clutter;
  // The player's receivers come from the kit catalogue (kit.json takes over the role of sensors.json).
  const data: GameData = { ...catalogue, sensors: kit.receivers.map(kitSensorType) };
  const threatCards = await loadThreatCards(data.threats.map((threat) => threat.id));
  const operation = missionSettingsOf(catalogue).operation;
  // Late-bound: the mission clock exists only once the mission runtime does.
  let missionTimeS = (): number => 0;
  const missionSettings = missionSettingsOf(catalogue);
  const terrain = scenarioTerrain(data.scenario);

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
    // Teams stay on the friendly side of the forward line of own troops.
    placementFilter: (xM, yM) => operation === undefined || isFriendlySide(operation, missionTimeS(), xM, yM),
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
  const draft = new ScenarioDraft({ scenario: data.scenario, clutter }, data);
  addDetectionController(context, draft);

  // The mission clock and emitter behaviour, then the receiver display that runs on it.
  const mainElement = requireElement('main');
  // In the mission game signals are found on the spectrum display, not revealed automatically.
  state.setAutoDetectEnabled(false);
  const mission = addMissionRuntime(context, clutter, kit, draft);
  missionTimeS = () => mission.engine.timeS;
  const screens = addMissionScreens(context, mission, threatCards, { missions, currentId: currentMissionId });
  const timeControls = addTimeControls(
    mainElement,
    mission,
    () => state.sensorCount > 0,
    (listener) => {
      state.on('sensorAdded', listener);
      state.on('sensorRemoved', listener);
    },
    screens,
  );
  if (operation !== undefined) {
    const operationLayer = new OperationLayer(scene.overlays, camera, operation);
    mission.engine.onTick((tickIndex, timeS) => {
      if (tickIndex % 20 === 0) operationLayer.setTime(timeS);
    });
    mission.onRebuilt(() => operationLayer.setTime(0));
    // A click on the enemy side while placing a team: say why nothing happened.
    camera.onClick((event) => {
      if (state.armedTypeId !== null && event.insideMap && !state.canPlaceAt(event.xM, event.yM)) {
        statusBar.setMessage('Teams must stay on the friendly side of the FLOT (the blue line).');
      }
    });
  }
  // The debrief opens when the mission ends, with the ground truth on the map; a new plan hides it again.
  mission.state.on('phaseChanged', (phase) => {
    state.setGroundTruthEnabled(phase === 'debrief');
    if (phase === 'debrief') screens.showDebrief();
  });
  context.addDebugProbe('score', () => mission.sim.score(threatCards));
  context.addDebugProbe('screens', () => screens);
  const sandbox = addSandbox(context, mission, draft, mainElement);
  addSpectrumFeature(context, mission, mainElement);

  sidebar.setTitle('EW Tactical', data.scenario.name);
  addSensorFeature(context);
  addPlanPanel(context, mission);
  addDetectionFeature(context);
  addLinkInspector(context);
  addThreatFeature(context);
  addSignalList(context, mission);
  addTeamPanel(context, mission);
  addObjectivesPanel(context, mission, threatCards);
  addLobFeature(context, mission);
  addOverlayFeature(context);
  addMapSection(context);
  addTerrainSection(context);
  connectStatusBar(context);
  // Each phase shows its own sections; world-building tools show with the sandbox.
  addPhaseLayout(context, mission, sandbox);
  // The first-visit tour of the screen; it starts by itself when planning begins.
  addTutorial(context, mission, mainElement, timeControls.setSpeed);

  // Announce the initial terrain through the same path a regeneration takes.
  context.setTerrain(terrain);
  installDebugHandle(context);
  // A new session starts with the brief.
  mission.state.setPhase('brief');
  screens.showBrief();
}

start().catch(showFatalError);
