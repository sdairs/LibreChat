import {
  TUI,
  Text,
  Editor,
  Container,
  matchesKey,
  Key,
  ProcessTerminal,
  CombinedAutocompleteProvider,
} from '@earendil-works/pi-tui';
import { StepEvents, UsageEvents } from 'librechat-data-provider';

import type {
  Agents,
  TAttachment,
  TTokenUsageEvent,
  TContextUsageEvent,
} from 'librechat-data-provider';
import type {
  RunStepData,
  TitleData,
  FinalFrame,
  StreamListener,
  StreamEventName,
  StepEventData,
  MessageDeltaData,
  StreamErrorPayload,
} from '../stream/events.js';
import type { Session } from '../session.js';
import type { Selection } from './selection.js';
import type { FooterStatus } from './footer.js';
import type { BootstrapConfig } from './bootstrap.js';
import type { Command, CommandContext } from './commands.js';

import { addTokenUsage, emptyTotals, gaugeFrom, reconcile } from './telemetry.js';
import { buildRegistry, parseCommand, toSlashCommands } from './commands.js';
import { AssistantMessage, makeUserMessage } from './message.js';
import { setProfileState, loadConfig, saveConfig } from '../config/store.js';
import { abortGeneration, startGeneration } from '../chat/service.js';
import { editorTheme, roles } from './theme.js';
import { subscribeStream } from '../stream/client.js';
import { AssistantModel } from './model.js';
import { cyan, gray } from './ansi.js';
import { Footer } from './footer.js';

const CTRL_C_WINDOW_MS = 2000;
const SPINNER_INTERVAL_MS = 90;

export class App {
  private readonly tui: TUI;
  private readonly terminal: ProcessTerminal;
  private readonly editor: Editor;
  private readonly headerContainer = new Container();
  private readonly chatContainer = new Container();
  private readonly editorContainer = new Container();
  private readonly footer: Footer;
  private readonly status: FooterStatus;
  private readonly registry: Map<string, Command>;
  private readonly context: CommandContext;

  private conversationId: string | null = null;
  private parentMessageId: string | null = null;
  private pendingTemporary = false;
  private activeConversationTemporary = false;
  private reasoningCollapsed = false;
  private readonly contextUsageEnabled: boolean;

  private streamAbort: AbortController | null = null;
  private streamId: string | null = null;
  private model: AssistantModel | null = null;
  private assistant: AssistantMessage | null = null;
  private lastContext: TContextUsageEvent | null = null;
  private spinnerTimer: ReturnType<typeof setInterval> | null = null;
  private lastCtrlC = 0;
  private shuttingDown = false;

  constructor(
    private readonly session: Session,
    private readonly config: BootstrapConfig,
    private selection: Selection,
  ) {
    this.terminal = new ProcessTerminal();
    this.tui = new TUI(this.terminal);
    this.editor = new Editor(this.tui, editorTheme, { paddingX: 1 });
    this.contextUsageEnabled = this.config.startupConfig.interface?.contextUsage !== false;

    this.status = {
      profileName: session.profileName ?? 'env',
      endpoint: selection.endpoint,
      model: selection.model,
      agentId: selection.agentId,
      spec: selection.spec,
      temporary: false,
      streaming: false,
      spinnerFrame: 0,
      totals: emptyTotals(),
      gauge: null,
    };
    this.footer = new Footer(this.status);

    this.registry = buildRegistry();
    this.context = this.buildContext();
  }

  private buildContext(): CommandContext {
    return {
      stop: () => void this.stop(),
      newConversation: () => this.newConversation(),
      toggleTemporary: () => this.toggleTemporary(),
      toggleReasoning: () => this.toggleReasoning(),
      quit: () => void this.shutdown(0),
      notice: (message) => this.notice(message),
      help: () => this.help(),
    };
  }

  start(): void {
    this.wireEditor();
    this.tui.addChild(this.headerContainer);
    this.tui.addChild(this.chatContainer);
    this.tui.addChild(this.editorContainer);
    this.tui.addChild(this.footer);
    this.editorContainer.addChild(this.editor);

    this.tui.addInputListener((data) => this.onGlobalInput(data));
    this.installProcessHandlers();

    this.tui.setFocus(this.editor);
    this.tui.start();

    this.setTitle(null);
    this.notice(
      `Connected as ${this.status.profileName}. Type a message, or /help. Ctrl+C stops/exits.`,
    );
    this.tui.requestRender();
  }

  private wireEditor(): void {
    const provider = new CombinedAutocompleteProvider(
      toSlashCommands(this.registry),
      process.cwd(),
    );
    this.editor.setAutocompleteProvider(provider);
    this.editor.onSubmit = (text: string) => {
      const trimmed = text.trim();
      if (trimmed === '') {
        return;
      }
      this.editor.addToHistory(text);
      void this.handleSubmit(trimmed);
    };
  }

