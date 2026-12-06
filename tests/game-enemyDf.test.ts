import { describe, expect, it } from 'vitest';
import scenarioJson from '../public/data/scenario.json';
import { parseEnemyDf } from '../src/data/missionSchema';
import {
  ENEMY_DF_DEFAULTS,
  ENEMY_DF_DEFAULT_ANTENNA_HEIGHT_M,
  enemyBearing,
  enemyDfRules,
  enemyDfText,
  enemyFix,
  enemyThreatLevel,
  recentEnemyBearings,
  strikeHits,
} from '../src/game/enemyDf';
import type { EnemyBearingRequest } from '../src/game/enemyDf';
import type { Lob } from '../src/df/bearing';
import { bearingDeg } from '../src/rf/antenna';
import { DATA, newWorld } from './helpers/missionWorld';
import type { World } from './helpers/missionWorld';

const RULES = enemyDfRules({ sites: [{ id: 'DF1', xM: 0, yM: 0 }] });

function request(overrides: Partial<EnemyBearingRequest> = {}): EnemyBearingRequest {
  return {
    missionSeed: 7, siteId: 'DF1', siteXM: 1000, siteYM: 2000, teamId: 'S1', trueBearingDeg: 100,
    snrDb: 30, losClear: true, timeS: 50, serial: 1, ...overrides,
  };
}

describe('enemy DF rules', () => {
  it('fills in the defaults and keeps what the scenario sets', () => {
    expect(RULES).toMatchObject({ ...ENEMY_DF_DEFAULTS, sites: [{ id: 'DF1', xM: 0, yM: 0, antennaHeightM: ENEMY_DF_DEFAULT_ANTENNA_HEIGHT_M }] });
    const custom = enemyDfRules({ sites: [{ id: 'A', xM: 1, yM: 2, antennaHeightM: 25, reportsVia: 'E4' }], actionCepM: 200, penalty: 'lost' });
    expect(custom).toMatchObject({ actionCepM: 200, penalty: 'lost', windowS: ENEMY_DF_DEFAULTS.windowS });
    expect(custom.sites[0]).toEqual({ id: 'A', xM: 1, yM: 2, antennaHeightM: 25, reportsVia: 'E4' });
  });

  it('the shipped scenario has three sites on the enemy side, each reporting over a datalink', () => {
    const mission = DATA.scenario.mission!;
    expect(mission.enemyDf!.sites).toEqual([
      { id: 'DF1', xM: 10800, yM: 3000, reportsVia: 'E2' },
      { id: 'DF2', xM: 5400, yM: 4200, reportsVia: 'E4' },
      { id: 'DF3', xM: 1800, yM: 6000, reportsVia: 'E5' },
    ]);
  });

  it('rejects bad blocks with a message naming the field', () => {
    const ids = new Set(['E1', 'E2']);
    const site = { id: 'DF1', xM: 100, yM: 200 };
    expect(parseEnemyDf({ sites: [site] }, ids)).toEqual({ sites: [site] });
    expect(parseEnemyDf({ sites: [{ ...site, reportsVia: 'E2', antennaHeightM: 12 }], actionCepM: 300, penalty: 'lost', snrReqDb: 6 }, ids)).toEqual({
      sites: [{ ...site, antennaHeightM: 12, reportsVia: 'E2' }], actionCepM: 300, penalty: 'lost', snrReqDb: 6,
    });
    expect(() => parseEnemyDf({ sites: [] }, ids)).toThrow(/enemyDf\.sites must be a non-empty array/);
    expect(() => parseEnemyDf({ sites: [site, site] }, ids)).toThrow(/sites\[1\]\.id "DF1" is used more than once/);
    expect(() => parseEnemyDf({ sites: [{ ...site, reportsVia: 'E9' }] }, ids)).toThrow(/reportsVia "E9" is not a scenario emitter/);
    expect(() => parseEnemyDf({ sites: [{ ...site, antennaHeightM: 0 }] }, ids)).toThrow(/antennaHeightM must be greater than 0/);
    expect(() => parseEnemyDf({ sites: [{ id: 'DF1', xM: 'a', yM: 2 }] }, ids)).toThrow(/sites\[0\]\.xM/);
    expect(() => parseEnemyDf({ sites: [site], windowS: 0 }, ids)).toThrow(/windowS must be greater than 0/);
    expect(() => parseEnemyDf({ sites: [site], penalty: 'shoot' }, ids)).toThrow(/penalty must be 'relocate' or 'lost'/);
    expect(() => parseEnemyDf({ sites: [site], range: 5 }, ids)).toThrow(/enemyDf\.range is not a known field/);
    expect(() => parseEnemyDf({ sites: [site], freqMinMhz: 500, freqMaxMhz: 100 }, ids)).toThrow(/freqMaxMhz must be greater than freqMinMhz/);
    expect(scenarioJson.mission.enemyDf.sites).toHaveLength(3);
  });
});

