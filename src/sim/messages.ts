/**
 * Typed message protocol between the main thread and the propagation sim worker.
 *
 * Plain data only (structured-cloneable): numbers, strings, plain objects and typed
 * arrays. Typed arrays always travel as transferables: the sender lists their
 * buffers in the transfer list and must not touch them afterwards.
 *
 * Job model
 * ---------
 * There are two job kinds, 'viewshed' and 'coverage'. The main thread numbers its
 * requests with increasing job ids; per kind the newest request wins. A job is
 * computed progressively over nested lattices (strides 4, 2, 1, see progressive.ts)
 * and reported with 'rows' messages followed by one 'done'. A job that is replaced
 * by a newer request of its kind still delivers its complete stride-4 pass (so that
 * a drag produces a steady stream of coarse results) and then stops without 'done'.
 * A job whose kind is cancelled, or whose terrain is replaced by a new 'init', stops
 * at once and delivers nothing more.
 */
import type { ExternalNoiseEnvironment, Station, VegetationTable } from '../data/types';

export type SimJobKind = 'viewshed' | 'coverage';

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/**
 * Viewshed: which cells have geometric line of sight between the observer antenna
 * and the top of a target standing at the cell centre.
 */
export interface ViewshedRequest {
  /** Observer (sensor) position in world metres. */
  observerXM: number;
  observerYM: number;
  /** Observer antenna height above local ground (the sensor's mast height, m). */
  observerAntennaHeightM: number;
  /** Target height above local ground (m). The spec's default is 2 m. */
  targetHeightM: number;
}

/** Default viewshed target height above ground (m). */
export const DEFAULT_VIEWSHED_TARGET_HEIGHT_M = 2;

/**
 * Coverage: the SNR (dB) the receiver `rx` would see from a transmitter of the given
 * threat profile standing at each cell centre (an omni antenna with the profile's
 * gain, at the profile's antenna height above local ground).
 */
export interface CoverageRequest {
  /**
   * The receiving station (the selected sensor): position, mast height, antenna,
   * boresight azimuth, noise figure and required SNR. See `sensorStation`.
   */
  rx: Station;
  /** Threat transmitter output power (dBm). */
  txPowerDbm: number;
  /** Threat antenna gain (dBi), omnidirectional. */
  antennaGainDbi: number;
  /** Threat antenna height above local ground (m). */
  antennaHeightM: number;
  /** Link frequency (MHz). */
  freqMhz: number;
  /** External noise environment (ITU-R P.372). Absent: thermal noise and noise figure only. */
  externalNoise?: ExternalNoiseEnvironment;
  /** Signal bandwidth = receiver noise bandwidth (Hz). */
  bandwidthHz: number;
  /** Apply the deterministic log-normal shadowing term. */
  shadowingEnabled: boolean;
  /** L_misc applied to every link (dB). */
  miscLossDb: number;
}

// ---------------------------------------------------------------------------
// Main thread -> worker
// ---------------------------------------------------------------------------

/**
 * (Re-)initialise the worker with a terrain and the vegetation table. Cancels every
 * running and pending job. `elevationM` and `landCover` are copies made by the
 * sender; their buffers are in the transfer list.
 */
export interface InitMessage {
  type: 'init';
  /** Echoed in the matching 'ready' (or 'error') message. */
  initId: number;
  seed: number;
  widthCells: number;
  heightCells: number;
  cellSizeM: number;
  minElevationM: number;
  maxElevationM: number;
  /** Row-major, length widthCells * heightCells. Transferred. */
  elevationM: Float32Array;
  /** Row-major, length widthCells * heightCells. Transferred. */
  landCover: Uint8Array;
  vegetation: VegetationTable;
}

export interface ViewshedJobMessage {
  type: 'viewshed';
  jobId: number;
  request: ViewshedRequest;
}

export interface CoverageJobMessage {
  type: 'coverage';
  jobId: number;
  request: CoverageRequest;
}

/** Stop the running job of a kind at its next yield point and drop its pending request. */
export interface CancelMessage {
  type: 'cancel';
  kind: SimJobKind;
}

export type MainToWorker = InitMessage | ViewshedJobMessage | CoverageJobMessage | CancelMessage;

// ---------------------------------------------------------------------------
// Worker -> main thread
// ---------------------------------------------------------------------------

/** The terrain of the 'init' message with the same `initId` is installed. */
export interface ReadyMessage {
  type: 'ready';
  initId: number;
}

interface RowsMessageBase {
  type: 'rows';
  jobId: number;
  /** Lattice stride s of the pass: the values belong to cells (c * s, r * s). */
  stride: number;
  /** First lattice row carried by this message. */
  rowStart: number;
  /** Number of lattice rows carried by this message. */
  rowCount: number;
  /** Lattice columns per row = ceil(widthCells / stride). */
  cols: number;
}

/**
 * Finished lattice rows of one pass. `data` holds rowCount * cols values, row-major:
 * data[r * cols + c] is the value of cell (c * stride, (rowStart + r) * stride). The
 * rows include the values inherited from earlier (coarser) passes, so the receiver
 * may paint every value over its stride x stride block of cells. `data.buffer` is
 * transferred.
 *
 * The stride-4 pass always arrives as ONE message carrying all of its rows.
 */
export interface ViewshedRowsMessage extends RowsMessageBase {
  kind: 'viewshed';
  /** 1 = visible, 0 = not visible. */
  data: Uint8Array;
}

export interface CoverageRowsMessage extends RowsMessageBase {
  kind: 'coverage';
  /** SNR in dB. */
  data: Float32Array;
}

export type RowsMessage = ViewshedRowsMessage | CoverageRowsMessage;

/** The job computed every cell and all of its rows have been posted. */
export interface DoneMessage {
  type: 'done';
  kind: SimJobKind;
  jobId: number;
  /** Wall-clock time from the start of the job to its end (ms), yields included. */
  elapsedMs: number;
  /** Number of cells computed = widthCells * heightCells. */
  cellsComputed: number;
}

/**
 * Something failed. With `kind` and `jobId`: that job died (bad request, or a
 * request before 'init'). With `initId`: that 'init' was rejected.
 */
export interface ErrorMessage {
  type: 'error';
  message: string;
  kind?: SimJobKind;
  jobId?: number;
  initId?: number;
}

export type WorkerToMain = ReadyMessage | RowsMessage | DoneMessage | ErrorMessage;
