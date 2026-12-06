/**
 * Sandbox / scenario editor: place, move, delete and edit enemy and clutter
 * emitters by hand, show the ground truth, and save or load the scenario as a JSON
 * file. Also the tool for building and balancing scenarios.
 *
 * Edits apply at once: the emitters are placed again and the mission is rebuilt
 * (teams stay where they are). A loaded file may change the mission settings, so
 * it is kept for the browser session and the app restarts on it.
 */
import type { EmitterSnapRule, GameData, ScenarioEmitter, TransmitBehaviorSettings } from '../data/types';
import type { MissionRuntime } from '../game/missionRuntime';
import { Container, Graphics, Text } from 'pixi.js';
import type { ClutterDefinition } from '../sim/clutter';
import type { AppContext } from '../ui/appContext';
import type { ScenarioDraft } from './draft';
import { parseScenarioBundle, scenarioFileName, serializeScenarioBundle } from './scenarioIO';
import type { ScenarioBundle } from './scenarioIO';

const SESSION_KEY = 'ew-tactical-scenario';

/** The scenario loaded from a file earlier in this browser session, or null. A stored file that no longer validates is dropped. */
export function loadSessionScenario(catalogue: Pick<GameData, 'threats' | 'sensors' | 'vegetation'>): ScenarioBundle | null {
  try {
    const text = window.sessionStorage.getItem(SESSION_KEY);
    if (text === null) return null;
    return parseScenarioBundle(text, catalogue);
  } catch {
    try {
      window.sessionStorage.removeItem(SESSION_KEY);
    } catch {
      // storage unavailable: nothing to clean up
    }
    return null;
  }
}

/** Forgets the scenario loaded from a file, so the next start plays what the address asks for. */
export function clearSessionScenario(): void {
  try {
    window.sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // storage unavailable: there was nothing stored
  }
}

const VOICE: TransmitBehaviorSettings = { kind: 'intervals', onMinS: 2, onMaxS: 10, offMinS: 20, offMaxS: 120, startsOn: false };
const SNAP_RULES: readonly EmitterSnapRule[] = ['none', 'land', 'denseForest', 'masked'];

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className !== '') element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

/** Number from a text box, or undefined when it is empty. NaN for text that is not a number. */
export function optionalNumber(text: string): number | undefined {
  const trimmed = text.trim();
  return trimmed === '' ? undefined : Number(trimmed);
}

/** Next free id with a prefix: E7 after E1..E6, C-N1 for clutter. */
export function nextId(existing: readonly string[], prefix: string): string {
  let number = 1;
  while (existing.includes(`${prefix}${number}`)) number += 1;
  return `${prefix}${number}`;
}

