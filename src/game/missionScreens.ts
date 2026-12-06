/**
 * The mission's full-screen panels: the brief (mission text, the supported
 * operation, threat cards), the threat-card viewer that can be opened at any time,
 * and the debrief (score per target, misidentifications, exposure events).
 */
import type { AppContext } from '../ui/appContext';
import type { MissionRuntime } from './missionRuntime';
import { formatHoldTime, objectiveLines, objectiveVerb } from './objectives';
import type { JamScore, MissionScore, TargetScore } from './scoring';
import { threatPriority } from './threatCards';
import type { ThreatCard } from './threatCards';
import { clearSessionScenario } from '../editor/sandbox';
import type { MissionEntry } from './missions';
import { formatMissionClock } from './timeControls';

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className !== '') element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

/** One threat card as a DOM element. */
export function threatCardElement(card: ThreatCard): HTMLElement {
  const root = make('article', 'threat-card');
  root.dataset.threatId = card.threatId;
  const head = make('header', 'threat-card-head');
  head.append(make('h3', 'threat-card-name', card.name), make('span', 'threat-card-priority', `${card.priority} pts`));
  const picture = make('div', 'threat-card-picture', card.hopping ? 'HOPPER' : card.signalType.split(' ')[0].toUpperCase());
  picture.setAttribute('aria-hidden', 'true');
  const facts = make('dl', 'threat-card-facts');
  const fact = (name: string, value: string): void => {
    facts.append(make('dt', '', name), make('dd', '', value));
  };
  fact('Role', card.role);
  fact('Band', card.band);
  fact('Signal', card.signalType);
  fact('Bandwidth', card.bandwidth);
  fact('Hopping', card.hopping ? 'yes' : 'no');
  fact('Behaviour', card.behavior);
  fact('Equipment', card.equipment);
  fact('How to find it', card.howToFind);
  root.append(head, picture, facts);
  return root;
}

/** "H+05:00" */
export function hourText(timeS: number): string {
  return `H+${formatMissionClock(timeS)}`;
}

/** One row of the debrief table as plain strings (also used by tests). */
export function debriefRow(target: TargetScore): string[] {
  return [
    target.label,
    `${target.priority}`,
    !target.found ? 'not found' : target.fixId === null ? 'found, no fix nominated' : `${target.fixId} at ${hourText(target.nominatedAtS ?? 0)}`,
    target.missM === null ? '–' : `${Math.round(target.missM)} m`,
    target.ellipseAreaKm2 === null ? '–' : `${target.ellipseAreaKm2.toFixed(2)} km²`,
    target.fixId === null ? '–' : target.insideEllipse ? 'yes' : 'no',
    target.firstBearingS === null ? '–' : hourText(target.firstBearingS),
    target.deadlineS === null ? 'none' : hourText(target.deadlineS),
    target.fixId === null ? '–' : target.onTime ? 'on time' : 'late',
    target.points.toFixed(1),
  ];
}

/** One row of the debrief's jamming table as plain strings. */
export function jamDebriefRow(entry: JamScore): string[] {
  return [
    entry.label,
    objectiveVerb(entry.task),
    `${Math.floor(entry.effectiveS)} s of ${formatHoldTime(entry.requiredS)}`,
    entry.effectiveS >= entry.requiredS ? 'achieved' : entry.effectiveS > 0 ? 'partly' : 'no effect',
    `${entry.points.toFixed(1)} / ${entry.maxPoints}`,
  ];
}

export const JAM_DEBRIEF_COLUMNS: readonly string[] = ['Target', 'Task', 'Effect held', 'Result', 'Points'];

export const DEBRIEF_COLUMNS: readonly string[] = [
  'Target', 'Priority', 'Result', 'Miss', '95 % ellipse', 'Truth inside', 'First bearing', 'Deadline', 'Timing', 'Points',
];

/** The missions on offer and the one being played (null: a scenario loaded from a file). */
export interface MissionChoice {
  readonly missions: readonly MissionEntry[];
  readonly currentId: string | null;
}

/** Address of a mission: the page itself for the default, `?mission=<id>` for the others. */
export function missionAddress(entry: MissionEntry, pathname: string): string {
  return entry.file === null ? pathname : `${pathname}?mission=${encodeURIComponent(entry.id)}`;
}

