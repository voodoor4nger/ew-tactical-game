/**
 * Lines of bearing (LOBs): when one can be taken and how wrong it is. Pure and
 * deterministic: the error of a bearing is a function of the mission seed, the
 * team, the emitter and the time, never of call order.
 */
import { hopChannelIndex, transmitOverlapS } from '../sim/emitters';
import type { SimEmitter } from '../sim/emitters';
import { hashText, normal01, streamSeed } from '../sim/random';

/** Error-model parameters of a DF-capable kit item. */
export interface DfParams {
  /** Best achievable standard deviation at high SNR (deg). */
  readonly sigmaMinDeg: number;
  /** Numerator of the SNR-limited term (deg). */
  readonly kDeg: number;
}

/** Integration window of one bearing (s). */
export const DF_INTEGRATION_S = 0.5;
/** Standard deviation of the fixed site bias on a clear path (deg). */
export const SITE_BIAS_SIGMA_DEG = 3;
/** Site bias multiplier on a path that is not `losClear` (a diffracted path arrives from the crest). */
export const NON_LOS_BIAS_FACTOR = 2;
/** LOBs fade on the map over this much mission time (s). */
export const LOB_FADE_S = 300;

export type BearingQuality = 'good' | 'degraded';

/** A line of bearing taken by a team on a track. */
export interface Lob {
  /** L1, L2, ... */
  readonly id: string;
  readonly teamId: string;
  readonly trackId: string;
  readonly timeS: number;
  /** Team position when the bearing was taken (m). */
  readonly originXM: number;
  readonly originYM: number;
  /** Measured bearing (deg clockwise from north). */
  readonly bearingDeg: number;
  /** One-sigma uncertainty the kit reports (deg): the random part only. */
  readonly sigmaDeg: number;
  readonly snrDb: number;
  /** True for a manual bearing (the antenna azimuth the operator chose). */
  readonly manual: boolean;
  /**
   * What the DF set reports about the wavefront: 'good' on a clear path, 'degraded'
   * when the path is not `losClear` (the signal arrives bent over a crest, so the
   * bearing may be several degrees off). The fix gives degraded bearings less weight.
   */
  readonly quality: BearingQuality;
  /** Ground truth for the debrief only: the emitter the bearing was taken on. */
  readonly truthEmitterId: string;
}

/**
 * Random bearing error (one sigma, deg):
 *
 *   sigma = max(sigma_min, k / sqrt(SNR_linear))
 *
 * so the error grows as the SNR drops and bottoms out at the kit's best figure.
 */
export function bearingSigmaDeg(snrDb: number, params: DfParams): number {
  const snrLinear = 10 ** (snrDb / 10);
  return Math.max(params.sigmaMinDeg, params.kDeg / Math.sqrt(snrLinear));
}

/**
 * Site bias (deg): a fixed offset per (team, emitter) pair drawn from
 * N(0, SITE_BIAS_SIGMA_DEG), doubled when the path is not `losClear`.
 */
export function siteBiasDeg(missionSeed: number, teamId: string, emitterId: string, losClear: boolean): number {
  const z = normal01(streamSeed(missionSeed, 'site-bias'), hashText(teamId), hashText(emitterId));
  return SITE_BIAS_SIGMA_DEG * z * (losClear ? 1 : NON_LOS_BIAS_FACTOR);
}

/** Standard normal deviate of one bearing: per (team, emitter, tick). */
export function bearingNoiseZ(missionSeed: number, teamId: string, emitterId: string, tickIndex: number): number {
  return normal01(streamSeed(missionSeed, 'bearing-noise'), hashText(teamId), hashText(emitterId), tickIndex);
}

/**
 * Share of the integration window [timeS - DF_INTEGRATION_S, timeS] during which
 * the emitter was on the air on a frequency inside the receiver's instantaneous
 * bandwidth (centred on the tuned frequency). A fixed-frequency signal must lie
 * wholly inside the IBW; of a hopper only the dwells whose channel lands inside
 * the IBW count.
 */
export function dfOnAirFraction(emitter: SimEmitter, centerMhz: number, ibwMhz: number, timeS: number): number {
  const fromS = Math.max(0, timeS - DF_INTEGRATION_S);
  const windowS = DF_INTEGRATION_S;
  const halfIbwMhz = ibwMhz / 2;
  const halfBandwidthMhz = emitter.bandwidthHz / 2e6;
  const inside = (freqMhz: number): boolean => Math.abs(freqMhz - centerMhz) + halfBandwidthMhz <= halfIbwMhz + 1e-9;

  if (emitter.hopSet === null) {
    if (!inside(emitter.freqMhz)) return 0;
    return transmitOverlapS(emitter.schedule, fromS, timeS) / windowS;
  }
  const hopSet = emitter.hopSet;
  const dwellS = hopSet.dwellMs / 1000;
  let onS = 0;
  const firstHop = Math.floor(fromS / dwellS + 1e-9);
  for (let hop = firstHop; hop * dwellS < timeS - 1e-9; hop += 1) {
    if (!inside(hopSet.channelsMhz[hopChannelIndex(hopSet, hop)])) continue;
    onS += transmitOverlapS(emitter.schedule, Math.max(fromS, hop * dwellS), Math.min(timeS, (hop + 1) * dwellS));
  }
  return onS / windowS;
}

