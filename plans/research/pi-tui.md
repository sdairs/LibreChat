# Research: @earendil-works/pi-tui (for LibreCode M2)

Researched 2026-07-22 against real sources, not READMEs alone: npm registry metadata, the
`earendil-works/pi` repo checked out at commit `20be4b18d4c57487f8993d2762bace129f0cf7c6`
(the exact `gitHead` of the published 0.81.1 tarball), plus a live `npm install` +
import smoke test on this machine. File references below are repo paths at that commit;
`packages/tui/src/*` compiles 1:1 into the published `dist/`.

## 1. Pin, footprint, compatibility

- **Package**: `@earendil-works/pi-tui` — **pin `0.81.1`** (dist-tag `latest`, published 2026-07-21).
  There is also a `legacy-node20` dist-tag at 0.74.2; ignore it.
- **Engines**: `node >=22.19.0`. Repo Node is v24.16.0 — fine. Verified: `npm install @earendil-works/pi-tui@0.81.1` with plain npm installs **3 packages total** and both `import()` and `require()` of the package work (Node's require-ESM interop; the package is **ESM-only**: `"type": "module"`, `main: dist/index.js`, no `exports` map, no CJS build).
- **Runtime deps (exact-pinned by upstream)**: `marked@18.0.5`, `get-east-asian-width@1.6.0`. Nothing else. `chalk` is only a devDep as of 0.81.x — theme styling is plain `(text: string) => string` functions, so we choose our own color lib (chalk/picocolors) as a direct dep of `packages/librecode`.
- **No install scripts, no node-gyp.** Ships prebuilt native helpers inside the tarball (`native/darwin/prebuilds/*.node` for macOS modifier-key detection, `native/win32/prebuilds/*.node` for `ENABLE_VIRTUAL_TERMINAL_INPUT`); they are loaded best-effort via `createRequire` and every failure path is swallowed (`src/terminal.ts:339-366`, `src/native-modifiers.ts`). Non-darwin/win32 or unsupported arch: silently degrades (worst case: Shift+Tab indistinguishable from Tab on Windows).
- **Syntax highlighting is NOT included.** `MarkdownTheme.highlightCode?: (code, lang?) => string[]` is a hook; pi's coding agent fills it with `cli-highlight` (`packages/coding-agent/src/modes/interactive/theme/theme.ts:1246-1261`). We need our own highlighter dep (cli-highlight or shiki-with-ansi-theme).
- Release cadence is fast (11 releases in the last month) and changelog entries are mostly fixes; minor bumps have carried breaking changes before. Pin exactly, upgrade deliberately.

## 2. API cheat-sheet (real signatures, verified in `packages/tui/src`)

### Core: TUI + Container (`tui.ts`)

```ts
interface Component {
  render(width: number): string[];       // each line MUST NOT exceed width (TUI errors)
  handleInput?(data: string): void;      // raw terminal bytes incl. escape sequences, focused component only
  wantsKeyRelease?: boolean;             // opt into Kitty key-release events
  invalidate(): void;                    // drop cached render state (theme change / force)
}

class Container implements Component {
  children: Component[];
  addChild(c: Component): void; removeChild(c: Component): void; clear(): void;
}

class TUI extends Container {
  constructor(terminal: Terminal, showHardwareCursor?: boolean);
  start(): void;                          // raw mode, bracketed paste, Kitty protocol negotiation, resize hook
  stop(): void;                           // restore cooked mode, cursor, protocols; park cursor after content
  requestRender(force = false): void;     // debounced ~16ms; force=true does a full clear + redraw
  setFocus(component: Component | null): void;
  addInputListener(l: (data: string) => {consume?: boolean; data?: string} | undefined): () => void;
  showOverlay(component: Component, options?: OverlayOptions): OverlayHandle;
  hideOverlay(): void; hasOverlay(): boolean;
  onDebug?: () => void;                   // Shift+Ctrl+D hook
  queryTerminalBackgroundColor({timeoutMs}): Promise<RgbColor | undefined>;   // OSC 11
  onTerminalColorSchemeChange(l: (scheme: TerminalColorScheme) => void): () => void;
  setTerminalColorSchemeNotifications(enabled: boolean): void;                // CSI ?2031
  terminal: Terminal;                     // .setTitle(t), .setProgress(bool) = OSC 9;4 progress
}
```

- The render tree is just an ordered list of components, each rendering to lines; TUI diffs against the previous frame and repaints only changed lines, wrapped in CSI-2026 synchronized output. **No alt-screen anywhere** (zero occurrences of `1049` in the source) — history scrolls natively.
- `OverlayOptions`: `width/maxHeight` as number or `"50%"`, `minWidth`, `anchor` (9 positions), `offsetX/Y`, `row/col`, `margin`, `visible(termW,termH)`, `nonCapturing`. `OverlayHandle`: `hide() / setHidden(b) / isHidden() / focus() / unfocus({target}?) / isFocused()`.
- Lifecycle: construct → `tui.addChild(...)` → `tui.setFocus(editor)` → `tui.start()`. Exit: `tui.stop()` then optionally `await tui.terminal.drainInput(1000)` (prevents late Kitty key-release bytes leaking to the shell over slow SSH). In raw mode **Ctrl+C does not SIGINT** — handle it via `addInputListener` or the focused editor.

### Terminal (`terminal.ts`)

```ts
interface Terminal {
  start(onInput: (data: string) => void, onResize: () => void): void;
  stop(): void;
  drainInput(maxMs?: number, idleMs?: number): Promise<void>;
  write(data: string): void;
  columns: number; rows: number; kittyProtocolActive: boolean;
  moveBy(lines: number): void; hideCursor(): void; showCursor(): void;
  clearLine(): void; clearFromCursor(): void; clearScreen(): void;
  setTitle(title: string): void; setProgress(active: boolean): void;
}
```

`ProcessTerminal` (stdin/stdout) is the real one; `VirtualTerminal` (xterm/headless, devDep) exists for tests. `start()` sets `setRawMode(true)`, enables bracketed paste, listens on `process.stdout 'resize'`, self-sends SIGWINCH to refresh stale dims, negotiates the Kitty keyboard protocol with a modifyOtherKeys fallback, and buffers stdin through `StdinBuffer` so components always receive single decoded sequences.

### Markdown (`components/markdown.ts`) — streaming

```ts
new Markdown(text: string, paddingX: number, paddingY: number, theme: MarkdownTheme,
             defaultTextStyle?: DefaultTextStyle, options?: MarkdownOptions)
md.setText(fullAccumulatedText)   // THE streaming API: replace text, invalidates cache
```

- Streaming = call `setText()` with the growing full text each delta + `tui.requestRender()`. Caching is per `(text, width)`; the differential renderer means only the tail lines actually repaint. It tolerates incomplete markdown mid-stream (trims partial closing code fences).
- `MarkdownTheme` = 15 style fns (`heading/link/linkUrl/code/codeBlock/codeBlockBorder/quote/quoteBorder/hr/listBullet/bold/italic/strikethrough/underline`) + optional `highlightCode(code, lang?) => string[]` + `codeBlockIndent`.
- `DefaultTextStyle` (`color/bgColor/bold/italic/...`) restyles a whole block — this is exactly how pi renders **thinking/reasoning** as dim italic markdown.

### Editor (`components/editor.ts`) — multiline input

```ts
interface EditorTheme { borderColor: (s: string) => string; selectList: SelectListTheme; }
interface EditorOptions { paddingX?: number; autocompleteMaxVisible?: number; }
new Editor(tui: TUI, theme: EditorTheme, options?: EditorOptions)
editor.onSubmit?: (text: string) => void;   // Enter
editor.onChange?: (text: string) => void;
editor.disableSubmit: boolean;
editor.setAutocompleteProvider(provider: AutocompleteProvider): void;
editor.setText(t) / getText() / getExpandedText()   // expanded = paste markers resolved
editor.addToHistory(text)                            // up/down prompt history (cap 100)
editor.isShowingAutocomplete(): boolean;
editor.borderColor = fn                              // dynamic border recolor (pi uses it for state)
```

Built in: word wrap, vertical scroll, kill-ring/undo, bracketed-paste with `[paste #N +50 lines]` markers for >10-line pastes, history, fake cursor + IME hardware-cursor positioning (implements `Focusable`).

### Autocomplete + slash commands (`autocomplete.ts`)

```ts
interface AutocompleteItem { value: string; label: string; description?: string; }
interface SlashCommand { name: string; description?: string; argumentHint?: string;
  getArgumentCompletions?(argumentPrefix: string): AutocompleteItem[] | null | Promise<...>; }
interface AutocompleteProvider {
  triggerCharacters?: string[];   // defaults "@", "#" at token boundaries; "/" handled specially
  getSuggestions(lines: string[], cursorLine: number, cursorCol: number,
                 options: {signal: AbortSignal; force?: boolean}): Promise<AutocompleteSuggestions | null>;
  applyCompletion(lines, cursorLine, cursorCol, item, prefix): {lines; cursorLine; cursorCol};
  shouldTriggerFileCompletion?(lines, cursorLine, cursorCol): boolean;   // explicit Tab
}
class CombinedAutocompleteProvider implements AutocompleteProvider {
  constructor(commands: (SlashCommand | AutocompleteItem)[], basePath: string, fdPath?: string | null)
}
```

`CombinedAutocompleteProvider` gives `/command` fuzzy matching + per-command argument completion + `@`/Tab file-path completion out of the box. For LibreCode: slash commands with `getArgumentCompletions` covers `/model <fuzzy>`, `/agent <fuzzy>`, prompt-library `/prompt-name` insertion; async + AbortSignal means completions can hit the backend.

### SelectList (`components/select-list.ts`) — pickers

```ts
interface SelectItem { value: string; label: string; description?: string; }
new SelectList(items: SelectItem[], maxVisible: number, theme: SelectListTheme,
               layout?: SelectListLayoutOptions)
list.onSelect?: (item) => void;  list.onCancel?: () => void;  list.onSelectionChange?: (item) => void;
list.setFilter(prefix)  // prefix filter on value; fuzzy = pre-filter items yourself with fuzzyFilter()
list.setSelectedIndex(i)
```

Arrow/Enter/Escape handled internally via the keybindings registry. `fuzzyFilter/fuzzyMatch` are exported for building type-to-filter pickers (pi wraps SelectList + an Input for searchable selectors, e.g. `session-selector-search.ts`).

### Loaders (`components/loader.ts`, `cancellable-loader.ts`)

```ts
new Loader(ui: TUI, spinnerColorFn, messageColorFn, message = "Loading...", indicator?: {frames?, intervalMs?})
loader.start(); loader.setMessage(m); loader.stop();
class CancellableLoader extends Loader {   // Escape aborts
  onAbort?: () => void; readonly signal: AbortSignal; readonly aborted: boolean; dispose(): void;
}
```

### Other components

- `Text(text, paddingX=1, paddingY=1, bgFn?)` + `setText()` — plain wrapped text.
- `TruncatedText` — single line truncated to width (status lines).
- `Box(paddingX, paddingY, bgFn?)` — padded, background-colored container (pi's tool-call card shell).
- `Spacer(lines=1)`, `Input` (single-line), `Image` (Kitty/iTerm2, auto-fallback), `SettingsList` (label/value cycling + submenus — good for a `/settings` panel).

### Keys and keybindings (`keys.ts`, `keybindings.ts`)

```ts
matchesKey(data: string, keyId: KeyId): boolean      // "ctrl+c", "shift+tab", Key.ctrl("c"), Key.enter...
parseKey(data): string | undefined
class KeybindingsManager { constructor(definitions: KeybindingDefinitions, userBindings?: KeybindingsConfig);
  matches(data: string, keybinding: Keybinding): boolean; }
setKeybindings(manager) / getKeybindings()           // GLOBAL registry
TUI_KEYBINDINGS                                       // defaults for tui.editor.* / tui.input.* / tui.select.*
```

Built-in components resolve keys through the **global** `getKeybindings()`. To offer user-remappable keys: merge `TUI_KEYBINDINGS` with our own action definitions (pi augments the `Keybindings` interface via TS declaration merging), construct one `KeybindingsManager` with user config from our config file, and call `setKeybindings()` at startup. Editor newline: Shift+Enter/Ctrl+J (terminal-dependent; Kitty protocol makes Shift+Enter reliable); submit: Enter.

## 3. Wiring blueprint (from pi's coding agent, mapped to LibreCode)

Source: `packages/coding-agent/src/modes/interactive/interactive-mode.ts` (6k lines) + `components/`. The transferable architecture:

### 3.1 Layout: fixed stack of named Containers

Constructor builds the TUI and a vertical stack (`interactive-mode.ts:453-472,703-720`):

```
TUI
├── headerContainer            → LibreCode banner / conversation title
├── chatContainer              → the transcript: one component per message/tool-call
├── pendingMessagesContainer   → queued sends
├── statusContainer            → transient status indicators (working spinner)
├── widgetContainerAbove       → notices above the editor
├── editorContainer            → Editor OR whatever temporarily replaces it (pickers, HITL, dialogs)
├── widgetContainerBelow
└── footer (custom Component)  → single-line status bar
then: ui.setFocus(editor); ui.start();
```

### 3.2 Event → component mapping (the core pattern, `handleEvent` at :2824-3040)

Pi holds two pieces of streaming state: `streamingComponent: AssistantMessageComponent | undefined` and `pendingTools: Map<toolCallId, ToolExecutionComponent>`. Every event handler ends with `this.ui.requestRender()`.

| pi event | action | LibreCode SSE equivalent |
|---|---|---|
| `agent_start` | clear `pendingTools`, show WorkingStatusIndicator, `terminal.setProgress(true)` | `created` / submit accepted |
| `message_start` (assistant) | `new AssistantMessageComponent(...)`; `chatContainer.addChild`; stash as `streamingComponent` | first `on_message_delta` / run start |
| `message_update` | `streamingComponent.updateContent(fullMessageSnapshot)`; for each toolCall content part: if id not in `pendingTools` → create `ToolExecutionComponent`, `addChild`, map by id; else `component.updateArgs(args)` | `on_message_delta` (text), `on_reasoning_delta`, `on_run_step_delta` (tool args) |
| `message_end` | final `updateContent`; on abort/error paint error into message + all pending tool cards; else `setArgsComplete()` on pending tools; drop `streamingComponent` ref | `final` event |
| `tool_execution_start` | get-or-create card from `pendingTools`, `markExecutionStarted()` | `on_run_step` with tool_call type |
| `tool_execution_update` | `component.updateResult(partial, /*isPartial*/ true)` | tool output streaming (if any) |
| `tool_execution_end` | `component.updateResult(result, isError)`; `pendingTools.delete(id)` | `on_run_step_completed` / tool_call result |
| `agent_end` | `setProgress(false)`, clear status indicator, remove dangling `streamingComponent`, clear `pendingTools` | `final` / `error` |

**Key insight**: pi's `message_update` carries the *full accumulated message*, and `updateContent()` **rebuilds the component's children from that snapshot** (`assistant-message.ts:83-179`: `contentContainer.clear()`, then re-add a `Markdown` per text part, a dim-italic `Markdown` per thinking run, error `Text`s per stopReason). This is cheap because `Markdown` caches per (text,width) and the TUI diffs lines. **For LibreCode: accumulate SSE deltas into our own message model (content parts: text / reasoning / tool_call), then call `updateContent(snapshot)` per delta.** Same for resume/reattach: hydrate the model from the `sync` event + `GET /api/agents/tools/calls`, then render once with the identical code path.

### 3.3 Component shapes to replicate

- **AssistantMessageComponent extends Container**: holds `lastMessage`, `updateContent(message)` rebuilds children; `invalidate()` re-runs `updateContent` (theme switch). Reasoning = `new Markdown(thinkingText, pad, 0, mdTheme, { color: dim, italic: true })`, with a `hideThinkingBlock` flag that swaps in a one-line `Text("Thinking...")` — our collapsible reasoning block.
- **ToolExecutionComponent extends Container** (`tool-execution.ts`): constructed with `(toolName, toolCallId, args, options, toolDefinition, ui, cwd)`; a `Box` with a state-colored background as card shell; lifecycle methods `updateArgs(args)` → `markExecutionStarted()` → `setArgsComplete()` → `updateResult(result, isPartial?)`; `setExpanded(bool)` toggles full output vs collapsed preview (pi binds a global key to expand/collapse all cards). Map ours 1:1 to MCP/tool calls keyed by tool-call id.
- **FooterComponent implements Component** (`footer.ts`): renders one truncated line from a session + data-provider handle pulled at render time; `formatTokens()` compacts counts (`1.2k`, `3M`). Our status line: profile · endpoint/model or agent · token/cost from `on_token_usage` · context gauge from `on_context_usage`. Call `footer.invalidate()` on every event (pi does, `:2829`).
- **Status indicators**: transient spinner components swapped into `statusContainer` on `agent_start`, cleared on `agent_end`.

### 3.4 Pickers, HITL, dialogs: the `showSelector` pattern (`:4125-4136`)

Pi does **not** use overlays for its selectors — it swaps the editor out:

```ts
private showSelector(create: (done: () => void) => {component: Component; focus: Component}): void {
  const done = () => { this.editorContainer.clear(); this.editorContainer.addChild(this.editor); this.ui.setFocus(this.editor); };
  const { component, focus } = create(done);
  this.editorContainer.clear(); this.editorContainer.addChild(component);
  this.ui.setFocus(focus); this.ui.requestRender();
}
```

Everything modal follows it: model selector, session selector, settings, login dialogs (`:5140-5171` swap a `LoginDialogComponent` in and `setFocus(dialog)`). **For LibreCode**: conversation/endpoint/model/agent/spec/preset/MCP pickers, the user-key prompt, and **HITL approval prompts** (`on_pending_action` → an approve/reject/edit component in `editorContainer`; answer → `POST /api/agents/chat/resume` → restore editor). The transcript stays visible above while the prompt has focus. `showOverlay` exists for true floating modals but pi reserves it for pinned widgets — inline swap is the ergonomic default in scrollback mode.

### 3.5 Editor customization (`components/custom-editor.ts`)

`class CustomEditor extends Editor` overrides `handleInput(data)`: check app-level keybindings first (`app.interrupt` → dynamic `onEscape` used for abort/steering-cancel, `app.exit` Ctrl+D only when empty, arbitrary registered `actionHandlers: Map<action, () => void>`), else `super.handleInput(data)`. Escape defers to autocomplete dismissal when the popup is open (`isShowingAutocomplete()`). This is our hook for `/stop` (abort run), double-Escape behaviors, and Ctrl+D exit.

### 3.6 Theming

pi-tui itself has no theme registry — every component takes `(text) => string` styler functions. Pi's coding agent layers its own JSON theme system on top (`theme/theme.ts`, `dark.json`/`light.json`) exposing `getMarkdownTheme()/getEditorTheme()/theme.fg(role, text)`, and auto-switches via TUI's terminal-color APIs: `queryTerminalBackgroundColor({timeoutMs})` (OSC 11) for initial light/dark detection and `onTerminalColorSchemeChange` + `setTerminalColorSchemeNotifications(true)` (CSI ?2031) for live switching (`theme-controller.ts:34,110`). After a theme change: `ui.invalidate()` + `requestRender(true)`. LibreCode needs a small module of role → color functions with a dark and light map; start hardcoded-dark, add OSC-11 detection cheaply.

## 4. Gotchas

1. **Scrollback model, not alt-screen.** Content renders into the normal buffer; completed history scrolls natively and survives exit. Consequences: (a) never `console.log` while the TUI runs — it corrupts the diff state (pi installs an `uncaughtException` handler that calls `ui.stop()` before printing, `interactive-mode.ts:3571-3598` — copy this, or the terminal is left in raw mode with a hidden cursor); (b) width change or edits above the viewport trigger a **clear + full re-render** (strategy 2 in the README; `tui.ts:1260-1354`) — long transcripts repaint whole on resize, and previously scrolled-out history reflow is up to the terminal, not pi-tui.
2. **Resize** is handled for you (`process.stdout 'resize'` → `requestRender`), including a self-SIGWINCH on `start()` because dims go stale across suspend/resume. Nothing to build; just expect the full-redraw cost above.
3. **Raw-mode stdin vs child processes.** While the TUI runs, it owns stdin in raw mode. Background children with `stdio: 'pipe'` (our case: HTTP/SSE only) need nothing. For any `stdio: 'inherit'` child (spawning $EDITOR): `ui.stop()` → `await spawn(...)` (NOT `spawnSync` — on Windows sync spawns race libuv's console read, `:3835-3841`) → `ui.start(); ui.requestRender(true)` (force, because the editor used the alt screen). Ctrl+Z suspend needs the same dance plus a keep-alive interval and SIGCONT handler (`:3660-3690`).
4. **Ctrl+C does not SIGINT in raw mode.** You must intercept `ctrl+c` (input listener or editor keybinding) and run your own shutdown: `ui.stop()` → `await ui.terminal.drainInput(1000)` → exit. The drain prevents Kitty key-release sequences leaking into the parent shell over slow SSH.
5. **Windows**: supported deliberately (ENABLE_VIRTUAL_TERMINAL_INPUT native helper, `shell: true` spawn guidance, SIGHUP only registered off-win32). Degrades without the native helper rather than failing. Windows Terminal is the realistic target; conhost untested by us.
6. **ESM-only package.** `packages/librecode` should be `"type": "module"` (fine for a fresh workspace; `packages/data-provider` ships both CJS+ESM). `require()` works on Node ≥22 via require-ESM if we ever need it.
7. **Global keybindings registry**: built-in components read `getKeybindings()`; call `setKeybindings(new KeybindingsManager({...TUI_KEYBINDINGS, ...ourDefs}, userConfig))` once at startup for remappability. Defaults work with zero setup.
8. **`render()` lines must fit `width`** or TUI throws. Always go through `truncateToWidth`/`wrapTextWithAnsi`/`visibleWidth` in custom components; styles don't carry across lines (TUI appends SGR reset per line).
9. **Terminal-dependent niceties**: Shift+Enter newline needs Kitty-protocol terminals (Ghostty/Kitty/WezTerm/iTerm2; Apple Terminal gets a special-case shim); Ctrl+J always works. Inline images need Kitty/iTerm2 protocols and fall back to a placeholder — consistent with our "save to disk, print path" default.
10. **Version churn risk** (single-org project tracking pi's needs): pin `0.81.1` exactly (no `^`), and treat upgrades as a deliberate task with the CHANGELOG (`packages/tui/CHANGELOG.md` is maintained and honest about breaking changes).
