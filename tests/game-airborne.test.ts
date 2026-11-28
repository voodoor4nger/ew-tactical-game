import { describe, expect, it } from 'vitest';
import { kitSensorType } from '../src/game/kit';
import { isFriendlySide } from '../src/game/operation';
import { isOut, isReceiving, teamStatusText } from '../src/game/teams';
import { DATA, KIT, newWorld } from './helpers/missionWorld';
import type { World } from './helpers/missionWorld';

const KITE = KIT.receivers.find((receiver) => receiver.id === 'KITE-EW')!;
const OPERATION = DATA.scenario.mission!.operation!;
/** Launch point behind the FLOT; the valley and the command post E4 are 4 km to the north-west. */
const LAUNCH = { xM: 9720, yM: 10680 };
/** Over the enemy's side of the river, 1.5 km from the command post. */
const STATION = { xM: 8400, yM: 7000 };

/** S1 = search receiver, S2 = interferometer on the ground, S3 = the drone. Mission started, E4 tagged. */
function airWorld(options: Parameters<typeof newWorld>[0] = {}): World & { trackId: string } {
  const world = newWorld(options);
  world.state.addSensor('SWEEP-W', LAUNCH.xM, LAUNCH.yM);
  world.state.addSensor('VECTOR-DF', 12600, 7320);
  world.state.addSensor('KITE-EW', LAUNCH.xM + 60, LAUNCH.yM);
  world.sim.start();
  world.run(1);
  return { ...world, trackId: world.tagEmitter('S1', 'E4') };
}

describe('the drone kit', () => {
  it('flies at 150 m with a DF pod and a 5 W jammer, for 12 minutes', () => {
    expect(KITE.platform).toEqual({ kind: 'air', speedMps: 25, enduranceS: 720 });
    expect(kitSensorType(KITE).antennaHeightM).toBe(150);
    expect(KITE.jammer!.txPowerDbm).toBe(37);
    expect(KITE.df.kind).toBe('instantaneous');
  });

  it('hears from up there what a team on the ground at the same spot cannot', () => {
    const world = newWorld({ budget: 1000 });
    // A spot in the rear, down among the hills.
    world.state.addSensor('VECTOR-DF', 11500, 12500);
    world.state.addSensor('KITE-EW', 11500, 12500);
    world.sim.start();
    const ground = world.state.getSensor('S1')!;
    const drone = world.state.getSensor('S2')!;
    let clearFromGround = 0;
    let clearFromAir = 0;
    let terrainLossGroundDb = 0;
    let terrainLossAirDb = 0;
    for (const emitter of world.sim.emitters.filter((candidate) => candidate.side === 'enemy' && candidate.freqMhz >= KITE.freqMinMhz)) {
      const low = world.sim.linkFor(ground, emitter);
      const high = world.sim.linkFor(drone, emitter);
      if (low.losClear) clearFromGround += 1;
      if (high.losClear) clearFromAir += 1;
      terrainLossGroundDb += low.diffractionDb;
      terrainLossAirDb += high.diffractionDb;
      // Height never makes the path worse (the ground set has 2 dB more antenna gain and 1 dB less noise).
      expect(high.diffractionDb).toBeLessThanOrEqual(low.diffractionDb + 1e-6);
    }
    expect(clearFromAir).toBeGreaterThanOrEqual(clearFromGround);
    // Over the four targets in its band the terrain costs the drone far less.
    expect(terrainLossGroundDb).toBeGreaterThan(terrainLossAirDb + 20);
  });
});

