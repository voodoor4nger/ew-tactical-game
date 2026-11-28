import { describe, expect, it } from 'vitest';
import { fsplDb } from '../src/rf/fspl';

describe('fsplDb (ITU-R P.525 free-space loss)', () => {
  it('[spec] FSPL: 1 km at 100 MHz = 72.44 dB (+/- 0.01)', () => {
    expect(Math.abs(fsplDb(1, 100) - 72.44)).toBeLessThanOrEqual(0.01);
  });

  it('[spec] FSPL: 10 km at 1000 MHz = 112.44 dB', () => {
    expect(Math.abs(fsplDb(10, 1000) - 112.44)).toBeLessThanOrEqual(0.01);
  });

  it('is exactly 20 log10(d_km) + 20 log10(f_MHz) + 32.44', () => {
    expect(fsplDb(3.7, 412.5)).toBeCloseTo(20 * Math.log10(3.7) + 20 * Math.log10(412.5) + 32.44, 12);
    expect(fsplDb(1, 1)).toBeCloseTo(32.44, 12);
  });

  it('adds 6.02 dB per doubling of distance or frequency and 20 dB per decade', () => {
    const baseDb = fsplDb(2.5, 300);
    expect(fsplDb(5, 300) - baseDb).toBeCloseTo(20 * Math.log10(2), 9);
    expect(fsplDb(2.5, 600) - baseDb).toBeCloseTo(20 * Math.log10(2), 9);
    expect(fsplDb(25, 300) - baseDb).toBeCloseTo(20, 9);
  });

  it('matches the physical (4 pi d / lambda)^2 to within the rounding of the 32.44 constant', () => {
    const distM = 7300;
    const freqHz = 1.3e9;
    const exactDb = 20 * Math.log10((4 * Math.PI * distM * freqHz) / 299_792_458);
    expect(Math.abs(fsplDb(distM / 1000, freqHz / 1e6) - exactDb)).toBeLessThan(0.01);
  });

  it('does no clamping of its own', () => {
    // 1 m at 20 MHz is closer than lambda / (4 pi): the bare formula goes negative.
    expect(fsplDb(0.001, 20)).toBeCloseTo(-60 + 20 * Math.log10(20) + 32.44, 9);
    expect(fsplDb(0.001, 20)).toBeLessThan(0);
    expect(fsplDb(0, 100)).toBe(-Infinity);
  });
});
