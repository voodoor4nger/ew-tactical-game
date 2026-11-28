import { describe, expect, it } from 'vitest';
import type { Lob } from '../src/df/bearing';
import { FIX_WINDOW_S } from '../src/df/fix';
import {
  DEFAULT_LOB_TTL_S,
  LOB_ARCHIVE_OPACITY,
  LOB_END_OPACITY,
  LOB_TTL_CHOICES_S,
  formatLobTtl,
  lobOpacity,
  lobsToShow,
  normalizeLobTtlS,
} from '../src/df/lobDisplay';
import { lobDrawSpec } from '../src/df/lobView';

let nextId = 1;
function lob(teamId: string, trackId: string, timeS: number, overrides: Partial<Lob> = {}): Lob {
  const id = `L${nextId}`;
  nextId += 1;
  return {
    id,
    teamId,
    trackId,
    timeS,
    originXM: 1000,
    originYM: 2000,
    bearingDeg: 45,
    sigmaDeg: 3,
    snrDb: 20,
    manual: false,
    quality: 'good',
    truthEmitterId: 'E1',
    ...overrides,
  } as Lob;
}

describe('time to live choices', () => {
  it('offers ascending choices that include the default', () => {
    expect(LOB_TTL_CHOICES_S).toContain(DEFAULT_LOB_TTL_S);
    for (let i = 1; i < LOB_TTL_CHOICES_S.length; i += 1) {
      expect(LOB_TTL_CHOICES_S[i]).toBeGreaterThan(LOB_TTL_CHOICES_S[i - 1]);
    }
    // The player can keep on the map everything a fix is using.
    expect(Math.max(...LOB_TTL_CHOICES_S)).toBeGreaterThanOrEqual(FIX_WINDOW_S);
  });

  it('normalises anything to an allowed choice', () => {
    for (const choiceS of LOB_TTL_CHOICES_S) expect(normalizeLobTtlS(choiceS)).toBe(choiceS);
    expect(normalizeLobTtlS(40)).toBe(30);
    expect(normalizeLobTtlS(1)).toBe(15);
    expect(normalizeLobTtlS(100000)).toBe(300);
    for (const junk of [Number.NaN, 0, -30, Number.POSITIVE_INFINITY, '30', null, undefined, {}]) {
      expect(normalizeLobTtlS(junk)).toBe(DEFAULT_LOB_TTL_S);
    }
  });

  it('formats seconds and minutes', () => {
    expect(LOB_TTL_CHOICES_S.map(formatLobTtl)).toEqual(['15 s', '30 s', '1 min', '2 min', '5 min']);
  });
});

describe('lobOpacity', () => {
  it('is 1 when fresh and falls linearly to the end opacity at the time to live', () => {
    expect(lobOpacity(0, 30)).toBe(1);
    expect(lobOpacity(15, 30)).toBeCloseTo((1 + LOB_END_OPACITY) / 2, 12);
    expect(lobOpacity(30, 30)).toBeCloseTo(LOB_END_OPACITY, 12);
    let previous = 1;
    for (let ageS = 1; ageS <= 60; ageS += 1) {
      const opacity = lobOpacity(ageS, 60);
      expect(opacity).toBeLessThan(previous);
      expect(opacity).toBeGreaterThanOrEqual(LOB_END_OPACITY - 1e-12);
      previous = opacity;
    }
  });

  it('is 0 once the time to live has passed', () => {
    expect(lobOpacity(30.05, 30)).toBe(0);
    expect(lobOpacity(5000, 300)).toBe(0);
  });

  it('treats a bearing from the future as fresh and a useless time to live as expired', () => {
    expect(lobOpacity(-5, 30)).toBe(1);
    expect(lobOpacity(Number.NaN, 30)).toBe(1);
    expect(lobOpacity(1, 0)).toBe(0);
    expect(lobOpacity(1, Number.NaN)).toBe(0);
  });
});