/**
 * The mission in five steps, for the first screen of the brief: a heading and one
 * sentence each. `hasFlot`: teams are held to the friendly side of a front line.
 * `jamTasks`: the mission has links to degrade or disrupt.
 */
export function briefSteps(hasFlot: boolean, jamTasks: boolean): ReadonlyArray<readonly [head: string, detail: string]> {
  return [
    ['Plan', `Buy teams within your points and click the map to place them${hasFlot ? ', on your side of the blue line (the FLOT)' : ''}. High ground with a view of the enemy hears more.`],
    ['Start', 'Start the mission. Click a team to operate its receiver; the others work on the tasks you give them.'],
    ['Find', 'Look for a signal in the bands the threat cards name. Click its peak on the spectrum and press Tag signal.'],
    ['Fix', 'Put two DF teams in different places on it (Watch on its row). Where their bearings cross is the fix. Cueing a team you are not operating is a radio call from the one you are.'],
    [
      jamTasks ? 'Report and jam' : 'Report',
      `Nominate the fix to report it: that is what scores${jamTasks ? '. Then put a jammer where it has a clear path to the links you are to degrade or disrupt' : ''}. Every transmission, and every jammer, can give a team away.`,
    ],
  ];
}

export interface MissionScreens {
  showMissions(): void;
  showBrief(): void;
  showThreatCards(): void;
  showDebrief(): void;
  close(): void;
  readonly isOpen: boolean;
}

