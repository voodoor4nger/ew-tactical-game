/**
 * The viridis lookup table (src/render/colormap.ts) and the SNR -> heatmap pixel
 * conversion (src/render/overlayColors.ts).
 */
import { describe, expect, it } from 'vitest';
import {
  COLORMAP_SIZE,
  SNR_CLAMP_MAX_DB,
  SNR_CLAMP_MIN_DB,
  VIRIDIS_ANCHORS,
  VIRIDIS_LUT,
  buildColormapLut,
  lutColor,
  oklabToSrgb,
  snrToLutIndex,
  snrToUnit,
  srgbToOklab,
} from '../src/render/colormap';
import {
  HEATMAP_ALPHA,
  fractionAbove,
  makeSnrToRgba,
  premultipliedRgba,
  snrToRgba,
} from '../src/render/overlayColors';

describe('viridis lookup table', () => {
  it('has 256 RGB entries', () => {
    expect(COLORMAP_SIZE).toBe(256);
    expect(VIRIDIS_LUT).toBeInstanceOf(Uint8Array);
    expect(VIRIDIS_LUT.length).toBe(256 * 3);
  });

  it('starts and ends exactly on the anchor colours #440154 and #fde725', () => {
    expect(lutColor(VIRIDIS_LUT, 0)).toEqual([0x44, 0x01, 0x54]);
    expect(lutColor(VIRIDIS_LUT, 255)).toEqual([0xfd, 0xe7, 0x25]);
  });

  it('passes through #3b528b, #21918c and #5ec962 at t = 0.25, 0.5 and 0.75', () => {
    expect(VIRIDIS_ANCHORS.map((anchor) => anchor.t)).toEqual([0, 0.25, 0.5, 0.75, 1]);
    for (const anchor of VIRIDIS_ANCHORS) {
      // t * 255 is not an integer for the inner anchors: the nearest entry is at most half a step away.
      const [red, green, blue] = lutColor(VIRIDIS_LUT, Math.round(anchor.t * 255));
      expect(Math.abs(red - anchor.rgb[0])).toBeLessThanOrEqual(2);
      expect(Math.abs(green - anchor.rgb[1])).toBeLessThanOrEqual(2);
      expect(Math.abs(blue - anchor.rgb[2])).toBeLessThanOrEqual(2);
    }
  });

  it('reproduces an anchor exactly when a table entry falls on it', () => {
    const lut = buildColormapLut(VIRIDIS_ANCHORS, 5);
    VIRIDIS_ANCHORS.forEach((anchor, index) => expect(lutColor(lut, index)).toEqual(anchor.rgb));
  });

  it('rises strictly in OKLab lightness from the first entry to the last', () => {
    let previous = srgbToOklab(lutColor(VIRIDIS_LUT, 0))[0];
    for (let index = 1; index < COLORMAP_SIZE; index += 1) {
      const lightness = srgbToOklab(lutColor(VIRIDIS_LUT, index))[0];
      expect(lightness, `entry ${index}`).toBeGreaterThan(previous);
      previous = lightness;
    }
  });

  it('spreads the lightness evenly: no step is more than twice the mean step', () => {
    const first = srgbToOklab(lutColor(VIRIDIS_LUT, 0))[0];
    const last = srgbToOklab(lutColor(VIRIDIS_LUT, 255))[0];
    const meanStep = (last - first) / 255;
    expect(last - first).toBeGreaterThan(0.6);
    for (let index = 1; index < COLORMAP_SIZE; index += 1) {
      const step = srgbToOklab(lutColor(VIRIDIS_LUT, index))[0] - srgbToOklab(lutColor(VIRIDIS_LUT, index - 1))[0];
      expect(step, `entry ${index}`).toBeLessThan(2 * meanStep);
    }
  });

  it('converts sRGB to OKLab and back without loss', () => {
    expect(srgbToOklab([255, 255, 255])[0]).toBeCloseTo(1, 3);
    expect(srgbToOklab([0, 0, 0])[0]).toBeCloseTo(0, 6);
    for (const rgb of [[0x21, 0x91, 0x8c], [200, 30, 90], [12, 250, 3]] as const) {
      expect(oklabToSrgb(srgbToOklab(rgb))).toEqual(rgb);
    }
  });

  it('rejects a table without two anchors or two entries', () => {
    expect(() => buildColormapLut(VIRIDIS_ANCHORS.slice(0, 1))).toThrow(/two anchors/);
    expect(() => buildColormapLut(VIRIDIS_ANCHORS, 1)).toThrow(/bad size/);
  });
});

