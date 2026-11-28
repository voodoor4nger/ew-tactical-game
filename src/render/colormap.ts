/**
 * The colormap of the coverage heatmap: viridis, as a 256-entry lookup table.
 * Pure (no DOM, no PixiJS), so it is unit-tested and shared by the heatmap texture
 * (overlayColors.ts) and the sidebar legend.
 *
 * Viridis (S. van der Walt, N. Smith, matplotlib 2015) is perceptually uniform:
 * equal steps of the value look like equal steps of colour, and its lightness rises
 * steadily from dark violet to bright yellow, so it also reads in greyscale and for
 * colour-vision deficiencies. The table is built from the five anchor colours of the
 * map by interpolating in OKLab (B. Ottosson, "A perceptual color space for image
 * processing", 2020), which keeps the lightness ramp linear between the anchors.
 */

/** sRGB colour as bytes. */
export type Rgb = readonly [red: number, green: number, blue: number];

export interface ColormapAnchor {
  /** Position on the map, 0 to 1. */
  readonly t: number;
  readonly rgb: Rgb;
}

/** Viridis at t = 0, 0.25, 0.5, 0.75 and 1: #440154, #3b528b, #21918c, #5ec962, #fde725. */
export const VIRIDIS_ANCHORS: readonly ColormapAnchor[] = [
  { t: 0, rgb: [0x44, 0x01, 0x54] },
  { t: 0.25, rgb: [0x3b, 0x52, 0x8b] },
  { t: 0.5, rgb: [0x21, 0x91, 0x8c] },
  { t: 0.75, rgb: [0x5e, 0xc9, 0x62] },
  { t: 1, rgb: [0xfd, 0xe7, 0x25] },
];

export const COLORMAP_SIZE = 256;

/** The heatmap shows SNR clamped to this range (dB). */
export const SNR_CLAMP_MIN_DB = -10;
export const SNR_CLAMP_MAX_DB = 30;

type Lab = readonly [lightness: number, a: number, b: number];

function srgbByteToLinear(byte: number): number {
  const value = byte / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** Linear light 0..1 -> sRGB as an unrounded byte value 0..255. */
function linearToSrgb255(linear: number): number {
  const clamped = Math.min(1, Math.max(0, linear));
  const value = clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * clamped ** (1 / 2.4) - 0.055;
  return value * 255;
}

/** sRGB bytes -> OKLab (L in 0..1). */
export function srgbToOklab(rgb: Rgb): Lab {
  const red = srgbByteToLinear(rgb[0]);
  const green = srgbByteToLinear(rgb[1]);
  const blue = srgbByteToLinear(rgb[2]);
  const l = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue);
  const m = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue);
  const s = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** OKLab -> sRGB as unrounded byte values, clipped to the sRGB gamut. */
function oklabToSrgb255(lab: Lab): [number, number, number] {
  const l = (lab[0] + 0.3963377774 * lab[1] + 0.2158037573 * lab[2]) ** 3;
  const m = (lab[0] - 0.1055613458 * lab[1] - 0.0638541728 * lab[2]) ** 3;
  const s = (lab[0] - 0.0894841775 * lab[1] - 1.291485548 * lab[2]) ** 3;
  return [
    linearToSrgb255(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    linearToSrgb255(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    linearToSrgb255(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

/** Weight of a lightness error against a chroma error when a colour is rounded to bytes. */
const LIGHTNESS_WEIGHT = 4;

/**
 * OKLab -> sRGB bytes, clipped to the sRGB gamut. Each channel is rounded down or
 * up, whichever combination lands closest to the wanted colour in OKLab with the
 * lightness weighted most: plain rounding wobbles the lightness by about half a
 * table step, enough to make a 256-step ramp non-monotonic in places.
 */
export function oklabToSrgb(lab: Lab): Rgb {
  const exact = oklabToSrgb255(lab);
  let best: Rgb = [Math.round(exact[0]), Math.round(exact[1]), Math.round(exact[2])];
  let bestError = Number.POSITIVE_INFINITY;
  for (let combination = 0; combination < 8; combination += 1) {
    const candidate: Rgb = [
      Math.min(255, Math.floor(exact[0]) + (combination & 1)),
      Math.min(255, Math.floor(exact[1]) + ((combination >> 1) & 1)),
      Math.min(255, Math.floor(exact[2]) + ((combination >> 2) & 1)),
    ];
    const got = srgbToOklab(candidate);
    const error =
      (LIGHTNESS_WEIGHT * (got[0] - lab[0])) ** 2 + (got[1] - lab[1]) ** 2 + (got[2] - lab[2]) ** 2;
    if (error < bestError) {
      bestError = error;
      best = candidate;
    }
  }
  return best;
}

/**
 * Builds a lookup table of `size` colours (3 bytes each: R, G, B) through the
 * anchors, which must be sorted by `t` and span 0 to 1. Entry i belongs to
 * t = i / (size - 1); the anchors are reproduced exactly where an entry falls on one.
 */
export function buildColormapLut(anchors: readonly ColormapAnchor[], size: number = COLORMAP_SIZE): Uint8Array {
  if (anchors.length < 2) throw new Error('buildColormapLut: at least two anchors are required');
  if (!Number.isInteger(size) || size < 2) throw new Error(`buildColormapLut: bad size ${size}`);
  const labs = anchors.map((anchor) => srgbToOklab(anchor.rgb));
  const lut = new Uint8Array(size * 3);
  let segment = 0;
  for (let i = 0; i < size; i += 1) {
    const t = i / (size - 1);
    while (segment < anchors.length - 2 && t > anchors[segment + 1].t) segment += 1;
    const from = anchors[segment];
    const to = anchors[segment + 1];
    const mix = Math.min(1, Math.max(0, (t - from.t) / (to.t - from.t)));
    let rgb: Rgb;
    if (mix === 0) rgb = from.rgb;
    else if (mix === 1) rgb = to.rgb;
    else {
      const a = labs[segment];
      const b = labs[segment + 1];
      rgb = oklabToSrgb([a[0] + (b[0] - a[0]) * mix, a[1] + (b[1] - a[1]) * mix, a[2] + (b[2] - a[2]) * mix]);
    }
    lut[i * 3] = rgb[0];
    lut[i * 3 + 1] = rgb[1];
    lut[i * 3 + 2] = rgb[2];
  }
  return lut;
}

/** Viridis, 256 entries x (R, G, B). */
export const VIRIDIS_LUT: Uint8Array = buildColormapLut(VIRIDIS_ANCHORS, COLORMAP_SIZE);

/** Colour of entry `index` of a lookup table. */
export function lutColor(lut: Uint8Array, index: number): Rgb {
  return [lut[index * 3], lut[index * 3 + 1], lut[index * 3 + 2]];
}

/**
 * Position of an SNR on the colour scale, 0 to 1: -10 dB and below give 0, +30 dB
 * and above give 1. NaN gives NaN.
 */
export function snrToUnit(snrDb: number): number {
  const unit = (snrDb - SNR_CLAMP_MIN_DB) / (SNR_CLAMP_MAX_DB - SNR_CLAMP_MIN_DB);
  if (unit <= 0) return 0;
  return unit >= 1 ? 1 : unit;
}

/** Lookup-table index (0 to 255) of an SNR after clamping to -10 .. +30 dB. NaN gives 0. */
export function snrToLutIndex(snrDb: number): number {
  const unit = snrToUnit(snrDb);
  // `unit !== unit` is the NaN test.
  return unit !== unit ? 0 : Math.round(unit * (COLORMAP_SIZE - 1));
}
