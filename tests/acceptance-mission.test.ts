/**
 * Scripted acceptance test of the default mission, "Ridgeline Watch" v2.
 *
 * A scripted player (tests/helpers/scriptedPlayer.ts) plays the whole mission with
 * three teams through the simulation's own controls: it scans, tunes to what the
 * scanning teams flag, tags what stands out on the trace, identifies signals by the
 * bandwidth the threat cards give, cues the other teams, and nominates fixes. It
 * never reads the ground truth; the truth is only used afterwards, to score.
 */
import { describe, expect, it } from 'vitest';
import threatCardsJson from '../public/data/threatCards.json';
import { isFriendlySide } from '../src/game/operation';
import type { MissionScore } from '../src/game/scoring';
import { validateThreatCards } from '../src/game/threatCards';
import { DATA, newWorld } from './helpers/missionWorld';
import type { World } from './helpers/missionWorld';
import { ScriptedPlayer } from './helpers/scriptedPlayer';

const CARDS = validateThreatCards(threatCardsJson, DATA.threats.map((threat) => threat.id));

/** Three teams on the friendly side: two interferometers and a directional set, 95 of 100 points. */
const TEAMS: Array<{ kit: string; xM: number; yM: number; mast?: boolean }> = [
  { kit: 'VECTOR-DF', xM: 9720, yM: 10_680, mast: true },
  { kit: 'VECTOR-DF', xM: 12_600, yM: 7320 },
  { kit: 'SENTRY-D', xM: 6360, yM: 14_520 },
];

interface Playthrough {
  world: World;
  player: ScriptedPlayer;
  score: MissionScore;
  hopperTrackId: string | null;
}

function play(): Playthrough {
  const world = newWorld();
  const { sim, state } = world;
  for (const team of TEAMS) {
    const sensor = state.addSensor(team.kit, team.xM, team.yM);
    if (sensor === null) throw new Error(`could not place ${team.kit}`);
    if (team.mast === true) state.setMast(sensor.id, true);
  }
  sim.start();
  const player = new ScriptedPlayer(sim, state);
  // The threat cards: a 200 kHz block is a MAGPIE-3, a 2 MHz block a HERON-12; narrow carriers are not threats.
  const byWidth = (bandwidthHz: number): string => (bandwidthHz >= 1_000_000 ? 'HERON-12' : bandwidthHz >= 120_000 ? 'MAGPIE-3' : 'neutral');

  // 1. Search: two teams sweep UHF and L band and flag the steady signals.
  sim.setTask('S2', { kind: 'scan', minMhz: 225, maxMhz: 450 });
  sim.setTask('S1', { kind: 'scan', minMhz: 1000, maxMhz: 1500 });
  player.run(20);
  sim.setTask('S1', { kind: 'scan', minMhz: 225, maxMhz: 450 });
  player.run(20);

  // 2. Work through what was flagged: tune, tag, identify, cue, fix, report.
  for (const signal of sim.possibleSignals.filter((entry) => entry.hopBandMhz === null)) {
    const trackId = player.tagAt('S1', signal.freqMhz, byWidth);
    if (trackId === null) continue;
    const identity = sim.mission.getTrack(trackId)!.identity;
    if (identity !== 'neutral') player.fixTrack('S1', trackId, identity === 'HERON-12' ? 20 : 25);
  }

  // 3. The hopping voice net: park mid-band and wait for the scattered dots of a burst.
  let hopperTrackId: string | null = null;
  let previous: Float32Array | null = null;
  while (!sim.engine.finished && sim.engine.timeS < 900 && hopperTrackId === null) {
    const { tuning, maxHold } = player.observe('S1', 59, 5, 1);
    const levels = Array.from(maxHold).filter((value) => !Number.isNaN(value)).sort((a, b) => a - b);
    const median = levels[levels.length >> 1];
    // Dots that were not there a second ago: a steady net is there every time, a hopper is not.
    let peakBin = -1;
    let clusters = 0;
    let inRun = false;
    for (let bin = 0; bin < maxHold.length; bin += 1) {
      const fresh = maxHold[bin] > median + 12 && !(previous !== null && previous[bin] > median + 12);
      if (fresh) {
        if (!inRun) clusters += 1;
        inRun = true;
        if (peakBin < 0 || maxHold[bin] > maxHold[peakBin]) peakBin = bin;
      } else inRun = false;
    }
    const hadPrevious = previous !== null;
    previous = maxHold;
    if (!hadPrevious || clusters < 3) continue;
    const track = sim.mission.tagSignal({
      trace: maxHold, tuning, markerBin: peakBin, hopping: true,
      timeS: sim.engine.timeS, sensorId: 'S1', sources: sim.sourcesFor(state.getSensor('S1')!),
    });
    sim.mission.identifyTrack(track.id, 'KESTREL-7');
    hopperTrackId = track.id;
    // Cue the two other teams; all three watch for the next transmissions.
    sim.sendCue('S1', track.id, ['S2', 'S3']);
    sim.setTask('S1', { kind: 'watch', trackId: track.id });
    for (let waitedS = 0; waitedS < 240 && !sim.engine.finished; waitedS += 5) {
      player.run(5);
      if (new Set(sim.mission.lobsOfTrack(track.id).map((lob) => lob.teamId)).size >= 3) break;
    }
    if (sim.mission.currentFixOf(track.id) !== null) sim.nominateFix(track.id, 'S1');
  }

  // 4. Hold until the end of the mission.
  player.run(sim.engine.missionLengthS);
  return { world, player, score: sim.score(CARDS), hopperTrackId };
}