  private onGlobalInput(data: string): { consume?: boolean } | undefined {
    if (matchesKey(data, Key.ctrl('c'))) {
      this.onCtrlC();
      return { consume: true };
    }
    if (matchesKey(data, Key.ctrl('t'))) {
      this.toggleReasoning();
      return { consume: true };
    }
    return undefined;
  }

  private onCtrlC(): void {
    const now = Date.now();
    const doubleTap = now - this.lastCtrlC < CTRL_C_WINDOW_MS;
    this.lastCtrlC = now;

    if (this.isStreaming() && !doubleTap) {
      this.notice('Aborting… (press Ctrl+C again to exit)');
      void this.stop();
      return;
    }
    void this.shutdown(0);
  }

  private isStreaming(): boolean {
    return this.streamAbort !== null;
  }

  private async handleSubmit(text: string): Promise<void> {
    const parsed = parseCommand(text);
    if (parsed) {
      const command = this.registry.get(parsed.name);
      if (!command) {
        this.notice(`Unknown command: /${parsed.name} (try /help)`);
        this.tui.requestRender();
        return;
      }
      command.run(this.context, parsed.args);
      this.tui.requestRender();
      return;
    }

    if (this.isStreaming()) {
      this.notice('A response is still streaming — /stop or wait before sending.');
      this.tui.requestRender();
      return;
    }

    await this.runTurn(text);
  }

  private async runTurn(text: string): Promise<void> {
    this.chatContainer.addChild(makeUserMessage(text));
    const model = new AssistantModel();
    const assistant = new AssistantMessage();
    assistant.setReasoningCollapsed(this.reasoningCollapsed);
    this.model = model;
    this.assistant = assistant;
    this.chatContainer.addChild(assistant);
    this.lastContext = null;
    this.setStreaming(true);

    const isNew = this.conversationId === null;
    const isTemporary = isNew ? this.pendingTemporary : this.activeConversationTemporary;

    try {
      const started = await startGeneration(this.session.client, {
        endpoint: this.selection.endpoint,
        model: this.selection.model,
        text,
        conversationId: this.conversationId,
        parentMessageId: this.parentMessageId ?? undefined,
        isTemporary,
      });
      this.conversationId = started.conversationId;
      this.streamId = started.streamId;
      if (isNew) {
        this.activeConversationTemporary = isTemporary;
        this.refreshTemporary();
      }

      const controller = new AbortController();
      this.streamAbort = controller;
      await subscribeStream(
        this.session.baseURL,
        this.session.token,
        started.streamId,
        this.streamListener(model, assistant),
        { signal: controller.signal },
      );
    } catch (error) {
      assistant.setError(error instanceof Error ? error.message : String(error));
    } finally {
      this.finishStreaming();
    }
  }

  private streamListener(model: AssistantModel, assistant: AssistantMessage): StreamListener {
    const rerender = (): void => {
      assistant.updateContent(model);
      this.tui.requestRender();
    };

    return {
      onStepEvent: (name: StreamEventName, data: StepEventData) =>
        this.onStepEvent(name, data, model, rerender),
      onTitle: (data: TitleData) => {
        this.setTitle(data.title);
        this.tui.requestRender();
      },
      onAttachment: (attachment: TAttachment) => {
        this.notice(
          `attachment: ${attachment.filename ?? attachment.type ?? 'file'} (saved in M5)`,
        );
        this.tui.requestRender();
      },
      onFinal: (frame: FinalFrame) => {
        if (frame.responseMessage?.messageId) {
          this.parentMessageId = frame.responseMessage.messageId;
        }
        if (frame.aborted === true) {
          this.notice('generation aborted.');
        }
        rerender();
      },
      onError: (error: StreamErrorPayload) => {
        assistant.setError(error.message ?? error.error ?? 'stream error');
        this.tui.requestRender();
      },
    };
  }

  private onStepEvent(
    name: StreamEventName,
    data: StepEventData,
    model: AssistantModel,
    rerender: () => void,
  ): void {
    if (name === StepEvents.ON_MESSAGE_DELTA) {
      model.appendText(data as MessageDeltaData);
      rerender();
      return;
    }
    if (name === StepEvents.ON_REASONING_DELTA) {
      model.appendReasoning(data as MessageDeltaData);
      rerender();
      return;
    }
    if (name === StepEvents.ON_RUN_STEP) {
      model.onRunStep(data as RunStepData & { stepDetails?: Agents.StepDetails });
      rerender();
      return;
    }
    if (name === StepEvents.ON_RUN_STEP_DELTA) {
      model.onRunStepDelta(data as { id?: string; delta?: Agents.ToolCallDelta });
      rerender();
      return;
    }
    if (name === StepEvents.ON_RUN_STEP_COMPLETED) {
      model.onRunStepCompleted(data as Agents.ToolEndEvent);
      rerender();
      return;
    }
    this.onUsageEvent(name, data);
  }

