import { Permissions, EModelEndpoint, PermissionTypes, StepEvents } from 'librechat-data-provider';

import type {
  Agents,
  TRole,
  TStartupConfig,
  TEndpointsConfig,
  TModelsConfig,
} from 'librechat-data-provider';
import type { FinalFrame, MessageDeltaData, StreamListener } from './stream/events.js';
import type { Session } from './session.js';

import { resolveDefaultSelection, selectionForAgent, modelSelectEnabled } from './tui/selection.js';
import { checkUserKey, putUserKey, deleteUserKey, chatKeyValue } from './keys/service.js';
import { getMessages, listConversations } from './conversations/service.js';
import { listPresets, savePreset, deletePreset } from './presets/service.js';
import { abortGeneration, startGeneration } from './chat/service.js';
import { activeBranch, resolveParentMessageId } from './threading/leaf.js';
import { deltaText, contentPartsText } from './stream/events.js';
import { AGENT_VIEW_PERMISSION, listAgents } from './agents/service.js';
import { subscribeStream } from './stream/client.js';
import { resolveSession } from './session.js';
import { routes } from './http/routes.js';
import { gateToggles, gateMcpServers, mcpToolsAllowed } from './tools/gating.js';
import { createToolsState, toEphemeralAgent, summarizeToolsState } from './tools/state.js';
import { getToolCalls, getWebSearchAuth } from './tools/service.js';
import { getMcpTools, getConnectionStatus, getOAuthStatus } from './mcp/service.js';
import { buildFlowId, pollOAuth } from './mcp/oauth.js';
import { getRole } from './roles/service.js';
import { getCurrentUser } from './user/service.js';
import { AssistantModel } from './tui/model.js';

import type { ToolPart, ToolCompletedData } from './tui/model.js';
import type { StepEventData, RunStepData } from './stream/events.js';

const ENDPOINT = 'openAI';
const MODEL = 'gpt-4o-mini';

interface StepResult {
  name: string;
  pass: boolean;
  detail: string;
}

const results: StepResult[] = [];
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

/** Streams a run into an {@link AssistantModel}, capturing text + tool-call parts. */
const streamRunWithTools = async (
  session: Session,
  streamId: string,
): Promise<{ final: FinalFrame | null; text: string; tools: ToolPart[] }> => {
  const model = new AssistantModel();
  let final: FinalFrame | null = null;
  let text = '';
  const listener: StreamListener = {
    onStepEvent: (name, data: StepEventData) => {
      if (name === StepEvents.ON_MESSAGE_DELTA) {
        const chunk = deltaText(data as MessageDeltaData);
        if (chunk) {
          text += chunk;
          model.appendText(data as MessageDeltaData);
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
  await subscribeStream(session.baseURL, session.token, streamId, listener, {});
  const tools = model.parts.filter((part): part is ToolPart => part.kind === 'tool');
  return { final, text, tools };
};

// --- selection policy (pure) ------------------------------------------------

const stubEndpoints = (): TEndpointsConfig =>
  ({ openAI: { order: 0 }, agents: { order: 1 } }) as unknown as TEndpointsConfig;
const stubModels = (): TModelsConfig =>
  ({ openAI: ['gpt-4o-mini', 'gpt-4o'], agents: [] }) as unknown as TModelsConfig;

const startupWith = (modelSpecs?: unknown, iface?: unknown): TStartupConfig =>
  ({ interface: iface ?? {}, modelSpecs }) as unknown as TStartupConfig;

const spec = (name: string, extra: Record<string, unknown>): unknown => ({
  name,
  label: name,
  preset: { endpoint: 'openAI', model: `model-${name}` },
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
        startupConfig: {} as TStartupConfig,
        endpointsConfig: { agents: { order: 1 } } as unknown as TEndpointsConfig,
        modelsConfig: {} as unknown as TModelsConfig,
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

const stubRole = (
  perms: Partial<Record<PermissionTypes, Partial<Record<Permissions, boolean>>>>,
): TRole => ({ name: 'USER', permissions: perms }) as unknown as TRole;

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

    // Send on the openAI endpoint with the MCP server enabled ephemerally.
    const state = createToolsState();
    state.mcp.add('everything');
    const start = await startGeneration(session.client, {
      endpoint: ENDPOINT,
      model: MODEL,
      text: 'Use the get-sum tool to add 3 and 4, then state the numeric result.',
      conversationId: null,
      ephemeralAgent: toEphemeralAgent(state),
    });
    const { final, text, tools: toolParts } = await streamRunWithTools(session, start.streamId);
    const sumCall = toolParts.find((t) => /sum/i.test(t.name));
    const output = sumCall?.output ?? '';
    const answered =
      /\b7\b/.test(text) || /\b7\b/.test(contentPartsText(final?.responseMessage?.content));
    record(
      'mcp.ephemeralToolCall',
      Boolean(sumCall) && /7/.test(output) && answered,
      `toolCall name=${sumCall?.name} status=${sumCall?.status} args="${sumCall?.args.trim()}" output="${output.trim().slice(0, 60)}" answer7=${answered}`,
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

const run = async (): Promise<void> => {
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
