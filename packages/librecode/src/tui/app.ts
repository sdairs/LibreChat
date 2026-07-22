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
import { StepEvents, UsageEvents, EModelEndpoint, isAgentsEndpoint } from 'librechat-data-provider';

import type { Component } from '@earendil-works/pi-tui';
import type {
  Agents,
  TPreset,
  TMessage,
  TAttachment,
  TConversation,
  TTokenUsageEvent,
  TContextUsageEvent,
} from 'librechat-data-provider';
import type {
  RunStepData,
  TitleData,
  SyncFrame,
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
import type { PickerItem } from './picker.js';
import type { BootstrapConfig } from './bootstrap.js';
import type { UserKeyStatus } from '../keys/service.js';
import type { Command, CommandContext } from './commands.js';

import {
  mapEndpoints,
  specList,
  specsEnforced,
  selectionFromSpec,
  selectionFromPreset,
  modelSelectEnabled,
  selectionForEndpoint,
  selectionForModel,
  selectionForAgent,
} from './selection.js';
import { addTokenUsage, emptyTotals, gaugeFrom, reconcile } from './telemetry.js';
import {
  AZURE_KEY_NAME,
  chatKeyValue,
  checkUserKey,
  needsKeyPrompt,
  putUserKey,
} from '../keys/service.js';
import { AssistantMessage, makeUserMessage, makeAssistantHistory } from './message.js';
import { buildRegistry, parseCommand, toSlashCommands } from './commands.js';
import { setProfileState, loadConfig, saveConfig } from '../config/store.js';
import { getConversation, getMessages, listConversations } from '../conversations/service.js';
import { AGENT_VIEW_PERMISSION, listAgents } from '../agents/service.js';
import { activeBranch, resolveParentMessageId } from '../threading/leaf.js';
import { listPresets, savePreset } from '../presets/service.js';
import { abortGeneration, getStatus, startGeneration } from '../chat/service.js';
import { contentPartsText, dispatchFrame } from '../stream/events.js';
import { Picker, PromptInput } from './picker.js';
import { editorTheme, roles, selectListTheme } from './theme.js';
import { subscribeStream } from '../stream/client.js';
import { AssistantModel } from './model.js';
import { cyan, gray } from './ansi.js';
import { Footer } from './footer.js';

const CTRL_C_WINDOW_MS = 2000;
const SPINNER_INTERVAL_MS = 90;

interface TurnOptions {
  text: string;
  parentMessageId?: string;
  overrideParentMessageId?: string;
  responseMessageId?: string;
  isRegenerate?: boolean;
  isContinued?: boolean;
  isEdited?: boolean;
  showUserBubble?: boolean;
}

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

  private lastUserText: string | null = null;
  private lastUserMessageId: string | null = null;
  private lastUserParentId: string | null = null;
  private lastResponseId: string | null = null;
  private pendingEditParent: string | null | undefined = undefined;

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
    this.wireModelCompletions();
    this.context = this.buildContext();
  }

  private wireModelCompletions(): void {
    const command = this.registry.get('model');
    if (!command) {
      return;
    }
    command.getArgumentCompletions = (prefix) => {
      const endpoint = this.selection.endpoint;
      if (isAgentsEndpoint(endpoint)) {
        return null;
      }
      const models = this.config.modelsConfig[endpoint] ?? [];
      const lower = prefix.toLowerCase();
      return models
        .filter((model) => model.toLowerCase().includes(lower))
        .map((model) => ({ value: model, label: model }));
    };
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
      showModelPicker: () => this.showModelPicker(),
      setModel: (name) => this.setModel(name),
      showAgentPicker: (query) => void this.showAgentPicker(query),
      showResumePicker: () => void this.showResumePicker(),
      preset: (args) => void this.handlePreset(args),
      retry: () => void this.retry(),
      edit: () => this.edit(),
      continueGeneration: () => void this.continueGeneration(),
    };
  }

  start(options: { resume?: boolean } = {}): void {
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
    if (options.resume) {
      void this.showResumePicker();
    }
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

    if (this.pendingEditParent !== undefined) {
      const parent = this.pendingEditParent ?? undefined;
      this.pendingEditParent = undefined;
      await this.runTurn({ text, parentMessageId: parent });
      return;
    }

    await this.runTurn({ text, parentMessageId: this.parentMessageId ?? undefined });
  }

  // --- selection ---------------------------------------------------------

  private applySelection(selection: Selection): void {
    this.selection = selection;
    this.status.endpoint = selection.endpoint;
    this.status.model = selection.model;
    this.status.agentId = selection.agentId;
    this.status.spec = selection.spec;
    this.persistSelection();
    this.tui.requestRender();
  }

  private selectionSummary(): string {
    if (this.selection.spec) {
      return `spec ${this.selection.spec}`;
    }
    if (this.selection.agentId) {
      return `agent ${this.selection.agentId}`;
    }
    return this.selection.model
      ? `${this.selection.endpoint}/${this.selection.model}`
      : this.selection.endpoint;
  }

  private setModel(name: string): void {
    const endpoint = this.selection.endpoint;
    if (isAgentsEndpoint(endpoint)) {
      this.notice('The agents endpoint uses the agent’s own model — pick an agent with /agent.');
      this.tui.requestRender();
      return;
    }
    const available = this.config.modelsConfig[endpoint] ?? [];
    if (!available.includes(name)) {
      this.notice(`Model "${name}" is not available for ${endpoint}. Try /model to pick one.`);
      this.tui.requestRender();
      return;
    }
    this.applySelection(selectionForModel(this.config, endpoint, name));
    this.notice(`Model set to ${name}.`);
  }

  private showModelPicker(): void {
    if (!modelSelectEnabled(this.config.startupConfig)) {
      this.notice('Model selection is disabled by the server (interface.modelSelect).');
      this.tui.requestRender();
      return;
    }
    if (specsEnforced(this.config.startupConfig)) {
      this.showSpecPicker();
      return;
    }
    const endpoints = mapEndpoints(this.config.endpointsConfig);
    const items: PickerItem<string>[] = endpoints.map((endpoint) => ({
      value: endpoint,
      label: endpoint,
      description: isAgentsEndpoint(endpoint) ? 'saved agents (use /agent)' : undefined,
      data: endpoint,
    }));
    const picker = new Picker('Select endpoint', items, selectListTheme);
    picker.onCancel = () => this.restoreEditor();
    picker.onSubmit = (item) => {
      if (isAgentsEndpoint(item.data)) {
        this.applySelection(selectionForEndpoint(this.config, item.data));
        this.restoreEditor();
        this.notice('Endpoint set to agents — pick an agent with /agent.');
        return;
      }
      this.showModelStep(item.data);
    };
    this.swapEditor(picker, picker);
  }

  private showModelStep(endpoint: string): void {
    const models = this.config.modelsConfig[endpoint] ?? [];
    const items: PickerItem<string>[] = models.map((model) => ({
      value: model,
      label: model,
      data: model,
    }));
    const picker = new Picker(`Select ${endpoint} model`, items, selectListTheme);
    picker.onCancel = () => this.restoreEditor();
    picker.onSubmit = (item) => {
      this.applySelection(selectionForModel(this.config, endpoint, item.data));
      this.restoreEditor();
      this.notice(`Model set to ${endpoint}/${item.data}.`);
    };
    this.swapEditor(picker, picker);
  }

  private showSpecPicker(): void {
    const specs = specList(this.config.startupConfig).filter((spec) => spec.showInMenu !== false);
    if (specs.length === 0) {
      this.notice('No model specs are available.');
      this.tui.requestRender();
      return;
    }
    const items: PickerItem<(typeof specs)[number]>[] = specs.map((spec) => ({
      value: spec.name,
      label: spec.label ?? spec.name,
      description: spec.description,
      data: spec,
    }));
    const picker = new Picker('Select model spec', items, selectListTheme);
    picker.onCancel = () => this.restoreEditor();
    picker.onSubmit = (item) => {
      this.applySelection(selectionFromSpec(this.config, item.data));
      this.restoreEditor();
      this.notice(`Spec set to ${item.label}.`);
    };
    this.swapEditor(picker, picker);
  }

  private async showAgentPicker(query: string): Promise<void> {
    if (this.config.startupConfig.interface?.agents === false) {
      this.notice('Agents are disabled by the server (interface.agents).');
      this.tui.requestRender();
      return;
    }
    if (this.config.endpointsConfig?.agents == null) {
      this.notice('The agents endpoint is not configured on this backend.');
      this.tui.requestRender();
      return;
    }

    let cursor: string | undefined;
    const collected: PickerItem<string>[] = [];
    const picker = new Picker<string>('Select agent', [], selectListTheme);
    picker.onCancel = () => this.restoreEditor();
    picker.onSubmit = (item) => {
      this.applySelection(selectionForAgent(this.config, item.data));
      this.restoreEditor();
      this.notice(`Agent set: ${item.label}.`);
    };

    const loadPage = async (): Promise<void> => {
      try {
        const page = await listAgents(this.session.client, {
          requiredPermission: AGENT_VIEW_PERMISSION,
          search: query || undefined,
          cursor,
        });
        for (const agent of page.data) {
          collected.push({
            value: agent.id,
            label: agent.name ?? agent.id,
            description: agent.description ?? `${agent.provider} · ${agent.model ?? ''}`,
            data: agent.id,
          });
        }
        cursor = page.has_more ? page.after : undefined;
        picker.setItems(collected, cursor ? 'Load more…' : null);
        this.tui.requestRender();
      } catch (error) {
        this.restoreEditor();
        this.notice(`Failed to list agents: ${this.errorText(error)}`);
      }
    };

    picker.onLoadMore = () => void loadPage();
    this.swapEditor(picker, picker);
    await loadPage();
    if (collected.length === 0) {
      this.restoreEditor();
      this.notice(query ? `No agents match "${query}".` : 'No agents available on this backend.');
    }
  }

  // --- presets -----------------------------------------------------------

  private async handlePreset(args: string): Promise<void> {
    if (this.config.startupConfig.interface?.presets === false) {
      this.notice('Presets are disabled by the server (interface.presets).');
      this.tui.requestRender();
      return;
    }
    const [sub, ...rest] = args.split(' ');
    if (sub === 'save') {
      await this.savePresetFlow(rest.join(' ').trim());
      return;
    }
    await this.showPresetPicker();
  }

  private async savePresetFlow(name: string): Promise<void> {
    if (name === '') {
      this.notice('Usage: /preset save <name>');
      this.tui.requestRender();
      return;
    }
    const preset: TPreset = {
      title: name,
      endpoint: this.selection.endpoint,
      model: this.selection.model,
      agent_id: this.selection.agentId,
      spec: this.selection.spec,
    };
    try {
      const saved = await savePreset(this.session.client, preset);
      this.notice(`Preset "${saved.title ?? name}" saved (${this.selectionSummary()}).`);
    } catch (error) {
      this.notice(`Failed to save preset: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private async showPresetPicker(): Promise<void> {
    let presets: TPreset[];
    try {
      presets = await listPresets(this.session.client);
    } catch (error) {
      this.notice(`Failed to list presets: ${this.errorText(error)}`);
      this.tui.requestRender();
      return;
    }
    if (presets.length === 0) {
      this.notice('No presets saved yet. Save one with /preset save <name>.');
      this.tui.requestRender();
      return;
    }
    const items: PickerItem<TPreset>[] = presets.map((preset, index) => ({
      value: preset.presetId ?? String(index),
      label: preset.title ?? '(untitled preset)',
      description: preset.endpoint
        ? `${preset.endpoint}${preset.model ? `/${preset.model}` : ''}`
        : undefined,
      data: preset,
    }));
    const picker = new Picker('Apply preset', items, selectListTheme);
    picker.onCancel = () => this.restoreEditor();
    picker.onSubmit = (item) => {
      this.newConversation();
      this.applySelection(selectionFromPreset(this.config, item.data));
      this.restoreEditor();
      this.notice(
        `Applied preset "${item.label}" (${this.selectionSummary()}) to a new conversation.`,
      );
    };
    this.swapEditor(picker, picker);
  }

  // --- resume ------------------------------------------------------------

  private async showResumePicker(): Promise<void> {
    let cursor: string | undefined;
    const collected: PickerItem<string>[] = [];
    const picker = new Picker<string>('Resume conversation', [], selectListTheme);
    picker.onCancel = () => this.restoreEditor();
    picker.onSubmit = (item) => {
      this.restoreEditor();
      void this.resumeConversation(item.data);
    };

    const loadPage = async (): Promise<void> => {
      try {
        const page = await listConversations(this.session.client, { limit: 25, cursor });
        for (const convo of page.conversations) {
          collected.push({
            value: convo.conversationId ?? '',
            label: convo.title ?? '(untitled)',
            description: convo.endpoint ?? undefined,
            data: convo.conversationId ?? '',
          });
        }
        cursor = page.nextCursor ?? undefined;
        picker.setItems(collected, cursor ? 'Load more…' : null);
        this.tui.requestRender();
      } catch (error) {
        this.restoreEditor();
        this.notice(`Failed to list conversations: ${this.errorText(error)}`);
      }
    };

    picker.onLoadMore = () => void loadPage();
    this.swapEditor(picker, picker);
    await loadPage();
    if (collected.length === 0) {
      this.restoreEditor();
      this.notice('No conversations to resume.');
    }
  }

  private async resumeConversation(conversationId: string): Promise<void> {
    if (conversationId === '') {
      return;
    }
    let messages: TMessage[];
    let convo: TConversation;
    try {
      [messages, convo] = await Promise.all([
        getMessages(this.session.client, conversationId),
        getConversation(this.session.client, conversationId),
      ]);
    } catch (error) {
      this.notice(`Failed to load conversation: ${this.errorText(error)}`);
      this.tui.requestRender();
      return;
    }

    this.conversationId = conversationId;
    this.parentMessageId = resolveParentMessageId(messages);
    this.activeConversationTemporary = convo.isTemporary === true;
    this.status.totals = emptyTotals();
    this.status.gauge = null;
    this.applySelection(this.selectionFromConversation(convo));
    this.refreshTemporary();

    this.chatContainer.clear();
    this.renderHistory(messages);
    this.captureThreadTail(messages);
    this.setTitle(convo.title ?? null);
    this.notice(`Resumed "${convo.title ?? conversationId}" (${this.selectionSummary()}).`);
    this.tui.requestRender();

    await this.maybeReattach(conversationId);
  }

  private selectionFromConversation(convo: TConversation): Selection {
    const endpoint = convo.endpoint ?? this.selection.endpoint;
    return {
      endpoint,
      endpointType: this.config.endpointsConfig?.[endpoint]?.type,
      model: isAgentsEndpoint(endpoint) ? undefined : (convo.model ?? undefined),
      agentId: isAgentsEndpoint(endpoint) ? (convo.agent_id ?? undefined) : undefined,
      spec: convo.spec ?? undefined,
    };
  }

  private renderHistory(messages: TMessage[]): void {
    const branch = activeBranch(messages);
    for (const message of branch) {
      if (message.isCreatedByUser) {
        this.chatContainer.addChild(makeUserMessage(message.text ?? ''));
        continue;
      }
      const text = contentPartsText(message.content) || message.text || '';
      this.chatContainer.addChild(makeAssistantHistory(text));
    }
  }

  private captureThreadTail(messages: TMessage[]): void {
    const branch = activeBranch(messages);
    const lastResponse = [...branch].reverse().find((message) => !message.isCreatedByUser);
    const lastUser = [...branch].reverse().find((message) => message.isCreatedByUser);
    this.lastResponseId = lastResponse?.messageId ?? null;
    this.lastUserText = lastUser?.text ?? null;
    this.lastUserMessageId = lastUser?.messageId ?? null;
    this.lastUserParentId = lastUser?.parentMessageId ?? null;
  }

  private async maybeReattach(conversationId: string): Promise<void> {
    let status: Awaited<ReturnType<typeof getStatus>>;
    try {
      status = await getStatus(this.session.client, conversationId);
    } catch {
      return;
    }
    if (!status.active) {
      return;
    }

    this.notice('This conversation has a live response — reattaching…');
    const model = new AssistantModel();
    const assistant = new AssistantMessage();
    assistant.setReasoningCollapsed(this.reasoningCollapsed);
    this.model = model;
    this.assistant = assistant;
    this.chatContainer.addChild(assistant);
    this.lastContext = null;
    this.setStreaming(true);

    try {
      await this.attachStream(model, assistant, conversationId, true);
    } catch (error) {
      assistant.setError(this.errorText(error));
    } finally {
      this.finishStreaming();
    }
  }

  // --- resubmits ---------------------------------------------------------

  private async retry(): Promise<void> {
    if (!this.canResubmit()) {
      return;
    }
    this.notice('Regenerating the last response…');
    await this.runTurn({
      text: this.lastUserText ?? '',
      parentMessageId: this.lastUserParentId ?? undefined,
      overrideParentMessageId: this.lastUserMessageId ?? undefined,
      responseMessageId: `${this.lastResponseId}_`,
      isRegenerate: true,
      showUserBubble: false,
    });
  }

  private edit(): void {
    if (this.isStreaming()) {
      this.notice('Wait for the current response before editing.');
      this.tui.requestRender();
      return;
    }
    if (this.lastUserText == null) {
      this.notice('Nothing to edit yet.');
      this.tui.requestRender();
      return;
    }
    this.editor.setText(this.lastUserText);
    this.pendingEditParent = this.lastUserParentId;
    this.notice('Editing your last message — adjust the text and press Enter to resend.');
    this.tui.requestRender();
  }

  /**
   * `/continue` is intentionally a no-op with an honest notice. The M2 live
   * probe (DRIFT §10.4) confirmed this backend does not honor the documented
   * continue wire shape: sent against a genuinely truncated (unfinished) reply,
   * the server restarts the response from scratch rather than extending the
   * partial content. Shipping it as a working command would be a lie, so we
   * surface the truth and steer the user to `/retry`.
   */
  private continueGeneration(): void {
    this.notice(
      'This backend does not support /continue — a continued turn restarts the ' +
        'response from scratch instead of extending it. Use /retry to regenerate.',
    );
    this.tui.requestRender();
  }

  private canResubmit(): boolean {
    if (this.isStreaming()) {
      this.notice('Wait for the current response to finish first.');
      this.tui.requestRender();
      return false;
    }
    if (this.lastResponseId == null || this.lastUserText == null) {
      this.notice('Nothing to act on yet — send a message first.');
      this.tui.requestRender();
      return false;
    }
    return true;
  }

  // --- turn / streaming --------------------------------------------------

  private async runTurn(options: TurnOptions): Promise<void> {
    if (options.showUserBubble !== false) {
      this.chatContainer.addChild(makeUserMessage(options.text));
    }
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
      const key = await this.resolveKey();
      if (key === false) {
        assistant.setError('A user-provided API key is required for this endpoint.');
        return;
      }
      const started = await startGeneration(this.session.client, {
        endpoint: this.selection.endpoint,
        endpointType: this.selection.endpointType,
        model: this.selection.model,
        agentId: this.selection.agentId,
        spec: this.selection.spec,
        key: key || undefined,
        text: options.text,
        conversationId: this.conversationId,
        parentMessageId: options.parentMessageId,
        overrideParentMessageId: options.overrideParentMessageId,
        responseMessageId: options.responseMessageId,
        isRegenerate: options.isRegenerate,
        isContinued: options.isContinued,
        isEdited: options.isEdited,
        isTemporary,
      });
      this.conversationId = started.conversationId;
      if (isNew) {
        this.activeConversationTemporary = isTemporary;
        this.refreshTemporary();
      }
      await this.attachStream(model, assistant, started.streamId, false);
    } catch (error) {
      assistant.setError(this.errorText(error));
    } finally {
      this.finishStreaming();
    }
  }

  /**
   * Resolves the chat payload `key`: `undefined` when none is needed, a value
   * string for userProvide/agents endpoints, or `false` when a required key was
   * not supplied.
   */
  private async resolveKey(): Promise<string | undefined | false> {
    const endpoint = this.selection.endpoint;
    if (isAgentsEndpoint(endpoint)) {
      return chatKeyValue(endpoint, { state: 'never' });
    }
    const config = this.config.endpointsConfig?.[endpoint];
    if (!config?.userProvide) {
      return undefined;
    }
    const name =
      this.selection.endpointType === EModelEndpoint.azureOpenAI ||
      endpoint === EModelEndpoint.azureOpenAI
        ? AZURE_KEY_NAME
        : endpoint;

    let status: UserKeyStatus;
    try {
      status = await checkUserKey(this.session.client, name);
    } catch (error) {
      this.notice(`Could not check the stored key: ${this.errorText(error)}`);
      return false;
    }
    if (!needsKeyPrompt(status)) {
      return chatKeyValue(endpoint, status);
    }

    const value = await this.promptForValue(`Enter your ${endpoint} API key`, {
      mask: true,
      hint: 'Stored encrypted on the server, shared with the web UI. Esc to cancel.',
    });
    if (value == null || value.trim() === '') {
      return false;
    }
    try {
      await putUserKey(this.session.client, { name, value: value.trim(), expiresAt: '' });
    } catch (error) {
      this.notice(`Failed to store the key: ${this.errorText(error)}`);
      return false;
    }
    return chatKeyValue(endpoint, { state: 'never' });
  }

  private async attachStream(
    model: AssistantModel,
    assistant: AssistantMessage,
    streamId: string,
    resume: boolean,
  ): Promise<void> {
    const controller = new AbortController();
    this.streamAbort = controller;
    this.streamId = streamId;
    await subscribeStream(
      this.session.baseURL,
      this.session.token,
      streamId,
      this.streamListener(model, assistant),
      { resume, signal: controller.signal },
    );
  }

  private streamListener(model: AssistantModel, assistant: AssistantMessage): StreamListener {
    const rerender = (): void => {
      assistant.updateContent(model);
      this.tui.requestRender();
    };

    const listener: StreamListener = {
      onSync: (frame: SyncFrame) => this.onSync(frame, model, listener, rerender),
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
        this.captureFinal(frame);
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
    return listener;
  }

  private onSync(
    frame: SyncFrame,
    model: AssistantModel,
    listener: StreamListener,
    rerender: () => void,
  ): void {
    const resumeState = frame.resumeState;
    if (resumeState) {
      model.hydrate(resumeState.aggregatedContent);
      if (resumeState.titleEvent) {
        this.setTitle(resumeState.titleEvent.title);
      }
      for (const usage of resumeState.collectedUsage ?? []) {
        this.status.totals = addTokenUsage(this.status.totals, usage);
      }
      if (resumeState.contextUsage && this.contextUsageEnabled) {
        this.lastContext = resumeState.contextUsage;
        this.status.gauge = gaugeFrom(resumeState.contextUsage);
      }
    }
    for (const event of frame.pendingEvents ?? []) {
      dispatchFrame(event, listener);
    }
    rerender();
  }

  private captureFinal(frame: FinalFrame): void {
    if (frame.responseMessage?.messageId) {
      this.parentMessageId = frame.responseMessage.messageId;
      this.lastResponseId = frame.responseMessage.messageId;
    }
    if (frame.responseMessage?.model) {
      this.status.model = frame.responseMessage.model;
    }
    const request = frame.requestMessage;
    if (request) {
      this.lastUserText = request.text ?? this.lastUserText;
      this.lastUserMessageId = request.messageId ?? this.lastUserMessageId;
      this.lastUserParentId = request.parentMessageId ?? null;
    }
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
      this.notice(`abort failed: ${this.errorText(error)}`);
      this.tui.requestRender();
    }
  }

  private newConversation(): void {
    this.conversationId = null;
    this.parentMessageId = null;
    this.activeConversationTemporary = false;
    this.lastUserText = null;
    this.lastUserMessageId = null;
    this.lastUserParentId = null;
    this.lastResponseId = null;
    this.pendingEditParent = undefined;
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

  private errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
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
    this.persistSelection();
    this.tui.requestRender();
  }

  // --- modal editor swap (showSelector pattern) --------------------------

  private swapEditor(component: Component, focus: Component): void {
    this.editorContainer.clear();
    this.editorContainer.addChild(component);
    this.tui.setFocus(focus);
    this.tui.requestRender();
  }

  private restoreEditor(): void {
    this.editorContainer.clear();
    this.editorContainer.addChild(this.editor);
    this.tui.setFocus(this.editor);
    this.tui.requestRender();
  }

  private promptForValue(
    label: string,
    options: { mask?: boolean; hint?: string },
  ): Promise<string | null> {
    return new Promise((resolve) => {
      const prompt = new PromptInput(label, options);
      prompt.onSubmit = (value) => {
        this.restoreEditor();
        resolve(value);
      };
      prompt.onCancel = () => {
        this.restoreEditor();
        resolve(null);
      };
      this.swapEditor(prompt, prompt);
    });
  }

  private persistSelection(): void {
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
