import { describe, expect, it } from 'vitest';
import type { DiffractionEdge, PathProfile, Station } from '../src/data/types';
import {
  KNIFE_EDGE_MIN_V,
  MAX_DEYGOUT_EDGES,
  SPEED_OF_LIGHT_M_PER_S,
  deygoutDiffraction,
  fresnelKirchhoffV,
  knifeEdgeLossDb,
  wavelengthM,
} from '../src/rf/diffraction';
import { fresnelRadiusM, minFresnelClearance } from '../src/rf/fresnel';
import { buildPathProfile } from '../src/rf/profile';
import {
  OMNI_0_DBI,
  cellCenterM,
  evenDistancesM,
  flatTerrain,
  manualProfile,
  mulberry32,
  rollingTerrain,
  withRidges,
} from './helpers/syntheticTerrain';

/** Frequency whose wavelength is exactly 1 m. */
const FREQ_LAMBDA_1M_MHZ = 299.792458;
/** Frequency whose wavelength is exactly 0.1 m. */
const FREQ_LAMBDA_10CM_MHZ = 2997.92458;

function station(xM: number, yM: number, antennaHeightM: number): Station {
  return { xM, yM, antennaHeightM, antenna: OMNI_0_DBI };
}

// --- independent reference implementation (formulas written out, brute force) ---

function referenceJ(v: number): number {
  return v > -0.78 ? 6.9 + 20 * Math.log10(Math.sqrt((v - 0.1) ** 2 + 1) + v - 0.1) : 0;
}

interface ReferenceEdge {
  role: 'main' | 'txSide' | 'rxSide';
  sampleIndex: number;
  heightAboveRayM: number;
  v: number;
  lossDb: number;
}

function referenceBestEdge(
  profile: PathProfile,
  role: ReferenceEdge['role'],
  a: number,
  b: number,
  aElevM: number,
  bElevM: number,
  lambdaM: number,
): ReferenceEdge | null {
  let best: ReferenceEdge | null = null;
  for (let i = a + 1; i < b; i += 1) {
    const d1M = profile.distM[i] - profile.distM[a];
    const d2M = profile.distM[b] - profile.distM[i];
    const rayElevM = aElevM + ((bElevM - aElevM) * d1M) / (d1M + d2M);
    const heightAboveRayM = profile.groundElevM[i] + profile.bulgeM[i] - rayElevM;
    const v = heightAboveRayM * Math.sqrt((2 * (d1M + d2M)) / (lambdaM * d1M * d2M));
    if (best === null || v > best.v) {
      best = { role, sampleIndex: i, heightAboveRayM, v, lossDb: referenceJ(v) };
    }
  }
  return best !== null && best.v > -0.78 ? best : null;
}

function referenceDeygout(
  profile: PathProfile,
  freqMhz: number,
  maxEdges: number = 3,
): { totalLossDb: number; edges: ReferenceEdge[] } {
  const lambdaM = 299_792_458 / (freqMhz * 1e6);
  const lastIndex = profile.count - 1;
  const main = referenceBestEdge(
    profile,
    'main',
    0,
    lastIndex,
    profile.txAntennaElevM,
    profile.rxAntennaElevM,
    lambdaM,
  );
  if (main === null || maxEdges < 1) return { totalLossDb: 0, edges: [] };
  const mainElevM = profile.groundElevM[main.sampleIndex] + profile.bulgeM[main.sampleIndex];
  let txSide = referenceBestEdge(profile, 'txSide', 0, main.sampleIndex, profile.txAntennaElevM, mainElevM, lambdaM);
  let rxSide = referenceBestEdge(
    profile,
    'rxSide',
    main.sampleIndex,
    lastIndex,
    mainElevM,
    profile.rxAntennaElevM,
    lambdaM,
  );
  if (maxEdges < 2) {
    txSide = null;
    rxSide = null;
  } else if (maxEdges === 2 && txSide !== null && rxSide !== null) {
    if (rxSide.v > txSide.v) txSide = null;
    else rxSide = null;
  }
  const edges = [main];
  if (txSide !== null) edges.push(txSide);
  if (rxSide !== null) edges.push(rxSide);
  let totalLossDb = 0;
  for (const edge of edges) totalLossDb += edge.lossDb;
  return { totalLossDb, edges };
}

