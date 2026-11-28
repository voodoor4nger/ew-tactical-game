/**
 * Free-space path loss.
 *
 * Pure function, no DOM / rendering / worker dependencies.
 */

/**
 * Free-space path loss between isotropic antennas (dB).
 *
 * Source: Recommendation ITU-R P.525 ("Calculation of free-space attenuation"),
 * free-space basic transmission loss of a point-to-point link in practical units
 * (distance in km, frequency in MHz):
 *
 *   FSPL_dB = 20 log10(d_km) + 20 log10(f_MHz) + 32.44
 *
 * This is (4 pi d / lambda)^2 expressed in dB. The constant is the one fixed by the
 * game spec; the exact value of 20 log10(4 pi * 1e9 / c) is 32.45 dB.
 *
 * The bare formula, with no clamping: it goes negative for d < lambda / (4 pi) and
 * to -Infinity at zero distance. `computeLink` clamps the distance and the result
 * before using it.
 */
export function fsplDb(distKm: number, freqMhz: number): number {
  return 20 * Math.log10(distKm) + 20 * Math.log10(freqMhz) + 32.44;
}
