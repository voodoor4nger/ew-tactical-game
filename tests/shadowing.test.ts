import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SHADOWING_SIGMA_DB, shadowingBandIndex, shadowingDb } from '../src/rf/shadowing';

describe('shadowingBandIndex (octave bands)', () => {
  it('is floor(log2(f_MHz))', () => {
    expect(shadowingBandIndex(30)).toBe(4);
    expect(shadowingBandIndex(60)).toBe(5);
    expect(shadowingBandIndex(88)).toBe(6);
    expect(shadowingBandIndex(300)).toBe(8);
    expect(shadowingBandIndex(400)).toBe(8);
    expect(shadowingBandIndex(1300)).toBe(10);
    expect(shadowingBandIndex(3000)).toBe(11);
    expect(shadowingBandIndex(0.3)).toBe(-2);
  });

  it('is exact at the octave edges', () => {
    for (let exponent = -4; exponent <= 20; exponent += 1) {
      const edgeMhz = 2 ** exponent;
      expect(shadowingBandIndex(edgeMhz)).toBe(exponent);
      expect(shadowingBandIndex(edgeMhz * (1 - 1e-12))).toBe(exponent - 1);
      expect(shadowingBandIndex(edgeMhz * (1 + 1e-12))).toBe(exponent);
      expect(shadowingBandIndex(edgeMhz * 1.999999)).toBe(exponent);
    }
  });

  it('never returns NaN for invalid frequencies', () => {
    expect(shadowingBandIndex(0)).toBe(0);
    expect(shadowingBandIndex(-5)).toBe(0);
    expect(shadowingBandIndex(Number.NaN)).toBe(0);
    expect(shadowingBandIndex(Infinity)).toBe(0);
  });

  it('keeps exact octave edges even if the engine\'s Math.log2 is slightly off', () => {
    const exactLog2 = Math.log2;
    for (const errorSign of [-1, 1]) {
      const spy = vi.spyOn(Math, 'log2').mockImplementation((x: number) => exactLog2(x) + errorSign * 1e-9);
      try {
        for (let exponent = 0; exponent <= 14; exponent += 1) {
          const edgeMhz = 2 ** exponent;
          expect(shadowingBandIndex(edgeMhz)).toBe(exponent);
          expect(shadowingBandIndex(edgeMhz * (1 - 1e-12))).toBe(exponent - 1);
          expect(shadowingBandIndex(edgeMhz * (1 + 1e-12))).toBe(exponent);
        }
        expect(shadowingBandIndex(350)).toBe(8);
      } finally {
        spy.mockRestore();
      }
    }
    expect(Math.log2(8)).toBe(3);
  });
});