function expectEdgesToMatchReference(
  actual: { totalLossDb: number; edges: DiffractionEdge[] },
  reference: { totalLossDb: number; edges: ReferenceEdge[] },
  profile: PathProfile,
): void {
  expect(actual.edges.length).toBe(reference.edges.length);
  expect(actual.totalLossDb).toBeCloseTo(reference.totalLossDb, 8);
  for (let n = 0; n < reference.edges.length; n += 1) {
    const edge = actual.edges[n];
    const expected = reference.edges[n];
    expect(edge.role).toBe(expected.role);
    expect(edge.sampleIndex).toBe(expected.sampleIndex);
    expect(edge.distM).toBe(profile.distM[expected.sampleIndex]);
    expect(edge.groundElevM).toBe(profile.groundElevM[expected.sampleIndex]);
    expect(edge.heightAboveRayM).toBeCloseTo(expected.heightAboveRayM, 8);
    expect(edge.v).toBeCloseTo(expected.v, 8);
    expect(edge.lossDb).toBeCloseTo(expected.lossDb, 8);
  }
}

/** Three ridges on flat earth, 12 km, samples every 1 km; the middle ridge (150 m) dominates. */
function threeRidgeProfile(txSideRidgeM: number = 100, rxSideRidgeM: number = 90): PathProfile {
  const groundElevM = new Array<number>(13).fill(0);
  groundElevM[3] = txSideRidgeM;
  groundElevM[6] = 150;
  groundElevM[10] = rxSideRidgeM;
  return manualProfile({
    distM: evenDistancesM(13, 1000),
    groundElevM,
    txAntennaHeightM: 20,
    rxAntennaHeightM: 20,
  });
}

describe('wavelengthM', () => {
  it('is c / f with c = 299 792 458 m/s', () => {
    expect(SPEED_OF_LIGHT_M_PER_S).toBe(299_792_458);
    expect(wavelengthM(FREQ_LAMBDA_1M_MHZ)).toBeCloseTo(1, 12);
    expect(wavelengthM(300)).toBeCloseTo(0.9993081933, 9);
    expect(wavelengthM(30)).toBeCloseTo(9.993081933, 8);
    expect(wavelengthM(3000)).toBeCloseTo(0.09993081933, 10);
  });
});

describe('fresnelKirchhoffV (ITU-R P.526 geometrical parameter)', () => {
  it('is h * sqrt(2 (d1 + d2) / (lambda d1 d2))', () => {
    // h = 50 m, d1 = d2 = 5 km, lambda = 1 m: 50 * sqrt(20000 / 25e6) = sqrt(2)
    expect(fresnelKirchhoffV(50, 5000, 5000, 1)).toBeCloseTo(Math.SQRT2, 12);
    expect(fresnelKirchhoffV(12, 800, 4200, 0.5)).toBeCloseTo(12 * Math.sqrt((2 * 5000) / (0.5 * 800 * 4200)), 12);
  });

  it('carries the sign of h and is zero for a grazing edge', () => {
    expect(fresnelKirchhoffV(-50, 5000, 5000, 1)).toBeCloseTo(-Math.SQRT2, 12);
    expect(fresnelKirchhoffV(0, 5000, 5000, 1)).toBe(0);
  });

  it('is symmetric in d1 and d2, grows as sqrt(f) and as the edge nears an end', () => {
    expect(fresnelKirchhoffV(20, 1000, 9000, 1)).toBe(fresnelKirchhoffV(20, 9000, 1000, 1));
    expect(fresnelKirchhoffV(20, 1000, 9000, 0.25)).toBeCloseTo(2 * fresnelKirchhoffV(20, 1000, 9000, 1), 12);
    expect(fresnelKirchhoffV(20, 1000, 9000, 1)).toBeGreaterThan(fresnelKirchhoffV(20, 5000, 5000, 1));
  });

  it('equals sqrt(2) * h / r1 (first Fresnel zone radius)', () => {
    const lambdaM = wavelengthM(900);
    const v = fresnelKirchhoffV(17, 2500, 6500, lambdaM);
    const r1M = fresnelRadiusM(2.5, 6.5, 0.9);
    expect(Math.abs(v / ((Math.SQRT2 * 17) / r1M) - 1)).toBeLessThan(5e-4);
  });
});

