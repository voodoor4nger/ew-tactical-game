/**
 * The first-visit tutorial: a dimmed overlay with a cut-out round one element at a
 * time and a card that explains it. What it says is in src/ui/tutorialSteps.ts.
 *
 * Each part starts by itself the first time its moment comes (planning begins, the
 * mission starts, the first signal is tagged) and is remembered in this browser.
 * While a part is showing, the page underneath cannot be clicked and the mission
 * clock is paused. "Tutorial" in the menu shows it all again; "?tutorial=off" in
 * the address keeps it away.
 */
import type { MissionRuntime } from '../game/missionRuntime';
import type { SimSpeed } from '../sim/engine';
import type { AppContext } from './appContext';
import { TutorialProgress, placeCard, stepsOfPart } from './tutorialSteps';
import type { Box, TutorialPart, TutorialStep, TutorialStorage } from './tutorialSteps';

/** Space between the highlighted element and the edge of the cut-out (px). */
const SPOT_PADDING_PX = 6;

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** The element a step points at, when it is on the page and takes up room. */
function visibleTarget(step: TutorialStep): HTMLElement | null {
  if (step.target === null) return null;
  for (const element of document.querySelectorAll<HTMLElement>(step.target)) {
    const rect = element.getBoundingClientRect();
    if (element.offsetParent !== null && rect.width > 0 && rect.height > 0) return element;
  }
  return null;
}

function browserStorage(): TutorialStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** True when the address asks for no tutorial ("?tutorial=off"). */
export function tutorialDisabledByQuery(search: string): boolean {
  return new URLSearchParams(search).get('tutorial') === 'off';
}

export interface Tutorial {
  /** Shows the whole tutorial again, starting with the part for the current phase. */
  restart(): void;
  readonly active: boolean;
}

