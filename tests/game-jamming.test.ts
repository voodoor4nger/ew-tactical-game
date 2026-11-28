import { describe, expect, it } from 'vitest';
import { jamExposureRatePerS } from '../src/game/exposure';
import { jamStatusText } from '../src/game/objectivesPanel';
import { jamDebriefRow } from '../src/game/missionScreens';
import { isFriendlySide } from '../src/game/operation';
import { taskText } from '../src/game/teamPanel';
import { validateThreatCards } from '../src/game/threatCards';
import threatCardsJson from '../public/data/threatCards.json';
import { frequencyToBin } from '../src/spectrum/computeSpectrum';
import { SPECTRUM_BIN_COUNT } from '../src/spectrum/receiver';
import { DATA, newWorld } from './helpers/missionWorld';
import type { World } from './helpers/missionWorld';

const CARDS = validateThreatCards(threatCardsJson, DATA.threats.map((threat) => threat.id));

/** A forward slope above the river with a clear path to the command post E4. */
const GOOD_SITE = { xM: 7500, yM: 9000 };
/** Far back in the south-west corner: no path to anything. */
const POOR_SITE = { xM: 500, yM: 13000 };
/** The DF team of the default placement. */
const DF_SITE = { xM: 9435, yM: 11025 };

interface JamWorld extends World {
  /** Track on the command post datalink E4. */
  trackId: string;
}

/** S1 = DF team, S2 = search receiver, S3 = the jammer at `site`; mission started and E4 tagged. */
function jamWorld(site: { xM: number; yM: number }, jammerKit = 'HAMMER-J', dfSite = DF_SITE, options: Parameters<typeof newWorld>[0] = {}): JamWorld {
  const world = newWorld(options);
  world.state.addSensor('VECTOR-DF', dfSite.xM, dfSite.yM);
  world.state.addSensor('SWEEP-W', 9720, 10680);
  world.state.addSensor(jammerKit, site.xM, site.yM);
  world.sim.start();
  const trackId = world.tagEmitter('S2', 'E4');
  return { ...world, trackId };
}

const disruptE4 = (world: World) => world.sim.jamObjectiveStatus.find((status) => status.objective.emitterId === 'E4')!;
const degradeE6 = (world: World) => world.sim.jamObjectiveStatus.find((status) => status.objective.emitterId === 'E6')!;

describe('jam task', () => {
  it('both test sites are on the friendly side of the FLOT', () => {
    const operation = DATA.scenario.mission!.operation!;
    expect(isFriendlySide(operation, 0, GOOD_SITE.xM, GOOD_SITE.yM)).toBe(true);
    expect(isFriendlySide(operation, 0, POOR_SITE.xM, POOR_SITE.yM)).toBe(true);
  });

  it('needs jammer kit, an existing track and a frequency the jammer covers', () => {
    const world = jamWorld(GOOD_SITE, 'LANCE-J');
    expect(world.sim.setTask('S1', { kind: 'jam', trackId: world.trackId, mode: 'spot' })).toBe(false); // DF set
    expect(world.sim.setTask('S2', { kind: 'jam', trackId: world.trackId, mode: 'spot' })).toBe(false); // search receiver
    expect(world.sim.setTask('S3', { kind: 'jam', trackId: 'T99', mode: 'spot' })).toBe(false);
    expect(world.sim.team('S3').task.kind).toBe('idle');
    expect(world.sim.activeJams()).toEqual([]);
    // LANCE-J starts at 100 MHz: it cannot jam the VHF manpack radio at about 59 MHz.
    const vhfTrack = world.tagEmitter('S2', 'E3');
    expect(world.sim.mission.getTrack(vhfTrack)!.freqMhz).toBeLessThan(100);
    expect(world.sim.setTask('S3', { kind: 'jam', trackId: vhfTrack, mode: 'barrage' })).toBe(false);
    expect(world.sim.setTask('S3', { kind: 'jam', trackId: world.trackId, mode: 'spot' })).toBe(true);
    expect(world.sim.team('S3').task).toEqual({ kind: 'jam', trackId: world.trackId, mode: 'spot' });
    expect(taskText(world.sim.team('S3').task)).toBe(`jamming ${world.trackId} (spot)`);
  });

  it('radiates the jammer power over the mode bandwidth, centred on the track', () => {
    const world = jamWorld(GOOD_SITE);
    const track = world.sim.mission.getTrack(world.trackId)!;
    world.sim.setTask('S3', { kind: 'jam', trackId: world.trackId, mode: 'spot' });
    expect(world.sim.activeJams()).toEqual([
      { teamId: 'S3', trackId: world.trackId, mode: 'spot', centerMhz: track.freqMhz, bandwidthMhz: 1, txPowerDbm: 50 },
    ]);
    world.sim.setTask('S3', { kind: 'jam', trackId: world.trackId, mode: 'barrage' });
    expect(world.sim.activeJams()[0]).toMatchObject({ mode: 'barrage', bandwidthMhz: 20 });
    const kinds = world.sim.events.map((event) => event.kind);
    expect(kinds.filter((kind) => kind === 'jam-start')).toHaveLength(2);
    // Changing the mode is one continuous transmission: nothing stopped.
    expect(kinds.filter((kind) => kind === 'jam-stop')).toHaveLength(0);
    world.sim.setTask('S3', { kind: 'idle' });
    expect(world.sim.events.at(-1)).toMatchObject({ kind: 'jam-stop', teamId: 'S3' });
    expect(world.sim.activeJams()).toEqual([]);
  });
});

