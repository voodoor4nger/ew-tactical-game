import { describe, expect, it } from 'vitest';
import { parseScenarioBundle, scenarioFileName, serializeScenarioBundle } from '../src/editor/scenarioIO';
import { buildMissionEmitters } from '../src/sim/mission';
import { isTransmittingAt } from '../src/sim/emitters';
import { CLUTTER, DATA } from './helpers/missionWorld';

describe('scenario save and load', () => {
  const bundle = { scenario: DATA.scenario, clutter: CLUTTER };

  it('[spec] a scenario round-trips through save and load unchanged', () => {
    const text = serializeScenarioBundle(bundle);
    const loaded = parseScenarioBundle(text, DATA);
    expect(loaded.scenario).toEqual(DATA.scenario);
    expect(loaded.clutter).toEqual(CLUTTER);
    expect(serializeScenarioBundle(loaded)).toBe(text);
    // the operation, the mission settings and every emitter survive
    expect(loaded.scenario.mission?.operation?.flot.length).toBe(3);
    expect(loaded.scenario.emitters.length).toBe(6);
  });

  it('round-trips emitter overrides and edited clutter', () => {
    const edited = {
      scenario: {
        ...DATA.scenario,
        name: 'Edited: night attack!',
        emitters: [
          ...DATA.scenario.emitters.slice(0, 5),
          { ...DATA.scenario.emitters[5] },
          {
            id: 'E7', threatId: 'MAGPIE-3', label: 'MAGPIE-3 / E7', xM: 5000, yM: 5000, snap: 'land' as const,
            overrides: { freqMhz: 333.3, txPowerDbm: 30, behavior: { kind: 'intervals' as const, onMinS: 5, onMaxS: 6, offMinS: 50, offMaxS: 60, startsOn: false } },
          },
          { id: 'E8', threatId: 'KESTREL-7', label: 'KESTREL-7 / E8', xM: 4000, yM: 5000, snap: 'land' as const, overrides: { hopChannels: 12 } },
        ],
      },
      clutter: { ...CLUTTER, emitters: [...CLUTTER.emitters.slice(0, 3), { ...CLUTTER.emitters[3], freqMhz: 44.4 }] },
    };
    const text = serializeScenarioBundle(edited);
    const loaded = parseScenarioBundle(text, DATA);
    expect(loaded).toEqual(edited);
    expect(serializeScenarioBundle(loaded)).toBe(text);
    expect(scenarioFileName(loaded.scenario)).toBe('edited-night-attack.json');
  });

  it('the mission honours the overrides', () => {
    const emitters = [
      { id: 'E7', threatId: 'MAGPIE-3', label: 'x', xM: 1, yM: 1, freqMhz: 350, overrides: { freqMhz: 333.3, txPowerDbm: 30, behavior: { kind: 'continuous' as const } } },
      { id: 'E8', threatId: 'KESTREL-7', label: 'y', xM: 1, yM: 1, freqMhz: 59, overrides: { hopChannels: 12 } },
    ];
    const [fixed, hopper] = buildMissionEmitters(emitters, DATA.threats, [], 5, 600);
    expect(fixed.freqMhz).toBe(333.3);
    expect(fixed.txPowerDbm).toBe(30);
    expect(isTransmittingAt(fixed.schedule, 300)).toBe(true);
    expect(fixed.schedule).toEqual(new Float64Array([0, 600]));
    expect(hopper.hopSet?.channelsMhz.length).toBe(12);
  });

  it('rejects files that are not scenarios, with a message that says why', () => {
    expect(() => parseScenarioBundle('not json', DATA)).toThrow(/not valid JSON/);
    expect(() => parseScenarioBundle('[]', DATA)).toThrow(/JSON object/);
    expect(() => parseScenarioBundle('{"format":"other"}', DATA)).toThrow(/format/);
    const text = serializeScenarioBundle(bundle);
    expect(() => parseScenarioBundle(text.replace('"version": 1,\n  "scenario"', '"version": 9,\n  "scenario"'), DATA)).toThrow(/version 9/);
    const badThreat = JSON.parse(text);
    badThreat.scenario.emitters[0].threatId = 'OSPREY-9';
    expect(() => parseScenarioBundle(JSON.stringify(badThreat), DATA)).toThrow(/OSPREY-9/);
    const badOverride = JSON.parse(text);
    badOverride.scenario.emitters[1].overrides = { freqMhz: 999 };
    expect(() => parseScenarioBundle(JSON.stringify(badOverride), DATA)).toThrow(/overrides\.freqMhz/);
    const badClutter = JSON.parse(text);
    badClutter.clutter.emitters[0].bandwidthHz = 0;
    expect(() => parseScenarioBundle(JSON.stringify(badClutter), DATA)).toThrow(/clutter\.json: emitters\[0\]\.bandwidthHz/);
  });
});
