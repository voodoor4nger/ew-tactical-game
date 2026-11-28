/**
 * The detection controller: keeps `state.emitters` and `state.detections` in step
 * with what they depend on. `GameState` itself never calls the sim.
 *
 *   terrain changed (also the first one)  -> resolve the scenario emitters on it
 *                                            (snap rules), then evaluate
 *   sensor added / moved / rotated / removed, shadowing toggled -> evaluate
 *
 * `evaluateDetections` runs synchronously on the main thread: it is one link per
 * sensor / emitter pair (at most 4 x 6), cheap enough to follow a drag.
 *
 * Call `addDetectionController` before the features that draw emitters and after
 * the composition root's own terrain listener, so the state is already up to date
 * when their listeners run.
 */
import { evaluateDetections } from '../sim/detection';
import type { DetectionState } from '../sim/detection';
import { resolveScenarioEmitters } from '../sim/scenario';
import type { Scenario, Terrain } from '../data/types';
import type { AppContext } from './appContext';

/** What the 'detections' debug probe returns. */
export interface DetectionProbe {
  /** Ground truth: every emitter resolved on the current terrain. */
  readonly emitters: readonly { id: string; label: string; threatId: string; xM: number; yM: number; freqMhz: number }[];
  /** The detection state the store holds. */
  readonly stored: DetectionState;
  /** `evaluateDetections` run at the call with the current inputs: equals `stored` unless the store is stale. */
  readonly fresh: DetectionState;
  /** Number of evaluations so far. */
  readonly evaluationCount: number;
  /** Number of times the emitters were resolved against a terrain. */
  readonly resolveCount: number;
  /** Duration of the last evaluation (ms). */
  readonly lastEvaluationMs: number;
}

/** Where the scenario's emitters come from when they can change at run time (the sandbox editor). */
export interface ScenarioSource {
  readonly scenario: Scenario;
  onChange(listener: (what: 'emitters' | 'clutter') => void): unknown;
}

export function addDetectionController(context: AppContext, source?: ScenarioSource): void {
  const { state, data } = context;
  let evaluationCount = 0;
  let resolveCount = 0;
  let lastEvaluationMs = 0;

  const compute = (): DetectionState =>
    evaluateDetections(state.sensors, state.emitters, data, context.terrain, state.shadowingEnabled);

  const evaluate = (): void => {
    const startMs = performance.now();
    const detections = compute();
    lastEvaluationMs = performance.now() - startMs;
    evaluationCount += 1;
    state.setDetections(detections);
  };

  state.on('sensorAdded', evaluate);
  state.on('sensorRemoved', evaluate);
  state.on('sensorChanged', evaluate);
  state.on('shadowingChanged', evaluate);

  const resolve = (terrain: Terrain): void => {
    const emitters = resolveScenarioEmitters(source?.scenario ?? data.scenario, data.threats, terrain);
    const startMs = performance.now();
    const detections = evaluateDetections(state.sensors, emitters, data, terrain, state.shadowingEnabled);
    lastEvaluationMs = performance.now() - startMs;
    evaluationCount += 1;
    resolveCount += 1;
    state.setEmitters(emitters, detections);
  };
  context.onTerrainChanged(resolve);
  // The sandbox editor changed the scenario's emitters: place them again.
  source?.onChange((what) => {
    if (what === 'emitters') resolve(context.terrain);
  });

  context.addDebugProbe('detections', (): DetectionProbe => ({
    emitters: state.emitters.map((emitter) => ({ ...emitter })),
    stored: state.detections,
    fresh: compute(),
    evaluationCount,
    resolveCount,
    lastEvaluationMs,
  }));
}
