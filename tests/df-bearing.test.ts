import { describe, expect, it } from 'vitest';
import {
  DF_GATING_MARGIN_DB,
  DF_INTEGRATION_S,
  bearingSigmaDeg,
  densestHopWindowCenterMhz,
  dfOnAirFraction,
  siteBiasDeg,
  takeBearing,
} from '../src/df/bearing';
import type { BearingRequest } from '../src/df/bearing';
import { buildHopSet } from '../src/sim/emitters';
import type { SimEmitter } from '../src/sim/emitters';

const VECTOR = { sigmaMinDeg: 2, kDeg: 30, manual: false };
const SENTRY = { sigmaMinDeg: 8, kDeg: 60, manual: true };

function emitter(overrides: Partial<SimEmitter> = {}): SimEmitter {
  return {
    id: 'E1', label: 'E1', side: 'enemy', threatId: 'MAGPIE-3', signalType: 'datalink',
    xM: 5000, yM: 5000, antennaHeightM: 8, antennaGainDbi: 3, txPowerDbm: 43,
    bandwidthHz: 200_000, freqMhz: 350, hopSet: null, schedule: new Float64Array([0, 1200]), path: null,
    ...overrides,
  };
}

function request(overrides: Partial<BearingRequest> = {}): BearingRequest {
  return {
    missionSeed: 99, teamId: 'S1', trackId: 'T1', emitter: emitter(), df: VECTOR, snrReqDb: 8,
    centerMhz: 350, ibwMhz: 5, timeS: 100, tickIndex: 2000, originXM: 1000, originYM: 1000,
    trueBearingDeg: 135, antennaAzimuthDeg: 120, linkSnrDb: 30, losClear: true,
    ...overrides,
  };
}

