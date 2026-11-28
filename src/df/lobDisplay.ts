/**
 * Which lines of bearing are on the map, and how strongly: a bearing has a time to
 * live, fades over it and then leaves the map. Pure functions, no DOM.
 *
 * This is display only. Which bearings go into a fix is decided by the fix's own
 * time window (`FIX_WINDOW_S` in ./fix), whatever is drawn.
 */
import type { Lob } from './bearing';

/** Times to live the player can choose (s of mission time). */
export const LOB_TTL_CHOICES_S: readonly number[] = [15, 30, 60, 120, 300];
/** Time to live of a bearing on the map unless the player chooses another (s). */
export const DEFAULT_LOB_TTL_S = 30;
/** Opacity of a bearing at the very end of its life; it is removed right after. */
export const LOB_END_OPACITY = 0.2;
/** Opacity of the older bearings when the whole mission is shown (debrief). */
export const LOB_ARCHIVE_OPACITY = 0.3;

/** The nearest allowed time to live to `valueS`; the default for anything that is not a positive number. */
export function normalizeLobTtlS(valueS: unknown): number {
  if (typeof valueS !== 'number' || !Number.isFinite(valueS) || valueS <= 0) return DEFAULT_LOB_TTL_S;
  let best = LOB_TTL_CHOICES_S[0];
  for (const choiceS of LOB_TTL_CHOICES_S) {
    if (Math.abs(choiceS - valueS) < Math.abs(best - valueS)) best = choiceS;
  }
  return best;
}

/** "15 s", "1 min", "5 min". */
export function formatLobTtl(ttlS: number): string {
  return ttlS < 60 ? `${ttlS} s` : `${ttlS / 60} min`;
}

/**
 * Opacity of a bearing by its age: 1 when fresh, falling linearly to LOB_END_OPACITY
 * at the end of its time to live, 0 (not drawn) after that. A bearing "from the
 * future" (the clock was reset) counts as fresh.
 */
export function lobOpacity(ageS: number, ttlS: number): number {
  if (!(ageS > 0)) return 1;
  if (!(ttlS > 0) || ageS > ttlS) return 0;
  return 1 - ((1 - LOB_END_OPACITY) * ageS) / ttlS;
}

/** A bearing chosen for the map. */
export interface ShownLob {
  readonly lob: Lob;
  /** 0 < opacity <= 1 */
  readonly opacity: number;
  /**
   * True for the newest bearing a team has on a track. Only these carry a label and
   * the uncertainty wedge; the older ones are bare rays, so a team that takes a
   * bearing every few seconds does not bury the map.
   */
  readonly latest: boolean;
}

export interface LobDisplayOptions {
  /** Time to live (s). */
  readonly ttlS: number;
  /** Show every bearing regardless of age (the debrief): old ones are drawn faint. */
  readonly showAll?: boolean;
}

/**
 * The bearings to draw at mission time `timeS`, in their stored order: those no
 * older than the time to live (all of them with `showAll`), with their opacity
 * and whether each is the newest of its team on its track.
 */
export function lobsToShow(lobs: readonly Lob[], timeS: number, options: LobDisplayOptions): ShownLob[] {
  // Newest bearing of every (team, track) pair; of two taken at the same time, the later stored one.
  const newest = new Map<string, Lob>();
  for (const lob of lobs) {
    const key = `${lob.teamId}\u0000${lob.trackId}`;
    const known = newest.get(key);
    if (known === undefined || lob.timeS >= known.timeS) newest.set(key, lob);
  }
  const shown: ShownLob[] = [];
  for (const lob of lobs) {
    const latest = newest.get(`${lob.teamId}\u0000${lob.trackId}`) === lob;
    let opacity = lobOpacity(timeS - lob.timeS, options.ttlS);
    if (options.showAll === true) opacity = Math.max(opacity, latest ? 1 : LOB_ARCHIVE_OPACITY);
    if (opacity > 0) shown.push({ lob, opacity, latest });
  }
  return shown;
}
