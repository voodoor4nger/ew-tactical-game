import { describe, expect, it } from 'vitest';
import coastalRaidJson from '../public/data/missions/coastal-raid.json';
import highlandScreenJson from '../public/data/missions/highland-screen.json';
import indexJson from '../public/data/missions/index.json';
import scenarioJson from '../public/data/scenario.json';
import sensorsJson from '../public/data/sensors.json';
import threatsJson from '../public/data/threats.json';
import vegetationJson from '../public/data/vegetation.json';
import { validateGameData } from '../src/data/loaders';
import type { Scenario } from '../src/data/types';
import { parseScenarioBundle, serializeScenarioBundle } from '../src/editor/scenarioIO';
import { MissionSim } from '../src/game/missionSim';
import { missionAddress } from '../src/game/missionScreens';
import { missionIdFromQuery, scenarioTerrain, validateMissionIndex } from '../src/game/missions';
import { isFriendlySide } from '../src/game/operation';
import { resolveScenarioEmitters } from '../src/sim/scenario';
import { generateTerrain } from '../src/terrain/generate';
import { mapHeightM, mapWidthM } from '../src/terrain/sample';
import { GameState } from '../src/ui/gameState';
import { missionReport } from './helpers/missionCheck';
import { DATA, KIT } from './helpers/missionWorld';

const INDEX = validateMissionIndex(indexJson);
const raw = { threats: threatsJson, sensors: sensorsJson, vegetation: vegetationJson, scenario: scenarioJson };

/** The mission files by the path the index gives them. */
const MISSION_FILES: Readonly<Record<string, unknown>> = {
  'missions/coastal-raid.json': coastalRaidJson,
  'missions/highland-screen.json': highlandScreenJson,
};

/** The scenario of a mission of the index, loaded the way the app loads it. */
function scenarioOf(id: string): Scenario {
  const entry = INDEX.find((candidate) => candidate.id === id)!;
  if (entry.file === null) return DATA.scenario;
  return parseScenarioBundle(JSON.stringify(MISSION_FILES[entry.file]), DATA).scenario;
}

describe('mission index', () => {
  it('lists the default mission first, then the others with their files', () => {
    expect(INDEX.map((entry) => `${entry.id}:${entry.file ?? 'scenario.json'}`)).toEqual([
      'ridgeline-watch:scenario.json',
      'coastal-raid:missions/coastal-raid.json',
      'highland-screen:missions/highland-screen.json',
    ]);
    // Every file the index names is one of the files tested here.
    expect(INDEX.filter((entry) => entry.file !== null).map((entry) => entry.file)).toEqual(Object.keys(MISSION_FILES));
    for (const entry of INDEX) {
      expect(entry.summary.length).toBeGreaterThan(40);
      expect(scenarioOf(entry.id).name).toBe(entry.name);
    }
  });

  it('rejects broken index files with a message naming the field', () => {
    const entry = indexJson.missions[1];
    expect(() => validateMissionIndex({ ...indexJson, version: 2 })).toThrow(/version/);
    expect(() => validateMissionIndex({ version: 1, missions: [] })).toThrow(/missions must be a non-empty array/);
    expect(() => validateMissionIndex({ version: 1, missions: [entry] })).toThrow(/missions\[0\]\.file must be null/);
    expect(() => validateMissionIndex({ version: 1, missions: [indexJson.missions[0], { ...entry, file: null }] })).toThrow(/missions\[1\]\.file must name a scenario file/);
    expect(() => validateMissionIndex({ version: 1, missions: [indexJson.missions[0], { ...entry, file: '../secret.json' }] })).toThrow(/missions\[1\]\.file/);
    expect(() => validateMissionIndex({ version: 1, missions: [indexJson.missions[0], { ...entry, id: 'Coastal Raid' }] })).toThrow(/missions\[1\]\.id/);
    expect(() => validateMissionIndex({ version: 1, missions: [indexJson.missions[0], { ...entry, id: 'ridgeline-watch' }] })).toThrow(/used more than once/);
    expect(() => validateMissionIndex({ version: 1, missions: [indexJson.missions[0], { ...entry, summary: ' ' }] })).toThrow(/missions\[1\]\.summary/);
  });

  it('reads the mission from the address and writes addresses the same way', () => {
    expect(missionIdFromQuery('')).toBeNull();
    expect(missionIdFromQuery('?mission=coastal-raid')).toBe('coastal-raid');
    expect(missionIdFromQuery('?x=1&mission=highland-screen')).toBe('highland-screen');
    expect(missionIdFromQuery('?mission=')).toBeNull();
    expect(missionAddress(INDEX[0], '/ew-tactical-game/')).toBe('/ew-tactical-game/');
    expect(missionAddress(INDEX[1], '/ew-tactical-game/')).toBe('/ew-tactical-game/?mission=coastal-raid');
    expect(missionIdFromQuery(missionAddress(INDEX[2], '/').slice(1))).toBe('highland-screen');
  });
});

