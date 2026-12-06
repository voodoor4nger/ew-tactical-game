/**
 * Teams section of the sidebar during the mission: each team's status, exposure
 * meter and task, cueing, the possible signals flagged by scanning teams, and the
 * latest mission events.
 */
import type { MapPoint, PlacedSensor } from '../data/types';
import { FlightLayer } from '../render/flightLayer';
import type { FlightDrawSpec } from '../render/flightLayer';
import { teamColor } from '../render/lobLayer';
import { mapHeightM, mapWidthM } from '../terrain/sample';
import { formatAzimuthDeg } from '../ui/sensorPanel';
import type { AppContext } from '../ui/appContext';
import type { MissionRuntime } from './missionRuntime';
import type { TeamTask } from './tasks';
import { enemyDfText } from './enemyDf';
import { flightText, racetrackOnMap } from './flight';
import { isOut, teamStatusText } from './teams';
import { formatMissionClock } from './timeControls';

/** Bands a team can be told to scan, limited later to what its receiver covers. */
export const SCAN_BANDS: ReadonlyArray<{ id: string; label: string; minMhz: number; maxMhz: number }> = [
  { id: 'vhf', label: 'Scan VHF 30-88', minMhz: 30, maxMhz: 88 },
  { id: 'vhf-high', label: 'Scan 88-225', minMhz: 88, maxMhz: 225 },
  { id: 'uhf', label: 'Scan UHF 225-450', minMhz: 225, maxMhz: 450 },
  { id: 'l-band', label: 'Scan L 1000-1500', minMhz: 1000, maxMhz: 1500 },
];

/** Short text of a task for the team row. */
export function taskText(task: TeamTask): string {
  switch (task.kind) {
    case 'scan':
      return `scanning ${task.minMhz}-${task.maxMhz} MHz`;
    case 'watch':
      return `watching ${task.trackId}`;
    case 'jam':
      return `jamming ${task.trackId} (${task.mode})`;
    case 'move':
      return `moving to ${Math.round(task.toXM)}, ${Math.round(task.toYM)}`;
    default:
      return 'idle (operated by hand)';
  }
}