describe('SNR scale', () => {
  it('clamps SNR to -10 .. +30 dB before the lookup', () => {
    expect([SNR_CLAMP_MIN_DB, SNR_CLAMP_MAX_DB]).toEqual([-10, 30]);
    expect(snrToLutIndex(-10)).toBe(0);
    expect(snrToLutIndex(-250)).toBe(0);
    expect(snrToLutIndex(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(snrToLutIndex(30)).toBe(255);
    expect(snrToLutIndex(74)).toBe(255);
    expect(snrToLutIndex(Number.POSITIVE_INFINITY)).toBe(255);
    expect(snrToLutIndex(0)).toBe(64); // 0.25 * 255 = 63.75
    expect(snrToLutIndex(20)).toBe(191); // 0.75 * 255 = 191.25
    expect(snrToLutIndex(Number.NaN)).toBe(0);
  });

  it('maps SNR linearly to 0 .. 1', () => {
    expect(snrToUnit(-10)).toBe(0);
    expect(snrToUnit(10)).toBe(0.5);
    expect(snrToUnit(30)).toBe(1);
    expect(snrToUnit(8)).toBeCloseTo(0.45, 12);
    expect(snrToUnit(-11)).toBe(0);
    expect(snrToUnit(31)).toBe(1);
  });
});

describe('snrToRgba', () => {
  const pixel = (rgba: Uint8Array, index: number): number[] => Array.from(rgba.subarray(index * 4, index * 4 + 4));

  it('writes the viridis colour of the clamped SNR, premultiplied by the heatmap opacity', () => {
    const snrDb = new Float32Array([-10, -40, 30, 55, 0, 10]);
    const rgba = new Uint8Array(snrDb.length * 4);
    snrToRgba(snrDb, rgba, snrDb.length, 0, 1);
    const expected = (index: number): number[] => [...premultipliedRgba(...lutColor(VIRIDIS_LUT, index), HEATMAP_ALPHA)];
    expect(pixel(rgba, 0)).toEqual(expected(0));
    expect(pixel(rgba, 1)).toEqual(expected(0));
    expect(pixel(rgba, 2)).toEqual(expected(255));
    expect(pixel(rgba, 3)).toEqual(expected(255));
    expect(pixel(rgba, 4)).toEqual(expected(snrToLutIndex(0)));
    expect(pixel(rgba, 5)).toEqual(expected(snrToLutIndex(10)));
    // Premultiplied: no colour channel exceeds alpha.
    for (let i = 0; i < snrDb.length; i += 1) {
      const [red, green, blue, alpha] = pixel(rgba, i);
      expect(alpha).toBe(Math.round(HEATMAP_ALPHA * 255));
      expect(Math.max(red, green, blue)).toBeLessThanOrEqual(alpha);
    }
  });

  it('agrees with snrToLutIndex over the whole scale', () => {
    const opaque = makeSnrToRgba(VIRIDIS_LUT, 1);
    const snrDb = new Float32Array(801).map((_, i) => -20 + i * 0.075);
    const rgba = new Uint8Array(snrDb.length * 4);
    opaque(snrDb, rgba, snrDb.length, 0, 1);
    snrDb.forEach((value, i) => {
      expect(pixel(rgba, i), `${value} dB`).toEqual([...lutColor(VIRIDIS_LUT, snrToLutIndex(value)), 255]);
    });
  });

  it('paints only the rows it is asked for and leaves NaN cells transparent', () => {
    const snrDb = new Float32Array([5, 5, 5, Number.NaN, 5, 5]); // 2 wide, 3 rows
    const rgba = new Uint8Array(snrDb.length * 4).fill(9);
    snrToRgba(snrDb, rgba, 2, 1, 2);
    expect(pixel(rgba, 0)).toEqual([9, 9, 9, 9]);
    expect(pixel(rgba, 1)).toEqual([9, 9, 9, 9]);
    expect(pixel(rgba, 2)[3]).toBe(Math.round(HEATMAP_ALPHA * 255));
    expect(pixel(rgba, 3)).toEqual([0, 0, 0, 0]);
    expect(pixel(rgba, 4)).toEqual([9, 9, 9, 9]);
  });

  it('keeps the heatmap semi-transparent', () => {
    expect(HEATMAP_ALPHA).toBeGreaterThan(0.5);
    expect(HEATMAP_ALPHA).toBeLessThan(1);
  });
});

describe('fractionAbove', () => {
  it('counts the cells strictly above the threshold', () => {
    expect(fractionAbove(new Float32Array([9, 10, 10.5, 30, -3, Number.NaN, 12, 8]), 10)).toBe(3 / 8);
    expect(fractionAbove(new Float32Array(4).fill(20), 10)).toBe(1);
    expect(fractionAbove(new Float32Array(0), 10)).toBe(0);
  });
});