describe('scenario terrain', () => {
  it('a scenario can name the landform and biome of its map; without it the seed decides', () => {
    expect(DATA.scenario.terrain).toBeUndefined();
    const defaultMap = scenarioTerrain(DATA.scenario);
    expect(defaultMap.elevationM).toEqual(generateTerrain(1337).elevationM);
    const coast = scenarioOf('coastal-raid');
    expect(coast.terrain).toEqual({ archetype: 'coast', biome: 'temperate' });
    expect(scenarioTerrain(coast)).toMatchObject({ seed: 3, archetype: 'coast', biome: 'temperate' });
    expect(scenarioTerrain(scenarioOf('highland-screen'))).toMatchObject({ seed: 77, archetype: 'highlands', biome: 'boreal' });
    // Only the part that is named is forced.
    expect(scenarioTerrain({ defaultSeed: 3, terrain: { biome: 'steppe' } })).toMatchObject({ archetype: generateTerrain(3, { widthCells: 32, heightCells: 32 }).archetype, biome: 'steppe' });
  });

  it('rejects landforms and biomes the generator does not know', () => {
    const withTerrain = (terrain: unknown): Parameters<typeof validateGameData>[0] => ({ ...raw, scenario: { ...scenarioJson, terrain } });
    expect(validateGameData(withTerrain({ archetype: 'plains' })).scenario.terrain).toEqual({ archetype: 'plains' });
    expect(() => validateGameData(withTerrain({ archetype: 'swamp' }))).toThrow(/terrain\.archetype must be one of .*riverValley.*got "swamp"/);
    expect(() => validateGameData(withTerrain({ biome: 'jungle' }))).toThrow(/terrain\.biome must be one of/);
    expect(() => validateGameData(withTerrain({ seed: 5 }))).toThrow(/terrain\.seed is not a known field/);
  });
});

describe.each(INDEX.map((entry) => entry.id))('mission %s is playable', (id) => {
  const scenario = scenarioOf(id);
  const mission = scenario.mission!;
  const report = missionReport(scenario, DATA, KIT);

  it('is laid out on land, with the two sides where they belong', () => {
    expect(report.friendlyReferenceOnLand).toBe(true);
    expect(report.objectiveOnLand).toBe(true);
    // Room to work in: a good part of the map is friendly ground at the start.
    expect(report.sites).toBeGreaterThan(150);
    for (const target of report.targets) {
      expect(target.onLand, target.emitterId).toBe(true);
      expect(target.enemySideAtStart, target.emitterId).toBe(true);
    }
    expect(report.dfSites.length).toBeGreaterThanOrEqual(2);
    const operation = mission.operation!;
    for (const [index, site] of report.dfSites.entries()) {
      expect(site.onLand, site.id).toBe(true);
      const at = mission.enemyDf!.sites[index];
      expect(isFriendlySide(operation, 0, at.xM, at.yM), site.id).toBe(false);
      expect(site.reportsVia).not.toBeNull();
    }
  });

  it('every target can be heard by a DF set from several friendly sites that cross on it', () => {
    for (const target of report.targets) {
      expect(target.hearingSites, target.emitterId).toBeGreaterThanOrEqual(20);
      expect(target.bestCrossingDeg, target.emitterId).toBeGreaterThanOrEqual(45);
    }
  });

  it('every jamming objective can be met from some friendly sites, but not from most', () => {
    expect(report.jamming.length).toBeGreaterThanOrEqual(1);
    for (const objective of report.jamming) {
      expect(objective.effectiveSites, objective.emitterId).toBeGreaterThanOrEqual(10);
      expect(objective.effectiveSites / report.sites, objective.emitterId).toBeLessThan(0.5);
    }
  });

  it('the force fits the budget: two DF teams and a jammer at least', () => {
    const cost = (kitId: string): number => KIT.receivers.find((receiver) => receiver.id === kitId)!.costPoints;
    expect(mission.budgetPoints).toBeGreaterThanOrEqual(2 * cost('VECTOR-DF') + cost('HAMMER-J'));
    expect(mission.maxTeams).toBeGreaterThanOrEqual(3);
    expect(scenario.maxSensors).toBe(mission.maxTeams);
  });

  it('runs: the mission starts, plays to the end and scores', () => {
    const terrain = report.terrain;
    const state = new GameState({
      sensorTypes: DATA.sensors,
      maxSensors: mission.maxTeams,
      mapWidthM: mapWidthM(terrain),
      mapHeightM: mapHeightM(terrain),
      threatTypes: DATA.threats,
    });
    const sim = new MissionSim({ data: { ...DATA, scenario }, kit: KIT, clutter: [], settings: mission, state }, terrain, resolveScenarioEmitters(scenario, DATA.threats, terrain));
    const reference = mission.operation!.friendlyReference;
    state.addSensor('SWEEP-W', reference.xM, reference.yM);
    expect(sim.start()).toBe(true);
    const ticks = Math.round((mission.missionLengthS * 1000) / sim.engine.tickMs);
    for (let i = 0; i < ticks; i += 1) sim.engine.step();
    expect(sim.engine.finished).toBe(true);
    expect(sim.mission.phase).toBe('debrief');
    const score = sim.score([]);
    expect(score.targets.length).toBe(mission.objectives!.filter((objective) => objective.task === 'locate').length);
    expect(score.jamming.length).toBe(report.jamming.length);
    expect(score.total).toBe(0); // nothing done, nothing lost: a team that only listens is never found
  }, 60_000);

  it('survives a save and load unchanged', () => {
    const text = serializeScenarioBundle({ scenario, clutter: { version: 1, emitters: [] } as never });
    expect(parseScenarioBundle(text, DATA).scenario).toEqual(scenario);
  });
});
