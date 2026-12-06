import { describe, expect, it } from 'vitest';
import {
  TUTORIAL_GAP_PX,
  TUTORIAL_PARTS,
  TUTORIAL_STEPS,
  TUTORIAL_STORAGE_KEY,
  TutorialProgress,
  placeCard,
  stepText,
  stepsOfPart,
} from '../src/ui/tutorialSteps';
import type { TutorialStorage } from '../src/ui/tutorialSteps';

const VIEWPORT = { width: 1440, height: 900 };
const CARD = { width: 360, height: 200 };

function memoryStorage(initial: Record<string, string> = {}): TutorialStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => {
      data[key] = value;
    },
  };
}

describe('the tutorial steps', () => {
  it('cover what a first-time player has to find, in the order they need it', () => {
    expect(stepsOfPart('plan').map((step) => step.id)).toEqual([
      'plan-welcome',
      'plan-objectives',
      'plan-points',
      'plan-units',
      'plan-map',
      'plan-tools',
      'plan-reference',
      'plan-start',
    ]);
    expect(stepsOfPart('execute').map((step) => step.id)).toEqual([
      'execute-clock',
      'execute-teams',
      'execute-spectrum',
      'execute-signals',
      'execute-cue',
      'execute-detection',
      'execute-objectives',
    ]);
    expect(stepsOfPart('cue').map((step) => step.id)).toEqual(['cue-actions', 'cue-fix']);
  });

  it('every step belongs to a part, has a unique id, a short title and a text that fits the card', () => {
    expect(new Set(TUTORIAL_STEPS.map((step) => step.id)).size).toBe(TUTORIAL_STEPS.length);
    for (const step of TUTORIAL_STEPS) {
      expect(TUTORIAL_PARTS).toContain(step.part);
      expect(step.id.startsWith(`${step.part}-`)).toBe(true);
      expect(step.title.length).toBeGreaterThan(3);
      expect(step.title.length).toBeLessThanOrEqual(32);
      expect(step.text.length).toBeGreaterThan(60);
      expect(step.text.length).toBeLessThanOrEqual(420);
    }
    // Only the welcome points at nothing.
    expect(TUTORIAL_STEPS.filter((step) => step.target === null).map((step) => step.id)).toEqual(['plan-welcome']);
  });

  it('points at the units, the points, the planning tools, the start button, team control, cueing and detection', () => {
    const targetOf = (id: string): string | null => TUTORIAL_STEPS.find((step) => step.id === id)!.target;
    expect(targetOf('plan-units')).toBe('.sensor-place-row');
    expect(targetOf('plan-points')).toBe('#plan-budget');
    expect(targetOf('plan-tools')).toBe('[data-section="overlay"]');
    expect(targetOf('plan-start')).toBe('#mission-action');
    expect(targetOf('execute-teams')).toBe('#team-list');
    expect(targetOf('execute-cue')).toBe('#cue-button');
    expect(targetOf('execute-detection')).toBe('.team-row');
    const said = (id: string): string => TUTORIAL_STEPS.find((step) => step.id === id)!.text;
    expect(said('execute-cue')).toContain('transmitted');
    expect(said('execute-detection')).toContain('cannot be found');
    expect(said('cue-actions')).toContain('the team you are operating transmits');
  });
});

describe('what a step says in a mission that lacks something', () => {
  const step = (id: string) => TUTORIAL_STEPS.find((candidate) => candidate.id === id)!;

  it('does not mention the blue line where there is no front line', () => {
    expect(stepText(step('plan-map'), { hasFlot: true, hasEnemyDf: true })).toContain('blue line');
    const without = stepText(step('plan-map'), { hasFlot: false, hasEnemyDf: true });
    expect(without).not.toContain('blue line');
    expect(without).toContain('anywhere on the map');
  });

  it('describes the exposure meter where there are no enemy direction finders', () => {
    expect(stepText(step('execute-detection'), { hasFlot: true, hasEnemyDf: true })).toContain('cannot be found');
    const without = stepText(step('execute-detection'), { hasFlot: true, hasEnemyDf: false });
    expect(without).not.toContain('cannot be found');
    expect(without).not.toContain('countdown');
    expect(without).toContain('Exposure rises slowly while a team listens');
  });

  it('every other step says the same everywhere, and the variants fit the card too', () => {
    for (const candidate of TUTORIAL_STEPS) {
      for (const variant of [candidate.textWithoutFlot, candidate.textWithoutEnemyDf]) {
        if (variant !== undefined) expect(variant.length).toBeLessThanOrEqual(420);
      }
      if (candidate.id !== 'plan-map' && candidate.id !== 'execute-detection') {
        expect(stepText(candidate, { hasFlot: false, hasEnemyDf: false })).toBe(candidate.text);
      }
    }
  });
});

