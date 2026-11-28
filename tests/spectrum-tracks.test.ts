import { describe, expect, it } from 'vitest';
import { MissionState } from '../src/game/missionState';
import { buildHopSet } from '../src/sim/emitters';
import type { SimEmitter } from '../src/sim/emitters';
import { frequencyToBin } from '../src/spectrum/computeSpectrum';
import { SPECTRUM_BIN_COUNT } from '../src/spectrum/receiver';
import type { ReceiverTuning } from '../src/spectrum/receiver';
import { identityOptions, trackFrequencyText } from '../src/spectrum/signalList';
import {
  IDENTITY_UNKNOWN,
  emitterOccupies,
  isTrackActive,
  traceMedianDbm,
  trackBinRange,
  trackFromTag,
  truthEmitterAt,
  truthHopperIn,
} from '../src/spectrum/tracks';
import type { TagRequest } from '../src/spectrum/tracks';

const TUNING: ReceiverTuning = { centerMhz: 59, spanMhz: 58, rbwHz: 25_000, sweepStartMs: 0, sweepRateFactor: 1 };

function emitter(overrides: Partial<SimEmitter>): SimEmitter {
  return {
    id: 'X',
    label: 'X',
    side: 'enemy',
    threatId: 'KESTREL-7',
    signalType: 'test',
    xM: 0,
    yM: 0,
    antennaHeightM: 2,
    antennaGainDbi: 0,
    txPowerDbm: 37,
    bandwidthHz: 25_000,
    freqMhz: 56.875,
    hopSet: null,
    schedule: new Float64Array([0, 1200]),
    path: null,
    ...overrides,
  };
}

/** A noise trace at -110 dBm with a 3-bin peak at a frequency. */
function traceWithPeak(freqMhz: number, levelDbm = -60): { trace: Float32Array; bin: number } {
  const trace = new Float32Array(SPECTRUM_BIN_COUNT).fill(-110);
  const bin = frequencyToBin(TUNING, freqMhz);
  trace[bin - 1] = levelDbm - 4;
  trace[bin] = levelDbm;
  trace[bin + 1] = levelDbm - 5;
  return { trace, bin };
}

function tag(overrides: Partial<TagRequest> = {}): TagRequest {
  const { trace, bin } = traceWithPeak(56.875);
  return {
    trace,
    tuning: TUNING,
    markerBin: bin,
    hopping: false,
    timeS: 100,
    sensorId: 'S1',
    sources: [{ emitter: emitter({ id: 'FR2', side: 'friendly' }), prDbm: -60 }],
    ...overrides,
  };
}

