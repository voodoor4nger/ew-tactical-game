/**
 * The plain-language explanation of a link: two or three sentences generated from
 * the terms of its `LinkResult`, saying what dominates the outcome. Pure (no DOM,
 * no sim calls) and unit-tested.
 *
 *   "Blocked by terrain: 3 knife edges cost 51.1 dB. 620 m of dense forest adds
 *    14.9 dB. In free space this link would have a 49.0 dB margin; it ends
 *    12.3 dB short."
 *
 * How the text is built
 *  1. The excess losses are ranked: terrain diffraction, vegetation, antenna
 *     pointing (a directional sensor's gain below its peak) and shadowing (when it
 *     costs signal). The largest one of at least `SIGNIFICANT_LOSS_DB` is the
 *     dominant one.
 *  2. A link that is NOT detected leads with its dominant loss, followed by the
 *     second-largest; when there is none and the lead was not about the path, a
 *     short sentence gives the line-of-sight state instead.
 *     A DETECTED link leads with the line-of-sight state (nothing went wrong), then
 *     names its largest other loss.
 *  3. The conclusion gives the margin; for a failure it is compared with what free
 *     space alone (or the antenna turned onto the emitter) would give.
 * With no significant excess loss an undetected link is "simply too far". An
 * out-of-band pair says so first: nothing else matters.
 */
import type { LinkResult } from '../data/types';
import { FRESNEL_CLEARANCE_THRESHOLD } from '../rf/fresnel';
import {
  DETECTED_PD_THRESHOLD,
  formatDistance,
  formatFixed,
  formatFreqMhz,
  losStateOf,
  offBoresightDeg,
} from './linkBudgetRows';
import type { LinkContext, LosState } from './linkBudgetRows';

/** An excess loss smaller than this is not worth a sentence (dB). */
export const SIGNIFICANT_LOSS_DB = 1;
/** A detection with at least this margin is "comfortable" (dB). */
export const COMFORTABLE_MARGIN_DB = 10;
/** A detection with less than this margin is "marginal" (dB). */
export const MARGINAL_MARGIN_DB = 3;

/**
 * What weighs most on the link (the largest excess loss, also for a detected link):
 *   outOfBand   the sensor cannot tune to the emitter
 *   terrain     the ray is blocked and diffraction is the largest excess loss
 *   fresnel     line of sight exists, but the Fresnel-zone obstruction is the largest excess loss
 *   vegetation  foliage loss is the largest excess loss
 *   pointing    a directional sensor looking away is the largest excess loss
 *   shadowing   the shadowing term is the largest excess loss
 *   distance    no excess loss to speak of, and still not detected: free-space loss alone
 *   none        no excess loss to speak of, detected
 */
export type LinkDominant =
  | 'outOfBand'
  | 'terrain'
  | 'fresnel'
  | 'vegetation'
  | 'pointing'
  | 'shadowing'
  | 'distance'
  | 'none';

export interface LinkExplanation {
  readonly dominant: LinkDominant;
  /** In band and Pd above the detection threshold. */
  readonly detected: boolean;
  /** SNR minus required SNR (dB). */
  readonly marginDb: number;
  /** The margin the link would have without diffraction, vegetation and shadowing (dB). */
  readonly freeSpaceMarginDb: number;
  /** Peak gain minus actual gain of a directional sensor (dB); 0 for an omni. */
  readonly pointingLossDb: number;
  readonly sentences: readonly string[];
  /** The sentences joined by spaces. */
  readonly text: string;
}

