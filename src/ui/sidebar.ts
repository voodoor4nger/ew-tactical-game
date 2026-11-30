/**
 * Sidebar: a title block followed by small, independent sections. Each section
 * offers helpers for the common controls so every panel looks the same and new
 * sections stay a few lines long:
 *
 *   const section = sidebar.addSection('overlays', 'Overlays');
 *   const viewshed = section.addCheckbox({ label: 'Viewshed', checked: false, onChange: (on) => ... });
 *   section.addNumber({ label: 'Target height', value: 2, minValue: 0, maxValue: 200, step: 1, unit: 'm', onChange });
 *
 * Programmatic writes to a control (`control.value = x`) never call `onChange`;
 * only user input does.
 */

let nextControlId = 0;

function uniqueId(prefix: string): string {
  nextControlId += 1;
  return `${prefix}-${nextControlId}`;
}

function create<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---------------------------------------------------------------------------
// Control handles
// ---------------------------------------------------------------------------

/** Handle of a value control. Reading/writing `value` does not fire `onChange`. */
export interface Control<T> {
  /** The row element of the control inside the section body. */
  readonly element: HTMLElement;
  value: T;
  setDisabled(disabled: boolean): void;
}

export interface SelectControl<T extends string> extends Control<T> {
  /** Replaces the option list. Keeps the current value when it is still present, else selects the first option. */
  setOptions(options: readonly ChoiceOption<T>[]): void;
}

export interface ButtonControl {
  readonly element: HTMLButtonElement;
  setLabel(label: string): void;
  setDisabled(disabled: boolean): void;
}

export interface ChoiceOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  /** Tooltip. */
  readonly title?: string;
  /** Radio groups only: the option is shown but cannot be chosen. */
  readonly disabled?: boolean;
}

interface BaseOptions {
  /** DOM id for the input element (useful for tests). Generated when omitted. */
  id?: string;
  /** Tooltip for the whole row. */
  title?: string;
}

export interface CheckboxOptions extends BaseOptions {
  label: string;
  checked: boolean;
  onChange?: (checked: boolean) => void;
}

export interface SelectOptions<T extends string> extends BaseOptions {
  label: string;
  options: readonly ChoiceOption<T>[];
  value: T;
  onChange?: (value: T) => void;
}

export interface NumberOptions extends BaseOptions {
  label: string;
  value: number;
  minValue?: number;
  maxValue?: number;
  step?: number;
  /** Unit suffix shown after the input, for example 'm' or 'MHz'. */
  unit?: string;
  /** Called with a finite value clamped to [minValue, maxValue] when the user commits an edit. */
  onChange?: (value: number) => void;
}

export interface TextOptions extends BaseOptions {
  label: string;
  value: string;
  placeholder?: string;
  /** Called when the user commits an edit (blur or Enter). */
  onChange?: (value: string) => void;
  /** Called when the user presses Enter in the box. */
  onEnter?: (value: string) => void;
}

export interface ButtonOptions extends BaseOptions {
  label: string;
  /** 'primary' = accent colour, 'danger' = destructive action. Default 'default'. */
  variant?: 'default' | 'primary' | 'danger';
  onClick: () => void;
}

export interface RadioGroupOptions<T extends string> extends BaseOptions {
  /** Optional caption above the options. */
  label?: string;
  options: readonly ChoiceOption<T>[];
  value: T;
  onChange?: (value: T) => void;
}

// ---------------------------------------------------------------------------
// Section
// ---------------------------------------------------------------------------

export class SidebarSection {
  /** The <section> element. */
  readonly element: HTMLElement;
  /** Container for the controls; append custom DOM here for anything the helpers do not cover. */
  readonly body: HTMLElement;
  private readonly titleElement: HTMLElement;

  constructor(
    readonly id: string,
    title: string,
  ) {
    this.element = create('section', 'sidebar-section');
    this.element.dataset.section = id;
    this.titleElement = create('h2', 'sidebar-section-title', title);
    this.body = create('div', 'sidebar-section-body');
    this.element.append(this.titleElement, this.body);
  }

  setTitle(title: string): void {
    this.titleElement.textContent = title;
  }

  setVisible(visible: boolean): void {
    this.element.hidden = !visible;
  }

  /** Removes every control and custom element from the section body. */
  clear(): void {
    this.body.replaceChildren();
  }

  /** Appends a custom element to the section body and returns it. */
  addElement<E extends HTMLElement>(child: E): E {
    this.body.append(child);
    return child;
  }

