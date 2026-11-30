import { describe, expect, it } from 'vitest';
import type { Lob } from '../src/df/bearing';
import { CHI2_95_2DOF, MIN_PARALLAX_CHI2, ellipseContains, fixBearingOf, fixFromLobs, lobsForFix, parallaxChi2, solveFix } from '../src/df/fix';
import type { FixBearing } from '../src/df/fix';
import { crossingAngleDeg, gdopMPerDeg } from '../src/df/gdop';
import { normal01 } from '../src/sim/random';

const TRUTH = { xM: 7000, yM: 6000 };

/** True bearing from an origin to the truth (deg clockwise from north, +y south). */
function trueBearingDeg(originXM: number, originYM: number, target = TRUTH): number {
  return ((Math.atan2(target.xM - originXM, originYM - target.yM) * 180) / Math.PI + 360) % 360;
}

function bearing(originXM: number, originYM: number, errorDeg = 0, sigmaDeg = 2): FixBearing {
  return { originXM, originYM, bearingDeg: trueBearingDeg(originXM, originYM) + errorDeg, sigmaDeg };
}

const SITES: Array<[number, number]> = [
  [1000, 12_000],
  [13_000, 11_000],
  [8000, 500],
  [2000, 2000],
  [12_000, 3000],
];

describe('fix estimator', () => {
  it('[spec] perfect bearings from three sensors recover the truth within 1 m', () => {
    const fix = solveFix(SITES.slice(0, 3).map(([x, y]) => bearing(x, y)));
    expect(fix).not.toBeNull();
    expect(Math.hypot(fix!.xM - TRUTH.xM, fix!.yM - TRUTH.yM)).toBeLessThan(1);
    expect(fix!.bearingCount).toBe(3);
    // also for other targets and site sets
    for (const target of [{ xM: 500, yM: 14_000 }, { xM: 15_000, yM: 200 }, { xM: 9000, yM: 9000 }]) {
      const perfect = SITES.map(([x, y]) => ({ originXM: x, originYM: y, bearingDeg: trueBearingDeg(x, y, target), sigmaDeg: 3 }));
      const solved = solveFix(perfect)!;
      expect(Math.hypot(solved.xM - target.xM, solved.yM - target.yM)).toBeLessThan(1);
    }
  });

  it('[spec] the ellipse shrinks as more bearings are added', () => {
    let previousArea = Infinity;
    for (let count = 2; count <= SITES.length; count += 1) {
      const fix = solveFix(SITES.slice(0, count).map(([x, y]) => bearing(x, y)))!;
      expect(fix.areaKm2).toBeLessThan(previousArea);
      expect(fix.semiMajorM).toBeGreaterThanOrEqual(fix.semiMinorM);
      previousArea = fix.areaKm2;
    }
    // a repeat from the same place helps too
    const two = solveFix([bearing(1000, 12_000), bearing(13_000, 11_000)])!;
    const three = solveFix([bearing(1000, 12_000), bearing(13_000, 11_000), bearing(13_000, 11_000)])!;
    expect(three.areaKm2).toBeLessThan(two.areaKm2);
  });

  it('[spec] a crossing angle under 10 degrees gives an ellipse axis ratio above 5', () => {
    // Two sites close together, far from the target: nearly parallel bearings.
    const shallow = [bearing(1000, 14_000), bearing(2200, 14_600)];
    const crossing = crossingAngleDeg(shallow);
    expect(crossing).toBeLessThan(10);
    const fix = solveFix(shallow)!;
    expect(fix.crossingAngleDeg).toBeCloseTo(crossing, 9);
    expect(fix.semiMajorM / fix.semiMinorM).toBeGreaterThan(5);
    // the long axis points along the bearings
    const along = trueBearingDeg(1600, 14_300) % 180;
    const offAxis = Math.abs(((fix.orientationDeg - along + 90) % 180) - 90);
    expect(offAxis).toBeLessThan(10);
    // right-angle geometry at the same ranges is far better
    const square = solveFix([bearing(7000, 14_000), bearing(15_000, 6000)])!;
    expect(square.crossingAngleDeg).toBeCloseTo(90, 6);
    expect(square.semiMajorM / square.semiMinorM).toBeLessThan(1.5);
    expect(fix.gdopMPerDeg).toBeGreaterThan(3 * square.gdopMPerDeg);
  });

  it('has no solution without two different lines', () => {
    expect(solveFix([])).toBeNull();
    expect(solveFix([bearing(1000, 1000)])).toBeNull();
    expect(solveFix([bearing(1000, 1000), bearing(1000, 1000)])).toBeNull();
    const parallel = [
      { originXM: 0, originYM: 0, bearingDeg: 90, sigmaDeg: 2 },
      { originXM: 0, originYM: 1000, bearingDeg: 90, sigmaDeg: 2 },
    ];
    expect(solveFix(parallel)).toBeNull();
  });

  it('weights by 1 / sigma^2: an accurate bearing pulls the fix towards its line', () => {
    const good = bearing(1000, 12_000, 0, 1);
    const alsoGood = bearing(8000, 500, 0, 1);
    const badEqual = bearing(13_000, 11_000, 6, 1);
    const badLoose = bearing(13_000, 11_000, 6, 20);
    const equal = solveFix([good, alsoGood, badEqual])!;
    const loose = solveFix([good, alsoGood, badLoose])!;
    const miss = (fix: { xM: number; yM: number }) => Math.hypot(fix.xM - TRUTH.xM, fix.yM - TRUTH.yM);
    expect(miss(loose)).toBeLessThan(miss(equal) / 5);
  });

  it('the 95 % ellipse contains the truth about 95 % of the time for unbiased bearings', () => {
    const sigmaDeg = 3;
    let inside = 0;
    let cepInside = 0;
    const trials = 2000;
    for (let trial = 0; trial < trials; trial += 1) {
      const noisy = SITES.slice(0, 3).map(([x, y], index) => bearing(x, y, sigmaDeg * normal01(321, trial, index), sigmaDeg));
      const fix = solveFix(noisy)!;
      if (ellipseContains(fix, TRUTH.xM, TRUTH.yM)) inside += 1;
      if (Math.hypot(fix.xM - TRUTH.xM, fix.yM - TRUTH.yM) <= fix.cep50M) cepInside += 1;
    }
    expect(inside / trials).toBeGreaterThan(0.92);
    expect(inside / trials).toBeLessThan(0.98);
    expect(cepInside / trials).toBeGreaterThan(0.4);
    expect(cepInside / trials).toBeLessThan(0.6);
  });

  it('ellipse axes follow from the covariance, and containment is the Mahalanobis test', () => {
    const fix = solveFix(SITES.slice(0, 3).map(([x, y]) => bearing(x, y)))!;
    const trace = fix.covXX + fix.covYY;
    expect((fix.semiMajorM ** 2 + fix.semiMinorM ** 2) / CHI2_95_2DOF).toBeCloseTo(trace, 3);
    expect(fix.areaKm2).toBeCloseTo((Math.PI * fix.semiMajorM * fix.semiMinorM) / 1e6, 12);
    expect(ellipseContains(fix, fix.xM, fix.yM)).toBe(true);
    // just inside and just outside along the major axis
    const angle = (fix.orientationDeg * Math.PI) / 180;
    const ux = Math.sin(angle);
    const uy = -Math.cos(angle);
    expect(ellipseContains(fix, fix.xM + 0.99 * fix.semiMajorM * ux, fix.yM + 0.99 * fix.semiMajorM * uy)).toBe(true);
    expect(ellipseContains(fix, fix.xM + 1.01 * fix.semiMajorM * ux, fix.yM + 1.01 * fix.semiMajorM * uy)).toBe(false);
    expect(gdopMPerDeg(SITES.slice(0, 3).map(([x, y]) => bearing(x, y)), fix.xM, fix.yM)).toBeCloseTo(fix.gdopMPerDeg, 9);
  });
});

