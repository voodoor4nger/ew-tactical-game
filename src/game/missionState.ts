/**
 * Mission state store: what the player has built up during a mission (signal
 * tracks; lines of bearing and fixes follow). Same pattern as the GameState store:
 * pure TypeScript, operations that emit typed events, nothing emitted on a no-op.
 */
import { Emitter as EventEmitter } from '../render/emitter';
import type { Unsubscribe } from '../render/emitter';
import type { Lob } from '../df/bearing';
import type { Fix, FixSolution } from '../df/fix';
import { trackFromTag } from '../spectrum/tracks';
import type { SignalTrack, TagRequest, TrackIdentity } from '../spectrum/tracks';

/** Where the player is in a mission. Brief and debrief join in a later milestone. */
export type MissionPhase = 'plan' | 'execute';

export interface MissionStateEvents {
  phaseChanged: MissionPhase;
  /** The list of lines of bearing changed. */
  lobsChanged: readonly Lob[];
  /** A current fix or a nomination changed. */
  fixesChanged: void;
  /** The list of tracks changed (added, removed, identified, seen again). */
  tracksChanged: readonly SignalTrack[];
  /** Id of the selected track, or null. */
  trackSelectionChanged: string | null;
}

export type MissionStateEventName = keyof MissionStateEvents;

type EmitterMap = { [K in MissionStateEventName]: EventEmitter<MissionStateEvents[K]> };

export class MissionState {
  private trackList: SignalTrack[] = [];
  private selectedId: string | null = null;
  private nextTrackNumber = 1;
  private currentPhase: MissionPhase = 'plan';
  private lobList: Lob[] = [];
  private nextLobNumber = 1;
  private readonly currentFixByTrack = new Map<string, Fix>();
  private nominated: Fix[] = [];
  private nextFixNumber = 1;
  private readonly events: EmitterMap = {
    phaseChanged: new EventEmitter<MissionPhase>(),
    lobsChanged: new EventEmitter<readonly Lob[]>(),
    fixesChanged: new EventEmitter<void>(),
    tracksChanged: new EventEmitter<readonly SignalTrack[]>(),
    trackSelectionChanged: new EventEmitter<string | null>(),
  };

  on<K extends MissionStateEventName>(event: K, listener: (payload: MissionStateEvents[K]) => void): Unsubscribe {
    return this.events[event].on(listener);
  }

  get phase(): MissionPhase {
    return this.currentPhase;
  }

  setPhase(phase: MissionPhase): boolean {
    if (phase === this.currentPhase) return false;
    this.currentPhase = phase;
    this.events.phaseChanged.emit(phase);
    return true;
  }

  /** Every line of bearing of the mission, oldest first. */
  get lobs(): readonly Lob[] {
    return this.lobList;
  }

  /** Bearings taken on one track. */
  lobsOfTrack(trackId: string): Lob[] {
    return this.lobList.filter((lob) => lob.trackId === trackId);
  }

  /** Stores a bearing, numbers it (L1, L2, ...) and returns it. */
  addLob(lob: Omit<Lob, 'id'>): Lob {
    const stored: Lob = { id: `L${this.nextLobNumber}`, ...lob };
    this.nextLobNumber += 1;
    this.lobList = [...this.lobList, stored];
    this.events.lobsChanged.emit(this.lobList);
    return stored;
  }

  /** The latest computed fix of each track that has one (not yet submitted). */
  get currentFixes(): readonly Fix[] {
    return [...this.currentFixByTrack.values()];
  }

  currentFixOf(trackId: string): Fix | null {
    return this.currentFixByTrack.get(trackId) ?? null;
  }

  /** The fixes the player has submitted for scoring: at most one per track (the latest). */
  get nominatedFixes(): readonly Fix[] {
    return this.nominated;
  }

  nominatedFixOf(trackId: string): Fix | null {
    return this.nominated.find((fix) => fix.trackId === trackId) ?? null;
  }

  /** Stores (or with null removes) the current fix of a track. */
  setCurrentFix(trackId: string, solution: (FixSolution & { timeS: number; lobIds: readonly string[] }) | null): void {
    if (solution === null) {
      if (!this.currentFixByTrack.delete(trackId)) return;
    } else {
      this.currentFixByTrack.set(trackId, {
        ...solution,
        id: `${trackId}-fix`,
        trackId,
        nominated: false,
        nominatedAtS: null,
        aged: false,
      });
    }
    this.events.fixesChanged.emit();
  }

