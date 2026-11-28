import { describe, expect, it } from 'vitest';
import clutterJson from '../public/data/clutter.json';
import type { LinkResult } from '../src/data/types';
import { computeLink, noiseFloorDbm } from '../src/rf/linkBudget';
import { buildClutterEmitters, validateClutter } from '../src/sim/clutter';
import {
  DATALINK_BEHAVIOR,
  VOICE_NET_BEHAVIOR,
  buildHopSet,
  buildSchedule,
  chooseFrequencyMhz,
  hopChannelsDuring,
  isTransmittingAt,
  positionOnPath,
  transmitOverlapS,
} from '../src/sim/emitters';
import { LinkCache, MAX_TICKS_PER_ADVANCE, SimEngine } from '../src/sim/engine';
import { normal01, uniform01 } from '../src/sim/random';
import { externalNoiseFigureDb, systemNoiseFactor, systemNoiseFloorDbm } from '../src/spectrum/noise';
import { flatTerrain, specVegetationTable } from './helpers/syntheticTerrain';

describe('ITU-R P.372 external noise', () => {
  it('[spec] Fa at 59 MHz rural is about 18.2 dB', () => {
    expect(externalNoiseFigureDb(59, 'rural')).toBeCloseTo(18.15, 1);
    expect(externalNoiseFigureDb(59, 'quietRural')).toBeCloseTo(53.6 - 28.6 * Math.log10(59), 9);
    // the extrapolated lines are floored at 0 dB (kT0B), never negative
    expect(externalNoiseFigureDb(1300, 'rural')).toBe(0);
    expect(externalNoiseFigureDb(350, 'quietRural')).toBe(0);
    expect(externalNoiseFigureDb(200, 'rural')).toBeGreaterThan(0);
    expect(externalNoiseFigureDb(59, 'none')).toBe(-Infinity);
  });

  it('[spec] the system floor is never below the thermal floor and approaches the larger term', () => {
    for (const freqMhz of [30, 59, 150, 350, 1300, 3000]) {
      for (const environment of ['rural', 'quietRural'] as const) {
        for (const noiseFigureDb of [0, 6, 8]) {
          const floorDbm = systemNoiseFloorDbm(25_000, noiseFigureDb, freqMhz, environment);
          const receiverOnlyDbm = noiseFloorDbm(25_000, noiseFigureDb);
          const externalOnlyDbm = -174 + 10 * Math.log10(25_000) + externalNoiseFigureDb(freqMhz, environment);
          expect(floorDbm).toBeGreaterThanOrEqual(-174 + 10 * Math.log10(25_000) - 1e-9);
          expect(floorDbm).toBeGreaterThanOrEqual(receiverOnlyDbm - 1e-9);
          expect(floorDbm).toBeGreaterThanOrEqual(externalOnlyDbm - 1e-9);
          // never more than 3.01 dB above the larger of the two terms
          expect(floorDbm).toBeLessThanOrEqual(Math.max(receiverOnlyDbm, externalOnlyDbm) + 3.011);
        }
      }
    }
    // external noise dominates at VHF, the receiver at L band
    expect(systemNoiseFloorDbm(25_000, 8, 59, 'rural')).toBeCloseTo(-174 + 43.979 + 18.52, 1);
    expect(systemNoiseFloorDbm(2e6, 8, 1300, 'rural')).toBeCloseTo(noiseFloorDbm(2e6, 8), 1);
  });

  it('system noise factor is fa + fr - 1, and the bare receiver factor with no external noise', () => {
    expect(systemNoiseFactor(10, 10)).toBeCloseTo(19, 12);
    expect(systemNoiseFactor(-Infinity, 6)).toBeCloseTo(10 ** 0.6, 12);
    expect(systemNoiseFloorDbm(25_000, 8, 59, 'none')).toBe(noiseFloorDbm(25_000, 8));
  });

  it('computeLink raises its noise floor with an environment and leaves received power alone', () => {
    const terrain = flatTerrain(64, 64);
    const tx = { xM: 200, yM: 900, antennaHeightM: 30, antenna: { kind: 'omni' as const, gainDbi: 0 }, txPowerDbm: 37 };
    const rx = { xM: 1500, yM: 900, antennaHeightM: 30, antenna: { kind: 'omni' as const, gainDbi: 0 }, noiseFigureDb: 8, snrReqDb: 10 };
    const base = { bandwidthHz: 25_000, vegetation: specVegetationTable(), shadowingEnabled: false };
    const plain = computeLink(tx, rx, 59, terrain, base);
    const rural = computeLink(tx, rx, 59, terrain, { ...base, externalNoise: 'rural' });
    const none = computeLink(tx, rx, 59, terrain, { ...base, externalNoise: 'none' });
    expect(none).toEqual(plain);
    expect(plain.externalNoiseFaDb).toBeUndefined();
    expect(rural.prDbm).toBe(plain.prDbm);
    expect(rural.noiseDbm).toBeCloseTo(systemNoiseFloorDbm(25_000, 8, 59, 'rural'), 12);
    expect(rural.snrDb).toBeCloseTo(plain.snrDb - (rural.noiseDbm - plain.noiseDbm), 12);
    expect(rural.noiseDbm - plain.noiseDbm).toBeGreaterThan(10);
    expect(rural.externalNoiseFaDb).toBeCloseTo(18.15, 1);
  });
});