describe('lobsToShow', () => {
  it('drops bearings older than the time to live and keeps the stored order', () => {
    const lobs = [lob('S1', 'T1', 10), lob('S1', 'T1', 40), lob('S2', 'T1', 69.9), lob('S1', 'T1', 100)];
    const shown = lobsToShow(lobs, 100, { ttlS: 30 });
    // Age 30.1 s is still inside a 30 s life? No: 100 - 69.9 = 30.1 > 30.
    expect(shown.map((entry) => entry.lob.id)).toEqual([lobs[3].id]);
    expect(lobsToShow(lobs, 100, { ttlS: 60 }).map((entry) => entry.lob.id)).toEqual([lobs[1].id, lobs[2].id, lobs[3].id]);
    expect(lobsToShow(lobs, 100, { ttlS: 300 }).map((entry) => entry.lob.id)).toEqual(lobs.map((entry) => entry.id));
  });

  it('a bearing exactly at its time to live is still shown, at the end opacity', () => {
    const shown = lobsToShow([lob('S1', 'T1', 70)], 100, { ttlS: 30 });
    expect(shown).toHaveLength(1);
    expect(shown[0].opacity).toBeCloseTo(LOB_END_OPACITY, 12);
  });

  it('everything leaves the map when no new bearing arrives', () => {
    const lobs = [lob('S1', 'T1', 10), lob('S2', 'T1', 12)];
    expect(lobsToShow(lobs, 20, { ttlS: 15 })).toHaveLength(2);
    expect(lobsToShow(lobs, 26, { ttlS: 15 })).toHaveLength(1);
    expect(lobsToShow(lobs, 28, { ttlS: 15 })).toHaveLength(0);
  });

  it('marks the newest bearing of every team on every track, and only that one', () => {
    const lobs = [
      lob('S1', 'T1', 80),
      lob('S1', 'T1', 85),
      lob('S1', 'T1', 90),
      lob('S2', 'T1', 82),
      lob('S1', 'T2', 70),
      lob('S1', 'T2', 88),
    ];
    const shown = lobsToShow(lobs, 90, { ttlS: 60 });
    expect(shown.filter((entry) => entry.latest).map((entry) => entry.lob.id)).toEqual([lobs[2].id, lobs[3].id, lobs[5].id]);
  });

  it('of two bearings of a team taken at the same instant, the later stored one is the newest', () => {
    const lobs = [lob('S1', 'T1', 50), lob('S1', 'T1', 50)];
    const shown = lobsToShow(lobs, 50, { ttlS: 30 });
    expect(shown.map((entry) => entry.latest)).toEqual([false, true]);
  });

  it('the newest bearing is the newest overall, even when it has itself expired', () => {
    // The newest (t = 50) is gone; the older one is not promoted in its place, it is gone too.
    const lobs = [lob('S1', 'T1', 20), lob('S1', 'T1', 50)];
    expect(lobsToShow(lobs, 100, { ttlS: 30 })).toHaveLength(0);
    const partly = lobsToShow([lob('S1', 'T1', 20), lob('S2', 'T1', 95)], 100, { ttlS: 30 });
    expect(partly).toHaveLength(1);
    expect(partly[0].lob.teamId).toBe('S2');
    expect(partly[0].latest).toBe(true);
  });

  it('a 5 s watch cadence leaves a bounded handful on the map', () => {
    const lobs: Lob[] = [];
    for (let timeS = 0; timeS <= 600; timeS += 5) lobs.push(lob('S1', 'T1', timeS), lob('S2', 'T1', timeS));
    const shown = lobsToShow(lobs, 600, { ttlS: DEFAULT_LOB_TTL_S });
    expect(shown.length).toBe(2 * (DEFAULT_LOB_TTL_S / 5 + 1));
    expect(shown.filter((entry) => entry.latest)).toHaveLength(2);
  });

  it('showAll keeps the whole mission: the newest at full strength, the rest faint', () => {
    const lobs = [lob('S1', 'T1', 10), lob('S1', 'T1', 500), lob('S2', 'T1', 300)];
    const shown = lobsToShow(lobs, 1200, { ttlS: 15, showAll: true });
    expect(shown).toHaveLength(3);
    expect(shown.map((entry) => entry.opacity)).toEqual([LOB_ARCHIVE_OPACITY, 1, 1]);
    expect(shown.map((entry) => entry.latest)).toEqual([false, true, true]);
  });

  it('handles no bearings and does not modify its input', () => {
    expect(lobsToShow([], 10, { ttlS: 30 })).toEqual([]);
    const lobs = Object.freeze([lob('S1', 'T1', 5)]);
    expect(() => lobsToShow(lobs, 10, { ttlS: 30 })).not.toThrow();
  });
});

describe('lobDrawSpec', () => {
  it('labels and wedges only the newest bearing of a team on a track', () => {
    const lobs = [lob('S1', 'T1', 61), lob('S1', 'T1', 65, { quality: 'degraded' })];
    const [older, newest] = lobsToShow(lobs, 70, { ttlS: 30 }).map((entry) => lobDrawSpec(entry, 'T1'));
    expect(older.label).toBeNull();
    expect(older.wedge).toBe(false);
    expect(newest.label).toBe('T1 01:05 ~');
    expect(newest.wedge).toBe(true);
    expect(newest.highlighted).toBe(true);
    expect(older.opacity).toBeLessThan(newest.opacity);
    expect(lobDrawSpec(lobsToShow(lobs, 70, { ttlS: 30 })[1], 'T9').highlighted).toBe(false);
  });
});
