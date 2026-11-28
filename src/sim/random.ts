/**
 * Stateless seeded randomness for the mission simulation.
 *
 * Every random quantity is a pure function of (seed, stream, index): there is no
 * generator state that advances, so results do not depend on the order of calls,
 * on the frame rate or on which parts of the sim happened to run. The same seed
 * and the same player inputs therefore give the same mission.
 */
import { hashUint32 } from '../terrain/rng';

const TWO_POW_32 = 4294967296;

/** Combines a running hash with one more 32-bit word (order-sensitive). */
export function mixHash(hash: number, word: number): number {
  return hashUint32((Math.imul(hash | 0, 0x9e3779b1) ^ (word | 0)) >>> 0);
}

/** Hash of a seed and up to four integer coordinates, as an unsigned 32-bit integer. */
export function hashCoords(seed: number, a = 0, b = 0, c = 0, d = 0): number {
  let hash = hashUint32(seed);
  hash = mixHash(hash, a);
  hash = mixHash(hash, b);
  hash = mixHash(hash, c);
  return mixHash(hash, d);
}

/** 32-bit FNV-1a hash of a string (UTF-16 code units), for turning ids into stream numbers. */
export function hashText(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Seed of an independent stream named `label` under `seed`. */
export function streamSeed(seed: number, label: string): number {
  return mixHash(hashUint32(seed), hashText(label));
}

/** Uniform deviate in [0, 1) from (seed, a, b, c, d). */
export function uniform01(seed: number, a = 0, b = 0, c = 0, d = 0): number {
  return hashCoords(seed, a, b, c, d) / TWO_POW_32;
}

/** Uniform deviate in [minValue, maxValue) from (seed, a, b, c, d). */
export function uniformBetween(minValue: number, maxValue: number, seed: number, a = 0, b = 0, c = 0, d = 0): number {
  return minValue + (maxValue - minValue) * uniform01(seed, a, b, c, d);
}

/**
 * Standard normal deviate from (seed, a, b, c): Box-Muller on two independent
 * uniforms (the fourth coordinate separates them).
 */
export function normal01(seed: number, a = 0, b = 0, c = 0): number {
  const u1 = (hashCoords(seed, a, b, c, 1) + 1) / TWO_POW_32; // (0, 1]
  const u2 = hashCoords(seed, a, b, c, 2) / TWO_POW_32;
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}