describe('seeded randomness', () => {
  it('is a pure function of its coordinates', () => {
    expect(uniform01(7, 1, 2, 3)).toBe(uniform01(7, 1, 2, 3));
    expect(uniform01(7, 1, 2, 3)).not.toBe(uniform01(7, 1, 2, 4));
    expect(uniform01(8, 1, 2, 3)).not.toBe(uniform01(7, 1, 2, 3));
  });

  it('uniform01 is uniform and normal01 is standard normal over many draws', () => {
    let sum = 0;
    let normalSum = 0;
    let normalSquares = 0;
    const count = 50_000;
    for (let i = 0; i < count; i += 1) {
      const u = uniform01(99, i);
      expect(u).toBeGreaterThanOrEqual(0);
      expect(u).toBeLessThan(1);
      sum += u;
      const z = normal01(99, i);
      normalSum += z;
      normalSquares += z * z;
    }
    expect(sum / count).toBeCloseTo(0.5, 2);
    expect(normalSum / count).toBeCloseTo(0, 1);
    expect(Math.sqrt(normalSquares / count)).toBeCloseTo(1, 1);
  });
});

describe('transmit schedules', () => {
  const MISSION_S = 1200;

  it('voice net: bursts of 2 to 10 s separated by gaps of 20 to 120 s', () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const schedule = buildSchedule(VOICE_NET_BEHAVIOR, MISSION_S, seed);
      expect(schedule.length % 2).toBe(0);
      expect(schedule.length).toBeGreaterThan(10);
      for (let i = 0; i < schedule.length; i += 2) {
        const lengthS = schedule[i + 1] - schedule[i];
        const clipped = schedule[i] === 0 || schedule[i + 1] === MISSION_S;
        expect(lengthS).toBeGreaterThan(0);
        expect(lengthS).toBeLessThanOrEqual(10);
        if (!clipped) expect(lengthS).toBeGreaterThanOrEqual(2);
        if (i >= 2) {
          const gapS = schedule[i] - schedule[i - 1];
          expect(gapS).toBeGreaterThanOrEqual(20);
          expect(gapS).toBeLessThanOrEqual(120);
        }
      }
    }
  });

  it('datalink: on the air nearly all the time, with 1 to 3 s gaps', () => {
    const schedule = buildSchedule(DATALINK_BEHAVIOR, MISSION_S, 11);
    expect(transmitOverlapS(schedule, 0, MISSION_S) / MISSION_S).toBeGreaterThan(0.95);
    for (let i = 2; i < schedule.length; i += 2) {
      const gapS = schedule[i] - schedule[i - 1];
      expect(gapS).toBeGreaterThanOrEqual(1);
      expect(gapS).toBeLessThanOrEqual(3);
    }
  });

  it('is deterministic per seed and differs between seeds', () => {
    expect(buildSchedule(VOICE_NET_BEHAVIOR, MISSION_S, 5)).toEqual(buildSchedule(VOICE_NET_BEHAVIOR, MISSION_S, 5));
    expect(buildSchedule(VOICE_NET_BEHAVIOR, MISSION_S, 5)).not.toEqual(buildSchedule(VOICE_NET_BEHAVIOR, MISSION_S, 6));
  });

  it('answers point and interval queries consistently', () => {
    const schedule = new Float64Array([10, 15, 40, 42]);
    expect(isTransmittingAt(schedule, 9.99)).toBe(false);
    expect(isTransmittingAt(schedule, 10)).toBe(true);
    expect(isTransmittingAt(schedule, 14.99)).toBe(true);
    expect(isTransmittingAt(schedule, 15)).toBe(false);
    expect(isTransmittingAt(schedule, 41)).toBe(true);
    expect(transmitOverlapS(schedule, 0, 100)).toBeCloseTo(7, 12);
    expect(transmitOverlapS(schedule, 12, 41)).toBeCloseTo(4, 12);
    expect(transmitOverlapS(schedule, 20, 30)).toBe(0);
    expect(buildSchedule({ kind: 'continuous' }, 60, 1)).toEqual(new Float64Array([0, 60]));
  });
});

