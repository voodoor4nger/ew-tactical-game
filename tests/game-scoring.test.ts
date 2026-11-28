import { describe, expect, it } from 'vitest';
import threatCardsJson from '../public/data/threatCards.json';
import { solveFix } from '../src/df/fix';
import type { Fix } from '../src/df/fix';
import {
  advanceFraction,
  distanceToFlotM,
  flotAt,
  isFriendlySide,
  pointAlongLine,
  signedDistanceToLineM,
  supportDeadlineS,
  unitPositionAt,
} from '../src/game/operation';
import { DEFAULT_SCORING_SETTINGS, accuracyFactor, scoreMission, timeFactor } from '../src/game/scoring';
import type { ScoringTarget } from '../src/game/scoring';
import { threatPriority, validateThreatCards } from '../src/game/threatCards';
import type { SignalTrack } from '../src/spectrum/tracks';
import { DATA } from './helpers/missionWorld';

const TRUTH = { xM: 7000, yM: 6000 };
const SITES: Array<[number, number]> = [[1000, 12_000], [13_000, 11_000], [8000, 500]];
const bearingTo = (x: number, y: number, target = TRUTH) => ((Math.atan2(target.xM - x, y - target.yM) * 180) / Math.PI + 360) % 360;

function fixAt(target: { xM: number; yM: number }, sigmaDeg: number, nominatedAtS: number, id = 'F1', trackId = 'T1'): Fix {
  const solution = solveFix(SITES.map(([x, y]) => ({ originXM: x, originYM: y, bearingDeg: bearingTo(x, y, target), sigmaDeg })))!;
  return { ...solution, id, trackId, timeS: nominatedAtS, lobIds: [], nominated: true, nominatedAtS, aged: false };
}

const track = (id: string, truthEmitterId: string | null, identity = 'unknown'): SignalTrack => ({
  id, freqMhz: 350, bandMinMhz: 349.9, bandMaxMhz: 350.1, estimatedBandwidthHz: 200_000, hopping: false,
  firstSeenS: 10, lastSeenS: 20, identity, taggedBySensorId: 'S1', truthEmitterId,
});

const target = (emitterId: string, priority: number, deadlineS: number | null, position = TRUTH): ScoringTarget => ({
  emitterId, label: emitterId, threatId: 'MAGPIE-3', priority, deadlineS, positionAt: () => position,
});

