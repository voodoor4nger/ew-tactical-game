import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DISRUPT_EXTRA_DB,
  bandOverlap,
  combineJnrDb,
  hopCoverageShare,
  jamDesensitisationDb,
  jamEffectOf,
  jamInBandCorrectionDb,
  jammedSinrDb,
  jnrNeededDb,
} from '../src/rf/jamming';

describe('band overlap and the in-band share of a noise jammer', () => {
  it('bandOverlap is the common width of two bands, 0 when apart', () => {
    expect(bandOverlap(100, 10, 100, 2)).toBe(2);
    expect(bandOverlap(100, 2, 100, 10)).toBe(2);
    expect(bandOverlap(100, 10, 106, 4)).toBeCloseTo(1, 12); // 95..105 and 104..108
    expect(bandOverlap(100, 10, 107, 4)).toBe(0); // touching edges
    expect(bandOverlap(100, 10, 200, 4)).toBe(0);
  });

  it('a jammer wider than the channel loses 10 log10(B_channel / B_jam)', () => {
    // 1 MHz of noise over a 200 kHz channel: one fifth of the power is inside.
    expect(jamInBandCorrectionDb(350, 1, 350, 0.2)).toBeCloseTo(10 * Math.log10(0.2), 9);
    expect(jamInBandCorrectionDb(350, 1, 350, 0.2)).toBeCloseTo(-6.9897, 4);
    // 20 MHz barrage over a 25 kHz channel
    expect(jamInBandCorrectionDb(59, 20, 59, 0.025)).toBeCloseTo(-29.031, 3);
  });

  it('a jammer narrower than the channel puts all its power inside it', () => {
    expect(jamInBandCorrectionDb(1300, 1, 1300, 2)).toBe(0);
    expect(jamInBandCorrectionDb(1300.4, 1, 1300, 2)).toBe(0); // still wholly inside
  });

  it('a jammer half on the channel puts half its power inside it', () => {
    // jam 1299.5..1300.5, channel 1300..1302
    expect(jamInBandCorrectionDb(1300, 1, 1301, 2)).toBeCloseTo(-3.0103, 4);
  });

  it('off frequency there is no jamming at all', () => {
    expect(jamInBandCorrectionDb(350, 1, 352, 0.2)).toBe(-Infinity);
    expect(jamInBandCorrectionDb(350, 0, 350, 0.2)).toBe(-Infinity);
    expect(jamInBandCorrectionDb(350, 1, 350, 0)).toBe(-Infinity);
  });
});

describe('jammer-to-noise ratio and SINR', () => {
  it('jammers add linearly', () => {
    expect(combineJnrDb([])).toBe(-Infinity);
    expect(combineJnrDb([-Infinity])).toBe(-Infinity);
    expect(combineJnrDb([12])).toBeCloseTo(12, 12);
    expect(combineJnrDb([10, 10])).toBeCloseTo(13.0103, 4);
    expect(combineJnrDb([30, 0, -Infinity])).toBeCloseTo(30.0043, 3);
  });

  it('jamming equal to the noise costs 3 dB; strong jamming costs its JNR', () => {
    expect(jamDesensitisationDb(-Infinity)).toBe(0);
    expect(jamDesensitisationDb(0)).toBeCloseTo(3.0103, 4);
    expect(jamDesensitisationDb(-20)).toBeCloseTo(0.0432, 3);
    expect(jamDesensitisationDb(40)).toBeCloseTo(40.0004, 3);
    expect(jammedSinrDb(40, -Infinity)).toBe(40);
    expect(jammedSinrDb(40, 40)).toBeCloseTo(-0.0004, 3);
    // SINR = S / (N + J): with J = 99 N the SINR is SNR - 20 dB exactly.
    expect(jammedSinrDb(45, 10 * Math.log10(99))).toBeCloseTo(25, 9);
  });

  it('a link is degraded below its required SNR and disrupted a further 10 dB down', () => {
    expect(DEFAULT_DISRUPT_EXTRA_DB).toBe(10);
    expect(jamEffectOf(10, 10)).toBe('none');
    expect(jamEffectOf(9.99, 10)).toBe('degraded');
    expect(jamEffectOf(0, 10)).toBe('degraded');
    expect(jamEffectOf(-0.01, 10)).toBe('disrupted');
    expect(jamEffectOf(4, 10, 6)).toBe('degraded');
    expect(jamEffectOf(3.9, 10, 6)).toBe('disrupted');
  });

  it('jnrNeededDb is the JNR that just reaches an effect', () => {
    for (const [linkSnrDb, requiredSnrDb] of [[40, 10], [45, 10], [25, 12]] as const) {
      for (const effect of ['degraded', 'disrupted'] as const) {
        const needed = jnrNeededDb(linkSnrDb, requiredSnrDb, effect);
        expect(jamEffectOf(jammedSinrDb(linkSnrDb, needed + 0.01), requiredSnrDb)).toBe(effect);
        const justBelow = jamEffectOf(jammedSinrDb(linkSnrDb, needed - 0.01), requiredSnrDb);
        expect(justBelow).toBe(effect === 'degraded' ? 'none' : 'degraded');
      }
    }
    // Disrupting a link with 40 dB of SNR that needs 10 dB takes a JNR of about 40 dB: J about equal to S.
    expect(jnrNeededDb(40, 10, 'disrupted')).toBeCloseTo(40, 2);
    expect(jnrNeededDb(40, 10, 'degraded')).toBeCloseTo(30, 1);
    // A link already below its requirement needs no jamming.
    expect(jnrNeededDb(5, 10, 'degraded')).toBe(-Infinity);
  });
});

describe('hopCoverageShare', () => {
  const channels = Float64Array.from({ length: 50 }, (_, index) => 30 + index); // 30, 31, ... 79 MHz

  it('counts the channels wholly inside the jamming band', () => {
    expect(hopCoverageShare(channels, 0.025, 54.5, 20)).toBeCloseTo(20 / 50, 12); // 45..64
    expect(hopCoverageShare(channels, 0.025, 54.5, 1)).toBe(0); // 54..55: both channel edges stick out
    expect(hopCoverageShare(channels, 0.025, 55, 1)).toBeCloseTo(1 / 50, 12);
    expect(hopCoverageShare(channels, 0.025, 55, 200)).toBe(1);
    expect(hopCoverageShare(channels, 0.025, 200, 20)).toBe(0);
    expect(hopCoverageShare([], 0.025, 55, 20)).toBe(0);
  });
});
