import { describe, expect, it } from 'vitest';
import { ScenarioDraft } from '../src/editor/draft';
import { parseScenarioBundle, serializeScenarioBundle } from '../src/editor/scenarioIO';
import { CLUTTER, DATA } from './helpers/missionWorld';

describe('ScenarioDraft', () => {
  const draft = (): ScenarioDraft => new ScenarioDraft({ scenario: DATA.scenario, clutter: CLUTTER }, DATA);

  it('deleting an emitter takes its objectives and its flight path with it', () => {
    const edited = draft();
    expect(edited.scenario.mission!.objectives!.some((objective) => objective.emitterId === 'E6')).toBe(true);
    expect(edited.scenario.mission!.paths!.some((path) => path.emitterId === 'E6')).toBe(true);
    edited.setEmitters(edited.scenario.emitters.filter((emitter) => emitter.id !== 'E6' && emitter.id !== 'E4'));
    const mission = edited.scenario.mission!;
    expect(mission.objectives!.map((objective) => `${objective.task} ${objective.emitterId}`)).toEqual([
      'locate E1', 'locate E2', 'locate E3', 'locate E5',
    ]);
    expect(mission.paths).toEqual([]);
    // The DF site that reported over E4 stays, without that link; the others keep theirs.
    expect(mission.enemyDf!.sites.map((site) => `${site.id}:${site.reportsVia ?? '-'}`)).toEqual(['DF1:E2', 'DF2:-', 'DF3:E5']);
    // The edited scenario still saves and loads.
    const reloaded = parseScenarioBundle(serializeScenarioBundle(edited.bundle), DATA);
    expect(reloaded.scenario.mission!.objectives).toEqual(mission.objectives);
  });

  it('other edits keep every objective; the objectives survive a save and load', () => {
    const edited = draft();
    edited.setEmitters(edited.scenario.emitters.map((emitter) => (emitter.id === 'E1' ? { ...emitter, xM: emitter.xM + 30 } : emitter)));
    expect(edited.scenario.mission!.objectives).toEqual(DATA.scenario.mission!.objectives);
    const reloaded = parseScenarioBundle(serializeScenarioBundle(edited.bundle), DATA);
    expect(reloaded.scenario.mission!.objectives).toEqual(DATA.scenario.mission!.objectives);
    expect(reloaded.scenario.mission!.exposure!.jamRatePerMin).toBe(0.15);
  });
});
