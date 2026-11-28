import { describe, expect, it } from 'vitest';
import { DEFAULT_EXPOSURE_SETTINGS, exposureRatePerS } from '../src/game/exposure';
import { confirmPeaks, cueDelayS, findPeaks, mergeHoppingActivity, mergePossibleSignal, moveStep } from '../src/game/tasks';
import { isReceiving, newTeamStatus, teamStatusText } from '../src/game/teams';
import { emitterPositionAt, isTransmittingAt, relocateEmitter, silenceSchedule } from '../src/sim/emitters';
import { SPECTRUM_BIN_COUNT } from '../src/spectrum/receiver';
import { newWorld, placeDefaultTeams } from './helpers/missionWorld';

describe('pure task and exposure helpers', () => {
  it('exposure rises slowly, faster with line of sight to enemy positions', () => {
    const base = exposureRatePerS(0, DEFAULT_EXPOSURE_SETTINGS);
    expect(base * 60).toBeCloseTo(0.02, 12);
    expect(exposureRatePerS(1, DEFAULT_EXPOSURE_SETTINGS)).toBeCloseTo(4 * base, 12);
    expect(exposureRatePerS(0.5, DEFAULT_EXPOSURE_SETTINGS)).toBeCloseTo(2.5 * base, 12);
    expect(exposureRatePerS(7, DEFAULT_EXPOSURE_SETTINGS)).toBeCloseTo(4 * base, 12);
  });

  it('cue delays are 5 to 15 s, seeded per team and cue', () => {
    for (let cue = 1; cue < 300; cue += 1) {
      const delay = cueDelayS(5, 'S2', cue);
      expect(delay).toBeGreaterThanOrEqual(5);
      expect(delay).toBeLessThan(15);
    }
    expect(cueDelayS(5, 'S2', 1)).toBe(cueDelayS(5, 'S2', 1));
    expect(cueDelayS(5, 'S2', 1)).not.toBe(cueDelayS(5, 'S3', 1));
  });

  it('moves at constant speed and stops on the target', () => {
    expect(moveStep(0, 0, 100, 0, 10, 1)).toEqual({ xM: 10, yM: 0, arrived: false });
    expect(moveStep(95, 0, 100, 0, 10, 1)).toEqual({ xM: 100, yM: 0, arrived: true });
    const diagonal = moveStep(0, 0, 300, 400, 50, 1);
    expect(diagonal.xM).toBeCloseTo(30, 9);
    expect(diagonal.yM).toBeCloseTo(40, 9);
  });

  it('finds one peak per run of bins above the threshold and merges repeats', () => {
    const tuning = { centerMhz: 100, spanMhz: 102.4, rbwHz: 25_000, sweepStartMs: 0, sweepRateFactor: 1 };
    const trace = new Float32Array(SPECTRUM_BIN_COUNT).fill(-110);
    trace.set([-70, -60, -65], 100);
    trace[500] = -80;
    trace[900] = -105; // below the margin
    const peaks = findPeaks(trace, tuning, [[0, SPECTRUM_BIN_COUNT]], -110);
    expect(peaks.length).toBe(2);
    expect(peaks[0].levelDbm).toBe(-60);
    expect(peaks[0].freqMhz).toBeCloseTo(48.8 + 101.5 * 0.1, 6);
    expect(findPeaks(trace, tuning, [[0, 50]], -110)).toEqual([]);
    let list = mergePossibleSignal([], 59.0, -70, 10, 'S3', 0.05);
    list = mergePossibleSignal(list, 59.02, -60, 12, 'S3', 0.05);
    list = mergePossibleSignal(list, 41.5, -80, 13, 'S3', 0.05);
    expect(list.map((entry) => [entry.freqMhz, entry.hits, entry.peakDbm, entry.firstSeenS, entry.lastSeenS])).toEqual([
      [41.5, 1, -80, 13, 13],
      [59.02, 2, -60, 10, 12],
    ]);

    // steady peaks are confirmed after four consecutive looks; scattered ones never are
    const streaks = new Map<number, number>();
    const looked: Array<[number, number]> = [[30, 88]];
    let last = { confirmed: [] as unknown[], unconfirmed: [] as unknown[] };
    for (let look = 0; look < 4; look += 1) {
      last = confirmPeaks(streaks, [{ freqMhz: 41.5, levelDbm: -70 }, { freqMhz: 50 + look * 3, levelDbm: -75 }], looked, 0.05);
      expect(last.confirmed.length).toBe(look === 3 ? 1 : 0);
    }
    expect(last.unconfirmed.length).toBe(1);
    confirmPeaks(streaks, [], looked, 0.05); // the steady one went off the air
    expect(confirmPeaks(streaks, [{ freqMhz: 41.5, levelDbm: -70 }], looked, 0.05).confirmed.length).toBe(0);
    // not looked at: the streak is kept
    const kept = new Map<number, number>([[Math.round(41.5 / 0.05), 3]]);
    confirmPeaks(kept, [], [[60, 88]], 0.05);
    expect(confirmPeaks(kept, [{ freqMhz: 41.5, levelDbm: -70 }], looked, 0.05).confirmed.length).toBe(1);
    let hop = mergeHoppingActivity([], 35, 60, -80, 5, 'S3');
    hop = mergeHoppingActivity(hop, 31, 85, -75, 6, 'S3');
    expect(hop).toEqual([{ freqMhz: 58, peakDbm: -75, firstSeenS: 5, lastSeenS: 6, hits: 2, teamId: 'S3', hopBandMhz: { minMhz: 31, maxMhz: 85 } }]);
  });

  it('a team receives only when set up, not moving and not lost', () => {
    const team = newTeamStatus('S1');
    expect(isReceiving(team, 0)).toBe(true);
    expect(isReceiving({ ...team, readyAtS: 100 }, 50)).toBe(false);
    expect(teamStatusText({ ...team, readyAtS: 100 }, 50)).toBe('setting up, 50 s');
    expect(isReceiving({ ...team, moving: true }, 0)).toBe(false);
    expect(isReceiving({ ...team, lost: true }, 0)).toBe(false);
  });

  it('a relocating emitter is silent while it moves', () => {
    expect(silenceSchedule(new Float64Array([0, 10, 20, 30, 40, 50]), 5, 25)).toEqual(new Float64Array([0, 5, 25, 30, 40, 50]));
    const world = newWorld();
    const emitter = world.sim.emitters.find((candidate) => candidate.id === 'E4')!;
    const moved = relocateEmitter(emitter, { xM: emitter.xM, yM: emitter.yM }, { xM: emitter.xM + 1000, yM: emitter.yM }, 100, 2);
    expect(moved.arrivesAtS).toBe(600);
    expect(isTransmittingAt(moved.emitter.schedule, 300)).toBe(false);
    expect(emitterPositionAt(moved.emitter, 350).xM).toBeCloseTo(emitter.xM + 500, 6);
    expect(emitterPositionAt(moved.emitter, 9999).xM).toBeCloseTo(emitter.xM + 1000, 6);
  });
});

