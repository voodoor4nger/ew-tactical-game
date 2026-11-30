/**
 * Which sidebar sections belong to which phase of the mission, and in what order.
 *
 * Planning shows what planning needs (the force, the site check); the mission
 * shows what is worked with while the clock runs (teams, signals). The tools for
 * building and inspecting a world (terrain generator, link-model switches) belong
 * to the sandbox and appear only there.
 *
 * Sections that decide for themselves stay out of it: "objectives" and "teams"
 * follow the phase on their own, "sandbox" follows its switch.
 */
import type { MissionPhase } from '../game/missionState';
import type { MissionRuntime } from '../game/missionRuntime';
import type { AppContext } from './appContext';

/** Sidebar sections from top to bottom. */
export const SECTION_ORDER: readonly string[] = [
  'sandbox',
  'objectives',
  'plan',
  'sensors',
  'overlay',
  'threat',
  'teams',
  'signals',
  'map',
  'terrain',
];

/** The sections this module shows and hides. */
export const PHASED_SECTIONS: readonly string[] = ['plan', 'sensors', 'overlay', 'threat', 'signals', 'map', 'terrain'];

/** The phased sections that are visible in a phase, with the sandbox on or off. */
export function visibleSections(phase: MissionPhase, sandboxOn: boolean): ReadonlySet<string> {
  if (phase === 'brief' || phase === 'plan') {
    return new Set(['plan', 'sensors', 'overlay', 'threat', 'map', ...(sandboxOn ? ['terrain'] : [])]);
  }
  // Mission and debrief: the tagged signals; the force is fixed and the planning aids are off.
  return new Set(['signals', 'map']);
}

export interface SandboxSwitch {
  readonly enabled: boolean;
  onChanged(listener: () => void): void;
}

/** What the layout switches besides whole sections. */
export interface ExpertParts {
  /** Controls of the link model in the threat section (shadowing). */
  setLinkModelControlsVisible(visible: boolean): void;
}

export function addPhaseLayout(context: AppContext, runtime: MissionRuntime, sandbox: SandboxSwitch, parts: ExpertParts): void {
  context.sidebar.orderSections(SECTION_ORDER);
  const apply = (): void => {
    const visible = visibleSections(runtime.state.phase, sandbox.enabled);
    for (const id of PHASED_SECTIONS) context.sidebar.getSection(id)?.setVisible(visible.has(id));
    parts.setLinkModelControlsVisible(sandbox.enabled);
    // Seed, cell index and grid size are facts about the generated world, not about the mission.
    context.statusBar.setWorldFactsVisible(sandbox.enabled);
  };
  runtime.state.on('phaseChanged', apply);
  sandbox.onChanged(apply);
  apply();
  context.addDebugProbe('layout', () => ({
    phase: runtime.state.phase,
    sandbox: sandbox.enabled,
    visible: [...visibleSections(runtime.state.phase, sandbox.enabled)],
  }));
}
