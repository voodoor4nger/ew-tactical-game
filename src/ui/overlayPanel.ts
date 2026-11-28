/**
 * The overlay feature: the sidebar "Overlay" section (Off / Viewshed / Coverage,
 * target height) and the controller that keeps the raster overlay in scene.overlays
 * in step with the state.
 *
 * Viewshed mode shows, for the SELECTED sensor, which cells have geometric line of
 * sight to a target of the chosen height: terrain without line of sight is veiled
 * dark, visible terrain stays clear. The worker computes it; every `onUpdate` (the
 * coarse 128 x 128 picture first, then the refinements) repaints the one overlay
 * texture in place.
 *
 * A request is issued when the selection changes, on every move of the selected
 * sensor, when the target height changes and when the terrain changes. With no
 * selected sensor, or with the mode Off, the job is cancelled and the overlay hidden.
 *
 * Adding the coverage heatmap (next milestone)
 * ----------------------------------------
 *  1. In `OVERLAY_OPTIONS`, drop `disabled` from the 'coverage' entry.
 *  2. In `refresh`, add the 'coverage' branch next to the viewshed one:
 *       sim.requestCoverage(coverageRequestFor(sensorStation(type, sensor), threat, {...}), {
 *         onUpdate: (snrDb, info) => show(snrDb, snrToRgba, info),   // Float32Array + colormap
 *         onDone: ..., onError: ...,
 *       });
 *     where `snrToRgba` is a `RasterToRgba<Float32Array>` in render/overlayColors.ts.
 *     `show` paints the dirty rows into the same overlay sprite and texture.
 *  3. Cancel 'coverage' where 'viewshed' is cancelled (`stop`), and call `refresh`
 *     from the state events the heatmap depends on (rotation, threat profile, toggles).
 */
import type { PlacedSensor } from '../data/types';
import { countVisibleCells, viewshedToRgba } from '../render/overlayColors';
import type { RasterToRgba } from '../render/overlayColors';
import { RasterOverlay } from '../render/overlays';
import type { SimDoneInfo, SimUpdateInfo } from '../sim/client';
import type { SimJobKind } from '../sim/messages';
import { mapHeightM, mapWidthM } from '../terrain/sample';
import type { AppContext } from './appContext';
import { MAX_TARGET_HEIGHT_M, MIN_TARGET_HEIGHT_M } from './gameState';
import type { OverlayMode } from './gameState';
import type { ChoiceOption } from './sidebar';

const OVERLAY_OPTIONS: readonly ChoiceOption<OverlayMode>[] = [
  { value: 'none', label: 'Off' },
  { value: 'viewshed', label: 'Viewshed', title: 'Line of sight from the selected sensor to a target of the height below' },
  { value: 'coverage', label: 'Coverage', title: 'SNR heatmap (not available yet)', disabled: true },
];

/** Progress of the overlay job, published as the 'overlay' debug probe. */
export type OverlayJobStatus = 'off' | 'no-sensor' | 'pending' | 'refining' | 'done' | 'error';

export interface OverlayProbe {
  readonly mode: OverlayMode;
  readonly status: OverlayJobStatus;
  /** Sensor the shown (or requested) raster belongs to. */
  readonly sensorId: string | null;
  /** Number of requests sent to the worker so far. */
  readonly requestCount: number;
  /** Number of raster updates painted so far. */
  readonly updateCount: number;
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
  readonly statusText: string;
}