describe('Ridgeline Watch v2, played by the scripted player with three teams', () => {
  const game = play();
  const { sim, state } = game.world;

  it('fields three teams within the budget, all on the friendly side of the FLOT', () => {
    expect(state.sensorCount).toBe(3);
    expect(state.spentPoints).toBeLessThanOrEqual(DATA.scenario.mission!.budgetPoints);
    const operation = DATA.scenario.mission!.operation!;
    for (const team of TEAMS) expect(isFriendlySide(operation, 0, team.xM, team.yM)).toBe(true);
    // the enemy side is refused
    expect(newWorld().state.addSensor('SWEEP-W', 7600, 4400)).not.toBeNull(); // the bare store has no FLOT rule ...
    expect(isFriendlySide(operation, 0, 7600, 4400)).toBe(false); // ... the app adds it as the placement filter
  });

  it('plays the full 20 minutes and ends in the debrief', () => {
    expect(sim.engine.finished).toBe(true);
    expect(sim.engine.timeS).toBe(1200);
    expect(sim.mission.phase).toBe('debrief');
  });

  it('clears the mission: most targets fixed with the truth inside the ellipse, on time, no team caught', () => {
    const { score } = game;
    expect(score.targetsFound).toBeGreaterThanOrEqual(5);
    expect(score.targetsFixed).toBeGreaterThanOrEqual(4);
    expect(score.total).toBeGreaterThanOrEqual(80);
    expect(score.total).toBeLessThanOrEqual(score.maxPoints);
    expect(score.misidentifications).toEqual([]);
    expect(score.forcedRelocations).toBe(0);
    expect(score.lostTeams).toBe(0);
    for (const target of score.targets.filter((entry) => entry.fixId !== null)) expect(target.onTime).toBe(true);
    // every MAGPIE-3 command post, the high-value targets, was fixed
    for (const target of score.targets.filter((entry) => entry.label.startsWith('MAGPIE-3'))) {
      expect(target.insideEllipse).toBe(true);
    }
    for (const team of sim.teams) expect(team.exposure).toBeLessThan(sim.exposureSettings.threshold);
  });

  it('definition of done: a KESTREL-7 burst found on the waterfall, two teams cued, three bearings, a fix that contains the truth', () => {
    expect(game.hopperTrackId).not.toBeNull();
    const track = sim.mission.getTrack(game.hopperTrackId!)!;
    expect(track.hopping).toBe(true);
    const truth = sim.emitters.find((emitter) => emitter.id === track.truthEmitterId)!;
    expect(truth.threatId).toBe('KESTREL-7');
    const lobs = sim.mission.lobsOfTrack(track.id);
    expect(new Set(lobs.map((lob) => lob.teamId))).toEqual(new Set(['S1', 'S2', 'S3']));
    expect(lobs.length).toBeGreaterThanOrEqual(3);
    expect(sim.events.some((event) => event.kind === 'cue-sent' && event.text.includes('2 teams') && event.text.includes(track.id))).toBe(true);
    const scored = game.score.targets.find((target) => target.emitterId === truth.id)!;
    expect(scored.fixId).not.toBeNull();
    expect(scored.insideEllipse).toBe(true);
    expect(scored.points).toBeGreaterThan(0);
  });

  it('the advance overruns the forward command post, whose fix was reported in time', () => {
    expect(sim.events.some((event) => event.kind === 'emitter-overrun')).toBe(true);
    const e4 = game.score.targets.find((target) => target.emitterId === 'E4')!;
    expect(sim.overrunEmitterIds.has('E4')).toBe(true);
    expect(e4.nominatedAtS!).toBeLessThan(e4.deadlineS!);
  });

  it('is deterministic: a second playthrough gives the same score, tracks, bearings and events', () => {
    const again = play();
    expect(again.score).toEqual(game.score);
    expect(JSON.stringify(again.world.sim.mission.lobs)).toBe(JSON.stringify(sim.mission.lobs));
    expect(JSON.stringify(again.world.sim.mission.tracks)).toBe(JSON.stringify(sim.mission.tracks));
    expect(again.world.sim.events).toEqual(sim.events);
  });
});