  private onUsageEvent(name: StreamEventName, data: StepEventData): void {
    if (name === UsageEvents.ON_CONTEXT_USAGE) {
      this.lastContext = data as TContextUsageEvent;
      if (this.contextUsageEnabled) {
        this.status.gauge = gaugeFrom(this.lastContext);
        this.tui.requestRender();
      }
      return;
    }
    if (name === UsageEvents.ON_TOKEN_USAGE) {
      const usage = data as TTokenUsageEvent;
      this.status.totals = addTokenUsage(this.status.totals, usage);
      if (this.contextUsageEnabled && this.lastContext) {
        this.status.gauge = gaugeFrom(reconcile(this.lastContext, usage));
      }
      this.tui.requestRender();
    }
  }

  private async stop(): Promise<void> {
    if (!this.streamId) {
      this.notice('Nothing is streaming.');
      this.tui.requestRender();
      return;
    }
    try {
      await abortGeneration(this.session.client, this.streamId);
    } catch (error) {
      this.notice(`abort failed: ${error instanceof Error ? error.message : String(error)}`);
      this.tui.requestRender();
    }
  }

  private newConversation(): void {
    this.conversationId = null;
    this.parentMessageId = null;
    this.activeConversationTemporary = false;
    this.status.totals = emptyTotals();
    this.status.gauge = null;
    this.chatContainer.clear();
    this.setTitle(null);
    this.refreshTemporary();
    this.notice('Started a new conversation.');
    this.tui.requestRender();
  }

  private toggleTemporary(): void {
    this.pendingTemporary = !this.pendingTemporary;
    this.refreshTemporary();
    this.notice(
      this.pendingTemporary
        ? 'Temporary chat ON for the next conversation (not saved, not listed).'
        : 'Temporary chat OFF for the next conversation.',
    );
    this.tui.requestRender();
  }

  private toggleReasoning(): void {
    this.reasoningCollapsed = !this.reasoningCollapsed;
    this.assistant?.setReasoningCollapsed(this.reasoningCollapsed);
    this.tui.requestRender();
  }

  private refreshTemporary(): void {
    this.status.temporary =
      this.conversationId === null ? this.pendingTemporary : this.activeConversationTemporary;
  }

  private help(): void {
    const lines = [...this.registry.values()].map(
      (command) => `  /${command.name}  ${gray(command.description)}`,
    );
    this.notice(['Commands:', ...lines].join('\n'));
  }

  private notice(message: string): void {
    this.chatContainer.addChild(new Text(roles.notice(message), 1, 0));
  }

  private setTitle(title: string | null): void {
    this.headerContainer.clear();
    const label = title ? cyan(title) : gray('(new conversation)');
    this.headerContainer.addChild(new Text(label, 1, 0));
  }

  private setStreaming(active: boolean): void {
    this.status.streaming = active;
    this.editor.borderColor = active ? cyan : editorTheme.borderColor;
    this.terminal.setProgress(active);
    if (active) {
      this.startSpinner();
    } else {
      this.stopSpinner();
    }
  }

  private startSpinner(): void {
    this.stopSpinner();
    this.spinnerTimer = setInterval(() => {
      this.status.spinnerFrame += 1;
      this.tui.requestRender();
    }, SPINNER_INTERVAL_MS);
  }

  private stopSpinner(): void {
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
  }

  private finishStreaming(): void {
    this.setStreaming(false);
    this.streamAbort = null;
    this.streamId = null;
    this.persistState();
    this.tui.requestRender();
  }

  private persistState(): void {
    if (!this.session.profileName) {
      return;
    }
    try {
      const config = loadConfig();
      saveConfig(
        setProfileState(config, this.session.profileName, {
          endpoint: this.selection.endpoint,
          model: this.selection.model,
          agentId: this.selection.agentId,
          spec: this.selection.spec,
        }),
      );
    } catch {
      /* profile persistence is best-effort */
    }
  }

  private installProcessHandlers(): void {
    process.on('uncaughtException', (error) => {
      this.tui.stop();
      process.stderr.write(`librecode crashed: ${error.stack ?? error.message}\n`);
      process.exit(1);
    });
    process.on('SIGTERM', () => void this.shutdown(0));
    process.on('SIGHUP', () => void this.shutdown(0));
  }

  private async shutdown(code: number): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;
    this.stopSpinner();
    if (this.streamAbort) {
      this.streamAbort.abort();
    }
    this.tui.stop();
    await this.tui.terminal.drainInput(1000);
    process.exit(code);
  }
}
