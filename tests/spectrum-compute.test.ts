import { describe, expect, it } from 'vitest';
import { buildHopSet, hopChannelsDuring } from '../src/sim/emitters';
import type { SimEmitter } from '../src/sim/emitters';
import { uniform01 } from '../src/sim/random';
import {
  binFrequencyMhz,
  computeSpectrumTick,
  frequencyToBin,
  noiseFluctuation,
} from '../src/spectrum/computeSpectrum';
import type { SpectrumSource } from '../src/spectrum/computeSpectrum';
import { systemNoiseFloorDbm } from '../src/spectrum/noise';
import {
  SPECTRUM_BIN_COUNT,
  clampTuning,
  sweepInterceptProbability,
  sweepPlan,
  sweepSegmentAt,
} from '../src/spectrum/receiver';
import type { ReceiverSpec, ReceiverTuning } from '../src/spectrum/receiver';

const RECEIVER: ReceiverSpec = {
  id: 'TEST-RX',
  freqMinMhz: 20,
  freqMaxMhz: 3000,
  ibwMhz: 10,
  rbwOptionsHz: [1000, 10_000, 25_000, 100_000, 1_000_000],
  noiseFigureDb: 8,
  snrReqDb: 10,
  maxSweepRateMhzPerS: 20,
  df: 'none',
  antenna: { kind: 'omni', gainDbi: 0 },
};

const tuning = (centerMhz: number, spanMhz: number, rbwHz: number, sweepStartMs = 0): ReceiverTuning =>
  clampTuning(RECEIVER, { centerMhz, spanMhz, rbwHz, sweepStartMs, sweepRateFactor: 1 });

function emitter(overrides: Partial<SimEmitter>): SimEmitter {
  return {
    id: 'E',
    label: 'E',
    side: 'enemy',
    threatId: null,
    signalType: 'test',
    xM: 0,
    yM: 0,
    antennaHeightM: 2,
    antennaGainDbi: 0,
    txPowerDbm: 37,
    bandwidthHz: 25_000,
    freqMhz: 300,
    hopSet: null,
    schedule: new Float64Array([0, 1e6]),
    path: null,
    ...overrides,
  };
}

function runTick(
  t: ReceiverTuning,
  sources: SpectrumSource[],
  tickIndex: number,
  out = new Float32Array(SPECTRUM_BIN_COUNT).fill(Number.NaN),
  receiver: ReceiverSpec = RECEIVER,
) {
  const result = computeSpectrumTick(
    { receiver, tuning: t, externalNoise: 'none', sources, tickStartMs: tickIndex * 50, tickMs: 50, noiseSeed: 77 },
    out,
  );
  return { out, result };
}

