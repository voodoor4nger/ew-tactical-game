/**
 * The first-visit tutorial as data: what is pointed at, in what order, and what is
 * said about it. Pure: no DOM. The overlay that shows it is src/ui/tutorial.ts.
 *
 * The tutorial comes in three parts, each shown when the things it points at are
 * on the screen: planning (when planning starts), the running mission (when the
 * mission first starts) and cueing (when the first signal is tagged).
 */

export type TutorialPart = 'plan' | 'execute' | 'cue';

/** Which side of its target the explanation is put on when there is room. */
export type TutorialSide = 'right' | 'left' | 'top' | 'bottom';

export interface TutorialStep {
  readonly id: string;
  readonly part: TutorialPart;
  /** CSS selector of the element to highlight; null for a step that points at nothing. */
  readonly target: string | null;
  readonly title: string;
  readonly text: string;
  /** Said instead of `text` in a mission without a front line (no FLOT on the map). */
  readonly textWithoutFlot?: string;
  /** Said instead of `text` in a mission without enemy direction finders (teams are found by an exposure meter). */
  readonly textWithoutEnemyDf?: string;
  readonly side: TutorialSide;
}

/** What a step says in a mission: the variant for what that mission lacks, else the usual text. */
export function stepText(step: TutorialStep, mission: { readonly hasFlot: boolean; readonly hasEnemyDf: boolean }): string {
  if (!mission.hasEnemyDf && step.textWithoutEnemyDf !== undefined) return step.textWithoutEnemyDf;
  if (!mission.hasFlot && step.textWithoutFlot !== undefined) return step.textWithoutFlot;
  return step.text;
}

export const TUTORIAL_PARTS: readonly TutorialPart[] = ['plan', 'execute', 'cue'];

