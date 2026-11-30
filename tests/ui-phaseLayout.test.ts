import { describe, expect, it } from 'vitest';
import { briefSteps } from '../src/game/missionScreens';
import { topBarView } from '../src/game/timeControls';
import { PHASED_SECTIONS, SECTION_ORDER, visibleSections } from '../src/ui/phaseLayout';

describe('sidebar sections by phase', () => {
  it('planning shows the force and the planning aids, not the mission panels', () => {
    for (const phase of ['brief', 'plan'] as const) {
      const visible = visibleSections(phase, false);
      expect([...visible].sort()).toEqual(['map', 'overlay', 'plan', 'sensors']);
      expect(visible.has('signals')).toBe(false);
    }
  });

  it('the mission shows the signals and none of the planning sections', () => {
    for (const phase of ['execute', 'debrief'] as const) {
      const visible = visibleSections(phase, false);
      expect([...visible].sort()).toEqual(['map', 'signals']);
      for (const id of ['plan', 'sensors', 'overlay', 'threat', 'terrain']) expect(visible.has(id)).toBe(false);
    }
  });

  it('the terrain generator and the threat profile figures show only with the sandbox, and only while planning', () => {
    expect(visibleSections('plan', false).has('threat')).toBe(false);
    expect(visibleSections('plan', true).has('threat')).toBe(true);
    expect(visibleSections('execute', true).has('threat')).toBe(false);
    expect(visibleSections('plan', false).has('terrain')).toBe(false);
    expect(visibleSections('plan', true).has('terrain')).toBe(true);
    expect(visibleSections('brief', true).has('terrain')).toBe(true);
    expect(visibleSections('execute', true).has('terrain')).toBe(false);
  });

  it('every phased section has a place in the order, objectives first and the mission panels together', () => {
    for (const id of PHASED_SECTIONS) expect(SECTION_ORDER).toContain(id);
    expect(SECTION_ORDER.indexOf('objectives')).toBeLessThan(SECTION_ORDER.indexOf('plan'));
    expect(SECTION_ORDER.indexOf('sensors')).toBeLessThan(SECTION_ORDER.indexOf('overlay'));
    expect(SECTION_ORDER.indexOf('teams') + 1).toBe(SECTION_ORDER.indexOf('signals'));
    expect(new Set(SECTION_ORDER).size).toBe(SECTION_ORDER.length);
  });
});

describe('the top bar by phase', () => {
  it('has one step forward per phase, filled except for ending the mission', () => {
    expect(topBarView('brief')).toMatchObject({ actionLabel: 'Read the brief', actionPrimary: true });
    expect(topBarView('plan')).toMatchObject({ actionLabel: 'Start mission', actionPrimary: true });
    expect(topBarView('execute')).toMatchObject({ actionLabel: 'End mission', actionPrimary: false });
    expect(topBarView('debrief')).toMatchObject({ actionLabel: 'Show debrief', actionPrimary: true });
  });

  it('shows the speed buttons only while the mission runs, and the clock from then on', () => {
    expect(topBarView('plan')).toMatchObject({ speedsVisible: false, clockRunning: false, restartVisible: false });
    expect(topBarView('brief')).toMatchObject({ speedsVisible: false, clockRunning: false, restartVisible: false });
    expect(topBarView('execute')).toMatchObject({ speedsVisible: true, clockRunning: true, restartVisible: true });
    expect(topBarView('debrief')).toMatchObject({ speedsVisible: false, clockRunning: true, restartVisible: true });
  });
});

describe('the brief in five steps', () => {
  it('names plan, start, find, fix and report, one sentence each', () => {
    const steps = briefSteps(true, false);
    expect(steps.map(([head]) => head)).toEqual(['Plan', 'Start', 'Find', 'Fix', 'Report']);
    for (const [, detail] of steps) {
      expect(detail.length).toBeGreaterThan(40);
      expect(detail.length).toBeLessThan(190);
    }
    expect(steps[0][1]).toContain('blue line');
    expect(steps[4][1]).not.toContain('jammer where');
  });

  it('mentions the front line only when there is one, and jamming only when it is tasked', () => {
    expect(briefSteps(false, false)[0][1]).not.toContain('blue line');
    const withJamming = briefSteps(true, true);
    expect(withJamming[4][0]).toBe('Report and jam');
    expect(withJamming[4][1]).toContain('degrade or disrupt');
  });
});