function db(valueDb: number): string {
  return `${formatFixed(Math.abs(valueDb), 1)} dB`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** "620 m of dense forest", "120 m of light woodland and 620 m of dense forest". */
function vegetationStretchText(link: LinkResult): string {
  const parts: string[] = [];
  if (link.vegLightDistM > 0) parts.push(`${formatDistance(link.vegLightDistM)} of light woodland`);
  if (link.vegDenseDistM > 0) parts.push(`${formatDistance(link.vegDenseDistM)} of dense forest`);
  return parts.length === 0 ? 'vegetation' : parts.join(' and ');
}

function pathSentence(link: LinkResult, losState: LosState, lead: boolean): string {
  const edgeCount = link.diffractionEdges.length;
  if (losState === 'blocked') {
    if (edgeCount === 0) return 'Blocked by terrain.';
    const cost = `${plural(edgeCount, 'knife edge')} cost${edgeCount === 1 ? 's' : ''} ${db(link.diffractionDb)}`;
    return lead ? `Blocked by terrain: ${cost}.` : `The path is also blocked by terrain: ${cost}.`;
  }
  if (losState === 'fresnel') {
    const clearance =
      `terrain reaches into the first Fresnel zone (clearance ${formatFixed(link.minFresnelRatio, 2)} of r1, ` +
      `${FRESNEL_CLEARANCE_THRESHOLD} needed)`;
    const cost = link.diffractionDb > 0 ? `diffraction costs ${db(link.diffractionDb)}` : 'no diffraction loss yet';
    return lead ? `Line of sight, but ${clearance}: ${cost}.` : `There is line of sight, but ${clearance}: ${cost}.`;
  }
  return lead
    ? 'Clear line of sight: the first Fresnel zone is unobstructed, so terrain costs nothing.'
    : 'The path itself is clear line of sight.';
}

/**
 * Explains `link` (emitter -> sensor) in two or three sentences.
 * `context` is the same one the budget rows are built from.
 */
export function explainLink(link: LinkResult, context: LinkContext): LinkExplanation {
  const marginDb = link.snrDb - link.snrReqDb;
  const detected = context.inBand && link.pd > DETECTED_PD_THRESHOLD;
  const losState = losStateOf(link);
  const antenna = context.sensorAntenna;
  const pointingLossDb = antenna.kind === 'directional' ? Math.max(0, antenna.gainDbi - link.rxGainDbi) : 0;
  const freeSpaceMarginDb = marginDb + link.diffractionDb + link.vegetationDb + link.shadowDb;

  // --- the excess losses, largest first -----------------------------------------
  interface Loss {
    readonly kind: 'path' | 'vegetation' | 'pointing' | 'shadowing';
    readonly lossDb: number;
  }
  const losses: Loss[] = [
    { kind: 'path' as const, lossDb: link.diffractionDb },
    { kind: 'vegetation' as const, lossDb: link.vegetationDb },
    { kind: 'pointing' as const, lossDb: pointingLossDb },
    { kind: 'shadowing' as const, lossDb: link.shadowDb },
  ]
    .filter((loss) => loss.lossDb >= SIGNIFICANT_LOSS_DB)
    // Stable: ties keep the order above (terrain first).
    .sort((a, b) => b.lossDb - a.lossDb);

  const offDeg = Math.round(offBoresightDeg(link, context));
  const peakText = antenna.kind === 'directional' ? `${formatFixed(antenna.gainDbi, 1)} dBi` : '';
  const lossSentence = (loss: Loss, lead: boolean): string => {
    switch (loss.kind) {
      case 'path':
        return pathSentence(link, losState, lead);
      case 'vegetation':
        return lead
          ? `Vegetation dominates: ${vegetationStretchText(link)} cost${link.vegLightDistM > 0 && link.vegDenseDistM > 0 ? '' : 's'} ${db(link.vegetationDb)}.`
          : `${vegetationStretchText(link)} add${link.vegLightDistM > 0 && link.vegDenseDistM > 0 ? '' : 's'} ${db(link.vegetationDb)}.`;
      case 'pointing':
        return lead
          ? `Antenna pointing away: the emitter is ${offDeg}° off boresight, ${db(pointingLossDb)} below the ${peakText} peak.`
          : `The antenna points ${offDeg}° away from the emitter, ${db(pointingLossDb)} below its ${peakText} peak.`;
      default:
        return lead ? `Shadowing dominates: it costs ${db(link.shadowDb)} on this link.` : `Shadowing costs another ${db(link.shadowDb)}.`;
    }
  };

  const sentences: string[] = [];
  let dominant: LinkDominant;

  if (!context.inBand) {
    dominant = 'outOfBand';
    sentences.push(
      `Out of band: ${context.sensorTypeId} tunes ${formatFreqMhz(context.sensorFreqMinMhz).replace(' MHz', '')} to ` +
        `${formatFreqMhz(context.sensorFreqMaxMhz)} and cannot receive ${formatFreqMhz(link.freqMhz)}, whatever the path does.`,
    );
    sentences.push(pathSentence(link, losState, true));
    sentences.push(
      marginDb > 0
        ? `A sensor covering this frequency would have a ${db(marginDb)} margin here.`
        : `Even a sensor covering this frequency would end ${db(marginDb)} short here.`,
    );
    return { dominant, detected, marginDb, freeSpaceMarginDb, pointingLossDb, sentences, text: sentences.join(' ') };
  }

  if (losses.length === 0) {
    dominant = detected ? 'none' : 'distance';
    sentences.push(pathSentence(link, losState, true));
  } else {
    const lead = losses[0];
    dominant = lead.kind === 'path' ? (losState === 'blocked' ? 'terrain' : 'fresnel') : lead.kind;
    if (detected) {
      sentences.push(pathSentence(link, losState, true));
      const other = losses.find((loss) => loss.kind !== 'path');
      if (other !== undefined) sentences.push(lossSentence(other, false));
    } else {
      sentences.push(lossSentence(lead, true));
      if (losses.length > 1) sentences.push(lossSentence(losses[1], false));
      else if (lead.kind !== 'path') sentences.push(pathSentence(link, losState, false));
    }
  }
  // A gain from shadowing is worth a word when it is what carries the detection.
  if (link.shadowDb <= -SIGNIFICANT_LOSS_DB && detected && marginDb + link.shadowDb <= 0) {
    sentences.push(`Shadowing happens to help by ${db(link.shadowDb)}: without it the link would not be detected.`);
  }

  // --- conclusion ---------------------------------------------------------------
  const pdText = `Pd ${formatFixed(link.pd, 2)}`;
  if (detected) {
    // "Still": the sentences before it listed what the link loses.
    const despite = losses.length > 0;
    if (marginDb >= COMFORTABLE_MARGIN_DB) {
      sentences.push(
        `${despite ? 'Still a comfortable' : 'Comfortable'} detection: the SNR is ${db(marginDb)} above the required ` +
          `${formatFixed(link.snrReqDb, 1)} dB (${pdText}).`,
      );
    } else if (marginDb < MARGINAL_MARGIN_DB) {
      sentences.push(`Marginal detection: only ${db(marginDb)} above the required SNR (${pdText}).`);
    } else {
      sentences.push(`${despite ? 'Still detected' : 'Detected'}, with ${db(marginDb)} to spare over the required SNR (${pdText}).`);
    }
  } else if (dominant === 'distance') {
    sentences.push(
      `Simply too far: free-space loss over ${formatDistance(link.slantDistM)} is ${db(link.fsplDb)}, ` +
        `which leaves the signal ${db(marginDb)} short of the required SNR.`,
    );
  } else if (dominant === 'pointing' && marginDb + pointingLossDb > 0) {
    sentences.push(
      `Turned onto the emitter the antenna would give a ${db(marginDb + pointingLossDb)} margin; as it points now the link ends ${db(marginDb)} short.`,
    );
  } else if (freeSpaceMarginDb > 0) {
    sentences.push(`In free space this link would have a ${db(freeSpaceMarginDb)} margin; it ends ${db(marginDb)} short.`);
  } else {
    sentences.push(
      `It is also too far: even in free space the link would be ${db(freeSpaceMarginDb)} short; it ends ${db(marginDb)} short.`,
    );
  }

  return { dominant, detected, marginDb, freeSpaceMarginDb, pointingLossDb, sentences, text: sentences.join(' ') };
}
