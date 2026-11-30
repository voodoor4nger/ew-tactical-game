/**
 * The sidebar "Threat profile" section: which fictional emitter type the coverage
 * heatmap assumes (selector plus a read-out of the numbers that enter the link
 * budget) and the shadowing toggle. Both are views of `context.state`.
 */
import type { ThreatType } from '../data/types';
import type { AppContext } from './appContext';

/** Shadowing standard deviation named in the toggle (dB): `computeLink`'s default. */
const SHADOWING_SIGMA_DB = 6;

/** "350 MHz", "1.3 GHz". */
export function formatFreqMhz(freqMhz: number): string {
  if (freqMhz >= 1000) return `${Number((freqMhz / 1000).toFixed(3))} GHz`;
  return `${Number(freqMhz.toFixed(3))} MHz`;
}

/** A band with the unit of its upper limit: "300–400 MHz", "1.2–1.4 GHz". */
export function formatBandMhz(freqMinMhz: number, freqMaxMhz: number): string {
  const divisor = freqMaxMhz >= 1000 ? 1000 : 1;
  return `${Number((freqMinMhz / divisor).toFixed(3))}–${formatFreqMhz(freqMaxMhz)}`;
}

/** "25 kHz", "2 MHz", "500 Hz". */
export function formatBandwidthHz(bandwidthHz: number): string {
  if (bandwidthHz >= 1e6) return `${Number((bandwidthHz / 1e6).toFixed(3))} MHz`;
  if (bandwidthHz >= 1e3) return `${Number((bandwidthHz / 1e3).toFixed(3))} kHz`;
  return `${Number(bandwidthHz.toFixed(1))} Hz`;
}

/** Transmit power in watts, two significant digits: 37 dBm -> "5 W", 20 dBm -> "0.1 W". */
export function formatPowerW(powerDbm: number): string {
  const powerW = 10 ** ((powerDbm - 30) / 10);
  return `${Number(powerW.toPrecision(2))} W`;
}

/** The read-out of a threat profile: caption and value per row. */
export function threatReadoutRows(threat: ThreatType): readonly (readonly [caption: string, value: string])[] {
  return [
    // The frequency the link budget uses, then the band the type can operate in.
    ['Frequency', `${formatFreqMhz(threat.nominalFreqMhz)}, band ${formatBandMhz(threat.freqMinMhz, threat.freqMaxMhz)}`],
    ['Power', `${threat.txPowerDbm} dBm (${formatPowerW(threat.txPowerDbm)})`],
    [
      'Antenna',
      `${threat.antennaGainDbi} dBi omni, ${threat.antennaHeightM} m ${threat.airborne ? 'AGL, airborne' : 'above ground'}`,
    ],
    ['Bandwidth', formatBandwidthHz(threat.bandwidthHz)],
    [
      'Hopping',
      threat.hopping === null
        ? 'none (fixed frequency)'
        : `${threat.hopping.channels} channels, ${threat.hopping.dwellMs} ms dwell (metadata only, not simulated)`,
    ],
  ];
}

/** Adds the "Threat profile" section. Returns the switch for its link-model controls (shadowing). */
export function addThreatFeature(context: AppContext): { setLinkModelControlsVisible(visible: boolean): void } {
  const { state } = context;
  const section = context.sidebar.addSection('threat', 'Threat profile');
  const threats = state.threatTypes;

  const select = section.addSelect<string>({
    id: 'threat-profile-select',
    label: 'Profile',
    title: 'The emitter type the coverage heatmap assumes at every cell',
    options: threats.map((threat) => ({ value: threat.id, label: threat.id, title: threat.description })),
    value: state.threatProfileId ?? '',
    onChange: (threatId) => state.setThreatProfile(threatId),
  });

  const description = section.addNote('');
  description.id = 'threat-description';
  const readout = document.createElement('dl');
  readout.className = 'readout';
  readout.id = 'threat-readout';
  section.addElement(readout);

  const renderReadout = (): void => {
    const threat = state.threatProfile;
    description.textContent = threat === null ? 'No threat profiles in the catalogue.' : threat.description;
    readout.replaceChildren();
    if (threat === null) return;
    for (const [caption, value] of threatReadoutRows(threat)) {
      const term = document.createElement('dt');
      term.textContent = caption;
      const detail = document.createElement('dd');
      detail.textContent = value;
      readout.append(term, detail);
    }
  };

  const shadowing = section.addCheckbox({
    id: 'shadowing-toggle',
    label: `Shadowing (log-normal, sigma ${SHADOWING_SIGMA_DB} dB)`,
    title: 'Adds the deterministic log-normal shadowing term to every link',
    checked: state.shadowingEnabled,
    onChange: (checked) => state.setShadowingEnabled(checked),
  });
  const shadowingNote = section.addNote(
    'Deterministic per link (same cells and band, same value), so it never flickers. On the heatmap it looks like speckle.',
  );

  state.on('threatProfileChanged', (threatId) => {
    select.value = threatId;
    renderReadout();
  });
  state.on('shadowingChanged', (enabled) => {
    shadowing.value = enabled;
  });
  renderReadout();
  return {
    setLinkModelControlsVisible(visible: boolean): void {
      shadowing.element.hidden = !visible;
      shadowingNote.hidden = !visible;
    },
  };
}