describe('flying', () => {
  it('crosses the FLOT, which a team on the ground may not', () => {
    const world = airWorld();
    expect(isFriendlySide(OPERATION, world.sim.engine.timeS, STATION.xM, STATION.yM)).toBe(false);
    expect(world.sim.setTask('S2', { kind: 'move', toXM: STATION.xM, toYM: STATION.yM })).toBe(false);
    expect(world.sim.setTask('S3', { kind: 'move', toXM: STATION.xM, toYM: STATION.yM })).toBe(true);
    expect(world.sim.setTask('S3', { kind: 'move', toXM: -50, toYM: 100 })).toBe(false); // off the map
  });

  it('flies at 25 m/s and is on station the moment it arrives, with no setup time', () => {
    const world = airWorld();
    const from = world.state.getSensor('S3')!;
    const distanceM = Math.hypot(STATION.xM - from.xM, STATION.yM - from.yM);
    const startS = world.sim.engine.timeS;
    world.sim.setTask('S3', { kind: 'move', toXM: STATION.xM, toYM: STATION.yM });
    world.run(distanceM / 25 - 2);
    expect(world.sim.team('S3').moving).toBe(true);
    expect(isReceiving(world.sim.team('S3'), world.sim.engine.timeS)).toBe(false); // in transit
    world.run(4);
    const status = world.sim.team('S3');
    expect(status.moving).toBe(false);
    expect(world.state.getSensor('S3')).toMatchObject({ xM: STATION.xM, yM: STATION.yM });
    expect(world.sim.engine.timeS - startS).toBeLessThan(distanceM / 25 + 3);
    expect(isReceiving(status, world.sim.engine.timeS)).toBe(true);
    expect(status.readyAtS).toBeLessThanOrEqual(world.sim.engine.timeS);
    // A team on foot would have covered a twentieth of that.
    expect(distanceM / 25).toBeLessThan(180);
  });

  it('takes bearings from over the enemy side that cross well with a ground team', () => {
    const world = airWorld();
    // Two kilometres north of the command post, deep on the enemy side: the ground team is to its east.
    const north = { xM: 7400, yM: 4200 };
    world.sim.setTask('S3', { kind: 'move', toXM: north.xM, toYM: north.yM });
    world.run(290);
    expect(world.sim.team('S3').moving).toBe(false);
    expect(world.sim.setTask('S3', { kind: 'watch', trackId: world.trackId })).toBe(true);
    expect(world.sim.setTask('S2', { kind: 'watch', trackId: world.trackId })).toBe(true);
    world.run(12);
    const lobs = world.sim.mission.lobsOfTrack(world.trackId);
    expect(new Set(lobs.map((lob) => lob.teamId))).toEqual(new Set(['S2', 'S3']));
    const fromAir = lobs.find((lob) => lob.teamId === 'S3')!;
    expect(fromAir.originXM).toBe(north.xM);
    expect(fromAir.sigmaDeg).toBeGreaterThanOrEqual(4); // the pod's small aperture
    const fix = world.sim.mission.currentFixOf(world.trackId)!;
    const truth = world.sim.emitters.find((emitter) => emitter.id === 'E4')!;
    // Two sites only, one of them on a bent path: a fix, not a tight one.
    expect(Math.hypot(fix.xM - truth.xM, fix.yM - truth.yM)).toBeLessThan(1500);
    expect(fix.crossingAngleDeg).toBeGreaterThan(45);
  });

  it('its 5 W jammer disrupts the command post from close in and above, where it has a clear path', () => {
    const world = airWorld();
    world.sim.setTask('S3', { kind: 'move', toXM: STATION.xM, toYM: STATION.yM });
    world.run(160);
    expect(world.sim.setTask('S3', { kind: 'jam', trackId: world.trackId, mode: 'spot' })).toBe(true);
    world.run(30);
    const status = world.sim.jamObjectiveStatus.find((entry) => entry.objective.emitterId === 'E4')!;
    expect(status.effect).toBe('disrupted');
    expect(status.effectiveS).toBeGreaterThan(28);
    expect(world.sim.activeJams()[0]).toMatchObject({ teamId: 'S3', txPowerDbm: 37 });
  });
});

