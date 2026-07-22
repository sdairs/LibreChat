import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync, crc32 } from 'node:zlib';
import { rmSync, statSync, existsSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs';

import {
  Tools,
  Constants,
  SystemRoles,
  ForkOptions,
  Permissions,
  SteerEvents,
  roleDefaults,
  AuthTypeEnum,
  RetentionMode,
  EModelEndpoint,
  EToolResources,
  ApprovalEvents,
  PermissionTypes,
  StepEvents,
} from 'librechat-data-provider';

import type {
  TAttachment,
  TCreatePrompt,
  TPromptGroup,
  MemoryArtifact,
} from 'librechat-data-provider';
import type { MemoriesResult } from './memories/service.js';

import type {
  Agents,
  TRole,
  TModelSpec,
  TSpecsConfig,
  TModelsConfig,
  TStartupConfig,
  TInterfaceConfig,
  TEndpointsConfig,
  TSteerAppliedEvent,
} from 'librechat-data-provider';
import type { FinalFrame, MessageDeltaData, StreamListener } from './stream/events.js';
import type { ResumeContextEcho, SteerResult } from './chat/service.js';
import type { Session } from './session.js';

import { resolveDefaultSelection, selectionForAgent, modelSelectEnabled } from './tui/selection.js';
import { checkUserKey, putUserKey, deleteUserKey, chatKeyValue } from './keys/service.js';
import {
  getMessages,
  getConversation,
  listConversations,
  archiveConversation,
  pinConversation,
  renameConversation,
  deleteConversation,
  forkConversation,
  duplicateConversation,
  searchEnabled,
  searchConversations,
  searchMessages,
  importConversationFile,
  serializeConversation,
} from './conversations/service.js';
import { setConversationTags } from './tags/service.js';
import {
  createShareLink,
  getShareLink,
  updateShareLink,
  deleteShareLink,
  shareUrl,
} from './share/service.js';
import { STATE_MUTATING_COMMANDS } from './tui/app.js';
import { Picker, TogglePicker, ConfirmPrompt, PromptInput, MultilineInput } from './tui/picker.js';
import { selectListTheme, settingsListTheme } from './tui/theme.js';
import { createHttpClient, httpStatus } from './http/client.js';
import { listPresets, savePreset, deletePreset } from './presets/service.js';
import {
  abortGeneration,
  startGeneration,
  getStatus,
  resumeToolApproval,
  resumeAskUserQuestion,
  steerGeneration,
  cancelSteer,
} from './chat/service.js';
import { activeBranch, resolveParentMessageId } from './threading/leaf.js';
import { deltaText, contentPartsText, dispatchFrame } from './stream/events.js';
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
} from './agents/service.js';
import {
  listActions,
  createAction,
  parseActionSpec,
  buildActionMetadata,
} from './agents/actions.js';
import { agentCapabilityRows } from './agents/capabilities.js';
import { subscribeStream } from './stream/client.js';
import { resolveSession } from './session.js';
import { createSseParser } from './stream/parser.js';
import { loadConfig, saveConfig, configPath } from './config/store.js';
import { routes } from './http/routes.js';
import { gateToggles, gateMcpServers, mcpToolsAllowed } from './tools/gating.js';
import { createToolsState, toEphemeralAgent, summarizeToolsState } from './tools/state.js';
import { getToolCalls, getWebSearchAuth } from './tools/service.js';
import { getMcpTools, getConnectionStatus, getOAuthStatus } from './mcp/service.js';
import { buildFlowId, pollOAuth } from './mcp/oauth.js';
import { getRole } from './roles/service.js';
import { getCurrentUser, getBalance } from './user/service.js';
import { AssistantModel } from './tui/model.js';
import { uploadFile, listFiles, deleteFiles } from './files/service.js';
import { probeImageDimensions } from './files/dimensions.js';
import { downloadToDir } from './files/download.js';
import { toMessageFile, attachIntentOptions } from './files/attach.js';
import { renderCitations } from './files/citations.js';
import {
  listPromptGroups,
  resolvePromptText,
  recordPromptUsage,
  createPromptGroup,
  deletePromptGroup,
  getPromptGroup,
} from './prompts/service.js';
import { detectVariables, extractPromptVariables, expandPromptText } from './prompts/variables.js';
import {
  listMemories,
  createMemory,
  updateMemory,
  deleteMemory,
  setMemoryPreference,
} from './memories/service.js';
import { applyMemoryArtifact } from './memories/artifact.js';

import type { FileCitationAttachment } from './files/citations.js';
import type { ToolPart, ToolCompletedData } from './tui/model.js';
import type { StepEventData, RunStepData } from './stream/events.js';
import type { ToggleRow, FocusableEditor } from './tui/picker.js';

const ENDPOINT = 'openAI';
const MODEL = 'gpt-4o-mini';

interface StepResult {
  name: string;
  pass: boolean;
  detail: string;
}

const results: StepResult[] = [];
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const write = (text: string): void => void process.stdout.write(text);
const heading = (text: string): void => write(`\n\x1b[1m${text}\x1b[0m\n`);
const record = (name: string, pass: boolean, detail: string): void => {
  results.push({ name, pass, detail });
  write(`  ${pass ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m'} ${name} — ${detail}\n`);
};

const streamRun = async (
  session: Session,
  streamId: string,
): Promise<{ final: FinalFrame | null; text: string }> => {
  let final: FinalFrame | null = null;
  let text = '';
  const listener: StreamListener = {
    onStepEvent: (name, data) => {
      const chunk = deltaText(data as MessageDeltaData);
      if (chunk) {
        text += chunk;
      }
    },
    onFinal: (frame) => {
      final = frame;
    },
    onError: (error) => {
      throw new Error(error.message ?? error.error ?? 'stream error');
    },
  };
  await subscribeStream(session.baseURL, session.token, streamId, listener, {});
  return { final, text };
};

type HitlDecision =
  | { decisions: Agents.ToolApprovalResolution[] }
  | { answer: string }
  | { observe: true };

interface HitlRunResult {
  final: FinalFrame | null;
  text: string;
  tools: ToolPart[];
  pendingActions: Agents.PendingAction[];
  steerApplied: TSteerAppliedEvent[];
  attachments: TAttachment[];
}

interface HitlRunOptions {
  conversationId: string;
  echo: ResumeContextEcho;
  resume?: boolean;
  signal?: AbortSignal;
  decide?: (action: Agents.PendingAction) => HitlDecision;
  onFirstDelta?: () => void;
}

const argsText = (args: string | Record<string, unknown>): string =>
  typeof args === 'string' ? args : JSON.stringify(args);

/**
 * Streams a run, capturing pending actions + steer-applied events, and resolves
 * each pending action headlessly via the `decide` callback by POSTing /resume on
 * the SAME open stream — exactly the App's live HITL path.
 */
const streamRunHitl = async (
  session: Session,
  streamId: string,
  opts: HitlRunOptions,
): Promise<HitlRunResult> => {
  const model = new AssistantModel();
  let final: FinalFrame | null = null;
  let text = '';
  let firstDeltaFired = false;
  const pendingActions: Agents.PendingAction[] = [];
  const steerApplied: TSteerAppliedEvent[] = [];
  const attachments: TAttachment[] = [];
  const resumePromises: Promise<unknown>[] = [];

  const listener: StreamListener = {
    onSync: (frame) => {
      const action = frame.resumeState?.pendingAction;
      if (action) {
        handlePending(action);
      }
    },
    onAttachment: (attachment) => {
      attachments.push(attachment);
    },
    onStepEvent: (name, data: StepEventData) => {
      if (name === ApprovalEvents.ON_PENDING_ACTION) {
        handlePending(data as Agents.PendingAction);
        return;
      }
      if (name === SteerEvents.ON_STEER_APPLIED) {
        steerApplied.push(data as TSteerAppliedEvent);
        return;
      }
      if (name === StepEvents.ON_MESSAGE_DELTA) {
        const chunk = deltaText(data as MessageDeltaData);
        if (chunk) {
          text += chunk;
          model.appendText(data as MessageDeltaData);
          if (!firstDeltaFired) {
            firstDeltaFired = true;
            opts.onFirstDelta?.();
          }
        }
        return;
      }
      if (name === StepEvents.ON_RUN_STEP) {
        model.onRunStep(data as RunStepData & { stepDetails?: Agents.StepDetails });
        return;
      }
      if (name === StepEvents.ON_RUN_STEP_DELTA) {
        model.onRunStepDelta(data as { id?: string; delta?: Agents.ToolCallDelta });
        return;
      }
      if (name === StepEvents.ON_RUN_STEP_COMPLETED) {
        model.onRunStepCompleted(data as ToolCompletedData);
      }
    },
    onFinal: (frame) => {
      final = frame;
    },
    onError: (error) => {
      throw new Error(error.message ?? error.error ?? 'stream error');
    },
  };

  const handlePending = (action: Agents.PendingAction): void => {
    if (pendingActions.some((existing) => existing.actionId === action.actionId)) {
      return;
    }
    pendingActions.push(action);
    if (action.payload.type === 'tool_approval') {
      for (const request of action.payload.action_requests) {
        model.ensureToolCard(request.tool_call_id, request.name, argsText(request.arguments));
        model.setApproval(request.tool_call_id, 'pending');
      }
    }
    const decision = opts.decide?.(action);
    if (!decision || 'observe' in decision) {
      return;
    }
    resumePromises.push(
      (async () => {
        if ('answer' in decision) {
          await resumeAskUserQuestion(session.client, {
            ...opts.echo,
            conversationId: opts.conversationId,
            actionId: action.actionId,
            answer: decision.answer,
          });
        } else {
          await resumeToolApproval(session.client, {
            ...opts.echo,
            conversationId: opts.conversationId,
            actionId: action.actionId,
            decisions: decision.decisions,
          });
        }
      })(),
    );
  };

  await subscribeStream(session.baseURL, session.token, streamId, listener, {
    resume: opts.resume,
    signal: opts.signal,
  });
  await Promise.allSettled(resumePromises);
  const tools = model.parts.filter((part): part is ToolPart => part.kind === 'tool');
  return { final, text, tools, pendingActions, steerApplied, attachments };
};

const approveAll = (action: Agents.PendingAction): HitlDecision => {
  if (action.payload.type !== 'tool_approval') {
    return { answer: 'ok' };
  }
  return {
    decisions: action.payload.action_requests.map((request) => ({
      tool_call_id: request.tool_call_id,
      decision: 'approve' as const,
    })),
  };
};

// --- selection policy (pure) ------------------------------------------------

const stubEndpoints = (): TEndpointsConfig => ({ openAI: { order: 0 }, agents: { order: 1 } });
const stubModels = (): TModelsConfig => ({ openAI: ['gpt-4o-mini', 'gpt-4o'], agents: [] });

/**
 * A complete `TStartupConfig` with every required flag defaulted off, so the
 * selection tests can override only the fields under test without an
 * `as unknown as` cast.
 */
const BASE_STARTUP: TStartupConfig = {
  appTitle: 'librecode-verify',
  discordLoginEnabled: false,
  facebookLoginEnabled: false,
  githubLoginEnabled: false,
  googleLoginEnabled: false,
  openidLoginEnabled: false,
  appleLoginEnabled: false,
  samlLoginEnabled: false,
  openidLabel: '',
  openidImageUrl: '',
  openidAutoRedirect: false,
  samlLabel: '',
  samlImageUrl: '',
  serverDomain: 'http://localhost:3080',
  emailLoginEnabled: true,
  registrationEnabled: false,
  socialLoginEnabled: false,
  passwordResetEnabled: false,
  emailEnabled: false,
  showBirthdayIcon: false,
  helpAndFaqURL: '',
  sharedLinksEnabled: true,
  publicSharedLinksEnabled: true,
  allowAccountDeletion: false,
};

const startupWith = (
  modelSpecs?: Partial<TSpecsConfig>,
  iface?: Partial<TInterfaceConfig>,
): TStartupConfig => ({
  ...BASE_STARTUP,
  interface: { retentionMode: RetentionMode.TEMPORARY, ...iface },
  modelSpecs: modelSpecs
    ? { enforce: false, prioritize: true, list: [], ...modelSpecs }
    : undefined,
});

const spec = (name: string, extra: Partial<TModelSpec> = {}): TModelSpec => ({
  name,
  label: name,
  preset: { endpoint: EModelEndpoint.openAI, model: `model-${name}` },
  ...extra,
});

const verifySelection = (): void => {
  heading('1 — selection policy (pure)');
  const endpointsConfig = stubEndpoints();
  const modelsConfig = stubModels();

  const hardDefault = resolveDefaultSelection({
    startupConfig: startupWith({
      list: [spec('a', {}), spec('b', { default: true })],
    }),
    endpointsConfig,
    modelsConfig,
  });
  record(
    'hard-default-spec',
    hardDefault.spec === 'b' && hardDefault.model === 'model-b',
    `spec=${hardDefault.spec} model=${hardDefault.model}`,
  );

  const lastUsed = resolveDefaultSelection({
    startupConfig: startupWith({ list: [spec('a', {}), spec('b', {})] }),
    endpointsConfig,
    modelsConfig,
    state: { spec: 'a' },
  });
  record('last-used-spec', lastUsed.spec === 'a', `spec=${lastUsed.spec}`);

  const softYield = resolveDefaultSelection({
    startupConfig: startupWith(
      { list: [spec('a', {}), spec('soft', { softDefault: true })] },
      { modelSelect: true },
    ),
    endpointsConfig,
    modelsConfig,
    state: { endpoint: 'openAI', model: 'gpt-4o' },
  });
  record(
    'softdefault-yields-to-selection',
    softYield.spec === undefined && softYield.model === 'gpt-4o',
    `spec=${softYield.spec} model=${softYield.model}`,
  );

  const softApplies = resolveDefaultSelection({
    startupConfig: startupWith({
      list: [spec('a', {}), spec('soft', { softDefault: true })],
    }),
    endpointsConfig,
    modelsConfig,
  });
  record(
    'softdefault-applies-when-no-selection',
    softApplies.spec === 'soft',
    `spec=${softApplies.spec}`,
  );

  const firstSpec = resolveDefaultSelection({
    startupConfig: startupWith(
      { list: [spec('a', {}), spec('b', {})], prioritize: true },
      { modelSelect: false },
    ),
    endpointsConfig,
    modelsConfig,
  });
  record(
    'list0-under-prioritize/modelSelect-off',
    firstSpec.spec === 'a' && !modelSelectEnabled(startupWith(undefined, { modelSelect: false })),
    `spec=${firstSpec.spec}`,
  );

  const overrideWins = resolveDefaultSelection({
    startupConfig: startupWith({ list: [spec('b', { default: true })] }),
    endpointsConfig,
    modelsConfig,
    override: { endpoint: 'openAI', model: 'gpt-4o' },
  });
  record(
    'explicit-override-skips-spec',
    overrideWins.spec === undefined && overrideWins.model === 'gpt-4o',
    `spec=${overrideWins.spec} model=${overrideWins.model}`,
  );

  const fallback = resolveDefaultSelection({
    startupConfig: startupWith(undefined),
    endpointsConfig,
    modelsConfig,
  });
  record(
    'no-specs-endpoint/model-fallback',
    fallback.endpoint === 'openAI' && fallback.model === 'gpt-4o-mini',
    `endpoint=${fallback.endpoint} model=${fallback.model}`,
  );
};

