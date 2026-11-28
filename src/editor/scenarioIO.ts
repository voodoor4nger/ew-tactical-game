/**
 * Saving and loading a scenario as one JSON file (download / upload, no server):
 * the scenario (emitters, mission settings, operation) together with the
 * background clutter. Pure: text in, validated data out, and back.
 */
import { validateGameData } from '../data/loaders';
import type { GameData, Scenario } from '../data/types';
import { validateClutter } from '../sim/clutter';
import type { ClutterFile } from '../sim/clutter';

export const SCENARIO_FILE_FORMAT = 'ew-tactical-scenario';
export const SCENARIO_FILE_VERSION = 1;

export interface ScenarioBundle {
  readonly scenario: Scenario;
  readonly clutter: ClutterFile;
}

/** The bundle as the text of a scenario file (stable key order, two-space indent). */
export function serializeScenarioBundle(bundle: ScenarioBundle): string {
  return `${JSON.stringify(
    { format: SCENARIO_FILE_FORMAT, version: SCENARIO_FILE_VERSION, scenario: bundle.scenario, clutter: bundle.clutter },
    null,
    2,
  )}\n`;
}

/**
 * Parses and validates the text of a scenario file against the catalogue (threat
 * ids, frequency bands). Throws an Error with a message that names the problem.
 */
export function parseScenarioBundle(text: string, catalogue: Pick<GameData, 'threats' | 'sensors' | 'vegetation'>): ScenarioBundle {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('Scenario file: not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('Scenario file: must be a JSON object');
  const file = raw as Record<string, unknown>;
  if (file.format !== SCENARIO_FILE_FORMAT) {
    throw new Error(`Scenario file: "format" must be "${SCENARIO_FILE_FORMAT}" (is this a scenario saved from this app?)`);
  }
  if (file.version !== SCENARIO_FILE_VERSION) {
    throw new Error(`Scenario file: version ${String(file.version)} is not supported (this build reads version ${SCENARIO_FILE_VERSION})`);
  }
  const scenario = validateGameData({
    threats: catalogue.threats,
    sensors: catalogue.sensors,
    vegetation: catalogue.vegetation,
    scenario: file.scenario,
  }).scenario;
  return { scenario, clutter: validateClutter(file.clutter) };
}

/** A file name for a saved scenario: its name in lower case with dashes. */
export function scenarioFileName(scenario: Scenario): string {
  const slug = scenario.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `${slug === '' ? 'scenario' : slug}.json`;
}