describe('an enemy bearing', () => {
  it('needs the transmission to reach the site at the required SNR', () => {
    expect(enemyBearing(request({ snrDb: 7.9 }), RULES)).toBeNull();
    expect(enemyBearing(request({ snrDb: Number.NaN }), RULES)).toBeNull();
    expect(enemyBearing(request({ snrDb: 8 }), RULES)).not.toBeNull();
  });

  it('is stored as a bearing from the site on the team, and is the same every time for the same inputs', () => {
    const bearing = enemyBearing(request(), RULES)!;
    expect(bearing).toMatchObject({ teamId: 'DF1', trackId: 'S1', originXM: 1000, originYM: 2000, timeS: 50, quality: 'good', truthEmitterId: 'S1' });
    expect(bearing.sigmaDeg).toBe(6); // strong signal: the kit's best
    expect(enemyBearing(request(), RULES)).toEqual(bearing);
    expect(enemyBearing(request({ serial: 2 }), RULES)!.bearingDeg).not.toBe(bearing.bearingDeg);
    expect(enemyBearing(request({ losClear: false }), RULES)!.quality).toBe('degraded');
  });

  it('errors: a random part of 6 degrees around a site bias of 1.5 degrees (3 on a bent path)', () => {
    const errorsOf = (teamId: string, losClear: boolean): number[] => {
      const errors: number[] = [];
      for (let serial = 1; serial <= 400; serial += 1) {
        const bearing = enemyBearing(request({ teamId, losClear, serial }), RULES)!;
        errors.push(((bearing.bearingDeg - 100 + 540) % 360) - 180);
      }
      return errors;
    };
    const mean = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;
    const spread = (values: number[]): number => Math.sqrt(mean(values.map((value) => (value - mean(values)) ** 2)));
    const biases: number[] = [];
    const bentBiases: number[] = [];
    for (let team = 1; team <= 60; team += 1) {
      const errors = errorsOf(`S${team}`, true);
      expect(spread(errors)).toBeGreaterThan(5);
      expect(spread(errors)).toBeLessThan(7);
      biases.push(mean(errors));
      bentBiases.push(mean(errorsOf(`S${team}`, false)));
    }
    // The bias differs from team to team: about 1.5 degrees one sigma, twice that without a clear path.
    expect(spread(biases)).toBeGreaterThan(1);
    expect(spread(biases)).toBeLessThan(2.2);
    expect(spread(bentBiases) / spread(biases)).toBeGreaterThan(1.5);
  });
});

