/**
 * Signal list: the tracks the player has tagged, with the identification the
 * player assigns to each. Selecting a row highlights the track on the spectrum
 * display.
 */
import type { ThreatType } from '../data/types';
import { isOut } from '../game/teams';
import { formatMissionClock } from '../game/timeControls';
import type { MissionRuntime } from '../game/missionRuntime';
import type { AppContext } from '../ui/appContext';
import { IDENTITY_FRIENDLY, IDENTITY_NEUTRAL, IDENTITY_UNKNOWN } from './tracks';
import type { SignalTrack } from './tracks';
import { CROSSING_WARNING_DEG } from '../df/fix';
import type { Fix } from '../df/fix';
import type { TeamTask } from '../game/tasks';

/** What the signal list needs to know about a team to offer it for a track. */
export interface TrackTeam {
  readonly id: string;
  readonly typeId: string;
  /** Lost, or a drone that has landed. */
  readonly out: boolean;
  /** A ground team on the move: its kit is packed up. */
  readonly moving: boolean;
  readonly hasDf: boolean;
  /** Bandwidths of the team's jammer (MHz), or null without one. */
  readonly jammer: { readonly spotMhz: number; readonly barrageMhz: number } | null;
  readonly freqMinMhz: number;
  readonly freqMaxMhz: number;
  readonly task: TeamTask;
}

/** One team that can be put on a track, as a button of the track's row. */
export interface TrackTeamAction {
  readonly teamId: string;
  readonly task: 'watch' | 'jam:spot' | 'jam:barrage';
  readonly label: string;
  /** The team is doing exactly this on this track now: pressing again takes it off. */
  readonly active: boolean;
  /** Null when the team can do it, otherwise why not. */
  readonly blocked: string | null;
  readonly title: string;
}

/**
 * The teams that can take bearings on a track, and the teams that can jam it (one
 * entry per jamming mode). Teams without the kit are left out; teams that have it but
 * cannot use it here are listed with the reason.
 *
 * `fromTeamId` is the team the player is operating. Putting that team on the track
 * costs nothing. Putting any other team on it is a cue called from that team: it
 * needs a team to call from, and the call is a transmission the enemy can take a
 * bearing on. Taking a team off again is free.
 */
export function trackTeamActions(
  track: { readonly id: string; readonly freqMhz: number },
  teams: readonly TrackTeam[],
  fromTeamId: string | null,
): { watch: TrackTeamAction[]; jam: TrackTeamAction[] } {
  const watch: TrackTeamAction[] = [];
  const jam: TrackTeamAction[] = [];
  const sender = teams.find((team) => team.id === fromTeamId);
  const noCall =
    sender === undefined
      ? 'Select the team you are operating first: the cue goes out on its radio'
      : sender.out
        ? `${sender.id} is out of the mission and cannot call`
        : null;
  for (const team of teams) {
    const inBand = track.freqMhz >= team.freqMinMhz && track.freqMhz <= team.freqMaxMhz;
    const own = team.id === fromTeamId;
    const cannot = team.out ? `${team.id} is out of the mission` : team.moving ? `${team.id} is on the move` : null;
    /** Why this team cannot be put on the track by a cue (its own reasons first, then the caller's). */
    const gone = cannot ?? (own ? null : noCall);
    const price = own ? '' : ` A cue from ${fromTeamId}: enemy DF sites that hear the call take a bearing on ${fromTeamId}.`;
    if (team.hasDf) {
      const active = team.task.kind === 'watch' && team.task.trackId === track.id;
      const blocked = active ? null : (cannot ?? (inBand ? null : `${team.typeId} does not cover ${track.freqMhz.toFixed(1)} MHz`) ?? gone);
      watch.push({
        teamId: team.id,
        task: 'watch',
        label: team.id,
        active,
        blocked,
        title: blocked ?? (active ? `${team.id} is watching ${track.id}: press to take it off` : `${team.id} (${team.typeId}) parks on ${track.id} and takes a bearing whenever it transmits.${price}`),
      });
    }
    if (team.jammer !== null) {
      for (const mode of ['spot', 'barrage'] as const) {
        const active = team.task.kind === 'jam' && team.task.trackId === track.id && team.task.mode === mode;
        const widthMhz = mode === 'spot' ? team.jammer.spotMhz : team.jammer.barrageMhz;
        const blocked = active ? null : (cannot ?? (inBand ? null : `${team.typeId} cannot transmit on ${track.freqMhz.toFixed(1)} MHz`) ?? gone);
        jam.push({
          teamId: team.id,
          task: `jam:${mode}`,
          label: `${team.id} ${mode}`,
          active,
          blocked,
          title:
            blocked ??
            (active
              ? `${team.id} is jamming ${track.id}: press to stop`
              : `${team.id} (${team.typeId}) radiates noise ${widthMhz} MHz wide on ${track.id}${mode === 'barrage' ? ' (for hoppers: less power per channel)' : ''}. The enemy takes bearings on a jammer all the time.${price}`),
        });
      }
    }
  }
  return { watch, jam };
}