describe('fixes from stored bearings', () => {
  const lob = (id: string, site: number, timeS: number): Lob => ({
    id,
    teamId: `S${site + 1}`,
    trackId: 'T1',
    timeS,
    originXM: SITES[site][0],
    originYM: SITES[site][1],
    bearingDeg: trueBearingDeg(SITES[site][0], SITES[site][1]),
    sigmaDeg: 2,
    snrDb: 30,
    manual: false,
    quality: 'good',
    truthEmitterId: 'E1',
  });

  it('uses only the bearings within the time window of the newest one', () => {
    const lobs = [lob('L1', 0, 10), lob('L2', 1, 100), lob('L3', 2, 130), lob('L4', 3, 155)];
    expect(lobsForFix(lobs).map((entry) => entry.id)).toEqual(['L2', 'L3', 'L4']);
    expect(lobsForFix(lobs, 30).map((entry) => entry.id)).toEqual(['L3', 'L4']);
    const fix = fixFromLobs(lobs)!;
    expect(fix.lobIds).toEqual(['L2', 'L3', 'L4']);
    expect(fix.timeS).toBe(155);
    expect(Math.hypot(fix.xM - TRUTH.xM, fix.yM - TRUTH.yM)).toBeLessThan(1);
    expect(fixFromLobs([lob('L1', 0, 10), lob('L2', 1, 200)])).toBeNull(); // only one left in the window
    expect(fixFromLobs([])).toBeNull();
  });

  it('widens each bearing by the site-bias allowance', () => {
    expect(fixBearingOf(lob('L1', 0, 0)).sigmaDeg).toBeCloseTo(Math.hypot(2, 3), 12);
    expect(fixBearingOf(lob('L1', 0, 0), 0).sigmaDeg).toBe(2);
  });
});

