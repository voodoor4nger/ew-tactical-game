/**
 * The scenario being played or edited: the validated scenario and clutter the app
 * currently runs on. The sandbox editor replaces parts of it; listeners re-resolve
 * the emitters and rebuild the mission.
 */
import { validateGameData } from '../data/loaders';
import type { GameData, Scenario, ScenarioEmitter } from '../data/types';
import { Emitter as EventEmitter } from '../render/emitter';
import type { Unsubscribe } from '../render/emitter';
import { validateClutter } from '../sim/clutter';
import type { ClutterDefinition, ClutterFile } from '../sim/clutter';
import type { ScenarioBundle } from './scenarioIO';

export class ScenarioDraft {
  private currentScenario: Scenario;
  private currentClutter: ClutterFile;
  private readonly changed = new EventEmitter<'emitters' | 'clutter'>();

  constructor(
    bundle: ScenarioBundle,
    private readonly catalogue: Pick<GameData, 'threats' | 'sensors' | 'vegetation'>,
  ) {
    this.currentScenario = bundle.scenario;
    this.currentClutter = bundle.clutter;
  }

  get scenario(): Scenario {
    return this.currentScenario;
  }

  get clutter(): ClutterFile {
    return this.currentClutter;
  }

  get bundle(): ScenarioBundle {
    return { scenario: this.currentScenario, clutter: this.currentClutter };
  }

  onChange(listener: (what: 'emitters' | 'clutter') => void): Unsubscribe {
    return this.changed.on(listener);
  }

  /**
   * Replaces the scenario's emitters. Objectives and paths that refer to a removed
   * emitter are dropped. The whole scenario is validated first; an invalid edit
   * throws (with the validator's message) and changes nothing.
   */
  setEmitters(emitters: readonly ScenarioEmitter[]): void {
    // Objectives and flight paths of an emitter that is no longer there go with it.
    const ids = new Set(emitters.map((emitter) => emitter.id));
    const current = this.currentScenario.mission;
    const mission =
      current === undefined
        ? undefined
        : {
            ...current,
            ...(current.objectives === undefined ? {} : { objectives: current.objectives.filter((objective) => ids.has(objective.emitterId)) }),
            ...(current.paths === undefined ? {} : { paths: current.paths.filter((path) => ids.has(path.emitterId)) }),
            // An enemy DF site whose reporting link is gone simply reports by other means.
            ...(current.enemyDf === undefined
              ? {}
              : {
                  enemyDf: {
                    ...current.enemyDf,
                    sites: current.enemyDf.sites.map((site) => {
                      if (site.reportsVia === undefined || ids.has(site.reportsVia)) return site;
                      const { reportsVia: _gone, ...rest } = site;
                      return rest;
                    }),
                  },
                }),
          };
    this.currentScenario = validateGameData({
      threats: this.catalogue.threats,
      sensors: this.catalogue.sensors,
      vegetation: this.catalogue.vegetation,
      scenario: { ...this.currentScenario, ...(mission === undefined ? {} : { mission }), emitters },
    }).scenario;
    this.changed.emit('emitters');
  }

  /** Replaces the clutter emitters, validated the same way. */
  setClutter(emitters: readonly ClutterDefinition[]): void {
    this.currentClutter = validateClutter({ version: this.currentClutter.version, note: this.currentClutter.note, emitters });
    this.changed.emit('clutter');
  }
}