/** One line about a track's bearings and fix, with the crossing-angle warning. */
export function trackFixText(lobCount: number, fix: Fix | null, nominated: Fix | null): string {
  if (lobCount === 0) return 'no bearings';
  const parts = [`${lobCount} bearing${lobCount === 1 ? '' : 's'}`];
  if (fix === null) parts.push('no fix yet (need bearings that cross, from two places within 60 s)');
  else {
    parts.push(`fix CEP ${Math.round(fix.cep50M)} m, ellipse ${fix.areaKm2.toFixed(2)} km², cross ${Math.round(fix.crossingAngleDeg)}°`);
    if (fix.crossingAngleDeg < CROSSING_WARNING_DEG) parts.push('WARNING shallow crossing: long thin ellipse');
  }
  if (nominated !== null) parts.push(`nominated ${nominated.id}${nominated.aged ? ' (aged)' : ''}`);
  return parts.join(' · ');
}

/** The identifications a player can assign: the threat types of the cards, then the fixed labels. */
export function identityOptions(threats: readonly ThreatType[]): Array<{ value: string; label: string }> {
  return [
    { value: IDENTITY_UNKNOWN, label: 'unknown' },
    ...threats.map((threat) => ({ value: threat.id, label: threat.id })),
    { value: IDENTITY_FRIENDLY, label: 'friendly' },
    { value: IDENTITY_NEUTRAL, label: 'neutral' },
  ];
}

function formatBandwidth(bandwidthHz: number): string {
  return bandwidthHz >= 1e6 ? `${(bandwidthHz / 1e6).toFixed(1)} MHz` : `${Math.round(bandwidthHz / 1e3)} kHz`;
}

/** One-line description of where a track is: a frequency, or a band for a hopper. */
export function trackFrequencyText(track: SignalTrack): string {
  if (track.hopping) return `${track.bandMinMhz.toFixed(1)}-${track.bandMaxMhz.toFixed(1)} MHz hopper`;
  return `${track.freqMhz.toFixed(3)} MHz`;
}

export function trackDetailText(track: SignalTrack): string {
  return (
    `BW ~${formatBandwidth(track.estimatedBandwidthHz)} · first ${formatMissionClock(track.firstSeenS)} · ` +
    `last ${formatMissionClock(track.lastSeenS)} · ${track.taggedBySensorId}`
  );
}

