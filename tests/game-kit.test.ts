import { describe, expect, it } from 'vitest';
import kitJson from '../public/data/kit.json';
import scenarioJson from '../public/data/scenario.json';
import sensorsJson from '../public/data/sensors.json';
import threatsJson from '../public/data/threats.json';
import vegetationJson from '../public/data/vegetation.json';
import { validateGameData } from '../src/data/loaders';
import { sensorStation } from '../src/data/stations';
import { jamBandwidthMhz, kitReceiverSpec, kitSensorType, teamCostPoints, validateKit } from '../src/game/kit';
import { MissionState } from '../src/game/missionState';
import { budgetText } from '../src/game/planPanel';
import { GameState } from '../src/ui/gameState';

const kit = validateKit(kitJson);

function newState(points = 100, maxSensors = 4): GameState {
  return new GameState({
    sensorTypes: kit.receivers.map(kitSensorType),
    maxSensors,
    mapWidthM: 15_360,
    mapHeightM: 15_360,
    budget: {
      points,
      costOf: (typeId) => kit.receivers.find((receiver) => receiver.id === typeId)?.costPoints ?? 0,
      mastCostPoints: kit.mast.costPoints,
      mastExtensionM: kit.mast.extensionM,
    },
  });
}

describe('kit catalogue', () => {
  it('holds the kit of the spec with its costs and receiver figures', () => {
    const byId = new Map(kit.receivers.map((receiver) => [receiver.id, receiver]));
    expect([...byId.keys()]).toEqual(['SWEEP-W', 'SENTRY-D', 'VECTOR-DF', 'HAMMER-J', 'LANCE-J', 'KITE-EW']);
    // One kit flies.
    expect(kit.receivers.filter((receiver) => receiver.platform !== undefined).map((receiver) => receiver.id)).toEqual(['KITE-EW']);
    expect(byId.get('KITE-EW')).toMatchObject({
      costPoints: 45, antennaHeightM: 150, freqMinMhz: 100, df: { kind: 'instantaneous', sigmaMinDeg: 4 },
      jammer: { txPowerDbm: 37 }, platform: { kind: 'air', speedMps: 26.25, enduranceS: 720 },
    });
    // Only the jammers can transmit.
    expect(kit.receivers.filter((receiver) => receiver.jammer !== undefined).map((receiver) => receiver.id)).toEqual(['HAMMER-J', 'LANCE-J', 'KITE-EW']);
    expect(byId.get('HAMMER-J')).toMatchObject({ costPoints: 30, df: { kind: 'none' }, antenna: { kind: 'omni' }, jammer: { txPowerDbm: 50, spotBandwidthMhz: 1, barrageBandwidthMhz: 20 } });
    expect(byId.get('LANCE-J')).toMatchObject({ costPoints: 25, freqMinMhz: 100, antenna: { kind: 'directional', gainDbi: 9 }, jammer: { txPowerDbm: 47 } });
    expect(jamBandwidthMhz(byId.get('HAMMER-J')!.jammer!, 'spot')).toBe(1);
    expect(jamBandwidthMhz(byId.get('HAMMER-J')!.jammer!, 'barrage')).toBe(20);
    expect(byId.get('SWEEP-W')).toMatchObject({ costPoints: 20, ibwMhz: 40, maxSweepRateMhzPerS: 2000, freqMinMhz: 20, freqMaxMhz: 3000, df: { kind: 'none' } });
    expect(byId.get('SENTRY-D')).toMatchObject({ costPoints: 15, ibwMhz: 10, maxSweepRateMhzPerS: 200, df: { kind: 'manual', sigmaMinDeg: 8, kDeg: 60 } });
    expect(byId.get('VECTOR-DF')).toMatchObject({ costPoints: 35, ibwMhz: 5, maxSweepRateMhzPerS: 100, freqMaxMhz: 1500, df: { kind: 'instantaneous', sigmaMinDeg: 2, kDeg: 30 } });
    expect(kit.mast).toMatchObject({ id: 'MAST-KIT', costPoints: 10, extensionM: 6 });
  });

  it('converts a kit receiver to the sensor and receiver models', () => {
    const sentry = kit.receivers[1];
    expect(kitSensorType(sentry)).toMatchObject({ id: 'SENTRY-D', rotatable: true, noiseFigureDb: 6, snrReqDb: 8, antennaHeightM: 3 });
    expect(kitSensorType(kit.receivers[0]).rotatable).toBe(false);
    expect(kitReceiverSpec(sentry)).toMatchObject({ ibwMhz: 10, df: 'manual', maxSweepRateMhzPerS: 200 });
    expect(teamCostPoints(kit, 'VECTOR-DF', true)).toBe(45);
    expect(teamCostPoints(kit, 'SWEEP-W', false)).toBe(20);
    expect(() => teamCostPoints(kit, 'NOPE', false)).toThrow(/unknown receiver/);
  });

  it('rejects broken kit files with a message naming the field', () => {
    expect(() => validateKit({ ...kitJson, version: 9 })).toThrow(/version/);
    const jammerAt = kitJson.receivers.findIndex((receiver) => receiver.id === 'HAMMER-J');
    const withJammer = (jammer: unknown): unknown => ({
      ...kitJson,
      receivers: kitJson.receivers.map((receiver, index) => (index === jammerAt ? { ...receiver, jammer } : receiver)),
    });
    expect(() => validateKit(withJammer({ txPowerDbm: 50, spotBandwidthMhz: 5, barrageBandwidthMhz: 5 }))).toThrow(/jammer\.barrageBandwidthMhz must be greater than spotBandwidthMhz/);
    expect(() => validateKit(withJammer({ txPowerDbm: '50', spotBandwidthMhz: 1, barrageBandwidthMhz: 20 }))).toThrow(/jammer\.txPowerDbm/);
    expect(() => validateKit(withJammer({ txPowerDbm: 50, spotBandwidthMhz: 0, barrageBandwidthMhz: 20 }))).toThrow(/jammer\.spotBandwidthMhz/);
    expect(() => validateKit(withJammer('yes'))).toThrow(/jammer must be an object/);
    const withPlatform = (platform: unknown): unknown => ({
      ...kitJson,
      receivers: kitJson.receivers.map((receiver, index) => (index === jammerAt ? { ...receiver, platform } : receiver)),
    });
    expect(() => validateKit(withPlatform({ kind: 'sea', speedMps: 5, enduranceS: 100 }))).toThrow(/platform\.kind must be 'air'/);
    expect(() => validateKit(withPlatform({ kind: 'air', speedMps: 0, enduranceS: 100 }))).toThrow(/platform\.speedMps/);
    expect(() => validateKit(withPlatform({ kind: 'air', speedMps: 20 }))).toThrow(/platform\.enduranceS/);
    const noRange = { ...kitJson, receivers: [{ ...kitJson.receivers[0], freqMaxMhz: 10 }] };
    expect(() => validateKit(noRange)).toThrow(/receivers\[0\]\.freqMaxMhz/);
    const badDf = { ...kitJson, receivers: [{ ...kitJson.receivers[2], df: { kind: 'instantaneous', sigmaMinDeg: 0, kDeg: 30 } }] };
    expect(() => validateKit(badDf)).toThrow(/df\.sigmaMinDeg/);
    expect(() => validateKit({ ...kitJson, receivers: [kitJson.receivers[0], kitJson.receivers[0]] })).toThrow(/more than once/);
  });
});