describe('frequency hopping', () => {
  const hopSet = buildHopSet(42, 30, 88, 50, 0.025, 10);

  it('builds 50 distinct channels on the 25 kHz raster inside 30 to 88 MHz', () => {
    expect(hopSet.channelsMhz.length).toBe(50);
    const seen = new Set<number>();
    for (const channelMhz of hopSet.channelsMhz) {
      expect(channelMhz).toBeGreaterThan(30);
      expect(channelMhz).toBeLessThan(88);
      const rasterIndex = (channelMhz - 30) / 0.025 - 0.5;
      expect(Math.abs(rasterIndex - Math.round(rasterIndex))).toBeLessThan(1e-6);
      seen.add(Math.round(rasterIndex));
    }
    expect(seen.size).toBe(50);
    // scattered across the band, not bunched
    expect(hopSet.channelsMhz[49] - hopSet.channelsMhz[0]).toBeGreaterThan(40);
    expect(buildHopSet(42, 30, 88, 50, 0.025, 10).channelsMhz).toEqual(hopSet.channelsMhz);
    expect(buildHopSet(43, 30, 88, 50, 0.025, 10).channelsMhz).not.toEqual(hopSet.channelsMhz);
  });

  it('[spec] over one tick exactly tick / dwell channels are painted, all from the hop set', () => {
    for (let tick = 0; tick < 2000; tick += 1) {
      const channels = hopChannelsDuring(hopSet, tick * 50, (tick + 1) * 50);
      expect(channels.length).toBe(5);
      for (const index of channels) {
        expect(Number.isInteger(index)).toBe(true);
        expect(index).toBeGreaterThanOrEqual(0);
        expect(index).toBeLessThan(50);
      }
    }
  });

  it('visits every channel about equally often and is the same sequence every time', () => {
    const counts = new Array<number>(50).fill(0);
    for (const index of hopChannelsDuring(hopSet, 0, 100_000)) counts[index] += 1;
    expect(counts.reduce((a, b) => a + b, 0)).toBe(10_000);
    for (const count of counts) {
      expect(count).toBeGreaterThan(140);
      expect(count).toBeLessThan(260);
    }
    expect(hopChannelsDuring(hopSet, 500, 1000)).toEqual(hopChannelsDuring(hopSet, 500, 1000));
    // consecutive windows tile without overlap or loss
    const whole = hopChannelsDuring(hopSet, 0, 300);
    const parts = [...hopChannelsDuring(hopSet, 0, 130), ...hopChannelsDuring(hopSet, 130, 300)];
    expect(parts).toEqual(whole);
  });

  it('chooses a fixed frequency inside the band, signal bandwidth included', () => {
    for (let seed = 0; seed < 200; seed += 1) {
      const freqMhz = chooseFrequencyMhz(seed, 300, 400, 200_000, 0.025);
      expect(freqMhz - 0.1).toBeGreaterThanOrEqual(300 - 1e-9);
      expect(freqMhz + 0.1).toBeLessThanOrEqual(400 + 1e-9);
    }
    expect(chooseFrequencyMhz(3, 300, 400, 200_000, 0.025)).toBe(chooseFrequencyMhz(3, 300, 400, 200_000, 0.025));
    expect(chooseFrequencyMhz(3, 300, 400, 200_000, 0.025)).not.toBe(chooseFrequencyMhz(4, 300, 400, 200_000, 0.025));
  });
});

describe('movement along a path', () => {
  const square = {
    waypoints: [
      { xM: 0, yM: 0 },
      { xM: 1000, yM: 0 },
      { xM: 1000, yM: 1000 },
      { xM: 0, yM: 1000 },
    ],
    speedMps: 10,
    loop: true,
    startS: 0,
  };

  it('moves at constant speed and loops', () => {
    expect(positionOnPath(square, 0)).toEqual({ xM: 0, yM: 0 });
    expect(positionOnPath(square, 50)).toEqual({ xM: 500, yM: 0 });
    expect(positionOnPath(square, 150)).toEqual({ xM: 1000, yM: 500 });
    expect(positionOnPath(square, 350)).toEqual({ xM: 0, yM: 500 });
    expect(positionOnPath(square, 400 + 50)).toEqual({ xM: 500, yM: 0 });
  });

  it('stops at the last waypoint when it does not loop, and waits for its start time', () => {
    const oneWay = { ...square, loop: false, startS: 100 };
    expect(positionOnPath(oneWay, 50)).toEqual({ xM: 0, yM: 0 });
    expect(positionOnPath(oneWay, 150)).toEqual({ xM: 500, yM: 0 });
    expect(positionOnPath(oneWay, 10_000)).toEqual({ xM: 0, yM: 1000 });
  });
});

