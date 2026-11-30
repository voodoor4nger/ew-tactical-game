/**
 * Signal list: the tracks the player has tagged, with the identification the
 * player assigns to each. Selecting a row highlights the track on the spectrum
 * display.
 */
import type { ThreatType } from '../data/types';
import { formatMissionClock } from '../game/timeControls';
import type { MissionRuntime } from '../game/missionRuntime';
import type { AppContext } from '../ui/appContext';
import { IDENTITY_FRIENDLY, IDENTITY_NEUTRAL, IDENTITY_UNKNOWN } from './tracks';
import type { SignalTrack } from './tracks';
import { CROSSING_WARNING_DEG } from '../df/fix';
import type { Fix } from '../df/fix';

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
  const rows = new Map<string, { root: HTMLElement; detail: HTMLElement; select: HTMLSelectElement; fix: HTMLElement; nominate: HTMLButtonElement }>();

  const render = (): void => {
    const tracks = runtime.state.tracks;
    summary.textContent =
      tracks.length === 0
        ? 'No signals tagged. Place a marker on a peak in the spectrum, then press Tag signal.'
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
        root.append(head, detail, fix, nominate);
        root.addEventListener('click', () => {
          runtime.state.selectTrack(runtime.state.selectedTrackId === track.id ? null : track.id);
        });
        list.append(root);
        row = { root, detail, select, fix, nominate };
        rows.set(track.id, row);
      }
      row.detail.textContent = trackDetailText(track);
      const currentFix = runtime.state.currentFixOf(track.id);
      row.fix.textContent = trackFixText(runtime.state.lobsOfTrack(track.id).length, currentFix, runtime.state.nominatedFixOf(track.id));
      row.fix.classList.toggle('is-warning', currentFix !== null && currentFix.crossingAngleDeg < CROSSING_WARNING_DEG);
      row.nominate.hidden = currentFix === null;
      if (row.select.value !== track.identity) row.select.value = track.identity;
      row.root.classList.toggle('is-selected', runtime.state.selectedTrackId === track.id);
    }
  };

  runtime.state.on('tracksChanged', render);
  runtime.state.on('trackSelectionChanged', render);
  runtime.state.on('lobsChanged', render);
  runtime.state.on('fixesChanged', render);
  render();
}
