/**
 * Spectrum panel: the spectrum trace and waterfall of the selected sensor's
 * receiver, with tuning controls and a marker. Docked under the map.
 */
import type { PlacedSensor } from '../data/types';
import { BEARING_FAILURE_TEXT } from '../df/bearing';
import type { MissionRuntime } from '../game/missionRuntime';
import type { AppContext } from '../ui/appContext';
import { binFrequencyMhz } from './computeSpectrum';
import { SPAN_PRESETS_MHZ, SPECTRUM_BIN_COUNT, clampTuning, sweepPlan } from './receiver';
import type { ReceiverSpec, ReceiverTuning } from './receiver';
import { isTrackActive, traceMedianDbm, trackBinRange } from './tracks';
import {
  TICKS_PER_WATERFALL_ROW,
  WaterfallView,
  autoRefLevelDbm,
  drawTrace,
  nearestPeakBin,
} from './waterfall';
import type { TraceStyle } from './waterfall';

const RBW_OPTIONS_HZ: readonly number[] = [1000, 10_000, 25_000, 100_000, 1_000_000];

const DEFAULT_TUNING = { centerMhz: 59, spanMhz: 58, rbwHz: 25_000 };
const DEFAULT_REF_LEVEL_DBM = -40;

const TRACE_STYLE: TraceStyle = {
  background: '#05070a',
  grid: 'rgba(255, 255, 255, 0.07)',
  trace: '#7ee0c0',
  maxHold: 'rgba(255, 196, 92, 0.75)',
  marker: '#ffffff',
  text: 'rgba(200, 210, 220, 0.7)',
};

function formatMhz(freqMhz: number): string {
  return `${freqMhz.toFixed(freqMhz >= 1000 ? 2 : 3)} MHz`;
}