export function addTutorial(
  context: AppContext,
  runtime: MissionRuntime,
  mainElement: HTMLElement,
  /** Sets the mission speed through the top bar, so its buttons stay in step. */
  setSpeed: (speed: SimSpeed) => void,
): Tutorial {
  const progress = new TutorialProgress(browserStorage());
  const disabled = tutorialDisabledByQuery(window.location.search);

  // --- the overlay ---------------------------------------------------------------------
  const root = make('div', 'tutorial');
  root.id = 'tutorial';
  root.hidden = true;
  /** Dims the page and takes every click meant for it. */
  const shade = make('div', 'tutorial-shade');
  /** The cut-out: an outlined box over the target whose shadow is the dimming. */
  const spot = make('div', 'tutorial-spot');
  const card = make('div', 'tutorial-card');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-labelledby', 'tutorial-title');
  card.setAttribute('aria-describedby', 'tutorial-text');
  const count = make('div', 'tutorial-count');
  count.id = 'tutorial-count';
  const title = make('h2', 'tutorial-title');
  title.id = 'tutorial-title';
  const text = make('p', 'tutorial-text');
  text.id = 'tutorial-text';
  const buttons = make('div', 'tutorial-buttons');
  const skip = make('button', 'btn tutorial-skip', 'Skip the tutorial');
  skip.type = 'button';
  skip.id = 'tutorial-skip';
  skip.title = 'Closes the tutorial for good. "Tutorial" in the menu brings it back.';
  const back = make('button', 'btn tutorial-back', 'Back');
  back.type = 'button';
  back.id = 'tutorial-back';
  const next = make('button', 'btn btn-primary tutorial-next', 'Next');
  next.type = 'button';
  next.id = 'tutorial-next';
  buttons.append(skip, back, next);
  card.append(count, title, text, buttons);
  root.append(shade, spot, card);
  document.body.append(root);

  // --- state ---------------------------------------------------------------------------
  let part: TutorialPart | null = null;
  let steps: TutorialStep[] = [];
  let index = 0;
  let speedBefore: SimSpeed | null = null;
  let focusBefore: HTMLElement | null = null;

  const layout = (): void => {
    if (part === null) return;
    const step = steps[index];
    const target = visibleTarget(step);
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    // The cut-out as numbers: the element itself slides there, so measuring it would give where it was.
    let spotBox: Box | null = null;
    if (target === null) {
      // Nothing to point at: dim everything.
      spot.hidden = true;
      shade.classList.add('is-dark');
    } else {
      const rect = target.getBoundingClientRect();
      // The cut-out stays inside the window even when the target does not.
      const left = Math.max(0, rect.left - SPOT_PADDING_PX);
      const top = Math.max(0, rect.top - SPOT_PADDING_PX);
      const right = Math.min(viewport.width, rect.right + SPOT_PADDING_PX);
      const bottom = Math.min(viewport.height, rect.bottom + SPOT_PADDING_PX);
      spot.hidden = false;
      shade.classList.remove('is-dark');
      spotBox = { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
      spot.style.left = `${spotBox.left}px`;
      spot.style.top = `${spotBox.top}px`;
      spot.style.width = `${spotBox.width}px`;
      spot.style.height = `${spotBox.height}px`;
    }
    const placed = placeCard(spotBox, { width: card.offsetWidth, height: card.offsetHeight }, viewport, step.side);
    card.style.left = `${placed.left}px`;
    card.style.top = `${placed.top}px`;
    card.dataset.side = placed.side;
  };

  const show = (): void => {
    const step = steps[index];
    count.textContent = `${index + 1} of ${steps.length}`;
    title.textContent = step.title;
    text.textContent = step.text;
    back.hidden = index === 0;
    next.textContent = index === steps.length - 1 ? 'Done' : 'Next';
    root.dataset.step = step.id;
    // A target further down the sidebar is brought into view before it is measured.
    visibleTarget(step)?.scrollIntoView({ block: 'center', inline: 'nearest' });
    layout();
    next.focus();
  };

  const end = (): void => {
    if (part === null) return;
    part = null;
    root.hidden = true;
    delete root.dataset.step;
    window.removeEventListener('resize', layout);
    window.removeEventListener('scroll', layout, true);
    // The clock goes back to what it was, if the mission is still running.
    if (speedBefore !== null && runtime.state.phase === 'execute') setSpeed(speedBefore);
    speedBefore = null;
    if (focusBefore !== null && focusBefore.isConnected) focusBefore.focus();
    focusBefore = null;
  };

  const finishPart = (): void => {
    if (part !== null) progress.markSeen(part);
    end();
  };

  const start = (wanted: TutorialPart): boolean => {
    if (part !== null) return false;
    // Steps whose element is not on the page now are left out (a section a scenario does not have).
    const available = stepsOfPart(wanted).filter((step) => step.target === null || visibleTarget(step) !== null);
    if (available.length === 0) return false;
    part = wanted;
    steps = available;
    index = 0;
    focusBefore = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (runtime.state.phase === 'execute') {
      speedBefore = runtime.engine.speed;
      setSpeed(0);
    }
    root.hidden = false;
    root.dataset.part = wanted;
    window.addEventListener('resize', layout);
    window.addEventListener('scroll', layout, true);
    show();
    return true;
  };

  next.addEventListener('click', () => {
    if (index >= steps.length - 1) finishPart();
    else {
      index += 1;
      show();
    }
  });
  back.addEventListener('click', () => {
    if (index === 0) return;
    index -= 1;
    show();
  });
  skip.addEventListener('click', () => {
    progress.switchOff();
    end();
  });

  // The keyboard belongs to the tutorial while it shows: arrows and Enter step through it,
  // Escape closes this part, Tab stays inside the card, and nothing reaches the page below.
  window.addEventListener(
    'keydown',
    (event) => {
      if (part === null) return;
      if (event.key === 'Tab') {
        const order = [skip, back, next].filter((button) => !button.hidden);
        const at = order.indexOf(document.activeElement as HTMLButtonElement);
        const to = order[(at + (event.shiftKey ? order.length - 1 : 1) + order.length) % order.length] ?? next;
        event.preventDefault();
        event.stopPropagation();
        to.focus();
        return;
      }
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        finishPart();
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        next.click();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        back.click();
      } else if (event.key !== 'Enter' && event.key !== ' ') {
        // Enter and Space press the focused button; every other key is swallowed.
        event.preventDefault();
      }
    },
    true,
  );

  // --- when each part comes up ---------------------------------------------------------
  /** Starts a part if it is due. Waits a moment so the screen it points at has settled (a closing modal, a new sidebar). */
  const offer = (wanted: TutorialPart): void => {
    if (disabled || !progress.wants(wanted)) return;
    window.setTimeout(() => {
      if (part !== null || !progress.wants(wanted)) return;
      const phase = runtime.state.phase;
      if (wanted === 'plan' && phase !== 'plan') return;
      if (wanted !== 'plan' && phase !== 'execute') return;
      if (wanted === 'cue' && runtime.state.selectedTrack === null) return;
      // Not on top of a dialog: it is offered again when the phase next changes.
      const modal = document.getElementById('mission-modal');
      if (modal !== null && !modal.hidden) return;
      start(wanted);
    }, 150);
  };
  runtime.state.on('phaseChanged', (phase) => {
    if (phase !== 'execute' && part !== null && part !== 'plan') end();
    if (phase !== 'plan' && part === 'plan') end();
    if (phase === 'plan') offer('plan');
    else if (phase === 'execute') offer('execute');
  });
  runtime.state.on('tracksChanged', (tracks) => {
    if (tracks.length > 0 && runtime.state.phase === 'execute') offer('cue');
  });

  // --- "Tutorial" in the menu ----------------------------------------------------------
  const restart = (): void => {
    end();
    progress.restart();
    const phase = runtime.state.phase;
    if (phase === 'plan') start('plan');
    else if (phase === 'execute') start('execute');
    // In the brief or the debrief there is nothing to point at yet: it starts with the next phase.
  };
  const menuItems = mainElement.querySelector<HTMLElement>('#top-bar-menu-items');
  if (menuItems !== null) {
    const again = make('button', 'btn top-bar-link', 'Tutorial');
    again.type = 'button';
    again.id = 'tutorial-button';
    again.title = 'Shows the tour of the screen again';
    again.addEventListener('click', () => {
      menuItems.hidden = true;
      restart();
    });
    menuItems.append(again);
  }

  context.addDebugProbe('tutorial', () => ({
    active: part !== null,
    part,
    step: part === null ? null : steps[index].id,
    index,
    steps: steps.map((step) => step.id),
    disabled,
    ...progress.state,
  }));

  return {
    restart,
    get active(): boolean {
      return part !== null;
    },
  };
}