export function addSandbox(
  context: AppContext,
  runtime: MissionRuntime,
  draft: ScenarioDraft,
  mainElement: HTMLElement,
): { readonly enabled: boolean; onChanged(listener: () => void): void } {
  const { state, data } = context;
  let enabled = false;
  const changeListeners: Array<() => void> = [];
  /** 'E:<id>' or 'C:<id>' */
  let selected: string | null = null;
  let moveArmed = false;

  // --- top-bar toggle ---------------------------------------------------------------
  const toggle = make('button', 'btn top-bar-link', 'Sandbox');
  toggle.type = 'button';
  toggle.id = 'sandbox-toggle';
  toggle.addEventListener('click', () => {
    const items = mainElement.querySelector<HTMLElement>('#top-bar-menu-items');
    if (items !== null) items.hidden = true;
    mainElement.querySelector('#top-bar-menu')?.setAttribute('aria-expanded', 'false');
  });
  mainElement.querySelector('#top-bar-menu-items')?.append(toggle);

  // --- sidebar section ---------------------------------------------------------------
  const section = context.sidebar.addSection('sandbox', 'Sandbox: scenario editor', 'plan');
  section.setVisible(false);
  const truth = section.addCheckbox({
    id: 'sandbox-truth',
    label: 'Show ground truth',
    checked: false,
    onChange: (value) => state.setGroundTruthEnabled(value),
  });
  const picker = make('select', 'control-input');
  picker.id = 'sandbox-picker';
  section.addElement(picker);
  const form = make('div', 'sandbox-form');
  form.id = 'sandbox-form';
  section.addElement(form);
  const actions = make('div', 'sandbox-actions');
  section.addElement(actions);
  const message = section.addNote('');
  message.id = 'sandbox-message';
  const fileInput = make('input', '');
  fileInput.type = 'file';
  fileInput.accept = '.json,application/json';
  fileInput.hidden = true;
  fileInput.id = 'sandbox-file';
  section.addElement(fileInput);

  // --- clutter markers (ground truth) -------------------------------------------------
  const clutterLayer = new Container();
  clutterLayer.label = 'sandbox-clutter';
  clutterLayer.eventMode = 'none';
  const clutterGraphics = new Graphics();
  clutterLayer.addChild(clutterGraphics);
  const clutterLabels: Text[] = [];
  context.scene.overlays.addChild(clutterLayer);
  const drawClutter = (): void => {
    const show = enabled && state.groundTruthEnabled;
    clutterLayer.visible = show;
    if (!show) return;
    const metresPerPx = 1 / context.camera.scale;
    clutterGraphics.clear();
    draft.clutter.emitters.forEach((emitter, index) => {
      const half = 5 * metresPerPx;
      const color = emitter.side === 'friendly' ? 0x6fb8ff : 0xb9c0c8;
      clutterGraphics.rect(emitter.xM - half, emitter.yM - half, 2 * half, 2 * half).fill({ color, alpha: 0.85 }).stroke({
        width: (selected === `C:${emitter.id}` ? 2.5 : 1) * metresPerPx,
        color: selected === `C:${emitter.id}` ? 0xffffff : 0x05070a,
      });
      let text = clutterLabels[index];
      if (text === undefined) {
        text = new Text({ text: '', style: { fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 10, fill: 0xffffff, stroke: { color: 0x05070a, width: 3 } } });
        text.anchor.set(0, 0.5);
        clutterLabels[index] = text;
        clutterLayer.addChild(text);
      }
      text.visible = true;
      text.text = emitter.label;
      text.tint = color;
      text.position.set(emitter.xM + 9 * metresPerPx, emitter.yM);
      text.scale.set(metresPerPx);
    });
    for (let i = draft.clutter.emitters.length; i < clutterLabels.length; i += 1) clutterLabels[i].visible = false;
  };
  context.camera.onChange(drawClutter);
  state.on('groundTruthChanged', (value) => {
    truth.value = value;
    drawClutter();
  });

  // --- editing --------------------------------------------------------------------------
  const say = (text: string, isError = false): void => {
    message.textContent = text;
    message.classList.toggle('is-error', isError);
  };

  const applyEmitters = (emitters: readonly ScenarioEmitter[]): boolean => {
    try {
      draft.setEmitters(emitters);
      say('');
      return true;
    } catch (error) {
      say(error instanceof Error ? error.message : String(error), true);
      return false;
    }
  };
  const applyClutter = (emitters: readonly ClutterDefinition[]): boolean => {
    try {
      draft.setClutter(emitters);
      say('');
      drawClutter();
      return true;
    } catch (error) {
      say(error instanceof Error ? error.message : String(error), true);
      return false;
    }
  };
  // After every accepted edit the form is rebuilt from the draft, so the next edit starts from the current values.
  const replaceEmitter = (id: string, change: (emitter: ScenarioEmitter) => ScenarioEmitter): boolean => {
    const ok = applyEmitters(draft.scenario.emitters.map((emitter) => (emitter.id === id ? change(emitter) : emitter)));
    if (ok) renderForm();
    return ok;
  };
  const replaceClutter = (id: string, change: (emitter: ClutterDefinition) => ClutterDefinition): boolean => {
    const ok = applyClutter(draft.clutter.emitters.map((emitter) => (emitter.id === id ? change(emitter) : emitter)));
    if (ok) renderForm();
    return ok;
  };

  const row = (labelText: string, control: HTMLElement): void => {
    const wrap = make('label', 'sandbox-row');
    wrap.append(make('span', 'sandbox-row-label', labelText), control);
    form.append(wrap);
  };
  const textBox = (value: string, onChange: (value: string) => void, id?: string): HTMLInputElement => {
    const input = make('input', 'control-input');
    input.type = 'text';
    input.value = value;
    if (id !== undefined) input.id = id;
    input.addEventListener('change', () => onChange(input.value));
    return input;
  };
  const choice = (options: readonly string[], value: string, onChange: (value: string) => void, id?: string): HTMLSelectElement => {
    const select = make('select', 'control-input');
    if (id !== undefined) select.id = id;
    for (const option of options) {
      const element = make('option', '', option);
      element.value = option;
      select.append(element);
    }
    select.value = value;
    select.addEventListener('change', () => onChange(select.value));
    return select;
  };

  /** Editor of a transmit behaviour: default / continuous / intervals with their four numbers. */
  const behaviorRows = (
    current: TransmitBehaviorSettings | undefined,
    allowDefault: boolean,
    onChange: (behavior: TransmitBehaviorSettings | undefined) => void,
  ): void => {
    const kinds = allowDefault ? ['type default', 'continuous', 'intervals'] : ['continuous', 'intervals'];
    const kind = current === undefined ? 'type default' : current.kind;
    row('Schedule', choice(kinds, kind, (value) => onChange(value === 'type default' ? undefined : value === 'continuous' ? { kind: 'continuous' } : VOICE), 'sandbox-behavior'));
    if (current !== undefined && current.kind === 'intervals') {
      const numbers = `${current.onMinS}-${current.onMaxS} / ${current.offMinS}-${current.offMaxS}`;
      row('On s / off s', textBox(numbers, (value) => {
        const match = value.match(/^\s*([\d.]+)\s*-\s*([\d.]+)\s*\/\s*([\d.]+)\s*-\s*([\d.]+)\s*$/);
        if (match === null) {
          say('Schedule: write it as on-min - on-max / off-min - off-max, for example 2-10 / 20-120', true);
          return;
        }
        onChange({ kind: 'intervals', onMinS: Number(match[1]), onMaxS: Number(match[2]), offMinS: Number(match[3]), offMaxS: Number(match[4]), startsOn: current.startsOn });
      }, 'sandbox-intervals'));
    }
  };

  const renderForm = (): void => {
    form.replaceChildren();
    actions.replaceChildren();
    const button = (text: string, onClick: () => void, id: string, variant = ''): void => {
      const element = make('button', `btn ${variant}`.trim(), text);
      element.type = 'button';
      element.id = id;
      element.addEventListener('click', onClick);
      actions.append(element);
    };

    if (selected !== null && selected.startsWith('E:')) {
      const emitter = draft.scenario.emitters.find((candidate) => candidate.id === selected!.slice(2));
      if (emitter !== undefined) {
        const threat = data.threats.find((candidate) => candidate.id === emitter.threatId);
        const overrides = emitter.overrides ?? {};
        const withOverrides = (next: NonNullable<ScenarioEmitter['overrides']>): ScenarioEmitter => {
          const cleaned = Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined));
          const { overrides: _old, ...rest } = emitter;
          return Object.keys(cleaned).length === 0 ? rest : { ...rest, overrides: cleaned };
        };
        row('Type', choice(data.threats.map((candidate) => candidate.id), emitter.threatId, (value) =>
          replaceEmitter(emitter.id, () => {
            const { overrides: _old, freqMhz: _freq, ...rest } = emitter;
            return { ...rest, threatId: value, label: `${value} / ${emitter.id}` };
          }), 'sandbox-threat'));
        row('Label', textBox(emitter.label, (value) => replaceEmitter(emitter.id, (old) => ({ ...old, label: value })), 'sandbox-label'));
        row('x, y (m)', textBox(`${Math.round(emitter.xM)}, ${Math.round(emitter.yM)}`, (value) => {
          const parts = value.split(',').map((part) => Number(part.trim()));
          replaceEmitter(emitter.id, (old) => ({ ...old, xM: parts[0], yM: parts[1] }));
        }, 'sandbox-position'));
        row('Placement', choice(SNAP_RULES, emitter.snap, (value) => replaceEmitter(emitter.id, (old) => ({ ...old, snap: value as EmitterSnapRule })), 'sandbox-snap'));
        if (threat !== undefined && threat.hopping === null) {
          row(`Frequency MHz (${threat.freqMinMhz}-${threat.freqMaxMhz}, empty = drawn per mission)`, textBox(overrides.freqMhz === undefined ? '' : String(overrides.freqMhz), (value) =>
            replaceEmitter(emitter.id, () => withOverrides({ ...overrides, freqMhz: optionalNumber(value) })), 'sandbox-freq'));
        } else if (threat !== undefined && threat.hopping !== null) {
          row(`Hop channels (default ${threat.hopping.channels})`, textBox(overrides.hopChannels === undefined ? '' : String(overrides.hopChannels), (value) =>
            replaceEmitter(emitter.id, () => withOverrides({ ...overrides, hopChannels: optionalNumber(value) })), 'sandbox-hops'));
        }
        row(`Power dBm (default ${threat?.txPowerDbm ?? '?'})`, textBox(overrides.txPowerDbm === undefined ? '' : String(overrides.txPowerDbm), (value) =>
          replaceEmitter(emitter.id, () => withOverrides({ ...overrides, txPowerDbm: optionalNumber(value) })), 'sandbox-power'));
        behaviorRows(overrides.behavior, true, (behavior) => replaceEmitter(emitter.id, () => withOverrides({ ...overrides, behavior })));
      }
    } else if (selected !== null && selected.startsWith('C:')) {
      const emitter = draft.clutter.emitters.find((candidate) => candidate.id === selected!.slice(2));
      if (emitter !== undefined) {
        row('Label', textBox(emitter.label, (value) => replaceClutter(emitter.id, (old) => ({ ...old, label: value }))));
        row('Side', choice(['neutral', 'friendly'], emitter.side, (value) => replaceClutter(emitter.id, (old) => ({ ...old, side: value as ClutterDefinition['side'] }))));
        row('Signal type', textBox(emitter.signalType, (value) => replaceClutter(emitter.id, (old) => ({ ...old, signalType: value }))));
        row('x, y (m)', textBox(`${Math.round(emitter.xM)}, ${Math.round(emitter.yM)}`, (value) => {
          const parts = value.split(',').map((part) => Number(part.trim()));
          replaceClutter(emitter.id, (old) => ({ ...old, xM: parts[0], yM: parts[1] }));
        }, 'sandbox-position'));
        row('Frequency MHz', textBox(String(emitter.freqMhz), (value) => replaceClutter(emitter.id, (old) => ({ ...old, freqMhz: Number(value) })), 'sandbox-freq'));
        row('Bandwidth kHz', textBox(String(emitter.bandwidthHz / 1000), (value) => replaceClutter(emitter.id, (old) => ({ ...old, bandwidthHz: Number(value) * 1000 }))));
        row('Power dBm', textBox(String(emitter.txPowerDbm), (value) => replaceClutter(emitter.id, (old) => ({ ...old, txPowerDbm: Number(value) })), 'sandbox-power'));
        row('Antenna height m', textBox(String(emitter.antennaHeightM), (value) => replaceClutter(emitter.id, (old) => ({ ...old, antennaHeightM: Number(value) }))));
        behaviorRows(emitter.behavior, false, (behavior) => replaceClutter(emitter.id, (old) => ({ ...old, behavior: behavior ?? { kind: 'continuous' } })));
      }
    }

    if (selected !== null) {
      button(moveArmed ? 'Click the map…' : 'Move (click map)', () => {
        moveArmed = !moveArmed;
        renderForm();
      }, 'sandbox-move', moveArmed ? 'btn-primary' : '');
      button('Delete', () => {
        const id = selected!.slice(2);
        const ok = selected!.startsWith('E:')
          ? applyEmitters(draft.scenario.emitters.filter((emitter) => emitter.id !== id))
          : applyClutter(draft.clutter.emitters.filter((emitter) => emitter.id !== id));
        if (ok) selected = null;
        renderAll();
      }, 'sandbox-delete', 'btn-danger');
    }
    button('Add enemy emitter', () => {
      const id = nextId(draft.scenario.emitters.map((emitter) => emitter.id), 'E');
      const threat = data.threats[0];
      const objective = runtime.settings.operation?.objective;
      const added: ScenarioEmitter = { id, threatId: threat.id, label: `${threat.id} / ${id}`, xM: objective?.xM ?? 7680, yM: objective?.yM ?? 7680, snap: 'land' };
      if (applyEmitters([...draft.scenario.emitters, added])) selected = `E:${id}`;
      renderAll();
    }, 'sandbox-add-enemy');
    button('Add clutter emitter', () => {
      const id = nextId(draft.clutter.emitters.map((emitter) => emitter.id), 'C-N');
      const added: ClutterDefinition = {
        id, label: `Carrier ${id}`, side: 'neutral', signalType: 'fixed carrier', freqMhz: 150, bandwidthHz: 25_000, txPowerDbm: 37,
        antennaGainDbi: 0, antennaHeightM: 10, xM: 7680, yM: 12_000, behavior: { kind: 'continuous' },
      };
      if (applyClutter([...draft.clutter.emitters, added])) selected = `C:${id}`;
      renderAll();
    }, 'sandbox-add-clutter');
    button('Save scenario…', () => {
      const blob = new Blob([serializeScenarioBundle(draft.bundle)], { type: 'application/json' });
      const link = make('a', '');
      link.href = URL.createObjectURL(blob);
      link.download = scenarioFileName(draft.scenario);
      link.click();
      URL.revokeObjectURL(link.href);
      say(`Saved as ${link.download}.`);
    }, 'sandbox-save', 'btn-primary');
    button('Load scenario…', () => fileInput.click(), 'sandbox-load');
    button('Reset to the shipped scenario', () => {
      window.sessionStorage.removeItem(SESSION_KEY);
      window.location.reload();
    }, 'sandbox-reset');
  };

  const renderPicker = (): void => {
    picker.replaceChildren();
    const none = make('option', '', 'Select an emitter to edit…');
    none.value = '';
    picker.append(none);
    for (const emitter of draft.scenario.emitters) {
      const option = make('option', '', `${emitter.id} · ${emitter.label}`);
      option.value = `E:${emitter.id}`;
      picker.append(option);
    }
    for (const emitter of draft.clutter.emitters) {
      const option = make('option', '', `${emitter.id} · ${emitter.label} (${emitter.side})`);
      option.value = `C:${emitter.id}`;
      picker.append(option);
    }
    picker.value = selected ?? '';
  };
  const renderAll = (): void => {
    renderPicker();
    renderForm();
    drawClutter();
  };
  picker.addEventListener('change', () => {
    selected = picker.value === '' ? null : picker.value;
    moveArmed = false;
    renderAll();
  });

  // A map click moves the selected emitter when a move is armed.
  context.camera.onClick((event) => {
    if (!enabled || !moveArmed || selected === null || !event.insideMap) return;
    moveArmed = false;
    const id = selected.slice(2);
    if (selected.startsWith('E:')) replaceEmitter(id, (old) => ({ ...old, xM: Math.round(event.xM), yM: Math.round(event.yM) }));
    else replaceClutter(id, (old) => ({ ...old, xM: Math.round(event.xM), yM: Math.round(event.yM) }));
    renderAll();
  });

  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (file === undefined) return;
    file.text().then((text) => {
      try {
        parseScenarioBundle(text, data); // validate before it replaces anything
        window.sessionStorage.setItem(SESSION_KEY, text);
        window.location.reload();
      } catch (error) {
        say(error instanceof Error ? error.message : String(error), true);
      }
    }, () => say('The file could not be read.', true));
  });

  // --- switching the sandbox on and off ---------------------------------------------------
  const apply = (): void => {
    const planning = runtime.state.phase === 'plan' || runtime.state.phase === 'brief';
    if (!planning && enabled) enabled = false;
    toggle.disabled = !planning;
    toggle.classList.toggle('is-active', enabled);
    toggle.title = planning ? 'Edit the scenario and see the ground truth' : 'The sandbox is available while planning';
    section.setVisible(enabled);
    // In the sandbox emitters also show as soon as a sensor's Pd passes 0.5, as in the first prototype.
    state.setAutoDetectEnabled(enabled);
    if (!enabled && runtime.state.phase !== 'debrief') state.setGroundTruthEnabled(false);
    if (!enabled) moveArmed = false;
    // The switch sits in the menu: show on the menu button that the sandbox is on.
    mainElement.querySelector('#top-bar-menu')?.classList.toggle('is-active', enabled);
    renderAll();
    for (const listener of changeListeners) listener();
  };
  toggle.addEventListener('click', () => {
    enabled = !enabled;
    apply();
  });
  runtime.state.on('phaseChanged', apply);
  draft.onChange(() => {
    renderPicker();
    drawClutter();
  });
  apply();

  context.addDebugProbe('sandbox', () => ({
    enabled,
    selected,
    emitters: draft.scenario.emitters,
    clutter: draft.clutter.emitters,
    message: message.textContent,
    session: (() => {
      try {
        return window.sessionStorage.getItem(SESSION_KEY) !== null;
      } catch {
        return false;
      }
    })(),
    serialize: () => serializeScenarioBundle(draft.bundle),
  }));
  return {
    get enabled(): boolean {
      return enabled;
    },
    onChanged(listener: () => void): void {
      changeListeners.push(listener);
    },
  };
}