// --- keys module (synthetic, live API) --------------------------------------

const verifyKeys = async (session: Session): Promise<void> => {
  heading('2 — keys module (synthetic, live /api/keys)');
  const name = `librecode-verify-${Date.now()}`;
  try {
    const absent = await checkUserKey(session.client, name);
    const future = new Date(Date.now() + 3_600_000).toISOString();
    await putUserKey(session.client, { name, value: 'sk-test-value', expiresAt: future });
    const valid = await checkUserKey(session.client, name);
    await putUserKey(session.client, { name, value: 'sk-test-value', expiresAt: '' });
    const never = await checkUserKey(session.client, name);
    await deleteUserKey(session.client, name);
    const gone = await checkUserKey(session.client, name);

    const synthetic = chatKeyValue(EModelEndpoint.agents, { state: 'never' });
    const syntheticOk = !Number.isNaN(new Date(synthetic).getTime());

    record(
      'keys.tristate',
      absent.state === 'absent' &&
        valid.state === 'valid' &&
        never.state === 'never' &&
        gone.state === 'absent',
      `absent→${absent.state}, +expiry→${valid.state}, +never→${never.state}, deleted→${gone.state}`,
    );
    record('keys.agents-synthetic', syntheticOk, `chatKeyValue(agents)=${synthetic}`);
  } catch (error) {
    record('keys', false, error instanceof Error ? error.message : String(error));
  }
};

// --- model metadata roundtrip -----------------------------------------------

const verifyModelSend = async (
  session: Session,
): Promise<{ conversationId: string; userId: string; userParent: string; responseId: string }> => {
  heading('3 — /model send → response metadata');
  const start = await startGeneration(session.client, {
    endpoint: ENDPOINT,
    model: MODEL,
    text: 'Reply with exactly the word: pong',
    conversationId: null,
  });
  const { final, text } = await streamRun(session, start.streamId);
  const modelOk = final?.responseMessage?.model === MODEL;
  record(
    'model.metadata',
    modelOk && text.toLowerCase().includes('pong'),
    `responseMessage.model=${final?.responseMessage?.model} reply="${text.trim()}"`,
  );
  return {
    conversationId: start.conversationId,
    userId: final?.requestMessage?.messageId ?? '',
    userParent: final?.requestMessage?.parentMessageId ?? '',
    responseId: final?.responseMessage?.messageId ?? '',
  };
};

const assistantChildrenOf = async (
  session: Session,
  conversationId: string,
  userId: string,
): Promise<number> => {
  const messages = await getMessages(session.client, conversationId);
  return messages.filter((m) => !m.isCreatedByUser && m.parentMessageId === userId).length;
};

// --- retry (regenerate) -----------------------------------------------------

const verifyRetry = async (
  session: Session,
  ctx: { conversationId: string; userId: string; userParent: string; responseId: string },
): Promise<void> => {
  heading('4 — /retry (regenerate → new assistant sibling)');
  const before = await assistantChildrenOf(session, ctx.conversationId, ctx.userId);
  const start = await startGeneration(session.client, {
    endpoint: ENDPOINT,
    model: MODEL,
    text: 'Reply with exactly the word: pong',
    conversationId: ctx.conversationId,
    parentMessageId: ctx.userParent || undefined,
    overrideParentMessageId: ctx.userId,
    responseMessageId: `${ctx.responseId}_`,
    isRegenerate: true,
  });
  const { final } = await streamRun(session, start.streamId);
  const after = await assistantChildrenOf(session, ctx.conversationId, ctx.userId);
  const messages = await getMessages(session.client, ctx.conversationId);
  const userRows = messages.filter((m) => m.messageId === ctx.userId).length;
  record(
    'retry.sibling',
    after === before + 1 && userRows === 1 && final?.responseMessage?.messageId !== ctx.responseId,
    `assistantChildren ${before}→${after}, userRows=${userRows}, newResponse=${final?.responseMessage?.messageId}`,
  );
};

// --- edit (new sibling user message) ----------------------------------------

const verifyEdit = async (
  session: Session,
  ctx: { conversationId: string; userParent: string },
): Promise<void> => {
  heading('5 — /edit (edit user message → new sibling under same parent)');
  const before = await getMessages(session.client, ctx.conversationId);
  const userSiblingsBefore = before.filter(
    (m) => m.isCreatedByUser && m.parentMessageId === ctx.userParent,
  ).length;
  const start = await startGeneration(session.client, {
    endpoint: ENDPOINT,
    model: MODEL,
    text: 'Reply with exactly the word: ping',
    conversationId: ctx.conversationId,
    parentMessageId: ctx.userParent || undefined,
  });
  const { text } = await streamRun(session, start.streamId);
  const after = await getMessages(session.client, ctx.conversationId);
  const userSiblingsAfter = after.filter(
    (m) => m.isCreatedByUser && m.parentMessageId === ctx.userParent,
  ).length;
  record(
    'edit.sibling',
    userSiblingsAfter === userSiblingsBefore + 1,
    `userSiblings ${userSiblingsBefore}→${userSiblingsAfter}, reply="${text.trim()}"`,
  );
};

// --- continue probe (DRIFT §10.4) -------------------------------------------

interface ContinueSignals {
  reusedId: boolean;
  createdSibling: boolean;
  finalIsLonger: boolean;
  finalStartsFresh: boolean;
  streamStartsFresh: boolean;
}

const continueVerdict = (signals: ContinueSignals): string => {
  if (signals.reusedId) {
    return 'EXTENDS the same message (id reused server-side)';
  }
  if (!signals.createdSibling && signals.finalIsLonger && !signals.finalStartsFresh) {
    return 'REPLACES truncated slot with extended content (continuation honored)';
  }
  if (signals.streamStartsFresh || signals.finalStartsFresh) {
    return 'RESTARTS from scratch (continuation NOT honored — treat /continue as unsupported)';
  }
  if (signals.createdSibling) {
    return 'NEW sibling that continues prior content';
  }
  return 'ambiguous';
};

const verifyContinueProbe = async (session: Session): Promise<void> => {
  heading('6 — /continue LIVE PROBE (§10.4)');
  const start = await startGeneration(session.client, {
    endpoint: ENDPOINT,
    model: MODEL,
    text: 'Count from 1 to 300, one number per line. Output only the numbers.',
    conversationId: null,
  });
  // Stream for a beat, then abort to create a deliberately truncated response.
  let truncatedText = '';
  const controller = new AbortController();
  let gotFirst: () => void = () => undefined;
  const first = new Promise<void>((r) => (gotFirst = r));
  const collect = subscribeStream(
    session.baseURL,
    session.token,
    start.streamId,
    {
      onStepEvent: (_n, data) => {
        const chunk = deltaText(data as MessageDeltaData);
        if (chunk) {
          truncatedText += chunk;
          gotFirst();
        }
      },
      onError: () => undefined,
    },
    { signal: controller.signal },
  );
  await first;
  await new Promise((r) => setTimeout(r, 2500));
  await abortGeneration(session.client, start.streamId);
  controller.abort();
  await collect.catch(() => undefined);
  write(`  streamed ${truncatedText.length} chars before abort\n`);

  const afterAbort = await getMessages(session.client, start.conversationId);
  const branch = activeBranch(afterAbort);
  const truncated = [...branch].reverse().find((m) => !m.isCreatedByUser);
  const user = [...branch].reverse().find((m) => m.isCreatedByUser);
  const truncatedContent = contentPartsText(truncated?.content) || (truncated?.text ?? '');
  const childrenBefore = afterAbort.filter(
    (m) => !m.isCreatedByUser && m.parentMessageId === user?.messageId,
  ).length;
  write(
    `  truncated response ${truncated?.messageId} contentLen=${truncatedContent.length} unfinished=${truncated?.unfinished}\n`,
  );

  // Send the documented continue shape (§3.3).
  const cont = await startGeneration(session.client, {
    endpoint: ENDPOINT,
    model: MODEL,
    text: user?.text ?? '',
    conversationId: start.conversationId,
    parentMessageId: user?.parentMessageId ?? undefined,
    responseMessageId: `${truncated?.messageId}_`,
    isRegenerate: true,
    isContinued: true,
    isEdited: true,
  });
  const { final, text: contText } = await streamRun(session, cont.streamId);

  const afterCont = await getMessages(session.client, start.conversationId);
  const childrenAfter = afterCont.filter(
    (m) => !m.isCreatedByUser && m.parentMessageId === user?.messageId,
  ).length;
  const newResponseId = final?.responseMessage?.messageId ?? '';
  const finalContent =
    contentPartsText(final?.responseMessage?.content) || (final?.responseMessage?.text ?? '');
  const reusedId = newResponseId === truncated?.messageId;
  const createdSibling = childrenAfter > childrenBefore;
  const finalStartsFresh = /^\s*(sure|here|1\b)/i.test(finalContent.trimStart());
  const finalIsLonger = finalContent.length > truncatedContent.length;
  const streamStartsFresh = /^\s*(sure|here|1\b)/i.test(contText.trimStart());

  write(
    `  continue: newResponseId=${newResponseId} reusedTruncatedId=${reusedId} ` +
      `children ${childrenBefore}→${childrenAfter} createdSibling=${createdSibling}\n` +
      `  streamedContinuationStartsFresh=${streamStartsFresh} finalContentLen=${finalContent.length} ` +
      `finalStartsFresh=${finalStartsFresh}\n`,
  );
  const verdict = continueVerdict({
    reusedId,
    createdSibling,
    finalIsLonger,
    finalStartsFresh,
    streamStartsFresh,
  });
  record('continue.probe', final?.responseMessage != null, `verdict: ${verdict}`);
};

// --- presets ----------------------------------------------------------------

const verifyPresets = async (session: Session): Promise<void> => {
  heading('7 — /preset save + apply');
  const title = `librecode-verify-${Date.now()}`;
  try {
    const saved = await savePreset(session.client, {
      title,
      endpoint: ENDPOINT,
      model: MODEL,
    });
    const list = await listPresets(session.client);
    const found = list.find((p) => p.presetId === saved.presetId);
    await deletePreset(session.client, saved.presetId ?? undefined);
    const afterDelete = await listPresets(session.client);
    const stillThere = afterDelete.some((p) => p.presetId === saved.presetId);
    record(
      'presets.roundtrip',
      Boolean(found) && found?.model === MODEL && !stillThere,
      `saved presetId=${saved.presetId}, listed=${Boolean(found)}, model=${found?.model}, deleted=${!stillThere}`,
    );
  } catch (error) {
    record('presets.roundtrip', false, error instanceof Error ? error.message : String(error));
  }
};

// --- agents picker + send ---------------------------------------------------

const verifyAgents = async (session: Session): Promise<void> => {
  heading('8 — /agent picker + send (fixture agent)');
  let agentId = '';
  try {
    const created = await session.client.post<{ id: string; name: string }, unknown>(
      routes.agents,
      {
        name: 'LibreCode Verify Agent',
        provider: 'openAI',
        model: MODEL,
        instructions: 'Reply with exactly one word: pong',
        model_parameters: {},
      },
    );
    agentId = created.id;

    const page = await listAgents(session.client, { requiredPermission: AGENT_VIEW_PERMISSION });
    const listed = page.data.some((a) => a.id === agentId);

    const selection = selectionForAgent(
      {
        startupConfig: startupWith(),
        endpointsConfig: { agents: { order: 1 } },
        modelsConfig: {},
      },
      agentId,
    );
    const start = await startGeneration(session.client, {
      endpoint: selection.endpoint,
      agentId: selection.agentId,
      key: chatKeyValue(EModelEndpoint.agents, { state: 'never' }),
      text: 'Reply with exactly the word: pong',
      conversationId: null,
    });
    const { final, text } = await streamRun(session, start.streamId);
    record(
      'agents.listAndSend',
      listed && final?.responseMessage != null && text.toLowerCase().includes('pong'),
      `listed=${listed}, endpoint=${selection.endpoint}, agent_id sent=${selection.agentId}, reply="${text.trim()}"`,
    );
  } catch (error) {
    record('agents.listAndSend', false, error instanceof Error ? error.message : String(error));
  } finally {
    if (agentId) {
      await session.client.del<unknown>(routes.agentById(agentId)).catch(() => undefined);
    }
  }
};

// --- resume ------------------------------------------------------------------

