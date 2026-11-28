/** Top bar: the mission clock and the time controls (pause, 1x, 2x, 4x). */
import { SIM_SPEEDS } from '../sim/engine';
import type { SimSpeed } from '../sim/engine';
import type { MissionRuntime } from './missionRuntime';

/** "MM:SS" of a mission time in seconds. */
export function formatMissionClock(timeS: number): string {
  const totalS = Math.max(0, Math.floor(timeS));
  const minutes = Math.floor(totalS / 60);
  const seconds = totalS % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function addTimeControls(
  mainElement: HTMLElement,
  runtime: MissionRuntime,
  canStart: () => boolean,
  onPlanChanged: (listener: () => void) => void,
  screens: { showMissions(): void; showBrief(): void; showThreatCards(): void; showDebrief(): void },
): HTMLElement {
  const bar = document.createElement('header');
  bar.id = 'top-bar';

  const title = document.createElement('span');
  title.className = 'top-bar-label';
  title.textContent = 'Mission clock';
  const clock = document.createElement('span');
  clock.id = 'mission-clock';
  clock.className = 'top-bar-clock';
  const length = document.createElement('span');
  length.className = 'top-bar-length';
  length.textContent = `/ ${formatMissionClock(runtime.engine.missionLengthS)}`;

  const buttons = document.createElement('div');
  buttons.className = 'top-bar-speeds';
  const speedButtons = new Map<SimSpeed, HTMLButtonElement>();
  const refresh = (): void => {
    clock.textContent = formatMissionClock(runtime.engine.timeS);
    const executing = runtime.state.phase === 'execute';
    for (const [speed, button] of speedButtons) {
      button.classList.toggle('is-active', executing && runtime.engine.speed === speed);
      button.disabled = !executing;
    }
    const current = runtime.state.phase;
    phase.textContent = current === 'brief' ? 'Brief' : current === 'plan' ? 'Plan' : current === 'execute' ? 'Execute' : 'Debrief';
    phase.classList.toggle('is-execute', executing);
    action.textContent =
      current === 'brief' ? 'Read the brief' : current === 'plan' ? 'Start mission' : current === 'execute' ? 'End mission' : 'Show debrief';
    action.disabled = current === 'plan' && !canStart();
    replan.hidden = current !== 'execute' && current !== 'debrief';
  };
  for (const speed of SIM_SPEEDS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn top-bar-speed';
    button.dataset.speed = String(speed);
    button.textContent = speed === 0 ? 'Pause' : `${speed}x`;
    button.addEventListener('click', () => {
      runtime.engine.speed = speed;
      refresh();
    });
    speedButtons.set(speed, button);
    buttons.append(button);
  }

  const phase = document.createElement('span');
  phase.id = 'mission-phase';
  phase.className = 'top-bar-phase';
  const action = document.createElement('button');
  action.type = 'button';
  action.id = 'mission-action';
  action.className = 'btn btn-primary top-bar-action';
  action.addEventListener('click', () => {
    const current = runtime.state.phase;
    if (current === 'brief') screens.showBrief();
    else if (current === 'plan') runtime.startMission();
    else if (current === 'execute') runtime.sim.end();
    else screens.showDebrief();
    refresh();
  });
  const briefButton = document.createElement('button');
  briefButton.type = 'button';
  briefButton.id = 'brief-button';
  briefButton.className = 'btn top-bar-link';
  briefButton.textContent = 'Brief';
  briefButton.addEventListener('click', () => screens.showBrief());
  const cardsButton = document.createElement('button');
  cardsButton.type = 'button';
  cardsButton.id = 'threat-cards-button';
  cardsButton.className = 'btn top-bar-link';
  cardsButton.textContent = 'Threat cards';
  cardsButton.addEventListener('click', () => screens.showThreatCards());
  const missionsButton = document.createElement('button');
  missionsButton.type = 'button';
  missionsButton.id = 'missions-button';
  missionsButton.className = 'btn top-bar-link';
  missionsButton.textContent = 'Missions';
  missionsButton.addEventListener('click', () => screens.showMissions());
  const replan = document.createElement('button');
  replan.type = 'button';
  replan.id = 'replan-button';
  replan.className = 'btn top-bar-link';
  replan.textContent = 'Back to planning';
  replan.addEventListener('click', () => runtime.backToPlan());
  bar.append(phase, title, clock, length, action, replan, briefButton, cardsButton, missionsButton, buttons);
  mainElement.prepend(bar);
  runtime.engine.onTick(refresh);
  runtime.onRebuilt(refresh);
  runtime.state.on('phaseChanged', refresh);
  onPlanChanged(refresh);
  refresh();
  return bar;
}
