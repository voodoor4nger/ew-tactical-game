/**
 * The overlay feature: the sidebar "Overlay" section (Off / Viewshed / Coverage,
 * target height, job status, heatmap legend) and the controller that keeps the
 * raster overlay and the Pd = 0.5 contour in scene.overlays in step with the state.
 *
 * Viewshed  For the SELECTED sensor: which cells have geometric line of sight to a
 *           target of the chosen height. Terrain without line of sight is veiled
 *           dark, visible terrain stays clear.
 * Coverage  For the SELECTED sensor and the chosen threat profile: the SNR the
 *           sensor would see if that emitter stood at each cell, as a viridis
 *           heatmap clamped to -10 .. +30 dB, plus the isoline SNR = the sensor's
 *           required SNR (Pd = 0.5) as a cased line on top.
 *
 * The worker computes both. Every `onUpdate` (the coarse 128 x 128 picture first,
 * then the refinements) repaints the dirty rows of the one overlay texture in
 * place. The contour is recomputed whenever a pass completes, on that pass's own
 * lattice (128, 256, 512 square), so coarse blocks never give a staircase line.
 *
 * A request is issued when the selection, the overlay mode or the terrain changes
 * and on every move of the selected sensor; a viewshed also when the target height
 * changes; a coverage also when the sensor is rotated, the threat profile changes
 * or shadowing is toggled. With no selected sensor, with the mode Off, or when the
 * sensor cannot tune to the profile's frequency, the job is cancelled and the
 * overlay hidden.
 */
import { sensorCoversFreq, sensorStation } from '../data/stations';
import type { PlacedSensor, SensorType, Station, ThreatType } from '../data/types';
import type { MapPointerEvent } from '../render/camera';
import { IsolineLayer } from '../render/isolineLayer';
import { latticeIsolineSegments } from '../render/isolines';
import { countVisibleCells, fractionAbove, snrToRgba, viewshedToRgba } from '../render/overlayColors';
import type { RasterToRgba } from '../render/overlayColors';
import { RasterOverlay } from '../render/overlays';
import { detectionProbability } from '../rf/linkBudget';
import { coverageRequestFor } from '../sim/client';
import type { SimDoneInfo, SimUpdateInfo } from '../sim/client';
import { medianSnrLattice } from '../sim/coverage';
import type { CoverageRequest, SimJobKind } from '../sim/messages';
import { isInsideMap, mapHeightM, mapWidthM, worldToCol, worldToRow } from '../terrain/sample';
import type { AppContext } from './appContext';
import { checkCoverageRaster } from './coverageCheck';
import type { CoverageCheckResult } from './coverageCheck';
import { createCoverageLegend } from './coverageLegend';
import { MAX_TARGET_HEIGHT_M, MIN_TARGET_HEIGHT_M } from './gameState';
import type { OverlayMode } from './gameState';
import type { ChoiceOption } from './sidebar';
import { NO_VALUE_TEXT, formatPd, formatSnrDb } from './statusBar';
import type { StatusItem } from './statusBar';
import { formatFreqMhz } from './threatPanel';

const OVERLAY_OPTIONS: readonly ChoiceOption<OverlayMode>[] = [
  { value: 'none', label: 'Off' },
  { value: 'viewshed', label: 'Line of sight', title: 'Where the selected team has a clear line to a target of the height below' },
  {
    value: 'coverage',
    label: 'Coverage',
    title: 'Where the selected team would hear the chosen enemy system: the signal-to-noise ratio it would get from each point of the map',
  },
];

/** Number of raster updates kept in the debug log. */
const UPDATE_LOG_LENGTH = 512;

/** Progress of the overlay job, published as the 'overlay' debug probe. */
export type OverlayJobStatus =
  | 'off'
  | 'no-sensor'
  /** Coverage only: the selected sensor cannot tune to the threat profile's frequency. */
  | 'out-of-band'
  | 'pending'
  | 'refining'
  | 'done'
  | 'error';

/** One painted raster update, for the debug probe. */
export interface OverlayUpdateRecord {
  readonly kind: SimJobKind;
  readonly jobId: number;
  readonly stride: number;
  readonly passComplete: boolean;
  readonly superseded: boolean;
}