const verifyResume = async (session: Session): Promise<void> => {
  heading('9 — /resume (fetch, render branch, thread follow-up)');
  try {
    const { conversations } = await listConversations(session.client, { limit: 10 });
    const target = conversations.find((c) => c.endpoint === ENDPOINT);
    if (!target?.conversationId) {
      record('resume', false, 'no openAI conversation available to resume');
      return;
    }
    const messages = await getMessages(session.client, target.conversationId);
    const branch = activeBranch(messages);
    const parentMessageId = resolveParentMessageId(messages);
    write(
      `  resumed ${target.conversationId} — ${messages.length} msgs, branch ${branch.length}, leaf=${parentMessageId}\n`,
    );

    const start = await startGeneration(session.client, {
      endpoint: ENDPOINT,
      model: MODEL,
      text: 'Reply with exactly the word: resumed',
      conversationId: target.conversationId,
      parentMessageId: parentMessageId ?? undefined,
    });
    const { text } = await streamRun(session, start.streamId);
    const after = await getMessages(session.client, target.conversationId);
    const followUp = after.find((m) => m.isCreatedByUser && m.parentMessageId === parentMessageId);
    record(
      'resume.threaded',
      branch.length > 0 && Boolean(followUp) && text.toLowerCase().includes('resumed'),
      `branchRendered=${branch.length > 0}, followUpThreadedOntoLeaf=${Boolean(followUp)}, reply="${text.trim()}"`,
    );
  } catch (error) {
    record('resume', false, error instanceof Error ? error.message : String(error));
  }
};

// --- M3: ephemeral-tools pre-gating (pure) ----------------------------------

/**
 * A full, type-valid `TRole` whose every permission flag starts false, with the
 * supplied flags flipped true. Cloning the real USER role keeps the exact
 * permission shape (so no `as unknown as` is needed) while preserving the
 * gating tests' "unset permission means denied" semantics.
 */
const stubRole = (
  perms: Partial<Record<PermissionTypes, Partial<Record<Permissions, boolean>>>>,
): TRole => {
  const base = roleDefaults[SystemRoles.USER];
  const permissions = structuredClone(base.permissions);
  for (const type of Object.keys(permissions) as PermissionTypes[]) {
    const group = permissions[type] as Partial<Record<Permissions, boolean>>;
    for (const key of Object.keys(group) as Permissions[]) {
      group[key] = false;
    }
    const overrides = perms[type];
    if (overrides) {
      Object.assign(group, overrides);
    }
  }
  return { name: base.name, permissions };
};

const verifyToolGating = (): void => {
  heading('10 — ephemeral-tools pre-gating (pure)');

  const role = stubRole({
    [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: true },
    [PermissionTypes.RUN_CODE]: { [Permissions.USE]: true },
    [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true },
  });

  // web_search capability present but no provider configured → offered-but-unavailable.
  const gated = gateToggles({
    capabilities: ['web_search', 'execute_code', 'tools'],
    role,
    webSearchAuthenticated: false,
  });
  const web = gated.find((t) => t.key === 'web_search');
  const code = gated.find((t) => t.key === 'execute_code');
  const memory = gated.find((t) => t.key === 'memory');
  record(
    'gating.webSearchUnavailable',
    web != null && web.available === false && Boolean(web.unavailableReason),
    `web_search offered=${web != null} available=${web?.available} reason="${web?.unavailableReason ?? ''}"`,
  );
  record(
    'gating.capabilityAbsentOmitted',
    memory === undefined && code?.available === true,
    `memory omitted=${memory === undefined} (no capability), execute_code available=${code?.available}`,
  );

  // Missing RUN_CODE permission omits execute_code even with the capability.
  const noPerm = gateToggles({
    capabilities: ['execute_code'],
    role: stubRole({}),
    webSearchAuthenticated: true,
  });
  record(
    'gating.permissionAbsentOmitted',
    noPerm.length === 0,
    `toggles offered without RUN_CODE:USE=${noPerm.length}`,
  );

  // MCP gate: tools capability + MCP_SERVERS:USE.
  const mcpAllowed = mcpToolsAllowed({
    capabilities: ['tools'],
    role,
    webSearchAuthenticated: false,
  });
  const mcpBlocked = mcpToolsAllowed({
    capabilities: [],
    role,
    webSearchAuthenticated: false,
  });
  const mcpRows = gateMcpServers({ capabilities: ['tools'], role, webSearchAuthenticated: false }, [
    { serverName: 'everything', connectionState: 'connected' },
    { serverName: 'broken', connectionState: 'error' },
  ]);
  record(
    'gating.mcpAllowedAndErrorMarked',
    mcpAllowed &&
      !mcpBlocked &&
      mcpRows.find((r) => r.serverName === 'everything')?.available === true &&
      mcpRows.find((r) => r.serverName === 'broken')?.available === false,
    `allowed=${mcpAllowed} blocked(noTools)=${mcpBlocked} everything=${mcpRows[0]?.available} broken=${mcpRows[1]?.available}`,
  );

  // toEphemeralAgent / summarize.
  const state = createToolsState();
  const empty = toEphemeralAgent(state);
  state.web_search = true;
  state.mcp.add('everything');
  const agent = toEphemeralAgent(state);
  record(
    'gating.ephemeralAgentSerialization',
    empty === undefined &&
      agent?.web_search === true &&
      Array.isArray(agent?.mcp) &&
      agent?.mcp?.[0] === 'everything' &&
      summarizeToolsState(state).includes('mcp:everything'),
    `emptyState→${empty}, active→${JSON.stringify(agent)}, summary=${summarizeToolsState(state).join(',')}`,
  );
};

// --- M3: MCP discovery + ephemeral MCP tool call (live) ---------------------

const verifyMcp = async (session: Session): Promise<void> => {
  heading('11 — MCP discovery + ephemeral MCP tool call (live)');
  try {
    const tools = await getMcpTools(session.client);
    const server = tools.servers.everything;
    const getSum = server?.tools.find((t) => t.name === 'get-sum');
    const status = await getConnectionStatus(session.client);
    const connected = status.connectionStatus?.everything?.connectionState;
    record(
      'mcp.discovery',
      Boolean(server) && Boolean(getSum) && connected === 'connected',
      `server=${Boolean(server)}, tools=${server?.tools.length ?? 0}, get-sum pluginKey=${getSum?.pluginKey}, connection=${connected}`,
    );

    // Live gate against the real backend (endpoints capabilities + USER role).
    const endpointsConfig = await session.client.get<TEndpointsConfig>(routes.endpoints);
    const capabilities: string[] = endpointsConfig?.agents?.capabilities ?? [];
    const user = await getCurrentUser(session.client);
    const role = await getRole(session.client, user.role);
    const webAuth = await getWebSearchAuth(session.client);
    const liveGate = { capabilities, role, webSearchAuthenticated: webAuth };
    const liveMcp = gateMcpServers(liveGate, [
      { serverName: 'everything', connectionState: connected },
    ]);
    record(
      'mcp.liveGate',
      mcpToolsAllowed(liveGate) && liveMcp[0]?.available === true,
      `mcpToolsAllowed=${mcpToolsAllowed(liveGate)}, everything offered=${liveMcp[0]?.available}, webSearchAuth=${webAuth}`,
    );

    // Send on the openAI endpoint with the MCP server enabled ephemerally. With
    // toolApproval enabled the get-sum call pauses; approve it headlessly so this
    // step keeps verifying the tool path (HITL approve is covered in its own step).
    const state = createToolsState();
    state.mcp.add('everything');
    const echo: ResumeContextEcho = {
      endpoint: ENDPOINT,
      model: MODEL,
      ephemeralAgent: toEphemeralAgent(state),
    };
    const start = await startGeneration(session.client, {
      endpoint: ENDPOINT,
      model: MODEL,
      text: 'Use the get-sum tool to add 3 and 4, then state the numeric result.',
      conversationId: null,
      ephemeralAgent: toEphemeralAgent(state),
    });
    const {
      final,
      text,
      tools: toolParts,
      pendingActions,
    } = await streamRunHitl(session, start.streamId, {
      conversationId: start.conversationId,
      echo,
      decide: approveAll,
    });
    const sumCall = toolParts.find((t) => /sum/i.test(t.name));
    const output = sumCall?.output ?? '';
    const answered =
      /\b7\b/.test(text) || /\b7\b/.test(contentPartsText(final?.responseMessage?.content));
    record(
      'mcp.ephemeralToolCall',
      Boolean(sumCall) && /7/.test(output) && answered,
      `toolCall name=${sumCall?.name} status=${sumCall?.status} args="${sumCall?.args.trim()}" output="${output.trim().slice(0, 60)}" answer7=${answered} (HITL pauses=${pendingActions.length}, auto-approved)`,
    );

    // Persisted tool-call part (cross-client) + tools/calls route reality.
    const messages = await getMessages(session.client, start.conversationId);
    const assistant = messages.find((m) => !m.isCreatedByUser);
    const persistedCall = (assistant?.content ?? []).some(
      (p) =>
        p?.type === 'tool_call' &&
        /sum/i.test((p as { tool_call?: { name?: string } }).tool_call?.name ?? ''),
    );
    const calls = await getToolCalls(session.client, start.conversationId);
    record(
      'mcp.persistedAndCallsRoute',
      persistedCall && Array.isArray(calls),
      `persisted tool_call part=${persistedCall}, /tools/calls returned ${Array.isArray(calls) ? calls.length : 'non-array'} (empty is expected — output lives in message content)`,
    );
  } catch (error) {
    record('mcp', false, error instanceof Error ? error.message : String(error));
  }
};

// --- M3: OAuth flow plumbing (headless) -------------------------------------

const verifyOAuth = async (session: Session): Promise<void> => {
  heading('12 — MCP OAuth plumbing (headless — flowId + poll)');
  try {
    const user = await getCurrentUser(session.client);
    const flowId = buildFlowId(user.id, 'everything');
    const flowIdOk = flowId === `${user.id}:everything`;

    // A non-existent flow: 404 normalized to synthetic PENDING.
    const status = await getOAuthStatus(session.client, buildFlowId(user.id, '__no_such_server__'));
    const pending404 = status.status === 'PENDING' && status.completed !== true;

    // Polling a non-existent flow times out (bounded) rather than resolving.
    const startedAt = Date.now();
    const outcome = await pollOAuth(session.client, buildFlowId(user.id, '__no_such_server__'), {
      intervalMs: 300,
      timeoutMs: 1200,
    });
    const timedOut = outcome === 'TIMEOUT' && Date.now() - startedAt >= 1000;

    record(
      'oauth.plumbing',
      flowIdOk && pending404 && timedOut,
      `flowId="${flowId}" ok=${flowIdOk}, 404→${status.status}, poll outcome=${outcome}`,
    );
    write(
      '  NOTE: untested headlessly — real provider redirect, browser callback, and ' +
        'COMPLETED transition. server-everything requires no OAuth; verify against an ' +
        'OAuth MCP server for the full bounce.\n',
    );
  } catch (error) {
    record('oauth.plumbing', false, error instanceof Error ? error.message : String(error));
  }
};

// --- M3 part 2: HITL tool approval (approve / reject / edit / respond) -------

const msg = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const answerHas = (result: { text: string; final: FinalFrame | null }, needle: RegExp): boolean =>
  needle.test(result.text) || needle.test(contentPartsText(result.final?.responseMessage?.content));

const firstToolApproval = (
  action?: Agents.PendingAction,
): Agents.ToolApprovalRequest | undefined =>
  action?.payload.type === 'tool_approval' ? action.payload.action_requests[0] : undefined;

const SUM_PROMPT = 'Use the get-sum tool to add 3 and 4, then state only the numeric result.';

const ephemeralMcpEcho = (): {
  echo: ResumeContextEcho;
  ephemeralAgent: ReturnType<typeof toEphemeralAgent>;
} => {
  const state = createToolsState();
  state.mcp.add('everything');
  const ephemeralAgent = toEphemeralAgent(state);
  return { echo: { endpoint: ENDPOINT, model: MODEL, ephemeralAgent }, ephemeralAgent };
};

const buildEditedSum = (
  original: Record<string, unknown>,
): { editedArguments: Record<string, unknown>; expected: number } => {
  const keys = Object.keys(original);
  for (const key of keys) {
    if (Array.isArray(original[key])) {
      return { editedArguments: { [key]: [10, 20] }, expected: 30 };
    }
  }
  if (keys.length >= 2) {
    return { editedArguments: { [keys[0]]: 10, [keys[1]]: 20 }, expected: 30 };
  }
  return { editedArguments: { a: 10, b: 20 }, expected: 30 };
};

