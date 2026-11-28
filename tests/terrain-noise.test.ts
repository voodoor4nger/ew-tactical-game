import { describe, expect, it } from 'vitest';
import { createSimplex2D, fbm2D } from '../src/terrain/noise';
import { hashUint32, mulberry32, parseSeed } from '../src/terrain/rng';

const UINT32_MAX = 4294967295;

function isUint32(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= UINT32_MAX;
}

function popCount(value: number): number {
  let bits = 0;
  for (let rest = value >>> 0; rest !== 0; rest >>>= 1) bits += rest & 1;
  return bits;
}

describe('mulberry32', () => {
  it('reproduces the reference sequence for seed 1', () => {
    const random = mulberry32(1);
    expect(random()).toBe(0.6270739405881613);
    expect(random()).toBe(0.002735721180215478);
    expect(random()).toBe(0.5274470399599522);
  });

  it('gives the same stream for the same seed and a different one for another seed', () => {
    const a = mulberry32(1337);
    const b = mulberry32(1337);
    const c = mulberry32(1338);
    let differing = 0;
    let mismatches = 0;
    for (let i = 0; i < 1000; i += 1) {
      const valueA = a();
      if (b() !== valueA) mismatches += 1;
      if (c() !== valueA) differing += 1;
    }
    expect(mismatches).toBe(0);
    expect(differing).toBeGreaterThan(990);
  });

  it('is uniform in [0, 1)', () => {
    const random = mulberry32(2024);
    const sampleCount = 100000;
    const bins = new Array<number>(10).fill(0);
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < sampleCount; i += 1) {
      const value = random();
      if (value < min) min = value;
      if (value > max) max = value;
      sum += value;
      bins[Math.min(9, Math.max(0, Math.floor(value * 10)))] += 1;
    }
    expect(min).toBeGreaterThanOrEqual(0);
    expect(max).toBeLessThan(1);
    expect(sum / sampleCount).toBeCloseTo(0.5, 2);
    for (const count of bins) {
      expect(count).toBeGreaterThan(0.09 * sampleCount);
      expect(count).toBeLessThan(0.11 * sampleCount);
    }
  });

  it('treats the seed as an unsigned 32-bit integer', () => {
    expect(mulberry32(-1)()).toBe(mulberry32(UINT32_MAX)());
    expect(mulberry32(UINT32_MAX + 1)()).toBe(mulberry32(0)());
  });
});

describe('hashUint32', () => {
  it('returns unsigned 32-bit integers, deterministically', () => {
    for (const input of [0, 1, 2, 1337, -1, UINT32_MAX, 123456789, 2 ** 31]) {
      const hash = hashUint32(input);
      expect(isUint32(hash)).toBe(true);
      expect(hashUint32(input)).toBe(hash);
    }
  });

  it('does not map zero to zero and reads its input modulo 2^32', () => {
    expect(hashUint32(0)).not.toBe(0);
    expect(hashUint32(-1)).toBe(hashUint32(UINT32_MAX));
    expect(hashUint32(UINT32_MAX + 1 + 77)).toBe(hashUint32(77));
    expect(hashUint32(Number.NaN)).toBe(hashUint32(0));
    expect(hashUint32(12.9)).toBe(hashUint32(12));
  });

  it('has no collisions over a run of consecutive inputs', () => {
    const seen = new Set<number>();
    for (let input = 0; input < 50000; input += 1) seen.add(hashUint32(input));
    expect(seen.size).toBe(50000);
  });

  it('avalanches: one flipped input bit flips about half of the output bits', () => {
    let flippedBits = 0;
    let trials = 0;
    let fewestFlipped = 32;
    for (let input = 0; input < 2000; input += 1) {
      const base = hashUint32(input * 2654435761);
      for (let bit = 0; bit < 32; bit += 1) {
        const flipped = popCount(base ^ hashUint32((input * 2654435761) ^ (1 << bit)));
        flippedBits += flipped;
        if (flipped < fewestFlipped) fewestFlipped = flipped;
        trials += 1;
      }
    }
    expect(flippedBits / trials).toBeGreaterThan(15);
    expect(flippedBits / trials).toBeLessThan(17);
    expect(fewestFlipped).toBeGreaterThan(2);
  });

  it('spreads consecutive integers evenly over the output range', () => {
    const bins = new Array<number>(16).fill(0);
    const sampleCount = 64000;
    for (let input = 0; input < sampleCount; input += 1) bins[hashUint32(input) >>> 28] += 1;
    for (const count of bins) {
      expect(count).toBeGreaterThan(0.9 * (sampleCount / 16));
      expect(count).toBeLessThan(1.1 * (sampleCount / 16));
    }
  });
});

