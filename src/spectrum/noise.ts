/**
 * Noise model of the spectrum display: ITU-R P.372 external noise combined with
 * the receiver noise figure. The formulas live in src/rf/noise.ts so that the link
 * budget (`computeLink`) and the spectrum display share one implementation.
 */
export {
  THERMAL_NOISE_DENSITY_DBM_PER_HZ,
  externalNoiseFigureDb,
  systemNoiseFactor,
  systemNoiseFloorDbm,
} from '../rf/noise';