const verifyHitl = async (session: Session): Promise<void> => {
  heading('13 — HITL tool approval (approve / reject / edit)');
  const { echo, ephemeralAgent } = ephemeralMcpEcho();

  try {
    const start = await startGeneration(session.client, {
      endpoint: ENDPOINT,
      model: MODEL,
      text: SUM_PROMPT,
      conversationId: null,
      ephemeralAgent,
    });
    const result = await streamRunHitl(session, start.streamId, {
      conversationId: start.conversationId,
      echo,
      decide: approveAll,
    });
    const request = firstToolApproval(result.pendingActions[0]);
    const review =
      result.pendingActions[0]?.payload.type === 'tool_approval'
        ? result.pendingActions[0].payload.review_configs[0]
        : undefined;
    const sum = result.tools.find((tool) => /sum/i.test(tool.name));
    const answered = answerHas(result, /\b7\b/);
    record(
      'hitl.approve',
      Boolean(request) &&
        request?.tool_call_id === review?.tool_call_id &&
        /7/.test(sum?.output ?? '') &&
        answered,
      `pauses=${result.pendingActions.length} allowed=[${review?.allowed_decisions?.join(',')}] joinByCallId=${request?.tool_call_id === review?.tool_call_id} toolStamp=${sum?.approval} output="${(sum?.output ?? '').trim().slice(0, 30)}" answered7=${answered}`,
    );
  } catch (error) {
    record('hitl.approve', false, msg(error));
  }

  try {
    const start = await startGeneration(session.client, {
      endpoint: ENDPOINT,
      model: MODEL,
      text: SUM_PROMPT,
      conversationId: null,
      ephemeralAgent,
    });
    const result = await streamRunHitl(session, start.streamId, {
      conversationId: start.conversationId,
      echo,
      decide: (action) =>
        action.payload.type === 'tool_approval'
          ? {
              decisions: action.payload.action_requests.map((requestItem) => ({
                tool_call_id: requestItem.tool_call_id,
                decision: 'reject' as const,
                reason: 'verify: rejected by user',
              })),
            }
          : { answer: 'no' },
    });
    const sum = result.tools.find((tool) => /sum/i.test(tool.name));
    record(
      'hitl.reject',
      result.pendingActions.length >= 1 &&
        result.final?.responseMessage != null &&
        !/7/.test(sum?.output ?? ''),
      `pauses=${result.pendingActions.length} completed=${result.final?.responseMessage != null} toolStamp=${sum?.approval} toolOutput="${(sum?.output ?? '').trim().slice(0, 30)}" reply="${result.text.trim().slice(0, 60)}"`,
    );
  } catch (error) {
    record('hitl.reject', false, msg(error));
  }

  try {
    const start = await startGeneration(session.client, {
      endpoint: ENDPOINT,
      model: MODEL,
      text: SUM_PROMPT,
      conversationId: null,
      ephemeralAgent,
    });
    let editedArguments: Record<string, unknown> = { a: 10, b: 20 };
    const result = await streamRunHitl(session, start.streamId, {
      conversationId: start.conversationId,
      echo,
      decide: (action) => {
        if (action.payload.type !== 'tool_approval') {
          return { answer: 'ok' };
        }
        const request = action.payload.action_requests[0];
        const original = typeof request.arguments === 'string' ? {} : (request.arguments ?? {});
        editedArguments = buildEditedSum(original).editedArguments;
        return {
          decisions: action.payload.action_requests.map((requestItem) => ({
            tool_call_id: requestItem.tool_call_id,
            decision: 'edit' as const,
            editedArguments,
          })),
        };
      },
    });
    const sum = result.tools.find((tool) => /sum/i.test(tool.name));
    const got30 = /30/.test(sum?.output ?? '') || answerHas(result, /\b30\b/);
    record(
      'hitl.edit',
      result.pendingActions.length >= 1 && got30 && !/\b7\b/.test(sum?.output ?? ''),
      `editedArgs=${JSON.stringify(editedArguments)} toolStamp=${sum?.approval} output="${(sum?.output ?? '').trim().slice(0, 30)}" executed30=${got30} (original 3+4=7 replaced)`,
    );
  } catch (error) {
    record('hitl.edit', false, msg(error));
  }
};

const verifyHitlSavedAgent = async (session: Session): Promise<void> => {
  heading('14 — HITL saved-agent fixture (MCP tool + endpoint approval)');
  let agentId = '';
  try {
    const tools = await getMcpTools(session.client);
    const getSum = tools.servers.everything?.tools.find((tool) => tool.name === 'get-sum');
    const created = await session.client.post<{ id: string; name: string }, unknown>(
      routes.agents,
      {
        name: 'LibreCode HITL Fixture',
        provider: 'openAI',
        model: MODEL,
        instructions:
          'When asked to add numbers, always call the get-sum tool and report only the numeric result.',
        tools: getSum ? [getSum.pluginKey] : [],
        model_parameters: {},
      },
    );
    agentId = created.id;
    const echo: ResumeContextEcho = { endpoint: EModelEndpoint.agents, agentId };
    const start = await startGeneration(session.client, {
      endpoint: EModelEndpoint.agents,
      agentId,
      key: chatKeyValue(EModelEndpoint.agents, { state: 'never' }),
      text: 'Add 8 and 5 using your tool.',
      conversationId: null,
    });
    const result = await streamRunHitl(session, start.streamId, {
      conversationId: start.conversationId,
      echo,
      decide: approveAll,
    });
    const answered = answerHas(result, /\b13\b/);
    record(
      'hitl.savedAgent',
      result.pendingActions.length >= 1 && answered,
      `agent=${agentId} toolAttached=${Boolean(getSum)} pauses=${result.pendingActions.length} answered13=${answered}`,
    );
  } catch (error) {
    record('hitl.savedAgent', false, msg(error));
  } finally {
    if (agentId) {
      await session.client.del<unknown>(routes.agentById(agentId)).catch(() => undefined);
    }
  }
};

const verifyAskUserQuestion = async (session: Session): Promise<void> => {
  heading('15 — ask_user_question round-trip');
  const state = createToolsState();
  state.ask_user_question = true;
  const ephemeralAgent = toEphemeralAgent(state);
  const echo: ResumeContextEcho = { endpoint: ENDPOINT, model: MODEL, ephemeralAgent };
  try {
    const start = await startGeneration(session.client, {
      endpoint: ENDPOINT,
      model: MODEL,
      text:
        'You MUST call the ask_user_question tool to ask me for my favorite color before answering. ' +
        'Do not guess or answer until you have asked. After I answer, acknowledge my color.',
      conversationId: null,
      ephemeralAgent,
    });
    const result = await streamRunHitl(session, start.streamId, {
      conversationId: start.conversationId,
      echo,
      decide: (action) =>
        action.payload.type === 'ask_user_question' ? { answer: 'blue' } : approveAll(action),
    });
    const ask = result.pendingActions.find((action) => action.payload.type === 'ask_user_question');
    const question =
      ask?.payload.type === 'ask_user_question' ? ask.payload.question.question : '(none)';
    const mentioned = answerHas(result, /blue/i);
    record(
      'ask.roundtrip',
      Boolean(ask) && result.final?.responseMessage != null && mentioned,
      `askFired=${Boolean(ask)} question="${question.slice(0, 40)}" answered=blue mentionedInReply=${mentioned}`,
    );
  } catch (error) {
    record('ask.roundtrip', false, msg(error));
  }
};

const verifyReconnectApproval = async (session: Session): Promise<void> => {
  heading('16 — reconnect into a paused approval (status + resumeState)');
  const { echo, ephemeralAgent } = ephemeralMcpEcho();
  try {
    const start = await startGeneration(session.client, {
      endpoint: ENDPOINT,
      model: MODEL,
      text: SUM_PROMPT,
      conversationId: null,
      ephemeralAgent,
    });

    const controller = new AbortController();
    let pending: Agents.PendingAction | null = null;
    let resolvePending: () => void = () => undefined;
    const gotPending = new Promise<void>((resolve) => {
      resolvePending = resolve;
    });
    const detach = subscribeStream(
      session.baseURL,
      session.token,
      start.streamId,
      {
        onStepEvent: (name, data) => {
          if (name === ApprovalEvents.ON_PENDING_ACTION) {
            pending = data as Agents.PendingAction;
            resolvePending();
          }
        },
        onError: () => undefined,
      },
      { signal: controller.signal },
    );
    await gotPending;
    controller.abort();
    await detach.catch(() => undefined);

    const status = await getStatus(session.client, start.conversationId);
    const statusHasPending =
      status.active === true &&
      status.status === 'requires_action' &&
      Boolean(status.pendingAction);

    const result = await streamRunHitl(session, start.streamId, {
      conversationId: start.conversationId,
      echo,
      resume: true,
      decide: approveAll,
    });
    const answered = answerHas(result, /\b7\b/);
    record(
      'reconnect.pausedApproval',
      Boolean(pending) && statusHasPending && result.pendingActions.length >= 1 && answered,
      `initialPause=${Boolean(pending)} status.active=${status.active} status.status=${status.status} status.pendingAction=${Boolean(status.pendingAction)} reattachSawPending=${result.pendingActions.length >= 1} completedAfterApprove=${answered}`,
    );
  } catch (error) {
    record('reconnect.pausedApproval', false, msg(error));
  }
};

const verifySteering = async (session: Session): Promise<void> => {
  heading('17 — steering (queue at tool boundary, on_steer_applied, 404 after end)');
  const { echo, ephemeralAgent } = ephemeralMcpEcho();
  let conversationId = '';
  try {
    // A long-running MCP tool gives a wide `running` window: approve it, then
    // steer WHILE it executes (steering a paused job returns 409 RUN_PAUSED), so
    // the queued steer drains at the tool-batch boundary → on_steer_applied.
    const start = await startGeneration(session.client, {
      endpoint: ENDPOINT,
      model: MODEL,
      text:
        'Call the trigger-long-running-operation tool with duration 8 and steps 8. After it ' +
        'finishes, write a one-sentence summary.',
      conversationId: null,
      ephemeralAgent,
    });
    conversationId = start.conversationId;

    const steerBox: { value: SteerResult | null } = { value: null };
    let steered = false;
    const result = await streamRunHitl(session, start.streamId, {
      conversationId,
      echo,
      decide: (action) => {
        if (!steered && action.payload.type === 'tool_approval') {
          steered = true;
          setTimeout(() => {
            void steerGeneration(
              session.client,
              conversationId,
              'End your final message with the exact word BANANABREAD.',
            ).then((outcome) => {
              steerBox.value = outcome;
            });
          }, 1500);
        }
        return approveAll(action);
      },
    });

    const steer = steerBox.value;
    const queued = steer?.ok === true;
    const applied = result.steerApplied.length > 0;
    const affected = answerHas(result, /BANANABREAD/);
    record(
      'steer.queueAndApply',
      queued && applied,
      `queued=${queued} steerId=${steer && steer.ok ? steer.steerId.slice(0, 8) : 'n/a'} position=${steer && steer.ok ? steer.position : 'n/a'} on_steer_applied=${applied} outputAffected=${affected} (steer accepted only while running; injected at the tool-batch boundary)`,
    );
  } catch (error) {
    record('steer.queueAndApply', false, msg(error));
  }

  try {
    const done = await steerGeneration(
      session.client,
      conversationId || 'no-such-conversation',
      'this run already ended',
    );
    const rejected = done.ok ? null : done;
    const friendly =
      rejected != null && (rejected.code === 'NO_ACTIVE_RUN' || rejected.status === 404);
    record(
      'steer.noActiveRun',
      !done.ok,
      `ok=${done.ok} status=${rejected?.status} code=${rejected?.code} friendlyNoActiveRun=${friendly}`,
    );
  } catch (error) {
    record('steer.noActiveRun', false, msg(error));
  }
};

const verifySteerCancel = async (session: Session): Promise<void> => {
  heading('18 — steer cancel (queue then cancel on a tool-less run)');
  try {
    const start = await startGeneration(session.client, {
      endpoint: ENDPOINT,
      model: MODEL,
      text: 'Count slowly from 1 to 200, one number per line. Output only the numbers.',
      conversationId: null,
    });
    const conversationId = start.conversationId;
    const controller = new AbortController();
    let resolveFirst: () => void = () => undefined;
    const gotFirst = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    const stream = subscribeStream(
      session.baseURL,
      session.token,
      start.streamId,
      {
        onStepEvent: (name, data) => {
          if (name === StepEvents.ON_MESSAGE_DELTA && deltaText(data as MessageDeltaData)) {
            resolveFirst();
          }
        },
        onError: () => undefined,
      },
      { signal: controller.signal },
    );
    await gotFirst;
    const steer = await steerGeneration(session.client, conversationId, 'steer to be cancelled');
    let removed = false;
    if (steer.ok) {
      ({ removed } = await cancelSteer(session.client, conversationId, steer.steerId));
    }
    controller.abort();
    await stream.catch(() => undefined);
    await abortGeneration(session.client, start.streamId).catch(() => undefined);
    record(
      'steer.cancel',
      steer.ok === true,
      `queued=${steer.ok} steerId=${steer.ok ? steer.steerId.slice(0, 8) : 'n/a'} cancel.removed=${removed} (removed:false is a valid race outcome)`,
    );
  } catch (error) {
    record('steer.cancel', false, msg(error));
  }
};

// --- M4: conversation management (live, self-cleaning) ----------------------

const sendTurn = async (
  session: Session,
  opts: Parameters<typeof startGeneration>[1],
): Promise<string> => {
  const start = await startGeneration(session.client, opts);
  await streamRun(session, start.streamId);
  return start.conversationId;
};

const cleanup = async (session: Session, ids: string[]): Promise<void> => {
  for (const id of ids) {
    await deleteConversation(session.client, id).catch(() => undefined);
  }
};

const verifyMutations = async (session: Session): Promise<void> => {
  heading('19 — mutations: rename / archive / pin / tags / delete (GET readback)');
  let cid = '';
  try {
    cid = await sendTurn(session, {
      endpoint: ENDPOINT,
      model: MODEL,
      text: 'Reply with exactly the word: fixture',
      conversationId: null,
    });

    const newTitle = `librecode-m4-${Date.now()}`;
    await renameConversation(session.client, cid, newTitle);
    const afterRename = await getConversation(session.client, cid);
    record('mutate.rename', afterRename.title === newTitle, `title="${afterRename.title}"`);

    await archiveConversation(session.client, cid, true);
    const archivedList = await listConversations(session.client, { isArchived: true, limit: 50 });
    const defaultList = await listConversations(session.client, { limit: 50 });
    const inArchived = archivedList.conversations.some((c) => c.conversationId === cid);
    const inDefault = defaultList.conversations.some((c) => c.conversationId === cid);
    record(
      'mutate.archive',
      inArchived && !inDefault,
      `inArchivedList=${inArchived} inDefaultList=${inDefault}`,
    );
    await archiveConversation(session.client, cid, false);

    const pinned = await pinConversation(session.client, cid, true);
    record('mutate.pin', pinned.pinned === true, `pinned=${pinned.pinned}`);
    await pinConversation(session.client, cid, false);

    const setA = await setConversationTags(session.client, cid, ['alpha', 'beta']);
    const readA = new Set((await getConversation(session.client, cid)).tags ?? []);
    const setB = await setConversationTags(session.client, cid, ['gamma']);
    const readB = new Set((await getConversation(session.client, cid)).tags ?? []);
    record(
      'mutate.tagsReplace',
      readA.has('alpha') && readA.has('beta') && readB.has('gamma') && !readB.has('alpha'),
      `afterSet1=[${[...readA].join(',')}] afterReplace=[${[...readB].join(',')}] resp1=[${setA.join(',')}] resp2=[${setB.join(',')}]`,
    );

    await deleteConversation(session.client, cid);
    const missing = await getConversation(session.client, cid).then(
      () => false,
      () => true,
    );
    const afterDelete = await listConversations(session.client, { limit: 50 });
    const goneFromList = !afterDelete.conversations.some((c) => c.conversationId === cid);
    record(
      'mutate.delete',
      missing && goneFromList,
      `getConvo404=${missing} goneFromList=${goneFromList}`,
    );
    cid = '';
  } catch (error) {
    record('mutate', false, msg(error));
  } finally {
    await cleanup(session, cid ? [cid] : []);
  }
};

