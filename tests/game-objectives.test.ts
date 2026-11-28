import { describe, expect, it } from 'vitest';
import scenarioJson from '../public/data/scenario.json';
import sensorsJson from '../public/data/sensors.json';
import threatsJson from '../public/data/threats.json';
import vegetationJson from '../public/data/vegetation.json';
import { validateGameData } from '../src/data/loaders';
import { parseExposure, parseObjectives } from '../src/data/missionSchema';
import type { MissionObjective } from '../src/data/types';
import { DEFAULT_EXPOSURE_SETTINGS, jamExposureRatePerS } from '../src/game/exposure';
import {
  DEFAULT_JAM_DURATION_S,
  DEFAULT_LINK_SNR_DB,
  DEFAULT_REQUIRED_SNR_DB,
  DEGRADED_CREDIT_FOR_DISRUPT,
  formatHoldTime,
  jamCreditRate,
  jamObjectivePoints,
  jamObjectives,
  locateEmitterIds,
  objectiveLines,
} from '../src/game/objectives';
import { scoreMission, DEFAULT_SCORING_SETTINGS } from '../src/game/scoring';

const IDS = new Set(['E1', 'E2', 'E3']);
const raw = { threats: threatsJson, sensors: sensorsJson, vegetation: vegetationJson, scenario: scenarioJson };

describe('objectives', () => {
  const objectives: MissionObjective[] = [
    { emitterId: 'E1', task: 'locate' },
    { emitterId: 'E2', task: 'locate' },
    { emitterId: 'E2', task: 'disrupt', points: 30, durationS: 180, linkSnrDb: 45, description: 'the command post datalink' },
    { emitterId: 'E3', task: 'degrade' },
  ];

  it('without a list every enemy emitter is to be located and nothing is jammed', () => {
    expect(locateEmitterIds(undefined, ['E1', 'E2', 'E3'])).toEqual(['E1', 'E2', 'E3']);
    expect(jamObjectives(undefined, () => 7)).toEqual([]);
  });

  it('with a list only the listed emitters are locate targets, in emitter order', () => {
    expect(locateEmitterIds(objectives, ['E3', 'E2', 'E1'])).toEqual(['E2', 'E1']);
    expect(locateEmitterIds([], ['E1'])).toEqual([]);
  });

  it('fills in the defaults of a jamming objective', () => {
    expect(jamObjectives(objectives, (id) => (id === 'E3' ? 20 : 99))).toEqual([
      { emitterId: 'E2', task: 'disrupt', points: 30, durationS: 180, linkSnrDb: 45, requiredSnrDb: DEFAULT_REQUIRED_SNR_DB, description: 'the command post datalink' },
      { emitterId: 'E3', task: 'degrade', points: 20, durationS: DEFAULT_JAM_DURATION_S, linkSnrDb: DEFAULT_LINK_SNR_DB, requiredSnrDb: DEFAULT_REQUIRED_SNR_DB, description: null },
    ]);
  });

  it('credit: the asked effect or better counts fully, a merely degraded link half towards "disrupt"', () => {
    expect(jamCreditRate('degrade', 'none')).toBe(0);
    expect(jamCreditRate('degrade', 'degraded')).toBe(1);
    expect(jamCreditRate('degrade', 'disrupted')).toBe(1);
    expect(jamCreditRate('disrupt', 'none')).toBe(0);
    expect(jamCreditRate('disrupt', 'degraded')).toBe(DEGRADED_CREDIT_FOR_DISRUPT);
    expect(jamCreditRate('disrupt', 'disrupted')).toBe(1);
    // A hopper only suffers on the channels the jamming reaches.
    expect(jamCreditRate('degrade', 'disrupted', 0.4)).toBeCloseTo(0.4, 12);
    expect(jamCreditRate('disrupt', 'degraded', 0.4)).toBeCloseTo(0.2, 12);
    expect(jamCreditRate('degrade', 'degraded', 7)).toBe(1);
    expect(jamCreditRate('degrade', 'degraded', -1)).toBe(0);
  });

  it('points are proportional to the time the effect was held, capped at the full value', () => {
    const objective = { points: 30, durationS: 180 };
    expect(jamObjectivePoints(objective, 0)).toBe(0);
    expect(jamObjectivePoints(objective, 60)).toBeCloseTo(10, 12);
    expect(jamObjectivePoints(objective, 180)).toBe(30);
    expect(jamObjectivePoints(objective, 5000)).toBe(30);
    expect(jamObjectivePoints(objective, -5)).toBe(0);
  });

  it('writes the task lines of the brief: locate by system, then each jamming task', () => {
    const names: Record<string, string> = { E1: 'KESTREL-7', E2: 'MAGPIE-3', E3: 'HERON-12', E4: 'MAGPIE-3' };
    const lines = objectiveLines(
      [...objectives, { emitterId: 'E4', task: 'locate' }],
      ['E1', 'E2', 'E3', 'E4'],
      (id) => names[id],
      () => 20,
    );
    expect(lines).toEqual([
      'Locate KESTREL-7, MAGPIE-3 ×2: report a fix on each.',
      'Disrupt the command post datalink: hold the effect for 3 min in total (30 points).',
      'Degrade HERON-12: hold the effect for 2 min in total (20 points).',
    ]);
    expect(objectiveLines(undefined, ['E1'], (id) => names[id], () => 20)).toEqual(['Locate KESTREL-7: report a fix on each.']);
    expect(formatHoldTime(90)).toBe('90 s');
    expect(formatHoldTime(60)).toBe('1 min');
  });
});

