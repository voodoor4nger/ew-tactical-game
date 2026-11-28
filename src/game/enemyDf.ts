/**
 * Enemy direction finding: how the enemy finds the player's teams.
 *
 * A team that only listens gives the enemy nothing to find. Every transmission
 * does: a cue, a fix report, and above all jamming. Each enemy DF site that hears
 * the transmission takes a bearing on it, with the same error model as the player's
 * own DF sets (src/df/bearing.ts). The enemy combines the bearings of the last few
 * minutes into a fix with the same estimator (src/df/fix.ts). When that fix is
 * tight enough the enemy acts on it: fire arrives at the fix after a delay, and
 * hits the team if it is still within the lethal radius of that point.
 *
 * Pure: the mission simulation supplies link budgets and applies the results.
 */
import type { EnemyDfSettings, EnemyDfSite } from '../data/types';
import { SITE_BIAS_SIGMA_DEG, bearingNoiseZ, bearingSigmaDeg, siteBiasDeg } from '../df/bearing';
import type { Lob } from '../df/bearing';
import { combineBearingsBySite, solveFix } from '../df/fix';
import type { FixSolution } from '../df/fix';

export type { EnemyDfSettings, EnemyDfSite } from '../data/types';

/** Every setting of the enemy DF network, defaults filled in. */
export interface EnemyDfRules {
  readonly sites: readonly Required<Pick<EnemyDfSite, 'id' | 'xM' | 'yM' | 'antennaHeightM'>>[] & readonly EnemyDfSite[];
  readonly sigmaMinDeg: number;
  readonly kDeg: number;
  readonly snrReqDb: number;
  /**
   * Site bias of the enemy's DF sets (deg, one sigma; doubled on a path that is not clear):
   * the part of the error that repeating a bearing does not average out. The enemy allows
   * for the same amount in its fix.
   */
  readonly siteBiasSigmaDeg: number;
  readonly freqMinMhz: number;
  readonly freqMaxMhz: number;
  readonly noiseFigureDb: number;
  readonly antennaGainDbi: number;
  /** Bearings older than this are dropped (s). */
  readonly windowS: number;
  /** The enemy acts on a fix whose CEP50 is at most this (m). */
  readonly actionCepM: number;
  /** Time from the decision to act until the fire arrives (s). */
  readonly reactionDelayS: number;
  /** A team within this distance of the point fired at is hit (m). */
  readonly lethalRadiusM: number;
  /** While a team jams, each site takes a bearing on it this often (s). */
  readonly jamBearingIntervalS: number;
  /** What a hit does to the team. */
  readonly penalty: 'relocate' | 'lost';
}

export const ENEMY_DF_DEFAULTS: Omit<EnemyDfRules, 'sites'> = {
  sigmaMinDeg: 6,
  kDeg: 60,
  snrReqDb: 8,
  siteBiasSigmaDeg: 1.5,
  freqMinMhz: 20,
  freqMaxMhz: 3000,
  noiseFigureDb: 8,
  antennaGainDbi: 2,
  windowS: 300,
  actionCepM: 400,
  reactionDelayS: 300,
  lethalRadiusM: 250,
  jamBearingIntervalS: 10,
  penalty: 'relocate',
};
/** Antenna height of an enemy DF site that gives none (m). */
export const ENEMY_DF_DEFAULT_ANTENNA_HEIGHT_M = 10;

/** The radio a team uses for cues and reports: a 5 W VHF set. */
export const OWN_RADIO = {
  freqMhz: 46,
  txPowerDbm: 37,
  antennaGainDbi: 0,
  antennaHeightM: 3,
  bandwidthHz: 25_000,
} as const;

export function enemyDfRules(settings: EnemyDfSettings): EnemyDfRules {
  return {
    ...ENEMY_DF_DEFAULTS,
    ...Object.fromEntries(Object.entries(settings).filter(([key, value]) => key !== 'sites' && value !== undefined)),
    sites: settings.sites.map((site) => ({ ...site, antennaHeightM: site.antennaHeightM ?? ENEMY_DF_DEFAULT_ANTENNA_HEIGHT_M })),
  } as EnemyDfRules;
}

/** What one site needs to know to take a bearing on a transmission. */
export interface EnemyBearingRequest {
  readonly missionSeed: number;
  readonly siteId: string;
  readonly siteXM: number;
  readonly siteYM: number;
  readonly teamId: string;
  /** True bearing from the site to the transmitter (deg). */
  readonly trueBearingDeg: number;
  /** SNR of the transmission at the site (dB) and whether the path is clear. */
  readonly snrDb: number;
  readonly losClear: boolean;
  readonly timeS: number;
  /** Distinguishes bearings taken in the same tick. */
  readonly serial: number;
}

