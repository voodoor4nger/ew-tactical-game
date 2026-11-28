/**
 * Mission clock: a fixed-step simulation tick with pause and speed control, and a
 * cache of link budgets between moving ends.
 *
 * No DOM and no wall clock in here: the caller feeds elapsed real time into
 * `advance`, and tests call `step` directly. Sim time is always
 * tickIndex * tickMs, so it never drifts and a run is reproducible tick for tick.
 */
import type { LinkResult } from '../data/types';

export const SIM_TICK_MS = 50;
export const DEFAULT_MISSION_LENGTH_S = 20 * 60;

/** 0 = paused. */
export type SimSpeed = 0 | 1 | 2 | 4;
export const SIM_SPEEDS: readonly SimSpeed[] = [0, 1, 2, 4];

/** Most ticks one `advance` call will run, so a stalled tab does not freeze on return. */
export const MAX_TICKS_PER_ADVANCE = 40;

export type TickListener = (tickIndex: number, timeS: number) => void;

export class SimEngine {
  readonly tickMs: number;
  readonly missionLengthS: number;

  private tick = 0;
  private currentSpeed: SimSpeed = 0;
  private accumulatedMs = 0;
  private readonly listeners = new Set<TickListener>();

  constructor(missionLengthS: number = DEFAULT_MISSION_LENGTH_S, tickMs: number = SIM_TICK_MS) {
    if (!(missionLengthS > 0) || !(tickMs > 0)) throw new Error('SimEngine: mission length and tick must be positive');
    this.missionLengthS = missionLengthS;
    this.tickMs = tickMs;
  }

  /** Number of completed ticks. */
  get tickIndex(): number {
    return this.tick;
  }

  /** Mission time (s) = tickIndex * tickMs / 1000. */
  get timeS(): number {
    return (this.tick * this.tickMs) / 1000;
  }

  get timeMs(): number {
    return this.tick * this.tickMs;
  }

  get speed(): SimSpeed {
    return this.currentSpeed;
  }

  set speed(value: SimSpeed) {
    this.currentSpeed = value;
    if (value === 0) this.accumulatedMs = 0;
  }

  get paused(): boolean {
    return this.currentSpeed === 0;
  }

  /** True once mission time has reached the mission length. */
  get finished(): boolean {
    return this.timeS >= this.missionLengthS;
  }

  /** Subscribes to ticks; the listener runs after the clock has moved. Returns the unsubscribe function. */
  onTick(listener: TickListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Runs exactly one tick, regardless of speed. Does nothing once the mission is over. Returns whether it ran. */
  step(): boolean {
    if (this.finished) return false;
    this.tick += 1;
    const timeS = this.timeS;
    for (const listener of this.listeners) listener(this.tick, timeS);
    return true;
  }

  /**
   * Feeds `realElapsedMs` of wall-clock time into the clock and runs the ticks that
   * are due at the current speed (at most MAX_TICKS_PER_ADVANCE; the surplus is
   * dropped, not queued). Returns the number of ticks run.
   */
  advance(realElapsedMs: number): number {
    if (this.currentSpeed === 0 || !(realElapsedMs > 0) || this.finished) return 0;
    this.accumulatedMs += realElapsedMs * this.currentSpeed;
    let ticksRun = 0;
    while (this.accumulatedMs >= this.tickMs && ticksRun < MAX_TICKS_PER_ADVANCE) {
      this.accumulatedMs -= this.tickMs;
      if (!this.step()) break;
      ticksRun += 1;
    }
    if (this.accumulatedMs >= this.tickMs) this.accumulatedMs = 0;
    return ticksRun;
  }

  /** Back to mission time 0, paused. Listeners stay subscribed. */
  reset(): void {
    this.tick = 0;
    this.accumulatedMs = 0;
    this.currentSpeed = 0;
  }
}

/**
 * Cache of link budgets per (receiver, transmitter) pair. Each end carries a
 * version number that the owner bumps whenever that end changes in a way that
 * matters to the link (position, antenna height, azimuth, frequency); a cached
 * result is reused only while both versions are unchanged.
 */
export class LinkCache {
  private readonly entries = new Map<string, { rxVersion: number; txVersion: number; link: LinkResult }>();
  private hitCount = 0;
  private missCount = 0;

  get hits(): number {
    return this.hitCount;
  }

  get misses(): number {
    return this.missCount;
  }

  get size(): number {
    return this.entries.size;
  }

  get(rxId: string, rxVersion: number, txId: string, txVersion: number, compute: () => LinkResult): LinkResult {
    const key = `${rxId}\u0000${txId}`;
    const entry = this.entries.get(key);
    if (entry !== undefined && entry.rxVersion === rxVersion && entry.txVersion === txVersion) {
      this.hitCount += 1;
      return entry.link;
    }
    this.missCount += 1;
    const link = compute();
    this.entries.set(key, { rxVersion, txVersion, link });
    return link;
  }

  /** Forgets every link of one end (for example a removed team). */
  forget(id: string): void {
    for (const key of [...this.entries.keys()]) {
      const [rxId, txId] = key.split('\u0000');
      if (rxId === id || txId === id) this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}