describe('effect on the target', () => {
  it('nothing is jammed before a jammer is on', () => {
    const world = jamWorld(GOOD_SITE);
    world.run(5);
    expect(disruptE4(world)).toMatchObject({ effect: 'none', jnrDb: -Infinity, sinrDb: 45, effectiveS: 0, complete: false, coverageShare: 0 });
    expect(jamStatusText(disruptE4(world))).toBe('0 / 3 min · now: no effect');
  });

  it('from a site with a clear path the command post link is disrupted, and the objective earns a second per second', () => {
    const world = jamWorld(GOOD_SITE);
    expect(world.sim.setTask('S3', { kind: 'jam', trackId: world.trackId, mode: 'spot' })).toBe(true);
    world.run(60);
    const status = disruptE4(world);
    expect(status.effect).toBe('disrupted');
    expect(status.coverageShare).toBe(1);
    // J far above the 45 dB the link has in hand: the SINR is well below the 0 dB that disrupts.
    expect(status.jnrDb).toBeGreaterThan(50);
    expect(status.sinrDb).toBeLessThan(0);
    expect(status.sinrDb).toBeCloseTo(45 - status.jnrDb, 1);
    expect(status.effectiveS).toBeGreaterThan(59.9);
    expect(status.effectiveS).toBeLessThanOrEqual(60.001);
    expect(jamStatusText(status)).toMatch(/^(59|60) \/ 3 min · now: link disrupted$/);
    // The drone link is on another frequency: untouched.
    expect(degradeE6(world)).toMatchObject({ effect: 'none', effectiveS: 0 });
    expect(world.sim.events.filter((event) => event.kind === 'jam-effect')).toHaveLength(1);
  });

  it('the objective completes at its duration and earns no more', () => {
    const world = jamWorld(GOOD_SITE);
    world.sim.setTask('S3', { kind: 'jam', trackId: world.trackId, mode: 'spot' });
    world.run(200);
    const status = disruptE4(world);
    expect(status.effectiveS).toBe(180);
    expect(status.complete).toBe(true);
    expect(jamStatusText(status)).toBe('180 / 3 min · done');
    const score = world.sim.score(CARDS);
    const entry = score.jamming.find((jam) => jam.emitterId === 'E4')!;
    expect(entry).toMatchObject({ task: 'disrupt', maxPoints: 30, requiredS: 180, effectiveS: 180, points: 30, label: 'MAGPIE-3 / E4' });
    expect(jamDebriefRow(entry)).toEqual(['MAGPIE-3 / E4', 'Disrupt', '180 s of 3 min', 'achieved', '30.0 / 30']);
    expect(score.jamPoints).toBe(30);
    // Six locate targets (2 x 20 + 3 x 40 + 30) plus the two jamming objectives.
    expect(score.maxPoints).toBe(190 + 30 + 20);
    expect(score.targets).toHaveLength(6);
  });

  it('from a site with no path the same jammer has no effect and scores nothing', () => {
    const world = jamWorld(POOR_SITE);
    world.sim.setTask('S3', { kind: 'jam', trackId: world.trackId, mode: 'spot' });
    world.run(60);
    const status = disruptE4(world);
    expect(status.effect).toBe('none');
    expect(status.jnrDb).toBeGreaterThan(-Infinity); // the jamming arrives, but far too weak
    expect(status.jnrDb).toBeLessThan(30);
    expect(status.effectiveS).toBe(0);
    expect(world.sim.score(CARDS).jamPoints).toBe(0);
    expect(world.sim.events.some((event) => event.kind === 'jam-effect')).toBe(false);
  });

  it('barrage spreads the power: the same site delivers 13 dB less into the channel', () => {
    const spot = jamWorld(GOOD_SITE);
    spot.sim.setTask('S3', { kind: 'jam', trackId: spot.trackId, mode: 'spot' });
    spot.run(2);
    const barrage = jamWorld(GOOD_SITE);
    barrage.sim.setTask('S3', { kind: 'jam', trackId: barrage.trackId, mode: 'barrage' });
    barrage.run(2);
    // 1 MHz against 20 MHz of noise over the same 200 kHz channel.
    expect(disruptE4(spot).jnrDb - disruptE4(barrage).jnrDb).toBeCloseTo(10 * Math.log10(20), 6);
  });

  it('a jammer off the frequency does nothing to the target', () => {
    const world = jamWorld(GOOD_SITE);
    const otherTrack = world.tagEmitter('S2', 'E2'); // another MAGPIE-3, tens of MHz away
    world.sim.setTask('S3', { kind: 'jam', trackId: otherTrack, mode: 'spot' });
    world.run(10);
    expect(disruptE4(world)).toMatchObject({ effect: 'none', jnrDb: -Infinity, effectiveS: 0 });
  });

  it('stopping, moving or losing the jammer ends the effect at once', () => {
    const world = jamWorld(GOOD_SITE);
    world.sim.setTask('S3', { kind: 'jam', trackId: world.trackId, mode: 'spot' });
    world.run(10);
    expect(disruptE4(world).effect).toBe('disrupted');
    world.sim.setTask('S3', { kind: 'idle' });
    world.run(0.05);
    expect(disruptE4(world).effect).toBe('none');
    const earned = disruptE4(world).effectiveS;
    world.run(20);
    expect(disruptE4(world).effectiveS).toBe(earned);

    world.sim.setTask('S3', { kind: 'jam', trackId: world.trackId, mode: 'spot' });
    world.run(1);
    expect(disruptE4(world).effect).toBe('disrupted');
    expect(world.sim.setTask('S3', { kind: 'move', toXM: GOOD_SITE.xM + 200, toYM: GOOD_SITE.yM + 200 })).toBe(true);
    world.run(0.05);
    expect(world.sim.activeJams()).toEqual([]);
    expect(disruptE4(world).effect).toBe('none');
  });

  it('a restart forgets the progress', () => {
    const world = jamWorld(GOOD_SITE);
    world.sim.setTask('S3', { kind: 'jam', trackId: world.trackId, mode: 'spot' });
    world.run(30);
    expect(disruptE4(world).effectiveS).toBeGreaterThan(29);
    world.sim.rebuild(world.terrain, world.state.emitters);
    expect(disruptE4(world)).toMatchObject({ effect: 'none', effectiveS: 0 });
    expect(world.sim.events).toEqual([]);
  });
});