describe('bearing error model', () => {
  it('[spec] sigma grows as the SNR drops and bottoms out at the kit minimum', () => {
    expect(bearingSigmaDeg(40, VECTOR)).toBe(2);
    expect(bearingSigmaDeg(20, VECTOR)).toBeCloseTo(3, 9); // 30 / sqrt(100)
    expect(bearingSigmaDeg(10, VECTOR)).toBeCloseTo(30 / Math.sqrt(10), 9);
    expect(bearingSigmaDeg(10, SENTRY)).toBeCloseTo(60 / Math.sqrt(10), 9);
    expect(bearingSigmaDeg(30, SENTRY)).toBe(8);
    let previous = 0;
    for (let snrDb = 40; snrDb >= 0; snrDb -= 2) {
      const sigma = bearingSigmaDeg(snrDb, VECTOR);
      expect(sigma).toBeGreaterThanOrEqual(previous);
      previous = sigma;
    }
  });

  it('[spec] site bias is fixed per pair and doubles on a non-LOS path', () => {
    const clear = siteBiasDeg(99, 'S1', 'E1', true);
    expect(siteBiasDeg(99, 'S1', 'E1', true)).toBe(clear);
    expect(siteBiasDeg(99, 'S1', 'E1', false)).toBeCloseTo(2 * clear, 12);
    expect(siteBiasDeg(99, 'S2', 'E1', true)).not.toBe(clear);
    expect(siteBiasDeg(100, 'S1', 'E1', true)).not.toBe(clear);
    // N(0, 3 deg) over many pairs
    let sum = 0;
    let squares = 0;
    for (let i = 0; i < 4000; i += 1) {
      const bias = siteBiasDeg(7, `S${i}`, 'E1', true);
      sum += bias;
      squares += bias * bias;
    }
    expect(sum / 4000).toBeCloseTo(0, 0);
    expect(Math.sqrt(squares / 4000)).toBeCloseTo(3, 0);
  });

  it('[spec] there is no bearing below the required SNR', () => {
    const weak = takeBearing(request({ linkSnrDb: 7.9 }));
    expect(weak).toEqual({ ok: false, reason: 'insufficient-signal', snrDb: 7.9 });
    expect(takeBearing(request({ linkSnrDb: 8 })).ok).toBe(true);
  });

  it('needs DF kit, the signal inside the IBW, and the emitter on the air', () => {
    expect(takeBearing(request({ df: null }))).toMatchObject({ ok: false, reason: 'no-df' });
    expect(takeBearing(request({ centerMhz: 360 }))).toMatchObject({ ok: false, reason: 'not-tuned' });
    const silent = emitter({ schedule: new Float64Array([0, 50]) });
    expect(takeBearing(request({ emitter: silent }))).toMatchObject({ ok: false, reason: 'no-signal' });
  });

  it('gates on the signal: a short burst gives a coarser bearing, not none', () => {
    // on the air for only a tenth of the window: 10 dB less energy
    const burst = emitter({ schedule: new Float64Array([99.95, 200]) });
    expect(dfOnAirFraction(burst, 350, 5, 100)).toBeCloseTo(0.05 / DF_INTEGRATION_S, 9);
    const full = takeBearing(request({ linkSnrDb: 17 }));
    const short = takeBearing(request({ emitter: burst, linkSnrDb: 17 }));
    if (!full.ok || !short.ok) throw new Error('expected two bearings');
    expect(short.lob.snrDb).toBeCloseTo(7, 9); // the energy SNR: 17 dB less 10 dB
    expect(full.lob.snrDb).toBeCloseTo(17, 9);
    expect(short.lob.sigmaDeg).toBeCloseTo(30 / Math.sqrt(10 ** 0.7), 9);
    expect(short.lob.sigmaDeg).toBeGreaterThan(full.lob.sigmaDeg);
    // The signal itself must still reach the kit's required SNR while it is there ...
    expect(takeBearing(request({ emitter: burst, linkSnrDb: 7.9 }))).toMatchObject({ ok: false, reason: 'insufficient-signal' });
    // ... and the energy may not fall more than the gating margin below it.
    expect(DF_GATING_MARGIN_DB).toBe(12);
    const blip = emitter({ schedule: new Float64Array([99.995, 200]) }); // 5 ms of the 500 ms window: -20 dB
    expect(takeBearing(request({ emitter: blip, linkSnrDb: 15.9 }))).toMatchObject({ ok: false, reason: 'insufficient-signal' });
    expect(takeBearing(request({ emitter: blip, linkSnrDb: 16.1 })).ok).toBe(true);
  });

  it('finds the window that catches the most channels of a hop set', () => {
    const channels = [30, 31, 50, 50.5, 51, 51.5, 52, 80];
    // A 5 MHz window with 25 kHz channels reaches 2.4875 MHz either side of its centre.
    const center = densestHopWindowCenterMhz(channels, 0.025, 5, 20, 1500)!;
    expect(channels.filter((channel) => Math.abs(channel - center) <= 2.4875 + 1e-9)).toEqual([50, 50.5, 51, 51.5, 52]);
    expect(center).toBeCloseTo(50 + 2.4875, 9);
    // The window stays inside the receiver's range.
    expect(densestHopWindowCenterMhz([30, 31], 0.025, 5, 29, 1500)).toBeCloseTo(32.4875, 9);
    expect(densestHopWindowCenterMhz([30, 31], 0.025, 5, 20, 31.5)).toBeCloseTo(29, 9);
    expect(densestHopWindowCenterMhz([], 0.025, 5, 20, 1500)).toBeNull();
    expect(densestHopWindowCenterMhz([200], 0.025, 5, 20, 100)).toBeNull(); // out of the receiver's range
    expect(densestHopWindowCenterMhz([50], 10, 5, 20, 1500)).toBeNull(); // a channel wider than the window
    // On a real hop set it never does worse than parking mid-band.
    for (let seed = 1; seed <= 20; seed += 1) {
      const hopSet = buildHopSet(seed, 30, 88, 50, 0.025, 10);
      const count = (at: number): number => Array.from(hopSet.channelsMhz).filter((channel) => Math.abs(channel - at) <= 2.4875 + 1e-9).length;
      const best = densestHopWindowCenterMhz(hopSet.channelsMhz, 0.025, 5, 20, 1500)!;
      expect(count(best)).toBeGreaterThanOrEqual(count(59));
      expect(count(best)).toBeGreaterThanOrEqual(5);
    }
  });

  it('measures the true bearing plus bias and noise; a manual set records the antenna azimuth', () => {
    const outcome = takeBearing(request());
    if (!outcome.ok) throw new Error('expected a bearing');
    const bias = siteBiasDeg(99, 'S1', 'E1', true);
    expect(outcome.lob.sigmaDeg).toBe(2);
    expect(outcome.lob.manual).toBe(false);
    expect(Math.abs(outcome.lob.bearingDeg - 135 - bias)).toBeLessThan(4 * 2);
    expect(takeBearing(request())).toEqual(outcome); // deterministic
    const later = takeBearing(request({ tickIndex: 2001 }));
    if (!later.ok) throw new Error('expected a bearing');
    expect(later.lob.bearingDeg).not.toBe(outcome.lob.bearingDeg); // fresh random error, same bias

    const manual = takeBearing(request({ df: SENTRY }));
    if (!manual.ok) throw new Error('expected a bearing');
    expect(manual.lob.manual).toBe(true);
    expect(manual.lob.sigmaDeg).toBe(8);
    expect(Math.abs(manual.lob.bearingDeg - 120 - bias)).toBeLessThan(4 * 8);

    // statistics of the random part over many ticks
    let sum = 0;
    let squares = 0;
    const count = 3000;
    for (let tick = 0; tick < count; tick += 1) {
      const sample = takeBearing(request({ tickIndex: tick, linkSnrDb: 20 }));
      if (!sample.ok) throw new Error('expected a bearing');
      const error = sample.lob.bearingDeg - 135 - bias;
      sum += error;
      squares += error * error;
    }
    expect(sum / count).toBeCloseTo(0, 0);
    expect(Math.sqrt(squares / count)).toBeCloseTo(3, 0);
  });

  it('counts only the hop dwells that land inside the IBW', () => {
    const hopSet = buildHopSet(4, 30, 88, 50, 0.025, 10);
    const hopper = emitter({ id: 'H', bandwidthHz: 25_000, freqMhz: 59, hopSet });
    const whole = dfOnAirFraction(hopper, 59, 60, 100);
    expect(whole).toBeCloseTo(1, 9);
    const narrow = dfOnAirFraction(hopper, 59, 5, 100);
    expect(narrow).toBeGreaterThanOrEqual(0);
    expect(narrow).toBeLessThan(0.5);
    // average over many windows: the share of channels inside the IBW
    const insideChannels = Array.from(hopSet.channelsMhz).filter((channelMhz) => Math.abs(channelMhz - 59) + 0.0125 <= 2.5).length;
    let sum = 0;
    for (let i = 1; i <= 400; i += 1) sum += dfOnAirFraction(hopper, 59, 5, i * 0.5);
    expect(sum / 400).toBeCloseTo(insideChannels / 50, 1);
    expect(takeBearing(request({ emitter: hopper, centerMhz: 200, ibwMhz: 5 }))).toMatchObject({ ok: false, reason: 'not-tuned' });
  });
});