describe('spectrum of one tick', () => {
  it('[spec] a signal narrower than the RBW shows its full received power in its bin', () => {
    const t = tuning(300, 5, 100_000); // bins 4.9 kHz, RBW 100 kHz, signal 25 kHz
    const { out } = runTick(t, [{ emitter: emitter({ freqMhz: 300 }), prDbm: -60 }], 3);
    const bin = frequencyToBin(t, 300);
    expect(out[bin]).toBeCloseTo(-60, 1); // noise floor is about -116 dBm: negligible
  });

  it('[spec] a signal ten times wider than the RBW shows Pr - 10 dB per bin', () => {
    const t = tuning(300, 5, 100_000);
    const wide = emitter({ freqMhz: 300, bandwidthHz: 1_000_000 });
    const { out } = runTick(t, [{ emitter: wide, prDbm: -60 }], 3);
    for (const freqMhz of [299.6, 299.9, 300, 300.2, 300.45]) {
      expect(out[frequencyToBin(t, freqMhz)]).toBeCloseTo(-70, 1);
    }
    // outside the signal (beyond half the RBW from its edge) only noise is left
    expect(out[frequencyToBin(t, 301)]).toBeLessThan(-100);
    expect(out[frequencyToBin(t, 299)]).toBeLessThan(-100);
  });

  it('[spec] noise-only bins average to the noise floor within 1 dB over many ticks', () => {
    const t = tuning(300, 5, 25_000);
    const floorDbm = systemNoiseFloorDbm(25_000, 8, 300, 'none');
    const out = new Float32Array(SPECTRUM_BIN_COUNT);
    let sumDb = 0;
    let sumMw = 0;
    let count = 0;
    for (let tick = 0; tick < 400; tick += 1) {
      runTick(t, [], tick, out);
      for (let bin = 0; bin < SPECTRUM_BIN_COUNT; bin += 64) {
        sumDb += out[bin];
        sumMw += 10 ** (out[bin] / 10);
        count += 1;
      }
    }
    expect(Math.abs(sumDb / count - floorDbm)).toBeLessThan(1);
    expect(10 * Math.log10(sumMw / count)).toBeCloseTo(floorDbm, 1);
    // and it really fluctuates
    expect(noiseFluctuation(77, 1, 5)).not.toBe(noiseFluctuation(77, 2, 5));
  });

  it('adds signal and noise powers in linear units and scales a partial transmission by its time on air', () => {
    const t = tuning(300, 5, 25_000);
    const bin = frequencyToBin(t, 300);
    const halfTick = emitter({ schedule: new Float64Array([0.175, 10]) }); // on for the second half of tick 3
    const { out } = runTick(t, [{ emitter: halfTick, prDbm: -60 }], 3);
    expect(out[bin]).toBeCloseTo(-63.01, 1);
    const two = runTick(t, [{ emitter: emitter({}), prDbm: -60 }, { emitter: emitter({ id: 'F' }), prDbm: -60 }], 3);
    expect(two.out[bin]).toBeCloseTo(-56.99, 1);
    const silent = runTick(t, [{ emitter: emitter({ schedule: new Float64Array([10, 20]) }), prDbm: -60 }], 3);
    expect(silent.out[bin]).toBeLessThan(-100);
  });

  it('[spec] a hopper paints exactly tick / dwell channels per tick, all from its hop set', () => {
    const hopSet = buildHopSet(5, 30, 88, 50, 0.025, 10);
    const hopper = emitter({ freqMhz: 59, hopSet });
    // A receiver whose IBW covers the whole band, so nothing is lost to the sweep.
    const wideReceiver: ReceiverSpec = { ...RECEIVER, ibwMhz: 60 };
    const t = clampTuning(wideReceiver, { centerMhz: 59, spanMhz: 58, rbwHz: 25_000, sweepStartMs: 0, sweepRateFactor: 1 });
    const halfReachMhz = 0.0125 + Math.max(0.025, 58 / SPECTRUM_BIN_COUNT) / 2; // half signal + half bin window
    for (let tick = 0; tick < 300; tick += 1) {
      const visited = hopChannelsDuring(hopSet, tick * 50, (tick + 1) * 50);
      expect(visited.length).toBe(5); // tick / dwell
      const { out } = runTick(t, [{ emitter: hopper, prDbm: -60 }], tick, undefined, wideReceiver);
      for (let bin = 0; bin < SPECTRUM_BIN_COUNT; bin += 1) {
        const centreMhz = binFrequencyMhz(t, bin);
        let nearestMhz = Infinity;
        for (const index of visited) {
          nearestMhz = Math.min(nearestMhz, Math.abs(hopSet.channelsMhz[index] - centreMhz));
        }
        if (Math.abs(nearestMhz - halfReachMhz) < 1e-6) continue; // exactly on the edge of a window
        // lit exactly where a visited channel reaches the bin, and nowhere else
        expect(out[bin] > -90).toBe(nearestMhz < halfReachMhz);
        if (out[bin] > -90) expect(out[bin]).toBeLessThanOrEqual(-60 + 0.1);
      }
    }
    // a single dwell shows Pr - 7 dB (10 ms of a 50 ms tick)
    const { out } = runTick(t, [{ emitter: hopper, prDbm: -60 }], 0, undefined, wideReceiver);
    const levels = Array.from(out).filter((level) => level > -90);
    expect(Math.min(...levels)).toBeCloseTo(-66.99, 1);
  });
});