describe('knifeEdgeLossDb (ITU-R P.526 J(v))', () => {
  it('[spec] Knife-edge: J(0) is about 6.0 dB', () => {
    expect(Math.abs(knifeEdgeLossDb(0) - 6.0)).toBeLessThanOrEqual(0.2);
    expect(knifeEdgeLossDb(0)).toBeCloseTo(6.0329, 3);
  });

  it('[spec] Knife-edge: J(-1) = 0', () => {
    expect(knifeEdgeLossDb(-1)).toBe(0);
  });

  it('[spec] Knife-edge: J(1) is about 13.9 dB (+/- 0.2)', () => {
    expect(Math.abs(knifeEdgeLossDb(1) - 13.9)).toBeLessThanOrEqual(0.2);
    expect(knifeEdgeLossDb(1)).toBeCloseTo(13.9257, 3);
  });

  it('is exactly 6.9 + 20 log10(sqrt((v - 0.1)^2 + 1) + v - 0.1) above the cut-off', () => {
    for (const v of [-0.7, -0.3, 0.25, 1.4142135623730951, 2.4, 10, 40]) {
      expect(knifeEdgeLossDb(v)).toBeCloseTo(
        6.9 + 20 * Math.log10(Math.sqrt((v - 0.1) ** 2 + 1) + v - 0.1),
        10,
      );
    }
    expect(knifeEdgeLossDb(2.4)).toBeCloseTo(20.5393, 3);
    expect(knifeEdgeLossDb(-0.7)).toBeCloseTo(0.5361, 3);
  });

  it('is 0 at and below v = -0.78 and continuous across the cut-off', () => {
    expect(KNIFE_EDGE_MIN_V).toBe(-0.78);
    expect(knifeEdgeLossDb(-0.78)).toBe(0);
    expect(knifeEdgeLossDb(-0.781)).toBe(0);
    expect(knifeEdgeLossDb(-5)).toBe(0);
    expect(knifeEdgeLossDb(-Infinity)).toBe(0);
    const justAboveDb = knifeEdgeLossDb(-0.78 + 1e-9);
    expect(justAboveDb).toBeGreaterThan(0);
    expect(justAboveDb).toBeLessThan(0.01); // the step at the cut-off is about 0.004 dB
  });

  it('increases monotonically with v and follows 13 + 20 log10(v) for large v', () => {
    let previousDb = knifeEdgeLossDb(-0.78);
    for (let v = -0.77; v <= 30; v += 0.01) {
      const lossDb = knifeEdgeLossDb(v);
      expect(lossDb).toBeGreaterThan(previousDb);
      previousDb = lossDb;
    }
    expect(Math.abs(knifeEdgeLossDb(10) - (13 + 20 * Math.log10(10)))).toBeLessThan(0.2);
    expect(Math.abs(knifeEdgeLossDb(40) - (13 + 20 * Math.log10(40)))).toBeLessThan(0.1);
  });
});