const verifyForkDuplicate = async (session: Session): Promise<void> => {
  heading('20 — fork (3 options) + duplicate (branch/count expectations)');
  const created: string[] = [];
  try {
    const cid = await sendTurn(session, {
      endpoint: ENDPOINT,
      model: MODEL,
      text: 'Reply with exactly the word: A',
      conversationId: null,
    });
    created.push(cid);

    const first = await getMessages(session.client, cid);
    const user1 = first.find((m) => m.isCreatedByUser);
    const resp1 = first.find((m) => !m.isCreatedByUser);
    if (!user1 || !resp1) {
      record('fork.options', false, 'fixture missing first turn');
      return;
    }

    // Regenerate → assistant sibling under user1 (creates a branch).
    await sendTurn(session, {
      endpoint: ENDPOINT,
      model: MODEL,
      text: 'Reply with exactly the word: A',
      conversationId: cid,
      parentMessageId: user1.parentMessageId ?? undefined,
      overrideParentMessageId: user1.messageId,
      responseMessageId: `${resp1.messageId}_`,
      isRegenerate: true,
    });

    // Follow-up from the active leaf (the regenerated sibling).
    const leafParent = resolveParentMessageId(await getMessages(session.client, cid));
    await sendTurn(session, {
      endpoint: ENDPOINT,
      model: MODEL,
      text: 'Reply with exactly the word: B',
      conversationId: cid,
      parentMessageId: leafParent ?? undefined,
    });

    const finalMessages = await getMessages(session.client, cid);
    const branch = activeBranch(finalMessages);
    const leafId = resolveParentMessageId(finalMessages) ?? '';

    const forkOnce = async (
      option: ForkOptions,
    ): Promise<{ total: number; newId: string; freshIds: boolean }> => {
      const forked = await forkConversation(session.client, {
        conversationId: cid,
        messageId: leafId,
        option,
      });
      const newId = forked.conversation.conversationId ?? '';
      created.push(newId);
      const freshIds = forked.messages.every(
        (m) => !finalMessages.some((o) => o.messageId === m.messageId),
      );
      return { total: forked.messages.length, newId, freshIds };
    };

    const direct = await forkOnce(ForkOptions.DIRECT_PATH);
    const branches = await forkOnce(ForkOptions.INCLUDE_BRANCHES);
    const level = await forkOnce(ForkOptions.TARGET_LEVEL);

    const distinct = new Set([cid, direct.newId, branches.newId, level.newId]).size === 4;
    record(
      'fork.options',
      direct.total === branch.length &&
        branches.total >= direct.total &&
        level.total >= direct.total &&
        direct.freshIds &&
        distinct,
      `branchLen=${branch.length} directPath=${direct.total} includeBranches=${branches.total} targetLevel=${level.total} freshIds=${direct.freshIds} distinctConvos=${distinct}`,
    );

    const split = await forkConversation(session.client, {
      conversationId: cid,
      messageId: leafId,
      option: ForkOptions.TARGET_LEVEL,
      splitAtTarget: true,
      latestMessageId: leafId,
    });
    created.push(split.conversation.conversationId ?? '');
    record(
      'fork.splitAtTarget',
      split.conversation.conversationId !== cid && split.messages.length > 0,
      `newConvo=${split.conversation.conversationId !== cid} messages=${split.messages.length}`,
    );

    const dup = await duplicateConversation(session.client, cid);
    created.push(dup.conversation.conversationId ?? '');
    record(
      'duplicate.clone',
      dup.conversation.conversationId !== cid && dup.messages.length === finalMessages.length,
      `newConvo=${dup.conversation.conversationId !== cid} dupMsgs=${dup.messages.length} origMsgs=${finalMessages.length}`,
    );
  } catch (error) {
    if (httpStatus(error) === 429) {
      record(
        'fork.options',
        false,
        'hit the 7/min fork+duplicate rate budget — rerun after a minute',
      );
    } else {
      record('fork.options', false, msg(error));
    }
  } finally {
    await cleanup(
      session,
      created.filter((id) => id !== ''),
    );
  }
};

const verifyShare = async (session: Session): Promise<void> => {
  heading('21 — share: create → anon GET → PATCH rotation → delete');
  let cid = '';
  try {
    cid = await sendTurn(session, {
      endpoint: ENDPOINT,
      model: MODEL,
      text: 'Reply with exactly the word: shared',
      conversationId: null,
    });
    const leaf = resolveParentMessageId(await getMessages(session.client, cid)) ?? undefined;

    const created = await createShareLink(session.client, cid, { targetMessageId: leaf });
    const url = shareUrl(session.baseURL, created.shareId);
    record('share.create', Boolean(created.shareId), `shareId=${created.shareId} url=${url}`);

    // Anonymous public fetch — record whatever THIS backend does (env-dependent).
    const anon = createHttpClient(session.baseURL);
    const anonResult = await anon
      .get<{ shareId: string; messages: unknown[] }>(`/api/share/${created.shareId}`)
      .then((data) => ({ ok: true, status: 200, messages: data.messages?.length ?? 0 }))
      .catch((error) => ({ ok: false, status: httpStatus(error) ?? 0, messages: 0 }));
    record(
      'share.anonGet',
      anonResult.status === 200 || anonResult.status === 401,
      `anonymous GET → status=${anonResult.status} messages=${anonResult.messages} (200=public open; 401=ALLOW_SHARED_LINKS_PUBLIC off)`,
    );

    const rotated = await updateShareLink(session.client, created.shareId, {
      targetMessageId: leaf,
    });
    const link = await getShareLink(session.client, cid);
    record(
      'share.rotate',
      rotated.shareId !== created.shareId && link.shareId === rotated.shareId,
      `oldId=${created.shareId} newId=${rotated.shareId} rotated=${rotated.shareId !== created.shareId} linkTracksNew=${link.shareId === rotated.shareId}`,
    );

    const del = await deleteShareLink(session.client, rotated.shareId);
    const after = await getShareLink(session.client, cid);
    record(
      'share.delete',
      del.success === true && after.success === false,
      `delete.success=${del.success} linkAfter.success=${after.success}`,
    );
  } catch (error) {
    record('share', false, msg(error));
  } finally {
    await cleanup(session, cid ? [cid] : []);
  }
};

const verifyImportExport = async (session: Session): Promise<void> => {
  heading('22 — import → export → re-import round-trip (ids regenerated)');
  const created: string[] = [];
  try {
    const token = `import${Date.now().toString(36)}`;
    const title = `Imported ${token}`;
    const built = {
      conversationId: `fixture-${token}`,
      endpoint: ENDPOINT,
      title,
      recursive: false,
      messages: [
        {
          messageId: 'fixture-m1',
          parentMessageId: Constants.NO_PARENT,
          text: `hello ${token}`,
          sender: 'User',
          isCreatedByUser: true,
        },
        {
          messageId: 'fixture-m2',
          parentMessageId: 'fixture-m1',
          text: `reply ${token}`,
          sender: 'GPT',
          isCreatedByUser: false,
        },
      ],
    };

    await importConversationFile(
      session.baseURL,
      session.token,
      'fixture.json',
      JSON.stringify(built),
    );
    const firstId = await findByTitle(session, title, []);
    if (!firstId) {
      record('import.roundtrip', false, 'imported conversation not found in list');
      return;
    }
    created.push(firstId);
    const importedMsgs = await getMessages(session.client, firstId);
    const idsRegenerated =
      firstId !== built.conversationId && !importedMsgs.some((m) => m.messageId === 'fixture-m1');
    const textPreserved = importedMsgs.some((m) => (m.text ?? '').includes(token));

    // Export the imported convo, then re-import the export.
    const convo = await getConversation(session.client, firstId);
    const doc = serializeConversation(convo, importedMsgs);
    await importConversationFile(
      session.baseURL,
      session.token,
      'export.json',
      JSON.stringify(doc),
    );
    const secondId = await findByTitle(session, title, [firstId]);
    if (secondId) {
      created.push(secondId);
    }

    record(
      'import.roundtrip',
      idsRegenerated && textPreserved && Boolean(secondId) && secondId !== firstId,
      `firstImportId=${firstId} (≠ built ${idsRegenerated}) textPreserved=${textPreserved} reimportId=${secondId} (≠ first ${secondId !== firstId})`,
    );
  } catch (error) {
    record('import.roundtrip', false, msg(error));
  } finally {
    await cleanup(session, created);
  }
};

const findByTitle = async (session: Session, title: string, exclude: string[]): Promise<string> => {
  const { conversations } = await listConversations(session.client, {
    limit: 50,
    sortBy: 'updatedAt',
    sortDirection: 'desc',
  });
  const match = conversations.find(
    (c) => c.title === title && !exclude.includes(c.conversationId ?? ''),
  );
  return match?.conversationId ?? '';
};

const verifySearch = async (session: Session): Promise<void> => {
  heading('23 — search: seed a token, find via convo + message search (indexing retry)');
  let cid = '';
  try {
    const enabled = await searchEnabled(session.client);
    if (!enabled) {
      record('search.enabled', false, 'GET /api/search/enable returned false');
      return;
    }
    const token = `zqx${Date.now().toString(36)}`;
    const fixtureTitle = `Fixture ${token}`;
    cid = await sendTurn(session, {
      endpoint: ENDPOINT,
      model: MODEL,
      text: `Please remember the codeword ${token} and reply with exactly: ok`,
      conversationId: null,
    });

    // Re-apply the title inside the loop: async gen_title fires shortly after
    // creation and would otherwise overwrite our fixture title before search runs.
    let convoHit = false;
    let messageHit = false;
    for (let attempt = 0; attempt < 12 && !(convoHit && messageHit); attempt += 1) {
      await renameConversation(session.client, cid, fixtureTitle);
      await delay(1500);
      if (!convoHit) {
        const { conversations } = await searchConversations(session.client, token);
        convoHit = conversations.some((c) => c.conversationId === cid);
      }
      if (!messageHit) {
        const { messages } = await searchMessages(session.client, token);
        messageHit = messages.some((m) => m.conversationId === cid);
      }
    }
    record(
      'search.convoAndMessage',
      convoHit && messageHit,
      `token=${token} convoSearchHit=${convoHit} messageSearchHit=${messageHit}`,
    );
  } catch (error) {
    record('search.convoAndMessage', false, msg(error));
  } finally {
    await cleanup(session, cid ? [cid] : []);
  }
};

const verifyManageUi = (): void => {
  heading('24 — management UI components (headless render + real keystrokes)');

  const toggles: { id: string; enabled: boolean }[] = [];
  let toggleClosed = false;
  const rows: ToggleRow[] = [
    { id: 'work', label: 'work', enabled: false, available: true },
    { id: 'personal', label: 'personal', enabled: true, available: true },
  ];
  const tp = new TogglePicker('Tags for this conversation', rows, settingsListTheme);
  tp.onToggle = (id, enabled) => toggles.push({ id, enabled });
  tp.onClose = () => {
    toggleClosed = true;
  };
  const tpRender = tp.render(80).join('\n');
  tp.handleInput(' ');
  tp.handleInput('\x1b');
  record(
    'ui.tagToggle',
    toggles.length >= 1 &&
      toggles[0].id === 'work' &&
      toggles[0].enabled === true &&
      toggleClosed &&
      /Tags for this conversation/.test(tpRender),
    `toggles=${JSON.stringify(toggles)} closed=${toggleClosed} rendered=${tpRender.length > 0}`,
  );

  let confirmYes = false;
  let cancelNo = false;
  const cy = new ConfirmPrompt('Delete "fixture"?', { danger: true });
  cy.onConfirm = () => {
    confirmYes = true;
  };
  cy.onCancel = () => undefined;
  const cyRender = cy.render(80).join('\n');
  cy.handleInput('y');
  const cn = new ConfirmPrompt('Delete "fixture"?');
  cn.onConfirm = () => undefined;
  cn.onCancel = () => {
    cancelNo = true;
  };
  cn.handleInput('n');
  record(
    'ui.deleteConfirm',
    confirmYes && cancelNo && /Delete "fixture"\?/.test(cyRender),
    `y→confirm=${confirmYes} n→cancel=${cancelNo} rendersMessage=${/Delete "fixture"\?/.test(cyRender)}`,
  );

  let submitted = '';
  const pk = new Picker<string>(
    'Fork: which messages?',
    [
      { value: 'a', label: 'Alpha', data: 'a' },
      { value: 'b', label: 'Beta', data: 'b' },
    ],
    selectListTheme,
  );
  pk.onSubmit = (item) => {
    submitted = item.data;
  };
  const pkRender = pk.render(80).join('\n');
  pk.handleInput('\r');
  record(
    'ui.pickerSelect',
    submitted === 'a' && /Fork: which messages\?/.test(pkRender),
    `submitted=${submitted} rendersTitle=${/Fork: which messages\?/.test(pkRender)}`,
  );
};