export const TUTORIAL_STEPS: readonly TutorialStep[] = [
  // --- planning ----------------------------------------------------------------------
  {
    id: 'plan-welcome',
    part: 'plan',
    target: null,
    title: 'A quick tour',
    text: 'You are planning now: nothing happens until you start the mission. This tour points out where things are. It takes a minute, and it comes back for a second look when the mission starts.',
    side: 'bottom',
  },
  {
    id: 'plan-objectives',
    part: 'plan',
    target: '[data-section="objectives"]',
    title: 'What you have to do',
    text: 'Your tasks, from the brief. "Locate" means get a fix on that system and report it. "Degrade" and "disrupt" are jamming tasks. Progress shows here during the mission.',
    side: 'right',
  },
  {
    id: 'plan-points',
    part: 'plan',
    target: '#plan-budget',
    title: 'Your points',
    text: 'Every team costs points, and you may field only so many teams. Spent and total are shown here. The list below it says what each kind of kit is for; hover a line for its details.',
    side: 'right',
  },
  {
    id: 'plan-units',
    part: 'plan',
    target: '.sensor-place-row',
    title: 'Choose your units',
    text: 'Click a kit, then click the map to place a team with it. A search receiver finds signals. A direction finder (DF) takes bearings: you need two, in different places, for a fix. A jammer is for the jamming tasks. Kit you cannot afford is greyed out.',
    side: 'right',
  },
  {
    id: 'plan-map',
    part: 'plan',
    target: '#map',
    title: 'Place them on the map',
    text: 'Teams go on your side of the blue line (the FLOT). High ground with a view towards the enemy hears more. Drag a team to move it; right-click removes it. Drag the map to pan, use the wheel to zoom.',
    textWithoutFlot: 'Teams can go anywhere on the map. High ground with a view towards the enemy hears more. Drag a team to move it; right-click removes it. Drag the map to pan, use the wheel to zoom.',
    side: 'left',
  },
  {
    id: 'plan-tools',
    part: 'plan',
    target: '[data-section="overlay"]',
    title: 'Planning tools',
    text: 'Select a placed team, then check its site. "Line of sight" paints what it can see. "Coverage" paints where it would hear the enemy system you pick. Move the team until the picture covers where you expect the enemy.',
    side: 'right',
  },
  {
    id: 'plan-reference',
    part: 'plan',
    target: '.top-bar-reference',
    title: 'Brief and threat cards',
    text: 'The brief and the threat cards are one click away at any time. The cards tell you which band each enemy system uses: that is where to look for it.',
    side: 'bottom',
  },
  {
    id: 'plan-start',
    part: 'plan',
    target: '#mission-action',
    title: 'Start the mission',
    text: 'When your teams are placed, the mission is started here. The clock runs from then on, and the kit and positions are fixed (teams can still move). You can come back to planning from the menu, which restarts the mission.',
    side: 'bottom',
  },

  // --- the running mission -----------------------------------------------------------
  {
    id: 'execute-clock',
    part: 'execute',
    target: '.top-bar-time',
    title: 'The clock',
    text: 'The mission is running. It is paused for this tour. Pause whenever you need to think; 2x and 4x pass the time while you wait for a transmission.',
    side: 'bottom',
  },
  {
    id: 'execute-teams',
    part: 'execute',
    target: '#team-list',
    title: 'Control your teams',
    text: 'One row per team. Click a row to operate that team: its receiver is the one shown under the map. The list on each row sets what a team does on its own (scan a band, watch a signal, jam). "Move" sends it to a new site with a click on the map.',
    side: 'right',
  },
  {
    id: 'execute-spectrum',
    part: 'execute',
    target: '#spectrum-dock',
    title: 'Find a signal',
    text: 'The receiver of the team you are operating. Set the centre frequency and span to a band from the threat cards. A signal shows as a peak: click it, then press "Tag signal".',
    side: 'top',
  },
  {
    id: 'execute-signals',
    part: 'execute',
    target: '[data-section="signals"]',
    title: 'Tagged signals',
    text: 'Every signal you tag is listed here with its bearings and its fix. Selecting one shows which teams can watch it (take bearings) or jam it.',
    side: 'right',
  },
  {
    id: 'execute-cue',
    part: 'execute',
    target: '#cue-button',
    title: 'Cue other teams',
    text: 'Putting another team on a signal is a cue: a radio call from the team you are operating. It works at once, but the calling team has transmitted. This button cues every other DF team in one call.',
    side: 'right',
  },
  {
    id: 'execute-detection',
    part: 'execute',
    target: '.team-row',
    title: 'The enemy is listening too',
    text: 'A team that only listens cannot be found. Every cue, every fix report and above all jamming gives the enemy a bearing on the team that transmits. Each row says what the enemy has ("not heard", "heard", "enemy fix"), and the bar fills as their fix tightens. When it turns into a countdown, fire is on the way: move that team.',
    textWithoutEnemyDf: 'Each row shows how exposed that team is. Exposure rises slowly while a team listens, faster in view of the enemy, and jumps with every cue, every fix report and above all with jamming. When the bar is full the enemy reacts to that team. Fewer transmissions and a site out of the enemy\'s view keep it low.',
    side: 'right',
  },
  {
    id: 'execute-objectives',
    part: 'execute',
    target: '[data-section="objectives"]',
    title: 'Keep score here',
    text: 'Fixes you have reported and the time earned on each jamming task. "End mission" in the top bar takes you to the debrief when you are done.',
    side: 'right',
  },

  // --- the first tagged signal -------------------------------------------------------
  {
    id: 'cue-actions',
    part: 'cue',
    target: '.signal-row.is-selected .track-actions',
    title: 'Put teams on it',
    text: 'Your first signal. "Watch" has a button for every DF team: press one and that team takes a bearing whenever the signal transmits. "Jam" does the same for jammers. For any team but the one you are operating this is a cue, so the team you are operating transmits. Press a lit button again to take the team off.',
    side: 'right',
  },
  {
    id: 'cue-fix',
    part: 'cue',
    target: '.signal-row.is-selected',
    title: 'From bearings to a fix',
    text: 'Bearings from two places that cross give a fix, drawn on the map as an ellipse: the smaller, the better. "Nominate fix" appears here and reports it, which is what scores. The report is a transmission too.',
    side: 'right',
  },
];

/** The steps of one part, in order. */
export function stepsOfPart(part: TutorialPart): TutorialStep[] {
  return TUTORIAL_STEPS.filter((step) => step.part === part);
}

// ---------------------------------------------------------------------------------------
// Where the explanation goes
// ---------------------------------------------------------------------------------------