describe('the enemy fix', () => {
  const lob = (siteId: string, originXM: number, originYM: number, timeS: number, errorDeg = 0): Lob => ({
    id: `X${siteId}${timeS}`, teamId: siteId, trackId: 'S1', timeS, originXM, originYM,
    bearingDeg: bearingDeg(originXM, originYM, 5000, 9000) + errorDeg, sigmaDeg: 6, snrDb: 30, manual: false, quality: 'good', truthEmitterId: 'S1',
  });

  it('needs bearings from two sites inside the window', () => {
    expect(enemyFix([], 100, 300, 1.5)).toBeNull();
    expect(enemyFix([lob('A', 1000, 2000, 90)], 100, 300, 1.5)).toBeNull();
    expect(enemyFix([lob('A', 1000, 2000, 90), lob('A', 1000, 2000, 95)], 100, 300, 1.5)).toBeNull(); // one site only
    const fix = enemyFix([lob('A', 1000, 2000, 90), lob('B', 9000, 2000, 95)], 100, 300, 1.5)!;
    expect(Math.hypot(fix.xM - 5000, fix.yM - 9000)).toBeLessThan(1);
    // 301 s later the first bearing has aged out.
    expect(enemyFix([lob('A', 1000, 2000, 90), lob('B', 9000, 2000, 95)], 391.5, 300, 1.5)).toBeNull();
    expect(recentEnemyBearings([{ timeS: 10 }, { timeS: 200 }], 320, 300)).toEqual([{ timeS: 200 }]);
  });

  it('tightens as bearings repeat, down to what the site bias allows', () => {
    const cepWith = (count: number): number => {
      const bearings: Lob[] = [];
      for (let i = 0; i < count; i += 1) bearings.push(lob('A', 1000, 2000, 10 + i), lob('B', 9000, 2000, 10 + i), lob('C', 5000, 500, 10 + i));
      return enemyFix(bearings, 100, 300, 1.5)!.cep50M;
    };
    expect(cepWith(1)).toBeGreaterThan(2 * cepWith(8));
    expect(cepWith(8)).toBeGreaterThan(cepWith(60));
    // Many more bearings buy almost nothing: the bias floor.
    expect(cepWith(60) / cepWith(600)).toBeLessThan(1.12);
    // A less biased DF network fixes tighter with the same bearings.
    const bearings = [lob('A', 1000, 2000, 10), lob('B', 9000, 2000, 10), lob('A', 1000, 2000, 11), lob('B', 9000, 2000, 11)];
    expect(enemyFix(bearings, 100, 300, 0.5)!.cep50M).toBeLessThan(enemyFix(bearings, 100, 300, 3)!.cep50M);
  });

  it('threat level: nothing, heard, then actionCep over CEP up to 1', () => {
    expect(enemyThreatLevel(0, null, 400)).toBe(0);
    expect(enemyThreatLevel(1, null, 400)).toBe(0.1);
    expect(enemyThreatLevel(3, { cep50M: 4000 }, 400)).toBe(0.15);
    expect(enemyThreatLevel(3, { cep50M: 800 }, 400)).toBe(0.5);
    expect(enemyThreatLevel(3, { cep50M: 400 }, 400)).toBe(1);
    expect(enemyThreatLevel(3, { cep50M: 100 }, 400)).toBe(1);
  });

  it('fire hits what is within the lethal radius of the point aimed at', () => {
    expect(strikeHits(1000, 1000, 1000, 1250, 250)).toBe(true);
    expect(strikeHits(1000, 1000, 1000, 1251, 250)).toBe(false);
    expect(strikeHits(1000, 1000, 1200, 1200, 250)).toBe(false); // 283 m
  });

  it('describes what the enemy knows', () => {
    const base = { sitesWithBearings: 0, bearingCount: 0, fixCepM: null, strikeInS: null, level: 0 };
    expect(enemyDfText(base)).toBe('not heard');
    expect(enemyDfText({ ...base, sitesWithBearings: 1, bearingCount: 2 })).toBe('heard by 1 DF site');
    expect(enemyDfText({ ...base, sitesWithBearings: 3, bearingCount: 9, fixCepM: 874 })).toBe('enemy fix ±870 m');
    expect(enemyDfText({ ...base, sitesWithBearings: 3, fixCepM: 300, strikeInS: 41.2, level: 1 })).toBe('ENEMY FIRE in 42 s: move');
  });
});