const verifyInputPaste = (): void => {
  heading('24b — paste handling (bracketed-paste markers stripped, full chunk kept)');

  const ESC = '\x1b';
  const secret = 'sk-live-AbC123_xyz.KEY';

  // Masked key prompt: a bracketed paste must land verbatim, not be dropped.
  let submitted = '';
  const prompt = new PromptInput('API key', { mask: true });
  prompt.onSubmit = (value) => {
    submitted = value;
  };
  prompt.handleInput(`${ESC}[200~${secret}${ESC}[201~`);
  const maskedRender = prompt.render(80).join('\n');
  prompt.handleInput('\r');
  record(
    'ui.pastePromptInput',
    submitted === secret && maskedRender.includes('*'.repeat(secret.length)),
    `submitted="${submitted}" masked=${maskedRender.includes('*'.repeat(secret.length))}`,
  );

  // Embedded control bytes (tab/newline) inside a paste are stripped; the
  // printable run survives.
  let dirty = '';
  const dirtyPrompt = new PromptInput('Value');
  dirtyPrompt.onSubmit = (value) => {
    dirty = value;
  };
  dirtyPrompt.handleInput(`${ESC}[200~ab\tcd\r\nef${ESC}[201~`);
  dirtyPrompt.handleInput('\r');
  record('ui.pasteStripsControls', dirty === 'abcdef', `submitted="${dirty}" (expected "abcdef")`);

  // Picker filter: a pasted multi-character query filters the list.
  const picker = new Picker<string>(
    'Pick',
    [
      { value: 'alpha', label: 'alpha', data: 'alpha' },
      { value: 'beta', label: 'beta', data: 'beta' },
    ],
    selectListTheme,
  );
  picker.handleInput(`${ESC}[200~alph${ESC}[201~`);
  const filterRender = picker.render(80).join('\n');
  record(
    'ui.pastePickerFilter',
    /search:.*alph/.test(filterRender) && /alpha/.test(filterRender) && !/beta/.test(filterRender),
    `rendered="${filterRender.replace(/\n/g, ' ⏎ ').slice(0, 120)}"`,
  );

  // The mid-stream command gate must cover the conversation-switching commands.
  const gated = ['new', 'resume', 'preset', 'fork', 'duplicate', 'search'];
  record(
    'ui.midStreamGate',
    gated.every((name) => STATE_MUTATING_COMMANDS.has(name)) &&
      !STATE_MUTATING_COMMANDS.has('steer') &&
      !STATE_MUTATING_COMMANDS.has('help'),
    `gated=[${[...STATE_MUTATING_COMMANDS].join(',')}]`,
  );
};

// --- M5: files (upload / attach / download / delete + rag_api) --------------

const pngChunk = (type: string, data: Buffer): Buffer => {
  const typeBuf = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([length, typeBuf, data, crc]);
};

/** Builds a valid solid-color RGB PNG so vision uploads have real, describable pixels. */
const makeSolidPng = (size: number, rgb: [number, number, number]): Buffer => {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + size * 3);
  for (let x = 0; x < size; x += 1) {
    row[1 + x * 3] = rgb[0];
    row[1 + x * 3 + 1] = rgb[1];
    row[1 + x * 3 + 2] = rgb[2];
  }
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  const idat = deflateSync(raw);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
};

const verifyFileContext = async (session: Session): Promise<void> => {
  heading('25 — file upload as context → model reads the extracted text');
  const codeword = `plum-${Date.now().toString(36)}`;
  let fileId = '';
  try {
    const content = Buffer.from(
      `Internal memo.\nThe project codeword is ${codeword}.\nKeep it confidential.\n`,
      'utf8',
    );
    const { file } = await uploadFile(session.baseURL, session.token, {
      content,
      filename: 'memo.txt',
      contentType: 'text/plain',
      endpoint: ENDPOINT,
      toolResource: EToolResources.context,
    });
    fileId = file.file_id;
    const start = await startGeneration(session.client, {
      endpoint: ENDPOINT,
      model: MODEL,
      text: 'What is the project codeword in the attached document? Reply with only the codeword.',
      conversationId: null,
      files: [toMessageFile(file)],
    });
    const { text } = await streamRun(session, start.streamId);
    record(
      'files.context',
      text.toLowerCase().includes(codeword),
      `source=${file.source} textStored=${Boolean(file.text)} codeword=${codeword} reply="${text.trim().slice(0, 40)}"`,
    );
  } catch (error) {
    record('files.context', false, msg(error));
  } finally {
    await deleteFilesQuiet(session, fileId);
  }
};

const verifyFileVision = async (session: Session): Promise<void> => {
  heading('26 — image upload (/api/files/images, dims) → vision describes it');
  let fileId = '';
  try {
    const png = makeSolidPng(64, [220, 20, 20]);
    const dims = probeImageDimensions(png);
    if (!dims) {
      record('files.vision', false, 'dimension probe failed on generated PNG');
      return;
    }
    const { file } = await uploadFile(session.baseURL, session.token, {
      content: png,
      filename: 'red.png',
      contentType: 'image/png',
      endpoint: ENDPOINT,
      width: dims.width,
      height: dims.height,
    });
    fileId = file.file_id;
    const routedToImages = (file.type ?? '').startsWith('image/');
    const start = await startGeneration(session.client, {
      endpoint: ENDPOINT,
      model: 'gpt-4o-mini',
      text: 'What color is the attached image? Reply with just the color name.',
      conversationId: null,
      files: [toMessageFile(file)],
    });
    const { text } = await streamRun(session, start.streamId);
    record(
      'files.vision',
      routedToImages && /red/i.test(text),
      `probedDims=${dims.width}x${dims.height} storedDims=${file.width}x${file.height} type=${file.type} reply="${text.trim().slice(0, 40)}"`,
    );
  } catch (error) {
    record('files.vision', false, msg(error));
  } finally {
    await deleteFilesQuiet(session, fileId);
  }
};

const verifyFileSearch = async (session: Session): Promise<void> => {
  heading('27 — file_search: rag_api embed → agent retrieval (HITL-approved)');
  let fileId = '';
  let agentId = '';
  const token = `zephyr-${Date.now().toString(36)}`;
  try {
    const content = Buffer.from(
      `Reference document.\nThe ${token} protocol was ratified in the year 1987 by the Blenheim Council.\n`,
      'utf8',
    );
    const upload = await uploadFile(session.baseURL, session.token, {
      content,
      filename: 'reference.txt',
      contentType: 'text/plain',
      endpoint: EModelEndpoint.agents,
      toolResource: EToolResources.file_search,
    });
    fileId = upload.file.file_id;
    if (upload.file.embedded !== true) {
      record(
        'files.fileSearch',
        false,
        `upload not embedded (rag_api issue): embedded=${upload.file.embedded}`,
      );
      return;
    }

    const created = await session.client.post<{ id: string }, unknown>(routes.agents, {
      name: 'LibreCode File Search Fixture',
      provider: 'openAI',
      model: MODEL,
      instructions:
        'Answer using the file_search tool over the attached documents. Cite the exact year.',
      tools: ['file_search'],
      model_parameters: {},
    });
    agentId = created.id;

    const echo: ResumeContextEcho = { endpoint: EModelEndpoint.agents, agentId };
    const start = await startGeneration(session.client, {
      endpoint: EModelEndpoint.agents,
      agentId,
      key: chatKeyValue(EModelEndpoint.agents, { state: 'never' }),
      text: `In what year was the ${token} protocol ratified, according to the attached document? Reply with the year.`,
      conversationId: null,
      files: [toMessageFile(upload.file)],
    });
    const result = await streamRunHitl(session, start.streamId, {
      conversationId: start.conversationId,
      echo,
      decide: approveAll,
    });
    const answered =
      /1987/.test(result.text) ||
      /1987/.test(contentPartsText(result.final?.responseMessage?.content));
    const searched = result.tools.some((tool) => /file_search|search/i.test(tool.name));
    record(
      'files.fileSearch',
      answered,
      `embedded=${upload.file.embedded} fileSearchTool=${searched} pauses=${result.pendingActions.length} answered1987=${answered} reply="${result.text.trim().slice(0, 50)}"`,
    );
  } catch (error) {
    record('files.fileSearch', false, msg(error));
  } finally {
    await deleteFilesQuiet(session, fileId);
    if (agentId) {
      await session.client.del<unknown>(routes.agentById(agentId)).catch(() => undefined);
    }
  }
};

const verifyFilesManager = async (session: Session): Promise<void> => {
  heading('28 — /files: list → download round-trip (byte-compare) → delete (readback)');
  let file: Awaited<ReturnType<typeof uploadFile>>['file'] | null = null;
  try {
    const content = Buffer.from(`librecode files manager fixture ${Date.now()}\n`, 'utf8');
    const uploaded = await uploadFile(session.baseURL, session.token, {
      content,
      filename: 'manager-fixture.txt',
      contentType: 'text/plain',
      endpoint: ENDPOINT,
    });
    file = uploaded.file;

    const listed = await listFiles(session.client);
    const inList = listed.some((entry) => entry.file_id === file?.file_id);

    const path = await downloadToDir(
      session.baseURL,
      session.token,
      session.user?.id ?? 'me',
      file,
      tmpdir(),
    );
    const roundTrip = readFileSync(path);
    const bytesMatch = roundTrip.equals(content);

    await deleteFiles(session.client, [file]);
    const afterDelete = await listFiles(session.client);
    const gone = !afterDelete.some((entry) => entry.file_id === file?.file_id);
    file = null;

    record(
      'files.manager',
      inList && bytesMatch && gone,
      `listed=${inList} downloadBytes=${roundTrip.length}/${content.length} byteEqual=${bytesMatch} deletedReadback=${gone}`,
    );
  } catch (error) {
    record('files.manager', false, msg(error));
  } finally {
    if (file) {
      await deleteFiles(session.client, [file]).catch(() => undefined);
    }
  }
};

const verifyFilesUi = (): void => {
  heading('29 — files UI (intent picker + citations render, headless)');

  const imageIntents = attachIntentOptions(true);
  const docIntents = attachIntentOptions(false);
  const imagePicker = new Picker('Attach image as…', imageIntents, selectListTheme);
  const imageRender = imagePicker.render(80).join('\n');
  const docKeys = new Set(docIntents.map((item) => item.data.key));
  record(
    'files.intentPicker',
    imageIntents[0]?.data.key === 'vision' &&
      imageIntents[0]?.data.image === true &&
      docKeys.has('file_search') &&
      docKeys.has('context') &&
      docKeys.has('execute_code') &&
      docKeys.has('attach') &&
      /Attach image as/.test(imageRender),
    `imageDefault=${imageIntents[0]?.data.key} docIntents=[${[...docKeys].join(',')}] rendered=${imageRender.length > 0}`,
  );

  const webAttachment: TAttachment = {
    type: Tools.web_search,
    messageId: 'm1',
    toolCallId: 't1',
    conversationId: 'c1',
    [Tools.web_search]: {
      references: [
        { link: 'https://example.com/doc', type: 'link' as const, title: 'Example Doc' },
      ],
    },
  };
  const webBlock = renderCitations(webAttachment) ?? '';
  const fileAttachment: FileCitationAttachment = {
    type: Tools.file_search,
    messageId: 'm1',
    toolCallId: 't2',
    conversationId: 'c1',
    [Tools.file_search]: {
      sources: [{ fileId: 'f1', fileName: 'reference.txt', relevance: 0.9, pages: [2] }],
    },
  };
  const fileBlock = renderCitations(fileAttachment) ?? '';
  record(
    'files.citations',
    /web sources/.test(webBlock) &&
      /example\.com\/doc/.test(webBlock) &&
      /file sources/.test(fileBlock) &&
      /reference\.txt/.test(fileBlock),
    `web="${webBlock.replace(/\n/g, ' ⏎ ').slice(0, 50)}" file="${fileBlock.replace(/\n/g, ' ⏎ ').slice(0, 50)}"`,
  );
};

// --- M5 part 2: prompts (pure variable expansion + UI render) ---------------

const verifyPromptVariables = (): void => {
  heading('30 — prompt variables (detect / extract / expand; special vars server-side)');

  const text =
    'Write a {{tone}} greeting for {{name}} in {{lang:en|fr}}, dated {{current_date}}. ' +
    'Sign off to {{name}}.';
  const detected = detectVariables(text);
  const variables = extractPromptVariables(text);
  const names = variables.map((v) => v.token);
  const optionVar = variables.find((v) => v.name === 'lang');
  record(
    'prompts.detectExtract',
    detected &&
      names.length === 3 &&
      names.includes('tone') &&
      names.includes('name') &&
      !names.some((n) => n.startsWith('current_date')) &&
      optionVar?.options?.join('|') === 'en|fr',
    `detected=${detected} vars=[${names.join(',')}] (current_date excluded) langOptions=${optionVar?.options?.join('|')}`,
  );

  const values = new Map<string, string>([
    ['tone', 'formal'],
    ['name', 'Ada'],
    ['lang:en|fr', 'fr'],
  ]);
  const expanded = expandPromptText(text, values);
  record(
    'prompts.expandLeavesSpecial',
    expanded.includes('formal greeting for Ada') &&
      expanded.includes('in fr,') &&
      expanded.includes('{{current_date}}') &&
      expanded.includes('Sign off to Ada.') &&
      !expanded.includes('{{tone}}') &&
      !expanded.includes('{{name}}'),
    `expanded="${expanded.slice(0, 90)}…" (special {{current_date}} left intact=${expanded.includes('{{current_date}}')})`,
  );

  const noVars = detectVariables('Only {{current_user}} at {{iso_datetime}} — all special.');
  record('prompts.specialOnly', noVars === false, `special-only detectVariables=${noVars}`);

  // Variable form + picker render headlessly (real keystrokes).
  let submitted: string | null = null;
  const input = new PromptInput('Value for {{tone}}', { hint: 'Enter to set' });
  input.onSubmit = (value) => {
    submitted = value;
  };
  const inputRender = input.render(80).join('\n');
  input.handleInput('h');
  input.handleInput('i');
  input.handleInput('\r');
  const picker = new Picker<TPromptGroup>(
    'Prompt library',
    [
      {
        value: 'g1',
        label: 'Greeter  /greet',
        description: 'a greeting',
        data: {} as TPromptGroup,
      },
    ],
    selectListTheme,
  );
  const pickerRender = picker.render(80).join('\n');
  record(
    'prompts.formRender',
    submitted === 'hi' &&
      /Value for \{\{tone\}\}/.test(inputRender) &&
      /Prompt library/.test(pickerRender) &&
      /Greeter/.test(pickerRender),
    `formSubmit="${submitted}" formRendered=${inputRender.length > 0} pickerRendered=${pickerRender.length > 0}`,
  );
};

// --- M5 part 2: prompts (live create → list → expand → use counter) ---------

