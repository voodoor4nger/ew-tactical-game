import { describe, expect, it } from 'vitest';
import { densestHopWindowCenterMhz } from '../src/df/bearing';
import { transmitOverlapS } from '../src/sim/emitters';
import type { SimEmitter } from '../src/sim/emitters';
import { SPECTRUM_BIN_COUNT, clampTuning } from '../src/spectrum/receiver';
import { newWorld } from './helpers/missionWorld';
import type { World } from './helpers/missionWorld';

/** Two interferometer teams on the friendly side, as a player would field them. */
function hopperWorld(): World {
  const world = newWorld();
  world.state.addSensor('VECTOR-DF', 9720, 10680);
  world.state.addSensor('VECTOR-DF', 12600, 7320);
  world.sim.start();
  return world;
}

const emitterOf = (world: World, id: string): SimEmitter => world.sim.emitters.find((emitter) => emitter.id === id)!;

/** Channels of a hopper a 5 MHz receiver catches when centred on `centerMhz`. */
function channelsCaught(emitter: SimEmitter, centerMhz: number): number {
  return Array.from(emitter.hopSet!.channelsMhz).filter((channel) => Math.abs(channel - centerMhz) + 0.0125 <= 2.5 + 1e-9).length;
}

/**
 * Tags the whole VHF band as a hopper on S1, the way a player does it from the dots
 * on the waterfall: the display shows 30 to 88 MHz, "Hopper" is ticked, and the marker
 * sits wherever it happens to be. `only` limits what the receiver hears to one net.
 */
function tagBand(world: World, only: string): string {
  const { sim, state } = world;
  const sensor = state.getSensor('S1')!;
  const emitter = emitterOf(world, only);
  // Wait for the net's first burst to end: the dots are then on the waterfall.
  world.run(emitter.schedule[1] + 1 - sim.engine.timeS);
  const tuning = clampTuning(sim.receiverFor(sensor), { centerMhz: 59, spanMhz: 58, rbwHz: 25_000, sweepStartMs: sim.engine.timeMs, sweepRateFactor: 1 });
  const track = sim.mission.tagSignal({
    trace: new Float32Array(SPECTRUM_BIN_COUNT).fill(-120),
    tuning,
    markerBin: 17, // nowhere in particular
    hopping: true,
    timeS: sim.engine.timeS,
    sensorId: 'S1',
    sources: sim.sourcesFor(sensor).filter((source) => source.emitter.id === only),
  });
  return track.id;
}