export interface OverlayContourProbe {
  readonly visible: boolean;
  /** The isoline's level: the sensor's required SNR (dB). */
  readonly levelDb: number;
  /** Lattice stride the shown contour was computed on (4, 2 or 1), 0 when none. */
  readonly stride: number;
  readonly segmentCount: number;
  /** x0, y0, x1, y1 per segment, world metres. Owned by the contour layer: copy it to keep it. */
  readonly segmentsM: Float32Array;
}

export interface OverlayProbe {
  readonly mode: OverlayMode;
  readonly status: OverlayJobStatus;
  /** What the overlay texture shows (or waits for), null when nothing. */
  readonly kind: SimJobKind | null;
  /** Sensor the shown (or requested) raster belongs to. */
  readonly sensorId: string | null;
  /** Threat profile of the shown (or requested) coverage, null for a viewshed. */
  readonly threatId: string | null;
  /** Number of requests sent to the worker so far. */
  readonly requestCount: number;
  /** Number of raster updates painted so far. */
  readonly updateCount: number;
  /** The last painted updates, oldest first (at most 512). */
  readonly updates: readonly OverlayUpdateRecord[];
  /** Job id of the last painted update, -1 when none. */
  readonly jobId: number;
  /** Lattice stride of the last painted update (4 = coarse, 1 = full resolution). */
  readonly stride: number;
  readonly widthCells: number;
  readonly heightCells: number;
  /** Worker time of the last completed job (ms), or null. */
  readonly elapsedMs: number | null;
  readonly overlayVisible: boolean;
  /** The live viewshed raster (1 = visible), or null. Owned by the sim client: copy it to keep it. */
  readonly raster: Uint8Array | null;
  /** Visible cells of `raster`, counted at the call. */
  readonly visibleCellCount: number;
  /** The live coverage raster (SNR in dB), or null. Owned by the sim client: copy it to keep it. */
  readonly snrDb: Float32Array | null;
  /** Share of the map with Pd > 0.5 (0 to 1) of the last completed coverage job, or null. */
  readonly pdShare: number | null;
  readonly contour: OverlayContourProbe;
  readonly statusText: string;
}

/** What a coverage picture was requested for. */
interface CoverageSubject {
  readonly rx: Station;
  readonly threat: ThreatType;
  readonly shadowingEnabled: boolean;
  /** Sensor, threat profile and shadowing setting: pictures with different keys are different things. */
  readonly key: string;
}

