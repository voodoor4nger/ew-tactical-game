import { describe, expect, it } from 'vitest';
import { ellipseContains } from '../src/df/fix';
import { RACETRACK_TURN_RADIUS_M, racetrackLengthM, racetrackOutline, racetrackPoint } from '../src/game/flight';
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
const SPEED_MPS = 26.25;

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
    expect(KITE.platform).toEqual({ kind: 'air', speedMps: 26.25, enduranceS: 720 });
    expect(KITE.platform!.speedMps).toBeCloseTo(25 * 1.05, 12); // 5 % faster than the first prototype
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

  it('flies at 26.25 m/s and holds the point when it arrives, with no setup time', () => {
    const world = airWorld();
    const from = world.state.getSensor('S3')!;
    const distanceM = Math.hypot(STATION.xM - from.xM, STATION.yM - from.yM);
    const startS = world.sim.engine.timeS;
    world.sim.setTask('S3', { kind: 'move', toXM: STATION.xM, toYM: STATION.yM });
    world.run(distanceM / SPEED_MPS - 2);
    expect(world.sim.team('S3').flight).toEqual({ kind: 'goto', toXM: STATION.xM, toYM: STATION.yM });
    // Halfway checks: it is where its speed puts it.
    const near = world.state.getSensor('S3')!;
    expect(Math.hypot(STATION.xM - near.xM, STATION.yM - near.yM)).toBeLessThan(2 * SPEED_MPS + 15);
    world.run(4);
    const status = world.sim.team('S3');
    expect(status.flight).toBeUndefined();
    expect(world.state.getSensor('S3')).toMatchObject({ xM: STATION.xM, yM: STATION.yM });
    expect(world.sim.engine.timeS - startS).toBeLessThan(distanceM / SPEED_MPS + 3);
    expect(isReceiving(status, world.sim.engine.timeS)).toBe(true);
    // A team on foot would have covered a twentieth of that.
    expect(distanceM / SPEED_MPS).toBeLessThan(170);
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

describe('working in flight', () => {
  /** North of the command post, deep on the enemy side: a two-minute flight from the launch point. */
  const NORTH = { xM: 7400, yM: 4200 };

  it('receives all the way: the receiver works in transit and the task is kept', () => {
    const world = airWorld();
    expect(world.sim.setTask('S3', { kind: 'scan', minMhz: 225, maxMhz: 450 })).toBe(true);
    expect(world.sim.setTask('S3', { kind: 'move', toXM: NORTH.xM, toYM: NORTH.yM })).toBe(true);
    world.run(60);
    const status = world.sim.team('S3');
    expect(status.flight).toMatchObject({ kind: 'goto' });
    expect(status.moving).toBe(false);
    expect(status.task).toEqual({ kind: 'scan', minMhz: 225, maxMhz: 450 }); // flying is not a task
    expect(isReceiving(status, world.sim.engine.timeS)).toBe(true);
    expect(teamStatusText(status, world.sim.engine.timeS)).toBe('ready');
    // The spectrum display of the drone is live in the air.
    const trace = new Float32Array(1024);
    expect(world.sim.spectrumTick('S3', world.sim.engine.tickIndex, trace)).not.toBeNull();
    // A ground team on the move has its receiver packed up.
    expect(world.sim.setTask('S2', { kind: 'move', toXM: 12600, toYM: 7800 })).toBe(true);
    world.run(5);
    expect(isReceiving(world.sim.team('S2'), world.sim.engine.timeS)).toBe(false);
    expect(world.sim.spectrumTick('S2', world.sim.engine.tickIndex, trace)).toBeNull();
  });

  it('what it hears changes as it flies: the links follow the drone', () => {
    const world = airWorld();
    const e4 = world.sim.emitters.find((emitter) => emitter.id === 'E4')!;
    const before = world.sim.linkFor(world.state.getSensor('S3')!, e4);
    world.sim.setTask('S3', { kind: 'move', toXM: STATION.xM, toYM: STATION.yM });
    world.run(60);
    const midway = world.sim.linkFor(world.state.getSensor('S3')!, e4);
    world.run(100);
    const there = world.sim.linkFor(world.state.getSensor('S3')!, e4);
    // 4.9 km, then 3.3 km, then 1.3 km from the command post.
    expect(midway.distM).toBeLessThan(before.distM - 1000);
    expect(there.distM).toBeLessThan(midway.distM - 1000);
    expect(midway.prDbm).toBeGreaterThan(before.prDbm);
    expect(there.prDbm).toBeGreaterThan(midway.prDbm);
  });

  it('takes bearings in transit, each from where it was at that moment', () => {
    const world = airWorld();
    expect(world.sim.setTask('S3', { kind: 'watch', trackId: world.trackId })).toBe(true);
    world.sim.setTask('S3', { kind: 'move', toXM: NORTH.xM, toYM: NORTH.yM });
    world.run(120);
    expect(world.sim.team('S3').flight).toBeDefined(); // still on its way
    const lobs = world.sim.mission.lobsOfTrack(world.trackId).filter((lob) => lob.teamId === 'S3');
    expect(lobs.length).toBeGreaterThanOrEqual(15);
    const truth = world.sim.emitters.find((emitter) => emitter.id === 'E4')!;
    // Origins strung along the flight path, 5 s (about 130 m) apart.
    expect(new Set(lobs.map((lob) => `${Math.round(lob.originXM)},${Math.round(lob.originYM)}`)).size).toBe(lobs.length);
    for (let i = 1; i < lobs.length; i += 1) {
      const flownM = Math.hypot(lobs[i].originXM - lobs[i - 1].originXM, lobs[i].originYM - lobs[i - 1].originYM);
      expect(flownM).toBeGreaterThan(100);
      expect(flownM).toBeLessThan((lobs[i].timeS - lobs[i - 1].timeS) * SPEED_MPS + 15);
    }
    // Each bearing points at the emitter from its own origin, within the pod's errors.
    let squaredErrorDeg = 0;
    for (const lob of lobs) {
      const trueDeg = (Math.atan2(truth.xM - lob.originXM, lob.originYM - truth.yM) * 180) / Math.PI;
      const errorDeg = ((lob.bearingDeg - trueDeg + 540) % 360) - 180;
      expect(Math.abs(errorDeg)).toBeLessThan(25);
      squaredErrorDeg += errorDeg * errorDeg;
    }
    // 4 degrees of noise and 3 of site bias that changes from place to place: about 5 in all.
    const rmsDeg = Math.sqrt(squaredErrorDeg / lobs.length);
    expect(rmsDeg).toBeGreaterThan(2);
    expect(rmsDeg).toBeLessThan(9);
  });

  it('one drone flying across in front of an emitter fixes it alone: a running fix', () => {
    const world = airWorld();
    const truth = world.sim.emitters.find((emitter) => emitter.id === 'E4')!;
    world.sim.setTask('S3', { kind: 'watch', trackId: world.trackId });
    // A 1.9 km racetrack south-east of the command post, across the line of sight to it.
    expect(world.sim.setFlight('S3', { kind: 'racetrack', a: { xM: 7600, yM: 7400 }, b: { xM: 9400, yM: 6800 } })).toBe(true);
    // On the way there it flies almost straight at the emitter: bearings, but none that cross.
    world.run(40);
    expect(world.sim.mission.lobsOfTrack(world.trackId).filter((lob) => lob.teamId === 'S3').length).toBeGreaterThanOrEqual(6);
    expect(world.sim.mission.currentFixOf(world.trackId)).toBeNull();
    // Round the racetrack the fix comes and goes with the geometry; look at it every 10 s for two laps.
    world.run(110);
    let fixes = 0;
    let inside = 0;
    let bestCepM = Infinity;
    for (let i = 0; i < 40; i += 1) {
      world.run(10);
      const fix = world.sim.mission.currentFixOf(world.trackId);
      if (fix === null) continue;
      fixes += 1;
      expect(new Set(world.sim.mission.lobsOfTrack(world.trackId).filter((lob) => fix.lobIds.includes(lob.id)).map((lob) => lob.teamId))).toEqual(new Set(['S3']));
      if (ellipseContains(fix, truth.xM, truth.yM)) inside += 1;
      bestCepM = Math.min(bestCepM, fix.cep50M);
    }
    expect(fixes).toBeGreaterThanOrEqual(25);
    // The 95 % ellipse is honest (a single flight is a small sample: 80 % and up).
    expect(inside / fixes).toBeGreaterThanOrEqual(0.8);
    expect(bestCepM).toBeLessThan(300);
  });

  it('jams in flight: the effect follows the drone round its racetrack', () => {
    const world = airWorld({ enemyDf: null });
    expect(world.sim.setTask('S3', { kind: 'jam', trackId: world.trackId, mode: 'spot' })).toBe(true);
    expect(world.sim.setFlight('S3', { kind: 'racetrack', a: { xM: 8000, yM: 7100 }, b: { xM: 8800, yM: 6900 } })).toBe(true);
    // The jammer is on from the launch point on.
    expect(world.sim.activeJams()).toHaveLength(1);
    const far = world.sim.jamObjectiveStatus.find((entry) => entry.objective.emitterId === 'E4')!;
    world.run(200);
    const status = world.sim.team('S3');
    expect(status.task.kind).toBe('jam');
    expect(status.flight).toMatchObject({ kind: 'racetrack' });
    expect(world.sim.activeJams()).toHaveLength(1);
    const close = world.sim.jamObjectiveStatus.find((entry) => entry.objective.emitterId === 'E4')!;
    // From 1 to 1.5 km and above, 5 W cut the link; the jamming at the target grew by tens of dB on the way in.
    expect(close.effect).toBe('disrupted');
    expect(close.jnrDb).toBeGreaterThan(far.jnrDb + 10);
    expect(close.effectiveS).toBeGreaterThan(30);
  });
});

describe('racetracks', () => {
  const A = { xM: 7600, yM: 7400 };
  const B = { xM: 9400, yM: 6800 };

  it('only a drone that is up can be given one, and only on the map', () => {
    const world = airWorld();
    expect(world.sim.setFlight('S2', { kind: 'racetrack', a: A, b: B })).toBe(false); // a team on the ground
    expect(world.sim.setFlight('S2', { kind: 'goto', toXM: 12600, toYM: 7800 })).toBe(false);
    expect(world.sim.setFlight('nobody', { kind: 'racetrack', a: A, b: B })).toBe(false);
    expect(world.sim.setFlight('S3', { kind: 'racetrack', a: { xM: -10, yM: 100 }, b: B })).toBe(false);
    expect(world.sim.setFlight('S3', { kind: 'goto', toXM: 100, toYM: 1e9 })).toBe(false);
    expect(world.sim.setFlight('S3', { kind: 'racetrack', a: A, b: B })).toBe(true);
  });

  it('the drone flies to the nearest point of the track, then round and round on it', () => {
    const world = airWorld();
    world.sim.setFlight('S3', { kind: 'racetrack', a: A, b: B });
    const plan = world.sim.team('S3').flight!;
    expect(plan).toMatchObject({ kind: 'racetrack', alongM: null, track: { aXM: A.xM, aYM: A.yM, bXM: B.xM, bYM: B.yM, radiusM: RACETRACK_TURN_RADIUS_M } });
    if (plan.kind !== 'racetrack') throw new Error('not a racetrack');
    const join = racetrackPoint(plan.track, plan.joinAlongM);
    const from = world.state.getSensor('S3')!;
    const joinS = Math.hypot(join.xM - from.xM, join.yM - from.yM) / SPEED_MPS;
    world.run(joinS - 3);
    expect(world.sim.team('S3').flight).toMatchObject({ alongM: null });
    world.run(6);
    expect(world.sim.team('S3').flight).toMatchObject({ kind: 'racetrack' });
    expect((world.sim.team('S3').flight as { alongM: number | null }).alongM).not.toBeNull();
    // Two laps: the marker stays on the track (it is updated twice a second, so within 15 m of it).
    const lapS = racetrackLengthM(plan.track) / SPEED_MPS;
    const outline = racetrackOutline(plan.track, 5);
    const seen = new Set<number>();
    for (let i = 0; i < Math.ceil((2 * lapS) / 4); i += 1) {
      world.run(4);
      const marker = world.state.getSensor('S3')!;
      let nearestM = Infinity;
      let nearestIndex = 0;
      outline.forEach((point, index) => {
        const distM = Math.hypot(point.xM - marker.xM, point.yM - marker.yM);
        if (distM < nearestM) {
          nearestM = distM;
          nearestIndex = index;
        }
      });
      expect(nearestM).toBeLessThan(15);
      seen.add(Math.floor((8 * nearestIndex) / outline.length));
    }
    // It went all the way round: every eighth of the track was visited.
    expect(seen.size).toBeGreaterThanOrEqual(8);
    expect(world.sim.team('S3').flight).toMatchObject({ kind: 'racetrack' });
  });

  it('a racetrack drawn at the map edge is moved in so the turns stay on the map', () => {
    const world = airWorld();
    expect(world.sim.setFlight('S3', { kind: 'racetrack', a: { xM: 11990, yM: 9000 }, b: { xM: 11990, yM: 11000 } })).toBe(true);
    const plan = world.sim.team('S3').flight!;
    if (plan.kind !== 'racetrack') throw new Error('not a racetrack');
    const widthM = world.terrain.widthCells * world.terrain.cellSizeM;
    for (const point of racetrackOutline(plan.track)) {
      expect(point.xM).toBeGreaterThanOrEqual(0);
      expect(point.xM).toBeLessThanOrEqual(widthM);
    }
  });

  it('a new order replaces it: fly to a point, and the drone leaves the track and holds there', () => {
    const world = airWorld();
    world.sim.setFlight('S3', { kind: 'racetrack', a: A, b: B });
    world.run(200);
    expect(world.sim.setTask('S3', { kind: 'move', toXM: STATION.xM, toYM: STATION.yM })).toBe(true);
    expect(world.sim.team('S3').flight).toEqual({ kind: 'goto', toXM: STATION.xM, toYM: STATION.yM });
    world.run(90);
    expect(world.sim.team('S3').flight).toBeUndefined();
    expect(world.state.getSensor('S3')).toMatchObject({ xM: STATION.xM, yM: STATION.yM });
    world.run(30);
    expect(world.state.getSensor('S3')).toMatchObject({ xM: STATION.xM, yM: STATION.yM });
  });

  it('ends when the drone lands or is shot down', () => {
    const landed = airWorld();
    landed.sim.setFlight('S3', { kind: 'racetrack', a: A, b: B });
    landed.run(722);
    expect(landed.sim.team('S3').recovered).toBe(true);
    expect(landed.sim.team('S3').flight).toBeUndefined();
    const at = { ...landed.state.getSensor('S3')! };
    landed.run(30);
    expect(landed.state.getSensor('S3')).toMatchObject({ xM: at.xM, yM: at.yM });
    expect(landed.sim.setFlight('S3', { kind: 'racetrack', a: A, b: B })).toBe(false);

    const sites = DATA.scenario.mission!.enemyDf!.sites;
    const shot = airWorld({ enemyDf: { sites, lethalRadiusM: 5000 } });
    const droneTrack = shot.tagEmitter('S1', 'E6');
    shot.sim.setFlight('S3', { kind: 'racetrack', a: A, b: B });
    shot.sim.setTask('S3', { kind: 'jam', trackId: droneTrack, mode: 'spot' });
    shot.run(600);
    expect(shot.sim.team('S3').lost).toBe(true);
    expect(shot.sim.team('S3').flight).toBeUndefined();
  });
});

describe('a racetrack and the enemy direction finders', () => {
  it('fire aimed at a jamming drone on a long racetrack falls where it no longer is', () => {
    const world = airWorld();
    const droneTrack = world.tagEmitter('S1', 'E6');
    world.sim.setFlight('S3', { kind: 'racetrack', a: { xM: 7600, yM: 7400 }, b: { xM: 9400, yM: 6800 } });
    world.sim.setTask('S3', { kind: 'jam', trackId: droneTrack, mode: 'spot' });
    world.run(700);
    // The enemy did get a fix and did fire.
    expect(world.sim.events.some((event) => event.kind === 'enemy-fix' && event.teamId === 'S3')).toBe(true);
    expect(world.sim.events.some((event) => event.kind === 'enemy-fire-missed' && event.teamId === 'S3')).toBe(true);
    expect(world.sim.team('S3').lost).toBe(false);
  });
});