describe('scoring', () => {
  it('[spec] truth inside the 95 % ellipse scores; truth outside scores 0', () => {
    const good = fixAt(TRUTH, 1, 100);
    expect(good.areaKm2).toBeLessThan(1);
    expect(accuracyFactor(good, TRUTH, DEFAULT_SCORING_SETTINGS)).toBe(1);
    // the same tight ellipse centred 3 km away does not contain the truth
    const miss = fixAt({ xM: TRUTH.xM + 3000, yM: TRUTH.yM }, 1, 100);
    expect(accuracyFactor(miss, TRUTH, DEFAULT_SCORING_SETTINGS)).toBe(0);

    const base = { tracks: [track('T1', 'E1')], firstBearingS: new Map([['E1', 60]]), events: [], settings: DEFAULT_SCORING_SETTINGS };
    const hit = scoreMission({ ...base, targets: [target('E1', 40, 500)], nominatedFixes: [good] });
    expect(hit.targets[0]).toMatchObject({ insideEllipse: true, onTime: true, points: 40, fixId: 'F1', firstBearingS: 60, found: true });
    expect(hit.targets[0].missM).toBeLessThan(1);
    expect(hit.total).toBe(40);
    const outside = scoreMission({ ...base, targets: [target('E1', 40, 500)], nominatedFixes: [miss] });
    expect(outside.targets[0]).toMatchObject({ insideEllipse: false, points: 0 });
    expect(outside.targets[0].missM).toBeCloseTo(3000, -1);
    expect(outside.total).toBe(0);
  });

  it('scales down for a large ellipse, with a floor', () => {
    const loose = fixAt(TRUTH, 6, 100);
    expect(loose.areaKm2).toBeGreaterThan(1);
    expect(accuracyFactor(loose, TRUTH, DEFAULT_SCORING_SETTINGS)).toBeCloseTo(Math.max(0.2, 1 / loose.areaKm2), 12);
    const huge = fixAt(TRUTH, 40, 100);
    expect(accuracyFactor(huge, TRUTH, DEFAULT_SCORING_SETTINGS)).toBe(0.2);
  });

  it('a late fix scores the late factor; no deadline means never late', () => {
    expect(timeFactor(400, 500, DEFAULT_SCORING_SETTINGS)).toBe(1);
    expect(timeFactor(500, 500, DEFAULT_SCORING_SETTINGS)).toBe(1);
    expect(timeFactor(501, 500, DEFAULT_SCORING_SETTINGS)).toBe(0.4);
    expect(timeFactor(1199, null, DEFAULT_SCORING_SETTINGS)).toBe(1);
    const late = scoreMission({
      targets: [target('E1', 40, 500)], tracks: [track('T1', 'E1')], nominatedFixes: [fixAt(TRUTH, 1, 900)],
      firstBearingS: new Map(), events: [], settings: DEFAULT_SCORING_SETTINGS,
    });
    expect(late.targets[0]).toMatchObject({ onTime: false, timeFactor: 0.4 });
    expect(late.total).toBeCloseTo(16, 9);
  });

  it('takes the best nomination per target, counts found and fixed targets, and applies penalties', () => {
    const score = scoreMission({
      targets: [target('E1', 40, null), target('E2', 20, null, { xM: 3000, yM: 3000 }), target('E3', 30, null)],
      tracks: [track('T1', 'E1'), track('T2', 'E1'), track('T3', 'E2', 'neutral'), track('T4', 'C-FM1', 'friendly'), track('T5', null)],
      nominatedFixes: [fixAt({ xM: TRUTH.xM + 4000, yM: TRUTH.yM }, 1, 100, 'F1', 'T1'), fixAt(TRUTH, 1, 200, 'F2', 'T2')],
      firstBearingS: new Map(),
      events: [
        { timeS: 5, kind: 'forced-relocation', teamId: 'S1', text: '' },
        { timeS: 9, kind: 'team-lost', teamId: 'S2', text: '' },
        { timeS: 9, kind: 'cue-sent', teamId: 'S2', text: '' },
      ],
      settings: DEFAULT_SCORING_SETTINGS,
    });
    expect(score.targets[0]).toMatchObject({ fixId: 'F2', points: 40 });
    expect(score.targets[1]).toMatchObject({ found: true, fixId: null, points: 0 });
    expect(score.targets[2]).toMatchObject({ found: false, points: 0 });
    // only the ENEMY signal called neutral is a misidentification
    expect(score.misidentifications).toEqual([{ trackId: 'T3', identity: 'neutral', truthLabel: 'E2' }]);
    expect(score).toMatchObject({ lostTeams: 1, forcedRelocations: 1, targetPoints: 40, penaltyPoints: 35, total: 5, maxPoints: 90, targetsFound: 2, targetsFixed: 1 });
  });
});