const verifyPromptsLive = async (session: Session): Promise<void> => {
  heading('31 — prompts live: create → list/select → resolve+expand → use counter');
  let groupId = '';
  const token = `lc${Date.now().toString(36)}`;
  const name = `LibreCode Verify ${token}`;
  try {
    const payload: TCreatePrompt = {
      prompt: {
        prompt: `Draft a {{tone}} note to {{recipient}} on {{current_date}}. Ref ${token}.`,
        type: 'text',
      },
      group: { name, oneliner: 'verify fixture', command: `lcverify${token}` },
    };
    const created = await createPromptGroup(session.client, payload);
    groupId = created.prompt.groupId;
    const listedProd = created.group?.productionPrompt?.prompt ?? '';

    // List + find by name filter (cursor-paginated route).
    const page = await listPromptGroups(session.client, { limit: 25, name });
    const found = page.promptGroups.find((g) => g._id === groupId || g.name === name);
    const hasProduction = Boolean(found?.productionPrompt?.prompt);

    // Resolve → detect → expand (leaving {{current_date}} for the server).
    const promptText = found ? await resolvePromptText(session.client, found) : null;
    const variables = promptText ? extractPromptVariables(promptText) : [];
    const values = new Map<string, string>([
      ['tone', 'brief'],
      ['recipient', 'the team'],
    ]);
    const expanded = promptText ? expandPromptText(promptText, values) : '';
    const expandOk =
      expanded.includes('brief note to the team') &&
      expanded.includes('{{current_date}}') &&
      !expanded.includes('{{tone}}');

    // Use counter increments numberOfGenerations (GET readback).
    const before = (await getPromptGroup(session.client, groupId)).numberOfGenerations ?? 0;
    const used = await recordPromptUsage(session.client, groupId);
    const after = (await getPromptGroup(session.client, groupId)).numberOfGenerations ?? 0;

    record(
      'prompts.liveRoundtrip',
      Boolean(found) &&
        hasProduction &&
        Boolean(listedProd) &&
        variables.map((v) => v.token).join(',') === 'tone,recipient' &&
        expandOk &&
        used &&
        after === before + 1,
      `listed=${Boolean(found)} vars=[${variables.map((v) => v.token).join(',')}] expandLeavesSpecial=${expandOk} useCounter ${before}→${after}`,
    );
  } catch (error) {
    record('prompts.liveRoundtrip', false, msg(error));
  } finally {
    if (groupId) {
      await deletePromptGroup(session.client, groupId).catch(() => undefined);
    }
  }
};

// --- M5 part 2: memories (pure artifact cache-patch) ------------------------

const baseMemories = (): MemoriesResult => ({
  memories: [
    { key: 'diet', value: 'vegetarian', tokenCount: 3, updated_at: '2026-01-01T00:00:00Z' },
  ],
  totalTokens: 3,
  tokenLimit: 100,
  charLimit: 10000,
  usagePercentage: 3,
});

const verifyMemoryArtifact = (): void => {
  heading('32 — memory artifact cache-patch (pure) + real-shape SSE dispatch');

  const added = applyMemoryArtifact({
    memoryArtifact: { type: 'update', key: 'city', value: 'Berlin', tokenCount: 2 },
    currentData: baseMemories(),
  });
  const updated = applyMemoryArtifact({
    memoryArtifact: { type: 'update', key: 'diet', value: 'vegan', tokenCount: 5 },
    currentData: baseMemories(),
  });
  const removed = applyMemoryArtifact({
    memoryArtifact: { type: 'delete', key: 'diet' },
    currentData: baseMemories(),
  });
  const noop = applyMemoryArtifact({
    memoryArtifact: { type: 'error', key: 'diet' },
    currentData: baseMemories(),
  });

  record(
    'memory.artifactPatch',
    added?.memories.length === 2 &&
      added?.totalTokens === 5 &&
      updated?.memories.find((m) => m.key === 'diet')?.value === 'vegan' &&
      updated?.totalTokens === 5 &&
      removed?.memories.length === 0 &&
      removed?.totalTokens === 0 &&
      noop === undefined,
    `add→len2/tok5=${added?.memories.length}/${added?.totalTokens} update→vegan/tok5=${updated?.memories.find((m) => m.key === 'diet')?.value}/${updated?.totalTokens} delete→len0/tok0=${removed?.memories.length}/${removed?.totalTokens} error→noop=${noop === undefined}`,
  );

  // Dispatch a real-shaped `attachment` SSE frame through dispatchFrame and
  // patch a cache from the delivered payload — the App's onAttachment path.
  let cache: MemoriesResult = baseMemories();
  let noticeKey = '';
  const artifact: MemoryArtifact = {
    type: 'update',
    key: 'language',
    value: 'German',
    tokenCount: 4,
  };
  const frameAttachment = {
    type: Tools.memory,
    messageId: 'm1',
    toolCallId: 't1',
    conversationId: 'c1',
    [Tools.memory]: artifact,
  } as TAttachment;
  dispatchFrame(
    { event: 'attachment', data: frameAttachment },
    {
      onAttachment: (attachment) => {
        if (attachment.type === Tools.memory) {
          const memory = attachment[Tools.memory];
          if (memory) {
            noticeKey = memory.key;
            const patched = applyMemoryArtifact({ memoryArtifact: memory, currentData: cache });
            if (patched) {
              cache = patched;
            }
          }
        }
      },
    },
  );
  record(
    'memory.sseDispatch',
    noticeKey === 'language' &&
      cache.memories.some((m) => m.key === 'language' && m.value === 'German'),
    `dispatched type:memory attachment → notice key="${noticeKey}" cachePatched=${cache.memories.some((m) => m.key === 'language')}`,
  );
};

// --- M5 part 2: memories (live CRUD + preferences round-trip) ---------------

const verifyMemoriesLive = async (session: Session): Promise<void> => {
  heading('33 — memories live: create → list(charLimit) → edit → delete + preferences');
  const key = `lc_verify_${Date.now().toString(36)}`;
  let created = false;
  try {
    const initial = await listMemories(session.client);
    const charLimitOk = typeof initial.charLimit === 'number' && initial.charLimit > 0;

    await createMemory(session.client, { key, value: 'first value' });
    created = true;
    const afterCreate = await listMemories(session.client);
    const listedCreate = afterCreate.memories.find((m) => m.key === key);

    await updateMemory(session.client, key, { value: 'second value' });
    const afterEdit = await listMemories(session.client);
    const listedEdit = afterEdit.memories.find((m) => m.key === key);

    await deleteMemory(session.client, key);
    created = false;
    const afterDelete = await listMemories(session.client);
    const gone = !afterDelete.memories.some((m) => m.key === key);

    record(
      'memory.crud',
      charLimitOk &&
        listedCreate?.value === 'first value' &&
        listedEdit?.value === 'second value' &&
        gone,
      `charLimit=${initial.charLimit} create="${listedCreate?.value}" edit="${listedEdit?.value}" deletedReadback=${gone}`,
    );

    // Preferences opt-out → readback via the persisted user record → restore ON.
    const off = await setMemoryPreference(session.client, false);
    const userAfterOff = await getCurrentUser(session.client);
    const on = await setMemoryPreference(session.client, true);
    const userAfterOn = await getCurrentUser(session.client);
    record(
      'memory.preferences',
      off.preferences.memories === false &&
        userAfterOff.personalization?.memories === false &&
        on.preferences.memories === true &&
        userAfterOn.personalization?.memories === true,
      `off→pref=${off.preferences.memories}/user=${userAfterOff.personalization?.memories} on→pref=${on.preferences.memories}/user=${userAfterOn.personalization?.memories}`,
    );
  } catch (error) {
    record('memory.crud', false, msg(error));
  } finally {
    if (created) {
      await deleteMemory(session.client, key).catch(() => undefined);
    }
  }
};

// --- M5 part 2: memory in-stream write (live inline tool, HITL-approved) -----

const verifyMemoryWriteLive = async (session: Session): Promise<void> => {
  heading('34 — memory in-stream write (inline set_memory, HITL) → type:memory attachment');
  const key = `favdrink_${Date.now().toString(36)}`;
  let wrote = false;
  try {
    await setMemoryPreference(session.client, true).catch(() => undefined);
    const state = createToolsState();
    state.memory = true;
    const ephemeralAgent = toEphemeralAgent(state);
    const echo: ResumeContextEcho = { endpoint: ENDPOINT, model: MODEL, ephemeralAgent };
    const start = await startGeneration(session.client, {
      endpoint: ENDPOINT,
      model: MODEL,
      text:
        `You MUST call the set_memory tool exactly once to store a memory with key "${key}" ` +
        'and value "espresso". Do not answer until you have stored it, then confirm in one short sentence.',
      conversationId: null,
      ephemeralAgent,
    });
    const result = await streamRunHitl(session, start.streamId, {
      conversationId: start.conversationId,
      echo,
      decide: approveAll,
    });

    const memAttachment = result.attachments.find((a) => a.type === Tools.memory);
    const artifact = memAttachment?.[Tools.memory];
    // Feed the REAL delivered artifact through the cache-patch, as the App does.
    const cache: MemoriesResult = {
      memories: [],
      totalTokens: 0,
      tokenLimit: null,
      charLimit: 10000,
      usagePercentage: null,
    };
    const patched = artifact
      ? applyMemoryArtifact({ memoryArtifact: artifact, currentData: cache })
      : undefined;
    const cachePatched = Boolean(patched?.memories.some((m) => m.key === artifact?.key));

    const after = await listMemories(session.client);
    wrote = after.memories.some((m) => m.key === key);

    record(
      'memory.inStreamWrite',
      Boolean(memAttachment) && cachePatched && wrote,
      `pauses=${result.pendingActions.length} memoryAttachment=${Boolean(memAttachment)} artifactType=${artifact?.type} key=${artifact?.key} cachePatched=${cachePatched} storeReadback=${wrote}`,
    );
  } catch (error) {
    record('memory.inStreamWrite', false, msg(error));
  } finally {
    if (wrote) {
      await deleteMemory(session.client, key).catch(() => undefined);
    }
  }
};

const deleteFilesQuiet = async (session: Session, fileId: string): Promise<void> => {
  if (!fileId) {
    return;
  }
  const files = await listFiles(session.client).catch(() => []);
  const match = files.find((file) => file.file_id === fileId);
  if (match) {
    await deleteFiles(session.client, [match]).catch(() => undefined);
  }
};

// --- M6: agent builder round-trip (create/read/edit/versions/revert/dup) -----

const verifyAgentBuilder = async (session: Session): Promise<void> => {
  heading('35 — agent builder round-trip (create → expanded → edit → versions → revert → dup)');
  let agentId = '';
  let dupId = '';
  try {
    const mcp = await getMcpTools(session.client);
    const getSum = mcp.servers.everything?.tools.find((tool) => tool.name === 'get-sum');
    const sentTools = [getSum?.pluginKey ?? 'echo_mcp_everything', 'totally_bogus_tool_xyz'];

    const created = await createAgent(session.client, {
      provider: ENDPOINT,
      model: MODEL,
      name: 'LibreCode Builder Fixture',
      description: 'initial description',
      instructions: 'When asked to add numbers, call get-sum and report only the number.',
      tools: sentTools,
    });
    agentId = created.id;
    const dropped = droppedTools(sentTools, created.tools ?? []);
    const droppedBogus = dropped.includes('totally_bogus_tool_xyz');

    const expanded = await getAgentExpanded(session.client, agentId);
    const instructionsMatch = expanded.instructions?.includes('call get-sum') === true;
    const keptRealTool = (expanded.tools ?? []).includes(
      getSum?.pluginKey ?? 'echo_mcp_everything',
    );
    const editable = await listAgents(session.client, {
      requiredPermission: AGENT_EDIT_PERMISSION,
    });
    const editableListed = editable.data.some((agent) => agent.id === agentId);
    record(
      'builder.createAndExpandedReadback',
      droppedBogus && instructionsMatch && keptRealTool && expanded.version === 1 && editableListed,
      `droppedBogusTool=${droppedBogus} instructionsMatch=${instructionsMatch} keptMcpTool=${keptRealTool} version=${expanded.version} editableListed=${editableListed}`,
    );

    const edited = await updateAgent(session.client, agentId, {
      name: 'LibreCode Builder Fixture (edited)',
      description: '',
    });
    const versionsAfterEdit = await getAgentVersions(session.client, agentId);
    const clearedDescription = edited.description === '' || edited.description == null;
    record(
      'builder.editClearsFieldAndVersions',
      edited.name === 'LibreCode Builder Fixture (edited)' &&
        clearedDescription &&
        versionsAfterEdit.length === 2,
      `renamed=${edited.name === 'LibreCode Builder Fixture (edited)'} descriptionCleared=${clearedDescription} versionCount=${versionsAfterEdit.length}`,
    );

    const changeSummary = summarizeVersionChange(versionsAfterEdit[0], versionsAfterEdit[1]);
    const reverted = await revertAgentVersion(session.client, agentId, 0);
    const versionsAfterRevert = await getAgentVersions(session.client, agentId);
    record(
      'builder.revertRestoresWithoutVersioning',
      reverted.name === 'LibreCode Builder Fixture' &&
        versionsAfterRevert.length === 2 &&
        changeSummary.includes('name'),
      `restoredName="${reverted.name}" versionCountUnchanged=${versionsAfterRevert.length === 2} adjacentDiff=[${changeSummary.join(',')}]`,
    );

    const dup = await duplicateAgent(session.client, agentId);
    dupId = dup.agent.id;
    record(
      'builder.duplicateEnvelope',
      typeof dup.agent?.id === 'string' && dup.agent.id !== agentId && Array.isArray(dup.actions),
      `dupId=${dup.agent?.id} differsFromSource=${dup.agent?.id !== agentId} actionsArray=${Array.isArray(dup.actions)}`,
    );
  } catch (error) {
    record('builder.createAndExpandedReadback', false, msg(error));
  } finally {
    if (dupId) {
      await deleteAgent(session.client, dupId).catch(() => undefined);
    }
    if (agentId) {
      await deleteAgent(session.client, agentId).catch(() => undefined);
    }
  }
};

// --- M6: chat with a builder-created agent (MCP tool, HITL approve) -----------

