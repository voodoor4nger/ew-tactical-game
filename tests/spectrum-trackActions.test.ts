import { describe, expect, it } from 'vitest';
import { trackTeamActions } from '../src/spectrum/signalList';
import type { TrackTeam } from '../src/spectrum/signalList';

const TRACK = { id: 'T1', freqMhz: 368.8 };
const team = (id: string, over: Partial<TrackTeam>): TrackTeam => ({
  id,
  typeId: 'KIT',
  out: false,
  moving: false,
  hasDf: false,
  jammer: null,
  freqMinMhz: 20,
  freqMaxMhz: 1500,
  task: { kind: 'idle' },
  ...over,
});

/** The offers with the player operating S0, a team with neither DF nor a jammer (so it is never offered itself). */
const offer = (track: { id: string; freqMhz: number }, teams: readonly TrackTeam[]): ReturnType<typeof trackTeamActions> =>
  trackTeamActions(track, [team('S0', {}), ...teams], 'S0');

describe('cueing from the operated team', () => {
  const teams = [team('S1', { hasDf: true }), team('S2', { hasDf: true }), team('S3', { jammer: { spotMhz: 1, barrageMhz: 20 } })];

  it('the operated team goes on the track for nothing; any other team is a cue that names who transmits', () => {
    const { watch, jam } = trackTeamActions(TRACK, teams, 'S1');
    expect(watch.map((action) => action.blocked)).toEqual([null, null]);
    expect(watch[0].title).not.toContain('cue');
    expect(watch[1].title).toContain('A cue from S1: enemy DF sites that hear the call take a bearing on S1.');
    for (const action of jam) expect(action.title).toContain('A cue from S1');
  });

  it('with no team operated there is nobody to call from: every team is blocked with that reason', () => {
    const { watch, jam } = trackTeamActions(TRACK, teams, null);
    for (const action of [...watch, ...jam]) expect(action.blocked).toBe('Select the team you are operating first: the cue goes out on its radio');
  });

  it('an operated team that is out cannot call, but can still be seen as such', () => {
    const lost = [team('S1', { hasDf: true, out: true }), ...teams.slice(1)];
    const { watch, jam } = trackTeamActions(TRACK, lost, 'S1');
    expect(watch[0].blocked).toBe('S1 is out of the mission');
    expect(watch[1].blocked).toBe('S1 is out of the mission and cannot call');
    expect(jam[0].blocked).toBe('S1 is out of the mission and cannot call');
  });

  it('a team already on the track can always be taken off, whoever is operated', () => {
    const busy = [team('S1', { hasDf: true }), team('S2', { hasDf: true, task: { kind: 'watch', trackId: 'T1' } })];
    const { watch } = trackTeamActions(TRACK, busy, null);
    expect(watch[1]).toMatchObject({ active: true, blocked: null });
    expect(watch[0].blocked).not.toBeNull();
  });

  it("a team's own reason comes before the caller's", () => {
    const { watch } = trackTeamActions(TRACK, [team('S1', { hasDf: true }), team('S2', { hasDf: true, moving: true })], null);
    expect(watch[1].blocked).toBe('S2 is on the move');
  });
});