describe('parseSeed', () => {
  it('gives 0 for empty or blank text', () => {
    expect(parseSeed('')).toBe(0);
    expect(parseSeed('   ')).toBe(0);
    expect(parseSeed('\t\n')).toBe(0);
  });

  it('uses decimal integer strings as they are', () => {
    expect(parseSeed('1337')).toBe(1337);
    expect(parseSeed('0')).toBe(0);
    expect(parseSeed('  42 ')).toBe(42);
    expect(parseSeed('007')).toBe(7);
    expect(parseSeed('+7')).toBe(7);
    expect(parseSeed('4294967295')).toBe(UINT32_MAX);
  });

  it('reduces integers modulo 2^32', () => {
    expect(parseSeed('4294967296')).toBe(0);
    expect(parseSeed('4294967297')).toBe(1);
    expect(parseSeed('-1')).toBe(UINT32_MAX);
    expect(parseSeed('-4294967296')).toBe(0);
    expect(parseSeed('-0')).toBe(0);
    // Far beyond the exact-integer range of a double.
    const digits = '123456789012345678901234567890';
    expect(parseSeed(digits)).toBe(Number(BigInt(digits) % 4294967296n));
    expect(parseSeed(`-${digits}`)).toBe(Number((4294967296n - (BigInt(digits) % 4294967296n)) % 4294967296n));
  });

  it('hashes any other text with FNV-1a (published 32-bit test vectors)', () => {
    expect(parseSeed('a')).toBe(0xe40c292c);
    expect(parseSeed('foobar')).toBe(0xbf9cf968);
  });

  it('hashes non-integer numbers and mixed text instead of parsing them', () => {
    for (const text of ['12.5', '1e3', '0x10', '12abc', '1 2', '--5', '+']) {
      const seed = parseSeed(text);
      expect(isUint32(seed)).toBe(true);
      expect(seed).not.toBe(Number.parseInt(text, 10));
    }
    expect(parseSeed('1e3')).not.toBe(1000);
    expect(parseSeed('0x10')).not.toBe(16);
  });

  it('is deterministic, case-sensitive and ignores surrounding whitespace', () => {
    expect(parseSeed('ridge')).toBe(parseSeed('ridge'));
    expect(parseSeed('  ridge\n')).toBe(parseSeed('ridge'));
    expect(parseSeed('ridge')).not.toBe(parseSeed('Ridge'));
    expect(parseSeed('ridge')).not.toBe(parseSeed('valley'));
  });

  it('always returns an unsigned 32-bit integer, also for non-ASCII text', () => {
    const texts = ['Höhenzug', 'долина', '山', 'ridge \u{1F5FB}', 'a\u0000b'];
    const seeds = texts.map(parseSeed);
    for (const seed of seeds) expect(isUint32(seed)).toBe(true);
    expect(new Set(seeds).size).toBe(texts.length);
    // "é" is the two UTF-8 bytes C3 A9.
    let expected = 0x811c9dc5;
    for (const byte of [0xc3, 0xa9]) expected = Math.imul(expected ^ byte, 0x01000193);
    expect(parseSeed('é')).toBe(expected >>> 0);
  });
});