describe('what jamming costs', () => {
  it('with the exposure meter (no enemy DF network): the jammer is exposed far faster while it radiates', () => {
    const quiet = jamWorld(GOOD_SITE, 'HAMMER-J', DF_SITE, { enemyDf: null });
    quiet.run(60);
    const jamming = jamWorld(GOOD_SITE, 'HAMMER-J', DF_SITE, { enemyDf: null });
    jamming.sim.setTask('S3', { kind: 'jam', trackId: jamming.trackId, mode: 'spot' });
    jamming.run(60);
    const extra = jamming.sim.team('S3').exposure - quiet.sim.team('S3').exposure;
    expect(jamExposureRatePerS(jamming.sim.exposureSettings)).toBeCloseTo(0.15 / 60, 12);
    expect(extra).toBeCloseTo(0.15, 3);
    // The other teams are not affected.
    expect(jamming.sim.team('S1').exposure).toBeCloseTo(quiet.sim.team('S1').exposure, 9);
  });

  it('with the exposure meter: jamming until it is full gets the jammer found and stops the jamming', () => {
    const world = jamWorld(GOOD_SITE, 'HAMMER-J', DF_SITE, { enemyDf: null });
    world.sim.setTask('S3', { kind: 'jam', trackId: world.trackId, mode: 'spot' });
    world.run(420);
    expect(world.sim.events.some((event) => event.kind === 'forced-relocation' && event.teamId === 'S3')).toBe(true);
    expect(world.sim.team('S3').task.kind).toBe('move');
    expect(world.sim.activeJams()).toEqual([]);
    expect(world.sim.score(CARDS).forcedRelocations).toBe(1);
  });

  it('own receivers suffer too: the spectrum fills with noise and the DF set loses that much SNR', () => {
    // The DF team stands 400 m from the jammer, on the same slope.
    const world = jamWorld(GOOD_SITE, 'HAMMER-J', { xM: GOOD_SITE.xM + 300, yM: GOOD_SITE.yM + 300 });
    const sensor = world.state.getSensor('S1')!;
    const emitter = world.sim.emitters.find((candidate) => candidate.id === 'E4')!;
    // Before: the DF team hears the datalink and takes bearings on it.
    expect(world.sim.setTask('S1', { kind: 'watch', trackId: world.trackId })).toBe(true);
    world.run(6);
    const cleanLobs = world.sim.mission.lobsOfTrack(world.trackId);
    expect(cleanLobs.length).toBeGreaterThanOrEqual(1);
    const cleanSnrDb = cleanLobs[cleanLobs.length - 1].snrDb;
    const trace = new Float32Array(SPECTRUM_BIN_COUNT).fill(Number.NaN);
    world.sim.engine.step();
    world.sim.spectrumTick('S1', world.sim.engine.tickIndex, trace);
    const tuning = world.sim.getTuning('S1')!;
    // A bin beside the 200 kHz signal, inside the 1 MHz the jammer will fill.
    const besideBin = frequencyToBin(tuning, emitter.freqMhz + 0.35);
    const cleanDbm = trace[besideBin];
    const link = world.sim.linkFor(sensor, emitter);
    expect(cleanSnrDb).toBeCloseTo(link.snrDb, 6);
    expect(world.sim.jamDesensitisationAt(sensor, emitter, link.noiseDbm)).toBe(0);

    world.sim.setTask('S3', { kind: 'jam', trackId: world.trackId, mode: 'spot' });
    world.run(6);
    world.sim.spectrumTick('S1', world.sim.engine.tickIndex, trace);
    expect(trace[besideBin]).toBeGreaterThan(cleanDbm + 20);
    const desensitisationDb = world.sim.jamDesensitisationAt(sensor, emitter, link.noiseDbm);
    expect(desensitisationDb).toBeGreaterThan(20);
    // Every bearing taken under the jamming reports the lower SNR, so its sigma is larger.
    const jammedLob = world.sim.mission.lobsOfTrack(world.trackId).at(-1)!;
    expect(jammedLob.timeS).toBeGreaterThan(cleanLobs[cleanLobs.length - 1].timeS);
    expect(jammedLob.snrDb).toBeCloseTo(cleanSnrDb - desensitisationDb, 6);
    expect(jammedLob.sigmaDeg).toBeGreaterThanOrEqual(cleanLobs[cleanLobs.length - 1].sigmaDeg);

    // Jamming another frequency leaves this signal alone.
    const otherTrack = world.tagEmitter('S2', 'E2');
    world.sim.setTask('S3', { kind: 'jam', trackId: otherTrack, mode: 'spot' });
    expect(world.sim.jamDesensitisationAt(sensor, emitter, link.noiseDbm)).toBe(0);
  });

  it('a bearing needs the kit SNR after the jamming is counted', () => {
    const world = jamWorld(GOOD_SITE, 'HAMMER-J', { xM: GOOD_SITE.xM + 300, yM: GOOD_SITE.yM + 300 });
    const sensor = world.state.getSensor('S1')!;
    const emitter = world.sim.emitters.find((candidate) => candidate.id === 'E4')!;
    const link = world.sim.linkFor(sensor, emitter);
    world.sim.setTask('S1', { kind: 'watch', trackId: world.trackId });
    world.sim.setTask('S3', { kind: 'jam', trackId: world.trackId, mode: 'spot' });
    world.run(1);
    const desensitisationDb = world.sim.jamDesensitisationAt(sensor, emitter, link.noiseDbm);
    const kitSnrReqDb = world.sim.kitFor(sensor).snrReqDb;
    const outcome = world.sim.takeBearing('S1', world.trackId);
    // The rule the simulation applies: a bearing needs the kit's SNR after the jamming is counted.
    if (link.snrDb - desensitisationDb >= kitSnrReqDb) expect(outcome.ok).toBe(true);
    else expect(outcome).toMatchObject({ ok: false, reason: 'insufficient-signal' });
  });

  it('the jammer hears nothing but itself', () => {
    const world = jamWorld(GOOD_SITE);
    world.sim.setTask('S3', { kind: 'jam', trackId: world.trackId, mode: 'spot' });
    world.run(1);
    const trace = new Float32Array(SPECTRUM_BIN_COUNT).fill(Number.NaN);
    world.sim.spectrumTick('S3', world.sim.engine.tickIndex, trace);
    const tuning = world.sim.getTuning('S3')!;
    const track = world.sim.mission.getTrack(world.trackId)!;
    // 50 dBm less 20 dB of coupling, spread over 1 MHz, in a 25 kHz bin: about +14 dBm.
    expect(trace[frequencyToBin(tuning, track.freqMhz)]).toBeGreaterThan(0);
  });
});

describe('the airborne target', () => {
  it('the drone link is degraded by a jammer that can see the drone', () => {
    const world = jamWorld(GOOD_SITE);
    const droneTrack = world.tagEmitter('S2', 'E6');
    expect(world.sim.setTask('S3', { kind: 'jam', trackId: droneTrack, mode: 'spot' })).toBe(true);
    world.run(120);
    const status = degradeE6(world);
    // The drone flies a loop: it is in view for part of it.
    expect(status.effectiveS).toBeGreaterThan(20);
    expect(status.effectiveS).toBeLessThanOrEqual(120);
    expect(disruptE4(world).effectiveS).toBe(0);
  });
});

describe('determinism', () => {
  it('two runs with the same inputs give the same jamming result', () => {
    const play = (): unknown => {
      const world = jamWorld(GOOD_SITE);
      world.sim.setTask('S3', { kind: 'jam', trackId: world.trackId, mode: 'spot' });
      world.run(45);
      return { status: world.sim.jamObjectiveStatus, exposure: world.sim.team('S3').exposure, events: world.sim.events };
    };
    expect(play()).toEqual(play());
  });
});