describe('shadowingDb (deterministic log-normal shadowing)', () => {
  it('[spec] Shadowing is deterministic: same inputs give the same value', () => {
    const first = shadowingDb(120, 45, 300, 410, 350);
    for (let n = 0; n < 5; n += 1) {
      expect(shadowingDb(120, 45, 300, 410, 350)).toBe(first);
    }
    expect(Number.isFinite(first)).toBe(true);
  });

  it('[spec] Shadowing: a different cell gives a different value', () => {
    const base = shadowingDb(120, 45, 300, 410, 350);
    expect(shadowingDb(121, 45, 300, 410, 350)).not.toBe(base);
    expect(shadowingDb(120, 46, 300, 410, 350)).not.toBe(base);
    expect(shadowingDb(120, 45, 301, 410, 350)).not.toBe(base);
    expect(shadowingDb(120, 45, 300, 411, 350)).not.toBe(base);
    // swapping column and row of a cell is a different cell too
    expect(shadowingDb(45, 120, 300, 410, 350)).not.toBe(base);
  });

  it('gives distinct values to (nearly) all distinct links', () => {
    const seen = new Set<number>();
    for (let rxRow = 0; rxRow < 100; rxRow += 1) {
      for (let rxCol = 0; rxCol < 100; rxCol += 1) {
        seen.add(shadowingDb(256, 256, rxCol, rxRow, 60));
      }
    }
    expect(seen.size).toBeGreaterThan(9990);
  });

  it('is reciprocal: swapping the TX and RX cells gives the same value', () => {
    expect(shadowingDb(300, 410, 120, 45, 350)).toBe(shadowingDb(120, 45, 300, 410, 350));
    expect(shadowingDb(7, 9, 7, 3, 60)).toBe(shadowingDb(7, 3, 7, 9, 60));
    expect(shadowingDb(1, 5, 9, 5, 60)).toBe(shadowingDb(9, 5, 1, 5, 60));
    let state = 12345;
    const nextCell = (): number => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return state % 512;
    };
    for (let n = 0; n < 2000; n += 1) {
      const txCol = nextCell();
      const txRow = nextCell();
      const rxCol = nextCell();
      const rxRow = nextCell();
      expect(shadowingDb(rxCol, rxRow, txCol, txRow, 1300)).toBe(shadowingDb(txCol, txRow, rxCol, rxRow, 1300));
    }
  });

  it('depends on the frequency band but not on the frequency inside a band', () => {
    const uhf = shadowingDb(10, 20, 200, 310, 300); // band 8: 256 to 512 MHz
    expect(shadowingDb(10, 20, 200, 310, 400)).toBe(uhf);
    expect(shadowingDb(10, 20, 200, 310, 256)).toBe(uhf);
    expect(shadowingDb(10, 20, 200, 310, 511.9)).toBe(uhf);
    expect(shadowingDb(10, 20, 200, 310, 512)).not.toBe(uhf); // band 9
    expect(shadowingDb(10, 20, 200, 310, 60)).not.toBe(uhf); // band 5
    expect(shadowingDb(10, 20, 200, 310, 1300)).not.toBe(uhf); // band 10
  });

  it('scales linearly with sigma and defaults to 6 dB', () => {
    expect(DEFAULT_SHADOWING_SIGMA_DB).toBe(6);
    const byDefault = shadowingDb(33, 44, 55, 66, 350);
    expect(shadowingDb(33, 44, 55, 66, 350, 6)).toBe(byDefault);
    expect(shadowingDb(33, 44, 55, 66, 350, 12)).toBeCloseTo(2 * byDefault, 12);
    expect(shadowingDb(33, 44, 55, 66, 350, 1)).toBeCloseTo(byDefault / 6, 12);
    expect(Math.abs(shadowingDb(33, 44, 55, 66, 350, 0))).toBe(0);
  });

  it('is roughly N(0, 6 dB) over many cells', () => {
    // one sensor cell, emitter in every cell of a 300 x 300 block (90 000 links)
    const size = 300;
    const count = size * size;
    const values = new Float64Array(count);
    let sum = 0;
    for (let row = 0; row < size; row += 1) {
      for (let col = 0; col < size; col += 1) {
        const value = shadowingDb(col, row, 257, 131, 350);
        expect(Number.isFinite(value)).toBe(true);
        values[row * size + col] = value;
        sum += value;
      }
    }
    const mean = sum / count;
    let sumSquares = 0;
    let sumCubes = 0;
    let sumFourths = 0;
    let withinOneSigma = 0;
    let withinTwoSigma = 0;
    let beyondThreeSigma = 0;
    let positive = 0;
    let maxAbs = 0;
    for (let i = 0; i < count; i += 1) {
      const deviation = values[i] - mean;
      sumSquares += deviation * deviation;
      sumCubes += deviation ** 3;
      sumFourths += deviation ** 4;
      if (Math.abs(values[i]) < 6) withinOneSigma += 1;
      if (Math.abs(values[i]) < 12) withinTwoSigma += 1;
      if (Math.abs(values[i]) > 18) beyondThreeSigma += 1;
      if (values[i] > 0) positive += 1;
      if (Math.abs(values[i]) > maxAbs) maxAbs = Math.abs(values[i]);
    }
    const variance = sumSquares / count;
    const sigma = Math.sqrt(variance);
    const skewness = sumCubes / count / sigma ** 3;
    const kurtosis = sumFourths / count / variance ** 2;

    // tolerances are about 5 standard errors for 90 000 independent samples
    expect(Math.abs(mean)).toBeLessThan(0.1);
    expect(Math.abs(sigma - 6)).toBeLessThan(0.08);
    expect(Math.abs(skewness)).toBeLessThan(0.05);
    expect(Math.abs(kurtosis - 3)).toBeLessThan(0.1);
    expect(Math.abs(withinOneSigma / count - 0.6827)).toBeLessThan(0.01);
    expect(Math.abs(withinTwoSigma / count - 0.9545)).toBeLessThan(0.005);
    expect(Math.abs(positive / count - 0.5)).toBeLessThan(0.01);
    // the tails are there (z is not clamped): 0.27 % beyond 3 sigma (243 of 90 000 expected),
    // a few samples beyond 4 sigma, and nothing absurd
    expect(beyondThreeSigma).toBeGreaterThan(243 - 60);
    expect(beyondThreeSigma).toBeLessThan(243 + 60);
    expect(maxAbs).toBeGreaterThan(4 * 6);
    expect(maxAbs).toBeLessThan(7 * 6);
  });

  it('is independent between neighbouring cells and between bands', () => {
    // Correlation of the values AND of their squares (the latter catches deviates that
    // share a magnitude but not a sign, e.g. a hash that ignores one of its inputs).
    const size = 200;
    const pairs = size * size;
    const sums = { east: 0, south: 0, band: 0, eastSq: 0, southSq: 0, bandSq: 0 };
    let sumSquares = 0;
    let sumFourths = 0;
    for (let row = 0; row < size; row += 1) {
      for (let col = 0; col < size; col += 1) {
        const here = shadowingDb(col, row, 400, 400, 350);
        const east = shadowingDb(col + 1, row, 400, 400, 350);
        const south = shadowingDb(col, row + 1, 400, 400, 350);
        const otherBand = shadowingDb(col, row, 400, 400, 700);
        sums.east += here * east;
        sums.south += here * south;
        sums.band += here * otherBand;
        sums.eastSq += here * here * east * east;
        sums.southSq += here * here * south * south;
        sums.bandSq += here * here * otherBand * otherBand;
        sumSquares += here * here;
        sumFourths += here ** 4;
      }
    }
    const variance = sumSquares / pairs;
    const varianceOfSquares = sumFourths / pairs - variance * variance;
    // 40 000 pairs: the standard error of a correlation coefficient is 0.005
    expect(Math.abs(sums.east / pairs / variance)).toBeLessThan(0.025);
    expect(Math.abs(sums.south / pairs / variance)).toBeLessThan(0.025);
    expect(Math.abs(sums.band / pairs / variance)).toBeLessThan(0.025);
    expect(Math.abs((sums.eastSq / pairs - variance * variance) / varianceOfSquares)).toBeLessThan(0.03);
    expect(Math.abs((sums.southSq / pairs - variance * variance) / varianceOfSquares)).toBeLessThan(0.03);
    expect(Math.abs((sums.bandSq / pairs - variance * variance) / varianceOfSquares)).toBeLessThan(0.03);
  });

  it('has the same statistics when the sensor (RX) cell is the one that moves', () => {
    let sum = 0;
    let sumSquares = 0;
    const count = 200 * 200;
    for (let row = 0; row < 200; row += 1) {
      for (let col = 0; col < 200; col += 1) {
        const value = shadowingDb(17, 480, col + 100, row + 100, 60);
        sum += value;
        sumSquares += value * value;
      }
    }
    const mean = sum / count;
    expect(Math.abs(mean)).toBeLessThan(0.15);
    expect(Math.abs(Math.sqrt(sumSquares / count - mean * mean) - 6)).toBeLessThan(0.12);
  });
});