describe('budget, mast and placement lock in the store', () => {
  it('spends points on teams and refuses what does not fit', () => {
    const state = newState(60);
    expect(state.addSensor('VECTOR-DF', 1000, 1000)?.id).toBe('S1'); // 35
    expect(state.spentPoints).toBe(35);
    expect(state.canAfford('VECTOR-DF')).toBe(false);
    expect(state.addSensor('VECTOR-DF', 2000, 2000)).toBeNull();
    expect(state.armPlacement('VECTOR-DF')).toBe(false);
    expect(state.addSensor('SENTRY-D', 2000, 2000)?.id).toBe('S2'); // 50
    expect(state.remainingPoints).toBe(10);
    expect(state.setMast('S1', true)).toBe(true); // 60
    expect(state.remainingPoints).toBe(0);
    expect(state.setMast('S2', true)).toBe(false); // no points left
    expect(state.hasMast(state.getSensor('S2')!)).toBe(false);
    expect(state.setMast('S1', false)).toBe(true);
    expect(state.spentPoints).toBe(50);
    expect(budgetText(state.spentPoints, 60)).toBe('50 / 60 pts');
  });

  it('a mast raises the antenna of the team station', () => {
    const state = newState();
    const sensor = state.addSensor('SWEEP-W', 1000, 1000)!;
    const type = state.sensorTypeOf(sensor.id);
    expect(sensorStation(type, sensor).antennaHeightM).toBe(3);
    const events: string[] = [];
    state.on('sensorChanged', ({ change }) => events.push(change));
    state.setMast(sensor.id, true);
    expect(sensorStation(type, state.getSensor(sensor.id)!).antennaHeightM).toBe(9);
    expect(events).toEqual(['kit']);
  });

  it('locks placement during the mission but still allows rotation and scripted relocation', () => {
    const state = newState();
    const sensor = state.addSensor('SENTRY-D', 1000, 1000)!;
    state.armPlacement('SWEEP-W');
    const locks: boolean[] = [];
    state.on('placementLockChanged', (locked) => locks.push(locked));
    state.setPlacementLocked(true);
    expect(state.armedTypeId).toBeNull();
    expect(state.canAddSensor).toBe(false);
    expect(state.addSensor('SWEEP-W', 5, 5)).toBeNull();
    expect(state.moveSensor(sensor.id, 2000, 2000)).toBe(false);
    expect(state.removeSensor(sensor.id)).toBe(false);
    expect(state.setMast(sensor.id, true)).toBe(false);
    expect(state.rotateSensor(sensor.id, 90)).toBe(true);
    expect(state.relocateSensor(sensor.id, 2000, 2000)).toBe(true);
    expect(state.getSensor(sensor.id)).toMatchObject({ xM: 2000, yM: 2000, azimuthDeg: 90 });
    expect(state.removeSensor(sensor.id, true)).toBe(true);
    state.setPlacementLocked(false);
    expect(locks).toEqual([true, false]);
  });
});