export type BearingFailure = 'no-df' | 'not-tuned' | 'no-signal' | 'insufficient-signal';

export const BEARING_FAILURE_TEXT: Readonly<Record<BearingFailure, string>> = {
  'no-df': 'This kit cannot take bearings',
  'not-tuned': 'Signal is outside the instantaneous bandwidth: tune to it',
  'no-signal': 'No signal: the emitter is not transmitting',
  'insufficient-signal': 'Insufficient signal',
};

export interface BearingRequest {
  readonly missionSeed: number;
  readonly teamId: string;
  readonly trackId: string;
  readonly emitter: SimEmitter;
  /** DF parameters of the team's kit, or null when it has none. */
  readonly df: (DfParams & { readonly manual: boolean }) | null;
  /** SNR the kit needs for a bearing (dB). */
  readonly snrReqDb: number;
  /** Receiver tuning: centre frequency and instantaneous bandwidth (MHz). */
  readonly centerMhz: number;
  readonly ibwMhz: number;
  readonly timeS: number;
  readonly tickIndex: number;
  readonly originXM: number;
  readonly originYM: number;
  /** True bearing from the team to the emitter now (deg). */
  readonly trueBearingDeg: number;
  /** Antenna azimuth of a manual DF set (deg): what a manual bearing records. */
  readonly antennaAzimuthDeg: number;
  /** SNR of the link while the emitter transmits (dB), and whether the path is losClear. */
  readonly linkSnrDb: number;
  readonly losClear: boolean;
}

export type BearingOutcome =
  | { readonly ok: true; readonly lob: Omit<Lob, 'id'> }
  | { readonly ok: false; readonly reason: BearingFailure; readonly snrDb: number | null };

function wrapDeg(angleDeg: number): number {
  const wrapped = angleDeg % 360;
  return wrapped < 0 ? wrapped + 360 : wrapped;
}

/**
 * Tries to take a bearing.
 *
 * The signal must be inside the receiver's IBW and on the air during the
 * integration window. The effective SNR is the link SNR reduced by the share of
 * the window the signal was actually received (a short burst or a hopper that
 * mostly lands outside the IBW delivers less energy); below the kit's required
 * SNR there is no bearing.
 *
 * Instantaneous DF measures the true bearing; manual DF records the antenna
 * azimuth the operator has chosen. Both then get the site bias of the pair and a
 * random error of `bearingSigmaDeg`.
 */
export function takeBearing(request: BearingRequest): BearingOutcome {
  if (request.df === null) return { ok: false, reason: 'no-df', snrDb: null };
  const fraction = dfOnAirFraction(request.emitter, request.centerMhz, request.ibwMhz, request.timeS);
  if (!(fraction > 0)) {
    const everInside =
      request.emitter.hopSet === null
        ? Math.abs(request.emitter.freqMhz - request.centerMhz) + request.emitter.bandwidthHz / 2e6 <= request.ibwMhz / 2 + 1e-9
        : Array.from(request.emitter.hopSet.channelsMhz).some(
            (channelMhz) => Math.abs(channelMhz - request.centerMhz) + request.emitter.bandwidthHz / 2e6 <= request.ibwMhz / 2 + 1e-9,
          );
    return { ok: false, reason: everInside ? 'no-signal' : 'not-tuned', snrDb: null };
  }
  const snrDb = request.linkSnrDb + 10 * Math.log10(Math.min(1, fraction));
  if (snrDb < request.snrReqDb) return { ok: false, reason: 'insufficient-signal', snrDb };

  const sigmaDeg = bearingSigmaDeg(snrDb, request.df);
  const biasDeg = siteBiasDeg(request.missionSeed, request.teamId, request.emitter.id, request.losClear);
  const z = bearingNoiseZ(request.missionSeed, request.teamId, request.emitter.id, request.tickIndex);
  const baseDeg = request.df.manual ? request.antennaAzimuthDeg : request.trueBearingDeg;
  return {
    ok: true,
    lob: {
      teamId: request.teamId,
      trackId: request.trackId,
      timeS: request.timeS,
      originXM: request.originXM,
      originYM: request.originYM,
      bearingDeg: wrapDeg(baseDeg + biasDeg + sigmaDeg * z),
      sigmaDeg,
      snrDb,
      manual: request.df.manual,
      quality: request.losClear ? 'good' : 'degraded',
      truthEmitterId: request.emitter.id,
    },
  };
}

/** Opacity of a LOB on the map by its age: 1 when fresh, fading to a faint floor at LOB_FADE_S. */
export function lobOpacity(ageS: number): number {
  if (!(ageS > 0)) return 1;
  return Math.max(0.15, 1 - (0.85 * ageS) / LOB_FADE_S);
}
