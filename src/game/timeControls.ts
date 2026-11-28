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

export function addTimeControls(mainElement: HTMLElement, runtime: MissionRuntime): HTMLElement {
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
    for (const [speed, button] of speedButtons) button.classList.toggle('is-active', runtime.engine.speed === speed);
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

  bar.append(title, clock, length, buttons);
  mainElement.prepend(bar);
  runtime.engine.onTick(refresh);
  runtime.onRebuilt(refresh);
  refresh();
  return bar;
}
