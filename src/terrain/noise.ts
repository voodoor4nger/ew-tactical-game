/**
 * Seeded gradient noise for the procedural terrain. Own implementation, no
 * dependency, no DOM: usable on the main thread, in the worker and in tests.
 *
 * 2-D simplex noise after Ken Perlin, "Noise hardware" (SIGGRAPH 2002 course
 * notes) and Stefan Gustavson, "Simplex noise demystified" (2005): a triangular
 * lattice, three corner contributions per sample, radial kernel (0.5 - r^2)^4.
 * The 0.5 kernel radius makes the function continuous everywhere (C2).
 */
import { hashUint32, mulberry32 } from './rng';

/** A scalar 2-D noise function. */
export type Noise2D = (x: number, y: number) => number;

/** Skew / unskew factors between the square grid and the simplex (triangular) lattice. */
const SKEW_2D = 0.5 * (Math.sqrt(3) - 1);
const UNSKEW_2D = (3 - Math.sqrt(3)) / 6;

/** Number of gradient directions (power of two), evenly spaced unit vectors. */
const GRADIENT_COUNT = 16;

/**
 * Output normalisation. With unit gradients the kernel sum peaks at the midpoint
 * of a lattice edge when both edge gradients point at it:
 *   2 * (0.5 - 1/6)^4 * sqrt(1/6) = 0.010080...
 * so 1 / 0.010080 = 99.2 maps the theoretical extreme to exactly +/-1.
 */
const SIMPLEX_SCALE = 1 / (2 * Math.pow(0.5 - 1 / 6, 4) * Math.sqrt(1 / 6));

const PERMUTATION_SIZE = 256;

/**
 * Creates a 2-D simplex noise function whose permutation table is shuffled from
 * `seed` (taken as a uint32). Output is in [-1, 1] (in practice about +/-0.95),
 * zero-mean, with features about one unit across. The lattice repeats every 256
 * units, far outside the range the terrain generator uses.
 */
export function createSimplex2D(seed: number): Noise2D {
  const random = mulberry32(hashUint32(seed));

  // Fisher-Yates shuffle of 0..255.
  const shuffled = new Uint8Array(PERMUTATION_SIZE);
  for (let i = 0; i < PERMUTATION_SIZE; i += 1) shuffled[i] = i;
  for (let i = PERMUTATION_SIZE - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    const swapped = shuffled[i];
    shuffled[i] = shuffled[j];
    shuffled[j] = swapped;
  }

  // Doubled tables avoid index wrapping in the hot path.
  const perm = new Uint8Array(PERMUTATION_SIZE * 2);
  const gradX = new Float64Array(PERMUTATION_SIZE * 2);
  const gradY = new Float64Array(PERMUTATION_SIZE * 2);
  for (let i = 0; i < PERMUTATION_SIZE * 2; i += 1) {
    const value = shuffled[i & (PERMUTATION_SIZE - 1)];
    perm[i] = value;
    const angleRad = (((value & (GRADIENT_COUNT - 1)) + 0.5) * 2 * Math.PI) / GRADIENT_COUNT;
    gradX[i] = Math.cos(angleRad);
    gradY[i] = Math.sin(angleRad);
  }

  return (x: number, y: number): number => {
    // Skew the input to find the lattice cell.
    const skew = (x + y) * SKEW_2D;
    const cellI = Math.floor(x + skew);
    const cellJ = Math.floor(y + skew);
    const unskew = (cellI + cellJ) * UNSKEW_2D;

    // Offsets from the three simplex corners.
    const x0 = x - (cellI - unskew);
    const y0 = y - (cellJ - unskew);
    const stepI = x0 > y0 ? 1 : 0;
    const stepJ = 1 - stepI;
    const x1 = x0 - stepI + UNSKEW_2D;
    const y1 = y0 - stepJ + UNSKEW_2D;
    const x2 = x0 - 1 + 2 * UNSKEW_2D;
    const y2 = y0 - 1 + 2 * UNSKEW_2D;

    const wrappedI = cellI & (PERMUTATION_SIZE - 1);
    const wrappedJ = cellJ & (PERMUTATION_SIZE - 1);

    let sum = 0;
    let falloff = 0.5 - x0 * x0 - y0 * y0;
    if (falloff > 0) {
      const gradientIndex = wrappedI + perm[wrappedJ];
      falloff *= falloff;
      sum += falloff * falloff * (gradX[gradientIndex] * x0 + gradY[gradientIndex] * y0);
    }
    falloff = 0.5 - x1 * x1 - y1 * y1;
    if (falloff > 0) {
      const gradientIndex = wrappedI + stepI + perm[wrappedJ + stepJ];
      falloff *= falloff;
      sum += falloff * falloff * (gradX[gradientIndex] * x1 + gradY[gradientIndex] * y1);
    }
    falloff = 0.5 - x2 * x2 - y2 * y2;
    if (falloff > 0) {
      const gradientIndex = wrappedI + 1 + perm[wrappedJ + 1];
      falloff *= falloff;
      sum += falloff * falloff * (gradX[gradientIndex] * x2 + gradY[gradientIndex] * y2);
    }
    return SIMPLEX_SCALE * sum;
  };
}

/**
 * Per-octave domain rotation (a 3-4-5 triangle, 36.87 deg) and offset used by
 * `fbm2D`. Rotating successive octaves stops their triangular lattices lining
 * up, which would otherwise show as faint directional banding in a hillshade.
 */
const OCTAVE_ROTATION_COS = 0.8;
const OCTAVE_ROTATION_SIN = 0.6;
const OCTAVE_OFFSET_X = 19.19;
const OCTAVE_OFFSET_Y = 7.31;

/**
 * Fractal Brownian motion: `octaves` layers of `noise`, each `lacunarity` times
 * the frequency and `gain` times the amplitude of the previous one, divided by
 * the amplitude sum so the result stays in about [-1, 1] (exactly within the
 * range of `noise`). The first octave is `noise(x, y)` itself; later octaves are
 * additionally rotated and offset (see above). Returns 0 for `octaves` < 1.
 */
export function fbm2D(
  noise: Noise2D,
  x: number,
  y: number,
  octaves: number,
  lacunarity: number,
  gain: number,
): number {
  let sum = 0;
  let amplitude = 1;
  let amplitudeSum = 0;
  let sampleX = x;
  let sampleY = y;
  for (let octave = 0; octave < octaves; octave += 1) {
    sum += amplitude * noise(sampleX, sampleY);
    amplitudeSum += amplitude;
    amplitude *= gain;
    const rotatedX = OCTAVE_ROTATION_COS * sampleX - OCTAVE_ROTATION_SIN * sampleY;
    const rotatedY = OCTAVE_ROTATION_SIN * sampleX + OCTAVE_ROTATION_COS * sampleY;
    sampleX = rotatedX * lacunarity + OCTAVE_OFFSET_X;
    sampleY = rotatedY * lacunarity + OCTAVE_OFFSET_Y;
  }
  return amplitudeSum > 0 ? sum / amplitudeSum : 0;
}