describe('MissionSim', () => {
  it('starts only with teams, locks placement and runs the clock', () => {
    const world = newWorld();
    expect(world.sim.start()).toBe(false);
    placeDefaultTeams(world);
    expect(world.state.spentPoints).toBe(90);
    expect(world.sim.start()).toBe(true);
    expect(world.sim.mission.phase).toBe('execute');
    expect(world.state.placementLocked).toBe(true);
    expect(world.sim.engine.speed).toBe(1);
    expect(world.sim.emitters.filter((emitter) => emitter.side === 'enemy').length).toBe(6);
    expect(world.sim.emitters.length).toBe(16);
  });

  it('a scanning team flags the broadcast carriers as possible signals', () => {
    const world = newWorld();
    placeDefaultTeams(world);
    world.sim.start();
    expect(world.sim.setTask('S3', { kind: 'scan', minMhz: 88, maxMhz: 225 })).toBe(true);
    expect(world.sim.getTuning('S3')?.sweepRateFactor).toBe(0.7);
    world.run(4);
    const found = world.sim.possibleSignals.map((signal) => signal.freqMhz);
    for (const carrierMhz of [91.3, 97.9, 104.5]) {
      expect(found.some((freqMhz) => Math.abs(freqMhz - carrierMhz) < 0.3)).toBe(true);
    }
    expect(world.sim.possibleSignals.every((signal) => signal.teamId === 'S3')).toBe(true);

    // In the VHF band the two hopping nets do not flood the list: steady nets by frequency, hoppers as one entry.
    world.sim.setTask('S3', { kind: 'scan', minMhz: 30, maxMhz: 88 });
    world.run(120);
    const vhf = world.sim.possibleSignals.filter((signal) => signal.freqMhz < 88);
    expect(vhf.filter((signal) => signal.hopBandMhz !== null).length).toBeLessThanOrEqual(1);
    expect(vhf.filter((signal) => signal.hopBandMhz === null).length).toBeLessThanOrEqual(6);
  });

  it('cueing: the cue arrives after its delay, the cued DF team watches and takes bearings, and a fix follows', () => {
    const world = newWorld({ enemyDf: null }); // the exposure meter
    placeDefaultTeams(world);
    world.sim.start();
    const trackId = world.tagEmitter('S1', 'E4');
    expect(world.sim.mission.getTrack(trackId)?.truthEmitterId).toBe('E4');
    const before = world.sim.team('S1').exposure;
    expect(world.sim.sendCue('S1', trackId, ['S2', 'S3'])).toBe(2);
    const jump = world.sim.exposureSettings.transmitJump; // from the scenario file
    expect(jump).toBe(0.03);
    expect(world.sim.team('S1').exposure - before).toBeCloseTo(jump, 9);
    expect(world.sim.pendingCues.length).toBe(2);
    expect(world.sim.team('S2').task.kind).toBe('idle');
    world.run(4.9);
    expect(world.sim.team('S2').task.kind).toBe('idle'); // not before the minimum delay
    world.run(10.2);
    expect(world.sim.pendingCues.length).toBe(0);
    expect(world.sim.team('S2').task).toEqual({ kind: 'watch', trackId });
    expect(world.sim.team('S3').task.kind).toBe('idle'); // SWEEP-W has no DF
    expect(world.sim.events.some((event) => event.kind === 'cue-arrived' && event.text.includes('cannot DF'))).toBe(true);

    // S1 watches too; both DF teams now produce bearings every 5 s
    expect(world.sim.setTask('S1', { kind: 'watch', trackId })).toBe(true);
    world.run(12);
    const lobs = world.sim.mission.lobsOfTrack(trackId);
    expect(new Set(lobs.map((lob) => lob.teamId))).toEqual(new Set(['S1', 'S2']));
    expect(lobs.length).toBeGreaterThanOrEqual(4);
    expect(lobs.length).toBeLessThanOrEqual(8);
    const fix = world.sim.mission.currentFixOf(trackId);
    expect(fix).not.toBeNull();
    expect(fix!.bearingCount).toBe(2); // one combined bearing per site

    const exposureBefore = world.sim.team('S1').exposure;
    const nominated = world.sim.nominateFix(trackId, 'S1');
    expect(nominated?.nominated).toBe(true);
    expect(world.sim.team('S1').exposure).toBeGreaterThan(exposureBefore + 0.9 * jump);
    expect(world.sim.events.at(-1)?.kind).toBe('report');
  });

  it('a watch task is refused without DF kit or without a track', () => {
    const world = newWorld();
    placeDefaultTeams(world);
    world.sim.start();
    const trackId = world.tagEmitter('S1', 'E4');
    expect(world.sim.setTask('S3', { kind: 'watch', trackId })).toBe(false);
    expect(world.sim.setTask('S1', { kind: 'watch', trackId: 'T99' })).toBe(false);
    expect(world.sim.sendCue('S1', 'T99', ['S2'])).toBe(0);
    expect(world.sim.sendCue('S1', trackId, ['S1'])).toBe(0);
  });

  it('a moving team is off the air, arrives at 4 km/h and then needs its setup time', () => {
    const world = newWorld();
    placeDefaultTeams(world);
    world.sim.start();
    const trackId = world.tagEmitter('S1', 'E4');
    const start = { ...world.state.getSensor('S1')! };
    expect(world.sim.setTask('S1', { kind: 'move', toXM: start.xM + 400, toYM: start.yM })).toBe(true);
    world.run(1);
    expect(world.sim.team('S1').moving).toBe(true);
    expect(world.sim.takeBearing('S1', trackId)).toMatchObject({ ok: false, reason: 'not-ready' });
    expect(world.sim.spectrumTick('S1', world.sim.engine.tickIndex, new Float32Array(SPECTRUM_BIN_COUNT))).toBeNull();
    world.run(180); // half way: 400 m takes 360 s
    expect(world.state.getSensor('S1')!.xM).toBeGreaterThan(start.xM + 150);
    expect(world.state.getSensor('S1')!.xM).toBeLessThan(start.xM + 250);
    world.run(182);
    const arrived = world.sim.team('S1');
    expect(arrived.moving).toBe(false);
    expect(arrived.task.kind).toBe('idle');
    expect(world.state.getSensor('S1')!.xM).toBeCloseTo(start.xM + 400, 6);
    expect(isReceiving(arrived, world.sim.engine.timeS)).toBe(false); // setting up
    // It arrived 3 s ago (360 s of travel), so 177 s of the 180 s setup remain.
    expect(arrived.readyAtS - world.sim.engine.timeS).toBeCloseTo(177, 0);
    world.run(175);
    expect(isReceiving(world.sim.team('S1'), world.sim.engine.timeS)).toBe(false);
    world.run(3);
    expect(isReceiving(world.sim.team('S1'), world.sim.engine.timeS)).toBe(true);
  });

  it('exposure past the threshold forces a relocation, or loses the team', () => {
    const fast = { ...DEFAULT_EXPOSURE_SETTINGS, baseRatePerMin: 6 }; // threshold within seconds
    const world = newWorld({ exposure: fast });
    placeDefaultTeams(world);
    world.sim.start();
    world.run(12);
    const relocated = world.sim.events.filter((event) => event.kind === 'forced-relocation');
    expect(relocated.length).toBeGreaterThanOrEqual(1);
    const team = world.sim.team(relocated[0].teamId!);
    expect(team.moving).toBe(true);
    expect(team.task.kind).toBe('move');
    expect(team.exposure).toBeLessThan(1);

    const lostWorld = newWorld({ exposure: { ...fast, penalty: 'lost' } });
    placeDefaultTeams(lostWorld);
    lostWorld.sim.start();
    lostWorld.run(12);
    expect(lostWorld.sim.events.some((event) => event.kind === 'team-lost')).toBe(true);
    const lost = lostWorld.sim.teams.find((entry) => entry.lost)!;
    expect(lostWorld.sim.setTask(lost.teamId, { kind: 'idle' })).toBe(false);
  });

  it('a team on high ground with line of sight to the enemy is exposed faster than one in cover', () => {
    const world = newWorld({ enemyDf: null });
    world.state.addSensor('SWEEP-W', 9435, 11025); // the highest point of the map
    world.state.addSensor('SWEEP-W', 7815, 7245); // valley floor
    world.sim.start();
    world.run(60);
    expect(world.sim.team('S1').exposure).toBeGreaterThan(world.sim.team('S2').exposure);
  });

  it('a tight nominated fix can make the emitter relocate, which ages the fix', () => {
    const world = newWorld({ relocationChance: 1 });
    placeDefaultTeams(world);
    world.sim.start();
    const trackId = world.tagEmitter('S1', 'E4');
    const truth = world.sim.emitters.find((emitter) => emitter.id === 'E4')!;
    // Three near-perfect bearings from different places give a fix well under 300 m CEP.
    const sites: Array<[number, number]> = [[9435, 11025], [5235, 4455], [10875, 2955]];
    sites.forEach(([xM, yM], index) => {
      world.sim.mission.addLob({
        teamId: `S${index + 1}`,
        trackId,
        timeS: world.sim.engine.timeS,
        originXM: xM,
        originYM: yM,
        bearingDeg: ((Math.atan2(truth.xM - xM, yM - truth.yM) * 180) / Math.PI + 360) % 360,
        sigmaDeg: 0.2,
        snrDb: 40,
        manual: false,
        quality: 'good',
        truthEmitterId: 'E4',
      });
    });
    const fix = world.sim.nominateFix(trackId, null)!;
    expect(fix.cep50M).toBeLessThan(300);
    expect(fix.aged).toBe(false);
    // The datalink's next gap comes within 3 minutes; it then goes silent and moves.
    world.run(200);
    const after = world.sim.emitters.find((emitter) => emitter.id === 'E4')!;
    expect(after.path).not.toBeNull();
    expect(world.sim.events.some((event) => event.kind === 'emitter-relocated')).toBe(true);
    expect(world.sim.mission.nominatedFixOf(trackId)?.aged).toBe(true);
    const target = after.path!.waypoints[1];
    const distM = Math.hypot(target.xM - truth.xM, target.yM - truth.yM);
    expect(distM).toBeGreaterThan(300);
    expect(distM).toBeLessThanOrEqual(3000 + 1);
  });

  it('[spec] two runs with the same seed and the same scripted inputs are identical', () => {
    const play = (): string => {
      const world = newWorld({ relocationChance: 1 });
      placeDefaultTeams(world);
      world.sim.start();
      world.sim.setTask('S3', { kind: 'scan', minMhz: 30, maxMhz: 88 });
      const trackId = world.tagEmitter('S1', 'E4');
      world.sim.sendCue('S1', trackId, ['S2']);
      world.sim.setTask('S1', { kind: 'watch', trackId });
      world.run(40);
      world.sim.nominateFix(trackId, 'S1');
      world.run(20);
      return JSON.stringify({
        tracks: world.sim.mission.tracks,
        lobs: world.sim.mission.lobs,
        fixes: world.sim.mission.nominatedFixes,
        events: world.sim.events,
        possible: world.sim.possibleSignals,
        teams: world.sim.teams,
      });
    };
    const first = play();
    expect(play()).toBe(first);
    expect(first.length).toBeGreaterThan(1000);
  });
});
