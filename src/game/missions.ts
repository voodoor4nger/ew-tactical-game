/**
 * The missions that ship with the game, and the map each is played on.
 *
 * `public/data/missions/index.json` lists them. The first entry is the default
 * (`scenario.json`, loaded with the catalogue). Every other entry is a scenario
 * file in the save format of the sandbox (scenario plus clutter), so a mission is
 * authored, saved and loaded with the same tools as any scenario.
 */
import type { Scenario, Terrain } from '../data/types';
import { generateTerrain } from '../terrain/generate';
import type { TerrainArchetype, TerrainBiome } from '../terrain/landforms';

export interface MissionEntry {
  /** Used in the address: `?mission=<id>`. */
  readonly id: string;
  readonly name: string;
  /** Scenario file under `public/data/`, or null for the default scenario.json. */
  readonly file: string | null;
  readonly landform: string;
  /** One or two sentences for the mission picker. */
  readonly summary: string;
}

export const MISSION_INDEX_VERSION = 1;

function fail(path: string, problem: string): never {
  throw new Error(`missions/index.json: ${path} ${problem}`);
}

/** Validates the parsed content of missions/index.json. */
export function validateMissionIndex(raw: unknown): MissionEntry[] {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('(root)', 'must be an object');
  const file = raw as Record<string, unknown>;
  if (file.version !== MISSION_INDEX_VERSION) fail('version', `must be ${MISSION_INDEX_VERSION}, got ${String(file.version)}`);
  if (!Array.isArray(file.missions) || file.missions.length === 0) fail('missions', 'must be a non-empty array');
  const seen = new Set<string>();
  return file.missions.map((entry, index): MissionEntry => {
    const path = `missions[${index}]`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) fail(path, 'must be an object');
    const item = entry as Record<string, unknown>;
    const text = (key: string): string => {
      const value = item[key];
      if (typeof value !== 'string' || value.trim() === '') fail(`${path}.${key}`, 'must be a non-empty string');
      return value;
    };
    const id = text('id');
    if (!/^[a-z0-9-]+$/.test(id)) fail(`${path}.id`, 'may contain lower-case letters, digits and hyphens only');
    if (seen.has(id)) fail(`${path}.id`, `"${id}" is used more than once`);
    seen.add(id);
    if (item.file !== null && (typeof item.file !== 'string' || !/^[A-Za-z0-9_\-/]+\.json$/.test(item.file))) {
      fail(`${path}.file`, 'must be null or a .json path below the data directory');
    }
    if (index === 0 && item.file !== null) fail(`${path}.file`, 'must be null: the first mission is the default scenario.json');
    if (index > 0 && item.file === null) fail(`${path}.file`, 'must name a scenario file: only the first mission is scenario.json');
    return { id, name: text('name'), file: item.file as string | null, landform: text('landform'), summary: text('summary') };
  });
}

/** The mission id asked for in a query string (`?mission=coastal-raid`), or null. */
export function missionIdFromQuery(search: string): string | null {
  const id = new URLSearchParams(search).get('mission');
  return id === null || id.trim() === '' ? null : id.trim();
}

/** The map a scenario is played on: its seed, with the landform and biome it names. */
export function scenarioTerrain(scenario: Pick<Scenario, 'defaultSeed' | 'terrain'>): Terrain {
  return generateTerrain(scenario.defaultSeed, {
    ...(scenario.terrain?.archetype === undefined ? {} : { archetype: scenario.terrain.archetype as TerrainArchetype }),
    ...(scenario.terrain?.biome === undefined ? {} : { biome: scenario.terrain.biome as TerrainBiome }),
  });
}