describe('sweeping a span wider than the IBW', () => {
  it('covers the span in IBW-wide segments and writes only the segment it is on', () => {
    const t = tuning(350, 100, 100_000);
    const plan = sweepPlan(RECEIVER, t);
    expect(plan.segmentCount).toBe(10);
    expect(plan.dwellMs).toBe(500);
    expect(plan.periodMs).toBe(5000);
    expect(sweepSegmentAt(plan, 0, 0)).toBe(0);
    expect(sweepSegmentAt(plan, 0, 499)).toBe(0);
    expect(sweepSegmentAt(plan, 0, 500)).toBe(1);
    expect(sweepSegmentAt(plan, 0, 5000)).toBe(0);
    const { out, result } = runTick(t, [], 12); // 600 ms: segment 1
    expect(result.liveBinRanges.length).toBe(1);
    const [from, to] = result.liveBinRanges[0];
    expect(to - from).toBeGreaterThanOrEqual(102);
    expect(to - from).toBeLessThanOrEqual(103);
    for (let bin = 0; bin < SPECTRUM_BIN_COUNT; bin += 1) {
      expect(Number.isNaN(out[bin])).toBe(bin < from || bin >= to);
    }
    // no sweep when the span fits the IBW
    expect(sweepPlan(RECEIVER, tuning(350, 10, 100_000)).segmentCount).toBe(1);
    expect(runTick(tuning(350, 10, 100_000), [], 0).result.liveBinRanges).toEqual([[0, SPECTRUM_BIN_COUNT]]);
  });

  it('[spec] a 2 s burst against a sweep over 10 x IBW is caught at the analytic rate', () => {
    const t = tuning(350, 100, 100_000);
    const plan = sweepPlan(RECEIVER, t);
    const expected = sweepInterceptProbability(plan, 2000);
    expect(expected).toBeCloseTo(0.5, 12);

    const signalMhz = 337; // in segment 3 of 10
    const bin = frequencyToBin(t, signalMhz);
    const out = new Float32Array(SPECTRUM_BIN_COUNT);
    const trials = 1000;
    let hits = 0;
    for (let trial = 0; trial < trials; trial += 1) {
      // burst start uniform over one sweep period, well after the sweep started
      const startS = 20 + 5 * uniform01(2024, trial);
      const burst = emitter({ freqMhz: signalMhz, schedule: new Float64Array([startS, startS + 2]) });
      const firstTick = Math.floor((startS * 1000) / 50);
      const lastTick = Math.ceil(((startS + 2) * 1000) / 50);
      let caught = false;
      for (let tick = firstTick; tick <= lastTick && !caught; tick += 1) {
        out.fill(-200);
        runTick(t, [{ emitter: burst, prDbm: -60 }], tick, out);
        if (out[bin] > -90) caught = true;
      }
      if (caught) hits += 1;
    }
    const hitRate = hits / trials;
    expect(hitRate).toBeGreaterThan(0.05);
    expect(hitRate).toBeLessThan(0.95);
    expect(Math.abs(hitRate - expected)).toBeLessThan(0.05);
  });
});

describe('tuning helpers', () => {
  it('clamps the tuning to the receiver and maps bins to frequencies and back', () => {
    const clamped = clampTuning(RECEIVER, { centerMhz: 10, spanMhz: 100, rbwHz: 30_000, sweepStartMs: 0, sweepRateFactor: 2 });
    expect(clamped.centerMhz).toBe(70);
    expect(clamped.rbwHz).toBe(25_000);
    expect(clamped.sweepRateFactor).toBe(1);
    expect(clampTuning(RECEIVER, { ...clamped, spanMhz: 99_999 }).spanMhz).toBe(2980);
    const t = tuning(300, 10, 25_000);
    expect(binFrequencyMhz(t, 0)).toBeCloseTo(295 + 10 / 2048, 9);
    for (const bin of [0, 17, 511, 1023]) expect(frequencyToBin(t, binFrequencyMhz(t, bin))).toBe(bin);
  });
});
