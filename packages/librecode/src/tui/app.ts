import { homedir } from 'node:os';
import { resolve, basename, join } from 'node:path';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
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
import {
  Tools,
  Constants,
  StepEvents,
  ForkOptions,
  UsageEvents,
  SteerEvents,
  Permissions,
  AuthTypeEnum,
  ArtifactModes,
  ContentTypes,
  ApprovalEvents,
  EModelEndpoint,
  actionDelimiter,
  PermissionTypes,
  isAgentsEndpoint,
  AgentCapabilities,
  AuthorizationTypeEnum,
  TokenExchangeMethodEnum,
  defaultAgentCapabilities,
} from 'librechat-data-provider';

import type { Component } from '@earendil-works/pi-tui';
import type {
  Agent,
  Agents,
  TRole,
  TFile,
  Action,
  TPreset,
  TMessage,
  FileConfig,
  TAttachment,
  TPromptGroup,
  AgentProvider,
  TConversation,
  TPendingSteer,
  TConversationTag,
  MinimalConversation,
  TTokenUsageEvent,
  TContextUsageEvent,
  TSteerAppliedEvent,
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
import type { PickerItem, ToggleRow } from './picker.js';
import type { BootstrapConfig } from './bootstrap.js';
import type { UserKeyStatus } from '../keys/service.js';
import type { Command, CommandContext } from './commands.js';
import type { ToolCompletedData } from './model.js';
import type { ResumeContextEcho, SteerRejected } from '../chat/service.js';
import type { ToolsState, BooleanToggleKey } from '../tools/state.js';
import type { GatingInputs } from '../tools/gating.js';
import type { ActionAuthConfig } from '../agents/actions.js';
import type { BalanceInfo } from '../user/service.js';
import type { McpServerInfo, McpConnectionStatusEntry } from '../mcp/service.js';
import type { ListConversationsParams, MessageSearchHit } from '../conversations/service.js';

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
import {
  getConversation,
  getMessages,
  listConversations,
  archiveConversation,
  pinConversation,
  renameConversation,
  deleteConversation,
  deleteAllConversations,
  forkConversation,
  duplicateConversation,
  searchEnabled,
  searchConversations,
  searchMessages,
  serializeConversation,
} from '../conversations/service.js';
import { listTags, updateTag, deleteTag, setConversationTags } from '../tags/service.js';
import {
  createShareLink,
  getShareLink,
  listShareLinks,
  updateShareLink,
  deleteShareLink,
  shareUrl,
} from '../share/service.js';
import { roleHasPermission } from '../roles/service.js';
import {
  listAgents,
  createAgent,
  updateAgent,
  deleteAgent,
  droppedTools,
  getAgentExpanded,
  getAgentVersions,
  duplicateAgent,
  revertAgentVersion,
  summarizeVersionChange,
  AGENT_VIEW_PERMISSION,
  AGENT_EDIT_PERMISSION,
} from '../agents/service.js';
import {
  listActions,
  createAction,
  deleteAction,
  parseActionSpec,
  buildActionMetadata,
} from '../agents/actions.js';
import { activeBranch, resolveParentMessageId } from '../threading/leaf.js';
import { listPresets, savePreset } from '../presets/service.js';
import {
  abortGeneration,
  getStatus,
  startGeneration,
  resumeToolApproval,
  resumeAskUserQuestion,
  steerGeneration,
  cancelSteer,
} from '../chat/service.js';
import { contentPartsText, dispatchFrame } from '../stream/events.js';
import { Picker, PromptInput, TogglePicker, ConfirmPrompt, MultilineInput } from './picker.js';
import { httpStatus } from '../http/client.js';
import { editorTheme, roles, selectListTheme, settingsListTheme } from './theme.js';
import { subscribeStream } from '../stream/client.js';
import { AssistantModel } from './model.js';
import { cyan, gray } from './ansi.js';
import { splashLines } from './splash.js';
import { Footer } from './footer.js';
import { createToolsState, toEphemeralAgent, summarizeToolsState } from '../tools/state.js';
import {
  gateToggles,
  gateMcpServers,
  mcpToolsAllowed,
  mcpUnavailableReason,
} from '../tools/gating.js';
import { getWebSearchAuth } from '../tools/service.js';
import { getRole } from '../roles/service.js';
import { getCurrentUser, getBalance } from '../user/service.js';
import { agentCapabilityRows } from '../agents/capabilities.js';
import {
  getMcpTools,
  getAuthValues,
  reinitialize,
  setCredentials,
  getConnectionStatus,
} from '../mcp/service.js';
import { buildFlowId, openInBrowser, pollOAuth } from '../mcp/oauth.js';
import { getFileConfig, checkUploadLimits, fileCountLimit } from '../files/config.js';
import { uploadFile, listFiles, deleteFiles } from '../files/service.js';
import { probeImageDimensions } from '../files/dimensions.js';
import { downloadDir, downloadToDir } from '../files/download.js';
import { renderCitations } from '../files/citations.js';
import {
  attachIntentOptions,
  toMessageFile,
  formatBytes,
  guessContentType,
} from '../files/attach.js';
import { listPromptGroups, resolvePromptText, recordPromptUsage } from '../prompts/service.js';
import { detectVariables, extractPromptVariables, expandPromptText } from '../prompts/variables.js';
import {
  listMemories,
  createMemory,
  updateMemory,
  deleteMemory,
  setMemoryPreference,
} from '../memories/service.js';
import { applyMemoryArtifact } from '../memories/artifact.js';

import type { AttachIntent } from '../files/attach.js';
import type { PromptVariable } from '../prompts/variables.js';
import type { MemoriesResult } from '../memories/service.js';

const CTRL_C_WINDOW_MS = 2000;
const SPINNER_INTERVAL_MS = 90;
const NEW_CONVERSATION_KEY = '__new__';
const MCP_TOGGLE_PREFIX = 'mcp:';
const MAX_ARGS_PREVIEW = 200;

/**
 * Commands that switch the active conversation or start a new stream. Running
 * them mid-generation would corrupt conversationId/parentMessageId threading and
 * leak the live stream's listener into the new conversation, so they are refused
 * while a response is streaming (the user must finish it or /stop first).
 */
export const STATE_MUTATING_COMMANDS = new Set<string>([
  'new',
  'resume',
  'preset',
  'fork',
  'duplicate',
  'search',
]);

/** The collected result of the sequential agent create/edit form. */
interface AgentFormResult {
  name: string;
  description: string;
  instructions: string;
  provider: string;
  model: string;
  tools: string[];
  artifacts?: ArtifactModes;
  conversation_starters: string[];
}

/** A compact, single-line preview of tool-call arguments for prompts/cards. */
const argsToDisplay = (args: string | Record<string, unknown>): string => {
  const text = typeof args === 'string' ? args : JSON.stringify(args);
  if (!text || text === '{}') {
    return '';
  }
  return text.length > MAX_ARGS_PREVIEW ? `${text.slice(0, MAX_ARGS_PREVIEW)}…` : text;
};

/** The editable JSON representation of tool-call arguments (always an object). */
const argsToJson = (args: string | Record<string, unknown>): string => {
  if (typeof args !== 'string') {
    return JSON.stringify(args, null, 2);
  }
  try {
    return JSON.stringify(JSON.parse(args), null, 2);
  } catch {
    return args;
  }
};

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
  private currentTitle: string | null = null;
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
  private streamGeneration = 0;
  private model: AssistantModel | null = null;
  private assistant: AssistantMessage | null = null;
  private lastContext: TContextUsageEvent | null = null;
  private spinnerTimer: ReturnType<typeof setInterval> | null = null;
  private lastCtrlC = 0;
  private shuttingDown = false;

  private readonly toolsByConversation = new Map<string, ToolsState>();
  private toolsState: ToolsState = createToolsState();
  private gatingInputs: GatingInputs | null = null;

  private readonly attachBarContainer = new Container();
  private readonly pendingAttachments: { file: TFile; intent: AttachIntent }[] = [];
  private fileConfig: FileConfig | null = null;
  private readonly downloadedAttachments = new Set<string>();
  private readonly announcedPendingAttachments = new Set<string>();

  private promptGroupsCache: TPromptGroup[] = [];
  private memoriesCache: MemoriesResult | null = null;
  private memoriesOptedOut = false;

  private pendingAction: Agents.PendingAction | null = null;
  private readonly sessionAutoApprove = new Set<string>();
  private readonly queuedSteers = new Map<string, { text: string; position: number }>();
  private lastSteerId: string | null = null;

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
      memoriesOff: false,
      streaming: false,
      spinnerFrame: 0,
      totals: emptyTotals(),
      gauge: null,
      tools: [],
    };
    this.footer = new Footer(this.status);

    this.toolsByConversation.set(NEW_CONVERSATION_KEY, this.toolsState);
    this.registry = buildRegistry();
    this.wireModelCompletions();
    this.wirePromptCompletions();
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
      showResumePicker: (args) => void this.showResumePicker(args),
      preset: (args) => void this.handlePreset(args),
      retry: () => void this.retry(),
      edit: () => this.edit(),
      continueGeneration: () => void this.continueGeneration(),
      showToolsPicker: () => void this.showToolsPicker(),
      showMcpMenu: () => void this.showMcpMenu(),
      steer: (args) => void this.steer(args),
      rename: (title) => void this.rename(title),
      archive: (archived) => void this.archive(archived),
      pin: (pinned) => void this.pin(pinned),
      delete: (args) => void this.deleteCommand(args),
      fork: () => void this.fork(),
      duplicate: () => void this.duplicate(),
      tag: () => void this.tagActive(),
      tags: () => void this.manageTags(),
      share: (args) => void this.share(args),
      search: (args) => void this.search(args),
      export: (args) => void this.exportActive(args),
      attach: (args) => void this.attach(args),
      files: () => void this.showFilesManager(),
      prompts: (args) => void this.showPromptsLibrary(args),
      memory: (args) => void this.memoryCommand(args),
      agents: (args) => void this.agentsCommand(args),
      whoami: () => void this.whoami(),
      balance: () => void this.balanceCommand(),
    };
  }

  /**
   * `/prompts <search>` argument completion, backed by a group-name cache
   * prefetched at startup. pi-tui's slash-command autocomplete is a static
   * `SlashCommand[]` built once, so dynamic per-prompt commands can't be
   * injected cleanly; argument completion over the cached names is the flow
   * pi-tui does support without hacks (same pattern as `/model` completions).
   */
  private wirePromptCompletions(): void {
    const command = this.registry.get('prompts');
    if (!command) {
      return;
    }
    command.getArgumentCompletions = (prefix) => {
      const lower = prefix.toLowerCase();
      return this.promptGroupsCache
        .filter((group) => group.name.toLowerCase().includes(lower))
        .slice(0, 20)
        .map((group) => ({
          value: group.name,
          label: group.command ? `${group.name} (/${group.command})` : group.name,
        }));
    };
  }

  start(options: { resume?: boolean } = {}): void {
    this.wireEditor();
    this.tui.addChild(this.headerContainer);
    this.tui.addChild(this.chatContainer);
    this.tui.addChild(this.attachBarContainer);
    this.tui.addChild(this.editorContainer);
    this.tui.addChild(this.footer);
    this.editorContainer.addChild(this.editor);

    this.tui.addInputListener((data) => this.onGlobalInput(data));
    this.installProcessHandlers();

    this.tui.setFocus(this.editor);
    this.tui.start();

    this.setTitle(null);
    this.showSplash();
    this.notice(
      `Connected as ${this.status.profileName}. Type a message, or /help. Ctrl+C stops/exits.`,
    );
    if (options.resume) {
      void this.showResumePicker();
    }
    void this.prefetchPromptGroups();
    void this.loadMemoryPreference();
    this.tui.requestRender();
  }

  /** Best-effort warm cache for `/prompts` argument completion (gated, quiet). */
  private async prefetchPromptGroups(): Promise<void> {
    if (this.config.startupConfig.interface?.prompts === false) {
      return;
    }
    try {
      const page = await listPromptGroups(this.session.client, { limit: 100 });
      this.promptGroupsCache = page.promptGroups;
    } catch {
      /* prompts may be permission-gated for this role — leave the cache empty */
    }
  }

  /** Reflects the stored personalization opt-out in the status line at startup. */
  private async loadMemoryPreference(): Promise<void> {
    if (this.config.startupConfig.interface?.memories === false) {
      return;
    }
    try {
      const user = await getCurrentUser(this.session.client);
      this.memoriesOptedOut = user.personalization?.memories === false;
      this.status.memoriesOff = this.memoriesOptedOut;
      this.tui.requestRender();
    } catch {
      /* best-effort */
    }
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
      if (this.isStreaming() && STATE_MUTATING_COMMANDS.has(parsed.name)) {
        this.notice(
          `/${parsed.name} can't run while a response is streaming — finish or /stop the current response first.`,
        );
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

  // --- agent builder (M6) ------------------------------------------------

  private async agentsCommand(args: string): Promise<void> {
    if (this.config.startupConfig.interface?.agents === false) {
      this.notice('Agents are disabled by the server (interface.agents).');
      this.tui.requestRender();
      return;
    }
    const [sub, ...rest] = args.split(' ');
    if (sub === 'new') {
      await this.createAgentFlow();
      return;
    }
    if (sub === 'versions') {
      await this.versionsFlowByQuery(rest.join(' ').trim());
      return;
    }
    await this.showAgentsManager();
  }

  private async agentAuthoringRole(): Promise<TRole | undefined | false> {
    const gating = await this.ensureGating();
    const canUse = roleHasPermission(gating.role, PermissionTypes.AGENTS, Permissions.USE);
    const canCreate = roleHasPermission(gating.role, PermissionTypes.AGENTS, Permissions.CREATE);
    if (!canUse || !canCreate) {
      this.notice(
        'Authoring agents needs the AGENTS USE + CREATE permissions, which your role lacks.',
      );
      this.tui.requestRender();
      return false;
    }
    return gating.role;
  }

  /** Lists the caller's editable agents (requiredPermission=EDIT) for management. */
  private async pickEditableAgent(title: string): Promise<Agent | null> {
    let cursor: string | undefined;
    let failed = false;
    const collected: PickerItem<Agent>[] = [];
    const seen = new Set<string>();

    return new Promise<Agent | null>((resolve) => {
      const picker = new Picker<Agent>(title, [], selectListTheme);

      const loadInto = async (): Promise<void> => {
        try {
          const page = await listAgents(this.session.client, {
            requiredPermission: AGENT_EDIT_PERMISSION,
            cursor,
          });
          for (const agent of page.data) {
            if (seen.has(agent.id)) {
              continue;
            }
            seen.add(agent.id);
            collected.push({
              value: agent.id,
              label: agent.name ?? agent.id,
              description: `${agent.provider} · ${agent.model ?? ''}`.trim(),
              data: agent,
            });
          }
          cursor = page.has_more ? page.after : undefined;
          picker.setItems(collected, cursor ? 'Load more…' : null);
          this.tui.requestRender();
        } catch (error) {
          failed = true;
          this.restoreEditor();
          this.notice(`Failed to list agents: ${this.errorText(error)}`);
          resolve(null);
        }
      };

      picker.onCancel = () => {
        this.restoreEditor();
        resolve(null);
      };
      picker.onSubmit = (item) => {
        this.restoreEditor();
        resolve(item.data);
      };
      picker.onLoadMore = () => void loadInto();
      this.swapEditor(picker, picker);
      void loadInto().then(() => {
        if (!failed && collected.length === 0) {
          this.restoreEditor();
          this.notice('You have no editable agents yet. Create one with /agents new.');
          resolve(null);
        }
      });
    });
  }

  private async showAgentsManager(): Promise<void> {
    const action = await this.selectFromList<string>('Agents', [
      { value: 'new', label: 'Create a new agent', data: 'new' },
      { value: 'edit', label: 'Manage my agents (edit / actions / versions)', data: 'edit' },
      { value: 'browse', label: 'Browse the marketplace (read-only, use in chat)', data: 'browse' },
    ]);
    if (action === 'new') {
      await this.createAgentFlow();
      return;
    }
    if (action === 'browse') {
      await this.showAgentPicker('');
      return;
    }
    if (action === 'edit') {
      const agent = await this.pickEditableAgent('My agents');
      if (agent) {
        await this.agentActionMenu(agent);
      }
    }
  }

  private async agentActionMenu(agent: Agent): Promise<void> {
    const action = await this.selectFromList<string>(agent.name ?? agent.id, [
      { value: 'use', label: 'Use in chat', data: 'use' },
      { value: 'edit', label: 'Edit', data: 'edit' },
      { value: 'actions', label: 'Actions (add / remove from OpenAPI spec)', data: 'actions' },
      { value: 'versions', label: 'Version history / revert', data: 'versions' },
      { value: 'duplicate', label: 'Duplicate', data: 'duplicate' },
      { value: 'delete', label: 'Delete', data: 'delete' },
    ]);
    if (action === 'use') {
      this.applySelection(selectionForAgent(this.config, agent.id));
      this.notice(`Agent set: ${agent.name ?? agent.id}.`);
      this.tui.requestRender();
      return;
    }
    if (action === 'edit') {
      await this.editAgentFlow(agent.id);
      return;
    }
    if (action === 'actions') {
      await this.manageActionsFlow(agent.id);
      return;
    }
    if (action === 'versions') {
      await this.versionsFlow(agent.id, agent.name ?? agent.id);
      return;
    }
    if (action === 'duplicate') {
      await this.duplicateAgentFlow(agent.id);
      return;
    }
    if (action === 'delete') {
      await this.deleteAgentFlow(agent);
    }
  }

  private async createAgentFlow(): Promise<void> {
    const role = await this.agentAuthoringRole();
    if (role === false) {
      return;
    }
    const gating = await this.ensureGating();
    const form = await this.runAgentForm(null, gating);
    if (!form) {
      this.notice('Agent creation cancelled.');
      this.tui.requestRender();
      return;
    }
    try {
      const created = await createAgent(this.session.client, {
        provider: form.provider,
        model: form.model,
        name: form.name || null,
        description: form.description || null,
        instructions: form.instructions || null,
        tools: form.tools,
        artifacts: form.artifacts,
        conversation_starters: form.conversation_starters,
      });
      this.notice(`Created agent "${created.name ?? created.id}" (${created.id}).`);
      this.reportDroppedTools(form.tools, created.tools ?? []);
      this.applySelection(selectionForAgent(this.config, created.id));
      this.notice('Agent set as the active selection for this conversation.');
    } catch (error) {
      this.notice(`Failed to create agent: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private async editAgentFlow(agentId: string): Promise<void> {
    const role = await this.agentAuthoringRole();
    if (role === false) {
      return;
    }
    let existing: Agent;
    try {
      existing = await getAgentExpanded(this.session.client, agentId);
    } catch (error) {
      this.notice(`Failed to load agent for editing: ${this.errorText(error)}`);
      this.tui.requestRender();
      return;
    }
    const gating = await this.ensureGating();
    const form = await this.runAgentForm(existing, gating);
    if (!form) {
      this.notice('Edit cancelled.');
      this.tui.requestRender();
      return;
    }
    try {
      const updated = await updateAgent(this.session.client, agentId, {
        provider: form.provider,
        model: form.model,
        name: form.name,
        description: form.description,
        instructions: form.instructions,
        tools: form.tools,
        artifacts: form.artifacts,
        conversation_starters: form.conversation_starters,
      });
      this.notice(
        `Updated "${updated.name ?? updated.id}" — now at version ${updated.version ?? '?'}.`,
      );
      this.reportDroppedTools(form.tools, updated.tools ?? []);
    } catch (error) {
      this.notice(`Failed to update agent: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private reportDroppedTools(sent: string[], returned: string[]): void {
    const dropped = droppedTools(sent, returned);
    if (dropped.length > 0) {
      this.notice(
        `Note: the server silently dropped ${dropped.length} unauthorized/unknown tool(s): ${dropped.join(', ')}.`,
      );
    }
  }

  private async runAgentForm(
    existing: Agent | null,
    gating: GatingInputs,
  ): Promise<AgentFormResult | null> {
    const name = await this.promptForValue('Agent name', {
      initial: existing?.name ?? '',
      hint: 'Enter to accept, Esc to cancel the whole form.',
    });
    if (name === null) {
      return null;
    }
    const description = await this.promptForValue('Short description (optional)', {
      initial: existing?.description ?? '',
    });
    if (description === null) {
      return null;
    }
    const instructions = await this.promptMultiline('System instructions (optional)', {
      initial: existing?.instructions ?? '',
    });
    if (instructions === null) {
      return null;
    }
    const providerModel = await this.selectProviderModel(existing?.provider, existing?.model);
    if (!providerModel) {
      return null;
    }
    const tools = await this.selectAgentTools(gating, existing?.tools ?? []);
    const artifacts = gating.capabilities.includes(AgentCapabilities.artifacts)
      ? await this.selectArtifacts(existing?.artifacts)
      : undefined;
    const starters = await this.promptMultiline('Conversation starters (optional, one per line)', {
      initial: (existing?.conversation_starters ?? []).join('\n'),
    });
    if (starters === null) {
      return null;
    }
    return {
      name: name.trim(),
      description: description.trim(),
      instructions,
      provider: providerModel.provider,
      model: providerModel.model,
      tools,
      artifacts,
      conversation_starters: this.parseStarters(starters),
    };
  }

  private parseStarters(text: string): string[] {
    return text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .slice(0, Constants.MAX_CONVO_STARTERS);
  }

  private async selectProviderModel(
    initialProvider?: AgentProvider | null,
    initialModel?: string | null,
  ): Promise<{ provider: string; model: string } | null> {
    const providers = mapEndpoints(this.config.endpointsConfig).filter(
      (endpoint) => !isAgentsEndpoint(endpoint),
    );
    if (providers.length === 0) {
      this.notice('No model-provider endpoints are configured to back an agent.');
      this.tui.requestRender();
      return null;
    }
    const providerItems: PickerItem<string>[] = providers.map((provider) => ({
      value: provider,
      label: provider === initialProvider ? `${provider} (current)` : provider,
      data: provider,
    }));
    const provider = await this.selectFromList<string>('Agent provider', providerItems);
    if (provider === null) {
      return null;
    }
    const models = this.config.modelsConfig[provider] ?? [];
    let model: string | null;
    if (models.length === 0) {
      model = await this.promptForValue(`Model id for ${provider}`, {
        initial: initialModel ?? '',
      });
    } else {
      const modelItems: PickerItem<string>[] = models.map((candidate) => ({
        value: candidate,
        label: candidate === initialModel ? `${candidate} (current)` : candidate,
        data: candidate,
      }));
      model = await this.selectFromList<string>(`Model for ${provider}`, modelItems);
    }
    if (model === null || model.trim() === '') {
      this.notice(
        'A model is required — using the current/first available value would be a guess.',
      );
      return null;
    }
    return { provider, model: model.trim() };
  }

  private async selectArtifacts(current?: ArtifactModes): Promise<ArtifactModes | undefined> {
    const choice = await this.selectFromList<string>('Artifacts mode', [
      { value: 'off', label: current ? 'Off (disable artifacts)' : 'Off', data: '' },
      { value: 'default', label: 'Default', data: ArtifactModes.DEFAULT },
      { value: 'shadcnui', label: 'shadcn/ui', data: ArtifactModes.SHADCNUI },
      { value: 'custom', label: 'Custom', data: ArtifactModes.CUSTOM },
    ]);
    if (choice === null) {
      return current;
    }
    return choice === '' ? undefined : (choice as ArtifactModes);
  }

  private async selectAgentTools(gating: GatingInputs, currentTools: string[]): Promise<string[]> {
    const capRows = agentCapabilityRows(
      gating.capabilities,
      gating.webSearchAuthenticated,
      currentTools,
    );
    const enabledCaps =
      capRows.length > 0
        ? await this.selectToggles('Capabilities (Space toggles · Esc done)', capRows)
        : new Set<string>();

    const mcpTools = await this.selectMcpTools(gating, currentTools);
    const preserved = this.preservedNonBuilderTools(currentTools);
    return [...enabledCaps, ...mcpTools, ...preserved];
  }

  /** Action tools survive edits untouched — the actions routes own them, not this form. */
  private preservedNonBuilderTools(currentTools: string[]): string[] {
    return currentTools.filter((tool) => tool.includes(actionDelimiter));
  }

  private async selectMcpTools(gating: GatingInputs, currentTools: string[]): Promise<string[]> {
    if (!mcpToolsAllowed(gating)) {
      return this.currentMcpTools(currentTools);
    }
    let servers: McpServerInfo[];
    try {
      servers = (await this.loadMcp()).servers;
    } catch {
      return this.currentMcpTools(currentTools);
    }
    if (servers.length === 0) {
      return this.currentMcpTools(currentTools);
    }
    const current = new Set(currentTools);
    const rows: ToggleRow[] = [];
    for (const server of servers) {
      const allToken = `${Constants.mcp_all}${Constants.mcp_delimiter}${server.name}`;
      rows.push({
        id: allToken,
        label: `${server.name}: attach ALL tools`,
        description: 'expands to every tool on this server at chat time',
        enabled: current.has(allToken),
        available: true,
      });
      for (const tool of server.tools ?? []) {
        rows.push({
          id: tool.pluginKey,
          label: `${server.name}: ${tool.name}`,
          description: tool.description,
          enabled: current.has(tool.pluginKey),
          available: true,
        });
      }
    }
    const enabled = await this.selectToggles('MCP tools (Space toggles · Esc done)', rows);
    return [...enabled];
  }

  /** MCP tool/token entries already on the agent, kept when MCP selection is unavailable. */
  private currentMcpTools(currentTools: string[]): string[] {
    return currentTools.filter((tool) => tool.includes(Constants.mcp_delimiter));
  }

  // --- agent actions from OpenAPI specs ----------------------------------

  private async manageActionsFlow(agentId: string): Promise<void> {
    const role = await this.agentAuthoringRole();
    if (role === false) {
      return;
    }
    const action = await this.selectFromList<string>('Actions', [
      { value: 'add', label: 'Add an action from an OpenAPI spec file', data: 'add' },
      { value: 'delete', label: 'Delete an existing action', data: 'delete' },
    ]);
    if (action === 'add') {
      await this.addActionFlow(agentId);
      return;
    }
    if (action === 'delete') {
      await this.deleteActionFlow(agentId);
    }
  }

  private async addActionFlow(agentId: string): Promise<void> {
    const specPath = await this.promptForValue('Path to the OpenAPI spec (.json / .yaml)', {
      hint: 'Absolute or relative to the current directory.',
    });
    if (specPath === null || specPath.trim() === '') {
      this.notice('No spec path given.');
      this.tui.requestRender();
      return;
    }
    let parsed;
    try {
      const raw = readFileSync(resolve(specPath.trim()), 'utf8');
      parsed = parseActionSpec(raw);
    } catch (error) {
      this.notice(`Could not read/parse the spec: ${this.errorText(error)}`);
      this.tui.requestRender();
      return;
    }
    this.notice(
      `Parsed ${parsed.operationIds.length} operation(s) from ${parsed.domain}: ${parsed.operationIds.join(', ')}.`,
    );
    const auth = await this.promptActionAuth();
    if (!auth) {
      this.notice('Action creation cancelled.');
      this.tui.requestRender();
      return;
    }
    try {
      const [agent, savedAction] = await createAction(this.session.client, agentId, {
        functions: parsed.functions,
        metadata: buildActionMetadata(parsed, auth),
      });
      const actionTools = (agent.tools ?? []).filter((tool) => tool.includes(actionDelimiter));
      this.notice(
        `Action bound (id ${savedAction.action_id}). New tools: ${actionTools.join(', ') || '(none surfaced)'}.`,
      );
    } catch (error) {
      this.notice(`Failed to add action: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private async promptActionAuth(): Promise<ActionAuthConfig | null> {
    const type = await this.selectFromList<AuthTypeEnum>('Action authentication', [
      { value: 'none', label: 'None (public API)', data: AuthTypeEnum.None },
      {
        value: 'service_http',
        label: 'API key (bearer / basic / custom header)',
        data: AuthTypeEnum.ServiceHttp,
      },
      { value: 'oauth', label: 'OAuth', data: AuthTypeEnum.OAuth },
    ]);
    if (type === null) {
      return null;
    }
    if (type === AuthTypeEnum.None) {
      return { type: AuthTypeEnum.None };
    }
    if (type === AuthTypeEnum.ServiceHttp) {
      const apiKey = await this.promptForValue('API key', { mask: true });
      if (apiKey === null) {
        return null;
      }
      const authorizationType = await this.selectFromList<AuthorizationTypeEnum>(
        'Authorization type',
        [
          { value: 'bearer', label: 'Bearer', data: AuthorizationTypeEnum.Bearer },
          { value: 'basic', label: 'Basic', data: AuthorizationTypeEnum.Basic },
          { value: 'custom', label: 'Custom header', data: AuthorizationTypeEnum.Custom },
        ],
      );
      if (authorizationType === null) {
        return null;
      }
      let customAuthHeader: string | undefined;
      if (authorizationType === AuthorizationTypeEnum.Custom) {
        const header = await this.promptForValue('Custom header name', { initial: 'X-Api-Key' });
        if (header === null) {
          return null;
        }
        customAuthHeader = header.trim();
      }
      return { type: AuthTypeEnum.ServiceHttp, apiKey, authorizationType, customAuthHeader };
    }
    const clientId = await this.promptForValue('OAuth client id', {});
    if (clientId === null) {
      return null;
    }
    const clientSecret = await this.promptForValue('OAuth client secret', { mask: true });
    if (clientSecret === null) {
      return null;
    }
    const authorizationUrl = await this.promptForValue('Authorization URL', {});
    if (authorizationUrl === null) {
      return null;
    }
    const clientUrl = await this.promptForValue('Token URL', {});
    if (clientUrl === null) {
      return null;
    }
    const scope = await this.promptForValue('Scope (space-separated)', {});
    if (scope === null) {
      return null;
    }
    return {
      type: AuthTypeEnum.OAuth,
      clientId: clientId.trim(),
      clientSecret,
      authorizationUrl: authorizationUrl.trim(),
      clientUrl: clientUrl.trim(),
      scope: scope.trim(),
      tokenExchangeMethod: TokenExchangeMethodEnum.DefaultPost,
    };
  }

  private async deleteActionFlow(agentId: string): Promise<void> {
    let actions: Action[];
    try {
      actions = (await listActions(this.session.client)).filter(
        (action) => action.agent_id === agentId,
      );
    } catch (error) {
      this.notice(`Failed to list actions: ${this.errorText(error)}`);
      this.tui.requestRender();
      return;
    }
    if (actions.length === 0) {
      this.notice('This agent has no actions to delete.');
      this.tui.requestRender();
      return;
    }
    const chosen = await this.selectFromList<Action>(
      'Delete which action?',
      actions.map((action) => ({
        value: action.action_id,
        label: action.metadata.domain ?? action.action_id,
        description: action.action_id,
        data: action,
      })),
    );
    if (!chosen) {
      return;
    }
    const confirmed = await this.confirm(`Delete action ${chosen.action_id}?`, { danger: true });
    if (!confirmed) {
      this.notice('Deletion cancelled.');
      this.tui.requestRender();
      return;
    }
    try {
      await deleteAction(this.session.client, agentId, chosen.action_id);
      this.notice(`Deleted action ${chosen.action_id}.`);
    } catch (error) {
      this.notice(`Failed to delete action: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  // --- versions & revert -------------------------------------------------

  private async versionsFlowByQuery(query: string): Promise<void> {
    const agent = query
      ? await this.resolveAgentByQuery(query)
      : await this.pickEditableAgent('Agent version history');
    if (agent) {
      await this.versionsFlow(agent.id, agent.name ?? agent.id);
    }
  }

  private async resolveAgentByQuery(query: string): Promise<Agent | null> {
    try {
      const page = await listAgents(this.session.client, {
        requiredPermission: AGENT_EDIT_PERMISSION,
        search: query,
      });
      const match =
        page.data.find((agent) => agent.id === query) ??
        page.data.find((agent) => (agent.name ?? '').toLowerCase() === query.toLowerCase()) ??
        page.data[0];
      if (!match) {
        this.notice(`No editable agent matches "${query}".`);
        this.tui.requestRender();
        return null;
      }
      return match;
    } catch (error) {
      this.notice(`Failed to look up agent: ${this.errorText(error)}`);
      this.tui.requestRender();
      return null;
    }
  }

  private async versionsFlow(agentId: string, label: string): Promise<void> {
    const role = await this.agentAuthoringRole();
    if (role === false) {
      return;
    }
    let versions;
    try {
      versions = await getAgentVersions(this.session.client, agentId);
    } catch (error) {
      this.notice(`Failed to load versions: ${this.errorText(error)}`);
      this.tui.requestRender();
      return;
    }
    if (versions.length === 0) {
      this.notice(`"${label}" has no version history yet.`);
      this.tui.requestRender();
      return;
    }
    const items: PickerItem<number>[] = versions.map((version, index) => {
      const changed = summarizeVersionChange(versions[index - 1], version).join(', ');
      const when = version.updatedAt
        ? new Date(version.updatedAt).toLocaleString()
        : 'unknown time';
      const marker = index === versions.length - 1 ? ' (current)' : '';
      return {
        value: String(index),
        label: `v${index}${marker} — ${when}`,
        description: `changed: ${changed}`,
        data: index,
      };
    });
    const index = await this.selectFromList<number>(`${label} — version history`, items);
    if (index === null) {
      return;
    }
    if (index === versions.length - 1) {
      this.notice('That is already the current state — nothing to revert.');
      this.tui.requestRender();
      return;
    }
    const confirmed = await this.confirm(
      `Revert to v${index}? This applies the old snapshot as the current state and does NOT add a new version entry.`,
      { danger: true },
    );
    if (!confirmed) {
      this.notice('Revert cancelled.');
      this.tui.requestRender();
      return;
    }
    try {
      const reverted = await revertAgentVersion(this.session.client, agentId, index);
      this.notice(`Reverted "${reverted.name ?? reverted.id}" to v${index}.`);
    } catch (error) {
      this.notice(`Failed to revert: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private async duplicateAgentFlow(agentId: string): Promise<void> {
    const role = await this.agentAuthoringRole();
    if (role === false) {
      return;
    }
    try {
      const { agent, actions } = await duplicateAgent(this.session.client, agentId);
      this.notice(
        `Duplicated to "${agent.name ?? agent.id}" (${agent.id}) with ${actions.length} action(s). ` +
          'Any action credentials must be re-entered.',
      );
    } catch (error) {
      this.notice(`Failed to duplicate: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private async deleteAgentFlow(agent: Agent): Promise<void> {
    const role = await this.agentAuthoringRole();
    if (role === false) {
      return;
    }
    const confirmed = await this.confirm(`Delete agent "${agent.name ?? agent.id}"?`, {
      danger: true,
    });
    if (!confirmed) {
      this.notice('Deletion cancelled.');
      this.tui.requestRender();
      return;
    }
    try {
      await deleteAgent(this.session.client, agent.id);
      this.notice(`Deleted agent "${agent.name ?? agent.id}".`);
      if (this.selection.agentId === agent.id) {
        this.newConversation();
      }
    } catch (error) {
      this.notice(`Failed to delete agent: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  // --- account & usage ---------------------------------------------------

  private async whoami(): Promise<void> {
    try {
      const user = await getCurrentUser(this.session.client);
      const favorites = user.favorites?.length ?? 0;
      const skills = user.skillStates ? Object.keys(user.skillStates).length : 0;
      this.notice(`${user.name || user.username || '(unnamed)'} · ${user.email} · id ${user.id}`);
      this.notice(
        `provider ${user.provider} · role ${user.role} · ${favorites} favorite(s) · ${skills} skill state(s)`,
      );
    } catch (error) {
      this.notice(`Failed to load account: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private async balanceCommand(): Promise<void> {
    try {
      const result = await getBalance(this.session.client);
      if (result.status === 'disabled') {
        this.notice('Balance tracking is disabled on this backend.');
      } else if (result.status === 'none') {
        this.notice('No balance record exists for your account.');
      } else {
        this.notice(this.balanceSummary(result.balance));
      }
    } catch (error) {
      this.notice(`Failed to load balance: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private balanceSummary(balance: BalanceInfo): string {
    const credits = `${balance.tokenCredits.toLocaleString()} token credits`;
    if (!balance.autoRefillEnabled) {
      return `${credits} · auto-refill off`;
    }
    return (
      `${credits} · auto-refill ${balance.refillAmount ?? 0} every ` +
      `${balance.refillIntervalValue ?? 0} ${balance.refillIntervalUnit ?? ''}`.trim()
    );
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

  private parseResumeFilter(args?: string): { params: ListConversationsParams; label: string } {
    const trimmed = (args ?? '').trim();
    if (trimmed === '') {
      return { params: {}, label: 'Resume conversation' };
    }
    if (trimmed === 'archived') {
      return { params: { isArchived: true }, label: 'Resume (archived)' };
    }
    const tokens = trimmed.split(/\s+/);
    if (tokens[0] === 'tag') {
      const tag = tokens.slice(1).join(' ').trim();
      if (tag) {
        return { params: { tags: [tag] }, label: `Resume (tag: ${tag})` };
      }
    }
    return { params: { search: trimmed }, label: `Resume (search: ${trimmed})` };
  }

  private async showResumePicker(args?: string): Promise<void> {
    const { params, label } = this.parseResumeFilter(args);
    if (params.search) {
      const enabled = await searchEnabled(this.session.client).catch(() => false);
      if (!enabled) {
        this.notice('Server search is disabled — filtering the loaded list by title instead.');
        delete params.search;
      }
    }

    let cursor: string | undefined;
    let loading = false;
    const seen = new Set<string>();
    const collected: PickerItem<string>[] = [];
    const picker = new Picker<string>(label, [], selectListTheme);
    picker.onCancel = () => this.restoreEditor();
    picker.onSubmit = (item) => {
      this.restoreEditor();
      void this.resumeConversation(item.data);
    };

    const loadPage = async (): Promise<void> => {
      if (loading) {
        return;
      }
      loading = true;
      try {
        const page = await listConversations(this.session.client, { limit: 25, cursor, ...params });
        for (const convo of page.conversations) {
          const id = convo.conversationId ?? '';
          if (id === '' || seen.has(id)) {
            continue;
          }
          seen.add(id);
          collected.push({
            value: id,
            label: this.resumeLabel(convo),
            description: convo.endpoint ?? undefined,
            data: id,
          });
        }
        cursor = page.nextCursor ?? undefined;
        picker.setTitle(`${label} · ${collected.length} loaded`);
        picker.setItems(collected, cursor ? 'Load more…' : null);
        this.tui.requestRender();
      } catch (error) {
        this.restoreEditor();
        this.notice(`Failed to list conversations: ${this.errorText(error)}`);
      } finally {
        loading = false;
      }
    };

    picker.onLoadMore = () => void loadPage();
    this.swapEditor(picker, picker);
    await loadPage();
    if (collected.length === 0) {
      this.restoreEditor();
      this.notice(
        params.search
          ? `No conversations match "${params.search}".`
          : 'No conversations to resume.',
      );
    }
  }

  private resumeLabel(convo: MinimalConversation & { pinned?: boolean }): string {
    const pin = convo.pinned ? '📌 ' : '';
    return `${pin}${convo.title ?? '(untitled)'}`;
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
    this.pendingEditParent = undefined;
    this.queuedSteers.clear();
    this.lastSteerId = null;
    this.status.totals = emptyTotals();
    this.status.gauge = null;
    this.applySelection(this.selectionFromConversation(convo));
    this.refreshTemporary();
    this.useToolsState(conversationId);

    this.chatContainer.clear();
    this.clearPendingAttachments();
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

  // --- M4: conversation management ---------------------------------------

  private requireActive(): string | null {
    if (!this.conversationId) {
      this.notice('No active conversation — start one or /resume first.');
      this.tui.requestRender();
      return null;
    }
    return this.conversationId;
  }

  private confirm(message: string, options: { danger?: boolean } = {}): Promise<boolean> {
    return new Promise((resolve) => {
      const prompt = new ConfirmPrompt(message, options);
      prompt.onConfirm = () => {
        this.restoreEditor();
        resolve(true);
      };
      prompt.onCancel = () => {
        this.restoreEditor();
        resolve(false);
      };
      this.swapEditor(prompt, prompt);
    });
  }

  private async rename(title: string): Promise<void> {
    const id = this.requireActive();
    if (!id) {
      return;
    }
    const trimmed = title.trim();
    if (trimmed === '') {
      this.notice('Usage: /rename <new title>');
      this.tui.requestRender();
      return;
    }
    try {
      const updated = await renameConversation(this.session.client, id, trimmed);
      this.setTitle(updated.title ?? trimmed);
      this.notice(`Renamed to "${updated.title ?? trimmed}".`);
    } catch (error) {
      this.notice(`Rename failed: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private async archive(archived: boolean): Promise<void> {
    const id = this.requireActive();
    if (!id) {
      return;
    }
    try {
      await archiveConversation(this.session.client, id, archived);
      this.notice(
        archived
          ? 'Archived — hidden from the default list (see /resume archived).'
          : 'Unarchived.',
      );
    } catch (error) {
      this.notice(`${archived ? 'Archive' : 'Unarchive'} failed: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private async pin(pinned: boolean): Promise<void> {
    const id = this.requireActive();
    if (!id) {
      return;
    }
    try {
      await pinConversation(this.session.client, id, pinned);
      this.notice(pinned ? 'Pinned.' : 'Unpinned.');
    } catch (error) {
      this.notice(`${pinned ? 'Pin' : 'Unpin'} failed: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private async deleteCommand(args: string): Promise<void> {
    if (args.trim() === 'all') {
      await this.deleteAllFlow();
      return;
    }
    const id = this.requireActive();
    if (!id) {
      return;
    }
    const confirmed = await this.confirm(
      `Delete "${this.currentTitle ?? id}"? This cannot be undone.`,
      { danger: true },
    );
    if (!confirmed) {
      this.notice('Delete cancelled.');
      this.tui.requestRender();
      return;
    }
    try {
      const result = await deleteConversation(this.session.client, id);
      this.notice(`Deleted (${result.messages?.deletedCount ?? 0} messages removed).`);
    } catch (error) {
      if (httpStatus(error) === 500) {
        this.notice('Delete returned 500 — the conversation may already be gone.');
      } else {
        this.notice(`Delete failed: ${this.errorText(error)}`);
        this.tui.requestRender();
        return;
      }
    }
    this.newConversation();
  }

  private async deleteAllFlow(): Promise<void> {
    const phrase = 'delete all conversations';
    const typed = await this.promptForValue(`Type EXACTLY "${phrase}" to wipe ALL conversations`, {
      hint: 'This permanently deletes every conversation and its shared links. Esc to cancel.',
    });
    if (typed === null || typed.trim() !== phrase) {
      this.notice('Delete-all cancelled (phrase did not match).');
      this.tui.requestRender();
      return;
    }
    try {
      const result = await deleteAllConversations(this.session.client);
      this.notice(`Deleted all conversations (${result.deletedCount ?? 0} removed).`);
    } catch (error) {
      if (httpStatus(error) === 500) {
        this.notice('Delete-all returned 500 — you may have had no conversations.');
      } else {
        this.notice(`Delete-all failed: ${this.errorText(error)}`);
        this.tui.requestRender();
        return;
      }
    }
    this.newConversation();
  }

  private async fork(): Promise<void> {
    const id = this.requireActive();
    if (!id) {
      return;
    }
    const target = this.parentMessageId;
    if (!target) {
      this.notice('Nothing to fork — this conversation has no messages yet.');
      this.tui.requestRender();
      return;
    }
    const option = await this.selectFromList<ForkOptions>('Fork: which messages?', [
      {
        value: ForkOptions.DIRECT_PATH,
        label: 'Direct path — the ancestor chain to the current message',
        data: ForkOptions.DIRECT_PATH,
      },
      {
        value: ForkOptions.INCLUDE_BRANCHES,
        label: 'Include branches — the path plus sibling branches along it',
        data: ForkOptions.INCLUDE_BRANCHES,
      },
      {
        value: ForkOptions.TARGET_LEVEL,
        label: 'Target level — path, siblings, and all descendants (default)',
        data: ForkOptions.TARGET_LEVEL,
      },
    ]);
    if (option === null) {
      this.notice('Fork cancelled.');
      this.tui.requestRender();
      return;
    }
    const split = await this.confirm('Split at the current message (re-root the tree here)?');
    try {
      const forked = await forkConversation(this.session.client, {
        conversationId: id,
        messageId: target,
        option,
        splitAtTarget: split,
        latestMessageId: split ? target : undefined,
      });
      this.notice(`Forked into a new conversation (${forked.messages.length} messages). Opening…`);
      await this.resumeConversation(forked.conversation.conversationId ?? '');
    } catch (error) {
      this.notice(this.forkBudgetMessage(error, 'Fork'));
      this.tui.requestRender();
    }
  }

  private async duplicate(): Promise<void> {
    const id = this.requireActive();
    if (!id) {
      return;
    }
    try {
      const dup = await duplicateConversation(this.session.client, id);
      this.notice(`Duplicated (${dup.messages.length} messages). Opening the copy…`);
      await this.resumeConversation(dup.conversation.conversationId ?? '');
    } catch (error) {
      this.notice(this.forkBudgetMessage(error, 'Duplicate'));
      this.tui.requestRender();
    }
  }

  private forkBudgetMessage(error: unknown, action: string): string {
    if (httpStatus(error) === 429) {
      return `${action} rate limit hit (7/min shared between fork and duplicate). Wait a moment and retry.`;
    }
    return `${action} failed: ${this.errorText(error)}`;
  }

  private async requireBookmarks(): Promise<boolean> {
    const gating = await this.ensureGating();
    if (!roleHasPermission(gating.role, PermissionTypes.BOOKMARKS, Permissions.USE)) {
      this.notice('Tags require the BOOKMARKS permission, which your role lacks.');
      this.tui.requestRender();
      return false;
    }
    return true;
  }

  private async tagActive(): Promise<void> {
    const id = this.requireActive();
    if (!id) {
      return;
    }
    if (!(await this.requireBookmarks())) {
      return;
    }
    let tags: TConversationTag[];
    let convo: TConversation;
    try {
      [tags, convo] = await Promise.all([
        listTags(this.session.client),
        getConversation(this.session.client, id),
      ]);
    } catch (error) {
      this.notice(`Failed to load tags: ${this.errorText(error)}`);
      this.tui.requestRender();
      return;
    }
    const current = new Set(convo.tags ?? []);
    const NEW_ROW = '__new_tag__';
    const rows: ToggleRow[] = [
      { id: NEW_ROW, label: '＋ Create a new tag…', enabled: false, available: true },
      ...tags.map((tag) => ({
        id: tag.tag,
        label: tag.tag,
        description: tag.description,
        enabled: current.has(tag.tag),
        available: true,
      })),
    ];
    const selected = new Set(current);
    let createNew = false;
    const picker = new TogglePicker('Tags for this conversation', rows, settingsListTheme);
    picker.onToggle = (rowId, enabled) => {
      if (rowId === NEW_ROW) {
        createNew = enabled;
        return;
      }
      if (enabled) {
        selected.add(rowId);
      } else {
        selected.delete(rowId);
      }
    };
    picker.onClose = () => {
      this.restoreEditor();
      void this.applyTagSelection(id, selected, createNew);
    };
    this.swapEditor(picker, picker);
  }

  private async applyTagSelection(
    id: string,
    selected: Set<string>,
    createNew: boolean,
  ): Promise<void> {
    const finalTags = new Set(selected);
    if (createNew) {
      const name = await this.promptForValue('New tag name', {
        hint: 'Enter to create + apply, Esc to skip.',
      });
      if (name && name.trim() !== '') {
        finalTags.add(name.trim());
      }
    }
    try {
      const result = await setConversationTags(this.session.client, id, [...finalTags]);
      this.notice(result.length > 0 ? `Tags set: ${result.join(', ')}.` : 'All tags removed.');
    } catch (error) {
      this.notice(`Failed to update tags: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private async manageTags(): Promise<void> {
    if (!(await this.requireBookmarks())) {
      return;
    }
    let tags: TConversationTag[];
    try {
      tags = await listTags(this.session.client);
    } catch (error) {
      this.notice(`Failed to load tags: ${this.errorText(error)}`);
      this.tui.requestRender();
      return;
    }
    if (tags.length === 0) {
      this.notice('You have no tags yet — add one with /tag.');
      this.tui.requestRender();
      return;
    }
    const tag = await this.selectFromList<TConversationTag>(
      'Manage tags',
      tags.map((entry) => ({
        value: entry.tag,
        label: entry.tag,
        description: `${entry.count} convo(s)${entry.description ? ` · ${entry.description}` : ''}`,
        data: entry,
      })),
    );
    if (!tag) {
      return;
    }
    const action = await this.selectFromList<string>(`Tag "${tag.tag}"`, [
      { value: 'rename', label: 'Rename', data: 'rename' },
      { value: 'delete', label: 'Delete (removes it from all conversations)', data: 'delete' },
    ]);
    if (action === 'rename') {
      await this.renameTag(tag);
      return;
    }
    if (action === 'delete') {
      await this.deleteTagFlow(tag);
    }
  }

  private async renameTag(tag: TConversationTag): Promise<void> {
    const name = await this.promptForValue(`Rename "${tag.tag}" to`, { initial: tag.tag });
    if (!name || name.trim() === '' || name.trim() === tag.tag) {
      this.notice('Rename cancelled.');
      this.tui.requestRender();
      return;
    }
    try {
      await updateTag(this.session.client, tag.tag, { tag: name.trim() });
      this.notice(`Renamed tag to "${name.trim()}".`);
    } catch (error) {
      this.notice(
        `Rename failed (a tag with that name may already exist): ${this.errorText(error)}`,
      );
    }
    this.tui.requestRender();
  }

  private async deleteTagFlow(tag: TConversationTag): Promise<void> {
    const ok = await this.confirm(
      `Delete tag "${tag.tag}"? It will be removed from all conversations.`,
      { danger: true },
    );
    if (!ok) {
      this.notice('Delete cancelled.');
      this.tui.requestRender();
      return;
    }
    try {
      await deleteTag(this.session.client, tag.tag);
      this.notice(`Deleted tag "${tag.tag}".`);
    } catch (error) {
      this.notice(`Delete failed: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private async share(args: string): Promise<void> {
    const [sub] = args.trim().split(/\s+/);
    if (sub === 'list') {
      await this.shareList();
      return;
    }
    if (sub === 'revoke') {
      await this.shareRevoke();
      return;
    }
    if (sub === 'refresh') {
      await this.shareRefresh();
      return;
    }
    await this.shareCreate();
  }

  private async shareCreate(): Promise<void> {
    const id = this.requireActive();
    if (!id) {
      return;
    }
    try {
      const existing = await getShareLink(this.session.client, id);
      if (existing.success && existing.shareId) {
        this.notice(`Already shared: ${shareUrl(this.session.baseURL, existing.shareId)}`);
        this.notice('Use /share refresh to rotate the link, or /share revoke to delete it.');
        this.tui.requestRender();
        return;
      }
      const created = await createShareLink(this.session.client, id, {
        targetMessageId: this.parentMessageId ?? undefined,
      });
      this.notice(`Shared: ${shareUrl(this.session.baseURL, created.shareId)}`);
      this.notice(
        'Anonymous viewing also needs ALLOW_SHARED_LINKS_PUBLIC=true on the server; ' +
          'otherwise only signed-in users with access can open it.',
      );
    } catch (error) {
      if (httpStatus(error) === 403) {
        this.notice('Your role lacks permission to create share links.');
      } else {
        this.notice(`Share failed: ${this.errorText(error)}`);
      }
    }
    this.tui.requestRender();
  }

  private async shareList(): Promise<void> {
    try {
      const { links } = await listShareLinks(this.session.client, { pageSize: 25 });
      if (links.length === 0) {
        this.notice('You have no share links.');
        this.tui.requestRender();
        return;
      }
      const chosen = await this.selectFromList<string>(
        'Your share links (Enter to print the URL)',
        links.map((link) => ({
          value: link.shareId,
          label: link.title || link.conversationId,
          description: shareUrl(this.session.baseURL, link.shareId),
          data: link.shareId,
        })),
      );
      if (chosen) {
        this.notice(shareUrl(this.session.baseURL, chosen));
      }
    } catch (error) {
      this.notice(`Failed to list share links: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private async shareRevoke(): Promise<void> {
    try {
      const { links } = await listShareLinks(this.session.client, { pageSize: 25 });
      if (links.length === 0) {
        this.notice('You have no share links to revoke.');
        this.tui.requestRender();
        return;
      }
      const shareId = await this.selectFromList<string>(
        'Revoke which share link?',
        links.map((link) => ({
          value: link.shareId,
          label: link.title || link.conversationId,
          description: shareUrl(this.session.baseURL, link.shareId),
          data: link.shareId,
        })),
      );
      if (!shareId) {
        return;
      }
      const ok = await this.confirm('Revoke this share link? Its public URL will stop working.', {
        danger: true,
      });
      if (!ok) {
        this.notice('Revoke cancelled.');
        this.tui.requestRender();
        return;
      }
      await deleteShareLink(this.session.client, shareId);
      this.notice('Share link revoked.');
    } catch (error) {
      this.notice(`Revoke failed: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private async shareRefresh(): Promise<void> {
    const id = this.requireActive();
    if (!id) {
      return;
    }
    try {
      const existing = await getShareLink(this.session.client, id);
      if (!existing.success || !existing.shareId) {
        this.notice('This conversation has no share link yet — use /share to create one.');
        this.tui.requestRender();
        return;
      }
      const rotated = await updateShareLink(this.session.client, existing.shareId, {
        targetMessageId: this.parentMessageId ?? undefined,
      });
      this.notice('Refreshed the share link — the OLD URL is now invalid.');
      this.notice(`New URL: ${shareUrl(this.session.baseURL, rotated.shareId)}`);
    } catch (error) {
      this.notice(`Refresh failed: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private async search(args: string): Promise<void> {
    const trimmed = args.trim();
    if (trimmed === '') {
      this.notice('Usage: /search <query>  ·  /search messages <query>');
      this.tui.requestRender();
      return;
    }
    const enabled = await searchEnabled(this.session.client).catch(() => false);
    if (!enabled) {
      this.notice('Search is disabled on this backend (SEARCH / ClickHouse off).');
      this.tui.requestRender();
      return;
    }
    const tokens = trimmed.split(/\s+/);
    if (tokens[0] === 'messages') {
      await this.searchMessagesFlow(tokens.slice(1).join(' ').trim());
      return;
    }
    await this.searchConvosFlow(trimmed);
  }

  private async searchConvosFlow(query: string): Promise<void> {
    if (query === '') {
      this.notice('Provide a search query.');
      this.tui.requestRender();
      return;
    }
    try {
      const { conversations } = await searchConversations(this.session.client, query);
      if (conversations.length === 0) {
        this.notice(`No conversations match "${query}".`);
        this.tui.requestRender();
        return;
      }
      const id = await this.selectFromList<string>(
        `Conversation search: "${query}"`,
        conversations.map((convo) => ({
          value: convo.conversationId ?? '',
          label: convo.title ?? '(untitled)',
          description: convo.endpoint ?? undefined,
          data: convo.conversationId ?? '',
        })),
      );
      if (id) {
        void this.resumeConversation(id);
      }
    } catch (error) {
      this.notice(`Search failed: ${this.errorText(error)}`);
      this.tui.requestRender();
    }
  }

  private async searchMessagesFlow(query: string): Promise<void> {
    if (query === '') {
      this.notice('Provide a search query.');
      this.tui.requestRender();
      return;
    }
    try {
      const { messages } = await searchMessages(this.session.client, query);
      if (messages.length === 0) {
        this.notice(`No messages match "${query}".`);
        this.tui.requestRender();
        return;
      }
      const conversationId = await this.selectFromList<string>(
        `Message search: "${query}" (${messages.length} hits)`,
        messages.map((hit) => ({
          value: hit.messageId,
          label: this.messageHitLabel(hit),
          description: hit.title ?? hit.conversationId ?? undefined,
          data: hit.conversationId ?? '',
        })),
      );
      if (conversationId) {
        void this.resumeConversation(conversationId);
      }
    } catch (error) {
      this.notice(`Search failed: ${this.errorText(error)}`);
      this.tui.requestRender();
    }
  }

  private messageHitLabel(hit: MessageSearchHit): string {
    const who = hit.isCreatedByUser ? 'you' : 'assistant';
    const text = (hit.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    return `[${who}] ${text || '(no text)'}`;
  }

  private async exportActive(args: string): Promise<void> {
    const id = this.requireActive();
    if (!id) {
      return;
    }
    try {
      const [convo, messages] = await Promise.all([
        getConversation(this.session.client, id),
        getMessages(this.session.client, id),
      ]);
      const doc = serializeConversation(convo, messages);
      const path = this.resolveExportPath(args.trim(), convo);
      writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
      this.notice(
        `Exported ${messages.length} messages to ${path} (re-import: librecode import ${path}).`,
      );
    } catch (error) {
      this.notice(`Export failed: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private resolveExportPath(arg: string, convo: TConversation): string {
    if (arg) {
      return resolve(arg);
    }
    const slug =
      (convo.title ?? convo.conversationId ?? 'conversation')
        .replace(/[^a-z0-9]+/gi, '-')
        .replace(/^-+|-+$/g, '')
        .toLowerCase() || 'conversation';
    return resolve(process.cwd(), `${slug}.json`);
  }

  // --- M5: files, attachments, downloads ---------------------------------

  private async ensureFileConfig(): Promise<FileConfig> {
    if (this.fileConfig) {
      return this.fileConfig;
    }
    this.fileConfig = await getFileConfig(this.session.client);
    return this.fileConfig;
  }

  private renderAttachBar(): void {
    this.attachBarContainer.clear();
    if (this.pendingAttachments.length === 0) {
      return;
    }
    const summary = this.pendingAttachments
      .map((pending) => `${pending.file.filename} [${pending.intent.label}]`)
      .join(', ');
    this.attachBarContainer.addChild(
      new Text(gray(`📎 attached (${this.pendingAttachments.length}): ${summary}`), 1, 0),
    );
    this.attachBarContainer.addChild(
      new Text(gray('   sent with your next message · /attach to remove'), 1, 0),
    );
  }

  private clearPendingAttachments(): void {
    this.pendingAttachments.length = 0;
    this.renderAttachBar();
  }

  private async attach(args: string): Promise<void> {
    const trimmed = args.trim();
    if (trimmed === '') {
      this.managePendingAttachments();
      return;
    }
    const path = this.resolveLocalPath(trimmed);
    if (!existsSync(path)) {
      this.notice(`No file at ${path}.`);
      this.tui.requestRender();
      return;
    }
    let content: Buffer;
    try {
      content = readFileSync(path);
    } catch (error) {
      this.notice(`Could not read ${path}: ${this.errorText(error)}`);
      this.tui.requestRender();
      return;
    }
    const filename = basename(path);
    const contentType = guessContentType(filename);
    const dimensions = contentType.startsWith('image/') ? probeImageDimensions(content) : null;
    const isImage = dimensions !== null;

    const intent = await this.selectFromList<AttachIntent>(
      `Attach "${filename}" (${formatBytes(content.length)}) as…`,
      attachIntentOptions(isImage),
    );
    if (!intent) {
      this.notice('Attachment cancelled.');
      this.tui.requestRender();
      return;
    }
    await this.uploadAttachment({ content, filename, contentType, dimensions, intent });
  }

  private resolveLocalPath(input: string): string {
    const expanded = input.startsWith('~') ? join(homedir(), input.slice(1)) : input;
    return resolve(expanded);
  }

  private async uploadAttachment(params: {
    content: Buffer;
    filename: string;
    contentType: string;
    dimensions: { width: number; height: number } | null;
    intent: AttachIntent;
  }): Promise<void> {
    const { content, filename, contentType, dimensions, intent } = params;
    const endpoint = this.selection.endpoint;
    try {
      const config = await this.ensureFileConfig();
      const limit = checkUploadLimits(config, endpoint, {
        type: contentType,
        bytes: content.length,
      });
      if (!limit.ok) {
        this.notice(limit.reason ?? 'Upload rejected by the file limits.');
        this.tui.requestRender();
        return;
      }
      if (this.pendingAttachments.length >= fileCountLimit(config, endpoint)) {
        this.notice(
          `Too many attachments — ${endpoint} allows ${fileCountLimit(config, endpoint)}.`,
        );
        this.tui.requestRender();
        return;
      }
    } catch (error) {
      this.notice(`Could not load file limits: ${this.errorText(error)}`);
      this.tui.requestRender();
      return;
    }

    this.notice(`Uploading ${filename}…`);
    this.tui.requestRender();
    try {
      const { file } = await uploadFile(this.session.baseURL, this.session.token, {
        content,
        filename,
        contentType,
        endpoint,
        endpointType: this.selection.endpointType,
        width: intent.image ? (dimensions?.width ?? undefined) : undefined,
        height: intent.image ? (dimensions?.height ?? undefined) : undefined,
        toolResource: intent.toolResource,
        conversationId: this.conversationId,
        agentId: this.selection.agentId,
        isTemporary: this.conversationId ? this.activeConversationTemporary : this.pendingTemporary,
      });
      this.pendingAttachments.push({ file, intent });
      this.renderAttachBar();
      const embedded = file.embedded ? ' (embedded for retrieval)' : '';
      this.notice(`Attached ${file.filename} as ${intent.label}${embedded}.`);
    } catch (error) {
      this.notice(`Upload failed: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private managePendingAttachments(): void {
    if (this.pendingAttachments.length === 0) {
      this.notice('No pending attachments. Use /attach <path> to add one.');
      this.tui.requestRender();
      return;
    }
    const items: PickerItem<number>[] = this.pendingAttachments.map((pending, index) => ({
      value: String(index),
      label: `Remove ${pending.file.filename}`,
      description: `${pending.intent.label} · ${formatBytes(pending.file.bytes)}`,
      data: index,
    }));
    items.push({
      value: 'clear',
      label: 'Remove ALL pending attachments',
      description: '',
      data: -1,
    });
    void this.selectFromList<number>('Pending attachments', items).then((index) => {
      if (index === null) {
        return;
      }
      if (index < 0) {
        this.clearPendingAttachments();
        this.notice('Cleared pending attachments.');
      } else {
        const [removed] = this.pendingAttachments.splice(index, 1);
        this.renderAttachBar();
        this.notice(removed ? `Removed ${removed.file.filename}.` : 'Nothing removed.');
      }
      this.tui.requestRender();
    });
  }

  private async showFilesManager(): Promise<void> {
    let files: TFile[];
    try {
      files = await listFiles(this.session.client);
    } catch (error) {
      this.notice(`Failed to list files: ${this.errorText(error)}`);
      this.tui.requestRender();
      return;
    }
    if (files.length === 0) {
      this.notice('You have no uploaded files.');
      this.tui.requestRender();
      return;
    }
    const sorted = [...files].sort((a, b) => this.fileTime(b) - this.fileTime(a));
    const chosen = await this.pagedFilePicker(sorted);
    if (!chosen) {
      return;
    }
    await this.fileActions(chosen);
  }

  private fileTime(file: TFile): number {
    const value = file.createdAt ?? file.updatedAt;
    return value ? new Date(value).getTime() : 0;
  }

  private pagedFilePicker(files: TFile[]): Promise<TFile | null> {
    const pageSize = 25;
    return new Promise((resolve) => {
      let shown = 0;
      const collected: PickerItem<TFile>[] = [];
      const picker = new Picker<TFile>(`Your files (${files.length})`, [], selectListTheme);
      picker.onCancel = () => {
        this.restoreEditor();
        resolve(null);
      };
      picker.onSubmit = (item) => {
        this.restoreEditor();
        resolve(item.data);
      };
      const loadMore = (): void => {
        for (const file of files.slice(shown, shown + pageSize)) {
          const date = file.createdAt ? new Date(file.createdAt).toISOString().slice(0, 10) : '';
          collected.push({
            value: file.file_id,
            label: file.filename,
            description: `${file.type} · ${formatBytes(file.bytes)}${date ? ` · ${date}` : ''}`,
            data: file,
          });
        }
        shown = Math.min(shown + pageSize, files.length);
        picker.setItems(collected, shown < files.length ? 'Load more…' : null);
        this.tui.requestRender();
      };
      picker.onLoadMore = () => loadMore();
      loadMore();
      this.swapEditor(picker, picker);
    });
  }

  private async fileActions(file: TFile): Promise<void> {
    const action = await this.selectFromList<string>(`"${file.filename}"`, [
      { value: 'download', label: 'Download to ~/Downloads/librecode', data: 'download' },
      { value: 'delete', label: 'Delete (removes from storage + vector DB)', data: 'delete' },
    ]);
    if (action === 'download') {
      await this.downloadFileRecord(file);
      return;
    }
    if (action === 'delete') {
      await this.deleteFileRecord(file);
    }
  }

  private async downloadFileRecord(file: TFile): Promise<void> {
    try {
      const path = await downloadToDir(
        this.session.baseURL,
        this.session.token,
        this.session.user?.id ?? 'me',
        file,
        downloadDir(),
      );
      this.notice(`Downloaded to ${path}.`);
    } catch (error) {
      this.notice(`Download failed: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private async deleteFileRecord(file: TFile): Promise<void> {
    const ok = await this.confirm(`Delete "${file.filename}"? This cannot be undone.`, {
      danger: true,
    });
    if (!ok) {
      this.notice('Delete cancelled.');
      this.tui.requestRender();
      return;
    }
    try {
      await deleteFiles(this.session.client, [file]);
      this.notice(`Deleted ${file.filename}.`);
    } catch (error) {
      this.notice(`Delete failed: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private async handleAttachment(attachment: TAttachment): Promise<void> {
    if (attachment.type === Tools.memory) {
      const memory = attachment[Tools.memory];
      const kind = memory?.type ?? 'update';
      this.notice(`🧠 memory ${kind}: ${memory?.key ?? '(key)'}`);
      if (memory && this.memoriesCache) {
        const patched = applyMemoryArtifact({
          memoryArtifact: memory,
          currentData: this.memoriesCache,
        });
        if (patched) {
          this.memoriesCache = patched;
        }
      }
      this.tui.requestRender();
      return;
    }
    if (attachment.type === Tools.web_search || attachment.type === Tools.file_search) {
      const block = renderCitations(attachment);
      if (block) {
        this.notice(block);
        this.tui.requestRender();
      }
      return;
    }
    await this.saveGeneratedAttachment(attachment);
  }

  private async saveGeneratedAttachment(attachment: TAttachment): Promise<void> {
    const file = attachment as Partial<TFile>;
    if (!file.file_id || !file.filepath) {
      this.notice(`attachment: ${file.filename ?? 'file'}`);
      this.tui.requestRender();
      return;
    }
    if (file.status === 'pending') {
      if (!this.announcedPendingAttachments.has(file.file_id)) {
        this.announcedPendingAttachments.add(file.file_id);
        this.notice(`Generating ${file.filename ?? 'file'}…`);
        this.tui.requestRender();
      }
      return;
    }
    if (file.status === 'failed') {
      this.notice(`Generation failed for ${file.filename ?? file.file_id}.`);
      this.tui.requestRender();
      return;
    }
    if (this.downloadedAttachments.has(file.file_id)) {
      return;
    }
    this.downloadedAttachments.add(file.file_id);
    try {
      const path = await downloadToDir(
        this.session.baseURL,
        this.session.token,
        this.session.user?.id ?? 'me',
        file,
        downloadDir(),
      );
      this.notice(`Saved ${file.filename ?? 'attachment'} → ${path}`);
    } catch (error) {
      this.downloadedAttachments.delete(file.file_id);
      this.notice(`Could not save attachment: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  // --- M5 part 2: prompts library ----------------------------------------

  private promptsInterfaceEnabled(): boolean {
    const prompts = this.config.startupConfig.interface?.prompts;
    if (prompts === false) {
      return false;
    }
    if (typeof prompts === 'object' && prompts.use === false) {
      return false;
    }
    return true;
  }

  private async requirePrompts(): Promise<boolean> {
    if (!this.promptsInterfaceEnabled()) {
      this.notice('The prompt library is disabled by the server (interface.prompts).');
      this.tui.requestRender();
      return false;
    }
    const gating = await this.ensureGating();
    if (!roleHasPermission(gating.role, PermissionTypes.PROMPTS, Permissions.USE)) {
      this.notice('The prompt library needs the PROMPTS permission, which your role lacks.');
      this.tui.requestRender();
      return false;
    }
    return true;
  }

  private async showPromptsLibrary(args: string): Promise<void> {
    if (!(await this.requirePrompts())) {
      return;
    }
    const search = args.trim();
    let cursor: string | undefined;
    let loading = false;
    const seen = new Set<string>();
    const collected: PickerItem<TPromptGroup>[] = [];
    const picker = new Picker<TPromptGroup>('Prompt library', [], selectListTheme);
    picker.onCancel = () => this.restoreEditor();
    picker.onSubmit = (item) => {
      this.restoreEditor();
      void this.usePromptGroup(item.data);
    };

    const loadPage = async (): Promise<void> => {
      if (loading) {
        return;
      }
      loading = true;
      try {
        const page = await listPromptGroups(this.session.client, {
          limit: 25,
          cursor,
          name: search || undefined,
        });
        for (const group of page.promptGroups) {
          const id = group._id ?? group.productionId ?? group.name;
          if (seen.has(id)) {
            continue;
          }
          seen.add(id);
          collected.push({
            value: id,
            label: group.command ? `${group.name}  /${group.command}` : group.name,
            description: group.oneliner || group.category || undefined,
            data: group,
          });
        }
        cursor = page.has_more ? (page.after ?? undefined) : undefined;
        this.promptGroupsCache = collected.map((item) => item.data);
        picker.setTitle(`Prompt library · ${collected.length} loaded`);
        picker.setItems(collected, cursor ? 'Load more…' : null);
        this.tui.requestRender();
      } catch (error) {
        this.restoreEditor();
        this.notice(`Failed to list prompts: ${this.errorText(error)}`);
      } finally {
        loading = false;
      }
    };

    picker.onLoadMore = () => void loadPage();
    this.swapEditor(picker, picker);
    await loadPage();
    if (collected.length === 0) {
      this.restoreEditor();
      this.notice(search ? `No prompts match "${search}".` : 'No prompts in your library yet.');
    }
  }

  private async usePromptGroup(group: TPromptGroup): Promise<void> {
    let text: string | null;
    try {
      text = await resolvePromptText(this.session.client, group);
    } catch (error) {
      this.notice(`Could not load the prompt: ${this.errorText(error)}`);
      this.tui.requestRender();
      return;
    }
    if (!text) {
      this.notice(`"${group.name}" has no production prompt to insert.`);
      this.tui.requestRender();
      return;
    }

    let finalText = text;
    if (detectVariables(text)) {
      const values = await this.collectPromptVariables(extractPromptVariables(text));
      if (values === null) {
        this.notice('Prompt insertion cancelled.');
        this.tui.requestRender();
        return;
      }
      finalText = expandPromptText(text, values);
    }

    this.insertIntoEditor(finalText);
    this.notice(
      `Inserted "${group.name}". Review/edit, then press Enter to send. ` +
        'Special vars like {{current_date}} resolve server-side.',
    );
    const groupId = group._id ?? group.productionId;
    if (groupId) {
      void recordPromptUsage(this.session.client, groupId).catch(() => undefined);
    }
    this.tui.requestRender();
  }

  private async collectPromptVariables(
    variables: PromptVariable[],
  ): Promise<Map<string, string> | null> {
    const values = new Map<string, string>();
    for (const variable of variables) {
      if (variable.options && variable.options.length > 0) {
        const choice = await this.selectFromList<string>(
          `Value for {{${variable.name}}}`,
          variable.options.map((option) => ({ value: option, label: option, data: option })),
        );
        if (choice === null) {
          return null;
        }
        values.set(variable.token, choice);
        continue;
      }
      const entered = await this.promptForValue(`Value for {{${variable.name}}}`, {
        hint: 'Enter to set this variable, Esc to cancel the insertion.',
      });
      if (entered === null) {
        return null;
      }
      values.set(variable.token, entered);
    }
    return values;
  }

  private insertIntoEditor(text: string): void {
    if (typeof this.editor.insertTextAtCursor === 'function') {
      this.editor.insertTextAtCursor(text);
      return;
    }
    const current = this.editor.getText();
    this.editor.setText(current ? `${current}${text}` : text);
  }

  // --- M5 part 2: memories -----------------------------------------------

  private async requireMemories(): Promise<boolean> {
    if (this.config.startupConfig.interface?.memories === false) {
      this.notice('Memories are disabled by the server (interface.memories).');
      this.tui.requestRender();
      return false;
    }
    const gating = await this.ensureGating();
    if (!roleHasPermission(gating.role, PermissionTypes.MEMORIES, Permissions.USE)) {
      this.notice('Memories need the MEMORIES permission, which your role lacks.');
      this.tui.requestRender();
      return false;
    }
    return true;
  }

  private async memoryCommand(args: string): Promise<void> {
    const trimmed = args.trim().toLowerCase();
    if (trimmed === 'on' || trimmed === 'off') {
      await this.setMemoryOptOut(trimmed === 'off');
      return;
    }
    if (trimmed !== '') {
      this.notice('Usage: /memory (manager) · /memory on|off (personalization).');
      this.tui.requestRender();
      return;
    }
    await this.showMemoryManager();
  }

  private async setMemoryOptOut(off: boolean): Promise<void> {
    if (!(await this.requireMemories())) {
      return;
    }
    try {
      const result = await setMemoryPreference(this.session.client, !off);
      this.memoriesOptedOut = result.preferences.memories === false;
      this.status.memoriesOff = this.memoriesOptedOut;
      this.notice(
        this.memoriesOptedOut
          ? 'Memory personalization OFF — the model will not read or write your memories.'
          : 'Memory personalization ON.',
      );
    } catch (error) {
      this.notice(`Failed to update memory preference: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private memoryUsageLine(data: MemoriesResult): string {
    if (data.tokenLimit && data.usagePercentage != null) {
      const filled = Math.round((data.usagePercentage / 100) * 10);
      const bar = `${'█'.repeat(filled)}${'░'.repeat(10 - filled)}`;
      return `usage ${bar} ${data.usagePercentage}% (${data.totalTokens}/${data.tokenLimit} tokens)`;
    }
    return `${data.memories.length} memories · ${data.totalTokens} tokens · value cap ${data.charLimit} chars`;
  }

  private memoryPreview(memory: MemoriesResult['memories'][number]): string {
    const value = memory.value.replace(/\s+/g, ' ').trim();
    const preview = value.length > 60 ? `${value.slice(0, 60)}…` : value;
    const tokens = memory.tokenCount != null ? ` · ${memory.tokenCount} tok` : '';
    const partition = memory.agentId ? ` · agent:${memory.agentName ?? memory.agentId}` : '';
    return `${preview}${tokens}${partition}`;
  }

  private async showMemoryManager(): Promise<void> {
    if (!(await this.requireMemories())) {
      return;
    }
    let data: MemoriesResult;
    try {
      data = await listMemories(this.session.client);
    } catch (error) {
      this.notice(`Failed to load memories: ${this.errorText(error)}`);
      this.tui.requestRender();
      return;
    }
    this.memoriesCache = data;
    this.notice(this.memoryUsageLine(data));
    if (this.memoriesOptedOut) {
      this.notice('Personalization is OFF (/memory on to re-enable). Edits below still apply.');
    }

    const CREATE = '__new_memory__';
    const items: PickerItem<string>[] = [
      { value: CREATE, label: '＋ Create a new memory…', description: 'key + value', data: CREATE },
      ...data.memories.map((memory) => ({
        value: `${memory.agentId ?? ''}:${memory.key}`,
        label: memory.key,
        description: this.memoryPreview(memory),
        data: `${memory.agentId ?? ''}:${memory.key}`,
      })),
    ];
    const chosen = await this.selectFromList<string>('Your memories', items);
    if (chosen === null) {
      return;
    }
    if (chosen === CREATE) {
      await this.createMemoryFlow(data);
      return;
    }
    const memory = data.memories.find((m) => `${m.agentId ?? ''}:${m.key}` === chosen);
    if (memory) {
      await this.memoryActions(memory, data);
    }
  }

  private async createMemoryFlow(data: MemoriesResult): Promise<void> {
    const key = await this.promptForValue('New memory key', {
      hint: 'A short label, up to 1000 chars. Esc to cancel.',
    });
    if (key === null || key.trim() === '') {
      this.notice('Create cancelled.');
      this.tui.requestRender();
      return;
    }
    const value = await this.promptForValue(`Value for "${key.trim()}"`, {
      hint: `The memory content, up to ${data.charLimit} chars. Esc to cancel.`,
    });
    if (value === null || value.trim() === '') {
      this.notice('Create cancelled.');
      this.tui.requestRender();
      return;
    }
    if (value.length > data.charLimit) {
      this.notice(`Value exceeds the ${data.charLimit}-char limit — shorten it and retry.`);
      this.tui.requestRender();
      return;
    }
    try {
      const result = await createMemory(this.session.client, {
        key: key.trim(),
        value: value.trim(),
      });
      this.notice(`Created memory "${result.memory.key}".`);
    } catch (error) {
      if (httpStatus(error) === 409) {
        this.notice(`A memory with key "${key.trim()}" already exists — edit it instead.`);
      } else {
        this.notice(`Create failed: ${this.errorText(error)}`);
      }
    }
    this.tui.requestRender();
  }

  private async memoryActions(
    memory: MemoriesResult['memories'][number],
    data: MemoriesResult,
  ): Promise<void> {
    const action = await this.selectFromList<string>(`"${memory.key}"`, [
      { value: 'edit', label: 'Edit value', data: 'edit' },
      { value: 'delete', label: 'Delete', data: 'delete' },
    ]);
    if (action === 'edit') {
      await this.editMemoryFlow(memory, data);
      return;
    }
    if (action === 'delete') {
      await this.deleteMemoryFlow(memory);
    }
  }

  private async editMemoryFlow(
    memory: MemoriesResult['memories'][number],
    data: MemoriesResult,
  ): Promise<void> {
    const value = await this.promptForValue(`Edit "${memory.key}"`, {
      initial: memory.value,
      hint: `Up to ${data.charLimit} chars. Esc to cancel.`,
    });
    if (value === null || value.trim() === '') {
      this.notice('Edit cancelled.');
      this.tui.requestRender();
      return;
    }
    if (value.length > data.charLimit) {
      this.notice(`Value exceeds the ${data.charLimit}-char limit — shorten it and retry.`);
      this.tui.requestRender();
      return;
    }
    try {
      await updateMemory(this.session.client, memory.key, { value: value.trim() }, memory.agentId);
      this.notice(`Updated memory "${memory.key}".`);
    } catch (error) {
      this.notice(`Update failed: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
  }

  private async deleteMemoryFlow(memory: MemoriesResult['memories'][number]): Promise<void> {
    const ok = await this.confirm(`Delete memory "${memory.key}"? This cannot be undone.`, {
      danger: true,
    });
    if (!ok) {
      this.notice('Delete cancelled.');
      this.tui.requestRender();
      return;
    }
    try {
      await deleteMemory(this.session.client, memory.key, memory.agentId);
      this.notice(`Deleted memory "${memory.key}".`);
    } catch (error) {
      this.notice(`Delete failed: ${this.errorText(error)}`);
    }
    this.tui.requestRender();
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
      const files =
        this.pendingAttachments.length > 0
          ? this.pendingAttachments.map((pending) => toMessageFile(pending.file))
          : undefined;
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
        ephemeralAgent: toEphemeralAgent(this.toolsState),
        files,
      });
      this.conversationId = started.conversationId;
      this.clearPendingAttachments();
      if (isNew) {
        this.migrateToolsState(started.conversationId);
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
    if (this.streamAbort) {
      this.streamAbort.abort();
      this.streamAbort = null;
    }
    const controller = new AbortController();
    const generation = (this.streamGeneration += 1);
    this.streamAbort = controller;
    this.streamId = streamId;
    await subscribeStream(
      this.session.baseURL,
      this.session.token,
      streamId,
      this.streamListener(model, assistant, generation),
      { resume, signal: controller.signal },
    );
  }

  /**
   * Builds a stream listener bound to a generation counter. Once a newer stream
   * attaches (`attachStream` bumps `streamGeneration`), every callback from a
   * superseded stream becomes a no-op, so a late frame from a previous
   * conversation can never mutate the current conversation's state.
   */
  private streamListener(
    model: AssistantModel,
    assistant: AssistantMessage,
    generation: number,
  ): StreamListener {
    const isCurrent = (): boolean => generation === this.streamGeneration;
    const rerender = (): void => {
      if (!isCurrent()) {
        return;
      }
      assistant.updateContent(model);
      this.tui.requestRender();
    };

    const listener: StreamListener = {
      onSync: (frame: SyncFrame) => {
        if (!isCurrent()) {
          return;
        }
        this.onSync(frame, model, listener, rerender);
      },
      onStepEvent: (name: StreamEventName, data: StepEventData) => {
        if (!isCurrent()) {
          return;
        }
        this.onStepEvent(name, data, model, rerender);
      },
      onTitle: (data: TitleData) => {
        if (!isCurrent()) {
          return;
        }
        this.setTitle(data.title);
        this.tui.requestRender();
      },
      onAttachment: (attachment: TAttachment) => {
        if (!isCurrent()) {
          return;
        }
        void this.handleAttachment(attachment);
      },
      onFinal: (frame: FinalFrame) => {
        if (!isCurrent()) {
          return;
        }
        this.captureFinal(frame);
        if (frame.aborted === true) {
          this.notice('generation aborted.');
        }
        rerender();
      },
      onError: (error: StreamErrorPayload) => {
        if (!isCurrent()) {
          return;
        }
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
      this.recoverPendingSteers(resumeState.pendingSteers);
    }
    for (const event of frame.pendingEvents ?? []) {
      dispatchFrame(event, listener);
    }
    if (resumeState?.pendingAction) {
      this.onPendingAction(resumeState.pendingAction, model, rerender);
    }
    rerender();
  }

  private recoverPendingSteers(steers?: TPendingSteer[]): void {
    for (const steer of steers ?? []) {
      this.notice(
        `Steer still queued (not yet applied): "${steer.text}". Cancel with /steer cancel ${steer.steerId.slice(0, 8)}.`,
      );
      this.queuedSteers.set(steer.steerId, { text: steer.text, position: 0 });
      this.lastSteerId = steer.steerId;
    }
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
    this.pendingAction = null;
    this.reportUnappliedSteers(frame.pendingSteers);
  }

  private reportUnappliedSteers(steers?: TPendingSteer[]): void {
    for (const steer of steers ?? []) {
      this.queuedSteers.delete(steer.steerId);
      this.notice(
        `Steer not applied before the run ended: "${steer.text}". Resend it as a normal message.`,
      );
    }
  }

  private onStepEvent(
    name: StreamEventName,
    data: StepEventData,
    model: AssistantModel,
    rerender: () => void,
  ): void {
    if (name === ApprovalEvents.ON_PENDING_ACTION) {
      this.onPendingAction(data as Agents.PendingAction, model, rerender);
      return;
    }
    if (name === SteerEvents.ON_STEER_APPLIED) {
      this.onSteerApplied(data as TSteerAppliedEvent);
      return;
    }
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
      model.onRunStepCompleted(data as ToolCompletedData);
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
      const result = await abortGeneration(this.session.client, this.streamId);
      this.reportUnappliedSteers(result.pendingSteers);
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
    this.queuedSteers.clear();
    this.lastSteerId = null;
    this.status.totals = emptyTotals();
    this.status.gauge = null;
    this.chatContainer.clear();
    this.clearPendingAttachments();
    this.setTitle(null);
    this.refreshTemporary();
    this.useToolsState(NEW_CONVERSATION_KEY);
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

  private showSplash(): void {
    const columns = process.stdout.columns ?? 80;
    for (const line of splashLines(columns)) {
      this.chatContainer.addChild(new Text(line, 1, 0));
    }
    this.chatContainer.addChild(new Text('', 1, 0));
  }

  private errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private setTitle(title: string | null): void {
    this.currentTitle = title;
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

  // --- ephemeral tools + MCP ---------------------------------------------

  private useToolsState(key: string): void {
    let state = this.toolsByConversation.get(key);
    if (!state) {
      state = createToolsState();
      this.toolsByConversation.set(key, state);
    }
    this.toolsState = state;
    this.refreshToolsStatus();
  }

  private migrateToolsState(newId: string): void {
    const state = this.toolsState;
    this.toolsByConversation.set(newId, state);
    if (this.toolsByConversation.get(NEW_CONVERSATION_KEY) === state) {
      this.toolsByConversation.set(NEW_CONVERSATION_KEY, createToolsState());
    }
  }

  private refreshToolsStatus(): void {
    this.status.tools = summarizeToolsState(this.toolsState);
  }

  private setBooleanToggle(key: BooleanToggleKey, value: boolean): void {
    this.toolsState[key] = value;
  }

  private async ensureGating(): Promise<GatingInputs> {
    if (this.gatingInputs) {
      return this.gatingInputs;
    }
    const capabilities = this.config.endpointsConfig?.agents?.capabilities ?? [
      ...defaultAgentCapabilities,
    ];
    let role: TRole | undefined;
    try {
      const user = await getCurrentUser(this.session.client);
      role = await getRole(this.session.client, user.role);
    } catch {
      role = undefined;
    }
    const webSearchAuthenticated = await getWebSearchAuth(this.session.client);
    this.gatingInputs = { capabilities, role, webSearchAuthenticated };
    return this.gatingInputs;
  }

  private async loadMcp(): Promise<{
    servers: McpServerInfo[];
    status: Record<string, McpConnectionStatusEntry>;
  }> {
    const [tools, connection] = await Promise.all([
      getMcpTools(this.session.client),
      getConnectionStatus(this.session.client).catch(() => null),
    ]);
    return {
      servers: Object.values(tools.servers ?? {}),
      status: connection?.connectionStatus ?? {},
    };
  }

  private async showToolsPicker(): Promise<void> {
    if (this.selection.agentId) {
      this.notice(
        'Note: saved-agent runs use the agent’s own tools — these toggles apply only ' +
          'to model-endpoint (ephemeral) runs.',
      );
    }
    const gating = await this.ensureGating();
    const toggles = gateToggles(gating);

    let mcpRows: ToggleRow[] = [];
    if (mcpToolsAllowed(gating)) {
      try {
        const { servers, status } = await this.loadMcp();
        mcpRows = gateMcpServers(
          gating,
          servers.map((server) => ({
            serverName: server.name,
            connectionState: status[server.name]?.connectionState,
            requiresOAuth: status[server.name]?.requiresOAuth,
          })),
        ).map((descriptor) => ({
          id: `${MCP_TOGGLE_PREFIX}${descriptor.serverName}`,
          label: `MCP: ${descriptor.serverName}`,
          description: descriptor.connectionState
            ? `connection ${descriptor.connectionState}`
            : 'MCP server',
          enabled: this.toolsState.mcp.has(descriptor.serverName),
          available: descriptor.available,
          unavailableReason: descriptor.unavailableReason,
        }));
      } catch (error) {
        this.notice(`Could not load MCP servers: ${this.errorText(error)}`);
      }
    }

    const toggleRows: ToggleRow[] = toggles.map((descriptor) => ({
      id: descriptor.key,
      label: descriptor.label,
      description: descriptor.description,
      enabled: this.toolsState[descriptor.key],
      available: descriptor.available,
      unavailableReason: descriptor.unavailableReason,
    }));

    const rows = [...toggleRows, ...mcpRows];
    if (rows.length === 0) {
      this.notice(
        `No tools are available for you here: ${mcpUnavailableReason(gating)}, and no ` +
          'boolean tool capabilities are enabled on the agents endpoint.',
      );
      this.tui.requestRender();
      return;
    }

    const picker = new TogglePicker('Ephemeral tools', rows, settingsListTheme);
    picker.onToggle = (id, enabled) => {
      if (id.startsWith(MCP_TOGGLE_PREFIX)) {
        const server = id.slice(MCP_TOGGLE_PREFIX.length);
        if (enabled) {
          this.toolsState.mcp.add(server);
        } else {
          this.toolsState.mcp.delete(server);
        }
      } else {
        this.setBooleanToggle(id as BooleanToggleKey, enabled);
      }
      this.refreshToolsStatus();
      this.tui.requestRender();
    };
    picker.onClose = () => {
      this.restoreEditor();
      const active = summarizeToolsState(this.toolsState);
      this.notice(active.length > 0 ? `Active tools: ${active.join(', ')}.` : 'No tools active.');
    };
    this.swapEditor(picker, picker);
  }

  private async showMcpMenu(): Promise<void> {
    const gating = await this.ensureGating();
    if (!mcpToolsAllowed(gating)) {
      this.notice(`MCP is unavailable: ${mcpUnavailableReason(gating)}.`);
      this.tui.requestRender();
      return;
    }

    let servers: McpServerInfo[];
    let status: Record<string, McpConnectionStatusEntry>;
    try {
      ({ servers, status } = await this.loadMcp());
    } catch (error) {
      this.notice(`Failed to load MCP servers: ${this.errorText(error)}`);
      this.tui.requestRender();
      return;
    }
    if (servers.length === 0) {
      this.notice('No MCP servers are configured on this backend.');
      this.tui.requestRender();
      return;
    }

    const items: PickerItem<McpServerInfo>[] = servers.map((server) => {
      const state = status[server.name]?.connectionState ?? 'unknown';
      const enabled = this.toolsState.mcp.has(server.name) ? ' · enabled' : '';
      const auth = server.authConfig.length > 0 && !server.authenticated ? ' · needs creds' : '';
      return {
        value: server.name,
        label: server.name,
        description: `${state} · ${server.tools.length} tools${auth}${enabled}`,
        data: server,
      };
    });
    const picker = new Picker('MCP servers', items, selectListTheme);
    picker.onCancel = () => this.restoreEditor();
    picker.onSubmit = (item) => {
      void this.showMcpServerMenu(item.data, status[item.data.name]);
    };
    this.swapEditor(picker, picker);
  }

  private showMcpServerMenu(server: McpServerInfo, status?: McpConnectionStatusEntry): void {
    const enabled = this.toolsState.mcp.has(server.name);
    const actions: PickerItem<string>[] = [
      { value: 'view', label: `View tools (${server.tools.length})`, data: 'view' },
      {
        value: 'toggle',
        label: enabled ? 'Disable in this conversation' : 'Enable in this conversation',
        data: 'toggle',
      },
    ];
    if (server.authConfig.length > 0) {
      actions.push({
        value: 'credentials',
        label: 'Set credential variables',
        description: server.authConfig.map((field) => field.authField).join(', '),
        data: 'credentials',
      });
    }
    actions.push({
      value: 'reinitialize',
      label: 'Reinitialize (reconnect / OAuth)',
      description: status?.requiresOAuth ? 'requires OAuth' : undefined,
      data: 'reinitialize',
    });

    const picker = new Picker(`MCP: ${server.name}`, actions, selectListTheme);
    picker.onCancel = () => void this.showMcpMenu();
    picker.onSubmit = (item) => {
      if (item.data === 'view') {
        this.viewMcpTools(server);
        return;
      }
      if (item.data === 'toggle') {
        this.toggleMcpServer(server.name);
        return;
      }
      if (item.data === 'credentials') {
        void this.setMcpCredentials(server);
        return;
      }
      void this.reinitializeMcp(server.name);
    };
    this.swapEditor(picker, picker);
  }

  private viewMcpTools(server: McpServerInfo): void {
    const items: PickerItem<string>[] = server.tools.map((tool) => ({
      value: tool.pluginKey,
      label: tool.name,
      description: tool.description,
      data: tool.pluginKey,
    }));
    const picker = new Picker(`${server.name} tools`, items, selectListTheme);
    const back = (): void => this.showMcpServerMenu(server);
    picker.onCancel = back;
    picker.onSubmit = back;
    this.swapEditor(picker, picker);
  }

  private toggleMcpServer(serverName: string): void {
    if (this.toolsState.mcp.has(serverName)) {
      this.toolsState.mcp.delete(serverName);
      this.notice(`MCP server "${serverName}" disabled for this conversation.`);
    } else {
      this.toolsState.mcp.add(serverName);
      this.notice(`MCP server "${serverName}" enabled for this conversation.`);
    }
    this.refreshToolsStatus();
    this.restoreEditor();
  }

  private async setMcpCredentials(server: McpServerInfo): Promise<void> {
    let flags: Record<string, boolean> = {};
    try {
      const values = await getAuthValues(this.session.client, server.name);
      flags = values.authValueFlags ?? {};
    } catch {
      flags = {};
    }

    const auth: Record<string, string> = {};
    for (const field of server.authConfig) {
      const isSet = flags[field.authField] === true;
      const label = `${field.label ?? field.authField}${isSet ? ' (already set)' : ''}`;
      const value = await this.promptForValue(`${server.name} · ${label}`, {
        mask: field.sensitive !== false,
        hint: field.description ?? 'Stored encrypted on the server. Enter to skip, Esc to cancel.',
      });
      if (value === null) {
        this.notice('Credential entry cancelled.');
        this.showMcpServerMenu(server);
        return;
      }
      if (value.trim() !== '') {
        auth[field.authField] = value.trim();
      }
    }

    if (Object.keys(auth).length === 0) {
      this.notice('No credential values entered — nothing changed.');
      this.showMcpServerMenu(server);
      return;
    }
    try {
      await setCredentials(this.session.client, server.name, auth);
      this.notice(`Stored ${Object.keys(auth).length} credential variable(s) for ${server.name}.`);
    } catch (error) {
      this.notice(`Failed to store credentials: ${this.errorText(error)}`);
    }
    void this.reinitializeMcp(server.name);
  }

  private async reinitializeMcp(serverName: string): Promise<void> {
    this.restoreEditor();
    this.notice(`Reinitializing MCP server "${serverName}"…`);
    this.tui.requestRender();
    let result: Awaited<ReturnType<typeof reinitialize>>;
    try {
      result = await reinitialize(this.session.client, serverName);
    } catch (error) {
      this.notice(`Reinitialize failed: ${this.errorText(error)}`);
      this.tui.requestRender();
      return;
    }

    if (result.oauthRequired && result.oauthUrl) {
      await this.runOAuthBounce(serverName, result.oauthUrl);
      return;
    }
    if (result.connectionDeferred) {
      this.notice(`"${serverName}" will connect on first use (deferred connection).`);
    } else {
      this.notice(result.message ?? `"${serverName}" reinitialized.`);
    }
    this.tui.requestRender();
  }

  private async runOAuthBounce(serverName: string, url: string): Promise<void> {
    const userId = await this.resolveUserId();
    if (!userId) {
      this.notice('Cannot poll OAuth: unknown user id. Open this URL to authorize:');
      this.notice(url);
      this.tui.requestRender();
      return;
    }
    const flowId = buildFlowId(userId, serverName);
    const opened = openInBrowser(url);
    this.notice(
      `OAuth required for "${serverName}". ${opened ? 'Opened in your browser.' : 'Open this URL:'}`,
    );
    this.notice(url);
    this.notice('Waiting for authorization…');
    this.tui.requestRender();

    let lastTick = -1;
    let outcome: Awaited<ReturnType<typeof pollOAuth>>;
    try {
      outcome = await pollOAuth(this.session.client, flowId, {
        onTick: (elapsed) => {
          const seconds = Math.floor(elapsed / 1000);
          if (seconds !== lastTick && seconds % 10 === 0 && seconds > 0) {
            lastTick = seconds;
            this.notice(`…still waiting (${seconds}s)`);
            this.tui.requestRender();
          }
        },
      });
    } catch (error) {
      this.notice(
        `OAuth polling failed for "${serverName}": ${this.errorText(error)}. ` +
          'Try /mcp → reinitialize again.',
      );
      this.tui.requestRender();
      return;
    }

    if (outcome === 'COMPLETED') {
      this.notice(`Authorized "${serverName}".`);
    } else if (outcome === 'TIMEOUT') {
      this.notice(`OAuth timed out for "${serverName}". Try /mcp → reinitialize again.`);
    } else if (outcome === 'CANCELLED') {
      this.notice(`OAuth cancelled for "${serverName}".`);
    } else {
      this.notice(`OAuth ${outcome.toLowerCase()} for "${serverName}".`);
    }
    this.tui.requestRender();
  }

  private async resolveUserId(): Promise<string | null> {
    if (this.session.user?.id) {
      return this.session.user.id;
    }
    try {
      const user = await getCurrentUser(this.session.client);
      return user.id ?? null;
    } catch {
      return null;
    }
  }

  // --- HITL approvals + ask_user_question --------------------------------

  private onPendingAction(
    action: Agents.PendingAction,
    model: AssistantModel,
    rerender: () => void,
  ): void {
    if (this.pendingAction?.actionId === action.actionId) {
      return;
    }
    this.pendingAction = action;
    const payload = action.payload;
    if (payload.type === 'ask_user_question') {
      void this.promptAskUserQuestion(action, payload.question);
      return;
    }
    for (const request of payload.action_requests) {
      model.ensureToolCard(request.tool_call_id, request.name, argsToDisplay(request.arguments));
      model.setApproval(request.tool_call_id, 'pending');
    }
    rerender();
    void this.promptToolApproval(action, payload, model, rerender);
  }

  private async promptToolApproval(
    action: Agents.PendingAction,
    payload: Agents.ToolApprovalInterruptPayload,
    model: AssistantModel,
    rerender: () => void,
  ): Promise<void> {
    const reviewByCallId = new Map(
      payload.review_configs.map((config) => [config.tool_call_id, config]),
    );
    const decisions: Agents.ToolApprovalResolution[] = [];

    for (const request of payload.action_requests) {
      const allowed = reviewByCallId.get(request.tool_call_id)?.allowed_decisions ?? [
        'approve',
        'reject',
        'edit',
      ];

      if (this.sessionAutoApprove.has(request.name) && allowed.includes('approve')) {
        decisions.push({
          tool_call_id: request.tool_call_id,
          decision: 'approve',
          scope: 'session',
        });
        model.setApproval(request.tool_call_id, 'approved');
        this.notice(`Auto-approved "${request.name}" (session scope, client-side).`);
        rerender();
        continue;
      }

      const outcome = await this.collectDecision(request, allowed);
      decisions.push(outcome.resolution);
      model.setApproval(request.tool_call_id, outcome.stamp);
      if (outcome.session) {
        this.sessionAutoApprove.add(request.name);
      }
      rerender();
    }

    await this.sendResume(action, { decisions });
  }

  private async collectDecision(
    request: Agents.ToolApprovalRequest,
    allowed: Agents.ToolApprovalDecisionType[],
  ): Promise<{
    resolution: Agents.ToolApprovalResolution;
    stamp: 'approved' | 'rejected' | 'edited' | 'responded';
    session: boolean;
  }> {
    const reject = (
      reason?: string,
    ): {
      resolution: Agents.ToolApprovalResolution;
      stamp: 'rejected';
      session: boolean;
    } => ({
      resolution: { tool_call_id: request.tool_call_id, decision: 'reject', reason },
      stamp: 'rejected',
      session: false,
    });

    const preview = argsToDisplay(request.arguments);
    this.notice(
      `Tool approval requested: ${request.name}${preview ? ` — args: ${preview}` : ' (no arguments)'}`,
    );

    const options: PickerItem<string>[] = [];
    if (allowed.includes('approve')) {
      options.push({ value: 'approve', label: 'Approve — run the tool as-is', data: 'approve' });
      options.push({
        value: 'approve_session',
        label: 'Approve + auto-approve this tool for the session (client-side only)',
        data: 'approve_session',
      });
    }
    if (allowed.includes('edit')) {
      options.push({ value: 'edit', label: 'Edit arguments, then run', data: 'edit' });
    }
    if (allowed.includes('respond')) {
      options.push({
        value: 'respond',
        label: 'Respond with text (skip the tool, feed text to the model)',
        data: 'respond',
      });
    }
    if (allowed.includes('reject')) {
      options.push({ value: 'reject', label: 'Reject — skip the tool', data: 'reject' });
    }

    const choice = await this.selectFromList(`Approve tool: ${request.name}`, options);
    if (choice === null) {
      this.notice('Approval cancelled — rejecting this tool call.');
      return reject('User cancelled the approval prompt');
    }
    if (choice === 'reject') {
      return reject();
    }
    if (choice === 'approve' || choice === 'approve_session') {
      const session = choice === 'approve_session';
      return {
        resolution: {
          tool_call_id: request.tool_call_id,
          decision: 'approve',
          scope: session ? 'session' : 'once',
        },
        stamp: 'approved',
        session,
      };
    }
    if (choice === 'edit') {
      const edited = await this.promptEditArguments(request);
      if (edited === null) {
        this.notice('Edit cancelled — rejecting this tool call.');
        return reject('User cancelled argument editing');
      }
      return {
        resolution: {
          tool_call_id: request.tool_call_id,
          decision: 'edit',
          editedArguments: edited,
        },
        stamp: 'edited',
        session: false,
      };
    }
    const responseText = await this.promptResponseText(request);
    if (responseText === null) {
      this.notice('Response cancelled — rejecting this tool call.');
      return reject('User cancelled the tool response');
    }
    return {
      resolution: { tool_call_id: request.tool_call_id, decision: 'respond', responseText },
      stamp: 'responded',
      session: false,
    };
  }

  private async promptEditArguments(
    request: Agents.ToolApprovalRequest,
  ): Promise<Record<string, unknown> | null> {
    let current = argsToJson(request.arguments);
    for (;;) {
      const value = await this.promptForValue(`Edit arguments for ${request.name} (JSON object)`, {
        hint: 'Valid JSON object. Enter to submit, Esc to cancel.',
        initial: current,
      });
      if (value === null) {
        return null;
      }
      current = value;
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        this.notice('Invalid JSON — please try again.');
        continue;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        this.notice('Edited arguments must be a JSON object — please try again.');
        continue;
      }
      return parsed as Record<string, unknown>;
    }
  }

  private async promptResponseText(request: Agents.ToolApprovalRequest): Promise<string | null> {
    for (;;) {
      const value = await this.promptForValue(`Response for ${request.name} (fed to the model)`, {
        hint: 'Non-empty text. Enter to submit, Esc to cancel.',
      });
      if (value === null) {
        return null;
      }
      if (value.trim() !== '') {
        return value;
      }
      this.notice('Response text cannot be empty — please try again.');
    }
  }

  private async promptAskUserQuestion(
    action: Agents.PendingAction,
    question: Agents.AskUserQuestionRequest,
  ): Promise<void> {
    this.notice(`The model is asking: ${question.question}`);
    if (question.description) {
      this.notice(question.description);
    }

    let answer: string | null;
    if (question.options && question.options.length > 0) {
      answer = question.multiSelect
        ? await this.multiSelectAnswer(question)
        : await this.selectFromList(
            'Choose an answer',
            question.options.map((option) => ({
              value: option.value,
              label: option.label,
              data: option.value,
            })),
          );
    } else {
      answer = await this.promptForValue('Your answer', {
        hint: 'Enter to submit, Esc to leave the run paused.',
      });
    }

    if (answer === null || answer.trim() === '') {
      this.pendingAction = null;
      this.notice('No answer given — the run stays paused. Answer again if the model re-asks.');
      return;
    }
    await this.sendResume(action, { answer });
  }

  private multiSelectAnswer(question: Agents.AskUserQuestionRequest): Promise<string | null> {
    return new Promise((resolve) => {
      const selected = new Set<string>();
      const rows: ToggleRow[] = (question.options ?? []).map((option) => ({
        id: option.value,
        label: option.label,
        enabled: false,
        available: true,
      }));
      const picker = new TogglePicker(`${question.question} (select any)`, rows, settingsListTheme);
      picker.onToggle = (id, enabled) => {
        if (enabled) {
          selected.add(id);
        } else {
          selected.delete(id);
        }
      };
      picker.onClose = () => {
        this.restoreEditor();
        resolve(selected.size > 0 ? [...selected].join(', ') : null);
      };
      this.swapEditor(picker, picker);
    });
  }

  private selectFromList<T>(title: string, items: PickerItem<T>[]): Promise<T | null> {
    return new Promise((resolve) => {
      const picker = new Picker<T>(title, items, selectListTheme);
      picker.onCancel = () => {
        this.restoreEditor();
        resolve(null);
      };
      picker.onSubmit = (item) => {
        this.restoreEditor();
        resolve(item.data);
      };
      this.swapEditor(picker, picker);
    });
  }

  private resumeEcho(): ResumeContextEcho {
    return {
      endpoint: this.selection.endpoint,
      endpointType: this.selection.endpointType,
      agentId: this.selection.agentId,
      model: this.selection.model,
      spec: this.selection.spec,
      ephemeralAgent: toEphemeralAgent(this.toolsState),
      isTemporary: this.conversationId ? this.activeConversationTemporary : this.pendingTemporary,
    };
  }

  private async sendResume(
    action: Agents.PendingAction,
    body: { decisions: Agents.ToolApprovalResolution[] } | { answer: string },
  ): Promise<void> {
    const conversationId = action.conversationId ?? action.streamId ?? this.conversationId ?? '';
    const echo = this.resumeEcho();
    try {
      if ('answer' in body) {
        await resumeAskUserQuestion(this.session.client, {
          ...echo,
          conversationId,
          actionId: action.actionId,
          answer: body.answer,
        });
      } else {
        await resumeToolApproval(this.session.client, {
          ...echo,
          conversationId,
          actionId: action.actionId,
          decisions: body.decisions,
        });
      }
      this.pendingAction = null;
      this.notice('Decision sent — continuing on the existing stream…');
    } catch (error) {
      this.pendingAction = null;
      this.notice(
        `Resume failed: ${this.errorText(error)}. The prompt will reopen if it re-arrives.`,
      );
    }
    this.tui.requestRender();
  }

  // --- steering ----------------------------------------------------------

  private async steer(args: string): Promise<void> {
    const trimmed = args.trim();
    if (trimmed.startsWith('cancel')) {
      await this.cancelSteerCommand(trimmed.slice('cancel'.length).trim());
      return;
    }
    if (trimmed === '') {
      this.notice('Usage: /steer <text>  or  /steer cancel <id|last>');
      this.tui.requestRender();
      return;
    }
    const conversationId = this.streamId ?? this.conversationId;
    if (!conversationId) {
      this.notice('Nothing to steer — start a message first.');
      this.tui.requestRender();
      return;
    }

    const result = await steerGeneration(this.session.client, conversationId, trimmed);
    if (result.ok) {
      this.queuedSteers.set(result.steerId, { text: trimmed, position: result.position });
      this.lastSteerId = result.steerId;
      this.notice(
        `Steer queued at position ${result.position} (${result.steerId.slice(0, 8)}). ` +
          'Cancel with /steer cancel last.',
      );
    } else {
      this.notice(this.steerDegradationMessage(result));
    }
    this.tui.requestRender();
  }

  private steerDegradationMessage(result: SteerRejected): string {
    switch (result.code) {
      case 'NO_ACTIVE_RUN':
        return 'No active generation to steer — send your text as a normal message instead.';
      case 'RUN_PAUSED':
        return 'The run is paused for approval — resolve the approval prompt first, then steer.';
      case 'STEER_TOO_LONG':
        return `Steer text is too long (max ${result.maxLength ?? 'n/a'} chars). Shorten it.`;
      case 'STEER_QUEUE_FULL':
        return 'Too many queued steers — wait for some to apply before adding more.';
      case 'STEER_UNSUPPORTED':
        return 'This model/run cannot accept steers.';
      case 'EMPTY_TEXT':
        return 'Steer text is empty.';
      case 'INVALID_CONVERSATION':
        return 'Cannot steer this conversation.';
      case 'TOO_MANY_FILES':
      case 'INVALID_FILES':
        return 'Steer file attachments were rejected.';
      case 'UNAUTHORIZED':
      case 'FORBIDDEN':
        return 'You are not permitted to steer this run.';
      default:
        return `Steer failed${result.status ? ` (HTTP ${result.status})` : ''}${
          result.code ? `: ${result.code}` : ''
        }.`;
    }
  }

  private async cancelSteerCommand(idArg: string): Promise<void> {
    const conversationId = this.streamId ?? this.conversationId;
    if (!conversationId) {
      this.notice('No active run to cancel a steer on.');
      this.tui.requestRender();
      return;
    }
    const steerId =
      idArg === '' || idArg === 'last' ? this.lastSteerId : this.resolveSteerId(idArg);
    if (!steerId) {
      this.notice('No queued steer to cancel.');
      this.tui.requestRender();
      return;
    }
    const { removed } = await cancelSteer(this.session.client, conversationId, steerId);
    if (removed) {
      this.queuedSteers.delete(steerId);
      this.notice(`Cancelled steer ${steerId.slice(0, 8)}.`);
    } else {
      this.notice('Steer not cancelled — it was already applied or the run ended.');
    }
    this.tui.requestRender();
  }

  private resolveSteerId(idArg: string): string | null {
    if (this.queuedSteers.has(idArg)) {
      return idArg;
    }
    for (const steerId of this.queuedSteers.keys()) {
      if (steerId.startsWith(idArg)) {
        return steerId;
      }
    }
    return null;
  }

  private onSteerApplied(event: TSteerAppliedEvent): void {
    if (event.steerId) {
      this.queuedSteers.delete(event.steerId);
    }
    const text = event.part?.[ContentTypes.STEER] ?? '';
    this.notice(`↪ steer applied: ${text}`);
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
    options: { mask?: boolean; hint?: string; initial?: string },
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

  /** A modal multiline text field (shift+Enter newline, Enter submit, Esc cancel). */
  private promptMultiline(
    label: string,
    options: { hint?: string; initial?: string } = {},
  ): Promise<string | null> {
    return new Promise((resolve) => {
      const editor = new Editor(this.tui, editorTheme, { paddingX: 1 });
      const modal = new MultilineInput(label, editor, options);
      modal.onSubmit = (value) => {
        this.restoreEditor();
        resolve(value);
      };
      modal.onCancel = () => {
        this.restoreEditor();
        resolve(null);
      };
      this.swapEditor(modal, modal);
    });
  }

  /**
   * A modal multi-toggle that resolves the set of enabled ids on close (Esc =
   * done). Used for capability and MCP-tool selection in the agent builder.
   */
  private selectToggles(title: string, rows: ToggleRow[]): Promise<Set<string>> {
    return new Promise((resolve) => {
      const enabled = new Set(rows.filter((row) => row.enabled).map((row) => row.id));
      const picker = new TogglePicker(title, rows, settingsListTheme);
      picker.onToggle = (id, on) => {
        if (on) {
          enabled.add(id);
        } else {
          enabled.delete(id);
        }
      };
      picker.onClose = () => {
        this.restoreEditor();
        resolve(enabled);
      };
      this.swapEditor(picker, picker);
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
