/**
 * Objectives section of the sidebar: the mission's task list from the brief, with
 * the progress of each jamming objective. Shown while planning and during the mission.
 */
import type { AppContext } from '../ui/appContext';
import type { MissionRuntime } from './missionRuntime';
import type { JamObjectiveStatus } from './missionSim';
import { formatHoldTime, locateEmitterIds, objectiveVerb } from './objectives';
import type { ThreatCard } from './threatCards';

const EFFECT_TEXT: Readonly<Record<JamObjectiveStatus['effect'], string>> = {
  none: 'no effect',
  degraded: 'link degraded',
  disrupted: 'link disrupted',
};

/** One line of status for a jamming objective. */
export function jamStatusText(status: JamObjectiveStatus): string {
  const progress = `${Math.floor(status.effectiveS)} / ${formatHoldTime(status.objective.durationS)}`;
  if (status.complete) return `${progress} · done`;
  if (status.overrun) return `${progress} · target overrun`;
  const partial = status.effect !== 'none' && status.coverageShare < 1 ? ` on ${Math.round(100 * status.coverageShare)} % of its channels` : '';
  return `${progress} · now: ${EFFECT_TEXT[status.effect]}${partial}`;
}

export function addObjectivesPanel(context: AppContext, runtime: MissionRuntime, cards: readonly ThreatCard[]): void {
  const sim = runtime.sim;
  const section = context.sidebar.addSection('objectives', 'Objectives', 'teams');
  const list = document.createElement('div');
  list.className = 'objective-list';
  list.id = 'objective-list';
  section.addElement(list);
  const note = section.addNote('');

  const nameOf = (emitterId: string): string => {
    const threatId = sim.emitters.find((emitter) => emitter.id === emitterId)?.threatId ?? null;
    return cards.find((card) => card.threatId === threatId)?.name ?? threatId ?? 'unknown system';
  };

  const row = (title: string, status: string, share: number | null, done: boolean): HTMLElement => {
    const root = document.createElement('div');
    root.className = 'objective-row';
    root.classList.toggle('is-done', done);
    const head = document.createElement('div');
    head.className = 'objective-title';
    head.textContent = title;
    const line = document.createElement('div');
    line.className = 'objective-status';
    line.textContent = status;
    root.append(head, line);
    if (share !== null) {
      const track = document.createElement('div');
      track.className = 'team-meter';
      const fill = document.createElement('div');
      fill.className = 'team-meter-fill';
      fill.style.width = `${100 * Math.min(1, Math.max(0, share))}%`;
      track.append(fill);
      root.append(track);
    }
    return root;
  };

  const render = (): void => {
    const phase = runtime.state.phase;
    section.setVisible(phase === 'plan' || phase === 'execute');
    list.replaceChildren();
    const enemyIds = sim.emitters.filter((emitter) => emitter.side === 'enemy').map((emitter) => emitter.id);
    const locateIds = locateEmitterIds(runtime.settings.objectives, enemyIds);
    if (locateIds.length > 0) {
      const counts = new Map<string, number>();
      for (const id of locateIds) counts.set(nameOf(id), (counts.get(nameOf(id)) ?? 0) + 1);
      const reported = new Set(runtime.state.nominatedFixes.map((fix) => fix.trackId)).size;
      list.append(
        row(
          `Locate ${[...counts].map(([name, count]) => (count === 1 ? name : `${name} ×${count}`)).join(', ')}`,
          `${reported} of ${locateIds.length} fixes reported`,
          null,
          reported >= locateIds.length,
        ),
      );
    }
    const jamming = sim.jamObjectiveStatus;
    for (const status of jamming) {
      const what = status.objective.description ?? nameOf(status.objective.emitterId);
      list.append(
        row(
          `${objectiveVerb(status.objective.task)} ${what}`,
          jamStatusText(status),
          status.effectiveS / status.objective.durationS,
          status.complete,
        ),
      );
    }
    note.textContent =
      jamming.length === 0
        ? ''
        : phase === 'plan'
          ? 'Degrade and disrupt tasks need a jammer team (HAMMER-J or LANCE-J) with a good path to the target.'
          : 'Tag the target signal, select it, then give a jammer team the task "Jam selected track".';
  };

  sim.onObjectivesChanged(render);
  runtime.state.on('phaseChanged', render);
  runtime.state.on('fixesChanged', render);
  render();
}
