/**
 * The link inspector: the right-hand panel that explains one sensor / emitter
 * link, term by term.
 *
 *   header       the two ends, frequency, ground distance, bearing, the verdict
 *                (DETECTED / NOT DETECTED with Pd) and the line-of-sight state
 *   explanation  two or three sentences on what dominates (linkExplanation.ts)
 *   path profile the chart between the two antennas (profileChart.ts)
 *   link budget  every term of the LinkResult, in budget order (linkBudgetRows.ts)
 *
 * The panel shows `state.selectedPair` and is open exactly while there is one:
 * selecting a sensor and an emitter opens it (`state.inspectEmitter` from a marker
 * or a Detections row, `state.inspectPair` from a link line), the close button
 * clears the emitter selection, which closes it (so does Escape, see sensorPanel).
 *
 * Live: the link is recomputed with `computeSensorEmitterLink` (well under a
 * millisecond) whenever the pair or anything it depends on changes. Every such
 * change arrives as one of three events: 'selectionChanged',
 * 'emitterSelectionChanged', or 'detectionsChanged' (the detection controller
 * re-evaluates after a sensor move or rotation, a shadowing toggle and a new
 * terrain, and the store then announces the new detections).
 *
 * The panel's elements are created once and reused: opening and closing toggles
 * `hidden`, and closing also empties the texts and the table, so a hidden panel
 * says nothing about an emitter that may have become hidden itself.
 */
import { emitterStation, sensorStation } from '../data/stations';
import type { Emitter, LinkResult, PathProfile, PlacedSensor } from '../data/types';
import { DEFAULT_K_FACTOR, buildPathProfile } from '../rf/profile';
import { vegetationSampleMask } from '../rf/vegetation';
import { computeSensorEmitterLink } from '../sim/detection';
import type { AppContext } from './appContext';
import {
  buildLinkRows,
  formatBearingDeg,
  formatDistance,
  formatFreqMhz,
  linkContextFor,
  linkVerdict,
  sumContributionsDb,
} from './linkBudgetRows';
import type { LinkContext, LinkRow, LinkRowSection, LinkVerdict } from './linkBudgetRows';
import { explainLink } from './linkExplanation';
import type { LinkExplanation } from './linkExplanation';
import { ProfileChart } from './profileChart';
import type { ProfileChartSnapshot } from './profileChart';

const SECTION_TITLES: Readonly<Record<LinkRowSection, string>> = {
  budget: 'Received power',
  detection: 'Detection',
  clearance: 'Clearance',
};
const SECTION_ORDER: readonly LinkRowSection[] = ['budget', 'detection', 'clearance'];

/** What the 'linkInspector' debug probe returns. */
export interface LinkInspectorProbe {
  readonly open: boolean;
  /** The inspected pair, or null while the panel is closed. */
  readonly pair: { readonly sensorId: string; readonly emitterId: string } | null;
  /** The link the panel shows. */
  readonly link: LinkResult | null;
  /** `computeSensorEmitterLink` run at the call with the current inputs: equals `link` unless the panel is stale. */
  readonly fresh: LinkResult | null;
  readonly context: LinkContext | null;
  readonly verdict: LinkVerdict | null;
  readonly rows: readonly LinkRow[];
  /** Sum of the signed budget terms (dB): equals `link.prDbm`. */
  readonly contributionSumDb: number;
  readonly explanation: LinkExplanation | null;
  readonly chart: ProfileChartSnapshot;
  /** The profile the chart draws (copies of the valid samples). */
  readonly profile: {
    readonly count: number;
    readonly totalDistM: number;
    readonly stepM: number;
    readonly txAntennaElevM: number;
    readonly rxAntennaElevM: number;
    readonly distM: number[];
    readonly groundElevM: number[];
    readonly bulgeM: number[];
    readonly rayElevM: number[];
    readonly landCover: number[];
    readonly vegetationMask: number[];
  } | null;
  /** Number of times the panel recomputed and rendered a link. */
  readonly renderCount: number;
  /** Duration of the last recomputation and render, chart included (ms). */
  readonly lastRenderMs: number;
  /** Elements under the panel root, to check that reopening does not grow the DOM. */
  readonly elementCount: number;
}

function create<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