describe('endurance', () => {
  it('lands when its 12 minutes are used up and plays no further part', () => {
    const world = airWorld();
    world.sim.setTask('S3', { kind: 'watch', trackId: world.trackId });
    world.run(718 - world.sim.engine.timeS);
    expect(isOut(world.sim.team('S3'))).toBe(false);
    world.run(3);
    const status = world.sim.team('S3');
    expect(status.recovered).toBe(true);
    expect(status.lost).toBe(false);
    expect(isOut(status)).toBe(true);
    expect(status.task.kind).toBe('idle');
    expect(teamStatusText(status, world.sim.engine.timeS)).toBe('landed (endurance used up)');
    expect(isReceiving(status, world.sim.engine.timeS)).toBe(false);
    expect(world.sim.events.filter((event) => event.kind === 'air-recovered')).toHaveLength(1);
    // It takes no task, sends no cue, takes no bearing.
    expect(world.sim.setTask('S3', { kind: 'watch', trackId: world.trackId })).toBe(false);
    expect(world.sim.sendCue('S3', world.trackId, ['S2'])).toBe(0);
    expect(world.sim.takeBearing('S3', world.trackId)).toMatchObject({ ok: false, reason: 'not-ready' });
    const bearings = world.sim.mission.lobsOfTrack(world.trackId).length;
    world.run(60);
    expect(world.sim.mission.lobsOfTrack(world.trackId).length).toBe(bearings);
    // Landing is not a loss.
    expect(world.sim.score([]).lostTeams).toBe(0);
    // Teams on the ground carry on.
    expect(isOut(world.sim.team('S2'))).toBe(false);
  });

  it('a drone that is jamming stops when it lands', () => {
    const world = airWorld({ enemyDf: null });
    world.sim.setTask('S3', { kind: 'jam', trackId: world.trackId, mode: 'spot' });
    world.run(725);
    expect(world.sim.activeJams()).toEqual([]);
    expect(world.sim.events.some((event) => event.kind === 'jam-stop' && event.teamId === 'S3')).toBe(true);
  });
});

describe('the drone and the enemy direction finders', () => {
  it('a jamming drone is heard by every DF site and fixed quickly', () => {
    const world = airWorld();
    world.sim.setTask('S3', { kind: 'move', toXM: STATION.xM, toYM: STATION.yM });
    world.run(160);
    // Jam a frequency that is no DF site's reporting link, so all three keep reporting.
    const droneTrack = world.tagEmitter('S1', 'E6');
    expect(world.sim.setTask('S3', { kind: 'jam', trackId: droneTrack, mode: 'spot' })).toBe(true);
    world.run(21);
    const status = world.sim.enemyDfStatus('S3');
    expect(status.sitesWithBearings).toBe(3); // nothing hides it up there
    world.run(160);
    expect(world.sim.events.some((event) => event.kind === 'enemy-fix' && event.teamId === 'S3')).toBe(true);
  });

  it('holding still under fire gets it shot down; that is a lost team', () => {
    const sites = DATA.scenario.mission!.enemyDf!.sites;
    // A generous lethal radius so the outcome does not hang on where the fix happens to fall.
    const world = airWorld({ enemyDf: { sites, lethalRadiusM: 3000 } });
    world.sim.setTask('S3', { kind: 'move', toXM: STATION.xM, toYM: STATION.yM });
    world.run(160);
    const droneTrack = world.tagEmitter('S1', 'E6');
    world.sim.setTask('S3', { kind: 'jam', trackId: droneTrack, mode: 'spot' });
    world.run(520);
    const status = world.sim.team('S3');
    // The rule for teams on the ground here is "relocate"; a drone is shot down all the same.
    expect(world.sim.enemyDf!.penalty).toBe('relocate');
    expect(status.lost).toBe(true);
    expect(world.sim.events.find((event) => event.kind === 'team-lost')!.text).toBe('S3 was shot down');
    expect(world.sim.score([]).lostTeams).toBe(1);
  });

  it('flying on dodges the fire', () => {
    const world = airWorld();
    world.sim.setTask('S3', { kind: 'move', toXM: STATION.xM, toYM: STATION.yM });
    world.run(160);
    const droneTrack = world.tagEmitter('S1', 'E6');
    world.sim.setTask('S3', { kind: 'jam', trackId: droneTrack, mode: 'spot' });
    while (!world.sim.events.some((event) => event.kind === 'enemy-fix') && world.sim.engine.timeS < 600) world.run(1);
    expect(world.sim.events.some((event) => event.kind === 'enemy-fix')).toBe(true);
    // 1.5 km away in a minute.
    expect(world.sim.setTask('S3', { kind: 'move', toXM: STATION.xM + 1500, toYM: STATION.yM })).toBe(true);
    world.run(305);
    expect(world.sim.team('S3').lost).toBe(false);
    expect(world.sim.events.some((event) => event.kind === 'enemy-fire-missed' && event.teamId === 'S3')).toBe(true);
  });
});