describe('tagging a signal', () => {
  it('records the frequency, an estimated bandwidth, the time and the hidden truth', () => {
    const track = trackFromTag(tag(), 'T1');
    expect(track.id).toBe('T1');
    expect(track.freqMhz).toBeCloseTo(56.875, 1);
    // three bins within 6 dB of the peak, 56.6 kHz each
    expect(track.estimatedBandwidthHz).toBeCloseTo((3 * 58e6) / SPECTRUM_BIN_COUNT, 0);
    expect(track.bandMaxMhz - track.bandMinMhz).toBeCloseTo(track.estimatedBandwidthHz / 1e6, 9);
    expect(track.firstSeenS).toBe(100);
    expect(track.lastSeenS).toBe(100);
    expect(track.identity).toBe(IDENTITY_UNKNOWN);
    expect(track.hopping).toBe(false);
    expect(track.truthEmitterId).toBe('FR2');
  });

  it('a hopper tag covers the whole displayed span', () => {
    const track = trackFromTag(tag({ hopping: true }), 'T2');
    expect(track.bandMinMhz).toBe(30);
    expect(track.bandMaxMhz).toBe(88);
    expect(track.freqMhz).toBe(59);
    expect(trackFrequencyText(track)).toBe('30.0-88.0 MHz hopper');
  });

  it('truth is the strongest emitter on the frequency that was on the air recently, or null', () => {
    const quiet = emitter({ id: 'QUIET', schedule: new Float64Array([0, 10]) });
    const weak = emitter({ id: 'WEAK' });
    const strong = emitter({ id: 'STRONG' });
    const elsewhere = emitter({ id: 'ELSE', freqMhz: 70 });
    const sources = [
      { emitter: quiet, prDbm: -30 },
      { emitter: weak, prDbm: -80 },
      { emitter: strong, prDbm: -60 },
      { emitter: elsewhere, prDbm: -20 },
    ];
    expect(truthEmitterAt(sources, 56.875, 0.05, 100)).toBe('STRONG');
    expect(truthEmitterAt(sources, 45, 0.05, 100)).toBeNull();
    expect(truthEmitterAt(sources, 56.875, 0.05, 12)).toBe('QUIET');
    const hopper = emitter({ id: 'HOP', hopSet: buildHopSet(3, 30, 88, 50, 0.025, 10) });
    const channelMhz = hopper.hopSet!.channelsMhz[7];
    expect(emitterOccupies(hopper, channelMhz, 0.01)).toBe(true);
    expect(emitterOccupies(hopper, 29, 0.01)).toBe(false);
    expect(truthEmitterAt([{ emitter: hopper, prDbm: -70 }], channelMhz, 0.05, 100)).toBe('HOP');
  });

  it('a hopper tag belongs to the net seen in the band, wherever the marker is', () => {
    const near = emitter({ id: 'NEAR', hopSet: buildHopSet(3, 30, 88, 50, 0.025, 10), schedule: new Float64Array([80, 86]) });
    const far = emitter({ id: 'FAR', hopSet: buildHopSet(8, 30, 88, 50, 0.025, 10), schedule: new Float64Array([90, 95]) });
    const steady = emitter({ id: 'STEADY', freqMhz: 56.875 });
    const sources = [
      { emitter: steady, prDbm: -20 },
      { emitter: near, prDbm: -60 },
      { emitter: far, prDbm: -90 },
    ];
    // Both nets were up within the 30 s the waterfall shows: the stronger one, never the steady carrier.
    expect(truthHopperIn(sources, 30, 88, 100)).toBe('NEAR');
    // 30 s after the stronger net fell silent only the other is left; later, none.
    expect(truthHopperIn(sources, 30, 88, 117)).toBe('FAR');
    expect(truthHopperIn(sources, 30, 88, 126)).toBeNull();
    expect(truthHopperIn(sources, 30, 88, 70)).toBeNull(); // before either transmitted
    // A marker on one of the weaker net's own channels picks that net.
    const onlyFar = Array.from(far.hopSet!.channelsMhz).find((channel) => !emitterOccupies(near, channel, 0.03))!;
    expect(truthHopperIn(sources, 30, 88, 100, { freqMhz: onlyFar, toleranceMhz: 0.03 })).toBe('FAR');
    expect(truthHopperIn(sources, 30, 88, 100, { freqMhz: 29, toleranceMhz: 0.03 })).toBe('NEAR');
    // A band that holds none of a net's channels is not that net.
    expect(truthHopperIn(sources, 100, 105, 100)).toBeNull();
    // trackFromTag uses it for hopper tags only.
    const trace = new Float32Array(SPECTRUM_BIN_COUNT).fill(-120);
    const tagged = (hopping: boolean) => trackFromTag({ trace, tuning: TUNING, markerBin: 5, hopping, timeS: 100, sensorId: 'S1', sources: sources.slice(1) }, 'T1');
    expect(tagged(true).truthEmitterId).toBe('NEAR');
    expect(tagged(false).truthEmitterId).toBeNull(); // a plain tag on an empty bin is noise
  });

  it('knows where a track sits on a tuning and whether it shows on the trace', () => {
    const track = trackFromTag(tag(), 'T1');
    const range = trackBinRange(track, TUNING)!;
    const peakBin = frequencyToBin(TUNING, 56.875);
    expect(range.fromBin).toBeLessThanOrEqual(peakBin);
    expect(range.toBin).toBeGreaterThanOrEqual(peakBin);
    expect(trackBinRange(track, { ...TUNING, centerMhz: 350, spanMhz: 10 })).toBeNull();

    const { trace } = traceWithPeak(56.875);
    const median = traceMedianDbm(trace);
    expect(median).toBe(-110);
    const all: Array<[number, number]> = [[0, SPECTRUM_BIN_COUNT]];
    expect(isTrackActive(track, trace, TUNING, all, median)).toBe(true);
    expect(isTrackActive(track, new Float32Array(SPECTRUM_BIN_COUNT).fill(-110), TUNING, all, -110)).toBe(false);
    // not looked at this tick: no verdict
    expect(isTrackActive(track, trace, TUNING, [[0, 10]], median)).toBe(false);
    expect(Number.isNaN(traceMedianDbm(new Float32Array(16).fill(Number.NaN)))).toBe(true);
  });
});

describe('MissionState tracks', () => {
  it('numbers, selects, identifies, updates and removes tracks with events', () => {
    const state = new MissionState();
    const events: string[] = [];
    state.on('tracksChanged', (tracks) => events.push(`tracks:${tracks.length}`));
    state.on('trackSelectionChanged', (id) => events.push(`select:${id}`));

    const first = state.tagSignal(tag());
    const second = state.tagSignal(tag({ timeS: 130 }));
    expect([first.id, second.id]).toEqual(['T1', 'T2']);
    expect(state.selectedTrackId).toBe('T2');
    expect(events).toEqual(['tracks:1', 'select:T1', 'tracks:2', 'select:T2']);

    events.length = 0;
    expect(state.identifyTrack('T1', 'KESTREL-7')).toBe(true);
    expect(state.identifyTrack('T1', 'KESTREL-7')).toBe(false); // no change, no event
    expect(state.identifyTrack('T9', 'friendly')).toBe(false);
    expect(state.getTrack('T1')?.identity).toBe('KESTREL-7');
    expect(state.markTrackSeen('T1', 150)).toBe(true);
    expect(state.markTrackSeen('T1', 140)).toBe(false);
    expect(state.getTrack('T1')?.lastSeenS).toBe(150);
    expect(state.getTrack('T1')?.firstSeenS).toBe(100);
    expect(events).toEqual(['tracks:2', 'tracks:2']);

    expect(state.removeTrack('T2')).toBe(true);
    expect(state.selectedTrackId).toBeNull();
    expect(state.tagSignal(tag()).id).toBe('T3'); // numbers are not reused within a mission
    state.reset();
    expect(state.tracks.length).toBe(0);
    expect(state.tagSignal(tag()).id).toBe('T1');
  });

  it('offers the threat types of the cards plus friendly, neutral and unknown as identities', () => {
    const options = identityOptions([{ id: 'KESTREL-7' }, { id: 'MAGPIE-3' }] as never);
    expect(options.map((option) => option.value)).toEqual(['unknown', 'KESTREL-7', 'MAGPIE-3', 'friendly', 'neutral']);
  });
});
