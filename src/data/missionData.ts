/**
 * Run-time loading of the phase-2 mission data from public/data (same-origin
 * static files only).
 */
import { validateClutter } from '../sim/clutter';
import type { ClutterFile } from '../sim/clutter';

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