  /** Small muted paragraph (hints, empty-state text). */
  addNote(text: string): HTMLParagraphElement {
    return this.addElement(create('p', 'control-note', text));
  }

  addCheckbox(options: CheckboxOptions): Control<boolean> {
    const row = create('label', 'control control-check');
    const input = create('input');
    input.type = 'checkbox';
    input.id = options.id ?? uniqueId('check');
    input.checked = options.checked;
    row.append(input, create('span', 'control-check-label', options.label));
    if (options.title) row.title = options.title;
    input.addEventListener('change', () => options.onChange?.(input.checked));
    this.body.append(row);
    return {
      element: row,
      get value(): boolean {
        return input.checked;
      },
      set value(checked: boolean) {
        input.checked = checked;
      },
      setDisabled(disabled: boolean): void {
        input.disabled = disabled;
        row.classList.toggle('is-disabled', disabled);
      },
    };
  }

  addSelect<T extends string>(options: SelectOptions<T>): SelectControl<T> {
    const select = create('select', 'control-input');
    select.id = options.id ?? uniqueId('select');
    const row = this.labelledRow(options.label, select, options.title);

    const fill = (choices: readonly ChoiceOption<T>[], selected: string): void => {
      select.replaceChildren(
        ...choices.map((choice) => {
          const option = create('option', undefined, choice.label);
          option.value = choice.value;
          if (choice.title) option.title = choice.title;
          return option;
        }),
      );
      if (choices.some((choice) => choice.value === selected)) select.value = selected;
      else if (choices.length > 0) select.value = choices[0].value;
    };
    fill(options.options, options.value);
    select.addEventListener('change', () => options.onChange?.(select.value as T));

    return {
      element: row,
      get value(): T {
        return select.value as T;
      },
      set value(value: T) {
        select.value = value;
      },
      setDisabled(disabled: boolean): void {
        select.disabled = disabled;
      },
      setOptions(choices: readonly ChoiceOption<T>[]): void {
        fill(choices, select.value);
      },
    };
  }

  addNumber(options: NumberOptions): Control<number> {
    const input = create('input', 'control-input control-number');
    input.type = 'number';
    input.id = options.id ?? uniqueId('number');
    if (options.minValue !== undefined) input.min = String(options.minValue);
    if (options.maxValue !== undefined) input.max = String(options.maxValue);
    if (options.step !== undefined) input.step = String(options.step);
    input.value = String(options.value);
    let committedValue = options.value;

    const field = create('span', 'control-field');
    field.append(input);
    if (options.unit) field.append(create('span', 'control-unit', options.unit));
    const row = this.labelledRow(options.label, field, options.title, input.id);

    input.addEventListener('change', () => {
      let value = Number(input.value);
      if (input.value.trim() === '' || !Number.isFinite(value)) {
        // Not a number: put the last good value back.
        input.value = String(committedValue);
        return;
      }
      if (options.minValue !== undefined && value < options.minValue) value = options.minValue;
      if (options.maxValue !== undefined && value > options.maxValue) value = options.maxValue;
      input.value = String(value);
      if (value === committedValue) return;
      committedValue = value;
      options.onChange?.(value);
    });

    return {
      element: row,
      get value(): number {
        return committedValue;
      },
      set value(value: number) {
        committedValue = value;
        input.value = String(value);
      },
      setDisabled(disabled: boolean): void {
        input.disabled = disabled;
      },
    };
  }