describe('scenario schema: objectives and jamming exposure', () => {
  it('parses a valid list', () => {
    expect(
      parseObjectives(
        [
          { emitterId: 'E1', task: 'locate' },
          { emitterId: 'E1', task: 'disrupt', points: 30, durationS: 180, linkSnrDb: 45, requiredSnrDb: 12, description: 'x' },
          { emitterId: 'E2', task: 'degrade' },
        ],
        IDS,
      ),
    ).toEqual([
      { emitterId: 'E1', task: 'locate' },
      { emitterId: 'E1', task: 'disrupt', points: 30, durationS: 180, linkSnrDb: 45, requiredSnrDb: 12, description: 'x' },
      { emitterId: 'E2', task: 'degrade' },
    ]);
    expect(parseObjectives([], IDS)).toEqual([]);
  });

  it('rejects bad lists with a message that names the field', () => {
    expect(() => parseObjectives({}, IDS)).toThrow(/mission\.objectives must be an array/);
    expect(() => parseObjectives([{ emitterId: 'E9', task: 'locate' }], IDS)).toThrow(/objectives\[0\]\.emitterId "E9" is not a scenario emitter/);
    expect(() => parseObjectives([{ emitterId: 'E1', task: 'destroy' }], IDS)).toThrow(/objectives\[0\]\.task must be 'locate', 'degrade' or 'disrupt'/);
    expect(() => parseObjectives([{ emitterId: 'E1', task: 'degrade', durationS: 0 }], IDS)).toThrow(/durationS must be greater than 0/);
    expect(() => parseObjectives([{ emitterId: 'E1', task: 'degrade', points: -1 }], IDS)).toThrow(/points must not be negative/);
    expect(() => parseObjectives([{ emitterId: 'E1', task: 'locate', points: 5 }], IDS)).toThrow(/points applies to 'degrade' and 'disrupt' objectives only/);
    expect(() => parseObjectives([{ emitterId: 'E1', task: 'degrade', jam: true }], IDS)).toThrow(/objectives\[0\]\.jam is not a known field/);
    expect(() => parseObjectives([{ emitterId: 'E1', task: 'degrade' }, { emitterId: 'E1', task: 'disrupt' }], IDS)).toThrow(/objectives\[1\] is a second jamming objective for "E1"/);
    expect(() => parseObjectives([{ emitterId: 'E1', task: 'locate' }, { emitterId: 'E1', task: 'locate' }], IDS)).toThrow(/second locate objective/);
  });

  it('the shipped scenario asks for six fixes, one disruption and one degradation', () => {
    const mission = validateGameData(raw).scenario.mission!;
    const objectives = mission.objectives!;
    expect(objectives.filter((objective) => objective.task === 'locate').map((objective) => objective.emitterId)).toEqual(['E1', 'E2', 'E3', 'E4', 'E5', 'E6']);
    expect(objectives.filter((objective) => objective.task !== 'locate')).toEqual([
      { emitterId: 'E4', task: 'disrupt', points: 30, durationS: 180, linkSnrDb: 45, description: 'the MAGPIE-3 command post datalink in front of OBJ FALCON' },
      { emitterId: 'E6', task: 'degrade', points: 20, durationS: 120, linkSnrDb: 40, description: 'the HERON-12 drone control link' },
    ]);
    expect(mission.exposure?.jamRatePerMin).toBe(0.15);
    // The brief names both jamming tasks.
    expect(mission.briefing).toMatch(/disrupt/);
    expect(mission.briefing).toMatch(/degrade/);
    const badObjective = { ...scenarioJson, mission: { ...scenarioJson.mission, objectives: [{ emitterId: 'E77', task: 'locate' }] } };
    expect(() => validateGameData({ ...raw, scenario: badObjective })).toThrow(/E77/);
  });

  it('the jamming exposure rate is optional and defaults to 0.2 per minute', () => {
    const base = { baseRatePerMin: 0.01, losFactor: 2, transmitJump: 0.03, threshold: 1, penalty: 'relocate', afterRelocation: 0.3 };
    expect(parseExposure(base).jamRatePerMin).toBeUndefined();
    expect(parseExposure({ ...base, jamRatePerMin: 0.5 }).jamRatePerMin).toBe(0.5);
    expect(() => parseExposure({ ...base, jamRatePerMin: -1 })).toThrow(/jamRatePerMin must not be negative/);
    expect(jamExposureRatePerS(parseExposure(base))).toBeCloseTo(0.2 / 60, 12);
    expect(jamExposureRatePerS({ ...DEFAULT_EXPOSURE_SETTINGS, jamRatePerMin: 0.6 })).toBeCloseTo(0.01, 12);
    expect(jamExposureRatePerS({ ...DEFAULT_EXPOSURE_SETTINGS, jamRatePerMin: 0 })).toBe(0);
  });
});

