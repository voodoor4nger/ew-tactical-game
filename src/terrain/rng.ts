/**
 * Deterministic pseudo-random helpers for procedural generation.
 *
 * Pure functions with no DOM, rendering or wall-clock dependencies, so results
 * are reproducible on the main thread, in the sim worker and in unit tests.
 * Nothing here uses Math.random() or any mutable global state.
 */

const UINT32_RANGE = 4294967296;

/**
 * mulberry32 pseudo-random generator (public-domain algorithm by Tommy Ettinger).
 * Returns a function producing uniform floats in [0, 1). The seed is taken as an
 * unsigned 32-bit integer; each generator owns its state.
 *
 * Streams whose seeds differ by a multiple of 0x6D2B79F5 are shifted copies of
 * each other, so derive independent streams with `hashUint32` first.
 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / UINT32_RANGE;
  };
}

/**
 * Integer avalanche mixer: maps a 32-bit integer to a well-mixed unsigned 32-bit
 * integer (MurmurHash3 fmix32 finaliser after a golden-ratio offset, so that 0
 * does not hash to 0). It is a bijection on uint32. Non-integer input is
 * truncated to its low 32 bits first (NaN and infinities count as 0).
 */
export function hashUint32(value: number): number {
  let hash = ((value >>> 0) + 0x9e3779b9) >>> 0;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

const DECIMAL_INTEGER_PATTERN = /^[+-]?\d+$/;
const FNV_OFFSET_BASIS_32 = 0x811c9dc5;
const FNV_PRIME_32 = 0x01000193;

/**
 * 32-bit FNV-1a hash (Fowler, Noll, Vo) of the UTF-8 encoding of `text`,
 * as an unsigned 32-bit integer. For ASCII text this matches the published
 * FNV-1a test vectors, for example "foobar" gives 0xbf9cf968.
 */
function fnv1a32(text: string): number {
  let hash = FNV_OFFSET_BASIS_32;
  const mixByte = (byte: number): void => {
    hash = Math.imul(hash ^ byte, FNV_PRIME_32);
  };
  for (let i = 0; i < text.length; i += 1) {
    const codePoint = text.codePointAt(i) ?? 0;
    if (codePoint > 0xffff) i += 1; // a surrogate pair takes two UTF-16 code units
    if (codePoint < 0x80) {
      mixByte(codePoint);
    } else if (codePoint < 0x800) {
      mixByte(0xc0 | (codePoint >> 6));
      mixByte(0x80 | (codePoint & 0x3f));
    } else if (codePoint < 0x10000) {
      mixByte(0xe0 | (codePoint >> 12));
      mixByte(0x80 | ((codePoint >> 6) & 0x3f));
      mixByte(0x80 | (codePoint & 0x3f));
    } else {
      mixByte(0xf0 | (codePoint >> 18));
      mixByte(0x80 | ((codePoint >> 12) & 0x3f));
      mixByte(0x80 | ((codePoint >> 6) & 0x3f));
      mixByte(0x80 | (codePoint & 0x3f));
    }
  }
  return hash >>> 0;
}

/**
 * Converts the text of the UI seed box to an unsigned 32-bit terrain seed.
 *
 *  - Empty (or whitespace-only) text gives 0.
 *  - A decimal integer string ("1337", "-5", "+007") is used as is, modulo 2^32
 *    (mathematical modulo, so "-1" gives 4294967295). Arbitrarily long digit
 *    strings are reduced exactly.
 *  - Any other text ("ridge", "12.5", "0x10") is hashed with 32-bit FNV-1a over
 *    its UTF-8 bytes.
 *
 * Surrounding whitespace is ignored; hashing is case-sensitive.
 */
export function parseSeed(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  if (!DECIMAL_INTEGER_PATTERN.test(trimmed)) return fnv1a32(trimmed);

  const firstChar = trimmed.charCodeAt(0);
  const negative = firstChar === 45; // '-'
  const firstDigit = negative || firstChar === 43 ? 1 : 0; // skip '-' or '+'
  // Horner evaluation modulo 2^32: the running value stays below 2^36, well
  // inside the exact-integer range of a double.
  let magnitude = 0;
  for (let i = firstDigit; i < trimmed.length; i += 1) {
    magnitude = (magnitude * 10 + (trimmed.charCodeAt(i) - 48)) % UINT32_RANGE;
  }
  return negative && magnitude !== 0 ? UINT32_RANGE - magnitude : magnitude;
}