// --- in the mission ---------------------------------------------------------------------

/** A jammer site on the east flank with a clear path to the command post and to the enemy's DF sites. */
const JAM_SITE = { xM: 12600, yM: 7320 };

/** S1 = search receiver (tags), S2 = DF team, S3 = jammer at JAM_SITE. Mission started, E4 tagged. */
function world(options: Parameters<typeof newWorld>[0] = {}): World & { trackId: string } {
  const created = newWorld(options);
  created.state.addSensor('SWEEP-W', 9720, 10680);
  created.state.addSensor('VECTOR-DF', 9435, 11025);
  created.state.addSensor('HAMMER-J', JAM_SITE.xM, JAM_SITE.yM);
  created.sim.start();
  created.run(1);
  return { ...created, trackId: created.tagEmitter('S1', 'E4') };
}

const eventsOf = (game: World, ...kinds: string[]): string[] => game.sim.events.filter((event) => kinds.includes(event.kind)).map((event) => `${Math.round(event.timeS)}:${event.kind}`);

describe('enemy DF in the mission', () => {
  it('the default mission uses the enemy DF network, not the exposure meter', () => {
    const game = world();
    expect(game.sim.enemyDf).not.toBeNull();
    expect(game.sim.enemyDf!.sites.map((site) => site.id)).toEqual(['DF1', 'DF2', 'DF3']);
    expect(newWorld({ enemyDf: null }).sim.enemyDf).toBeNull();
  });

  it('teams that only listen are never heard, however long and wherever they are', () => {
    const game = world();
    game.sim.setTask('S1', { kind: 'scan', minMhz: 30, maxMhz: 88 });
    game.sim.setTask('S2', { kind: 'watch', trackId: game.trackId });
    game.run(300);
    expect(game.sim.mission.lobsOfTrack(game.trackId).length).toBeGreaterThan(25); // the DF team was busy
    for (const teamId of ['S1', 'S2', 'S3']) {
      expect(game.sim.enemyDfStatus(teamId)).toEqual({ sitesWithBearings: 0, bearingCount: 0, fixCepM: null, strikeInS: null, level: 0 });
      expect(game.sim.team(teamId).exposure).toBe(0);
    }
    expect(eventsOf(game, 'enemy-fix', 'forced-relocation', 'team-lost', 'enemy-fire-missed')).toEqual([]);
  }, 30_000);

  it('one cue gives every site that hears it one bearing on the sender, roughly towards it', () => {
    const game = world();
    expect(game.sim.sendCue('S1', game.trackId, ['S2'])).toBe(1);
    const bearings = game.sim.enemyBearingsOn('S1');
    const status = game.sim.enemyDfStatus('S1');
    expect(bearings.length).toBe(status.sitesWithBearings);
    expect(status.sitesWithBearings).toBeGreaterThanOrEqual(2);
    expect(status.bearingCount).toBe(bearings.length);
    const sender = game.state.getSensor('S1')!;
    for (const bearing of bearings) {
      const site = game.sim.enemyDf!.sites.find((candidate) => candidate.id === bearing.teamId)!;
      expect(bearing.originXM).toBe(site.xM);
      const error = ((bearing.bearingDeg - bearingDeg(site.xM, site.yM, sender.xM, sender.yM) + 540) % 360) - 180;
      expect(Math.abs(error)).toBeLessThan(30);
    }
    // One burst is a loose fix: nowhere near tight enough to act on.
    expect(status.fixCepM).toBeGreaterThan(2 * game.sim.enemyDf!.actionCepM);
    expect(status.strikeInS).toBeNull();
    expect(status.level).toBeGreaterThan(0);
    expect(status.level).toBeLessThan(0.5);
    // The team that was cued did not transmit.
    expect(game.sim.enemyDfStatus('S2').sitesWithBearings).toBe(0);
    game.run(2);
    expect(game.sim.team('S1').exposure).toBeCloseTo(status.level, 9); // the panel's meter
  });

  it('the enemy forgets: bearings older than its window no longer count', () => {
    const game = world();
    game.sim.sendCue('S1', game.trackId, ['S2']);
    game.run(299);
    expect(game.sim.enemyDfStatus('S1').sitesWithBearings).toBeGreaterThanOrEqual(2);
    game.run(3);
    expect(game.sim.enemyDfStatus('S1')).toMatchObject({ sitesWithBearings: 0, level: 0 });
  });

  it('a jammer gets a bearing from each site every 10 s, a tight fix within minutes, and fire 5 minutes later', () => {
    const game = world();
    game.sim.setTask('S3', { kind: 'jam', trackId: game.trackId, mode: 'spot' });
    game.run(31);
    const early = game.sim.enemyDfStatus('S3');
    expect(early.sitesWithBearings).toBeGreaterThanOrEqual(2);
    expect(early.bearingCount).toBe(4 * early.sitesWithBearings); // at 0, 10, 20 and 30 s
    game.run(180);
    const fixEvents = eventsOf(game, 'enemy-fix');
    expect(fixEvents).toHaveLength(1);
    const fixAtS = game.sim.events.find((event) => event.kind === 'enemy-fix')!.timeS;
    expect(fixAtS).toBeLessThan(200);
    const targeted = game.sim.enemyDfStatus('S3');
    expect(targeted.level).toBe(1);
    expect(targeted.strikeInS).toBeCloseTo(fixAtS + 300 - game.sim.engine.timeS, 6);
    expect(game.sim.team('S3').exposure).toBe(game.sim.exposureSettings.threshold);
    // Nothing has happened to the team yet.
    expect(eventsOf(game, 'forced-relocation', 'enemy-fire-missed')).toEqual([]);

    game.run(fixAtS + 300 - game.sim.engine.timeS + 1);
    // The fire lands: a hit forces the team to relocate, a miss is reported with its distance.
    const outcome = eventsOf(game, 'forced-relocation', 'enemy-fire-missed');
    expect(outcome).toHaveLength(1);
    const hit = outcome[0].endsWith('forced-relocation');
    expect(game.sim.team('S3').task.kind).toBe(hit ? 'move' : 'jam');
    if (!hit) {
      const missM = Number(/landed (\d+) m away/.exec(game.sim.events.find((event) => event.kind === 'enemy-fire-missed')!.text)![1]);
      expect(missM).toBeGreaterThan(game.sim.enemyDf!.lethalRadiusM - 5);
    }
    // Either way the enemy starts again from nothing.
    expect(game.sim.enemyDfStatus('S3').strikeInS).toBeNull();
  });

  it('a jammer that stays put keeps being fixed and is hit sooner or later', () => {
    const game = world();
    game.sim.setTask('S3', { kind: 'jam', trackId: game.trackId, mode: 'spot' });
    let lastTask = 'jam';
    for (let second = 0; second < 1190 && lastTask === 'jam'; second += 10) {
      game.run(10);
      lastTask = game.sim.team('S3').task.kind;
    }
    expect(eventsOf(game, 'forced-relocation').length).toBe(1);
    expect(game.sim.activeJams()).toEqual([]);
    expect(game.sim.score([]).forcedRelocations).toBe(1);
  });

  it('moving off in time dodges the fire and shakes off the bearings', () => {
    const game = world();
    game.sim.setTask('S3', { kind: 'jam', trackId: game.trackId, mode: 'spot' });
    while (!game.sim.events.some((event) => event.kind === 'enemy-fix')) game.run(1);
    const fixAtS = game.sim.engine.timeS;
    // 500 m to the south-east, further behind the FLOT: about 7.5 minutes on foot, 5 until the fire.
    expect(game.sim.setTask('S3', { kind: 'move', toXM: JAM_SITE.xM + 300, toYM: JAM_SITE.yM + 400 })).toBe(true);
    expect(game.sim.enemyBearingsOn('S3')).toEqual([]);
    // The fire is still on its way to where the team was.
    expect(game.sim.enemyDfStatus('S3').strikeInS).toBeGreaterThan(290);
    game.run(fixAtS + 300 - game.sim.engine.timeS + 1);
    expect(eventsOf(game, 'forced-relocation')).toEqual([]);
    const missed = game.sim.events.find((event) => event.kind === 'enemy-fire-missed')!;
    expect(missed.teamId).toBe('S3');
    expect(game.sim.enemyDfStatus('S3')).toEqual({ sitesWithBearings: 0, bearingCount: 0, fixCepM: null, strikeInS: null, level: 0 });
    expect(game.sim.score([]).forcedRelocations).toBe(0);
  });

  it('cutting a DF site off: jamming its reporting link, or overrunning that station, silences the site', () => {
    const game = world();
    const [df1, df2, df3] = game.sim.enemyDf!.sites;
    expect([df1, df2, df3].map((site) => game.sim.enemySiteActive(site))).toEqual([true, true, true]);
    // DF2 reports over the command post datalink E4, which is the jamming objective.
    game.sim.setTask('S3', { kind: 'jam', trackId: game.trackId, mode: 'spot' });
    game.run(2);
    expect(game.sim.jamObjectiveStatus.find((status) => status.objective.emitterId === 'E4')!.effect).toBe('disrupted');
    expect(game.sim.enemySiteActive(df2)).toBe(false);
    expect(game.sim.enemySiteActive(df1)).toBe(true);
    game.run(60);
    // Bearings on the jammer come from the two sites that still report.
    expect(new Set(game.sim.enemyBearingsOn('S3').map((bearing) => bearing.teamId)).has('DF2')).toBe(false);
    game.sim.setTask('S3', { kind: 'idle' });
    game.run(2);
    expect(game.sim.enemySiteActive(df2)).toBe(true);

    // The reporting link of DF1 is not an objective, but it can be jammed all the same.
    const e2Track = game.tagEmitter('S1', 'E2');
    game.sim.setTask('S3', { kind: 'jam', trackId: e2Track, mode: 'spot' });
    game.run(2);
    const cut = game.sim.events.some((event) => event.kind === 'jam-effect' && event.text.includes('reporting link'));
    expect(game.sim.enemySiteActive(df1)).toBe(!cut);
    // It earns no points and is not listed as an objective.
    expect(game.sim.jamObjectiveStatus.map((status) => status.objective.emitterId)).toEqual(['E4', 'E6']);
    expect(game.sim.score([]).jamming.map((entry) => entry.emitterId)).toEqual(['E4', 'E6']);

    // By the end of the mission the battalion has overrun the command post: DF2 is cut off for good.
    game.sim.setTask('S3', { kind: 'idle' });
    game.run(1200);
    expect(game.sim.overrunEmitterIds.has('E4')).toBe(true);
    expect(game.sim.enemySiteActive(df2)).toBe(false);
  });

  it("with the penalty 'lost' a hit loses the team", () => {
    const sites = DATA.scenario.mission!.enemyDf!.sites;
    const game = world({ enemyDf: { sites, penalty: 'lost', lethalRadiusM: 5000 } });
    game.sim.setTask('S3', { kind: 'jam', trackId: game.trackId, mode: 'spot' });
    game.run(700);
    expect(game.sim.team('S3').lost).toBe(true);
    expect(eventsOf(game, 'team-lost')).toHaveLength(1);
  });

  it('a restart forgets every bearing and all fire on its way', () => {
    const game = world();
    game.sim.setTask('S3', { kind: 'jam', trackId: game.trackId, mode: 'spot' });
    while (!game.sim.events.some((event) => event.kind === 'enemy-fix')) game.run(1);
    game.sim.rebuild(game.terrain, game.state.emitters);
    expect(game.sim.enemyDfStatus('S3')).toEqual({ sitesWithBearings: 0, bearingCount: 0, fixCepM: null, strikeInS: null, level: 0 });
    game.sim.start();
    game.run(400);
    expect(eventsOf(game, 'forced-relocation', 'enemy-fire-missed', 'enemy-fix')).toEqual([]);
  });

  it('two runs with the same inputs give the same enemy bearings and events', () => {
    const play = (): unknown => {
      const game = world();
      game.sim.sendCue('S1', game.trackId, ['S2']);
      game.sim.setTask('S3', { kind: 'jam', trackId: game.trackId, mode: 'spot' });
      game.run(150);
      return { bearings: game.sim.enemyBearingsOn('S3'), cue: game.sim.enemyBearingsOn('S1'), events: game.sim.events };
    };
    expect(play()).toEqual(play());
  });
});

