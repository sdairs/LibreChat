import {
  Key,
  Text,
  Container,
  matchesKey,
  SelectList,
  fuzzyFilter,
  SettingsList,
  decodeKittyPrintable,
} from '@earendil-works/pi-tui';

import type {
  Component,
  SelectItem,
  SettingItem,
  SelectListTheme,
  SettingsListTheme,
} from '@earendil-works/pi-tui';

import { cyan, gray, dim } from './ansi.js';

const MAX_VISIBLE = 10;
const LOAD_MORE = '__librecode_load_more__';

const printableChar = (data: string): string | null => {
  const decoded = decodeKittyPrintable(data);
  if (decoded) {
    return decoded;
  }
  if (data.length === 1 && data >= ' ' && data !== '\u007f') {
    return data;
  }
  return null;
};

const ESC = '';
const DEL = 0x7f;
const FIRST_PRINTABLE = 0x20;

const isCsiFinal = (code: number): boolean => code >= 0x40 && code <= 0x7e;

/** Advances past an escape sequence starting at `start` (the ESC byte). */
const skipEscape = (data: string, start: number): number => {
  let i = start + 1;
  if (data[i] !== '[') {
    return i + 1;
  }
  i += 1;
  while (i < data.length && !isCsiFinal(data.charCodeAt(i))) {
    i += 1;
  }
  return i + 1;
};

/**
 * Extracts the printable text from a raw input chunk so multi-character pastes
 * (API keys, secrets) survive. Bracketed-paste markers (`\x1b[200~`/`\x1b[201~`)
 * and any other escape sequences or control bytes are dropped; kitty-encoded
 * single keypresses decode as before. Returns the empty string when nothing
 * printable remains.
 */
const printableChunk = (data: string): string => {
  const decoded = decodeKittyPrintable(data);
  if (decoded) {
    return decoded;
  }
  let result = '';
  let i = 0;
  while (i < data.length) {
    if (data[i] === ESC) {
      i = skipEscape(data, i);
      continue;
    }
    const code = data.charCodeAt(i);
    if (code >= FIRST_PRINTABLE && code !== DEL) {
      result += data[i];
    }
    i += 1;
  }
  return result;
};

export interface PickerItem<T> {
  value: string;
  label: string;
  description?: string;
  data: T;
}

/**
 * A modal picker: a query header over a type-to-fuzzy-filter {@link SelectList}.
 * Swapped into the editor container (`showSelector` pattern). Arrow/Enter/Escape
 * drive the list; printable keys build the query. Supports an optional
 * "load more" sentinel row for cursor-paginated sources.
 */
export class Picker<T> extends Container implements Component {
  private query = '';
  private list: SelectList;
  private loadMoreLabel: string | null = null;

  onSubmit?: (item: PickerItem<T>) => void;
  onCancel?: () => void;
  onLoadMore?: () => void;

  constructor(
    private title: string,
    private items: PickerItem<T>[],
    private readonly theme: SelectListTheme,
  ) {
    super();
    this.list = new SelectList([], MAX_VISIBLE, theme);
    this.rebuild();
  }

  setItems(items: PickerItem<T>[], loadMoreLabel: string | null = null): void {
    this.items = items;
    this.loadMoreLabel = loadMoreLabel;
    this.rebuild();
  }

  setTitle(title: string): void {
    this.title = title;
    this.rebuild();
  }

  private rebuild(): void {
    const filtered = this.query
      ? fuzzyFilter(this.items, this.query, (item) => `${item.label} ${item.description ?? ''}`)
      : this.items;

    const selectItems: SelectItem[] = filtered.map((item) => ({
      value: item.value,
      label: item.label,
      description: item.description,
    }));
    if (this.loadMoreLabel) {
      selectItems.push({ value: LOAD_MORE, label: this.loadMoreLabel });
    }

    this.list = new SelectList(selectItems, MAX_VISIBLE, this.theme, {
      minPrimaryColumnWidth: 20,
      maxPrimaryColumnWidth: 40,
    });
    this.list.onSelect = (selected) => {
      if (selected.value === LOAD_MORE) {
        this.onLoadMore?.();
        return;
      }
      const item = this.items.find((candidate) => candidate.value === selected.value);
      if (item) {
        this.onSubmit?.(item);
      }
    };
    this.list.onCancel = () => this.onCancel?.();

    this.clear();
    const heading = `${cyan(this.title)} ${gray('(type to filter · Enter select · Esc cancel)')}`;
    this.addChild(new Text(heading, 1, 0));
    this.addChild(new Text(`${gray('search:')} ${this.query}${dim('▎')}`, 1, 0));
    this.addChild(this.list);
  }

  handleInput(data: string): void {
    if (
      matchesKey(data, Key.up) ||
      matchesKey(data, Key.down) ||
      matchesKey(data, Key.enter) ||
      matchesKey(data, Key.escape)
    ) {
      this.list.handleInput(data);
      return;
    }
    if (matchesKey(data, Key.backspace)) {
      if (this.query.length > 0) {
        this.query = this.query.slice(0, -1);
        this.rebuild();
      }
      return;
    }
    const chunk = printableChunk(data);
    if (chunk) {
      this.query += chunk;
      this.rebuild();
    }
  }
}

const TOGGLE_ON = 'on';
const TOGGLE_OFF = 'off';
const TOGGLE_NA = 'unavailable';
const MAX_TOGGLES_VISIBLE = 12;