describe('bearings on the frequency-hopping nets', () => {
  it('a hopper tagged as a band is that net, wherever the marker sits', () => {
    const world = hopperWorld();
    const trackId = tagBand(world, 'E1');
    const track = world.sim.mission.getTrack(trackId)!;
    expect(track).toMatchObject({ hopping: true, truthEmitterId: 'E1', bandMinMhz: 30, bandMaxMhz: 88 });
    expect(track.freqMhz).toBeCloseTo(59, 9);
  });

  it('mid-band, where the track is centred, a 5 MHz DF set catches none of the far net', () => {
    // This is why parking matters: the net E1 has no channel within 2.5 MHz of 59 MHz.
    const world = hopperWorld();
    const e1 = emitterOf(world, 'E1');
    expect(channelsCaught(e1, 59)).toBe(0);
    const best = densestHopWindowCenterMhz(e1.hopSet!.channelsMhz, 0.025, 5, 20, 1500)!;
    expect(channelsCaught(e1, best)).toBeGreaterThanOrEqual(8);
  });

  it.each(['E3', 'E1'])('two teams on Watch both get bearings on %s and a fix follows', (emitterId) => {
    const world = hopperWorld();
    const { sim } = world;
    const emitter = emitterOf(world, emitterId);
    const trackId = tagBand(world, emitterId);
    expect(sim.setTask('S1', { kind: 'watch', trackId })).toBe(true);
    expect(sim.setTask('S2', { kind: 'watch', trackId })).toBe(true);
    const startS = sim.engine.timeS;
    world.run(420);
    // The net did transmit in that time: a few bursts of a few seconds.
    const onAirS = transmitOverlapS(emitter.schedule, startS, sim.engine.timeS);
    expect(onAirS).toBeGreaterThan(5);

    // Each team parked its DF set on the densest part of the hop set.
    const best = densestHopWindowCenterMhz(emitter.hopSet!.channelsMhz, 0.025, 5, 20, 1500)!;
    for (const teamId of ['S1', 'S2']) {
      expect(sim.getTuning(teamId)!.centerMhz).toBeCloseTo(best, 6);
      expect(channelsCaught(emitter, sim.getTuning(teamId)!.centerMhz)).toBeGreaterThanOrEqual(8);
    }

    const lobs = sim.mission.lobsOfTrack(trackId);
    const byTeam = (teamId: string): number => lobs.filter((lob) => lob.teamId === teamId).length;
    expect(byTeam('S1')).toBeGreaterThanOrEqual(2);
    expect(byTeam('S2')).toBeGreaterThanOrEqual(2);
    for (const lob of lobs) {
      expect(lob.truthEmitterId).toBe(emitterId);
      // Taken during a burst.
      expect(transmitOverlapS(emitter.schedule, lob.timeS - 0.5, lob.timeS)).toBeGreaterThan(0);
      // Only part of the hop set is caught: the energy SNR is below the link SNR, the bearing coarser.
      const link = sim.linkFor(world.state.getSensor(lob.teamId)!, emitter);
      expect(lob.snrDb).toBeLessThan(link.snrDb);
      expect(lob.sigmaDeg).toBeGreaterThanOrEqual(2);
    }
    // Bearings from two places within the fix window: the track has had a fix.
    expect(sim.mission.currentFixOf(trackId)).not.toBeNull();
  });

  it('by hand: the DF set is parked for the operator when it catches nothing, and a burst then gives a bearing', () => {
    const world = hopperWorld();
    const { sim } = world;
    const e1 = emitterOf(world, 'E1');
    const trackId = tagBand(world, 'E1');
    const sensor = world.state.getSensor('S1')!;
    // The operator is still looking at mid-band.
    sim.setTuning('S1', clampTuning(sim.receiverFor(sensor), { centerMhz: 59, spanMhz: 5, rbwHz: 25_000, sweepStartMs: sim.engine.timeMs, sweepRateFactor: 1 }));
    // Between bursts: nothing to take a bearing on, but the set is now parked.
    const silent = sim.takeBearing('S1', trackId);
    expect(silent).toMatchObject({ ok: false, reason: 'no-signal' });
    const parkedMhz = sim.getTuning('S1')!.centerMhz;
    expect(parkedMhz).not.toBeCloseTo(59, 1);
    expect(channelsCaught(e1, parkedMhz)).toBeGreaterThanOrEqual(8);
    // Press again in the middle of the next burst.
    let burst = 0;
    while (e1.schedule[burst] < sim.engine.timeS + 0.5) burst += 2;
    world.run((e1.schedule[burst] + e1.schedule[burst + 1]) / 2 - sim.engine.timeS);
    const outcome = sim.takeBearing('S1', trackId);
    expect(outcome.ok).toBe(true);
    // A tuning that already catches part of the net is left alone.
    expect(sim.getTuning('S1')!.centerMhz).toBe(parkedMhz);
  });

  it('a fixed-frequency track is never retuned', () => {
    const world = hopperWorld();
    const trackId = world.tagEmitter('S1', 'E4');
    world.sim.setTask('S1', { kind: 'watch', trackId });
    world.run(12);
    // Still on the track's own frequency.
    expect(world.sim.getTuning('S1')!.centerMhz).toBeCloseTo(world.sim.mission.getTrack(trackId)!.freqMhz, 9);
    expect(world.sim.mission.lobsOfTrack(trackId).length).toBeGreaterThanOrEqual(1);
  });
});
