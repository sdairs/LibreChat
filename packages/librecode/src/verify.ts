import { EModelEndpoint } from 'librechat-data-provider';

import type { TStartupConfig, TEndpointsConfig, TModelsConfig } from 'librechat-data-provider';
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