/** Adds the "Overlay" section and the overlay controller. */
export function addOverlayFeature(context: AppContext): void {
  const { state, sim, data, statusBar } = context;
  const overlay = new RasterOverlay(context.scene.overlays, 'sim-overlay');
  // Added after the raster sprite, so it is drawn above the heatmap.
  const pdContour = new IsolineLayer(context.scene.overlays, 'pd-contour');
  pdContour.pixelRatio = context.pixi.renderer.resolution;

  // --- sidebar ----------------------------------------------------------------
  const section = context.sidebar.addSection('overlay', 'Check a site');
  const lead = section.addNote('Select a team, then see what its site is worth:');
  lead.id = 'site-check-lead';
  const modeControl = section.addRadioGroup<OverlayMode>({
    id: 'overlay-mode',
    options: OVERLAY_OPTIONS,
    value: state.overlayMode,
    onChange: (mode) => state.setOverlayMode(mode),
  });
  const heightControl = section.addNumber({
    id: 'target-height-input',
    label: 'Target height',
    title: 'Height above ground of the target the viewshed looks for',
    value: state.targetHeightM,
    minValue: MIN_TARGET_HEIGHT_M,
    maxValue: MAX_TARGET_HEIGHT_M,
    step: 1,
    unit: 'm',
    onChange: (heightM) => state.setTargetHeightM(heightM),
  });
  // The enemy system the coverage is worked out for, next to the switch that uses it.
  const threatControl = section.addSelect<string>({
    id: 'coverage-threat-select',
    label: 'Coverage against',
    title: 'The enemy system (from the threat cards) the coverage assumes at every point of the map',
    options: state.threatTypes.map((threat) => ({ value: threat.id, label: threat.id, title: threat.description })),
    value: state.threatProfileId ?? '',
    onChange: (threatId) => state.setThreatProfile(threatId),
  });
  /** Each mode shows only the setting it uses. */
  const showModeControls = (): void => {
    heightControl.element.hidden = state.overlayMode !== 'viewshed';
    threatControl.element.hidden = state.overlayMode !== 'coverage';
  };
  showModeControls();
  const statusNote = section.addNote('');
  statusNote.id = 'overlay-status';
  statusNote.classList.add('overlay-status');
  statusNote.title = 'The share of the map the team has a line of sight to, or over which it would detect the system (probability of detection above one half)';
  const legend = createCoverageLegend();
  section.addElement(legend.element);

  // --- controller -------------------------------------------------------------
  /** Incremented by every refresh: a request that waited for the worker checks it is still the newest. */
  let requestToken = 0;
  /** Job kind that may be running in the worker, to cancel it when it is no longer wanted. */
  let activeKind: SimJobKind | null = null;
  let status: OverlayJobStatus = 'off';
  let statusText = '';
  /** What the overlay texture shows or waits for, and for which sensor. */
  let pictureKind: SimJobKind | null = null;
  let sensorId: string | null = null;
  /** The coverage picture wanted now; updates of jobs for another subject are not painted. */
  let coverageSubject: CoverageSubject | null = null;
  let requestCount = 0;
  let updateCount = 0;
  const updateLog: OverlayUpdateRecord[] = [];
  let lastJobId = -1;
  let lastStride = 0;
  let lastElapsedMs: number | null = null;
  let viewshedRaster: Uint8Array | null = null;
  let coverageRaster: Float32Array | null = null;
  /** Median-SNR field for the contour when shadowing is on (see updateContour). */
  let contourScratch: Float32Array | null = null;
  let contourStride = 0;
  let pdShare: number | null = null;
  let lastHover: MapPointerEvent | null = null;

  const setStatus = (nextStatus: OverlayJobStatus, text: string): void => {
    status = nextStatus;
    statusText = text;
    statusNote.textContent = text;
    statusNote.classList.toggle('is-error', nextStatus === 'error');
    statusNote.classList.toggle('is-warning', nextStatus === 'out-of-band');
  };

  /** What the shown overlay says about the hovered cell, for the status bar. */
  const showHover = (): void => {
    if (!overlay.visible || pictureKind === null) {
      statusBar.setOverlayReadout([]);
      return;
    }
    const terrain = context.terrain;
    const hover = lastHover;
    const index =
      hover !== null && isInsideMap(terrain, hover.xM, hover.yM)
        ? worldToRow(terrain, hover.yM) * terrain.widthCells + worldToCol(terrain, hover.xM)
        : -1;
    let items: StatusItem[];
    if (pictureKind === 'coverage') {
      const raster = coverageRaster;
      const subject = coverageSubject;
      const known = raster !== null && subject !== null && index >= 0;
      const snrDb = known ? raster[index] : Number.NaN;
      const pd = known ? detectionProbability(snrDb, subject.rx.snrReqDb ?? Number.NaN) : Number.NaN;
      items = [
        { name: 'snr', caption: 'snr', text: formatSnrDb(snrDb) },
        { name: 'pd', caption: 'pd', text: formatPd(pd) },
      ];
    } else {
      const raster = viewshedRaster;
      const text = raster === null || index < 0 ? NO_VALUE_TEXT : raster[index] !== 0 ? 'visible' : 'hidden';
      items = [{ name: 'los', caption: 'los', text }];
    }
    statusBar.setOverlayReadout(items);
  };

  /** Hides the picture and forgets what it showed. */
  const hidePicture = (): void => {
    overlay.visible = false;
    pdContour.clear();
    contourStride = 0;
    viewshedRaster = null;
    coverageRaster = null;
    pdShare = null;
  };

  /** Stops the worker job and hides the overlay. */
  const stop = (nextStatus: OverlayJobStatus, text: string): void => {
    requestToken += 1;
    if (activeKind !== null) {
      sim.cancel(activeKind);
      activeKind = null;
    }
    hidePicture();
    pictureKind = null;
    sensorId = null;
    coverageSubject = null;
    legend.setVisible(false);
    setStatus(nextStatus, text);
    showHover();
  };

  /** Paints the repainted rows of a result raster into the overlay texture and shows it. */
  const show = <TRaster>(raster: TRaster, toRgba: RasterToRgba<TRaster>, info: SimUpdateInfo): void => {
    overlay.paint(raster, toRgba, info.dirtyRowStart, info.dirtyRowEnd);
    overlay.visible = true;
    updateCount += 1;
    lastJobId = info.jobId;
    lastStride = info.stride;
    updateLog.push({
      kind: info.kind,
      jobId: info.jobId,
      stride: info.stride,
      passComplete: info.passComplete,
      superseded: info.superseded,
    });
    if (updateLog.length > UPDATE_LOG_LENGTH) updateLog.shift();
  };

  const requestViewshed = (sensor: Readonly<PlacedSensor>): void => {
    const token = requestToken;
    const request = {
      observerXM: sensor.xM,
      observerYM: sensor.yM,
      observerAntennaHeightM: state.sensorTypeOf(sensor.id).antennaHeightM + (sensor.mastExtensionM ?? 0),
      targetHeightM: state.targetHeightM,
    };
    const requestedSensorId = sensor.id;
    context.simReady().then(
      () => {
        if (token !== requestToken) return; // replaced or stopped while waiting for the worker
        activeKind = 'viewshed';
        requestCount += 1;
        sim.requestViewshed(request, {
          onUpdate: (raster, info) => {
            // A replaced job still delivers its coarse picture: not wanted when it is another sensor's.
            if (pictureKind !== 'viewshed' || requestedSensorId !== sensorId) return;
            viewshedRaster = raster;
            show(raster, viewshedToRgba, info);
            // A superseded job only delivers its coarse picture; the newest job reports progress.
            if (!info.superseded) {
              setStatus('refining', `${viewshedLabel(requestedSensorId)}: refining, ${Math.round(info.progress * 100)}%`);
            }
            showHover();
          },
          onDone: (info: SimDoneInfo) => {
            // A newer request was made while this job's last message was on its way.
            if (token !== requestToken) return;
            lastElapsedMs = info.elapsedMs;
            const visiblePercent =
              viewshedRaster === null ? 0 : (100 * countVisibleCells(viewshedRaster)) / viewshedRaster.length;
            setStatus(
              'done',
              `${viewshedLabel(requestedSensorId)}: ${visiblePercent.toFixed(1)}% of the map`,
            );
          },
          onError: (message) => {
            if (token === requestToken) setStatus('error', `Line of sight failed: ${message}`);
          },
        });
      },
      () => {
        if (token === requestToken) setStatus('error', 'Line of sight unavailable: the sim worker did not start');
      },
    );
  };

  /** "coverage S1 · MAGPIE-3": the first line of the coverage status. */
  const coverageLabel = (subjectSensorId: string, threat: ThreatType): string =>
    `Where ${subjectSensorId} hears ${threat.id}`;
  const viewshedLabel = (subjectSensorId: string): string => `Line of sight from ${subjectSensorId}`;

  /**
   * The Pd = 0.5 isoline on the lattice of the pass that just completed.
   *
   * With shadowing on, the isoline of the raster itself is speckle (every cell has its
   * own shadowing term), which merges into an unreadable band. The contour is then
   * drawn for the median SNR instead: the same raster with each cell's deterministic
   * shadowing term added back (`shadowedRequest` is the request the raster was
   * computed for, null when shadowing is off). The colours still show the shadowed SNR.
   */
  const updateContour = (
    raster: Float32Array,
    info: SimUpdateInfo,
    snrReqDb: number,
    shadowedRequest: CoverageRequest | null,
  ): void => {
    const terrain = context.terrain;
    let field = raster;
    if (shadowedRequest !== null) {
      if (contourScratch === null || contourScratch.length !== raster.length) {
        contourScratch = new Float32Array(raster.length);
      }
      field = medianSnrLattice(raster, terrain, shadowedRequest, info.stride, contourScratch);
    }
    pdContour.setSegments(
      latticeIsolineSegments(field, info.widthCells, info.heightCells, info.stride, snrReqDb, terrain.cellSizeM),
    );
    pdContour.visible = true;
    contourStride = info.stride;
  };

  const requestCoverage = (sensor: Readonly<PlacedSensor>, subject: CoverageSubject): void => {
    const token = requestToken;
    const request = coverageRequestFor(subject.rx, subject.threat, {
      shadowingEnabled: subject.shadowingEnabled,
      miscLossDb: data.scenario.miscLossDb,
      externalNoise: data.scenario.mission?.externalNoise,
    });
    const snrReqDb = state.sensorTypeOf(sensor.id).snrReqDb;
    const label = coverageLabel(sensor.id, subject.threat);
    context.simReady().then(
      () => {
        if (token !== requestToken) return; // replaced or stopped while waiting for the worker
        activeKind = 'coverage';
        requestCount += 1;
        sim.requestCoverage(request, {
          onUpdate: (raster, info) => {
            // A replaced job still delivers its coarse picture. That keeps the map alive while a
            // sensor is dragged or turned, but a picture of another sensor, profile or shadowing
            // setting is not wanted.
            if (pictureKind !== 'coverage' || coverageSubject === null || coverageSubject.key !== subject.key) return;
            coverageRaster = raster;
            show(raster, snrToRgba, info);
            if (info.passComplete) {
              updateContour(raster, info, snrReqDb, subject.shadowingEnabled ? request : null);
            }
            if (!info.superseded) {
              pdShare = null;
              setStatus('refining', `${label}: refining, ${Math.round(info.progress * 100)}%`);
            }
            showHover();
          },
          onDone: (info: SimDoneInfo) => {
            if (token !== requestToken) return;
            lastElapsedMs = info.elapsedMs;
            pdShare = coverageRaster === null ? 0 : fractionAbove(coverageRaster, snrReqDb);
            setStatus(
              'done',
              `${label}: detected over ${(100 * pdShare).toFixed(1)}% of the map`,
            );
          },
          onError: (message) => {
            if (token === requestToken) setStatus('error', `Coverage failed: ${message}`);
          },
        });
      },
      () => {
        if (token === requestToken) setStatus('error', 'Coverage unavailable: the sim worker did not start');
      },
    );
  };

  /** The coverage picture the state asks for, or the reason there is none. */
  const coverageSubjectFor = (sensor: Readonly<PlacedSensor>, sensorType: SensorType): CoverageSubject | string => {
    const threat = state.threatProfile;
    if (threat === null) return 'No threat profile to compute a coverage for.';
    if (!sensorCoversFreq(sensorType, threat.nominalFreqMhz)) {
      return (
        `No coverage: ${sensor.id} (${sensorType.id}, ${formatFreqMhz(sensorType.freqMinMhz)} to ` +
        `${formatFreqMhz(sensorType.freqMaxMhz)}) cannot tune to ${threat.id} at ${formatFreqMhz(threat.nominalFreqMhz)}.`
      );
    }
    const shadowingEnabled = state.shadowingEnabled;
    return {
      rx: sensorStation(sensorType, sensor),
      threat,
      shadowingEnabled,
      key: `${sensor.id}|${threat.id}|${shadowingEnabled ? 'shadowing' : 'plain'}`,
    };
  };

  /** Brings the overlay in line with the state: requests the raster for the selected sensor, or stops. */
  const refresh = (): void => {
    const mode = state.overlayMode;
    const sensor = state.selectedSensor;
    if (mode === 'none') {
      stop('off', '');
      return;
    }
    if (sensor === null) {
      stop('no-sensor', mode === 'viewshed' ? 'Select a team to see its line of sight.' : 'Select a team to see its coverage.');
      return;
    }
    const sensorType = state.sensorTypeOf(sensor.id);
    let subject: CoverageSubject | null = null;
    if (mode === 'coverage') {
      const found = coverageSubjectFor(sensor, sensorType);
      if (typeof found === 'string') {
        stop('out-of-band', found);
        return;
      }
      subject = found;
    }

    requestToken += 1;
    if (activeKind !== null && activeKind !== mode) {
      // The other kind's job is not wanted any more.
      sim.cancel(activeKind);
      activeKind = null;
    }
    const label = subject === null ? viewshedLabel(sensor.id) : coverageLabel(sensor.id, subject.threat);
    if (sensor.id !== sensorId || mode !== pictureKind) {
      // Another sensor's or another kind's picture would be misleading; the same sensor's stays
      // until the new one arrives.
      hidePicture();
      pictureKind = mode;
      sensorId = sensor.id;
      setStatus('pending', `${label}: computing…`);
    } else if ((status !== 'refining' && status !== 'pending') || !statusText.startsWith(label)) {
      setStatus('pending', `${label}: computing…`);
    }
    coverageSubject = subject;
    if (subject === null) {
      legend.setVisible(false);
      requestViewshed(sensor);
    } else {
      legend.update({
        sensorId: sensor.id,
        sensorTypeId: sensorType.id,
        snrReqDb: sensorType.snrReqDb,
        threatId: subject.threat.id,
        shadowingEnabled: subject.shadowingEnabled,
      });
      legend.setVisible(true);
      requestCoverage(sensor, subject);
    }
    showHover();
  };

  state.on('overlayModeChanged', (mode) => {
    showModeControls();
    modeControl.value = mode;
    refresh();
  });
  state.on('targetHeightChanged', (heightM) => {
    heightControl.value = heightM;
    if (state.overlayMode === 'viewshed') refresh();
  });
  state.on('selectionChanged', refresh);
  state.on('sensorChanged', ({ sensor, change }) => {
    if (sensor.id !== state.selectedSensorId) return;
    // A viewshed does not depend on the antenna's azimuth; the coverage of a directional antenna does.
    if (change === 'move' || state.overlayMode === 'coverage') refresh();
  });
  state.on('threatProfileChanged', (threatId) => {
    threatControl.value = threatId;
    if (state.overlayMode === 'coverage') refresh();
  });
  state.on('shadowingChanged', () => {
    if (state.overlayMode === 'coverage') refresh();
  });
  context.onTerrainChanged((terrain) => {
    overlay.setGrid(terrain.widthCells, terrain.heightCells, mapWidthM(terrain), mapHeightM(terrain));
    // The picture of the old terrain is wrong now, and the sim client dropped its jobs and rasters.
    hidePicture();
    activeKind = null;
    pictureKind = null;
    sensorId = null;
    refresh();
  });
  context.camera.onHover((event) => {
    lastHover = event;
    showHover();
  });

  const terrain = context.terrain;
  overlay.setGrid(terrain.widthCells, terrain.heightCells, mapWidthM(terrain), mapHeightM(terrain));

  context.addDebugProbe('overlay', (): OverlayProbe => ({
    mode: state.overlayMode,
    status,
    kind: pictureKind,
    sensorId,
    threatId: coverageSubject === null ? null : coverageSubject.threat.id,
    requestCount,
    updateCount,
    updates: updateLog.slice(),
    jobId: lastJobId,
    stride: lastStride,
    widthCells: context.terrain.widthCells,
    heightCells: context.terrain.heightCells,
    elapsedMs: lastElapsedMs,
    overlayVisible: overlay.visible,
    raster: viewshedRaster,
    visibleCellCount: viewshedRaster === null ? 0 : countVisibleCells(viewshedRaster),
    snrDb: coverageRaster,
    pdShare,
    contour: {
      visible: pdContour.visible,
      levelDb: coverageSubject === null ? Number.NaN : (coverageSubject.rx.snrReqDb ?? Number.NaN),
      stride: contourStride,
      segmentCount: pdContour.segmentCount,
      segmentsM: pdContour.segments,
    },
    statusText,
  }));

  /**
   * Recomputes a few hundred cells of the shown coverage raster with `computeLink` on
   * the main thread; null unless a complete coverage picture is shown.
   */
  context.addDebugProbe('coverageCheck', (): CoverageCheckResult | null => {
    if (status !== 'done' || coverageRaster === null || coverageSubject === null) return null;
    return checkCoverageRaster(
      coverageRaster,
      context.terrain,
      data,
      coverageSubject.rx,
      coverageSubject.threat,
      coverageSubject.shadowingEnabled,
    );
  });
}
