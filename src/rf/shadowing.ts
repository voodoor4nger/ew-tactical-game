/**
 * Deterministic log-normal shadowing.
 *
 * Pure functions, no DOM / rendering / worker dependencies, no Math.random(): the
 * value of a link depends only on a hash of the quantized TX cell, RX cell and
 * frequency band, so it does not flicker between ticks and is identical on the main
 * thread, in the worker and in tests.
 */

/** Standard deviation of the shadowing term (dB), as fixed by the game spec. */
export const DEFAULT_SHADOWING_SIGMA_DB = 6;

const TWO_POW_32 = 4294967296;

/**
 * Frequency band index used to seed the shadowing: octave bands,
 * floor(log2(f_MHz)). Frequencies in [2^n, 2^(n+1)) MHz share index n, so the
 * shadowing of a link is constant inside an octave and independent between octaves.
 * Non-positive or non-finite frequencies map to 0.
 */
export function shadowingBandIndex(freqMhz: number): number {
  if (!(freqMhz > 0) || freqMhz === Infinity) return 0;
  let bandIndex = Math.floor(Math.log2(freqMhz));
  // Math.log2 is not guaranteed to be exact at powers of two on every engine;
  // make the band edges exact.
  if (2 ** (bandIndex + 1) <= freqMhz) bandIndex += 1;
  else if (2 ** bandIndex > freqMhz) bandIndex -= 1;
  return bandIndex;
}

/** One block step of MurmurHash3 (x86, 32 bit): absorb a 32-bit word into the state. */
function murmurMix32(hash: number, word: number): number {
  let k = Math.imul(word | 0, 0xcc9e2d51);
  k = (k << 15) | (k >>> 17);
  k = Math.imul(k, 0x1b873593);
  let h = hash ^ k;
  h = (h << 13) | (h >>> 19);
  return (Math.imul(h, 5) + 0xe6546b64) | 0;
}

/** MurmurHash3 32-bit finalizer (fmix32): full avalanche of the state bits. */
function murmurFmix32(hash: number): number {
  let h = hash;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * MurmurHash3 (x86, 32 bit; A. Appleby, public domain) of five 32-bit words.
 * Returns an unsigned 32-bit integer.
 */
function hashFiveWords(seed: number, w0: number, w1: number, w2: number, w3: number, w4: number): number {
  let h = seed | 0;
  h = murmurMix32(h, w0);
  h = murmurMix32(h, w1);
  h = murmurMix32(h, w2);
  h = murmurMix32(h, w3);
  h = murmurMix32(h, w4);
  return murmurFmix32(h ^ 20); // 20 = input length in bytes
}

/**
 * Shadowing of one link as a SIGNED loss (dB): positive = extra loss, negative =
 * less loss than the median. It enters the link budget as "- shadowDb".
 *
 *   shadowDb = sigma * z,   z ~ N(0, 1)
 *
 * Model: log-normal shadow fading (the received power in dB is normally
 * distributed about the median path loss), sigma = 6 dB by default.
 *
 * z is derived only from a hash of (txCol, txRow, rxCol, rxRow,
 * shadowingBandIndex(freqMhz)): two independent uniform deviates from MurmurHash3
 * with two different seeds, turned into a standard normal deviate by the
 * Box-Muller transform (G. E. P. Box and M. E. Muller, "A Note on the Generation
 * of Random Normal Deviates", Annals of Mathematical Statistics, 1958). z is not
 * clamped (its magnitude is bounded only by the 32-bit resolution, about 6.7).
 *
 * Reciprocal: the two cells are put into a canonical order before hashing, so
 * swapping the TX and RX cells gives exactly the same value. Cell indices are
 * expected to be integers (they are truncated to 32-bit integers).
 */
export function shadowingDb(
  txCol: number,
  txRow: number,
  rxCol: number,
  rxRow: number,
  freqMhz: number,
  sigmaDb: number = DEFAULT_SHADOWING_SIGMA_DB,
): number {
  // Canonical order of the two cells (by row, then column) for reciprocity.
  const txFirst = txRow < rxRow || (txRow === rxRow && txCol <= rxCol);
  const col0 = txFirst ? txCol : rxCol;
  const row0 = txFirst ? txRow : rxRow;
  const col1 = txFirst ? rxCol : txCol;
  const row1 = txFirst ? rxRow : txRow;
  const bandIndex = shadowingBandIndex(freqMhz);

  const hashA = hashFiveWords(0x2f6b1d3a, col0, row0, col1, row1, bandIndex);
  const hashB = hashFiveWords(0x7c3a9e15, col0, row0, col1, row1, bandIndex);

  // u1 in (0, 1] so that log(u1) is finite; u2 in [0, 1).
  const u1 = (hashA + 1) / TWO_POW_32;
  const u2 = hashB / TWO_POW_32;
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return sigmaDb * z;
}