export function addSignalList(context: AppContext, runtime: MissionRuntime): void {
  const section = context.sidebar.addSection('signals', 'Signals', 'threat');
  const summary = section.addNote('');
  summary.id = 'signal-summary';
  const list = document.createElement('div');
  list.className = 'signal-list';
  list.id = 'signal-list';
  section.addElement(list);
  const options = identityOptions(context.data.threats);
  const rows = new Map<
    string,
    { root: HTMLElement; detail: HTMLElement; select: HTMLSelectElement; fix: HTMLElement; nominate: HTMLButtonElement; actions: HTMLElement; actionsKey: string }
  >();
  const sim = runtime.sim;

  const teamsNow = (): TrackTeam[] =>
    context.state.sensors.map((sensor) => {
      const receiver = sim.receiverFor(sensor);
      const jammer = sim.kitFor(sensor).jammer;
      const status = sim.team(sensor.id);
      return {
        id: sensor.id,
        typeId: sensor.typeId,
        out: isOut(status),
        moving: status.moving,
        hasDf: receiver.df !== 'none',
        jammer: jammer === undefined ? null : { spotMhz: jammer.spotBandwidthMhz, barrageMhz: jammer.barrageBandwidthMhz },
        freqMinMhz: receiver.freqMinMhz,
        freqMaxMhz: receiver.freqMaxMhz,
        task: status.task,
      };
    });

  /** Puts a team on a track, or takes it off when it is already doing that. */
  const press = (trackId: string, action: TrackTeamAction): void => {
    if (action.blocked !== null) return;
    if (action.active) {
      sim.setTask(action.teamId, { kind: 'idle' });
      return;
    }
    // For any team but the operated one this is a cue: instant, and a transmission by the operated team.
    const from = context.state.selectedSensorId;
    const outcome = sim.cueTeam(
      from,
      action.teamId,
      action.task === 'watch' ? { kind: 'watch', trackId } : { kind: 'jam', trackId, mode: action.task === 'jam:spot' ? 'spot' : 'barrage' },
    );
    context.statusBar.setMessage(
      outcome === 'no-sender'
        ? 'Select the team you are operating first: the cue goes out on its radio.'
        : outcome === 'refused'
          ? `${action.teamId} cannot do that now.`
          : from !== null && from !== action.teamId
            ? `${from} cued ${action.teamId} onto ${trackId}: ${from} has transmitted.`
            : '',
    );
  };

  /** Fills the action lines of a row: "Watch" and "Jam" with one button per team that has the kit. */
  const fillActions = (container: HTMLElement, trackId: string, lines: { watch: TrackTeamAction[]; jam: TrackTeamAction[] }): void => {
    container.replaceChildren();
    for (const [caption, actions, none] of [
      ['Watch', lines.watch, 'no team with direction finding'],
      ['Jam', lines.jam, 'no jammer fielded'],
    ] as const) {
      const line = document.createElement('div');
      line.className = 'track-action-line';
      line.dataset.line = caption.toLowerCase();
      const label = document.createElement('span');
      label.className = 'track-action-label';
      label.textContent = caption;
      line.append(label);
      if (actions.length === 0) {
        const empty = document.createElement('span');
        empty.className = 'track-action-none';
        empty.textContent = none;
        line.append(empty);
      }
      for (const action of actions) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `btn track-chip${action.task === 'watch' ? '' : ' is-jam'}`;
        chip.dataset.teamId = action.teamId;
        chip.dataset.task = action.task;
        chip.textContent = action.label;
        chip.title = action.title;
        chip.disabled = action.blocked !== null;
        chip.classList.toggle('is-active', action.active);
        chip.setAttribute('aria-pressed', action.active ? 'true' : 'false');
        chip.addEventListener('click', (event) => {
          event.stopPropagation();
          press(trackId, action);
        });
        line.append(chip);
      }
      container.append(line);
    }
  };

  const render = (): void => {
    const tracks = runtime.state.tracks;
    summary.textContent =
      tracks.length === 0
        ? 'No signals tagged. Click a peak on the spectrum below the map, then press Tag signal.'
        : `${tracks.length} tagged, ${tracks.filter((track) => track.identity !== IDENTITY_UNKNOWN).length} identified`;
    for (const [id, row] of rows) {
      if (runtime.state.getTrack(id) === undefined) {
        row.root.remove();
        rows.delete(id);
      }
    }
    for (const track of tracks) {
      let row = rows.get(track.id);
      if (row === undefined) {
        const root = document.createElement('div');
        root.className = 'signal-row';
        root.dataset.trackId = track.id;
        const head = document.createElement('div');
        head.className = 'signal-row-head';
        const idLabel = document.createElement('span');
        idLabel.className = 'signal-row-id';
        idLabel.textContent = track.id;
        const freq = document.createElement('span');
        freq.className = 'signal-row-freq';
        freq.textContent = trackFrequencyText(track);
        const select = document.createElement('select');
        select.className = 'control-input';
        for (const option of options) {
          const element = document.createElement('option');
          element.value = option.value;
          element.textContent = option.label;
          select.append(element);
        }
        select.addEventListener('click', (event) => event.stopPropagation());
        select.addEventListener('change', () => runtime.state.identifyTrack(track.id, select.value));
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'btn signal-row-remove';
        remove.textContent = '×';
        remove.title = 'Remove this track';
        remove.addEventListener('click', (event) => {
          event.stopPropagation();
          runtime.state.removeTrack(track.id);
        });
        head.append(idLabel, freq, select, remove);
        const detail = document.createElement('div');
        detail.className = 'signal-row-detail';
        const fix = document.createElement('div');
        fix.className = 'signal-row-detail signal-row-fix';
        const nominate = document.createElement('button');
        nominate.type = 'button';
        nominate.className = 'btn btn-primary signal-row-nominate';
        nominate.textContent = 'Nominate fix';
        nominate.addEventListener('click', (event) => {
          event.stopPropagation();
          // The report is transmitted by the team whose receiver the player is operating.
          runtime.sim.nominateFix(track.id, context.state.selectedSensorId);
        });
        nominate.title = 'Reports the fix for scoring. The report is a transmission by the team you are operating: enemy DF sites that hear it take a bearing on that team.';
        const actions = document.createElement('div');
        actions.className = 'track-actions';
        root.append(head, detail, fix, actions, nominate);
        root.addEventListener('click', () => {
          runtime.state.selectTrack(runtime.state.selectedTrackId === track.id ? null : track.id);
        });
        list.append(root);
        row = { root, detail, select, fix, nominate, actions, actionsKey: '' };
        rows.set(track.id, row);
      }
      row.detail.textContent = trackDetailText(track);
      const currentFix = runtime.state.currentFixOf(track.id);
      row.fix.textContent = trackFixText(runtime.state.lobsOfTrack(track.id).length, currentFix, runtime.state.nominatedFixOf(track.id));
      row.fix.classList.toggle('is-warning', currentFix !== null && currentFix.crossingAngleDeg < CROSSING_WARNING_DEG);
      row.nominate.hidden = currentFix === null;
      if (row.select.value !== track.identity) row.select.value = track.identity;
      const selected = runtime.state.selectedTrackId === track.id;
      row.root.classList.toggle('is-selected', selected);
      // The selected track shows who can work on it; rebuilt only when something about that changed.
      row.actions.hidden = !selected || runtime.state.phase !== 'execute';
      if (!row.actions.hidden) {
        const lines = trackTeamActions(track, teamsNow(), context.state.selectedSensorId);
        const key = JSON.stringify(lines);
        if (key !== row.actionsKey) {
          row.actionsKey = key;
          // Rebuilding replaces the buttons: keep the keyboard focus on the one that was pressed.
          const focused = document.activeElement instanceof HTMLElement && row.actions.contains(document.activeElement) ? document.activeElement : null;
          const focusKey = focused === null ? null : `${focused.dataset.teamId}|${focused.dataset.task}`;
          fillActions(row.actions, track.id, lines);
          if (focusKey !== null) {
            for (const chip of row.actions.querySelectorAll<HTMLButtonElement>('.track-chip')) {
              if (`${chip.dataset.teamId}|${chip.dataset.task}` === focusKey && !chip.disabled) chip.focus();
            }
          }
        }
      }
    }
  };

  runtime.state.on('tracksChanged', render);
  runtime.state.on('trackSelectionChanged', render);
  runtime.state.on('lobsChanged', render);
  runtime.state.on('fixesChanged', render);
  runtime.state.on('phaseChanged', render);
  // Who is watching or jamming what changes with the teams' tasks.
  sim.onTeamsChanged(render);
  // Whose radio a cue goes out on.
  context.state.on('selectionChanged', render);
  render();
}
