/**
 * Run-time loading of the phase-2 mission data from public/data (same-origin
 * static files only).
 */
import { validateClutter } from '../sim/clutter';
import type { ClutterFile } from '../sim/clutter';
import { validateKit } from '../game/kit';
import type { KitCatalogue } from '../game/kit';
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

export async function loadClutter(baseUrl: string = import.meta.env.BASE_URL): Promise<ClutterFile> {
  return validateClutter(await fetchJson('clutter.json', baseUrl));
}

export async function loadKit(baseUrl: string = import.meta.env.BASE_URL): Promise<KitCatalogue> {
  return validateKit(await fetchJson('kit.json', baseUrl));
}

export async function loadThreatCards(threatIds: readonly string[], baseUrl: string = import.meta.env.BASE_URL): Promise<ThreatCard[]> {
  return validateThreatCards(await fetchJson('threatCards.json', baseUrl), threatIds);
}
