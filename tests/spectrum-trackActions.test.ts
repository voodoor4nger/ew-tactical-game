import { describe, expect, it } from 'vitest';
import { trackTeamActions } from '../src/spectrum/signalList';
import type { TrackTeam } from '../src/spectrum/signalList';

const TRACK = { id: 'T1', freqMhz: 368.8 };
const team = (id: string, over: Partial<TrackTeam>): TrackTeam => ({
  id,
  typeId: 'KIT',
  out: false,
  hasDf: false,
  jammer: null,
  freqMinMhz: 20,
  freqMaxMhz: 1500,
  task: { kind: 'idle' },
  ...over,
});

describe('the teams offered on a signal row', () => {
  it('offers DF teams for watching and jammer teams for jamming, and leaves out teams without the kit', () => {
    const { watch, jam } = trackTeamActions(TRACK, [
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
    const { watch, jam } = trackTeamActions(TRACK, teams);
    expect(watch.map((action) => action.active)).toEqual([true, false]);
    expect(watch[0].title).toContain('take it off');
    expect(jam.map((action) => action.active)).toEqual([false, true]);
    expect(jam[1].title).toContain('press to stop');
  });

  it('says why a team with the kit cannot be used: out of band, or out of the mission', () => {
    const { watch, jam } = trackTeamActions({ id: 'T3', freqMhz: 46.2 }, [
      team('S2', { hasDf: true, typeId: 'KITE-EW', freqMinMhz: 100 }),
      team('S3', { typeId: 'LANCE-J', jammer: { spotMhz: 1, barrageMhz: 20 }, freqMinMhz: 100 }),
      team('S4', { hasDf: true, out: true }),
    ]);
    expect(watch[0].blocked).toBe('KITE-EW does not cover 46.2 MHz');
    expect(jam[0].blocked).toBe('LANCE-J cannot transmit on 46.2 MHz');
    expect(watch[1].blocked).toBe('S4 is out of the mission');
    for (const action of [...watch, ...jam]) expect(action.title).toBe(action.blocked);
  });

  it('with nobody fielded there is nothing to offer', () => {
    expect(trackTeamActions(TRACK, [])).toEqual({ watch: [], jam: [] });
  });
});