describe('fixes in the mission state', () => {
  it('keeps a current fix per track and one nomination per track', async () => {
    const { MissionState } = await import('../src/game/missionState');
    const { trackFixText } = await import('../src/spectrum/signalList');
    const state = new MissionState();
    let changes = 0;
    state.on('fixesChanged', () => {
      changes += 1;
    });
    const solution = { ...solveFix(SITES.slice(0, 3).map(([x, y]) => bearing(x, y)))!, timeS: 120, lobIds: ['L1', 'L2', 'L3'] };
    expect(state.nominateFix('T1', 130)).toBeNull();
    state.setCurrentFix('T1', solution);
    expect(state.currentFixOf('T1')).toMatchObject({ trackId: 'T1', nominated: false, timeS: 120 });
    const first = state.nominateFix('T1', 130)!;
    expect(first).toMatchObject({ id: 'F1', nominated: true, nominatedAtS: 130, aged: false });
    const second = state.nominateFix('T1', 200)!;
    expect(second.id).toBe('F2');
    expect(state.nominatedFixes.map((fix) => fix.id)).toEqual(['F2']); // the latest replaces the earlier one
    state.ageNominatedFixes(['T1']);
    expect(state.nominatedFixOf('T1')?.aged).toBe(true);
    state.setCurrentFix('T1', null);
    expect(state.currentFixOf('T1')).toBeNull();
    expect(changes).toBe(5);
    state.reset();
    expect(state.nominatedFixes.length).toBe(0);

    expect(trackFixText(0, null, null)).toBe('no bearings');
    expect(trackFixText(1, null, null)).toContain('no fix yet');
    const shallow = { ...first, crossingAngleDeg: 12 };
    expect(trackFixText(2, shallow, null)).toContain('WARNING shallow crossing');
    expect(trackFixText(3, first, first)).toContain('nominated F1');
    expect(trackFixText(3, first, first)).not.toContain('WARNING');
  });
});