export function addMissionScreens(
  context: AppContext,
  runtime: MissionRuntime,
  cards: readonly ThreatCard[],
  choice: MissionChoice = { missions: [], currentId: null },
): MissionScreens {
  const overlay = make('div', 'modal-overlay');
  overlay.id = 'mission-modal';
  overlay.hidden = true;
  const panel = make('div', 'modal-panel');
  const header = make('header', 'modal-header');
  const title = make('h2', 'modal-title');
  const closeButton = make('button', 'btn modal-close', '×');
  closeButton.type = 'button';
  closeButton.id = 'modal-close';
  closeButton.title = 'Close';
  header.append(title, closeButton);
  const body = make('div', 'modal-body');
  const footer = make('footer', 'modal-footer');
  panel.append(header, body, footer);
  overlay.append(panel);
  document.body.append(overlay);

  const close = (): void => {
    overlay.hidden = true;
  };
  closeButton.addEventListener('click', close);
  overlay.addEventListener('pointerdown', (event) => {
    if (event.target === overlay) close();
  });
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !overlay.hidden) {
      event.stopPropagation();
      close();
    }
  }, true);

  const open = (heading: string): void => {
    title.textContent = heading;
    body.replaceChildren();
    footer.replaceChildren();
    overlay.hidden = false;
  };
  const button = (text: string, onClick: () => void, primary = false): HTMLButtonElement => {
    const element = make('button', primary ? 'btn btn-primary' : 'btn', text);
    element.type = 'button';
    element.addEventListener('click', onClick);
    return element;
  };
  const cardGrid = (): HTMLElement => {
    const grid = make('div', 'threat-card-grid');
    for (const card of cards) grid.append(threatCardElement(card));
    return grid;
  };

  const showThreatCards = (): void => {
    open('Threat cards');
    body.append(
      make('p', 'modal-text', 'What is known about the enemy systems. Bands and behaviour only: frequencies and positions are for you to find.'),
      cardGrid(),
    );
    footer.append(button('Close', close, true));
  };

  const showMissions = (): void => {
    open('Missions');
    body.append(make('p', 'modal-text', 'Each mission is played on its own map. Choosing one starts it from the brief; the mission in progress is abandoned.'));
    const list = make('div', 'mission-list');
    list.id = 'mission-list';
    for (const entry of choice.missions) {
      const current = entry.id === choice.currentId;
      const card = make('article', current ? 'mission-card is-current' : 'mission-card');
      card.dataset.missionId = entry.id;
      const head = make('header', 'mission-card-head');
      head.append(make('h3', 'mission-card-name', entry.name), make('span', 'mission-card-landform', entry.landform));
      const play = button(current ? 'Restart' : 'Play', () => {
        // A scenario loaded from a file would otherwise take precedence over the address.
        clearSessionScenario();
        window.location.assign(missionAddress(entry, window.location.pathname));
      }, !current);
      play.classList.add('mission-card-play');
      card.append(head, make('p', 'modal-text', entry.summary), play);
      list.append(card);
    }
    body.append(list);
    if (choice.currentId === null) body.append(make('p', 'modal-text', 'You are playing a scenario loaded from a file.'));
    footer.append(button('Close', close));
  };

  /**
   * Tabs inside the modal body: one panel shown at a time. Every panel stays in the
   * document, so nothing a tab holds is lost by looking at another.
   */
  const tabs = (entries: ReadonlyArray<{ id: string; label: string; panel: HTMLElement }>): void => {
    const strip = make('div', 'modal-tabs');
    strip.setAttribute('role', 'tablist');
    const buttons = entries.map((entry, index) => {
      const tab = make('button', 'btn modal-tab', entry.label);
      tab.type = 'button';
      tab.id = `brief-tab-${entry.id}`;
      tab.setAttribute('role', 'tab');
      entry.panel.id = `brief-panel-${entry.id}`;
      entry.panel.setAttribute('role', 'tabpanel');
      tab.addEventListener('click', () => select(index));
      return tab;
    });
    const select = (chosen: number): void => {
      entries.forEach((entry, index) => {
        entry.panel.hidden = index !== chosen;
        buttons[index].classList.toggle('is-active', index === chosen);
        buttons[index].setAttribute('aria-selected', index === chosen ? 'true' : 'false');
      });
      body.scrollTop = 0;
    };
    strip.append(...buttons);
    body.append(strip, ...entries.map((entry) => entry.panel));
    select(0);
  };

  const showBrief = (): void => {
    const { settings } = runtime;
    const operation = settings.operation;
    open(operation?.name ?? context.data.scenario.name);

    // --- Mission: what to do, the situation, how a mission goes, the force ---------------
    const missionPanel = make('div', 'modal-tab-panel');
    const emitters = runtime.sim.emitters.filter((emitter) => emitter.side === 'enemy');
    const threatOf = (emitterId: string): string | null => emitters.find((emitter) => emitter.id === emitterId)?.threatId ?? null;
    const lines = objectiveLines(
      settings.objectives,
      emitters.map((emitter) => emitter.id),
      (emitterId) => cards.find((card) => card.threatId === threatOf(emitterId))?.name ?? threatOf(emitterId) ?? 'unknown system',
      (emitterId) => threatPriority(cards, threatOf(emitterId)),
    );
    const jamTasks = lines.some((line) => !line.startsWith('Locate'));
    if (lines.length > 0) {
      const tasks = make('section', 'modal-section');
      tasks.id = 'brief-tasks';
      tasks.append(make('h3', 'modal-subtitle', 'Your tasks'));
      const taskList = make('ul', 'modal-list modal-tasks');
      for (const line of lines) taskList.append(make('li', '', line));
      tasks.append(taskList);
      missionPanel.append(tasks);
    }
    if (settings.briefing !== undefined) {
      missionPanel.append(make('h3', 'modal-subtitle', 'Situation'), make('p', 'modal-text', settings.briefing));
    }
    const steps = make('ol', 'brief-steps');
    steps.id = 'brief-steps';
    for (const [head, detail] of briefSteps(operation !== undefined, jamTasks)) {
      const step = make('li', 'brief-step');
      step.append(make('strong', 'brief-step-head', head), make('span', 'brief-step-detail', detail));
      steps.append(step);
    }
    missionPanel.append(make('h3', 'modal-subtitle', 'How a mission goes'), steps);
    missionPanel.append(
      make('h3', 'modal-subtitle', 'Your force'),
      make('p', 'modal-text', `${settings.budgetPoints} points for up to ${settings.maxTeams} teams. Mission length ${formatMissionClock(settings.missionLengthS)}. A team that moves needs ${Math.round(settings.setupTimeS / 60)} min to set up again.`),
    );

    // --- Rules: the detail, for when it is wanted ------------------------------------------
    const rulesPanel = make('div', 'modal-tab-panel');
    if (jamTasks) {
      const section = make('section', 'modal-section');
      section.id = 'brief-jamming';
      section.append(
        make('h3', 'modal-subtitle', 'Jamming'),
        make(
          'p',
          'modal-text',
          'Degrade and disrupt are jamming tasks. Find the signal, work out where it comes from, and put a jammer team where it has a clear path to that station: the jamming has to arrive stronger than the signal the station is listening to. A jammer is found quickly, and it blinds your own receivers on that frequency while it is on.',
        ),
      );
      rulesPanel.append(section);
    }
    if (operation !== undefined) {
      const section = make('section', 'modal-section');
      section.id = 'brief-operation';
      section.append(make('h3', 'modal-subtitle', `Supported manoeuvre: ${operation.unitName} (${operation.echelon === 'BN' ? 'battalion' : 'brigade'})`));
      section.append(make('p', 'modal-text', operation.summary));
      const list = make('ul', 'modal-list');
      const frontMoves = operation.flot.some((frame) => frame.line.some((point, i) => point.xM !== operation.flot[0].line[i].xM || point.yM !== operation.flot[0].line[i].yM));
      const moveStart = operation.flot.find((frame, index) => index + 1 < operation.flot.length && frame.line.some((point, i) => point.yM !== operation.flot[index + 1].line[i].yM || point.xM !== operation.flot[index + 1].line[i].xM));
      list.append(
        make('li', '', `The blue line on the map is the FLOT. Teams can only be placed, and later moved, on the friendly side of it.`),
      );
      if (frontMoves) {
        list.append(
          make('li', '', `The advance starts at ${hourText(moveStart?.timeS ?? 0)} and reaches ${operation.objective.name} at ${hourText(operation.flot[operation.flot.length - 1].timeS)}.`),
          make('li', '', `A fix supports the attack when you report it before the FLOT comes within ${(operation.supportDistanceM / 1000).toFixed(1)} km of that emitter. Later fixes score less.`),
          make('li', '', `Positions the ${operation.echelon === 'BN' ? 'battalion' : 'brigade'} overruns go off the air.`),
        );
      } else {
        list.append(
          make('li', '', `The front does not move in this mission: ${operation.unitName} holds ${operation.objective.name}.`),
          make('li', '', 'No target has a deadline. A fix counts whenever you report it before the mission ends.'),
        );
      }
      section.append(list);
      rulesPanel.append(section);
    }
    const enemyDf = runtime.sim.enemyDf;
    if (enemyDf !== null) {
      const section = make('section', 'modal-section');
      section.id = 'brief-enemy-df';
      section.append(make('h3', 'modal-subtitle', 'Enemy direction finding'));
      const list = make('ul', 'modal-list');
      list.append(
        make('li', '', `The enemy has ${enemyDf.sites.length} direction-finding sites on its side of the FLOT. A team that only listens gives them nothing.`),
        make('li', '', `Putting another team on a signal is a cue called from the team you are operating, and every cue and every fix report is a short transmission: each site that hears it takes a bearing on the team that sent it, not on the team that was cued. A jammer gives them a bearing every ${enemyDf.jamBearingIntervalS} seconds.`),
        make('li', '', `When their fix on a team is tighter than about ${enemyDf.actionCepM} m they act on it: fire arrives ${Math.round(enemyDf.reactionDelayS / 60)} minutes later, and hits a team still within ${enemyDf.lethalRadiusM} m of where they think it is.`),
        make('li', '', 'The Teams panel shows what the enemy has on each team. Moving shakes the bearings off; terrain between a team and the DF sites keeps it from being heard at all.'),
        make('li', '', 'Each DF site reports over one of the datalinks. While that link is disrupted by your jamming, or once its station is overrun, the site is out of the picture.'),
      );
      section.append(list);
      rulesPanel.append(section);
    }

    // --- Threat cards ------------------------------------------------------------------------
    const cardsPanel = make('div', 'modal-tab-panel');
    cardsPanel.append(
      make('p', 'modal-text', 'What is known about the enemy systems. Bands and behaviour only: frequencies and positions are for you to find.'),
      cardGrid(),
    );

    tabs([
      { id: 'mission', label: 'Mission', panel: missionPanel },
      ...(rulesPanel.childElementCount > 0 ? [{ id: 'rules', label: 'Rules of this mission', panel: rulesPanel }] : []),
      { id: 'cards', label: 'Threat cards', panel: cardsPanel },
    ]);
    footer.append(button(runtime.state.phase === 'brief' ? 'Begin planning' : 'Close', () => {
      if (runtime.state.phase === 'brief') runtime.state.setPhase('plan');
      close();
    }, true));
  };

  const showDebrief = (): void => {
    const score: MissionScore = runtime.sim.score(cards);
    open('Debrief');
    const summary = make('div', 'debrief-summary');
    summary.id = 'debrief-summary';
    summary.append(
      make('div', 'debrief-total', `${score.total.toFixed(1)} / ${score.maxPoints} points`),
      make('div', 'debrief-line', `${score.targetsFixed} of ${score.targets.length} targets fixed (truth inside the 95 % ellipse), ${score.targetsFound} found. Mission time ${formatMissionClock(runtime.engine.timeS)}.`),
    );
    const table = make('table', 'debrief-table');
    table.id = 'debrief-table';
    const headRow = make('tr', '');
    for (const column of DEBRIEF_COLUMNS) headRow.append(make('th', '', column));
    const thead = make('thead', '');
    thead.append(headRow);
    const tbody = make('tbody', '');
    for (const target of score.targets) {
      const row = make('tr', target.insideEllipse ? 'is-hit' : target.fixId !== null ? 'is-miss' : '');
      for (const cell of debriefRow(target)) row.append(make('td', '', cell));
      tbody.append(row);
    }
    table.append(thead, tbody);
    const jamTable = make('table', 'debrief-table');
    jamTable.id = 'debrief-jamming';
    if (score.jamming.length > 0) {
      const jamHead = make('tr', '');
      for (const column of JAM_DEBRIEF_COLUMNS) jamHead.append(make('th', '', column));
      const jamThead = make('thead', '');
      jamThead.append(jamHead);
      const jamBody = make('tbody', '');
      for (const entry of score.jamming) {
        const row = make('tr', entry.effectiveS >= entry.requiredS ? 'is-hit' : entry.effectiveS > 0 ? '' : 'is-miss');
        for (const cell of jamDebriefRow(entry)) row.append(make('td', '', cell));
        jamBody.append(row);
      }
      jamTable.append(jamThead, jamBody);
    }
    const penalties = make('ul', 'modal-list');
    penalties.id = 'debrief-penalties';
    const settings = runtime.settings.scoring;
    for (const wrong of score.misidentifications) {
      penalties.append(make('li', '', `${wrong.trackId} was ${wrong.truthLabel} but identified as ${wrong.identity}: −${settings?.misidentificationPenalty ?? 10}`));
    }
    if (score.forcedRelocations > 0) penalties.append(make('li', '', `${score.forcedRelocations} forced relocation(s): −${score.forcedRelocations * (settings?.forcedRelocationPenalty ?? 5)}`));
    if (score.lostTeams > 0) penalties.append(make('li', '', `${score.lostTeams} team(s) lost: −${score.lostTeams * (settings?.lostTeamPenalty ?? 20)}`));
    if (penalties.children.length === 0) penalties.append(make('li', '', 'No penalties.'));
    const events = make('ul', 'modal-list debrief-events');
    for (const event of runtime.sim.events) events.append(make('li', '', `${hourText(event.timeS)} ${event.text}`));
    body.append(
      summary,
      table,
      ...(score.jamming.length > 0 ? [make('h3', 'modal-subtitle', `Jamming (${score.jamPoints.toFixed(1)} points)`), jamTable] : []),
      make('h3', 'modal-subtitle', `Penalties (−${score.penaltyPoints})`),
      penalties,
      make('h3', 'modal-subtitle', 'Mission log'),
      events,
      make('p', 'modal-text', 'The map now shows the true emitter positions with every bearing and every fix ellipse of the mission. Close this panel to look at it.'),
    );
    footer.append(button('View the map', close), button('Back to planning', () => {
      close();
      runtime.backToPlan();
    }, true));
  };

  return {
    showMissions,
    showBrief,
    showThreatCards,
    showDebrief,
    close,
    get isOpen() {
      return !overlay.hidden;
    },
  };
}