describe('the teams offered on a signal row', () => {
  it('offers DF teams for watching and jammer teams for jamming, and leaves out teams without the kit', () => {
    const { watch, jam } = offer(TRACK, [
      team('S1', {}), // a search receiver: neither
      team('S2', { hasDf: true }),
      team('S3', { jammer: { spotMhz: 1, barrageMhz: 20 } }),
      team('S4', { hasDf: true, jammer: { spotMhz: 1, barrageMhz: 20 } }), // the drone: both
    ]);
    expect(watch.map((action) => action.teamId)).toEqual(['S2', 'S4']);
    expect(jam.map((action) => `${action.teamId}/${action.task}`)).toEqual(['S3/jam:spot', 'S3/jam:barrage', 'S4/jam:spot', 'S4/jam:barrage']);
    expect(jam.map((action) => action.label)).toEqual(['S3 spot', 'S3 barrage', 'S4 spot', 'S4 barrage']);
    for (const action of [...watch, ...jam]) {
      expect(action.blocked).toBeNull();
      expect(action.active).toBe(false);
    }
  });

  it('marks the team that is already on the track, and only for that track and that mode', () => {
    const teams = [
      team('S2', { hasDf: true, task: { kind: 'watch', trackId: 'T1' } }),
      team('S3', { hasDf: true, task: { kind: 'watch', trackId: 'T2' } }),
      team('S4', { jammer: { spotMhz: 1, barrageMhz: 20 }, task: { kind: 'jam', trackId: 'T1', mode: 'barrage' } }),
    ];
    const { watch, jam } = offer(TRACK, teams);
    expect(watch.map((action) => action.active)).toEqual([true, false]);
    expect(watch[0].title).toContain('take it off');
    expect(jam.map((action) => action.active)).toEqual([false, true]);
    expect(jam[1].title).toContain('press to stop');
  });

  it('says why a team with the kit cannot be used: out of band, or out of the mission', () => {
    const { watch, jam } = offer({ id: 'T3', freqMhz: 46.2 }, [
      team('S2', { hasDf: true, typeId: 'KITE-EW', freqMinMhz: 100 }),
      team('S3', { typeId: 'LANCE-J', jammer: { spotMhz: 1, barrageMhz: 20 }, freqMinMhz: 100 }),
      team('S4', { hasDf: true, out: true }),
    ]);
    expect(watch[0].blocked).toBe('KITE-EW does not cover 46.2 MHz');
    expect(jam[0].blocked).toBe('LANCE-J cannot transmit on 46.2 MHz');
    expect(watch[1].blocked).toBe('S4 is out of the mission');
    for (const action of [...watch, ...jam]) expect(action.title).toBe(action.blocked);
  });

  it('a team on the move is not offered: its kit is packed up', () => {
    const { watch, jam } = offer(TRACK, [
      team('S2', { hasDf: true, moving: true, task: { kind: 'move', toXM: 1, toYM: 2 } }),
      team('S3', { jammer: { spotMhz: 1, barrageMhz: 20 }, moving: true }),
    ]);
    expect(watch[0].blocked).toBe('S2 is on the move');
    expect(jam.map((action) => action.blocked)).toEqual(['S3 is on the move', 'S3 is on the move']);
  });

  it('with nobody fielded there is nothing to offer', () => {
    expect(offer(TRACK, [])).toEqual({ watch: [], jam: [] });
  });
});

describe('a team on the move in the simulation', () => {
  it('takes no other task, arrives, and is ready again after setting up', async () => {
    const { newWorld } = await import('./helpers/missionWorld');
    const world = newWorld({ enemyDf: null });
    world.state.addSensor('SWEEP-W', 9720, 10680);
    world.state.addSensor('VECTOR-DF', 12600, 7320);
    world.sim.start();
    world.run(1);
    const trackId = world.tagEmitter('S1', 'E4');
    expect(world.sim.setTask('S2', { kind: 'move', toXM: 12600, toYM: 7420 })).toBe(true);
    world.run(5);
    // Pressing Watch, Jam, Scan or Idle for it now must not replace the move.
    expect(world.sim.setTask('S2', { kind: 'watch', trackId })).toBe(false);
    expect(world.sim.setTask('S2', { kind: 'scan', minMhz: 225, maxMhz: 450 })).toBe(false);
    expect(world.sim.setTask('S2', { kind: 'idle' })).toBe(false);
    expect(world.sim.team('S2')).toMatchObject({ moving: true, task: { kind: 'move' } });
    // A cue that reaches it on the way is turned down the same way, and nothing was transmitted for it.
    const exposureBefore = world.sim.team('S1').exposure;
    expect(world.sim.cueTeam('S1', 'S2', { kind: 'watch', trackId })).toBe('refused');
    expect(world.sim.team('S1').exposure).toBe(exposureBefore);
    world.sim.sendCue('S1', trackId, ['S2']);
    expect(world.sim.team('S2').task.kind).toBe('move');
    world.run(100);
    const arrived = world.sim.team('S2');
    expect(arrived.moving).toBe(false);
    expect(world.state.getSensor('S2')).toMatchObject({ xM: 12600, yM: 7420 });
    // A new destination while moving is still allowed.
    expect(world.sim.setTask('S2', { kind: 'move', toXM: 12600, toYM: 7520 })).toBe(true);
    expect(world.sim.setTask('S2', { kind: 'move', toXM: 12600, toYM: 7620 })).toBe(true);
    world.run(400);
    expect(world.sim.team('S2').moving).toBe(false);
    expect(world.sim.setTask('S2', { kind: 'watch', trackId })).toBe(true);
  });
});