/**
 * The bearing an enemy site takes, or null when the transmission is too weak
 * there. Stored as a `Lob` (team = the site, track = the player's team) so the
 * player's own fix estimator can be used on it.
 */
export function enemyBearing(
  request: EnemyBearingRequest,
  rules: Pick<EnemyDfRules, 'sigmaMinDeg' | 'kDeg' | 'snrReqDb' | 'siteBiasSigmaDeg'>,
): Omit<Lob, 'id'> | null {
  if (!(request.snrDb >= rules.snrReqDb)) return null;
  const sigmaDeg = bearingSigmaDeg(request.snrDb, rules);
  const biasDeg =
    (siteBiasDeg(request.missionSeed, request.siteId, request.teamId, request.losClear) * rules.siteBiasSigmaDeg) / SITE_BIAS_SIGMA_DEG;
  const z = bearingNoiseZ(request.missionSeed, request.siteId, request.teamId, request.serial);
  const bearingDeg = (((request.trueBearingDeg + biasDeg + sigmaDeg * z) % 360) + 360) % 360;
  return {
    teamId: request.siteId,
    trackId: request.teamId,
    timeS: request.timeS,
    originXM: request.siteXM,
    originYM: request.siteYM,
    bearingDeg,
    sigmaDeg,
    snrDb: request.snrDb,
    manual: false,
    quality: request.losClear ? 'good' : 'degraded',
    truthEmitterId: request.teamId,
  };
}

/** The bearings still inside the enemy's window at `nowS`. */
export function recentEnemyBearings<T extends { readonly timeS: number }>(bearings: readonly T[], nowS: number, windowS: number): T[] {
  return bearings.filter((bearing) => nowS - bearing.timeS <= windowS);
}

/** The enemy's fix on a team from its recent bearings (at least two sites), or null. */
export function enemyFix(bearings: readonly Lob[], nowS: number, windowS: number, siteBiasSigmaDeg: number): FixSolution | null {
  const recent = recentEnemyBearings(bearings, nowS, windowS);
  if (recent.length < 2) return null;
  // Repeats from one site average out the random error, never the site bias.
  return solveFix(combineBearingsBySite(recent, siteBiasSigmaDeg));
}

/**
 * How close the enemy is to acting on a team, 0 .. 1: 0 when nobody has heard it,
 * a little when sites have bearings but no fix, then actionCep / CEP, 1 when the
 * fix is tight enough to act on.
 */
export function enemyThreatLevel(sitesWithBearings: number, fix: Pick<FixSolution, 'cep50M'> | null, actionCepM: number): number {
  if (sitesWithBearings <= 0) return 0;
  if (fix === null) return 0.1;
  if (!(fix.cep50M > 0)) return 1;
  return Math.min(1, Math.max(0.15, actionCepM / fix.cep50M));
}

/** True when fire on (strikeXM, strikeYM) hits something at (xM, yM). */
export function strikeHits(strikeXM: number, strikeYM: number, xM: number, yM: number, lethalRadiusM: number): boolean {
  return Math.hypot(strikeXM - xM, strikeYM - yM) <= lethalRadiusM;
}

/** What the enemy knows about one of the player's teams, for the team panel. */
export interface EnemyDfTeamStatus {
  /** Sites that have a bearing on the team inside the window. */
  readonly sitesWithBearings: number;
  readonly bearingCount: number;
  /** CEP50 of the enemy's fix (m), or null without one. */
  readonly fixCepM: number | null;
  /** Seconds until fire arrives, or null when none is on its way. */
  readonly strikeInS: number | null;
  /** 0 .. 1, see `enemyThreatLevel`. */
  readonly level: number;
}

/** Short text of the enemy's knowledge of a team. */
export function enemyDfText(status: EnemyDfTeamStatus): string {
  if (status.strikeInS !== null) return `ENEMY FIRE in ${Math.ceil(status.strikeInS)} s: move`;
  if (status.sitesWithBearings === 0) return 'not heard';
  if (status.fixCepM === null) return `heard by ${status.sitesWithBearings} DF site`;
  return `enemy fix ±${Math.round(status.fixCepM / 10) * 10} m`;
}