function formatRbw(rbwHz: number): string {
  return rbwHz >= 1e6 ? `${rbwHz / 1e6} MHz` : `${rbwHz / 1e3} kHz`;
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function labelled(labelText: string, control: HTMLElement): HTMLLabelElement {
  const label = make('label', 'spectrum-control');
  label.append(make('span', 'spectrum-control-label', labelText), control);
  return label;
}

export interface SpectrumPanelProbe {
  open: boolean;
  sensorId: string | null;
  tuning: ReceiverTuning | null;
  segmentCount: number;
  refLevelDbm: number;
  markerFreqMhz: number | null;
  markerLevelDbm: number | null;
  peakLevelDbm: number;
  peakFreqMhz: number | null;
  observedBins: number;
  ticksComputed: number;
  rowsPushed: number;
}

export function addSpectrumFeature(context: AppContext, runtime: MissionRuntime, mainElement: HTMLElement): void {
  const { state } = context;
  const engine = runtime.engine;

  // --- DOM ----------------------------------------------------------------------
  const dock = make('section', 'spectrum-dock');
  dock.id = 'spectrum-dock';
  const header = make('div', 'spectrum-header');
  const title = make('span', 'spectrum-title', 'Spectrum');
  const receiverNote = make('span', 'spectrum-receiver');
  const markerReadout = make('span', 'spectrum-marker');
  markerReadout.id = 'spectrum-marker-readout';

  const centerInput = make('input', 'control-input spectrum-number');
  centerInput.type = 'number';
  centerInput.step = '0.025';
  centerInput.id = 'spectrum-center';
  const spanSelect = make('select', 'control-input');
  spanSelect.id = 'spectrum-span';
  for (const spanMhz of SPAN_PRESETS_MHZ) {
    const option = make('option', '', `${spanMhz} MHz`);
    option.value = String(spanMhz);
    spanSelect.append(option);
  }
  const rbwSelect = make('select', 'control-input');
  rbwSelect.id = 'spectrum-rbw';
  for (const rbwHz of RBW_OPTIONS_HZ) {
    const option = make('option', '', formatRbw(rbwHz));
    option.value = String(rbwHz);
    rbwSelect.append(option);
  }
  const refInput = make('input', 'control-input spectrum-number');
  refInput.type = 'number';
  refInput.step = '10';
  refInput.id = 'spectrum-ref';
  const autoRange = make('input', '');
  autoRange.type = 'checkbox';
  autoRange.checked = true;
  autoRange.id = 'spectrum-auto';
  const maxHoldToggle = make('input', '');
  maxHoldToggle.type = 'checkbox';
  maxHoldToggle.id = 'spectrum-maxhold';

  const controls = make('div', 'spectrum-controls');
  controls.append(
    labelled('Centre MHz', centerInput),
    labelled('Span', spanSelect),
    labelled('RBW', rbwSelect),
    labelled('Ref dBm', refInput),
    labelled('Auto range', autoRange),
    labelled('Max hold', maxHoldToggle),
  );
  const hopToggle = make('input', '');
  hopToggle.type = 'checkbox';
  hopToggle.id = 'spectrum-tag-hopper';
  const tagButton = make('button', 'btn btn-primary spectrum-tag', 'Tag signal');
  tagButton.type = 'button';
  tagButton.id = 'spectrum-tag';
  tagButton.disabled = true;
  const tagGroup = make('div', 'spectrum-tag-group');
  const bearingButton = make('button', 'btn spectrum-tag', 'Take bearing');
  bearingButton.type = 'button';
  bearingButton.id = 'spectrum-bearing';
  const bearingNote = make('span', 'spectrum-bearing-note');
  bearingNote.id = 'spectrum-bearing-note';
  tagGroup.append(labelled('Hopper (tag the whole span)', hopToggle), tagButton, bearingButton, bearingNote);
  header.append(title, receiverNote, controls, markerReadout, tagGroup);

  const body = make('div', 'spectrum-body');
  const traceCanvas = make('canvas', 'spectrum-trace');
  traceCanvas.id = 'spectrum-trace';
  traceCanvas.width = SPECTRUM_BIN_COUNT;
  traceCanvas.height = 130;
  const axis = make('div', 'spectrum-axis');
  const axisStart = make('span', '');
  const axisCenter = make('span', '');
  const axisStop = make('span', '');
  axis.append(axisStart, axisCenter, axisStop);
  const waterfall = new WaterfallView();
  waterfall.canvas.id = 'spectrum-waterfall';
  const emptyNote = make('div', 'spectrum-empty', 'Select a sensor to operate its receiver.');
  // The waterfall with a band that marks the selected track on it.
  const waterfallWrap = make('div', 'spectrum-waterfall-wrap');
  const trackBand = make('div', 'spectrum-track-band');
  trackBand.hidden = true;
  waterfallWrap.append(waterfall.canvas, trackBand);
  body.append(traceCanvas, axis, waterfallWrap);
  dock.append(header, body, emptyNote);
  // Under the map, above the status bar.
  mainElement.insertBefore(dock, context.statusBar.element);

  // --- state --------------------------------------------------------------------
  const trace = new Float32Array(SPECTRUM_BIN_COUNT).fill(Number.NaN);
  const maxHold = new Float32Array(SPECTRUM_BIN_COUNT).fill(Number.NaN);
  const rowLevels = new Float32Array(SPECTRUM_BIN_COUNT).fill(Number.NaN);
  let sensor: Readonly<PlacedSensor> | null = null;
  let receiver: ReceiverSpec | null = null;
  let tuning: ReceiverTuning | null = null;
  let refLevelDbm = DEFAULT_REF_LEVEL_DBM;
  let markerBin: number | null = null;
  let ticksInRow = 0;
  let ticksComputed = 0;
  let rowsPushed = 0;
  let dirty = true;
  let receiverOff = false;

  const resetDisplay = (): void => {
    trace.fill(Number.NaN);
    maxHold.fill(Number.NaN);
    rowLevels.fill(Number.NaN);
    ticksInRow = 0;
    markerBin = null;
    waterfall.clear();
    dirty = true;
  };

  const showTuning = (): void => {
    if (tuning === null || receiver === null) return;
    centerInput.value = String(Number(tuning.centerMhz.toFixed(4)));
    spanSelect.value = String(SPAN_PRESETS_MHZ.find((preset) => Math.abs(preset - tuning!.spanMhz) < 1e-6) ?? tuning.spanMhz);
    rbwSelect.value = String(tuning.rbwHz);
    refInput.value = String(refLevelDbm);
    refInput.disabled = autoRange.checked;
    const startMhz = tuning.centerMhz - tuning.spanMhz / 2;
    axisStart.textContent = formatMhz(startMhz);
    axisCenter.textContent = formatMhz(tuning.centerMhz);
    axisStop.textContent = formatMhz(startMhz + tuning.spanMhz);
    const plan = sweepPlan(receiver, tuning);
    receiverNote.textContent =
      `${sensor?.id ?? ''} · ${receiver.id} · IBW ${receiver.ibwMhz} MHz · ` +
      (plan.segmentCount === 1
        ? 'span inside IBW (no sweep)'
        : `sweeping ${plan.segmentCount} segments, ${(plan.periodMs / 1000).toFixed(2)} s per pass`);
  };

  /** Applies a new tuning: restarts the sweep and clears the display. */
  const retune = (next: { centerMhz?: number; spanMhz?: number; rbwHz?: number }): void => {
    if (tuning === null || receiver === null || sensor === null) return;
    tuning = clampTuning(receiver, {
      centerMhz: next.centerMhz ?? tuning.centerMhz,
      spanMhz: next.spanMhz ?? tuning.spanMhz,
      rbwHz: next.rbwHz ?? tuning.rbwHz,
      sweepStartMs: engine.timeMs,
      sweepRateFactor: 1,
    });
    // Tuning by hand takes the receiver off any scan or watch task.
    const task = runtime.sim.team(sensor.id).task;
    if (task.kind === 'scan' || task.kind === 'watch') runtime.sim.setTask(sensor.id, { kind: 'idle' });
    runtime.setTuning(sensor.id, tuning);
    resetDisplay();
    showTuning();
  };

  const showMarker = (): void => {
    if (markerBin === null || tuning === null || Number.isNaN(trace[markerBin])) {
      markerReadout.textContent = 'Click a peak to place a marker';
      tagButton.disabled = true;
      return;
    }
    tagButton.disabled = false;
    markerReadout.textContent = `Marker ${formatMhz(binFrequencyMhz(tuning, markerBin))}  ${trace[markerBin].toFixed(1)} dBm`;
  };

  const selectSensor = (): void => {
    sensor = state.selectedSensor;
    const open = sensor !== null;
    body.hidden = !open;
    controls.hidden = !open;
    markerReadout.hidden = !open;
    tagGroup.hidden = !open;
    emptyNote.hidden = open;
    if (sensor === null) {
      receiver = null;
      tuning = null;
      receiverNote.textContent = '';
      return;
    }
    receiver = runtime.receiverFor(sensor);
    rbwSelect.replaceChildren();
    for (const rbwHz of receiver.rbwOptionsHz) {
      const option = make('option', '', formatRbw(rbwHz));
      option.value = String(rbwHz);
      rbwSelect.append(option);
    }
    // A team that is already tuned (by hand earlier, or by its task) keeps that tuning.
    const existing = runtime.getTuning(sensor.id);
    if (existing !== null) {
      tuning = existing;
    } else {
      tuning = clampTuning(receiver, { ...DEFAULT_TUNING, sweepStartMs: engine.timeMs, sweepRateFactor: 1 });
      runtime.setTuning(sensor.id, tuning);
    }
    resetDisplay();
    showTuning();
    showMarker();
    showBearingState();
  };

  // --- simulation tick ------------------------------------------------------------
  engine.onTick((tickIndex) => {
    if (sensor === null || receiver === null || tuning === null) return;
    const current = state.getSensor(sensor.id);
    if (current === null || current === undefined) return;
    // A task (scan, watch) may have retuned the receiver: follow it.
    const simTuning = runtime.getTuning(sensor.id);
    if (simTuning !== null && simTuning !== tuning) {
      tuning = simTuning;
      resetDisplay();
      showTuning();
    }
    const liveBinRanges = runtime.sim.spectrumTick(sensor.id, tickIndex, trace);
    if (liveBinRanges === null) {
      // Moving, setting up or lost: the receiver shows nothing.
      if (!receiverOff) {
        receiverOff = true;
        trace.fill(Number.NaN);
        dirty = true;
      }
      return;
    }
    receiverOff = false;
    ticksComputed += 1;
    // Tracks that show on this trace were seen on the air just now.
    const tracks = runtime.state.tracks;
    if (tracks.length > 0) {
      const medianDbm = traceMedianDbm(trace);
      const timeS = tickIndex * engine.tickMs / 1000;
      for (const track of tracks) {
        if (isTrackActive(track, trace, tuning, liveBinRanges, medianDbm)) runtime.state.markTrackSeen(track.id, timeS);
      }
    }
    for (const [from, to] of liveBinRanges) {
      for (let bin = from; bin < to; bin += 1) {
        const level = trace[bin];
        if (!(maxHold[bin] >= level)) maxHold[bin] = level;
        if (!(rowLevels[bin] >= level)) rowLevels[bin] = level;
      }
    }
    ticksInRow += 1;
    if (ticksInRow >= TICKS_PER_WATERFALL_ROW) {
      if (autoRange.checked && rowsPushed % 10 === 0) {
        const wanted = autoRefLevelDbm(maxHold, refLevelDbm);
        if (wanted !== refLevelDbm) {
          refLevelDbm = wanted;
          refInput.value = String(refLevelDbm);
        }
      }
      waterfall.pushRow(rowLevels, refLevelDbm);
      rowsPushed += 1;
      rowLevels.fill(Number.NaN);
      ticksInRow = 0;
    }
    dirty = true;
  });

  // One redraw per frame at most.
  context.pixi.ticker.add(() => {
    if (!dirty || sensor === null) return;
    dirty = false;
    const selectedTrack = runtime.state.selectedTrack;
    const highlight = selectedTrack !== null && tuning !== null ? trackBinRange(selectedTrack, tuning) : null;
    drawTrace(traceCanvas, trace, maxHoldToggle.checked ? maxHold : null, refLevelDbm, markerBin, highlight, TRACE_STYLE);
    if (highlight === null) {
      trackBand.hidden = true;
    } else {
      trackBand.hidden = false;
      trackBand.style.left = `${(100 * highlight.fromBin) / SPECTRUM_BIN_COUNT}%`;
      trackBand.style.width = `${Math.max(0.3, (100 * (highlight.toBin - highlight.fromBin + 1)) / SPECTRUM_BIN_COUNT)}%`;
    }
    showMarker();
  });

  // --- controls -------------------------------------------------------------------
  centerInput.addEventListener('change', () => {
    const value = Number(centerInput.value);
    if (Number.isFinite(value)) retune({ centerMhz: value });
    else showTuning();
  });
  spanSelect.addEventListener('change', () => retune({ spanMhz: Number(spanSelect.value) }));
  rbwSelect.addEventListener('change', () => retune({ rbwHz: Number(rbwSelect.value) }));
  refInput.addEventListener('change', () => {
    const value = Number(refInput.value);
    if (Number.isFinite(value)) refLevelDbm = value;
    dirty = true;
  });
  autoRange.addEventListener('change', () => {
    refInput.disabled = autoRange.checked;
  });
  maxHoldToggle.addEventListener('change', () => {
    maxHold.fill(Number.NaN);
    dirty = true;
  });

  // Mouse on the trace: wheel tunes, drag pans, click places the marker.
  traceCanvas.addEventListener(
    'wheel',
    (event) => {
      if (tuning === null) return;
      event.preventDefault();
      retune({ centerMhz: tuning.centerMhz + (Math.sign(event.deltaY) * tuning.spanMhz) / 20 });
    },
    { passive: false },
  );
  let dragStartX: number | null = null;
  let dragStartCenterMhz = 0;
  let dragged = false;
  const binAt = (clientX: number): number => {
    const rect = traceCanvas.getBoundingClientRect();
    const bin = Math.floor(((clientX - rect.left) / rect.width) * SPECTRUM_BIN_COUNT);
    return Math.min(SPECTRUM_BIN_COUNT - 1, Math.max(0, bin));
  };
  for (const surface of [traceCanvas, waterfall.canvas]) {
    surface.addEventListener('pointerdown', (event) => {
      if (tuning === null || event.button !== 0) return;
      dragStartX = event.clientX;
      dragStartCenterMhz = tuning.centerMhz;
      dragged = false;
      surface.setPointerCapture(event.pointerId);
    });
    surface.addEventListener('pointermove', (event) => {
      if (dragStartX === null || tuning === null) return;
      const rect = surface.getBoundingClientRect();
      const deltaPx = event.clientX - dragStartX;
      if (!dragged && Math.abs(deltaPx) < 4) return;
      dragged = true;
      retune({ centerMhz: dragStartCenterMhz - (deltaPx / rect.width) * tuning.spanMhz });
    });
    surface.addEventListener('pointerup', (event) => {
      if (dragStartX === null) return;
      dragStartX = null;
      if (!dragged) {
        markerBin = nearestPeakBin(trace, binAt(event.clientX), 6);
        dirty = true;
        showMarker();
      }
    });
  }

  tagButton.addEventListener('click', () => {
    if (sensor === null || tuning === null || markerBin === null) return;
    const current = state.getSensor(sensor.id);
    if (current === undefined) return;
    runtime.state.tagSignal({
      trace,
      tuning,
      markerBin,
      hopping: hopToggle.checked,
      timeS: engine.timeS,
      sensorId: sensor.id,
      sources: runtime.sourcesFor(current),
    });
    hopToggle.checked = false;
  });
  /** Whether a bearing can be asked for: DF-capable kit and a selected track. */
  const showBearingState = (): void => {
    const hasDf = receiver !== null && receiver.df !== 'none';
    const track = runtime.state.selectedTrack;
    bearingButton.hidden = !hasDf;
    bearingButton.disabled = track === null;
    bearingButton.title = track === null ? 'Select a track in the Signals list first' : `Take a bearing on ${track.id}`;
    if (!hasDf) bearingNote.textContent = '';
  };
  bearingButton.addEventListener('click', () => {
    const track = runtime.state.selectedTrack;
    if (sensor === null || track === null) return;
    const centerBeforeMhz = runtime.getTuning(sensor.id)?.centerMhz ?? null;
    const outcome = runtime.takeBearing(sensor.id, track.id);
    const centerAfterMhz = runtime.getTuning(sensor.id)?.centerMhz ?? null;
    // The DF set was parked on the part of the band where the hopper has most channels.
    const parked =
      centerAfterMhz !== null && centerAfterMhz !== centerBeforeMhz ? ` DF set parked on ${centerAfterMhz.toFixed(2)} MHz, where the net is densest.` : '';
    if (outcome.ok) {
      bearingNote.textContent =
        `${outcome.lob.id}: ${outcome.lob.bearingDeg.toFixed(1)}° ±${outcome.lob.sigmaDeg.toFixed(1)}° on ${track.id} (SNR ${outcome.lob.snrDb.toFixed(0)} dB${outcome.lob.quality === 'degraded' ? ', degraded path' : ''})`;
    } else {
      bearingNote.textContent =
        outcome.reason === 'no-track' ? 'Select a track first' : outcome.reason === 'not-ready' ? 'Receiver not ready (moving or setting up)' : BEARING_FAILURE_TEXT[outcome.reason] +
          (outcome.snrDb !== null ? ` (SNR ${outcome.snrDb.toFixed(0)} dB)` : '');
      // A hopping voice net is silent most of the time: by hand you have to hit a burst.
      if (outcome.reason === 'no-signal' && track.hopping) {
        bearingNote.textContent = 'The net is silent right now. Press again during a burst, or give this team the task "Watch selected track": it takes the bearing when the next burst comes.';
      }
    }
    bearingNote.textContent += parked;
  });
  runtime.state.on('trackSelectionChanged', () => {
    dirty = true;
    showBearingState();
  });
  runtime.state.on('tracksChanged', () => {
    dirty = true;
  });

  // The receivers only run during the mission; planning has no clock.
  const applyPhase = (): void => {
    dock.hidden = runtime.state.phase !== 'execute';
  };
  runtime.state.on('phaseChanged', applyPhase);
  applyPhase();

  state.on('selectionChanged', selectSensor);
  runtime.onRebuilt(() => {
    if (tuning !== null) tuning = { ...tuning, sweepStartMs: 0 };
    resetDisplay();
  });
  selectSensor();

  context.addDebugProbe('spectrum', (): SpectrumPanelProbe => {
    let peakLevelDbm = -Infinity;
    let peakBin = -1;
    let observedBins = 0;
    for (let bin = 0; bin < SPECTRUM_BIN_COUNT; bin += 1) {
      if (Number.isNaN(trace[bin])) continue;
      observedBins += 1;
      if (trace[bin] > peakLevelDbm) {
        peakLevelDbm = trace[bin];
        peakBin = bin;
      }
    }
    return {
      open: sensor !== null,
      sensorId: sensor?.id ?? null,
      tuning,
      segmentCount: receiver !== null && tuning !== null ? sweepPlan(receiver, tuning).segmentCount : 0,
      refLevelDbm,
      markerFreqMhz: markerBin !== null && tuning !== null ? binFrequencyMhz(tuning, markerBin) : null,
      markerLevelDbm: markerBin !== null ? trace[markerBin] : null,
      peakLevelDbm,
      peakFreqMhz: peakBin >= 0 && tuning !== null ? binFrequencyMhz(tuning, peakBin) : null,
      observedBins,
      ticksComputed,
      rowsPushed,
    };
  });
  context.addDebugProbe('spectrumRetune', () => retune);
  runtime.tuneSelectedTo = (centerMhz, spanMhz) => retune(spanMhz === undefined ? { centerMhz } : { centerMhz, spanMhz });
}