/** One row in a {@link TogglePicker}. Unavailable rows cannot be cycled. */
export interface ToggleRow {
  id: string;
  label: string;
  description?: string;
  enabled: boolean;
  available: boolean;
  unavailableReason?: string;
}

/**
 * A modal multi-toggle picker over a {@link SettingsList}. Space/Enter cycles an
 * available row on/off (reported live via {@link onToggle}); unavailable rows
 * show `unavailable` and their reason. Esc closes.
 */
export class TogglePicker extends Container implements Component {
  private readonly list: SettingsList;

  onToggle?: (id: string, enabled: boolean) => void;
  onClose?: () => void;

  constructor(title: string, rows: ToggleRow[], theme: SettingsListTheme) {
    super();
    const items: SettingItem[] = rows.map((row) => {
      if (!row.available) {
        const reason = row.unavailableReason ? ` — ${row.unavailableReason}` : '';
        return {
          id: row.id,
          label: row.label,
          description: `${row.description ?? ''}${reason}`.trim(),
          currentValue: TOGGLE_NA,
        };
      }
      return {
        id: row.id,
        label: row.label,
        description: row.description,
        currentValue: row.enabled ? TOGGLE_ON : TOGGLE_OFF,
        values: [TOGGLE_OFF, TOGGLE_ON],
      };
    });

    this.list = new SettingsList(
      items,
      MAX_TOGGLES_VISIBLE,
      theme,
      (id, newValue) => this.onToggle?.(id, newValue === TOGGLE_ON),
      () => this.onClose?.(),
    );

    const heading = `${cyan(title)} ${gray('(Space/Enter toggle · Esc done)')}`;
    this.addChild(new Text(heading, 1, 0));
    this.addChild(this.list);
  }

  handleInput(data: string): void {
    this.list.handleInput(data);
  }
}

/** A modal y/N confirmation. `y` confirms; `n`, Esc, or Enter (default No) cancel. */
export class ConfirmPrompt extends Container implements Component {
  onConfirm?: () => void;
  onCancel?: () => void;

  constructor(
    private readonly message: string,
    private readonly options: { danger?: boolean } = {},
  ) {
    super();
    const color = this.options.danger ? gray : cyan;
    this.addChild(new Text(color(this.message), 1, 0));
    this.addChild(new Text(gray('(y = confirm · n/Esc = cancel)'), 1, 0));
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter)) {
      this.onCancel?.();
      return;
    }
    const char = printableChar(data);
    if (char === 'y' || char === 'Y') {
      this.onConfirm?.();
      return;
    }
    if (char === 'n' || char === 'N') {
      this.onCancel?.();
    }
  }
}

/** The pi-tui `Editor` surface {@link MultilineInput} drives, without dragging in TUI types. */
export interface FocusableEditor extends Component {
  focused: boolean;
  setText(text: string): void;
  getText(): string;
  handleInput(data: string): void;
  onSubmit?: (text: string) => void;
}

/**
 * A modal multiline text field wrapping a pi-tui `Editor` (shift+Enter / Ctrl+J
 * inserts a newline, Enter submits). Esc cancels before the editor sees it, so
 * the editor's own key handling is otherwise untouched. Used for agent
 * instructions and conversation starters.
 */
export class MultilineInput extends Container implements Component {
  onSubmit?: (value: string) => void;
  onCancel?: () => void;

  constructor(
    label: string,
    private readonly editor: FocusableEditor,
    options: { hint?: string; initial?: string } = {},
  ) {
    super();
    this.editor.focused = true;
    if (options.initial) {
      this.editor.setText(options.initial);
    }
    this.editor.onSubmit = (text) => this.onSubmit?.(text);
    this.addChild(new Text(cyan(label), 1, 0));
    this.addChild(
      new Text(gray(options.hint ?? 'shift+Enter newline · Enter submit · Esc cancel'), 1, 0),
    );
    this.addChild(this.editor);
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.onCancel?.();
      return;
    }
    this.editor.handleInput(data);
  }
}

/** A single-line modal text prompt, optionally masked (user-provided keys) or prefilled. */
export class PromptInput extends Container implements Component {
  private value = '';

  onSubmit?: (value: string) => void;
  onCancel?: () => void;

  constructor(
    private readonly label: string,
    private readonly options: { mask?: boolean; hint?: string; initial?: string } = {},
  ) {
    super();
    this.value = options.initial ?? '';
    this.rebuild();
  }

  private rebuild(): void {
    this.clear();
    this.addChild(new Text(cyan(this.label), 1, 0));
    if (this.options.hint) {
      this.addChild(new Text(gray(this.options.hint), 1, 0));
    }
    const shown = this.options.mask ? '*'.repeat(this.value.length) : this.value;
    this.addChild(new Text(`${gray('>')} ${shown}${dim('▎')}`, 1, 0));
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.enter)) {
      this.onSubmit?.(this.value);
      return;
    }
    if (matchesKey(data, Key.escape)) {
      this.onCancel?.();
      return;
    }
    if (matchesKey(data, Key.backspace)) {
      if (this.value.length > 0) {
        this.value = this.value.slice(0, -1);
        this.rebuild();
      }
      return;
    }
    const chunk = printableChunk(data);
    if (chunk) {
      this.value += chunk;
      this.rebuild();
    }
  }
}