  /** Submits the current fix of a track for scoring, replacing an earlier nomination of that track. */
  nominateFix(trackId: string, timeS: number): Fix | null {
    const current = this.currentFixByTrack.get(trackId);
    if (current === undefined) return null;
    const fix: Fix = { ...current, id: `F${this.nextFixNumber}`, nominated: true, nominatedAtS: timeS };
    this.nextFixNumber += 1;
    this.nominated = [...this.nominated.filter((entry) => entry.trackId !== trackId), fix];
    this.events.fixesChanged.emit();
    return fix;
  }

  /** Marks the nominated fixes of some tracks as aged (their emitter has moved since). */
  ageNominatedFixes(trackIds: readonly string[]): void {
    let changed = false;
    this.nominated = this.nominated.map((fix) => {
      if (fix.aged || !trackIds.includes(fix.trackId)) return fix;
      changed = true;
      return { ...fix, aged: true };
    });
    if (changed) this.events.fixesChanged.emit();
  }

  get tracks(): readonly SignalTrack[] {
    return this.trackList;
  }

  get selectedTrackId(): string | null {
    return this.selectedId;
  }

  get selectedTrack(): SignalTrack | null {
    return this.getTrack(this.selectedId) ?? null;
  }

  getTrack(id: string | null): SignalTrack | undefined {
    return id === null ? undefined : this.trackList.find((track) => track.id === id);
  }

  /** Creates a track from a tagged marker, selects it and returns it. */
  tagSignal(request: TagRequest): SignalTrack {
    const track = trackFromTag(request, `T${this.nextTrackNumber}`);
    this.nextTrackNumber += 1;
    this.trackList = [...this.trackList, track];
    this.events.tracksChanged.emit(this.trackList);
    this.selectTrack(track.id);
    return track;
  }

  /** Sets the player's identification of a track. Returns false for an unknown track or no change. */
  identifyTrack(id: string, identity: TrackIdentity): boolean {
    return this.replaceTrack(id, (track) => (track.identity === identity ? null : { ...track, identity }));
  }

  /** Records that the track was seen on the air at `timeS`. No event when the time is not newer. */
  markTrackSeen(id: string, timeS: number): boolean {
    return this.replaceTrack(id, (track) => (timeS > track.lastSeenS ? { ...track, lastSeenS: timeS } : null));
  }

  removeTrack(id: string): boolean {
    if (this.getTrack(id) === undefined) return false;
    this.trackList = this.trackList.filter((track) => track.id !== id);
    this.currentFixByTrack.delete(id);
    this.events.tracksChanged.emit(this.trackList);
    if (this.selectedId === id) this.selectTrack(null);
    return true;
  }

  selectTrack(id: string | null): boolean {
    if (id !== null && this.getTrack(id) === undefined) return false;
    if (this.selectedId === id) return false;
    this.selectedId = id;
    this.events.trackSelectionChanged.emit(id);
    return true;
  }

  /** Forgets everything (new mission). */
  reset(): void {
    const hadTracks = this.trackList.length > 0;
    this.trackList = [];
    this.nextTrackNumber = 1;
    if (this.lobList.length > 0) {
      this.lobList = [];
      this.events.lobsChanged.emit(this.lobList);
    }
    this.nextLobNumber = 1;
    const hadFixes = this.currentFixByTrack.size > 0 || this.nominated.length > 0;
    this.currentFixByTrack.clear();
    this.nominated = [];
    this.nextFixNumber = 1;
    if (hadFixes) this.events.fixesChanged.emit();
    if (hadTracks) this.events.tracksChanged.emit(this.trackList);
    if (this.selectedId !== null) {
      this.selectedId = null;
      this.events.trackSelectionChanged.emit(null);
    }
  }

  private replaceTrack(id: string, change: (track: SignalTrack) => SignalTrack | null): boolean {
    const index = this.trackList.findIndex((track) => track.id === id);
    if (index < 0) return false;
    const next = change(this.trackList[index]);
    if (next === null) return false;
    this.trackList = [...this.trackList.slice(0, index), next, ...this.trackList.slice(index + 1)];
    this.events.tracksChanged.emit(this.trackList);
    return true;
  }
}
