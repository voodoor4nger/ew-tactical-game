/**
 * Pure logic behind the coverage UI: the legend scale (src/ui/coverageLegend.ts),
 * the threat read-out (src/ui/threatPanel.ts), the hover read-out formats
 * (src/ui/statusBar.ts) and the main-thread cross-check of a coverage raster
 * (src/ui/coverageCheck.ts).
 */
import { describe, expect, it } from 'vitest';
import sensorsJson from '../public/data/sensors.json';
import scenarioJson from '../public/data/scenario.json';
import threatsJson from '../public/data/threats.json';
import vegetationJson from '../public/data/vegetation.json';
import { validateGameData } from '../src/data/loaders';
import { sensorStation } from '../src/data/stations';
import { coverageRequestFor } from '../src/sim/client';
import { computeCoverage } from '../src/sim/coverage';
import { checkCoverageRaster } from '../src/ui/coverageCheck';
import { LEGEND_TICKS_DB, legendPositionPercent, legendTickLabel } from '../src/ui/coverageLegend';
import { NO_VALUE_TEXT, formatPd, formatSnrDb } from '../src/ui/statusBar';
import { formatBandwidthHz, formatFreqMhz, formatPowerW, threatReadoutRows } from '../src/ui/threatPanel';
import { LandCover } from '../src/data/types';
import { makeTerrain } from './helpers/syntheticTerrain';

const data = validateGameData({
  threats: threatsJson,
  sensors: sensorsJson,
  vegetation: vegetationJson,
  scenario: scenarioJson,
});
const threat = (id: string) => data.threats.find((candidate) => candidate.id === id)!;

describe('coverage legend scale', () => {
  it('places an SNR along the -10 .. +30 dB bar and clamps beyond it', () => {
    expect(legendPositionPercent(-10)).toBe(0);
    expect(legendPositionPercent(10)).toBe(50); // SENTRY-O: required SNR 10 dB
    expect(legendPositionPercent(8)).toBeCloseTo(45, 9); // SENTRY-D: 8 dB
    expect(legendPositionPercent(30)).toBe(100);
    expect(legendPositionPercent(-40)).toBe(0);
    expect(legendPositionPercent(90)).toBe(100);
  });

  it('labels the ticks and marks both ends as clamped', () => {
    expect(LEGEND_TICKS_DB.map(legendTickLabel)).toEqual(['≤ −10', '0', '+10', '+20', '≥ +30']);
  });
});

describe('threat read-out', () => {
  it('formats frequencies, bandwidths and powers with fitting units', () => {
    expect(formatFreqMhz(59)).toBe('59 MHz');
    expect(formatFreqMhz(1300)).toBe('1.3 GHz');
    expect(formatBandwidthHz(25000)).toBe('25 kHz');
    expect(formatBandwidthHz(2000000)).toBe('2 MHz');
    expect(formatPowerW(37)).toBe('5 W');
    expect(formatPowerW(43)).toBe('20 W');
    expect(formatPowerW(30)).toBe('1 W');
  });

  it('shows what enters the link budget, and hopping as metadata', () => {
    expect(threatReadoutRows(threat('KESTREL-7'))).toEqual([
      ['Frequency', '59 MHz, band 30–88 MHz'],
      ['Power', '37 dBm (5 W)'],
      ['Antenna', '0 dBi omni, 2 m above ground'],
      ['Bandwidth', '25 kHz'],
      ['Hopping', '50 channels, 10 ms dwell (metadata only, not simulated)'],
    ]);
    const heron = Object.fromEntries(threatReadoutRows(threat('HERON-12')));
    expect(heron.Frequency).toBe('1.3 GHz, band 1.2–1.4 GHz');
    expect(heron.Antenna).toBe('2 dBi omni, 120 m AGL, airborne');
    expect(heron.Hopping).toBe('none (fixed frequency)');
  });
});

describe('hover read-out formats', () => {
  it('formats SNR with one decimal and Pd with two', () => {
    expect(formatSnrDb(12.34)).toBe('12.3 dB');
    expect(formatSnrDb(-4)).toBe('-4.0 dB');
    expect(formatPd(0.8176)).toBe('0.82');
    expect(formatPd(1)).toBe('1.00');
    expect(formatSnrDb(Number.NaN)).toBe(NO_VALUE_TEXT);
    expect(formatPd(Number.NaN)).toBe(NO_VALUE_TEXT);
  });
});

describe('checkCoverageRaster', () => {
  // A 48 x 48 map with a ridge and a forest block, a rotated directional sensor.
  const terrain = makeTerrain(
    48,
    48,
    (col, row) => 100 + (col > 28 && col < 32 ? 90 : 0) + 0.5 * row,
    (col, row) => (row > 30 && col < 20 ? LandCover.DenseForest : LandCover.Open),
  );
  const sensorType = data.sensors.find((candidate) => candidate.id === 'SENTRY-D')!;
  const rx = sensorStation(sensorType, { id: 'S1', typeId: 'SENTRY-D', xM: 315, yM: 615, azimuthDeg: 70 });
  const magpie = threat('MAGPIE-3');

  it('finds no difference between a worker-style raster and computeLink, with and without shadowing', async () => {
    for (const shadowingEnabled of [false, true]) {
      const request = coverageRequestFor(rx, magpie, { shadowingEnabled, miscLossDb: data.scenario.miscLossDb });
      const snrDb = await computeCoverage(terrain, data.vegetation, request);
      const result = checkCoverageRaster(snrDb, terrain, data, rx, magpie, shadowingEnabled, 300);
      expect(result.sampleCount).toBe(300);
      expect(result.maxAbsDiffDb).toBe(0);
      // The sample spans real variation (lobe, ridge shadow), not one constant value.
      expect(result.maxExpectedDb - result.minExpectedDb).toBeGreaterThan(20);
    }
  });

  it('reports a raster that belongs to other settings', async () => {
    const request = coverageRequestFor(rx, magpie, { shadowingEnabled: false, miscLossDb: 0 });
    const snrDb = await computeCoverage(terrain, data.vegetation, request);
    // Another azimuth, another profile, shadowing: each one is a different raster.
    expect(checkCoverageRaster(snrDb, terrain, data, { ...rx, azimuthDeg: 200 }, magpie, false).maxAbsDiffDb).toBeGreaterThan(5);
    expect(checkCoverageRaster(snrDb, terrain, data, rx, threat('KESTREL-7'), false).maxAbsDiffDb).toBeGreaterThan(5);
    expect(checkCoverageRaster(snrDb, terrain, data, rx, magpie, true).maxAbsDiffDb).toBeGreaterThan(1);
    // A single wrong cell is found when it is in the sample; a NaN counts as a difference.
    const broken = snrDb.slice().fill(Number.NaN);
    expect(checkCoverageRaster(broken, terrain, data, rx, magpie, false).maxAbsDiffDb).toBe(Number.POSITIVE_INFINITY);
    expect(() => checkCoverageRaster(new Float32Array(7), terrain, data, rx, magpie, false)).toThrow(/7 values/);
  });
});