describe('createSimplex2D', () => {
  it('stays inside [-1, 1] and uses most of that range', () => {
    const noise = createSimplex2D(7);
    const random = mulberry32(99);
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    const sampleCount = 200000;
    for (let i = 0; i < sampleCount; i += 1) {
      const value = noise(random() * 200 - 100, random() * 200 - 100);
      if (value < min) min = value;
      if (value > max) max = value;
      sum += value;
    }
    expect(min).toBeGreaterThanOrEqual(-1);
    expect(max).toBeLessThanOrEqual(1);
    expect(min).toBeLessThan(-0.85);
    expect(max).toBeGreaterThan(0.85);
    expect(Math.abs(sum / sampleCount)).toBeLessThan(0.02);
  });

  it('is deterministic for a seed', () => {
    const a = createSimplex2D(1337);
    const b = createSimplex2D(1337);
    const random = mulberry32(5);
    let mismatches = 0;
    for (let i = 0; i < 2000; i += 1) {
      const x = random() * 80 - 40;
      const y = random() * 80 - 40;
      const value = a(x, y);
      if (b(x, y) !== value || a(x, y) !== value) mismatches += 1;
    }
    expect(mismatches).toBe(0);
  });

  it('gives an unrelated field for another seed', () => {
    const a = createSimplex2D(1);
    const b = createSimplex2D(2);
    const random = mulberry32(8);
    const sampleCount = 20000;
    let sumA = 0;
    let sumB = 0;
    let sumAA = 0;
    let sumBB = 0;
    let sumAB = 0;
    let equal = 0;
    for (let i = 0; i < sampleCount; i += 1) {
      const x = random() * 100;
      const y = random() * 100;
      const valueA = a(x, y);
      const valueB = b(x, y);
      if (valueA === valueB) equal += 1;
      sumA += valueA;
      sumB += valueB;
      sumAA += valueA * valueA;
      sumBB += valueB * valueB;
      sumAB += valueA * valueB;
    }
    const covariance = sumAB / sampleCount - (sumA / sampleCount) * (sumB / sampleCount);
    const varianceA = sumAA / sampleCount - (sumA / sampleCount) ** 2;
    const varianceB = sumBB / sampleCount - (sumB / sampleCount) ** 2;
    // With 16 gradient directions two fields agree exactly wherever all contributing lattice
    // corners happen to draw the same direction: a fraction of a percent of all points.
    expect(equal).toBeLessThan(sampleCount * 0.02);
    expect(Math.abs(covariance / Math.sqrt(varianceA * varianceB))).toBeLessThan(0.1);
  });

  it('is zero on the lattice origin and finite for negative and large coordinates', () => {
    const noise = createSimplex2D(3);
    expect(noise(0, 0)).toBe(0);
    for (const [x, y] of [
      [-0.3, -0.7],
      [-1234.5, 987.25],
      [5000.125, -4000.75],
      [1e-12, -1e-12],
    ]) {
      const value = noise(x, y);
      expect(Number.isFinite(value)).toBe(true);
      expect(Math.abs(value)).toBeLessThanOrEqual(1);
    }
  });

  it('is continuous: small steps give small changes, also across lattice cells', () => {
    const noise = createSimplex2D(11);
    const stepSize = 1e-3;
    // Straight walks in several directions, each crossing dozens of simplex cells.
    let largestChange = 0;
    for (const angleDeg of [0, 17, 45, 90, 133, 60, 30]) {
      const directionX = Math.cos((angleDeg * Math.PI) / 180);
      const directionY = Math.sin((angleDeg * Math.PI) / 180);
      let previous = noise(-9.37, 4.21);
      for (let step = 1; step <= 20000; step += 1) {
        const value = noise(-9.37 + directionX * step * stepSize, 4.21 + directionY * step * stepSize);
        largestChange = Math.max(largestChange, Math.abs(value - previous));
        previous = value;
      }
    }
    // The gradient of this noise never exceeds about 7.5 per unit; a jump would be far larger.
    expect(largestChange).toBeLessThan(10 * stepSize);
    expect(largestChange).toBeGreaterThan(0);
  });

  it('has a continuous gradient (no creases along lattice edges)', () => {
    const noise = createSimplex2D(21);
    const stepSize = 1e-3;
    let previous = noise(3.3, -7.1);
    let current = noise(3.3 + stepSize, -7.1 + 0.5 * stepSize);
    let largestSecondDifference = 0;
    for (let step = 2; step <= 30000; step += 1) {
      const next = noise(3.3 + step * stepSize, -7.1 + 0.5 * step * stepSize);
      const secondDifference = Math.abs(next - 2 * current + previous);
      if (secondDifference > largestSecondDifference) largestSecondDifference = secondDifference;
      previous = current;
      current = next;
    }
    // A crease would show as a first-order jump (about 1e-3); smooth curvature is second order.
    expect(largestSecondDifference).toBeLessThan(2e-4);
  });

  it('has features about one unit across', () => {
    const noise = createSimplex2D(4);
    const random = mulberry32(12);
    let near = 0;
    let far = 0;
    const sampleCount = 20000;
    for (let i = 0; i < sampleCount; i += 1) {
      const x = random() * 100;
      const y = random() * 100;
      const value = noise(x, y);
      near += value * noise(x + 0.1, y);
      far += value * noise(x + 3, y);
    }
    // Strongly correlated a tenth of a unit away, uncorrelated three units away.
    expect(near / sampleCount).toBeGreaterThan(0.2);
    expect(Math.abs(far / sampleCount)).toBeLessThan(0.02);
  });
});

