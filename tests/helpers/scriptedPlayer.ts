/**
 * A scripted player for the acceptance test: it only does what a player can do
 * through the game's own controls (place teams, task them, tune, tag what it sees
 * on the trace, identify by bandwidth from the threat cards, cue, nominate), and
 * never reads the ground truth.
 */
import type { MissionSim } from '../../src/game/missionSim';
import { frequencyToBin } from '../../src/spectrum/computeSpectrum';
import { SPECTRUM_BIN_COUNT, clampTuning } from '../../src/spectrum/receiver';
import type { ReceiverTuning } from '../../src/spectrum/receiver';
import { traceMedianDbm } from '../../src/spectrum/tracks';
import type { GameState } from '../../src/ui/gameState';

export interface PlayerLog {
  lines: string[];
}

export class ScriptedPlayer {
  readonly log: string[] = [];
  private readonly trace = new Float32Array(SPECTRUM_BIN_COUNT);

  constructor(
    private readonly sim: MissionSim,
    private readonly state: GameState,
  ) {}

  run(seconds: number): void {
    const ticks = Math.round((seconds * 1000) / this.sim.engine.tickMs);
    for (let i = 0; i < ticks && !this.sim.engine.finished; i += 1) this.sim.engine.step();
  }

  /** Tunes the operated team by hand and watches the display for `seconds`; returns the max-hold trace. */
  observe(teamId: string, centerMhz: number, spanMhz: number, seconds: number): { tuning: ReceiverTuning; maxHold: Float32Array } {
    const sensor = this.state.getSensor(teamId)!;
    this.sim.setTask(teamId, { kind: 'idle' });
    const tuning = clampTuning(this.sim.receiverFor(sensor), {
      centerMhz, spanMhz, rbwHz: 25_000, sweepStartMs: this.sim.engine.timeMs, sweepRateFactor: 1,
    });
    this.sim.setTuning(teamId, tuning);
    const maxHold = new Float32Array(SPECTRUM_BIN_COUNT).fill(Number.NaN);
    this.trace.fill(Number.NaN);
    const ticks = Math.round((seconds * 1000) / this.sim.engine.tickMs);
    for (let i = 0; i < ticks && !this.sim.engine.finished; i += 1) {
      this.sim.engine.step();
      const live = this.sim.spectrumTick(teamId, this.sim.engine.tickIndex, this.trace);
      if (live === null) continue;
      for (const [from, to] of live) {
        for (let bin = from; bin < to; bin += 1) if (!(maxHold[bin] >= this.trace[bin])) maxHold[bin] = this.trace[bin];
      }
    }
    return { tuning, maxHold };
  }

  /**
   * Tunes to a frequency, and if a peak stands out there, tags it. The identity is
   * decided the way the threat cards say: by the width of the signal.
   */
  tagAt(teamId: string, freqMhz: number, identify: (bandwidthHz: number) => string): string | null {
    const { tuning, maxHold } = this.observe(teamId, freqMhz, 5, 1.5);
    const median = traceMedianDbm(maxHold);
    let peakBin = -1;
    const centre = frequencyToBin(tuning, freqMhz);
    for (let bin = Math.max(0, centre - 80); bin <= Math.min(SPECTRUM_BIN_COUNT - 1, centre + 80); bin += 1) {
      if (maxHold[bin] > median + 12 && (peakBin < 0 || maxHold[bin] > maxHold[peakBin])) peakBin = bin;
    }
    if (peakBin < 0) return null;
    const track = this.sim.mission.tagSignal({
      trace: maxHold, tuning, markerBin: peakBin, hopping: false,
      timeS: this.sim.engine.timeS, sensorId: teamId, sources: this.sim.sourcesFor(this.state.getSensor(teamId)!),
    });
    this.sim.mission.identifyTrack(track.id, identify(track.estimatedBandwidthHz));
    this.log.push(`${this.clock()} tagged ${track.id} at ${track.freqMhz.toFixed(3)} MHz, BW ${Math.round(track.estimatedBandwidthHz / 1000)} kHz -> ${this.sim.mission.getTrack(track.id)!.identity}`);
    return track.id;
  }

  /** Cues the other DF teams onto a track, watches it with the operated team too, waits, and nominates the fix if there is one. */
  fixTrack(teamId: string, trackId: string, waitS: number): boolean {
    const others = this.state.sensors.filter((sensor) => sensor.id !== teamId && this.sim.receiverFor(sensor).df !== 'none').map((sensor) => sensor.id);
    this.sim.sendCue(teamId, trackId, others);
    this.sim.setTask(teamId, { kind: 'watch', trackId });
    this.run(waitS);
    const fix = this.sim.mission.currentFixOf(trackId);
    if (fix === null) {
      this.log.push(`${this.clock()} no fix on ${trackId} (${this.sim.mission.lobsOfTrack(trackId).length} bearings)`);
      return false;
    }
    const nominated = this.sim.nominateFix(trackId, teamId)!;
    const teams = new Set(this.sim.mission.lobsOfTrack(trackId).map((lob) => lob.teamId)).size;
    this.log.push(`${this.clock()} nominated ${nominated.id} on ${trackId}: ${fix.bearingCount} sites (${teams} teams), ellipse ${fix.areaKm2.toFixed(2)} km2, cross ${Math.round(fix.crossingAngleDeg)} deg`);
    return true;
  }

  clock(): string {
    const total = Math.floor(this.sim.engine.timeS);
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  }
}
