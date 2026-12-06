/**
 * Top bar. Three groups: where the mission stands (phase and the one step forward),
 * the clock with its speed buttons (while the mission runs), and reference (brief,
 * threat cards, and a menu for the things that leave the mission).
 */
import { SIM_SPEEDS } from '../sim/engine';
import type { SimSpeed } from '../sim/engine';
import type { MissionPhase } from './missionState';
import type { MissionRuntime } from './missionRuntime';

/** "MM:SS" of a mission time in seconds. */
export function formatMissionClock(timeS: number): string {
  const totalS = Math.max(0, Math.floor(timeS));
  const minutes = Math.floor(totalS / 60);
  const seconds = totalS % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/** What the top bar shows in a phase. */
export interface TopBarView {
  readonly phaseLabel: string;
  /** The one step forward. */
  readonly actionLabel: string;
  /** The step forward is the filled button, except "End mission": that one must not invite a click. */
  readonly actionPrimary: boolean;
  /** The running clock; otherwise only the mission length is shown. */
  readonly clockRunning: boolean;
  readonly speedsVisible: boolean;
  /** "Restart from planning" is offered once there is a mission to restart. */
  readonly restartVisible: boolean;
}

export function topBarView(phase: MissionPhase): TopBarView {
  switch (phase) {
    case 'brief':
      return { phaseLabel: 'Brief', actionLabel: 'Read the brief', actionPrimary: true, clockRunning: false, speedsVisible: false, restartVisible: false };
    case 'plan':
      return { phaseLabel: 'Plan', actionLabel: 'Start mission', actionPrimary: true, clockRunning: false, speedsVisible: false, restartVisible: false };
    case 'execute':
      return { phaseLabel: 'Execute', actionLabel: 'End mission', actionPrimary: false, clockRunning: true, speedsVisible: true, restartVisible: true };
    default:
      return { phaseLabel: 'Debrief', actionLabel: 'Show debrief', actionPrimary: true, clockRunning: true, speedsVisible: false, restartVisible: true };
  }
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== '') node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function linkButton(id: string, label: string, onClick: () => void): HTMLButtonElement {
  const button = make('button', 'btn top-bar-link', label);
  button.type = 'button';
  button.id = id;
  button.addEventListener('click', onClick);
  return button;
}

export function addTimeControls(
  mainElement: HTMLElement,
  runtime: MissionRuntime,
  canStart: () => boolean,
  onPlanChanged: (listener: () => void) => void,
  screens: { showMissions(): void; showBrief(): void; showThreatCards(): void; showDebrief(): void },
): { readonly element: HTMLElement; setSpeed(speed: SimSpeed): void } {
  const bar = make('header', '');
  bar.id = 'top-bar';

  // --- where the mission stands -------------------------------------------------------
  const phase = make('span', 'top-bar-phase');
  phase.id = 'mission-phase';
  const action = make('button', 'btn top-bar-action');
  action.type = 'button';
  action.id = 'mission-action';
  const startHint = make('span', 'top-bar-hint');
  startHint.id = 'mission-action-hint';
  const stand = make('div', 'top-bar-group');
  stand.append(phase, action, startHint);

  // --- clock and speeds -----------------------------------------------------------------
  const title = make('span', 'top-bar-label');
  const clock = make('span', 'top-bar-clock');
  clock.id = 'mission-clock';
  const length = make('span', 'top-bar-length');
  const speeds = make('div', 'top-bar-speeds');
  const speedButtons = new Map<SimSpeed, HTMLButtonElement>();
  const time = make('div', 'top-bar-group top-bar-time');
  time.append(title, clock, length, speeds);

  // --- reference and menu ---------------------------------------------------------------
  const menuButton = linkButton('top-bar-menu', 'Menu ▾', () => setMenuOpen(menuItems.hidden === true));
  menuButton.setAttribute('aria-haspopup', 'true');
  const menuItems = make('div', 'top-bar-menu-items');
  menuItems.id = 'top-bar-menu-items';
  menuItems.hidden = true;
  const menu = make('div', 'top-bar-menu');
  menu.append(menuButton, menuItems);
  const setMenuOpen = (open: boolean): void => {
    menuItems.hidden = !open;
    menuButton.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  const fromMenu = (run: () => void) => (): void => {
    setMenuOpen(false);
    run();
  };

  // --- "are you sure" for the two actions that throw the mission away ---------------------
  const confirmBox = make('div', 'top-bar-confirm');
  confirmBox.id = 'top-bar-confirm';
  confirmBox.hidden = true;
  confirmBox.setAttribute('role', 'alertdialog');
  const confirmText = make('span', 'top-bar-confirm-text');
  const confirmYes = make('button', 'btn top-bar-link top-bar-confirm-yes');
  confirmYes.type = 'button';
  confirmYes.id = 'top-bar-confirm-yes';
  const confirmNo = make('button', 'btn top-bar-link', 'Keep playing');
  confirmNo.type = 'button';
  confirmNo.id = 'top-bar-confirm-no';
  confirmBox.append(confirmText, confirmYes, confirmNo);
  let confirmed: (() => void) | null = null;
  /** The button that raised the question: the keyboard focus goes back to it. */
  let confirmOpener: HTMLElement | null = null;
  const closeConfirm = (): void => {
    const hadFocus = document.activeElement instanceof Node && confirmBox.contains(document.activeElement);
    confirmBox.hidden = true;
    confirmed = null;
    if (hadFocus && confirmOpener !== null && confirmOpener.isConnected) confirmOpener.focus();
    confirmOpener = null;
  };
  const askFirst = (question: string, yesLabel: string, run: () => void, opener: HTMLElement): void => {
    confirmOpener = opener;
    confirmText.textContent = question;
    confirmYes.textContent = yesLabel;
    confirmed = run;
    confirmBox.hidden = false;
    confirmNo.focus();
  };
  confirmYes.addEventListener('click', () => {
    const run = confirmed;
    closeConfirm();
    run?.();
    refresh();
  });
  confirmNo.addEventListener('click', closeConfirm);

  const refresh = (): void => {
    const current = runtime.state.phase;
    const view = topBarView(current);
    phase.textContent = view.phaseLabel;
    phase.classList.toggle('is-execute', current === 'execute');
    action.textContent = view.actionLabel;
    action.classList.toggle('btn-primary', view.actionPrimary);
    const blocked = current === 'plan' && !canStart();
    action.disabled = blocked;
    // Say why the button is grey instead of leaving the player to guess.
    startHint.textContent = blocked ? 'Place at least one team to start' : '';
    startHint.hidden = !blocked;

    title.textContent = view.clockRunning ? 'Mission clock' : 'Mission length';
    clock.hidden = !view.clockRunning;
    clock.textContent = formatMissionClock(runtime.engine.timeS);
    length.textContent = view.clockRunning
      ? `/ ${formatMissionClock(runtime.engine.missionLengthS)}`
      : formatMissionClock(runtime.engine.missionLengthS);
    speeds.hidden = !view.speedsVisible;
    for (const [speed, button] of speedButtons) {
      button.classList.toggle('is-active', view.speedsVisible && runtime.engine.speed === speed);
      button.disabled = !view.speedsVisible;
    }
    replan.hidden = !view.restartVisible;
    // A question about a mission that is no longer running has no answer.
    if (!confirmBox.hidden && current !== 'execute') closeConfirm();
  };

  for (const speed of SIM_SPEEDS) {
    const button = make('button', 'btn top-bar-speed', speed === 0 ? 'Pause' : `${speed}x`);
    button.type = 'button';
    button.dataset.speed = String(speed);
    button.addEventListener('click', () => {
      runtime.engine.speed = speed;
      refresh();
    });
    speedButtons.set(speed, button);
    speeds.append(button);
  }

  action.addEventListener('click', () => {
    const current = runtime.state.phase;
    if (current === 'brief') screens.showBrief();
    else if (current === 'plan') runtime.startMission();
    else if (current === 'execute') {
      askFirst('End the mission now and go to the debrief?', 'End mission', () => runtime.sim.end(), action);
      return;
    } else screens.showDebrief();
    refresh();
  });

  const briefButton = linkButton('brief-button', 'Brief', () => screens.showBrief());
  const cardsButton = linkButton('threat-cards-button', 'Threat cards', () => screens.showThreatCards());
  const missionsButton = linkButton('missions-button', 'Missions', fromMenu(() => screens.showMissions()));
  const replan = linkButton(
    'replan-button',
    'Restart from planning',
    fromMenu(() => {
      // After the debrief there is nothing left to lose; mid-mission there is.
      if (runtime.state.phase === 'execute') {
        askFirst('Go back to planning? The mission restarts and what you have found is lost.', 'Restart', () => runtime.backToPlan(), menuButton);
      } else {
        runtime.backToPlan();
      }
    }),
  );
  menuItems.append(missionsButton, replan);
  const reference = make('div', 'top-bar-group top-bar-reference');
  reference.append(briefButton, cardsButton, menu);

  bar.append(stand, time, reference, confirmBox);
  mainElement.prepend(bar);

  // The menu and the question close on a click elsewhere and on Escape.
  document.addEventListener('pointerdown', (event) => {
    if (!(event.target instanceof Node)) return;
    if (!menu.contains(event.target)) setMenuOpen(false);
    if (!confirmBox.hidden && !confirmBox.contains(event.target) && event.target !== action && !menu.contains(event.target)) closeConfirm();
  });
  // In the capture phase, and the key is used up: Escape closes the topmost thing only
  // (it would otherwise also clear the selected team, see src/ui/sensorPanel.ts).
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape' || (menuItems.hidden && confirmBox.hidden)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!confirmBox.hidden) closeConfirm();
      else setMenuOpen(false);
    },
    true,
  );

  runtime.engine.onTick(refresh);
  runtime.onRebuilt(refresh);
  runtime.state.on('phaseChanged', refresh);
  onPlanChanged(refresh);
  refresh();
  return {
    element: bar,
    /** Sets the mission speed as a press on a speed button would: the buttons show it. */
    setSpeed(speed: SimSpeed): void {
      runtime.engine.speed = speed;
      refresh();
    },
  };
}