describe('where the explanation goes', () => {
  it('is centred when there is nothing to point at', () => {
    expect(placeCard(null, CARD, VIEWPORT, 'right')).toEqual({ left: 540, top: 350, side: 'centre' });
  });

  it('goes on the wanted side when there is room, level with the middle of the target', () => {
    const target = { left: 16, top: 300, width: 268, height: 100 };
    expect(placeCard(target, CARD, VIEWPORT, 'right')).toEqual({ left: 16 + 268 + TUTORIAL_GAP_PX, top: 250, side: 'right' });
    const button = { left: 365, top: 5, width: 104, height: 27 };
    const below = placeCard(button, CARD, VIEWPORT, 'bottom');
    expect(below).toMatchObject({ top: 5 + 27 + TUTORIAL_GAP_PX, side: 'bottom' });
    expect(below.left).toBeCloseTo(365 + 52 - 180, 9);
  });

  it('takes another side when the wanted one has no room', () => {
    // At the right edge: no room on the right, so below.
    const corner = { left: 1200, top: 5, width: 230, height: 27 };
    const placed = placeCard(corner, CARD, VIEWPORT, 'right');
    expect(placed.side).toBe('bottom');
    expect(placed.left + CARD.width).toBeLessThanOrEqual(VIEWPORT.width - TUTORIAL_GAP_PX);
    // A strip along the bottom: above it.
    const dock = { left: 300, top: 532, width: 1140, height: 340 };
    expect(placeCard(dock, CARD, VIEWPORT, 'top')).toMatchObject({ side: 'top', top: 532 - TUTORIAL_GAP_PX - CARD.height });
  });

  it('never leaves the window, wherever the target is', () => {
    for (const left of [-200, 0, 300, 900, 1300, 1600]) {
      for (const top of [-100, 0, 400, 800, 1200]) {
        for (const side of ['right', 'left', 'top', 'bottom'] as const) {
          const placed = placeCard({ left, top, width: 180, height: 60 }, CARD, VIEWPORT, side);
          expect(placed.left).toBeGreaterThanOrEqual(TUTORIAL_GAP_PX);
          expect(placed.top).toBeGreaterThanOrEqual(TUTORIAL_GAP_PX);
          expect(placed.left + CARD.width).toBeLessThanOrEqual(VIEWPORT.width - TUTORIAL_GAP_PX);
          expect(placed.top + CARD.height).toBeLessThanOrEqual(VIEWPORT.height - TUTORIAL_GAP_PX);
        }
      }
    }
  });

  it('sits inside a target that fills the window (the map), and beside it when one side is free', () => {
    const everything = { left: 0, top: 0, width: 1440, height: 900 };
    expect(placeCard(everything, CARD, VIEWPORT, 'left').side).toBe('inside');
    const map = { left: 300, top: 37, width: 1140, height: 820 };
    // No room left of the map (the sidebar is 300 px), above or below: inside, at its top.
    const placed = placeCard(map, CARD, VIEWPORT, 'left');
    expect(placed.side).toBe('inside');
    expect(placed.top).toBe(37 + TUTORIAL_GAP_PX);
  });

  it('still shows a card that is larger than a small window', () => {
    const placed = placeCard(null, { width: 360, height: 300 }, { width: 320, height: 240 }, 'right');
    expect(placed).toEqual({ left: TUTORIAL_GAP_PX, top: TUTORIAL_GAP_PX, side: 'centre' });
  });
});

describe('what has been seen', () => {
  it('wants every part on a first visit and remembers each one shown', () => {
    const storage = memoryStorage();
    const progress = new TutorialProgress(storage);
    for (const part of TUTORIAL_PARTS) expect(progress.wants(part)).toBe(true);
    progress.markSeen('plan');
    expect(progress.wants('plan')).toBe(false);
    expect(progress.wants('execute')).toBe(true);
    // The next visit starts from what was stored.
    const again = new TutorialProgress(storage);
    expect(again.state).toEqual({ seen: ['plan'], off: false });
    expect(again.wants('plan')).toBe(false);
    expect(again.wants('cue')).toBe(true);
  });

  it('skipping switches every part off until it is restarted', () => {
    const storage = memoryStorage();
    const progress = new TutorialProgress(storage);
    progress.switchOff();
    for (const part of TUTORIAL_PARTS) expect(new TutorialProgress(storage).wants(part)).toBe(false);
    progress.restart();
    expect(JSON.parse(storage.data[TUTORIAL_STORAGE_KEY])).toEqual({ seen: [], off: false });
    for (const part of TUTORIAL_PARTS) expect(new TutorialProgress(storage).wants(part)).toBe(true);
  });

  it('survives storage that is missing, throws, or holds rubbish', () => {
    expect(new TutorialProgress(null).wants('plan')).toBe(true);
    const broken: TutorialStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    const progress = new TutorialProgress(broken);
    expect(progress.wants('plan')).toBe(true);
    progress.markSeen('plan'); // does not throw; lasts for this page load
    expect(progress.wants('plan')).toBe(false);
    for (const rubbish of ['not json', '42', 'null', '{"seen":"plan"}', '{"seen":["nonsense", 7],"off":"yes"}']) {
      const stored = new TutorialProgress(memoryStorage({ [TUTORIAL_STORAGE_KEY]: rubbish }));
      expect(stored.state).toEqual({ seen: [], off: false });
    }
  });
});