describe('deygoutDiffraction: single edge', () => {
  it('gives the hand-computed v and loss for one knife edge (flat earth)', () => {
    // 10.02 km, edge 60 m high in the middle, antennas at 10 m, lambda = 1 m:
    // h = 50 m, v = 50 * sqrt(2 * 10020 / (5010 * 5010)) = 1.41280, J = 16.3349 dB
    const profile = manualProfile({
      distM: [0, 5010, 10_020],
      groundElevM: [0, 60, 0],
      txAntennaHeightM: 10,
      rxAntennaHeightM: 10,
    });
    const result = deygoutDiffraction(profile, FREQ_LAMBDA_1M_MHZ);
    expect(result.edges.length).toBe(1);
    const edge = result.edges[0];
    expect(edge.role).toBe('main');
    expect(edge.sampleIndex).toBe(1);
    expect(edge.distM).toBe(5010);
    expect(edge.groundElevM).toBe(60);
    expect(edge.heightAboveRayM).toBeCloseTo(50, 9);
    expect(edge.v).toBeCloseTo(1.4128014666017077, 9);
    expect(edge.lossDb).toBeCloseTo(16.33489281272544, 8);
    expect(result.totalLossDb).toBe(edge.lossDb);
  });

  it('adds the earth bulge to the edge height on real terrain (k = 4/3)', () => {
    // Same geometry sampled from a terrain: ridge column 177, TX column 10, RX column 344.
    // Bulge at the ridge = 5010 * 5010 / (2 * 4/3 * 6371000) = 1.4774 m -> h = 51.4774 m,
    // v = 1.45455, J = 16.5524 dB.
    const terrain = withRidges(flatTerrain(400, 6), [{ col: 177, heightM: 60 }]);
    const tx = station(cellCenterM(10), cellCenterM(3), 10);
    const rx = station(cellCenterM(344), cellCenterM(3), 10);
    const profile = buildPathProfile(tx, rx, terrain);
    const result = deygoutDiffraction(profile, FREQ_LAMBDA_1M_MHZ);
    expect(result.edges.length).toBe(1);
    const edge = result.edges[0];
    expect(edge.role).toBe('main');
    expect(edge.sampleIndex).toBe(167);
    expect(edge.distM).toBeCloseTo(5010, 6);
    expect(edge.groundElevM).toBeCloseTo(60, 6);
    expect(edge.heightAboveRayM).toBeCloseTo(51.4774034688432, 6);
    expect(edge.v).toBeCloseTo(1.4545470223525898, 7);
    expect(edge.lossDb).toBeCloseTo(16.552420821600077, 6);
    expect(result.totalLossDb).toBeCloseTo(16.552420821600077, 6);
  });

  it('reports a partial loss for an edge below the ray but inside the Fresnel zone', () => {
    // ground 5 m below the ray in the middle of 10 km, lambda = 1 m: v = -5 * sqrt(8e-4) = -0.14142
    const profile = manualProfile({
      distM: [0, 5000, 10_000],
      groundElevM: [0, 0, 0],
      txAntennaHeightM: 5,
      rxAntennaHeightM: 5,
    });
    const result = deygoutDiffraction(profile, FREQ_LAMBDA_1M_MHZ);
    expect(result.edges.length).toBe(1);
    expect(result.edges[0].heightAboveRayM).toBeCloseTo(-5, 9);
    expect(result.edges[0].v).toBeCloseTo(-0.1414213562373095, 9);
    expect(result.totalLossDb).toBeCloseTo(referenceJ(-0.1414213562373095), 8);
    expect(result.totalLossDb).toBeGreaterThan(4);
    expect(result.totalLossDb).toBeLessThan(6.04);
  });

  it('applies the v <= -0.78 cut-off to the main edge', () => {
    // same geometry, v = -h * 0.0282843: h = -30 m -> v = -0.849 (no edge);
    // h = -27.5 m -> v = -0.7778 (edge with a tiny loss)
    const clear = manualProfile({
      distM: [0, 5000, 10_000],
      groundElevM: [0, 0, 0],
      txAntennaHeightM: 30,
      rxAntennaHeightM: 30,
    });
    expect(deygoutDiffraction(clear, FREQ_LAMBDA_1M_MHZ)).toEqual({ totalLossDb: 0, edges: [] });

    const marginal = manualProfile({
      distM: [0, 5000, 10_000],
      groundElevM: [0, 0, 0],
      txAntennaHeightM: 27.5,
      rxAntennaHeightM: 27.5,
    });
    const result = deygoutDiffraction(marginal, FREQ_LAMBDA_1M_MHZ);
    expect(result.edges.length).toBe(1);
    expect(result.edges[0].v).toBeCloseTo(-27.5 * Math.sqrt(8e-4), 9);
    expect(result.totalLossDb).toBeGreaterThan(0);
    expect(result.totalLossDb).toBeLessThan(0.05);
  });

  it('returns no edges and zero loss on flat terrain with tall masts', () => {
    const terrain = flatTerrain(400, 6, 120);
    const tx = station(cellCenterM(10), cellCenterM(3), 60);
    const rx = station(cellCenterM(343), cellCenterM(3), 60);
    const result = deygoutDiffraction(buildPathProfile(tx, rx, terrain), 300);
    expect(result).toEqual({ totalLossDb: 0, edges: [] });
  });

  it('returns zero for profiles without interior samples', () => {
    const twoSamples = manualProfile({
      distM: [0, 20],
      groundElevM: [5, 400],
      txAntennaHeightM: 2,
      rxAntennaHeightM: 2,
    });
    expect(deygoutDiffraction(twoSamples, 300)).toEqual({ totalLossDb: 0, edges: [] });
    const terrain = flatTerrain(10, 10, 30);
    const zeroLength = buildPathProfile(station(100, 100, 2), station(100, 100, 2), terrain);
    expect(deygoutDiffraction(zeroLength, 300)).toEqual({ totalLossDb: 0, edges: [] });
  });

  it('loses more over the same ridge at a higher frequency', () => {
    const terrain = withRidges(flatTerrain(400, 6), [{ col: 150, heightM: 70, halfWidthCells: 6 }]);
    const tx = station(cellCenterM(10), cellCenterM(3), 15);
    const rx = station(cellCenterM(330), cellCenterM(3), 15);
    const profile = buildPathProfile(tx, rx, terrain);
    const vhf = deygoutDiffraction(profile, 60, 1);
    const uhf = deygoutDiffraction(profile, 350, 1);
    const lBand = deygoutDiffraction(profile, 1300, 1);
    expect(vhf.totalLossDb).toBeGreaterThan(6);
    expect(uhf.totalLossDb).toBeGreaterThan(vhf.totalLossDb);
    expect(lBand.totalLossDb).toBeGreaterThan(uhf.totalLossDb);
    expect(uhf.edges[0].v).toBeCloseTo(vhf.edges[0].v * Math.sqrt(350 / 60), 9);
  });

  it('is obstructed by the earth bulge alone on a long flat path', () => {
    // 30 km over flat ground with 10 m masts: the 13.2 m bulge blocks the ray.
    const terrain = flatTerrain(1010, 3);
    const tx = station(cellCenterM(4), cellCenterM(1), 10);
    const rx = station(cellCenterM(1004), cellCenterM(1), 10);
    const curved = deygoutDiffraction(buildPathProfile(tx, rx, terrain), 1000, 1);
    const flat = deygoutDiffraction(buildPathProfile(tx, rx, terrain, Infinity), 1000, 1);
    expect(curved.edges[0].sampleIndex).toBe(500);
    expect(curved.edges[0].heightAboveRayM).toBeCloseTo(13.243603829854028 - 10, 6);
    expect(curved.edges[0].v).toBeGreaterThan(0);
    expect(curved.totalLossDb).toBeGreaterThan(6.03);
    expect(flat.edges[0].heightAboveRayM).toBeCloseTo(-10, 6);
    expect(flat.totalLossDb).toBeLessThan(6.03);
    expect(flat.totalLossDb).toBeGreaterThan(0);
  });
});