describe('scenario mission settings', () => {
  const raw = { threats: threatsJson, sensors: sensorsJson, vegetation: vegetationJson, scenario: scenarioJson };

  it('the shipped scenario is version 2 with a mission block', () => {
    const data = validateGameData(raw);
    expect(data.scenario.version).toBe(2);
    expect(data.scenario.mission).toMatchObject({
      budgetPoints: 130,
      maxTeams: 5,
      missionLengthS: 1200,
      setupTimeS: 180,
      externalNoise: 'rural',
      seed: null,
    });
  });

  it('version 1 files load without a mission block; bad mission blocks are rejected', () => {
    const { version: _version, mission: _mission, ...versionOne } = scenarioJson;
    expect(validateGameData({ ...raw, scenario: versionOne }).scenario.mission).toBeUndefined();
    expect(() => validateGameData({ ...raw, scenario: { ...versionOne, mission: scenarioJson.mission } })).toThrow(/version/);
    expect(() => validateGameData({ ...raw, scenario: { ...scenarioJson, version: 3 } })).toThrow(/version/);
    expect(() => validateGameData({ ...raw, scenario: { ...versionOne, version: 2 } })).toThrow(/mission is required/);
    const badNoise = { ...scenarioJson, mission: { ...scenarioJson.mission, externalNoise: 'urban' } };
    expect(() => validateGameData({ ...raw, scenario: badNoise })).toThrow(/externalNoise/);
    const seeded = { ...scenarioJson, mission: { ...scenarioJson.mission, seed: 42 } };
    expect(validateGameData({ ...raw, scenario: seeded }).scenario.mission?.seed).toBe(42);
  });
});

describe('automatic detection switch and phases', () => {
  it('hides detected emitters when automatic detection is off', () => {
    const state = newState();
    const emitter = { id: 'E1', threatId: 'X', label: 'E1', xM: 1, yM: 1, freqMhz: 59 };
    state.setEmitters([emitter], {
      pairs: [],
      emitters: [{ emitterId: 'E1', detected: true, bestSensorId: null, bestSnrDb: 20, bestPd: 1 }],
    });
    expect(state.isEmitterVisible('E1')).toBe(true);
    state.selectEmitter('E1');
    const events: string[] = [];
    state.on('autoDetectChanged', (enabled) => events.push(`auto:${enabled}`));
    state.on('emitterSelectionChanged', (id) => events.push(`select:${id}`));
    state.setAutoDetectEnabled(false);
    expect(state.isEmitterVisible('E1')).toBe(false);
    expect(state.visibleEmitters.length).toBe(0);
    expect(events).toEqual(['auto:false', 'select:null']);
    state.setGroundTruthEnabled(true);
    expect(state.isEmitterVisible('E1')).toBe(true);
  });

  it('MissionState moves between plan and execute with an event', () => {
    const mission = new MissionState();
    const phases: string[] = [];
    mission.on('phaseChanged', (phase) => phases.push(phase));
    expect(mission.phase).toBe('plan');
    expect(mission.setPhase('execute')).toBe(true);
    expect(mission.setPhase('execute')).toBe(false);
    mission.setPhase('plan');
    expect(phases).toEqual(['execute', 'plan']);
  });
});
