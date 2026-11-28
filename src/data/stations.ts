/**
 * Station helpers: turn catalogue entries and live game entities into the
 * `Station` and `LinkOptions` values that `computeLink` takes.
 *
 * Pure functions with no DOM or rendering dependencies, for the sim worker, the
 * UI and unit tests. Every call returns a fresh object, so a caller may move the
 * returned station (a coverage loop can update xM / yM in place).
 */
import type {
  Emitter,
  GameData,
  LinkOptions,
  PathProfile,
  PlacedSensor,
  SensorType,
  Station,
  ThreatType,
} from './types';

/**
 * Transmit station for a threat type standing at (xM, yM): an omni antenna with
 * the threat's gain at its antenna height above local ground, radiating its TX
 * power. Use this for "what if that emitter stood here" (coverage) calculations.
 */
export function threatStation(threat: ThreatType, xM: number, yM: number): Station {
  return {
    xM,
    yM,
    antennaHeightM: threat.antennaHeightM,
    antenna: { kind: 'omni', gainDbi: threat.antennaGainDbi },
    txPowerDbm: threat.txPowerDbm,
  };
}

/**
 * Transmit station for a resolved scenario emitter. `threat` must be the
 * emitter's own threat type; the link frequency is `emitter.freqMhz`, which the
 * caller passes to `computeLink` separately.
 */
export function emitterStation(emitter: Emitter, threat: ThreatType): Station {
  if (emitter.threatId !== threat.id) {
    throw new Error(
      `emitterStation: emitter "${emitter.id}" has threat type "${emitter.threatId}", not "${threat.id}"`,
    );
  }
  return threatStation(threat, emitter.xM, emitter.yM);
}

/**
 * Receive station for a placed sensor: the sensor type's antenna, mast height,
 * noise figure and required SNR at the placed sensor's position and boresight
 * azimuth. `sensorType` must be the placed sensor's own type. The antenna spec
 * is the catalogue object itself (shared, read-only), not a copy.
 */
export function sensorStation(sensorType: SensorType, sensor: PlacedSensor): Station {
  if (sensor.typeId !== sensorType.id) {
    throw new Error(
      `sensorStation: sensor "${sensor.id}" has sensor type "${sensor.typeId}", not "${sensorType.id}"`,
    );
  }
  return {
    xM: sensor.xM,
    yM: sensor.yM,
    antennaHeightM: sensorType.antennaHeightM + (sensor.mastExtensionM ?? 0),
    antenna: sensorType.antenna,
    azimuthDeg: sensor.azimuthDeg,
    noiseFigureDb: sensorType.noiseFigureDb,
    snrReqDb: sensorType.snrReqDb,
  };
}

/**
 * Link options for receiving a threat type's signal: the noise bandwidth is the
 * threat's signal bandwidth, the vegetation table and L_misc come from the
 * catalogue. The remaining options (shadowing sigma, k factor, maximum number of
 * diffraction edges) are left to `computeLink`'s defaults.
 *
 * Pass a reusable `workspace` in hot loops to avoid a profile allocation per link.
 */
export function linkOptionsFor(
  threat: ThreatType,
  data: GameData,
  shadowingEnabled: boolean,
  workspace?: PathProfile,
): LinkOptions {
  const options: LinkOptions = {
    bandwidthHz: threat.bandwidthHz,
    vegetation: data.vegetation,
    shadowingEnabled,
    miscLossDb: data.scenario.miscLossDb,
  };
  // The scenario's external noise environment applies to every link of the game.
  const externalNoise = data.scenario.mission?.externalNoise;
  if (externalNoise !== undefined && externalNoise !== 'none') options.externalNoise = externalNoise;
  if (workspace !== undefined) options.workspace = workspace;
  return options;
}

/** True when `freqMhz` lies inside the sensor type's tuning range (limits included). */
export function sensorCoversFreq(sensorType: SensorType, freqMhz: number): boolean {
  return freqMhz >= sensorType.freqMinMhz && freqMhz <= sensorType.freqMaxMhz;
}