/** The cells of one table row, rewritten in place while the numbers change. */
interface RowElements {
  readonly row: HTMLTableRowElement;
  readonly label: HTMLElement;
  readonly detail: HTMLElement;
  readonly value: HTMLElement;
  readonly unit: HTMLElement;
}

/** Adds the link inspector to the #inspector container and the 'linkInspector' debug probe. */
export function addLinkInspector(context: AppContext): void {
  const { state, data } = context;
  const root = context.inspectorElement;

  // --- header -------------------------------------------------------------------
  const titleBar = create('header', 'inspector-titlebar');
  const title = create('h2', 'inspector-title', 'Link inspector');
  const closeButton = create('button', 'btn inspector-close', '×');
  closeButton.type = 'button';
  closeButton.id = 'inspector-close';
  closeButton.title = 'Close (Esc)';
  closeButton.setAttribute('aria-label', 'Close the link inspector');
  closeButton.addEventListener('click', () => state.selectEmitter(null));
  titleBar.append(title, closeButton);

  const ends = create('div', 'inspector-ends');
  const emitterEnd = create('div', 'inspector-end is-emitter');
  const emitterName = create('span', 'inspector-end-name');
  const emitterRole = create('span', 'inspector-end-role');
  emitterEnd.append(emitterName, emitterRole);
  const arrow = create('span', 'inspector-ends-arrow', '→');
  arrow.setAttribute('aria-hidden', 'true');
  const sensorEnd = create('div', 'inspector-end is-sensor');
  const sensorName = create('span', 'inspector-end-name');
  const sensorRole = create('span', 'inspector-end-role');
  sensorEnd.append(sensorName, sensorRole);
  ends.append(emitterEnd, arrow, sensorEnd);

  const facts = create('dl', 'readout inspector-facts');
  const fact = (caption: string, field: string): HTMLElement => {
    const value = create('dd');
    value.dataset.field = field;
    facts.append(create('dt', undefined, caption), value);
    return value;
  };
  const freqValue = fact('Frequency', 'freq');
  const distValue = fact('Ground distance', 'dist');
  const bearingValue = fact('Bearing to emitter', 'bearing');

  const verdictLine = create('div', 'inspector-verdict');
  const verdictBadge = create('span', 'inspector-badge');
  verdictBadge.id = 'inspector-verdict';
  const verdictPd = create('span', 'inspector-verdict-pd');
  verdictLine.append(verdictBadge, verdictPd);
  const losLine = create('div', 'inspector-los');
  losLine.id = 'inspector-los';
  const losDot = create('span', 'inspector-los-dot');
  const losText = create('span');
  losLine.append(losDot, losText);
  const bandNote = create('p', 'inspector-band-note');
  bandNote.id = 'inspector-band-note';
  bandNote.hidden = true;

  const status = create('div', 'inspector-status');
  status.append(verdictLine, losLine);
  const head = create('section', 'inspector-section inspector-head');
  head.append(ends, facts, status, bandNote);

  // --- explanation ----------------------------------------------------------------
  const explanationSection = create('section', 'inspector-section');
  const explanationText = create('p', 'inspector-explanation');
  explanationText.id = 'inspector-explanation';
  explanationSection.append(create('h3', 'inspector-section-title', 'Why'), explanationText);

  // --- path profile ---------------------------------------------------------------
  const chart = new ProfileChart();
  const chartSection = create('section', 'inspector-section');
  chartSection.append(create('h3', 'inspector-section-title', 'Path profile'), chart.element);

  // --- budget table ---------------------------------------------------------------
  const table = create('table', 'budget-table');
  table.id = 'budget-table';
  const tableSection = create('section', 'inspector-section');
  tableSection.append(create('h3', 'inspector-section-title', 'Link budget'), table);
  /** Row elements by key, valid for `tableKeys`. */
  const rowElements = new Map<string, RowElements>();
  let tableKeys = '';

  const body = create('div', 'inspector-body');
  body.append(head, explanationSection, chartSection, tableSection);
  root.replaceChildren(titleBar, body);

  // --- the shown link ---------------------------------------------------------------
  /** One profile per render: the chart keeps a reference to the arrays it was given. */
  let shownPair: { sensorId: string; emitterId: string } | null = null;
  let shownLink: LinkResult | null = null;
  let shownContext: LinkContext | null = null;
  let shownVerdict: LinkVerdict | null = null;
  let shownRows: LinkRow[] = [];
  let shownExplanation: LinkExplanation | null = null;
  let shownProfile: PathProfile | null = null;
  let shownMask: Uint8Array | null = null;
  let renderCount = 0;
  let lastRenderMs = 0;

  const buildTable = (rows: readonly LinkRow[]): void => {
    rowElements.clear();
    const bodies: HTMLTableSectionElement[] = [];
    for (const section of SECTION_ORDER) {
      const sectionBody = create('tbody');
      sectionBody.dataset.section = section;
      const headingRow = create('tr', 'budget-heading');
      const heading = create('th', undefined, SECTION_TITLES[section]);
      heading.colSpan = 3;
      heading.scope = 'colgroup';
      headingRow.append(heading);
      sectionBody.append(headingRow);
      for (const row of rows) {
        if (row.section !== section) continue;
        const tableRow = create('tr', `budget-row is-${row.kind}`);
        tableRow.dataset.key = row.key;
        const termCell = create('th', 'budget-term');
        termCell.scope = 'row';
        const label = create('span', 'budget-label');
        const detail = create('span', 'budget-detail');
        termCell.append(label, detail);
        const value = create('td', 'budget-value');
        const unit = create('td', 'budget-unit');
        tableRow.append(termCell, value, unit);
        sectionBody.append(tableRow);
        rowElements.set(row.key, { row: tableRow, label, detail, value, unit });
      }
      bodies.push(sectionBody);
    }
    table.replaceChildren(...bodies);
  };

  const fillTable = (rows: readonly LinkRow[]): void => {
    // The set of rows changes only with the knife edges; otherwise the cells are rewritten in place.
    const keys = rows.map((row) => `${row.key}:${row.kind}`).join(' ');
    if (keys !== tableKeys) {
      tableKeys = keys;
      buildTable(rows);
    }
    for (const row of rows) {
      const elements = rowElements.get(row.key);
      if (elements === undefined) continue;
      setText(elements.label, row.label);
      setText(elements.detail, row.detail);
      setText(elements.value, row.valueText);
      setText(elements.unit, row.unit);
      elements.row.dataset.tone = row.tone;
    }
  };

  const computeLink = (sensor: Readonly<PlacedSensor>, emitter: Emitter): LinkResult =>
    computeSensorEmitterLink(sensor, emitter, data, context.terrain, state.shadowingEnabled);

  const close = (): void => {
    if (shownPair === null && root.hidden) return;
    shownPair = null;
    shownLink = null;
    shownContext = null;
    shownVerdict = null;
    shownRows = [];
    shownExplanation = null;
    shownProfile = null;
    shownMask = null;
    root.hidden = true;
    // Nothing about the pair stays behind in the hidden panel: the emitter may be one
    // the player is not supposed to know about any more (ground truth switched off).
    delete root.dataset.sensorId;
    delete root.dataset.emitterId;
    for (const node of [emitterName, emitterRole, sensorName, sensorRole, freqValue, distValue, bearingValue, verdictBadge, verdictPd, losText, bandNote, explanationText]) {
      node.textContent = '';
    }
    tableKeys = '';
    rowElements.clear();
    table.replaceChildren();
    chart.setData(null);
  };

  /** Brings the panel in line with `state.selectedPair`. */
  const render = (): void => {
    const pair = state.selectedPair;
    if (pair === null) {
      close();
      return;
    }
    const startMs = performance.now();
    const { sensor, emitter } = pair;
    const sensorType = state.sensorTypeOf(sensor.id);
    const threat = state.threatTypes.find((candidate) => candidate.id === emitter.threatId);
    if (threat === undefined) {
      close();
      return;
    }

    const link = computeLink(sensor, emitter);
    const linkContext = linkContextFor(sensor, sensorType, emitter.freqMhz, data, state.shadowingEnabled);
    const verdict = linkVerdict(link, linkContext);
    const rows = buildLinkRows(link, linkContext);
    const explanation = explainLink(link, linkContext);
    // The profile of the same link: emitter = TX (distance 0), sensor = RX, the k factor `computeLink` defaults to.
    const profile = buildPathProfile(emitterStation(emitter, threat), sensorStation(sensorType, sensor), context.terrain, DEFAULT_K_FACTOR);
    const mask = vegetationSampleMask(profile, data.vegetation.canopyHeightM);

    shownPair = { sensorId: sensor.id, emitterId: emitter.id };
    shownLink = link;
    shownContext = linkContext;
    shownVerdict = verdict;
    shownRows = rows;
    shownExplanation = explanation;
    shownProfile = profile;
    shownMask = mask;

    // The panel must be laid out before the chart measures itself.
    root.hidden = false;
    root.dataset.sensorId = sensor.id;
    root.dataset.emitterId = emitter.id;

    setText(emitterName, emitter.label);
    setText(
      emitterRole,
      threat.airborne ? `emitter · airborne ${Math.round(threat.antennaHeightM)} m AGL` : `emitter · antenna ${threat.antennaHeightM} m`,
    );
    setText(sensorName, `${sensor.id} ${sensor.typeId}`);
    setText(
      sensorRole,
      sensorType.antenna.kind === 'directional'
        ? `sensor · directional, boresight ${formatBearingDeg(sensor.azimuthDeg)}`
        : `sensor · omni, mast ${sensorType.antennaHeightM} m`,
    );
    setText(freqValue, formatFreqMhz(link.freqMhz));
    setText(distValue, formatDistance(link.distM));
    setText(bearingValue, formatBearingDeg(link.bearingRxToTxDeg));

    setText(verdictBadge, verdict.verdictText);
    verdictBadge.dataset.detected = verdict.detected ? 'true' : 'false';
    setText(verdictPd, verdict.pdText);
    setText(losText, verdict.losText);
    losLine.dataset.los = verdict.losState;
    setText(bandNote, verdict.bandText);
    bandNote.hidden = verdict.bandText === '';

    setText(explanationText, explanation.text);
    explanationText.dataset.dominant = explanation.dominant;

    fillTable(rows);

    chart.setData({
      profile,
      freqMhz: link.freqMhz,
      edges: link.diffractionEdges,
      vegetationMask: mask,
      canopyHeightM: data.vegetation.canopyHeightM,
      minFresnelRatio: link.minFresnelRatio,
      minFresnelDistM: link.minFresnelDistM,
      emitterName: emitter.id,
      sensorName: sensor.id,
      emitterAirborne: threat.airborne,
    });

    renderCount += 1;
    lastRenderMs = performance.now() - startMs;
  };

  state.on('selectionChanged', render);
  state.on('emitterSelectionChanged', render);
  state.on('detectionsChanged', render);
  render();

  context.addDebugProbe('linkInspector', (): LinkInspectorProbe => {
    const pair = state.selectedPair;
    const profile = shownProfile;
    const count = profile === null ? 0 : profile.count;
    return {
      open: !root.hidden,
      pair: shownPair === null ? null : { ...shownPair },
      link: shownLink,
      fresh: pair === null ? null : computeLink(pair.sensor, pair.emitter),
      context: shownContext,
      verdict: shownVerdict,
      rows: shownRows,
      contributionSumDb: sumContributionsDb(shownRows),
      explanation: shownExplanation,
      chart: chart.snapshot,
      profile:
        profile === null
          ? null
          : {
              count,
              totalDistM: profile.totalDistM,
              stepM: profile.stepM,
              txAntennaElevM: profile.txAntennaElevM,
              rxAntennaElevM: profile.rxAntennaElevM,
              distM: Array.from(profile.distM.subarray(0, count)),
              groundElevM: Array.from(profile.groundElevM.subarray(0, count)),
              bulgeM: Array.from(profile.bulgeM.subarray(0, count)),
              rayElevM: Array.from(profile.rayElevM.subarray(0, count)),
              landCover: Array.from(profile.landCover.subarray(0, count)),
              vegetationMask: shownMask === null ? [] : Array.from(shownMask.subarray(0, count)),
            },
      renderCount,
      lastRenderMs,
      elementCount: root.querySelectorAll('*').length,
    };
  });
  // The chart's crosshair, for browser tests: distance from the emitter in metres, or null.
  context.addDebugProbe('linkInspectorHover', () => (distM: number | null): ProfileChartSnapshot => {
    chart.setHoverDistM(distM);
    return chart.snapshot;
  });
}
