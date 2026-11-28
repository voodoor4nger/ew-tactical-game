import { describe, expect, it } from 'vitest';
import threatsJson from '../public/data/threats.json';
import type { Emitter, ThreatType } from '../src/data/types';
import { formatMissionClock } from '../src/game/timeControls';
import { isTransmittingAt } from '../src/sim/emitters';
import { buildMissionEmitters, defaultScenarioSeed } from '../src/sim/mission';
import { autoRefLevelDbm, levelToLutIndex, nearestPeakBin, peakWidthBins } from '../src/spectrum/waterfall';

describe('display helpers', () => {
  it('maps levels to the colour table across the display range', () => {
    expect(levelToLutIndex(-40, -40)).toBe(255);
    expect(levelToLutIndex(-130, -40)).toBe(0);
    expect(levelToLutIndex(-200, -40)).toBe(0);
    expect(levelToLutIndex(-85, -40)).toBe(128);
    expect(levelToLutIndex(Number.NaN, -40)).toBe(0);
  });

  it('finds the peak near a click and estimates its width', () => {
    const trace = new Float32Array(64).fill(-110);
    trace.set([-80, -60, -61, -62, -90], 20);
    expect(nearestPeakBin(trace, 24, 6)).toBe(21);
    expect(nearestPeakBin(trace, 40, 3)).toBe(37); // flat noise: first of the equal bins in reach
    expect(peakWidthBins(trace, 21, 3)).toBe(3);
    expect(autoRefLevelDbm(trace, -40)).toBe(-50);
    expect(autoRefLevelDbm(new Float32Array(8).fill(Number.NaN), -40)).toBe(-40);
  });

  it('formats the mission clock', () => {
    expect(formatMissionClock(0)).toBe('00:00');
    expect(formatMissionClock(65.9)).toBe('01:05');
    expect(formatMissionClock(1200)).toBe('20:00');
  });
});

describe('mission emitters', () => {
  const threats = threatsJson as unknown as ThreatType[];
  const scenarioEmitters: Emitter[] = [
    { id: 'E1', threatId: 'KESTREL-7', label: 'K1', xM: 1000, yM: 1000, freqMhz: 59 },
    { id: 'E2', threatId: 'MAGPIE-3', label: 'M2', xM: 2000, yM: 2000, freqMhz: 350 },
    { id: 'E3', threatId: 'HERON-12', label: 'H3', xM: 3000, yM: 3000, freqMhz: 1300 },
    { id: 'E4', threatId: 'KESTREL-7', label: 'K4', xM: 4000, yM: 4000, freqMhz: 59 },
  ];
  const build = (seed: number) => buildMissionEmitters(scenarioEmitters, threats, [], seed, 1200);

  it('gives each threat type its behaviour and a frequency inside its band', () => {
    const [voice, datalink, drone, voice2] = build(defaultScenarioSeed(1337));
    expect(voice.hopSet?.channelsMhz.length).toBe(50);
    expect(voice.hopSet?.dwellMs).toBe(10);
    expect(voice.schedule.length / 2).toBeGreaterThan(5);
    expect(datalink.hopSet).toBeNull();
    expect(datalink.freqMhz - 0.1).toBeGreaterThanOrEqual(300);
    expect(datalink.freqMhz + 0.1).toBeLessThanOrEqual(400);
    expect(isTransmittingAt(datalink.schedule, 0)).toBe(true);
    expect(drone.schedule).toEqual(new Float64Array([0, 1200]));
    expect(drone.freqMhz).toBeGreaterThanOrEqual(1201);
    expect(drone.freqMhz).toBeLessThanOrEqual(1399);
    // two nets of the same type do not share hop sets or schedules
    expect(voice2.hopSet?.channelsMhz).not.toEqual(voice.hopSet?.channelsMhz);
    expect(voice2.schedule).not.toEqual(voice.schedule);
  });

  it('is the same mission for the same seed and a different one for another', () => {
    const a = build(11);
    const b = build(11);
    const c = build(12);
    expect(a.map((emitter) => emitter.freqMhz)).toEqual(b.map((emitter) => emitter.freqMhz));
    expect(a[0].schedule).toEqual(b[0].schedule);
    expect(a[1].freqMhz).not.toBe(c[1].freqMhz);
    expect(() => buildMissionEmitters([{ ...scenarioEmitters[0], threatId: 'NOPE' }], threats, [], 1, 60)).toThrow(/unknown threat/);
  });
});
