/**
 * Noise jamming of a receiver. Pure functions.
 *
 * A noise jammer spreads its power evenly over its jamming bandwidth. What hurts a
 * victim receiver is the share of that power inside the victim's channel:
 *
 *   J_in  = P_j,rx + 10 log10(overlap / B_jam)        [dBm]
 *
 * where P_j,rx is the whole jammer power arriving at the victim (the ordinary link
 * budget, `computeLink`) and `overlap` is the width of the victim's channel covered
 * by the jamming band. With the receiver noise N (in the channel) and the wanted
 * signal S,
 *
 *   JNR  = J_in - N                                    [dB]
 *   SINR = S - 10 log10(N + J_in)  =  SNR - 10 log10(1 + 10^(JNR / 10))
 *
 * (powers add linearly). The link is degraded when the SINR falls below the SNR
 * the link needs, and disrupted when it falls a further `disruptExtraDb` below it.
 */

/** Width of the overlap of two bands given by centre and width (same unit as the inputs); 0 when apart. */
export function bandOverlap(centerA: number, widthA: number, centerB: number, widthB: number): number {
  const low = Math.max(centerA - widthA / 2, centerB - widthB / 2);
  const high = Math.min(centerA + widthA / 2, centerB + widthB / 2);
  return Math.max(0, high - low);
}

/**
 * Correction (dB, never positive) from the whole jammer power to the part inside a
 * victim channel: 10 log10(overlap / jam bandwidth). -Infinity when the jamming band
 * misses the channel.
 */
export function jamInBandCorrectionDb(
  jamCenterMhz: number,
  jamBandwidthMhz: number,
  victimCenterMhz: number,
  victimBandwidthMhz: number,
): number {
  if (!(jamBandwidthMhz > 0) || !(victimBandwidthMhz > 0)) return -Infinity;
  const overlapMhz = bandOverlap(jamCenterMhz, jamBandwidthMhz, victimCenterMhz, victimBandwidthMhz);
  if (!(overlapMhz > 0)) return -Infinity;
  return 10 * Math.log10(Math.min(1, overlapMhz / jamBandwidthMhz));
}

/** Sum of jammer-to-noise ratios (dB) as one ratio (dB); -Infinity for none. */
export function combineJnrDb(jnrsDb: readonly number[]): number {
  let linear = 0;
  for (const jnrDb of jnrsDb) if (jnrDb > -Infinity) linear += 10 ** (jnrDb / 10);
  return linear > 0 ? 10 * Math.log10(linear) : -Infinity;
}

/** How far jamming at `jnrDb` pushes a signal-to-noise ratio down (dB, never negative). */
export function jamDesensitisationDb(jnrDb: number): number {
  if (!(jnrDb > -Infinity)) return 0;
  return 10 * Math.log10(1 + 10 ** (jnrDb / 10));
}

/** SINR (dB) of a link whose SNR without jamming is `snrDb`. */
export function jammedSinrDb(snrDb: number, jnrDb: number): number {
  return snrDb - jamDesensitisationDb(jnrDb);
}

export type JamEffect = 'none' | 'degraded' | 'disrupted';

/** Extra depth below the required SNR at which a degraded link counts as disrupted (dB). */
export const DEFAULT_DISRUPT_EXTRA_DB = 10;

/** What a SINR means for a link that needs `requiredSnrDb`. */
export function jamEffectOf(sinrDb: number, requiredSnrDb: number, disruptExtraDb: number = DEFAULT_DISRUPT_EXTRA_DB): JamEffect {
  if (sinrDb < requiredSnrDb - disruptExtraDb) return 'disrupted';
  if (sinrDb < requiredSnrDb) return 'degraded';
  return 'none';
}

/** JNR (dB) at which a link with `linkMarginDb` of SNR above its requirement reaches an effect. */
export function jnrNeededDb(linkSnrDb: number, requiredSnrDb: number, effect: Exclude<JamEffect, 'none'>, disruptExtraDb: number = DEFAULT_DISRUPT_EXTRA_DB): number {
  const targetSinrDb = effect === 'disrupted' ? requiredSnrDb - disruptExtraDb : requiredSnrDb;
  const ratio = 10 ** ((linkSnrDb - targetSinrDb) / 10) - 1;
  return ratio > 0 ? 10 * Math.log10(ratio) : -Infinity;
}

/**
 * Share (0..1) of a hop set's channels that lie wholly inside a jamming band.
 * A hopper only suffers on the hops that land in the band.
 */
export function hopCoverageShare(channelsMhz: ArrayLike<number>, channelBandwidthMhz: number, jamCenterMhz: number, jamBandwidthMhz: number): number {
  if (channelsMhz.length === 0) return 0;
  const lowMhz = jamCenterMhz - jamBandwidthMhz / 2;
  const highMhz = jamCenterMhz + jamBandwidthMhz / 2;
  let covered = 0;
  for (let i = 0; i < channelsMhz.length; i += 1) {
    if (channelsMhz[i] - channelBandwidthMhz / 2 >= lowMhz && channelsMhz[i] + channelBandwidthMhz / 2 <= highMhz) covered += 1;
  }
  return covered / channelsMhz.length;
}