/** Adds the "Overlay" section and the overlay controller. */
export function addOverlayFeature(context: AppContext): void {
  const { state, sim } = context;
  const overlay = new RasterOverlay(context.scene.overlays, 'sim-overlay');

  // --- sidebar ----------------------------------------------------------------
  const section = context.sidebar.addSection('overlay', 'Overlay');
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
  const statusNote = section.addNote('');
  statusNote.id = 'overlay-status';
  statusNote.classList.add('overlay-status');

  // --- controller -------------------------------------------------------------
  /** Incremented by every refresh: a request that waited for the worker checks it is still the newest. */
  let requestToken = 0;
  /** Job kind that may be running in the worker, to cancel it when it is no longer wanted. */
  let activeKind: SimJobKind | null = null;
  let status: OverlayJobStatus = 'off';
  let statusText = '';
  let sensorId: string | null = null;
  let requestCount = 0;
  let updateCount = 0;
  let lastJobId = -1;
  let lastStride = 0;
  let lastElapsedMs: number | null = null;
  let viewshedRaster: Uint8Array | null = null;

  const setStatus = (nextStatus: OverlayJobStatus, text: string): void => {
    status = nextStatus;
    statusText = text;
    statusNote.textContent = text;
    statusNote.classList.toggle('is-error', nextStatus === 'error');
  };

  /** Stops the worker job and hides the overlay. */
  const stop = (nextStatus: OverlayJobStatus, text: string): void => {
    requestToken += 1;
    if (activeKind !== null) {
      sim.cancel(activeKind);
      activeKind = null;
    }
    overlay.visible = false;
    viewshedRaster = null;
    sensorId = null;
    setStatus(nextStatus, text);
  };

  /** Paints the repainted rows of a result raster into the overlay texture and shows it. */
  const show = <TRaster>(raster: TRaster, toRgba: RasterToRgba<TRaster>, info: SimUpdateInfo): void => {
    overlay.paint(raster, toRgba, info.dirtyRowStart, info.dirtyRowEnd);
    overlay.visible = true;
    updateCount += 1;
    lastJobId = info.jobId;
    lastStride = info.stride;
  };

  const sizeText = (info: SimUpdateInfo): string =>
    `${Math.ceil(info.widthCells / info.stride)} × ${Math.ceil(info.heightCells / info.stride)}`;

  const requestViewshed = (sensor: Readonly<PlacedSensor>): void => {
    const token = requestToken;
    const request = {
      observerXM: sensor.xM,
      observerYM: sensor.yM,
      observerAntennaHeightM: state.sensorTypeOf(sensor.id).antennaHeightM,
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
            if (requestedSensorId !== sensorId) return;
            viewshedRaster = raster;
            show(raster, viewshedToRgba, info);
            // A superseded job only delivers its coarse picture; the newest job reports progress.
            if (!info.superseded) {
              setStatus('refining', `viewshed ${requestedSensorId}: ${sizeText(info)}, ${Math.round(info.progress * 100)}%`);
            }
          },
          onDone: (info: SimDoneInfo) => {
            // A newer request was made while this job's last message was on its way.
            if (token !== requestToken) return;
            lastElapsedMs = info.elapsedMs;
            const terrain = context.terrain;
            const visiblePercent =
              viewshedRaster === null ? 0 : (100 * countVisibleCells(viewshedRaster)) / viewshedRaster.length;
            setStatus(
              'done',
              `viewshed ${requestedSensorId}: ${terrain.widthCells} × ${terrain.heightCells}, ` +
                `${Math.round(info.elapsedMs)} ms, ${visiblePercent.toFixed(1)}% visible`,
            );
          },
          onError: (message) => {
            if (token === requestToken) setStatus('error', `viewshed failed: ${message}`);
          },
        });
      },
      () => {
        if (token === requestToken) setStatus('error', 'viewshed unavailable: the sim worker did not start');
      },
    );
  };

  /** Brings the overlay in line with the state: requests the raster for the selected sensor, or stops. */
  const refresh = (): void => {
    const mode = state.overlayMode;
    const sensor = state.selectedSensor;
    if (mode !== 'viewshed') {
      stop('off', '');
      return;
    }
    if (sensor === null) {
      stop('no-sensor', 'Select a sensor to see its viewshed.');
      return;
    }
    requestToken += 1;
    if (sensor.id !== sensorId) {
      // Another sensor's picture would be misleading; the same sensor's stays until the new one arrives.
      overlay.visible = false;
      sensorId = sensor.id;
      setStatus('pending', `viewshed ${sensor.id}: computing…`);
    } else if (status !== 'refining' && status !== 'pending') {
      setStatus('pending', `viewshed ${sensor.id}: computing…`);
    }
    requestViewshed(sensor);
  };

  state.on('overlayModeChanged', (mode) => {
    modeControl.value = mode;
    refresh();
  });
  state.on('targetHeightChanged', (heightM) => {
    heightControl.value = heightM;
    refresh();
  });
  state.on('selectionChanged', refresh);
  state.on('sensorChanged', ({ sensor, change }) => {
    // A viewshed does not depend on the antenna's azimuth.
    if (change === 'move' && sensor.id === state.selectedSensorId) refresh();
  });
  context.onTerrainChanged((terrain) => {
    overlay.setGrid(terrain.widthCells, terrain.heightCells, mapWidthM(terrain), mapHeightM(terrain));
    // The picture of the old terrain is wrong now, and the sim client dropped its jobs and rasters.
    overlay.visible = false;
    viewshedRaster = null;
    activeKind = null;
    sensorId = null;
    refresh();
  });

  const terrain = context.terrain;
  overlay.setGrid(terrain.widthCells, terrain.heightCells, mapWidthM(terrain), mapHeightM(terrain));

  context.addDebugProbe('overlay', (): OverlayProbe => ({
    mode: state.overlayMode,
    status,
    sensorId,
    requestCount,
    updateCount,
    jobId: lastJobId,
    stride: lastStride,
    widthCells: context.terrain.widthCells,
    heightCells: context.terrain.heightCells,
    elapsedMs: lastElapsedMs,
    overlayVisible: overlay.visible,
    raster: viewshedRaster,
    visibleCellCount: viewshedRaster === null ? 0 : countVisibleCells(viewshedRaster),
    statusText,
  }));
}