  addText(options: TextOptions): Control<string> {
    const input = create('input', 'control-input');
    input.type = 'text';
    input.id = options.id ?? uniqueId('text');
    input.value = options.value;
    input.spellcheck = false;
    input.autocomplete = 'off';
    if (options.placeholder) input.placeholder = options.placeholder;
    const row = this.labelledRow(options.label, input, options.title);
    input.addEventListener('change', () => options.onChange?.(input.value));
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') options.onEnter?.(input.value);
    });
    return {
      element: row,
      get value(): string {
        return input.value;
      },
      set value(value: string) {
        input.value = value;
      },
      setDisabled(disabled: boolean): void {
        input.disabled = disabled;
      },
    };
  }

  addButton(options: ButtonOptions): ButtonControl {
    const button = create('button', 'btn', options.label);
    button.type = 'button';
    button.id = options.id ?? uniqueId('button');
    if (options.variant && options.variant !== 'default') button.classList.add(`btn-${options.variant}`);
    if (options.title) button.title = options.title;
    button.addEventListener('click', () => options.onClick());
    this.body.append(button);
    return {
      element: button,
      setLabel(label: string): void {
        button.textContent = label;
      },
      setDisabled(disabled: boolean): void {
        button.disabled = disabled;
      },
    };
  }

  addRadioGroup<T extends string>(options: RadioGroupOptions<T>): Control<T> {
    const group = create('fieldset', 'control control-radio-group');
    const groupName = options.id ?? uniqueId('radio');
    group.id = groupName;
    if (options.title) group.title = options.title;
    if (options.label) group.append(create('legend', 'control-label', options.label));

    const inputs = options.options.map((choice) => {
      const row = create('label', 'control-check');
      const input = create('input');
      input.type = 'radio';
      input.name = groupName;
      input.value = choice.value;
      input.checked = choice.value === options.value;
      if (choice.disabled) {
        input.disabled = true;
        row.classList.add('is-disabled');
      }
      if (choice.title) row.title = choice.title;
      input.addEventListener('change', () => {
        if (input.checked) options.onChange?.(choice.value);
      });
      row.append(input, create('span', 'control-check-label', choice.label));
      group.append(row);
      return input;
    });
    this.body.append(group);

    return {
      element: group,
      get value(): T {
        const selected = inputs.find((input) => input.checked);
        return (selected ? selected.value : options.value) as T;
      },
      set value(value: T) {
        for (const input of inputs) input.checked = input.value === value;
      },
      setDisabled(disabled: boolean): void {
        inputs.forEach((input, index) => {
          input.disabled = disabled || options.options[index].disabled === true;
        });
      },
    };
  }

  /** Row with a caption on the left and the field on the right. */
  private labelledRow(label: string, field: HTMLElement, title?: string, forId?: string): HTMLElement {
    const row = create('div', 'control control-labelled');
    const caption = create('label', 'control-label', label);
    caption.htmlFor = forId ?? field.id;
    if (title) row.title = title;
    row.append(caption, field);
    this.body.append(row);
    return row;
  }
}

// ---------------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------------

export class Sidebar {
  private readonly header: HTMLElement;
  private readonly titleElement: HTMLElement;
  private readonly subtitleElement: HTMLElement;
  private readonly sectionsElement: HTMLElement;
  private readonly sections = new Map<string, SidebarSection>();

  /** @param element  the #sidebar container; its previous content is replaced */
  constructor(readonly element: HTMLElement) {
    this.header = document.createElement('header');
    this.header.className = 'sidebar-header';
    this.titleElement = document.createElement('h1');
    this.titleElement.className = 'sidebar-title';
    this.subtitleElement = document.createElement('p');
    this.subtitleElement.className = 'sidebar-subtitle';
    this.header.append(this.titleElement, this.subtitleElement);
    this.sectionsElement = document.createElement('div');
    this.sectionsElement.className = 'sidebar-sections';
    element.replaceChildren(this.header, this.sectionsElement);
  }

  setTitle(title: string, subtitle = ''): void {
    this.titleElement.textContent = title;
    this.subtitleElement.textContent = subtitle;
    this.subtitleElement.hidden = subtitle === '';
  }

  /**
   * Appends a new section and returns it. Sections appear in the order they are
   * added unless `before` names an existing section id to insert in front of.
   * Throws when the id is already in use.
   */
  addSection(id: string, title: string, before?: string): SidebarSection {
    if (this.sections.has(id)) throw new Error(`Sidebar: section "${id}" already exists`);
    const section = new SidebarSection(id, title);
    this.sections.set(id, section);
    const anchor = before === undefined ? undefined : this.sections.get(before);
    if (anchor) this.sectionsElement.insertBefore(section.element, anchor.element);
    else this.sectionsElement.append(section.element);
    return section;
  }

  /**
   * Puts the sections in the given order, top to bottom. Sections that are not
   * named keep their relative order after the named ones; unknown ids are skipped.
   */
  orderSections(ids: readonly string[]): void {
    const named = ids.map((id) => this.sections.get(id)).filter((section): section is SidebarSection => section !== undefined);
    const rest = [...this.sections.values()].filter((section) => !named.includes(section));
    this.sectionsElement.append(...[...named, ...rest].map((section) => section.element));
  }

  getSection(id: string): SidebarSection | undefined {
    return this.sections.get(id);
  }

  removeSection(id: string): void {
    const section = this.sections.get(id);
    if (!section) return;
    section.element.remove();
    this.sections.delete(id);
  }
}