describe('deygoutDiffraction: multiple edges', () => {
  it('reports main, txSide, rxSide in that order with hand-computed geometry', () => {
    const profile = threeRidgeProfile();
    const result = deygoutDiffraction(profile, FREQ_LAMBDA_10CM_MHZ);
    expect(result.edges.map((edge) => edge.role)).toEqual(['main', 'txSide', 'rxSide']);
    expect(result.edges.map((edge) => edge.sampleIndex)).toEqual([6, 3, 10]);
    const [main, txSide, rxSide] = result.edges;

    // main: full path 20 m -> 20 m, edge 150 m at 6 km / 6 km
    expect(main.heightAboveRayM).toBeCloseTo(130, 9);
    expect(main.v).toBeCloseTo(130 * Math.sqrt((2 * 12_000) / (0.1 * 6000 * 6000)), 9);
    // TX side: sub-path 20 m -> 150 m over 6 km; the line is at 85 m above the 100 m ridge at 3 km
    expect(txSide.heightAboveRayM).toBeCloseTo(15, 9);
    expect(txSide.v).toBeCloseTo(15 * Math.sqrt((2 * 6000) / (0.1 * 3000 * 3000)), 9);
    // RX side: sub-path 150 m -> 20 m over 6 km; the line is at 63.33 m above the 90 m ridge
    expect(rxSide.heightAboveRayM).toBeCloseTo(90 - (150 - (130 * 4000) / 6000), 9);
    expect(rxSide.v).toBeCloseTo((90 - (150 - (130 * 4000) / 6000)) * Math.sqrt((2 * 6000) / (0.1 * 4000 * 2000)), 9);

    for (const edge of result.edges) {
      expect(edge.distM).toBe(profile.distM[edge.sampleIndex]);
      expect(edge.groundElevM).toBe(profile.groundElevM[edge.sampleIndex]);
      expect(edge.lossDb).toBeCloseTo(referenceJ(edge.v), 9);
    }
    expect(result.totalLossDb).toBeCloseTo(main.lossDb + txSide.lossDb + rxSide.lossDb, 12);
    expect(result.totalLossDb).toBeCloseTo(
      referenceJ(10.614455552060438) + referenceJ(1.7320508075688772) + referenceJ(3.265986323710904),
      6,
    );
  });

  it('honours maxEdges: 1 = main only, 2 = main plus the larger-v secondary, default 3', () => {
    const profile = threeRidgeProfile(); // secondary v: txSide 1.73, rxSide 3.27
    const all = deygoutDiffraction(profile, FREQ_LAMBDA_10CM_MHZ, 3);
    const byDefault = deygoutDiffraction(profile, FREQ_LAMBDA_10CM_MHZ);
    const two = deygoutDiffraction(profile, FREQ_LAMBDA_10CM_MHZ, 2);
    const one = deygoutDiffraction(profile, FREQ_LAMBDA_10CM_MHZ, 1);
    const none = deygoutDiffraction(profile, FREQ_LAMBDA_10CM_MHZ, 0);
    const many = deygoutDiffraction(profile, FREQ_LAMBDA_10CM_MHZ, 7);

    expect(MAX_DEYGOUT_EDGES).toBe(3);
    expect(byDefault).toEqual(all);
    expect(many).toEqual(all);
    expect(one.edges.map((edge) => edge.role)).toEqual(['main']);
    expect(one.totalLossDb).toBe(all.edges[0].lossDb);
    expect(two.edges.map((edge) => edge.role)).toEqual(['main', 'rxSide']);
    expect(two.totalLossDb).toBeCloseTo(all.edges[0].lossDb + all.edges[2].lossDb, 12);
    expect(none).toEqual({ totalLossDb: 0, edges: [] });

    // mirror the secondaries: now the TX-side ridge has the larger v
    const mirrored = threeRidgeProfile(130, 70);
    const mirroredAll = deygoutDiffraction(mirrored, FREQ_LAMBDA_10CM_MHZ, 3);
    const mirroredTwo = deygoutDiffraction(mirrored, FREQ_LAMBDA_10CM_MHZ, 2);
    expect(mirroredAll.edges.map((edge) => edge.role)).toEqual(['main', 'txSide', 'rxSide']);
    expect(mirroredAll.edges[1].v).toBeGreaterThan(mirroredAll.edges[2].v);
    expect(mirroredTwo.edges.map((edge) => edge.role)).toEqual(['main', 'txSide']);
  });

  it('applies the -0.78 cut-off to sub-path edges', () => {
    // TX-side sub-path line is at 85 m above the ridge at 3 km; v = h * 0.11547.
    // 78.0 m ridge: h = -7.0, v = -0.808 -> not an edge. 78.5 m: h = -6.5, v = -0.751 -> edge.
    const below = deygoutDiffraction(threeRidgeProfile(78.0, 0), FREQ_LAMBDA_10CM_MHZ);
    expect(below.edges.map((edge) => edge.role)).toEqual(['main']);

    const above = deygoutDiffraction(threeRidgeProfile(78.5, 0), FREQ_LAMBDA_10CM_MHZ);
    expect(above.edges.map((edge) => edge.role)).toEqual(['main', 'txSide']);
    expect(above.edges[1].sampleIndex).toBe(3);
    expect(above.edges[1].heightAboveRayM).toBeCloseTo(-6.5, 9);
    expect(above.edges[1].v).toBeCloseTo(-6.5 * Math.sqrt((2 * 6000) / (0.1 * 3000 * 3000)), 9);
    expect(above.edges[1].lossDb).toBeGreaterThan(0);
    expect(above.edges[1].lossDb).toBeLessThan(0.4);
    // J is continuous at the cut-off, so the totals differ only by that small edge
    expect(above.totalLossDb - below.totalLossDb).toBeCloseTo(above.edges[1].lossDb, 9);
  });

  it('only reports sub-path edges on the side where one exists', () => {
    const txOnly = deygoutDiffraction(threeRidgeProfile(100, 0), FREQ_LAMBDA_10CM_MHZ);
    expect(txOnly.edges.map((edge) => edge.role)).toEqual(['main', 'txSide']);
    const rxOnly = deygoutDiffraction(threeRidgeProfile(0, 90), FREQ_LAMBDA_10CM_MHZ);
    expect(rxOnly.edges.map((edge) => edge.role)).toEqual(['main', 'rxSide']);
    const mainOnly = deygoutDiffraction(threeRidgeProfile(0, 0), FREQ_LAMBDA_10CM_MHZ);
    expect(mainOnly.edges.map((edge) => edge.role)).toEqual(['main']);
  });

  it('treats the neighbours of the main edge as sub-path edges over smooth ground (plain sum)', () => {
    // Characterisation of the construction, not a physical ideal: over flat ground with low
    // antennas the main "edge" is a ground sample just below the ray, and the samples next to
    // it lie almost on the sub-path lines (v about 0), so each adds about 6 dB.
    const terrain = flatTerrain(400, 6, 100);
    const tx = station(cellCenterM(10), cellCenterM(3), 2);
    const rx = station(cellCenterM(343), cellCenterM(3), 3);
    const profile = buildPathProfile(tx, rx, terrain);
    const result = deygoutDiffraction(profile, 350);
    expect(result.edges.map((edge) => edge.role)).toEqual(['main', 'txSide', 'rxSide']);
    const mainIndex = result.edges[0].sampleIndex;
    expect(result.edges[1].sampleIndex).toBe(mainIndex - 1);
    expect(result.edges[2].sampleIndex).toBe(mainIndex + 1);
    expect(result.edges[0].v).toBeLessThan(0); // the ground is below the ray: geometric LOS
    expect(result.edges[0].v).toBeGreaterThan(-0.1);
    expect(Math.abs(result.edges[1].v)).toBeLessThan(0.01);
    expect(Math.abs(result.edges[2].v)).toBeLessThan(0.01);
    expect(result.edges[1].lossDb).toBeCloseTo(6.03, 1);
    expect(result.edges[2].lossDb).toBeCloseTo(6.03, 1);
    expect(result.totalLossDb).toBeGreaterThan(17);
    expect(result.totalLossDb).toBeLessThan(18.1);
    expect(deygoutDiffraction(profile, 350, 1).totalLossDb).toBeLessThan(6.04);
  });

  it('[spec] Deygout with two ridges gives loss >= the single dominant ridge alone', () => {
    const base = flatTerrain(420, 6);
    const tx = station(cellCenterM(10), cellCenterM(3), 10);
    const rx = station(cellCenterM(400), cellCenterM(3), 10);
    for (const freqMhz of [60, 350, 1300]) {
      const oneRidge = withRidges(base, [{ col: 150, heightM: 120, halfWidthCells: 5 }]);
      const single = deygoutDiffraction(buildPathProfile(tx, rx, oneRidge), freqMhz);
      expect(single.edges[0].role).toBe('main');
      expect(single.edges[0].sampleIndex).toBe(140);

      for (const secondCol of [60, 280, 330]) {
        const twoRidges = withRidges(base, [
          { col: 150, heightM: 120, halfWidthCells: 5 },
          { col: secondCol, heightM: 80, halfWidthCells: 5 },
        ]);
        const double = deygoutDiffraction(buildPathProfile(tx, rx, twoRidges), freqMhz);
        expect(double.edges[0].sampleIndex).toBe(140); // same dominant ridge
        expect(double.edges[0].lossDb).toBeCloseTo(single.edges[0].lossDb, 9);
        expect(double.totalLossDb).toBeGreaterThanOrEqual(single.totalLossDb);
        // the second ridge shows up as a secondary edge and adds a real loss
        const expectedRole = secondCol < 150 ? 'txSide' : 'rxSide';
        const secondary = double.edges.find((edge) => edge.role === expectedRole);
        expect(secondary?.sampleIndex).toBe(secondCol - 10);
        expect(double.totalLossDb).toBeGreaterThan(single.totalLossDb + 3);
      }
    }
  });

  it('matches a brute-force reference construction on random terrain paths', () => {
    const terrain = rollingTerrain(256, 256);
    const random = mulberry32(99);
    const mapSizeM = 256 * 30;
    const edgeCounts = [0, 0, 0, 0];
    for (let n = 0; n < 600; n += 1) {
      const tx = station(random() * mapSizeM, random() * mapSizeM, 2 + random() * random() * 150);
      const rx = station(random() * mapSizeM, random() * mapSizeM, 2 + random() * random() * 150);
      const freqMhz = 30 * 100 ** random();
      const maxEdges = 1 + (n % 3);
      const profile = buildPathProfile(tx, rx, terrain);
      const actual = deygoutDiffraction(profile, freqMhz, maxEdges);
      const reference = referenceDeygout(profile, freqMhz, maxEdges);
      expectEdgesToMatchReference(actual, reference, profile);
      expect(actual.edges.length).toBeLessThanOrEqual(maxEdges);
      edgeCounts[actual.edges.length] += 1;
    }
    // the sample must exercise every outcome: no edge, 1, 2 and 3 edges
    for (const edgeCount of edgeCounts) expect(edgeCount).toBeGreaterThan(20);
  });

  it('is consistent with the Fresnel clearance: 0.6 F1 clear means no edge, blocked means an edge', () => {
    const terrain = rollingTerrain(256, 256);
    const random = mulberry32(5);
    const mapSizeM = 256 * 30;
    let clearPaths = 0;
    let blockedPaths = 0;
    for (let n = 0; n < 600; n += 1) {
      const tx = station(random() * mapSizeM, random() * mapSizeM, 2 + random() * 120);
      const rx = station(random() * mapSizeM, random() * mapSizeM, 2 + random() * 120);
      const freqMhz = 30 * 100 ** random();
      const profile = buildPathProfile(tx, rx, terrain);
      const clearance = minFresnelClearance(profile, freqMhz);
      const diffraction = deygoutDiffraction(profile, freqMhz);
      if (clearance.minRatio >= 0.6) {
        clearPaths += 1;
        expect(diffraction).toEqual({ totalLossDb: 0, edges: [] });
      } else if (clearance.minRatio < 0.55) {
        blockedPaths += 1;
        expect(diffraction.edges.length).toBeGreaterThanOrEqual(1);
        expect(diffraction.edges[0].role).toBe('main');
        expect(diffraction.edges[0].sampleIndex).toBe(clearance.minRatioIndex);
        expect(diffraction.totalLossDb).toBeGreaterThan(0);
        // v of the main edge = -sqrt(2) * (Fresnel ratio), up to the rounding of c in 17.32
        expect(Math.abs(diffraction.edges[0].v / (-Math.SQRT2 * clearance.minRatio) - 1)).toBeLessThan(1e-3);
      }
    }
    expect(clearPaths).toBeGreaterThan(40);
    expect(blockedPaths).toBeGreaterThan(40);
  });
});