describe('cueing one team from another', () => {
  it('putting another team on a track is instant and gives the enemy a bearing on the caller, not on the cued team', () => {
    const game = world();
    expect(game.sim.cueTeam('S1', 'S2', { kind: 'watch', trackId: game.trackId })).toBe('ok');
    expect(game.sim.team('S2').task).toEqual({ kind: 'watch', trackId: game.trackId });
    expect(game.sim.enemyDfStatus('S1').sitesWithBearings).toBeGreaterThanOrEqual(2);
    expect(game.sim.enemyDfStatus('S2').sitesWithBearings).toBe(0);
    expect(game.sim.events.filter((event) => event.kind === 'cue-sent').map((event) => event.text)).toEqual([`S1 cued S2 onto ${game.trackId} (watch)`]);
  });

  it('putting the operated team itself on a track transmits nothing', () => {
    const game = world();
    expect(game.sim.cueTeam('S2', 'S2', { kind: 'watch', trackId: game.trackId })).toBe('ok');
    expect(game.sim.team('S2').task.kind).toBe('watch');
    for (const teamId of ['S1', 'S2', 'S3']) expect(game.sim.enemyDfStatus(teamId).sitesWithBearings).toBe(0);
    expect(game.sim.events.some((event) => event.kind === 'cue-sent')).toBe(false);
  });

  it('needs a team to call from, and a refused cue costs nothing', () => {
    const game = world();
    expect(game.sim.cueTeam(null, 'S2', { kind: 'watch', trackId: game.trackId })).toBe('no-sender');
    expect(game.sim.cueTeam('nobody', 'S2', { kind: 'watch', trackId: game.trackId })).toBe('no-sender');
    expect(game.sim.team('S2').task.kind).toBe('idle');
    expect(game.sim.cueTeam('S1', 'S2', { kind: 'watch', trackId: 'T99' })).toBe('refused');
    for (const teamId of ['S1', 'S2', 'S3']) expect(game.sim.enemyDfStatus(teamId).sitesWithBearings).toBe(0);
  });

  it('every cue is another bearing on the caller: cueing again and again builds the enemy a tighter fix', () => {
    const game = world();
    game.sim.cueTeam('S1', 'S2', { kind: 'watch', trackId: game.trackId });
    const afterOne = game.sim.enemyDfStatus('S1');
    game.sim.setTask('S2', { kind: 'idle' });
    game.sim.cueTeam('S1', 'S2', { kind: 'watch', trackId: game.trackId });
    game.sim.setTask('S2', { kind: 'idle' });
    game.sim.cueTeam('S1', 'S2', { kind: 'watch', trackId: game.trackId });
    const afterThree = game.sim.enemyDfStatus('S1');
    expect(afterThree.bearingCount).toBe(3 * afterOne.bearingCount);
    expect(afterThree.level).toBeGreaterThanOrEqual(afterOne.level);
  });
});