export interface Box {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** Gap between the highlighted element and the explanation, and to the window edge (px). */
export const TUTORIAL_GAP_PX = 14;

/**
 * Position of the explanation card for a target. Tries the wanted side, then the
 * others; the first side with room for the whole card wins, with the card slid
 * along the target to stay in the window. With no side that fits (a target that
 * fills the window, such as the map) the card sits inside the target, at its top.
 * With no target the card is centred. The card never leaves the window, even for a
 * target that is partly or wholly outside it.
 */
export function placeCard(
  target: Box | null,
  card: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
  wanted: TutorialSide,
  gap: number = TUTORIAL_GAP_PX,
): { left: number; top: number; side: TutorialSide | 'inside' | 'centre' } {
  const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));
  const maxLeft = Math.max(gap, viewport.width - card.width - gap);
  const maxTop = Math.max(gap, viewport.height - card.height - gap);
  if (target === null) {
    return { left: clamp((viewport.width - card.width) / 2, gap, maxLeft), top: clamp((viewport.height - card.height) / 2, gap, maxTop), side: 'centre' };
  }
  const order: TutorialSide[] = [wanted, ...(['right', 'bottom', 'left', 'top'] as const).filter((side) => side !== wanted)];
  const alongX = clamp(target.left + target.width / 2 - card.width / 2, gap, maxLeft);
  const alongY = clamp(target.top + target.height / 2 - card.height / 2, gap, maxTop);
  for (const side of order) {
    if (side === 'right' && target.left + target.width + gap + card.width + gap <= viewport.width) {
      return { left: clamp(target.left + target.width + gap, gap, maxLeft), top: alongY, side };
    }
    if (side === 'left' && target.left - gap - card.width >= gap) {
      return { left: clamp(target.left - gap - card.width, gap, maxLeft), top: alongY, side };
    }
    if (side === 'bottom' && target.top + target.height + gap + card.height + gap <= viewport.height) {
      return { left: alongX, top: clamp(target.top + target.height + gap, gap, maxTop), side };
    }
    if (side === 'top' && target.top - gap - card.height >= gap) {
      return { left: alongX, top: clamp(target.top - gap - card.height, gap, maxTop), side };
    }
  }
  return { left: alongX, top: clamp(target.top + gap, gap, maxTop), side: 'inside' };
}

// ---------------------------------------------------------------------------------------
// What has been seen
// ---------------------------------------------------------------------------------------

/** The part of the Web Storage interface the tutorial uses. */
export interface TutorialStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const TUTORIAL_STORAGE_KEY = 'ew.tutorial';

/**
 * Remembers which parts of the tutorial this browser has shown, and whether the
 * player switched it off. Storage that is missing or throws (a private window) is
 * treated as empty: the tutorial then shows once per page load.
 */
export class TutorialProgress {
  private seen = new Set<TutorialPart>();
  private off = false;

  constructor(private readonly storage: TutorialStorage | null) {
    try {
      const raw = storage?.getItem(TUTORIAL_STORAGE_KEY) ?? null;
      if (raw !== null) {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed === 'object' && parsed !== null) {
          const record = parsed as { seen?: unknown; off?: unknown };
          if (Array.isArray(record.seen)) {
            for (const part of record.seen) if (TUTORIAL_PARTS.includes(part as TutorialPart)) this.seen.add(part as TutorialPart);
          }
          this.off = record.off === true;
        }
      }
    } catch {
      // Unreadable: start afresh.
    }
  }

  /** True when a part should be shown: not seen yet, and the tutorial not switched off. */
  wants(part: TutorialPart): boolean {
    return !this.off && !this.seen.has(part);
  }

  markSeen(part: TutorialPart): void {
    this.seen.add(part);
    this.save();
  }

  /** The player skipped the tutorial: no part is shown again until it is restarted. */
  switchOff(): void {
    this.off = true;
    this.save();
  }

  /** Shows everything again from the start. */
  restart(): void {
    this.seen.clear();
    this.off = false;
    this.save();
  }

  get state(): { seen: TutorialPart[]; off: boolean } {
    return { seen: TUTORIAL_PARTS.filter((part) => this.seen.has(part)), off: this.off };
  }

  private save(): void {
    try {
      this.storage?.setItem(TUTORIAL_STORAGE_KEY, JSON.stringify(this.state));
    } catch {
      // Blocked storage: the choice lasts for this page load only.
    }
  }
}