describe('fbm2D', () => {
  const noise = createSimplex2D(5);

  it('equals the base noise for a single octave', () => {
    const random = mulberry32(1);
    let mismatches = 0;
    for (let i = 0; i < 200; i += 1) {
      const x = random() * 50;
      const y = random() * 50;
      if (fbm2D(noise, x, y, 1, 2, 0.5) !== noise(x, y)) mismatches += 1;
    }
    expect(mismatches).toBe(0);
  });

  it('returns 0 for no octaves and ignores further octaves when the gain is 0', () => {
    expect(fbm2D(noise, 1.5, 2.5, 0, 2, 0.5)).toBe(0);
    expect(fbm2D(noise, 1.5, 2.5, 6, 2, 0)).toBe(noise(1.5, 2.5));
  });

  it('is normalised: stays inside [-1, 1] for 6 octaves', () => {
    const random = mulberry32(2);
    let min = Infinity;
    let max = -Infinity;
    let sumOfSquares = 0;
    const sampleCount = 100000;
    for (let i = 0; i < sampleCount; i += 1) {
      const value = fbm2D(noise, random() * 100, random() * 100, 6, 2, 0.5);
      if (value < min) min = value;
      if (value > max) max = value;
      sumOfSquares += value * value;
    }
    expect(min).toBeGreaterThanOrEqual(-1);
    expect(max).toBeLessThanOrEqual(1);
    expect(min).toBeLessThan(-0.6);
    expect(max).toBeGreaterThan(0.6);
    expect(Math.sqrt(sumOfSquares / sampleCount)).toBeGreaterThan(0.2);
  });

  it('is deterministic', () => {
    const other = createSimplex2D(5);
    expect(fbm2D(noise, 12.25, -3.5, 5, 2, 0.5)).toBe(fbm2D(other, 12.25, -3.5, 5, 2, 0.5));
  });

  it('adds finer detail with every octave while keeping the large shapes', () => {
    const random = mulberry32(3);
    const sampleCount = 20000;
    const stepSize = 0.02;
    let roughnessOne = 0;
    let roughnessSix = 0;
    let products = 0;
    let squaresOne = 0;
    let squaresSix = 0;
    for (let i = 0; i < sampleCount; i += 1) {
      const x = random() * 100;
      const y = random() * 100;
      const one = fbm2D(noise, x, y, 1, 2, 0.5);
      const six = fbm2D(noise, x, y, 6, 2, 0.5);
      roughnessOne += Math.abs(fbm2D(noise, x + stepSize, y, 1, 2, 0.5) - one);
      roughnessSix += Math.abs(fbm2D(noise, x + stepSize, y, 6, 2, 0.5) - six);
      products += one * six;
      squaresOne += one * one;
      squaresSix += six * six;
    }
    // Relative to its own amplitude the 6-octave signal changes much faster over a short step.
    const relativeRoughnessOne = roughnessOne / Math.sqrt(squaresOne);
    const relativeRoughnessSix = roughnessSix / Math.sqrt(squaresSix);
    expect(relativeRoughnessSix).toBeGreaterThan(1.5 * relativeRoughnessOne);
    // The first octave still dominates the result.
    expect(products / Math.sqrt(squaresOne * squaresSix)).toBeGreaterThan(0.7);
  });

  it('is continuous', () => {
    const stepSize = 1e-3;
    let previous = fbm2D(noise, 0.5, 0.25, 6, 2, 0.5);
    let largestChange = 0;
    for (let step = 1; step <= 20000; step += 1) {
      const value = fbm2D(noise, 0.5 + step * stepSize, 0.25 + 0.3 * step * stepSize, 6, 2, 0.5);
      largestChange = Math.max(largestChange, Math.abs(value - previous));
      previous = value;
    }
    // Every octave contributes about the same gradient (amplitude halves, frequency doubles):
    // at most roughly 6 * 7.5 / 1.97 = 23 per unit, so 0.024 per step. A jump would be far larger.
    expect(largestChange).toBeLessThan(0.05);
  });
});