describe('repeated bearings from one site', () => {
  const lobAt = (id: string, site: number, errorDeg: number, timeS: number): Lob => ({
    id, teamId: `S${site + 1}`, trackId: 'T1', timeS, originXM: SITES[site][0], originYM: SITES[site][1],
    bearingDeg: trueBearingDeg(SITES[site][0], SITES[site][1]) + errorDeg, sigmaDeg: 2, snrDb: 30, manual: false, quality: 'good', truthEmitterId: 'E1',
  });

  it('are combined into one bearing whose sigma never drops below the bias allowance', async () => {
    const { combineBearingsBySite } = await import('../src/df/fix');
    const many = Array.from({ length: 10 }, (_, i) => lobAt(`L${i}`, 0, i % 2 === 0 ? 1 : -1, 100 + i));
    const [combined] = combineBearingsBySite(many);
    expect(combineBearingsBySite(many).length).toBe(1);
    expect(combined.bearingDeg).toBeCloseTo(trueBearingDeg(SITES[0][0], SITES[0][1]), 6);
    expect(combined.sigmaDeg).toBeCloseTo(Math.sqrt(4 / 10 + 9), 9);
    expect(combineBearingsBySite([many[0]])[0].sigmaDeg).toBeCloseTo(Math.hypot(2, 3), 9);
    // wraps correctly around north
    const north = [{ ...many[0], bearingDeg: 359 }, { ...many[1], bearingDeg: 1 }];
    const mean = combineBearingsBySite(north)[0].bearingDeg;
    expect(Math.min(mean, 360 - mean)).toBeLessThan(1e-6);
  });

  it('do not shrink the ellipse around a biased position: ten bearings per site are barely better than one', () => {
    const one = fixFromLobs([lobAt('A', 0, 0, 100), lobAt('B', 1, 0, 100)])!;
    const ten = fixFromLobs([
      ...Array.from({ length: 10 }, (_, i) => lobAt(`A${i}`, 0, 0, 100 + i)),
      ...Array.from({ length: 10 }, (_, i) => lobAt(`B${i}`, 1, 0, 100 + i)),
    ])!;
    expect(ten.bearingCount).toBe(2);
    expect(ten.areaKm2).toBeLessThan(one.areaKm2);
    expect(ten.areaKm2).toBeGreaterThan(0.6 * one.areaKm2);
    // a third site is what really helps
    const three = fixFromLobs([lobAt('A', 0, 0, 100), lobAt('B', 1, 0, 100), lobAt('C', 2, 0, 100)])!;
    expect(three.areaKm2).toBeLessThan(ten.areaKm2);
    // one site alone gives no fix, however many bearings
    expect(fixFromLobs(Array.from({ length: 5 }, (_, i) => lobAt(`A${i}`, 0, 0, 100 + i)))).toBeNull();
  });
});

describe('bearing quality', () => {
  it('a bearing on a path that is not clear is reported as degraded, and the fix trusts it less', async () => {
    const { takeBearing } = await import('../src/df/bearing');
    const { biasAllowanceOf, combineBearingsBySite } = await import('../src/df/fix');
    const emitter = {
      id: 'E1', label: 'E1', side: 'enemy' as const, threatId: 'MAGPIE-3', signalType: 'datalink', xM: 5000, yM: 5000,
      antennaHeightM: 8, antennaGainDbi: 3, txPowerDbm: 43, bandwidthHz: 200_000, freqMhz: 350, hopSet: null,
      schedule: new Float64Array([0, 1200]), path: null,
    };
    const request = {
      missionSeed: 1, teamId: 'S1', trackId: 'T1', emitter, df: { sigmaMinDeg: 2, kDeg: 30, manual: false }, snrReqDb: 8,
      centerMhz: 350, ibwMhz: 5, timeS: 100, tickIndex: 2000, originXM: 1000, originYM: 1000,
      trueBearingDeg: 135, antennaAzimuthDeg: 0, linkSnrDb: 30,
    };
    const clear = takeBearing({ ...request, losClear: true });
    const bent = takeBearing({ ...request, losClear: false });
    if (!clear.ok || !bent.ok) throw new Error('expected bearings');
    expect(clear.lob.quality).toBe('good');
    expect(bent.lob.quality).toBe('degraded');
    expect(biasAllowanceOf(clear.lob)).toBe(3);
    expect(biasAllowanceOf(bent.lob)).toBe(6);
    const good = combineBearingsBySite([{ ...clear.lob, id: 'L1' }])[0];
    const degraded = combineBearingsBySite([{ ...bent.lob, id: 'L1' }])[0];
    expect(good.sigmaDeg).toBeCloseTo(Math.hypot(2, 3), 9);
    expect(degraded.sigmaDeg).toBeCloseTo(Math.hypot(2, 6), 9);
    // one degraded bearing in a site's group makes the group degraded
    const mixed = combineBearingsBySite([{ ...clear.lob, id: 'L1' }, { ...bent.lob, id: 'L2' }])[0];
    expect(mixed.sigmaDeg).toBeCloseTo(Math.hypot(Math.sqrt(2), 6), 9);
  });
});