export function addTeamPanel(context: AppContext, runtime: MissionRuntime): void {
  const { state } = context;
  const sim = runtime.sim;
  const section = context.sidebar.addSection('teams', 'Teams and tasks', 'signals');
  const list = document.createElement('div');
  list.className = 'team-list';
  list.id = 'team-list';
  section.addElement(list);
  const cueButton = section.addButton({
    id: 'cue-button',
    label: 'Cue all other DF teams onto the selected track',
    title: 'One call from the team you are operating puts every other DF team on the selected track at once. The call is a transmission: enemy DF sites that hear it take a bearing on the calling team.',
    onClick: () => {
      const from = state.selectedSensorId;
      const track = runtime.state.selectedTrack;
      if (from === null || track === null) return;
      const others = state.sensors.filter((sensor) => sensor.id !== from && sim.receiverFor(sensor).df !== 'none').map((sensor) => sensor.id);
      sim.sendCue(from, track.id, others);
    },
  });
  const cueNote = section.addNote('');
  // The planning list with this hint is not shown during the mission.
  const turnNote = section.addNote('Directional antenna: drag the round handle on the team\'s marker to turn it at the target.');
  turnNote.id = 'team-turn-note';
  const possibleTitle = section.addNote('Possible signals (from scanning teams):');
  const possibleList = document.createElement('div');
  possibleList.className = 'possible-list';
  possibleList.id = 'possible-list';
  section.addElement(possibleList);
  const eventLog = document.createElement('div');
  eventLog.className = 'event-log';
  eventLog.id = 'event-log';
  section.addElement(eventLog);

  /**
   * Team waiting for map clicks: one for a move target, two for the ends of a
   * drone's racetrack (`first` is the end already set).
   */
  let armed: { teamId: string; kind: 'move' | 'racetrack'; first: MapPoint | null } | null = null;
  const flightLayer = new FlightLayer(context.scene.overlays, context.camera);
  const flies = (sensor: Readonly<PlacedSensor>): boolean => sim.kitFor(sensor).platform !== undefined;

  const renderFlights = (): void => {
    const specs: FlightDrawSpec[] = [];
    if (runtime.state.phase === 'execute') {
      for (const sensor of state.sensors) {
        const plan = sim.team(sensor.id).flight;
        if (plan !== undefined) specs.push({ teamId: sensor.id, color: teamColor(sensor.id), xM: sensor.xM, yM: sensor.yM, plan });
      }
    }
    flightLayer.setFlights(specs);
  };
  // The prompt for a map click sits on the map, where the click will go.
  const prompt = document.createElement('div');
  prompt.className = 'map-prompt';
  prompt.id = 'map-prompt';
  prompt.hidden = true;
  const promptText = document.createElement('span');
  promptText.id = 'map-prompt-text';
  const promptCancel = document.createElement('button');
  promptCancel.type = 'button';
  promptCancel.className = 'btn map-prompt-cancel';
  promptCancel.textContent = 'Cancel (Esc)';
  prompt.append(promptText, promptCancel);
  context.mapElement.append(prompt);
  const showPrompt = (text: string | null): void => {
    prompt.hidden = text === null;
    promptText.textContent = text ?? '';
    context.mapElement.classList.toggle('is-picking', text !== null);
  };
  /** What came of an order: under the team list and in the status bar below the map. */
  const say = (text: string): void => {
    cueNote.textContent = text;
    context.statusBar.setMessage(text);
  };
  const disarm = (): void => {
    armed = null;
    flightLayer.setPreview(null);
    showPrompt(null);
  };
  /** Waits for the map click(s) of a move, a flight to a point, or a racetrack. */
  const arm = (teamId: string, kind: 'move' | 'racetrack'): void => {
    if (armed !== null && armed.teamId === teamId && armed.kind === kind) {
      // A second press on the same button takes the order back.
      disarm();
      render();
      return;
    }
    disarm();
    say('');
    armed = { teamId, kind, first: null };
    const sensor = state.getSensor(teamId);
    showPrompt(
      kind === 'racetrack'
        ? `Click the map where one end of ${teamId}'s racetrack should be.`
        : sensor !== undefined && flies(sensor)
          ? `Click the map where ${teamId} should fly to.`
          : `Click the map where ${teamId} should move to.`,
    );
    render();
  };
  promptCancel.addEventListener('click', () => {
    disarm();
    render();
  });

  const taskOptions = (sensor: Readonly<PlacedSensor>): Array<{ value: string; label: string }> => {
    const receiver = sim.receiverFor(sensor);
    const options = [{ value: 'idle', label: 'Idle (by hand)' }];
    for (const band of SCAN_BANDS) {
      if (band.minMhz >= receiver.freqMinMhz && band.maxMhz <= receiver.freqMaxMhz) options.push({ value: `scan:${band.id}`, label: band.label });
    }
    if (receiver.df !== 'none') options.push({ value: 'watch', label: 'Watch selected track' });
    const jammer = sim.kitFor(sensor).jammer;
    if (jammer !== undefined) {
      options.push(
        { value: 'jam:spot', label: `Jam selected track (spot, ${jammer.spotBandwidthMhz} MHz)` },
        { value: 'jam:barrage', label: `Jam selected track (barrage, ${jammer.barrageBandwidthMhz} MHz)` },
      );
    }
    // Moving is ordered with the buttons on the row; the list only shows it while a team is on its way.
    if (!flies(sensor)) options.push({ value: 'move', label: 'Moving' });
    return options;
  };

  const currentValue = (task: TeamTask): string => {
    if (task.kind === 'scan') return `scan:${SCAN_BANDS.find((band) => band.minMhz === task.minMhz && band.maxMhz === task.maxMhz)?.id ?? ''}`;
    if (task.kind === 'jam') return `jam:${task.mode}`;
    return task.kind;
  };

  const rows = new Map<string, { root: HTMLElement; status: HTMLElement; meter: HTMLElement; select: HTMLSelectElement; orderButtons: HTMLButtonElement[] }>();

  const render = (): void => {
    const executing = runtime.state.phase === 'execute';
    section.setVisible(executing);
    if (!executing) return;
    const timeS = runtime.engine.timeS;
    for (const [id, row] of rows) {
      if (state.getSensor(id) === undefined) {
        row.root.remove();
        rows.delete(id);
      }
    }
    for (const sensor of state.sensors) {
      const team = sim.team(sensor.id);
      let row = rows.get(sensor.id);
      if (row === undefined) {
        const root = document.createElement('div');
        root.className = 'team-row';
        root.dataset.teamId = sensor.id;
        const head = document.createElement('div');
        head.className = 'team-row-head';
        const name = document.createElement('span');
        name.className = 'team-row-id';
        name.textContent = `${sensor.id} ${sensor.typeId}`;
        const select = document.createElement('select');
        select.className = 'control-input';
        for (const option of taskOptions(sensor)) {
          const element = document.createElement('option');
          element.value = option.value;
          element.textContent = option.label;
          // Shown while the team moves, never chosen from the list.
          if (option.value === 'move') {
            element.hidden = true;
            element.disabled = true;
          }
          select.append(element);
        }
        select.addEventListener('change', () => {
          const value = select.value;
          disarm();
          if (value === 'idle') sim.setTask(sensor.id, { kind: 'idle' });
          else if (value === 'watch' || value === 'jam:spot' || value === 'jam:barrage') {
            // Putting a team on a signal: free for the team being operated, a cue from it for any other.
            const track = runtime.state.selectedTrack;
            const from = state.selectedSensorId;
            const jamming = value !== 'watch';
            const outcome =
              track === null
                ? null
                : sim.cueTeam(from, sensor.id, jamming ? { kind: 'jam', trackId: track.id, mode: value === 'jam:spot' ? 'spot' : 'barrage' } : { kind: 'watch', trackId: track.id });
            const cued = from !== null && from !== sensor.id ? ` ${from} made the call: it has transmitted.` : '';
            if (track === null || outcome === null) say('Select a track in the Signals list first.');
            else if (outcome === 'no-sender') say('Select the team you are operating first: the cue goes out on its radio.');
            else if (outcome === 'refused') say(jamming ? `${sensor.id} cannot transmit on ${track.freqMhz.toFixed(1)} MHz.` : `${sensor.id} cannot watch ${track.id}.`);
            else if (jamming) say(`${sensor.id} is radiating: the enemy takes bearings on it all the time, and own receivers lose that frequency.${cued}`);
            else say(`${sensor.id} is watching ${track.id}.${cued}`);
          } else if (value.startsWith('scan:')) {
            const band = SCAN_BANDS.find((candidate) => candidate.id === value.slice(5));
            if (band !== undefined) sim.setTask(sensor.id, { kind: 'scan', minMhz: band.minMhz, maxMhz: band.maxMhz });
          }
          render();
        });
        head.append(name, select);
        const status = document.createElement('div');
        status.className = 'team-row-status';
        const meterTrack = document.createElement('div');
        meterTrack.className = 'team-meter';
        meterTrack.title =
          sim.enemyDf === null
            ? 'Exposure: the enemy reacts when it is full'
            : 'How tight the enemy\'s fix on this team is. Full: the enemy acts on it and fire follows. Only transmitting (cues, reports, jamming) gives the enemy bearings; moving shakes them off.';
        const meter = document.createElement('div');
        meter.className = 'team-meter-fill';
        meterTrack.append(meter);
        // Orders that end with a click on the map: one button each.
        const orders = document.createElement('div');
        orders.className = 'team-row-orders';
        const orderButton = (kind: 'move' | 'racetrack', label: string, title: string): HTMLButtonElement => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'btn team-order';
          button.dataset.order = kind;
          button.textContent = label;
          button.title = title;
          button.addEventListener('click', (event) => {
            // Ordering a team about does not switch the receiver being operated to it.
            event.stopPropagation();
            arm(sensor.id, kind);
          });
          orders.append(button);
          return button;
        };
        const orderButtons = flies(sensor)
          ? [
              orderButton('move', 'Fly to', 'Then click the map: the drone flies there and holds. It keeps its task on the way.'),
              orderButton('racetrack', 'Racetrack', 'Then click the two ends on the map: the drone flies laps between them. It keeps its task.'),
            ]
          : [orderButton('move', 'Move', `Then click the map, on the friendly side of the FLOT. The team packs up, moves, and sets up again for ${runtime.settings.setupTimeS} s.`)];
        root.append(head, status, meterTrack, orders);
        root.addEventListener('click', (event) => {
          if (event.target instanceof HTMLSelectElement) return;
          state.selectSensor(sensor.id);
        });
        list.append(root);
        row = { root, status, meter, select, orderButtons };
        rows.set(sensor.id, row);
      }
      // An order waiting for a map click is void once its team is out.
      if (armed !== null && armed.teamId === sensor.id && isOut(team)) disarm();
      const share = Math.min(1, team.exposure / sim.exposureSettings.threshold);
      // With an enemy DF network the meter shows how close the enemy's fix on the team is to being acted on.
      const found = sim.enemyDf === null ? `exposure ${Math.round(100 * share)}%` : enemyDfText(sim.enemyDfStatus(sensor.id));
      const platform = sim.kitFor(sensor).platform;
      const airborne =
        platform === undefined || isOut(team)
          ? ''
          : ` · ${flightText(team.flight)}, ${formatMissionClock(Math.max(0, platform.enduranceS - timeS))} of flight left`;
      // Where a directional antenna points: the number that goes with the round handle on the marker.
      const pointing = sim.kitFor(sensor).antenna.kind === 'directional' ? ` · antenna ${formatAzimuthDeg(sensor.azimuthDeg)}` : '';
      row.status.textContent = `${teamStatusText(team, timeS)} · ${taskText(team.task)}${pointing}${airborne} · ${found}`;
      row.root.classList.toggle('is-targeted', sim.enemyDf !== null && sim.enemyDfStatus(sensor.id).strikeInS !== null && !team.lost);
      row.meter.style.width = `${100 * share}%`;
      row.meter.classList.toggle('is-high', share >= 0.7);
      row.root.classList.toggle('is-jamming', team.task.kind === 'jam' && !team.lost);
      row.root.classList.toggle('is-lost', isOut(team));
      row.root.classList.toggle('is-selected', state.selectedSensorId === sensor.id);
      for (const button of row.orderButtons) {
        button.disabled = isOut(team) || team.moving;
        button.classList.toggle('is-armed', armed !== null && armed.teamId === sensor.id && armed.kind === button.dataset.order);
      }
      if (document.activeElement !== row.select) {
        const value = currentValue(team.task);
        if (row.select.value !== value) row.select.value = value;
      }
      row.select.disabled = isOut(team) || team.moving;
    }
    turnNote.hidden = !state.sensors.some((sensor) => sim.kitFor(sensor).antenna.kind === 'directional' && !isOut(sim.team(sensor.id)));
    const track = runtime.state.selectedTrack;
    cueButton.setDisabled(state.selectedSensorId === null || track === null);
    possibleTitle.hidden = sim.possibleSignals.length === 0;
  };

  const renderPossible = (): void => {
    possibleList.replaceChildren();
    for (const signal of sim.possibleSignals.slice(0, 40)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn possible-signal';
      button.textContent =
        signal.hopBandMhz === null
          ? `${signal.freqMhz.toFixed(3)} MHz · ${signal.peakDbm.toFixed(0)} dBm · ${signal.teamId}`
          : `hopping activity ${signal.hopBandMhz.minMhz.toFixed(1)}-${signal.hopBandMhz.maxMhz.toFixed(1)} MHz · ${signal.teamId}`;
      button.title = `First seen ${formatMissionClock(signal.firstSeenS)}, last ${formatMissionClock(signal.lastSeenS)}. Click to tune the operated receiver there.`;
      button.addEventListener('click', () =>
        runtime.tuneSelectedTo?.(signal.freqMhz, signal.hopBandMhz === null ? 5 : Math.max(5, signal.hopBandMhz.maxMhz - signal.hopBandMhz.minMhz)),
      );
      possibleList.append(button);
    }
    possibleTitle.hidden = sim.possibleSignals.length === 0;
  };

  const renderEvents = (): void => {
    eventLog.replaceChildren();
    for (const event of sim.events.slice(-5).reverse()) {
      const line = document.createElement('div');
      line.className = `event-line event-${event.kind}`;
      line.textContent = `${formatMissionClock(event.timeS)} ${event.text}`;
      eventLog.append(line);
    }
  };

  const racetrackBetween = (a: MapPoint, b: MapPoint) => racetrackOnMap(a, b, mapWidthM(context.terrain), mapHeightM(context.terrain));

  // A map click sets the move target of the team that is waiting for one, or an end of a drone's racetrack.
  context.camera.onClick((event) => {
    if (armed === null || !event.insideMap || runtime.state.phase !== 'execute') return;
    const { teamId, kind, first } = armed;
    const sensor = state.getSensor(teamId);
    const airborne = sensor !== undefined && flies(sensor);
    const here = { xM: event.xM, yM: event.yM };
    if (kind === 'racetrack' && first === null) {
      armed = { teamId, kind, first: here };
      flightLayer.setPreview({ color: teamColor(teamId), first: here, track: null });
      showPrompt('Now click the other end. The same spot again gives a circular orbit.');
      return;
    }
    disarm();
    if (kind === 'racetrack' && first !== null) {
      say(
        sim.setFlight(teamId, { kind: 'racetrack', a: first, b: here })
          ? `${teamId} is joining its racetrack. It keeps its task and works all the way round.`
          : `${teamId} cannot fly that racetrack.`,
      );
    } else if (sim.setTask(teamId, { kind: 'move', toXM: here.xM, toYM: here.yM })) {
      say(
        airborne
          ? `${teamId} is flying there. It keeps its task and works on the way.`
          : `${teamId} is moving; it sets up for ${runtime.settings.setupTimeS} s on arrival.`,
      );
    } else {
      say(airborne ? `${teamId} cannot go there.` : `${teamId} cannot go there: teams stay on the friendly side of the FLOT.`);
    }
    render();
    renderFlights();
  });

  // The racetrack being drawn follows the pointer.
  context.camera.onHover((event) => {
    if (armed === null || armed.kind !== 'racetrack' || armed.first === null) return;
    const track = event === null || !event.insideMap ? null : racetrackBetween(armed.first, { xM: event.xM, yM: event.yM });
    flightLayer.setPreview({ color: teamColor(armed.teamId), first: armed.first, track });
  });
  // In the capture phase, and the key is used up: Escape takes the order back and
  // leaves the selected team selected.
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape' || armed === null) return;
      event.preventDefault();
      event.stopPropagation();
      disarm();
      say('');
      render();
    },
    true,
  );
  context.addDebugProbe('flights', () => ({ armed, ...flightLayer.drawn }));

  sim.onTeamsChanged(() => {
    render();
    renderFlights();
  });
  // The line from a drone to where it is going follows the drone.
  state.on('sensorChanged', ({ sensor }) => {
    if (sim.team(sensor.id).flight !== undefined) renderFlights();
  });
  sim.onPossibleSignalsChanged(renderPossible);
  sim.onEvent(() => {
    renderEvents();
    render();
  });
  runtime.state.on('phaseChanged', () => {
    disarm();
    renderFlights();
    say('');
    render();
    renderPossible();
    renderEvents();
  });
  runtime.state.on('trackSelectionChanged', render);
  state.on('selectionChanged', render);
  // The pointing of a directional antenna is shown on its row.
  state.on('sensorChanged', ({ change }) => {
    if (change === 'rotate' && runtime.state.phase === 'execute') render();
  });
  render();
}
