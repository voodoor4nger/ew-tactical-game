/**
 * Run-time loading of the phase-2 mission data from public/data (same-origin
 * static files only).
 */
import { validateClutter } from '../sim/clutter';
import type { ClutterFile } from '../sim/clutter';
import { validateKit } from '../game/kit';
import type { KitCatalogue } from '../game/kit';
import { validateMissionIndex } from '../game/missions';
import type { MissionEntry } from '../game/missions';
import { validateThreatCards } from '../game/threatCards';
import type { ThreatCard } from '../game/threatCards';

async function fetchJson(fileName: string, baseUrl: string): Promise<unknown> {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const response = await fetch(`${base}data/${fileName}`);
  if (!response.ok) throw new Error(`${fileName}: could not fetch (HTTP ${response.status} ${response.statusText})`);
  try {
    return await response.json();
  } catch {
    throw new Error(`${fileName}: is not valid JSON`);
  }
}

/** The list of missions (missions/index.json). */
export async function loadMissionIndex(baseUrl: string = import.meta.env.BASE_URL): Promise<MissionEntry[]> {
  return validateMissionIndex(await fetchJson('missions/index.json', baseUrl));
}

/** The text of a mission's scenario file, for `parseScenarioBundle`. */
export async function loadMissionFile(file: string, baseUrl: string = import.meta.env.BASE_URL): Promise<string> {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const response = await fetch(`${base}data/${file}`);
  if (!response.ok) throw new Error(`${file}: could not fetch (HTTP ${response.status} ${response.statusText})`);
  return response.text();
}

export async function loadClutter(baseUrl: string = import.meta.env.BASE_URL): Promise<ClutterFile> {
  return validateClutter(await fetchJson('clutter.json', baseUrl));
}

export async function loadKit(baseUrl: string = import.meta.env.BASE_URL): Promise<KitCatalogue> {
  return validateKit(await fetchJson('kit.json', baseUrl));
}

export async function loadThreatCards(threatIds: readonly string[], baseUrl: string = import.meta.env.BASE_URL): Promise<ThreatCard[]> {
  return validateThreatCards(await fetchJson('threatCards.json', baseUrl), threatIds);
}