describe('the supported operation', () => {
  const operation = DATA.scenario.mission!.operation!;

  it('the FLOT holds until the line of departure time, then advances to its last keyframe', () => {
    expect(flotAt(operation, 0)).toEqual(operation.flot[0].line);
    expect(flotAt(operation, 300)).toEqual(operation.flot[0].line);
    expect(flotAt(operation, 99_999)).toEqual(operation.flot[2].line);
    const half = flotAt(operation, 750);
    expect(half[2].yM).toBeCloseTo((8600 + 5200) / 2, 9);
    expect(advanceFraction(operation, 0)).toBe(0);
    expect(advanceFraction(operation, 1200)).toBe(1);
  });

  it('tells the friendly side from the enemy side, also beyond the ends of the line', () => {
    expect(isFriendlySide(operation, 0, 9435, 11_025)).toBe(true); // the high ridge south of the river
    expect(isFriendlySide(operation, 0, 7600, 4400)).toBe(false); // the objective
    expect(isFriendlySide(operation, 0, 15_300, 15_300)).toBe(true);
    expect(isFriendlySide(operation, 0, 100, 100)).toBe(false);
    // a point the advance passes changes sides
    expect(isFriendlySide(operation, 0, 7395, 6195)).toBe(false);
    expect(isFriendlySide(operation, 1200, 7395, 6195)).toBe(true);
    const line = [{ xM: 0, yM: 0 }, { xM: 10, yM: 0 }];
    expect(signedDistanceToLineM(line, 5, 3)).toBe(3);
    expect(signedDistanceToLineM(line, 5, -3)).toBe(-3);
    expect(signedDistanceToLineM(line, 20, 4)).toBe(4); // beyond the end: the line extends
  });

  it('every enemy emitter of the scenario starts on the enemy side, and the friendly nets on the friendly side', async () => {
    const { newWorld, CLUTTER } = await import('./helpers/missionWorld');
    const world = newWorld();
    for (const emitter of world.sim.emitters.filter((candidate) => candidate.side === 'enemy')) {
      expect(isFriendlySide(operation, 0, emitter.xM, emitter.yM)).toBe(false);
    }
    for (const clutter of CLUTTER.emitters.filter((candidate) => candidate.side === 'friendly')) {
      expect(isFriendlySide(operation, 0, clutter.xM, clutter.yM)).toBe(true);
    }
  });

  it('the unit moves along the axis in step with the FLOT, and deadlines follow the advance', () => {
    expect(unitPositionAt(operation, 0)).toMatchObject({ xM: 9800, yM: 11_000 });
    expect(unitPositionAt(operation, 1200)).toMatchObject({ xM: 7600, yM: 4600 });
    const mid = pointAlongLine([{ xM: 0, yM: 0 }, { xM: 0, yM: -100 }, { xM: 100, yM: -100 }], 0.75);
    expect(mid).toMatchObject({ xM: 50, yM: -100, headingDeg: 90 });
    // a point on the axis ahead of the line of departure: the FLOT comes within 1.5 km of it during the advance
    const deadline = supportDeadlineS(operation, 7395, 6195)!;
    expect(deadline).toBeGreaterThan(300);
    expect(deadline).toBeLessThan(1200);
    expect(distanceToFlotM(operation, deadline, 7395, 6195)).toBeLessThanOrEqual(operation.supportDistanceM);
    expect(distanceToFlotM(operation, deadline - 10, 7395, 6195)).toBeGreaterThan(operation.supportDistanceM);
    expect(supportDeadlineS(operation, 4005, 4395)).toBeNull(); // far from the advance: no deadline
    expect(supportDeadlineS(operation, 8000, 8000)).toBe(0); // already within the distance at the start
  });
});

describe('threat cards', () => {
  const ids = DATA.threats.map((threat) => threat.id);

  it('there is one card per threat type, in general terms only', () => {
    const cards = validateThreatCards(threatCardsJson, ids);
    expect(cards.map((card) => card.threatId)).toEqual(ids);
    expect(threatPriority(cards, 'MAGPIE-3')).toBe(40);
    expect(threatPriority(cards, null)).toBe(0);
    // no card gives away an exact operating frequency of the scenario's emitters
    for (const card of cards) {
      const text = JSON.stringify(card);
      for (const threat of DATA.threats) expect(text).not.toContain(` ${threat.nominalFreqMhz} MHz`);
    }
  });

  it('rejects unknown threats, duplicates and missing cards', () => {
    expect(() => validateThreatCards(threatCardsJson, ['KESTREL-7'])).toThrow(/not in threats.json/);
    expect(() => validateThreatCards({ version: 1, cards: [] }, ids)).toThrow(/no card for threat/);
    const twice = { version: 1, cards: [...threatCardsJson.cards, threatCardsJson.cards[0]] };
    expect(() => validateThreatCards(twice, ids)).toThrow(/more than one card/);
    expect(() => validateThreatCards({ version: 2, cards: [] }, ids)).toThrow(/version/);
  });
});
