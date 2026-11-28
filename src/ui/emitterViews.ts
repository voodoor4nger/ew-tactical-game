/**
 * What the UI shows about the scenario emitters: the view model shared by the map
 * markers, the link lines and the sidebar "Detections" list. Pure functions (no
 * DOM, no PixiJS, no sim calls), so the visibility rule is unit-tested.
 *
 * The rule: an emitter is shown only while at least one sensor detects it, or
 * while the ground-truth toggle is on. `buildEmitterViews` returns views for the
 * shown emitters ONLY, so a view that draws from it cannot leak a hidden one.
 */
import type { Emitter, ThreatType } from '../data/types';
import type { DetectionState } from '../sim/detection';
import { NO_VALUE_TEXT, formatPd, formatSnrDb } from './statusBar';

/** One shown emitter with everything the views print about it. */
export interface EmitterView {
  readonly emitter: Emitter;
  /** The emitter's threat type is airborne. */
  readonly airborne: boolean;
  /** Antenna height above ground of the emitter's threat type (m). */
  readonly antennaHeightM: number;
  /** Detected by at least one sensor. False only for emitters shown by ground truth. */
  readonly detected: boolean;
  /** The best sensor (see `EmitterDetection.bestSensorId`); null when no sensor is in band. */
  readonly bestSensorId: string | null;
  /** SNR of the best sensor's link (dB); -Infinity when there is none. */
  readonly bestSnrDb: number;
  /** Pd of the best sensor's link; 0 when there is none. */
  readonly bestPd: number;
  /** bestSnrDb minus the best sensor's required SNR (dB); NaN when there is no best sensor. */
  readonly marginDb: number;
  /** Ids of the sensors that detect the emitter, in sensor order. */
  readonly detectingSensorIds: readonly string[];
  /** Number of sensors evaluated against the emitter (0 = none placed). */
  readonly sensorCount: number;
}

/** A sensor that detects an emitter: one link line on the map. */
export interface DetectionLink {
  readonly sensorId: string;
  readonly emitterId: string;
  /** The sensor is the emitter's best sensor (the one named in its label). */
  readonly best: boolean;
}

/** The texts of one emitter for the map label and the list row. */
export interface EmitterReadout {
  /** The emitter label, for example "MAGPIE-3 / E2". */
  readonly title: string;
  /** Best sensor id, or "–". */
  readonly sensorText: string;
  /** SNR at the best sensor, "14.2 dB", or "–". */
  readonly snrText: string;
  /** Pd at the best sensor, "0.94", or "–". */
  readonly pdText: string;
  /** Margin to the required SNR, "+4.2 dB" / "-13.1 dB", or "–". */
  readonly marginText: string;
  /** "airborne 120 m AGL" for an airborne emitter, else "". */
  readonly airborneText: string;
  /** "" for a detected emitter; for an undetected one why: "undetected", plus the reason when no link exists. */
  readonly statusText: string;
  /** Lines under the title on the map label. */
  readonly detailLines: readonly string[];
}

/**
 * Views of the emitters the UI may show, in emitter order: the detected ones, or
 * every emitter when `groundTruthEnabled`. An emitter the detection state does not
 * cover counts as undetected. Emitters with an unknown threat type are treated as
 * ground emitters at height 0.
 */
export function buildEmitterViews(
  emitters: readonly Emitter[],
  threats: readonly ThreatType[],
  detections: DetectionState,
  groundTruthEnabled: boolean,
): EmitterView[] {
  const views: EmitterView[] = [];
  for (const emitter of emitters) {
    const summary = detections.emitters.find((entry) => entry.emitterId === emitter.id);
    const detected = summary?.detected === true;
    if (!detected && !groundTruthEnabled) continue;

    const pairs = detections.pairs.filter((pair) => pair.emitterId === emitter.id);
    const bestSensorId = summary?.bestSensorId ?? null;
    const bestLink = bestSensorId === null ? null : (pairs.find((pair) => pair.sensorId === bestSensorId)?.link ?? null);
    const threat = threats.find((candidate) => candidate.id === emitter.threatId);
    views.push({
      emitter,
      airborne: threat?.airborne === true,
      antennaHeightM: threat?.antennaHeightM ?? 0,
      detected,
      bestSensorId,
      bestSnrDb: summary?.bestSnrDb ?? -Infinity,
      bestPd: summary?.bestPd ?? 0,
      marginDb: bestLink === null ? Number.NaN : bestLink.snrDb - bestLink.snrReqDb,
      detectingSensorIds: pairs.filter((pair) => pair.detected).map((pair) => pair.sensorId),
      sensorCount: pairs.length,
    });
  }
  return views;
}

/** The link lines of the shown emitters: one per detecting sensor, emitters in the outer loop. */
export function detectionLinks(views: readonly EmitterView[]): DetectionLink[] {
  const links: DetectionLink[] = [];
  for (const view of views) {
    for (const sensorId of view.detectingSensorIds) {
      links.push({ sensorId, emitterId: view.emitter.id, best: sensorId === view.bestSensorId });
    }
  }
  return links;
}

/** A signed dB difference with one decimal, written like the SNR values: "+4.2 dB", "-13.1 dB". */
export function formatMarginDb(marginDb: number): string {
  if (!Number.isFinite(marginDb)) return NO_VALUE_TEXT;
  const rounded = Math.abs(marginDb).toFixed(1);
  return `${marginDb < 0 && rounded !== '0.0' ? '-' : '+'}${rounded} dB`;
}

/** The texts the map label and the list row print for one shown emitter. */
export function emitterReadout(view: EmitterView): EmitterReadout {
  const hasLink = view.bestSensorId !== null;
  const sensorText = view.bestSensorId ?? NO_VALUE_TEXT;
  const snrText = hasLink ? formatSnrDb(view.bestSnrDb) : NO_VALUE_TEXT;
  const pdText = hasLink ? formatPd(view.bestPd) : NO_VALUE_TEXT;
  const marginText = formatMarginDb(view.marginDb);
  const airborneText = view.airborne ? `airborne ${Math.round(view.antennaHeightM)} m AGL` : '';

  let statusText = '';
  const detailLines: string[] = [];
  if (view.detected) {
    detailLines.push(`${sensorText} · ${snrText}`);
  } else if (hasLink) {
    statusText = 'undetected';
    detailLines.push('undetected', `${sensorText} · ${snrText} (margin ${marginText})`);
  } else {
    statusText = view.sensorCount === 0 ? 'undetected, no sensors' : 'undetected, no sensor in band';
    detailLines.push(statusText);
  }
  if (airborneText !== '') detailLines.push(airborneText);

  return { title: view.emitter.label, sensorText, snrText, pdText, marginText, airborneText, statusText, detailLines };
}

/** "3 of 6 emitters detected": the summary line of the Detections section. */
export function detectionSummaryText(detectedCount: number, emitterCount: number): string {
  if (emitterCount === 0) return 'No emitters in this scenario';
  return `${detectedCount} of ${emitterCount} emitters detected`;
}