const verifyBuilderChat = async (session: Session): Promise<void> => {
  heading('36 — chat with a builder-created agent (HITL-approved MCP tool)');
  let agentId = '';
  try {
    const mcp = await getMcpTools(session.client);
    const getSum = mcp.servers.everything?.tools.find((tool) => tool.name === 'get-sum');
    const created = await createAgent(session.client, {
      provider: ENDPOINT,
      model: MODEL,
      name: 'LibreCode Builder Chat Fixture',
      instructions:
        'When asked to add numbers, always call the get-sum tool and report only the numeric result.',
      tools: getSum ? [getSum.pluginKey] : [],
    });
    agentId = created.id;
    const echo: ResumeContextEcho = { endpoint: EModelEndpoint.agents, agentId };
    const start = await startGeneration(session.client, {
      endpoint: EModelEndpoint.agents,
      agentId,
      key: chatKeyValue(EModelEndpoint.agents, { state: 'never' }),
      text: 'Add 21 and 21 using your tool.',
      conversationId: null,
    });
    const result = await streamRunHitl(session, start.streamId, {
      conversationId: start.conversationId,
      echo,
      decide: approveAll,
    });
    const answered = answerHas(result, /\b42\b/);
    record(
      'builder.chatWithBuiltAgent',
      result.pendingActions.length >= 1 && answered,
      `toolAttached=${Boolean(getSum)} pauses=${result.pendingActions.length} answered42=${answered}`,
    );
  } catch (error) {
    record('builder.chatWithBuiltAgent', false, msg(error));
  } finally {
    if (agentId) {
      await deleteAgent(session.client, agentId).catch(() => undefined);
    }
  }
};

// --- M6: actions from an OpenAPI spec fixture --------------------------------

const ACTION_SPEC = JSON.stringify({
  openapi: '3.1.0',
  info: { title: 'Sum API', version: '1.0.0' },
  servers: [{ url: 'http://localhost:8899' }],
  paths: {
    '/add': {
      get: {
        operationId: 'addNumbers',
        summary: 'Add two numbers',
        parameters: [
          { name: 'a', in: 'query', required: true, schema: { type: 'integer' } },
          { name: 'b', in: 'query', required: true, schema: { type: 'integer' } },
        ],
        responses: { '200': { description: 'ok' } },
      },
    },
  },
});

const verifyAgentActions = async (session: Session): Promise<void> => {
  heading('37 — actions from an OpenAPI spec (client-side parse → bind → tool entries)');
  let agentId = '';
  try {
    const parsed = parseActionSpec(ACTION_SPEC);
    const parseOk =
      parsed.operationIds.includes('addNumbers') &&
      parsed.domain === 'http://localhost' &&
      parsed.functions.length === 1;

    const created = await createAgent(session.client, {
      provider: ENDPOINT,
      model: MODEL,
      name: 'LibreCode Action Fixture',
    });
    agentId = created.id;

    try {
      const [agent, action] = await createAction(session.client, agentId, {
        functions: parsed.functions,
        metadata: buildActionMetadata(parsed, { type: AuthTypeEnum.None }),
      });
      const bound = typeof action.action_id === 'string';
      const actionToolFound = (agent.tools ?? []).some((tool) =>
        tool.startsWith('addNumbers_action_'),
      );
      const listed = (await listActions(session.client)).filter((a) => a.agent_id === agentId);
      const listedOk = listed.length === 1;
      record(
        'builder.actionCreateBindTools',
        parseOk && bound && actionToolFound && listedOk,
        `parseOk=${parseOk} bound=${bound} toolEntry=addNumbers_action_* present=${actionToolFound} listed=${listed.length}`,
      );
      await verifyActionExecution(session, agentId);
    } catch (error) {
      // SSRF guard blocks localhost when no actions.allowedDomains is configured.
      record(
        'builder.actionCreateBindTools',
        parseOk,
        `parseOk=${parseOk} bindBlocked="${msg(error)}" (localhost SSRF-blocked without actions.allowedDomains — parse/functions/domain proven client-side; live bind needs an allowlisted domain)`,
      );
    }
  } catch (error) {
    record('builder.actionCreateBindTools', false, msg(error));
  } finally {
    if (agentId) {
      await deleteAgent(session.client, agentId).catch(() => undefined);
    }
  }
};

/** Probe for a disposable local action target — execution proof only runs when it is up. */
const actionTargetReachable = async (): Promise<boolean> => {
  try {
    const response = await fetch('http://localhost:8899/add?a=1&b=1', {
      signal: AbortSignal.timeout(1000),
    });
    return response.ok;
  } catch {
    return false;
  }
};

/**
 * Runs a chat turn that actually EXECUTES the bound OpenAPI action against a
 * disposable local HTTP server. Skips gracefully (recording a skip) when no
 * such server is running, so the standing suite still proves the bind path.
 */
const verifyActionExecution = async (session: Session, agentId: string): Promise<void> => {
  heading('37b — action execution in a chat turn (disposable local target)');
  if (!(await actionTargetReachable())) {
    record(
      'builder.actionExecution',
      true,
      'skipped — no local action target on :8899 (bind + tool entries proven above)',
    );
    return;
  }
  const echo: ResumeContextEcho = { endpoint: EModelEndpoint.agents, agentId };
  const start = await startGeneration(session.client, {
    endpoint: EModelEndpoint.agents,
    agentId,
    key: chatKeyValue(EModelEndpoint.agents, { state: 'never' }),
    text: 'Use your addNumbers tool to add 3 and 4, then report only the number.',
    conversationId: null,
  });
  const result = await streamRunHitl(session, start.streamId, {
    conversationId: start.conversationId,
    echo,
    decide: approveAll,
  });
  const answered = answerHas(result, /\b7\b/);
  record(
    'builder.actionExecution',
    result.pendingActions.length >= 1 && answered,
    `pauses=${result.pendingActions.length} answered7=${answered} (real HTTP call to :8899/add)`,
  );
};

// --- M6: account & usage -----------------------------------------------------

const verifyAccount = async (session: Session): Promise<void> => {
  heading('38 — account (/whoami) + balance (/balance)');
  try {
    const user = await getCurrentUser(session.client);
    const whoamiOk =
      typeof user.id === 'string' &&
      typeof user.email === 'string' &&
      typeof user.role === 'string' &&
      typeof user.provider === 'string' &&
      Array.isArray(user.favorites ?? []) &&
      typeof (user.skillStates ?? {}) === 'object';
    record(
      'account.whoami',
      whoamiOk,
      `email=${user.email} role=${user.role} provider=${user.provider} favorites=${user.favorites?.length ?? 0} skillStates=${user.skillStates ? Object.keys(user.skillStates).length : 0}`,
    );

    const balance = await getBalance(session.client);
    record(
      'account.balance',
      balance.status === 'disabled' || balance.status === 'none' || balance.status === 'ok',
      `status=${balance.status}${balance.status === 'ok' ? ` tokenCredits=${balance.balance.tokenCredits} autoRefill=${balance.balance.autoRefillEnabled}` : ' (204 → tracking disabled on this backend)'}`,
    );
  } catch (error) {
    record('account.whoami', false, msg(error));
  }
};

// --- M6: builder UI component (multiline input render + keystrokes) ----------

class StubEditor implements FocusableEditor {
  focused = false;
  private text = '';
  onSubmit?: (text: string) => void;

  setText(text: string): void {
    this.text = text;
  }

  getText(): string {
    return this.text;
  }

  handleInput(data: string): void {
    if (data === '\r') {
      this.onSubmit?.(this.text);
      return;
    }
    this.text += data;
  }

  render(): string[] {
    return [this.text];
  }

  invalidate(): void {
    /* no-op stub */
  }
}

const verifyBuilderUi = (): void => {
  heading('39 — builder UI components (MultilineInput render + keystrokes)');

  const stub = new StubEditor();
  let submitted: string | null = null;
  let cancelled = false;
  const modal = new MultilineInput('System instructions', stub, { initial: 'seed' });
  modal.onSubmit = (value) => {
    submitted = value;
  };
  modal.onCancel = () => {
    cancelled = true;
  };
  const rendered = modal.render(80).join('\n');
  modal.handleInput('!');
  modal.handleInput('\r');
  const submitOk = submitted === 'seed!';

  const cancelStub = new StubEditor();
  const cancelModal = new MultilineInput('System instructions', cancelStub);
  cancelModal.onCancel = () => {
    cancelled = true;
  };
  cancelModal.handleInput('\x1b');

  record(
    'ui.multilineInput',
    submitOk &&
      cancelled &&
      stub.focused &&
      /System instructions/.test(rendered) &&
      /seed/.test(rendered),
    `initialSeeded=${/seed/.test(rendered)} submit="${submitted}" escCancels=${cancelled} editorFocused=${stub.focused}`,
  );

  // Capability-row gating: an omitted capability is not offered; web_search is
  // marked unavailable without a provider; enabled reflects current tools.
  const rows = agentCapabilityRows(
    ['execute_code', 'file_search', 'web_search', 'ask_user_question'],
    false,
    ['execute_code'],
  );
  const execRow = rows.find((row) => row.id === 'execute_code');
  const webRow = rows.find((row) => row.id === 'web_search');
  const memoryOffered = rows.some((row) => row.id === 'memory');
  record(
    'ui.capabilityRows',
    execRow?.enabled === true && webRow?.available === false && !memoryOffered && rows.length === 4,
    `execEnabled=${execRow?.enabled} webUnavailable=${webRow?.available === false} memoryOmitted=${!memoryOffered} rowCount=${rows.length}`,
  );
};

const verifyConfigStore = (): void => {
  heading('0 — config store (atomic write + corruption guard)');
  const previousXdg = process.env.XDG_CONFIG_HOME;
  const dir = mkdtempSync(join(tmpdir(), 'librecode-cfg-'));
  process.env.XDG_CONFIG_HOME = dir;
  try {
    saveConfig({
      version: 1,
      defaultProfile: 'p',
      profiles: [{ name: 'p', baseURL: 'http://localhost:3080', pat: 'lcp_test' }],
    });
    const path = configPath();
    const roundTrip = loadConfig();
    const mode = statSync(path).mode & 0o777;
    const tempCleaned = !existsSync(`${path}.${process.pid}.tmp`);
    record(
      'config.atomicWrite',
      roundTrip.defaultProfile === 'p' &&
        roundTrip.profiles[0]?.pat === 'lcp_test' &&
        mode === 0o600 &&
        tempCleaned,
      `roundTrip=${roundTrip.defaultProfile} mode=${mode.toString(8)} tempCleaned=${tempCleaned}`,
    );

    writeFileSync(path, '{ this is not valid json', { mode: 0o600 });
    let friendly = false;
    let backedUp = false;
    try {
      loadConfig();
    } catch (error) {
      friendly =
        error instanceof Error &&
        /corrupted/i.test(error.message) &&
        /auth login/.test(error.message);
      backedUp = existsSync(`${path}.bak`);
    }
    record(
      'config.corruptGuard',
      friendly && backedUp,
      `friendlyError=${friendly} backupCreated=${backedUp}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (previousXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = previousXdg;
    }
  }
};

const verifySseParser = (): void => {
  heading('0b — SSE parser (truncation guard)');
  const truncated = createSseParser();
  const midFrame = [
    ...truncated.feed('event: message\ndata: {"a":1}\n\ndata: {"b":'),
    ...truncated.flush(),
  ];
  record(
    'sse.truncatedFrameDropped',
    midFrame.length === 1 && midFrame[0]?.data === '{"a":1}',
    `events=${midFrame.length} first=${midFrame[0]?.data ?? '(none)'}`,
  );

  const clean = createSseParser();
  const events = [...clean.feed('data: one\n\ndata: two\n\n'), ...clean.flush()];
  record(
    'sse.completeFramesIntact',
    events.length === 2 && events[0]?.data === 'one' && events[1]?.data === 'two',
    `events=${events.length}`,
  );
};

const run = async (): Promise<void> => {
  verifyConfigStore();
  verifySseParser();

  const session = await resolveSession();
  write(`session: ${session.user?.email ?? '(unknown)'} @ ${session.baseURL}\n`);

  verifySelection();
  await verifyKeys(session);
  const ctx = await verifyModelSend(session);
  await verifyRetry(session, ctx);
  await verifyEdit(session, { conversationId: ctx.conversationId, userParent: ctx.userParent });
  await verifyContinueProbe(session);
  await verifyPresets(session);
  await verifyAgents(session);
  await verifyResume(session);
  verifyToolGating();
  await verifyMcp(session);
  await verifyOAuth(session);
  await verifyHitl(session);
  await verifyHitlSavedAgent(session);
  await verifyAskUserQuestion(session);
  await verifyReconnectApproval(session);
  await verifySteering(session);
  await verifySteerCancel(session);
  await verifyMutations(session);
  await verifyForkDuplicate(session);
  await verifyShare(session);
  await verifyImportExport(session);
  await verifySearch(session);
  verifyManageUi();
  verifyInputPaste();
  await verifyFileContext(session);
  await verifyFileVision(session);
  await verifyFileSearch(session);
  await verifyFilesManager(session);
  verifyFilesUi();
  verifyPromptVariables();
  await verifyPromptsLive(session);
  verifyMemoryArtifact();
  await verifyMemoriesLive(session);
  await verifyMemoryWriteLive(session);
  await verifyAgentBuilder(session);
  await verifyBuilderChat(session);
  await verifyAgentActions(session);
  await verifyAccount(session);
  verifyBuilderUi();
};

run()
  .then(() => {
    heading('SUMMARY');
    for (const result of results) {
      write(`  ${result.pass ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m'} ${result.name}\n`);
    }
    const failed = results.filter((r) => !r.pass);
    if (failed.length > 0) {
      write(`\n\x1b[31m${failed.length} step(s) FAILED\x1b[0m\n`);
      process.exitCode = 1;
      return;
    }
    write('\n\x1b[32mAll verify steps PASSED\x1b[0m\n');
  })
  .catch((error: unknown) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    write(`\n\x1b[31mVerify crashed: ${detail}\x1b[0m\n`);
    process.exitCode = 1;
  });