describe('a running fix by one platform on the move', () => {
  /** A bearing by team S9 from a point on its flight path, with a given error. */
  function flown(index: number, originXM: number, originYM: number, errorDeg: number): Lob {
    return {
      id: `L${index}`,
      trackId: 'T1',
      teamId: 'S9',
      truthEmitterId: 'E1',
      timeS: 100 + index * 5,
      originXM,
      originYM,
      bearingDeg: (trueBearingDeg(originXM, originYM) + errorDeg + 360) % 360,
      sigmaDeg: 4,
      snrDb: 20,
      quality: 'good',
    } as Lob;
  }
  /** Seeded errors of about 5 degrees (4 random, 3 site bias). */
  const errorDeg = (seed: number, index: number): number => 5 * normal01(seed, index, 77);

  it('measures how clearly bearings cross: nothing for parallel ones, a lot for a wide baseline', () => {
    const parallel: FixBearing[] = [
      { originXM: 0, originYM: 0, bearingDeg: 40, sigmaDeg: 5 },
      { originXM: 500, originYM: 0, bearingDeg: 40, sigmaDeg: 5 },
    ];
    // Whatever point is offered, parallel bearings are explained as well without it.
    expect(parallaxChi2(parallel, 3000, -3000)).toBeLessThanOrEqual(1e-9);
    // Two bearings 30 degrees apart, 5 degrees each: (30 / (5 sqrt 2))^2 = 18.
    const crossing: FixBearing[] = [bearing(1000, 12_000, 0, 5), bearing(4300, 12_000, 0, 5)];
    const angleDeg = Math.abs(crossing[0].bearingDeg - crossing[1].bearingDeg);
    expect(parallaxChi2(crossing, TRUTH.xM, TRUTH.yM)).toBeCloseTo(angleDeg ** 2 / 50, 6);
    expect(MIN_PARALLAX_CHI2).toBe(9);
  });

  it('flying straight at the emitter gives no fix: the bearings do not cross', () => {
    // 800 m flown towards an emitter 6 km away: under a degree of parallax, 5 degrees of error.
    let refused = 0;
    let unguardedBad = 0;
    for (let seed = 1; seed <= 40; seed += 1) {
      const lobs: Lob[] = [];
      for (let i = 0; i < 7; i += 1) lobs.push(flown(i, 3000 + i * 80, 10_500 - i * 100, errorDeg(seed, i)));
      if (fixFromLobs(lobs) === null) refused += 1;
      // Without the check the same bearings "meet" somewhere, and far too often the 95 % ellipse there misses the emitter.
      const unguarded = fixFromLobs(lobs, 60, 0);
      if (unguarded !== null && !ellipseContains(unguarded, TRUTH.xM, TRUTH.yM)) unguardedBad += 1;
    }
    expect(refused).toBeGreaterThanOrEqual(36);
    // A 95 % ellipse may miss 2 times in 40.
    expect(unguardedBad).toBeGreaterThanOrEqual(5);
  });

  it('flying across in front of it gives a fix, and the ellipse is honest', () => {
    let fixes = 0;
    let inside = 0;
    for (let seed = 1; seed <= 60; seed += 1) {
      const lobs: Lob[] = [];
      // 1.5 km across, 3 km short of the emitter.
      for (let i = 0; i < 12; i += 1) lobs.push(flown(i, 6200 + i * 131, 9000, errorDeg(seed, i)));
      const fix = fixFromLobs(lobs);
      if (fix === null) continue;
      fixes += 1;
      if (ellipseContains(fix, TRUTH.xM, TRUTH.yM)) inside += 1;
    }
    expect(fixes).toBeGreaterThanOrEqual(45);
    expect(inside / fixes).toBeGreaterThan(0.85);
  });

  it('teams at separate sites are not held to it', () => {
    // A shallow crossing from two ground sites: a long ellipse, but a fix as before.
    const lobs = [
      { ...flown(0, 1000, 12_000, 0), teamId: 'S1' },
      { ...flown(1, 2200, 12_000, 0), teamId: 'S2' },
    ] as Lob[];
    const fix = fixFromLobs(lobs)!;
    expect(fix).not.toBeNull();
    expect(parallaxChi2(lobs.map((lob) => fixBearingOf(lob)), fix.xM, fix.yM)).toBeLessThan(MIN_PARALLAX_CHI2);
    expect(fixFromLobs(lobs.map((lob) => ({ ...lob, teamId: 'S1' })))).toBeNull();
  });
});