describe('scoring with jamming objectives', () => {
  it('adds the jamming points to the total and to the maximum', () => {
    const score = scoreMission({
      targets: [],
      jamming: [
        { emitterId: 'E4', label: 'MAGPIE-3 / E4', task: 'disrupt', description: null, maxPoints: 30, requiredS: 180, effectiveS: 90, points: 15 },
        { emitterId: 'E6', label: 'HERON-12 / E6', task: 'degrade', description: null, maxPoints: 20, requiredS: 120, effectiveS: 120, points: 20 },
      ],
      tracks: [],
      nominatedFixes: [],
      firstBearingS: new Map(),
      events: [{ timeS: 5, kind: 'forced-relocation', teamId: 'S4', text: '' }],
      settings: DEFAULT_SCORING_SETTINGS,
    });
    expect(score.jamPoints).toBe(35);
    expect(score.maxPoints).toBe(50);
    expect(score.total).toBe(35 - DEFAULT_SCORING_SETTINGS.forcedRelocationPenalty);
    expect(score.jamming).toHaveLength(2);
  });

  it('without jamming objectives the score is what it was', () => {
    const score = scoreMission({ targets: [], tracks: [], nominatedFixes: [], firstBearingS: new Map(), events: [], settings: DEFAULT_SCORING_SETTINGS });
    expect(score).toMatchObject({ jamming: [], jamPoints: 0, total: 0, maxPoints: 0 });
  });
});
