/**
 * External (man-made) radio noise and the system noise floor.
 *
 * Pure functions, no DOM / rendering / worker dependencies.
 */
import type { ExternalNoiseEnvironment } from '../data/types';

/** Thermal noise power density kT at the reference temperature T0 = 290 K (dBm/Hz). */
export const THERMAL_NOISE_DENSITY_DBM_PER_HZ = -174;

/**
 * Median external noise figure Fa (dB above kT0B) of man-made noise.
 *
 *   rural:        Fa = 67.2 - 27.7 log10(f_MHz)
 *   quiet rural:  Fa = 53.6 - 28.6 log10(f_MHz)
 *
 * Source: Recommendation ITU-R P.372 ("Radio noise"), median man-made noise
 * power, Fa = c - d log10(f), with the constants of the "rural" and "quiet rural"
 * environment categories. The Recommendation gives these curves for roughly 0.3
 * to 250 MHz. Here they are evaluated at the link frequency and floored at 0 dB:
 * extrapolated upwards the lines go negative (at about 270 MHz rural, 75 MHz quiet
 * rural), which would mean an antenna quieter than the 290 K ground it looks at.
 * With the floor, external noise fades out and the receiver's own noise is what is
 * left at UHF and above.
 *
 * Returns -Infinity for 'none' (no external noise model at all).
 */
export function externalNoiseFigureDb(freqMhz: number, environment: ExternalNoiseEnvironment): number {
  switch (environment) {
    case 'rural':
      return Math.max(0, 67.2 - 27.7 * Math.log10(freqMhz));
    case 'quietRural':
      return Math.max(0, 53.6 - 28.6 * Math.log10(freqMhz));
    default:
      return -Infinity;
  }
}

/**
 * System noise factor (linear) of a receiver with noise figure NF behind an
 * antenna that picks up external noise of figure Fa:
 *
 *   F_sys = 10^(Fa/10) + 10^(NF/10) - 1
 *
 * Source: ITU-R P.372, overall operating noise factor f = fa + fr - 1 for a
 * loss-free antenna and feed at the reference temperature (fa external, fr
 * receiver). With no external noise (Fa = -Infinity) the antenna still delivers
 * the thermal kT0B, so the factor is the receiver's own, 10^(NF/10).
 */
export function systemNoiseFactor(externalNoiseFaDb: number, noiseFigureDb: number): number {
  const receiverFactor = 10 ** (noiseFigureDb / 10);
  if (externalNoiseFaDb === -Infinity) return receiverFactor;
  return 10 ** (externalNoiseFaDb / 10) + receiverFactor - 1;
}

/**
 * Noise floor (dBm) in a bandwidth, including external noise:
 *
 *   N_dBm = -174 + 10 log10(BW_Hz) + 10 log10(F_sys)
 *
 * For 'none' this is exactly -174 + 10 log10(BW_Hz) + NF.
 */
export function systemNoiseFloorDbm(
  bandwidthHz: number,
  noiseFigureDb: number,
  freqMhz: number,
  environment: ExternalNoiseEnvironment,
): number {
  const thermalDbm = THERMAL_NOISE_DENSITY_DBM_PER_HZ + 10 * Math.log10(bandwidthHz);
  if (environment === 'none') return thermalDbm + noiseFigureDb;
  const factor = systemNoiseFactor(externalNoiseFigureDb(freqMhz, environment), noiseFigureDb);
  return thermalDbm + 10 * Math.log10(factor);
}