describe('clutter', () => {
  it('the shipped clutter.json is valid and covers the bands the spec asks for', () => {
    const clutter = validateClutter(clutterJson);
    const inBand = (minMhz: number, maxMhz: number) =>
      clutter.emitters.filter((emitter) => emitter.freqMhz >= minMhz && emitter.freqMhz <= maxMhz);
    expect(inBand(88, 108).length).toBeGreaterThanOrEqual(2);
    const friendlyVhf = inBand(30, 88).filter((emitter) => emitter.side === 'friendly');
    expect(friendlyVhf.length).toBeGreaterThanOrEqual(2);
    expect(friendlyVhf.length).toBeLessThanOrEqual(3);
    expect(inBand(300, 500).length).toBeGreaterThanOrEqual(2);
    expect(inBand(850, 950).some((emitter) => emitter.bandwidthHz >= 5e6)).toBe(true);
    for (const emitter of clutter.emitters) {
      expect(emitter.xM).toBeGreaterThanOrEqual(0);
      expect(emitter.xM).toBeLessThan(15_360);
      expect(emitter.yM).toBeGreaterThanOrEqual(0);
      expect(emitter.yM).toBeLessThan(15_360);
    }
  });

  it('rejects broken files with a message naming the field', () => {
    expect(() => validateClutter({ version: 2, emitters: [] })).toThrow(/version/);
    const good = validateClutter(clutterJson);
    const broken = { version: 1, emitters: [{ ...good.emitters[0], freqMhz: -1 }] };
    expect(() => validateClutter(broken)).toThrow(/emitters\[0\]\.freqMhz/);
    const duplicate = { version: 1, emitters: [good.emitters[0], good.emitters[0]] };
    expect(() => validateClutter(duplicate)).toThrow(/more than once/);
  });

  it('builds sim emitters with seeded schedules', () => {
    const clutter = validateClutter(clutterJson);
    const first = buildClutterEmitters(clutter.emitters, 7, 1200);
    const again = buildClutterEmitters(clutter.emitters, 7, 1200);
    const other = buildClutterEmitters(clutter.emitters, 8, 1200);
    expect(first.length).toBe(clutter.emitters.length);
    const bursty = first.findIndex((emitter) => emitter.schedule.length > 2);
    expect(bursty).toBeGreaterThanOrEqual(0);
    expect(first[bursty].schedule).toEqual(again[bursty].schedule);
    expect(first[bursty].schedule).not.toEqual(other[bursty].schedule);
    expect(first.every((emitter) => emitter.side !== 'enemy' && emitter.threatId === null)).toBe(true);
  });
});

describe('SimEngine', () => {
  it('advances in fixed 50 ms ticks at the chosen speed and stays paused at speed 0', () => {
    const engine = new SimEngine(60);
    const seen: number[] = [];
    engine.onTick((tickIndex) => seen.push(tickIndex));
    expect(engine.advance(1000)).toBe(0);
    engine.speed = 1;
    expect(engine.advance(120)).toBe(2);
    expect(engine.advance(30)).toBe(1); // 20 ms carried over + 30
    expect(engine.timeS).toBeCloseTo(0.15, 12);
    engine.speed = 4;
    expect(engine.advance(100)).toBe(8);
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    engine.speed = 0;
    expect(engine.paused).toBe(true);
    expect(engine.advance(500)).toBe(0);
  });

  it('caps the ticks of one advance call and drops the surplus', () => {
    const engine = new SimEngine(600);
    engine.speed = 1;
    expect(engine.advance(60_000)).toBe(MAX_TICKS_PER_ADVANCE);
    expect(engine.advance(50)).toBe(1);
  });

  it('stops at the mission length', () => {
    const engine = new SimEngine(1);
    engine.speed = 4;
    let ticks = 0;
    for (let i = 0; i < 100; i += 1) ticks += engine.advance(50);
    expect(ticks).toBe(20);
    expect(engine.finished).toBe(true);
    expect(engine.step()).toBe(false);
    engine.reset();
    expect(engine.tickIndex).toBe(0);
    expect(engine.paused).toBe(true);
  });
});

describe('LinkCache', () => {
  const link = (prDbm: number) => ({ prDbm }) as LinkResult;

  it('recomputes only when either end has changed', () => {
    const cache = new LinkCache();
    let computed = 0;
    const get = (rxVersion: number, txVersion: number) =>
      cache.get('T1', rxVersion, 'E1', txVersion, () => {
        computed += 1;
        return link(computed);
      });
    expect(get(0, 0).prDbm).toBe(1);
    expect(get(0, 0).prDbm).toBe(1);
    expect(get(1, 0).prDbm).toBe(2); // the team moved
    expect(get(1, 1).prDbm).toBe(3); // the emitter moved
    expect(get(1, 1).prDbm).toBe(3);
    expect(computed).toBe(3);
    expect(cache.hits).toBe(2);
    cache.forget('T1');
    expect(cache.size).toBe(0);
  });
});
