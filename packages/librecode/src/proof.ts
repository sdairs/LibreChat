import { StepEvents } from 'librechat-data-provider';

import type { TMessage } from 'librechat-data-provider';
import type {
  FinalFrame,
  MessageDeltaData,
  StreamListener,
  StreamEventName,
} from './stream/events.js';

import {
  getConversation,
  getGenTitle,
  getMessages,
  listConversations,
} from './conversations/service.js';
import { abortGeneration, getStatus, startGeneration } from './chat/service.js';
import { contentPartsText, deltaText, dispatchFrame } from './stream/events.js';
import { resolveParentMessageId } from './threading/leaf.js';
import { subscribeStream } from './stream/client.js';
import { createHttpClient } from './http/client.js';
import { resolveSession } from './session.js';

const CHEAP_MODEL = 'gpt-4o-mini';
const ENDPOINT = 'openAI';
const COUNT_PROMPT =
  'Count from 1 to 300, one number per line. Output only the numbers, nothing else.';

interface StepResult {
  name: string;
  pass: boolean;
  detail: string;
}

const results: StepResult[] = [];

const write = (text: string): void => {
  process.stdout.write(text);
};

const heading = (text: string): void => {
  write(`\n\x1b[1m${text}\x1b[0m\n`);
};

const record = (name: string, pass: boolean, detail: string): void => {
  results.push({ name, pass, detail });
  write(`\n  ${pass ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m'} ${name} — ${detail}\n`);
};

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const isDelta = (name: StreamEventName): boolean =>
  name === StepEvents.ON_MESSAGE_DELTA || name === StepEvents.ON_REASONING_DELTA;

/** Subscribes to a fresh (non-resume) stream, renders text deltas live, returns the final frame. */
const streamToCompletion = async (
  baseURL: string,
  token: string,
  streamId: string,
): Promise<{ final: FinalFrame | null; text: string; title: string | null }> => {
  const acc = { text: '' };
  let final: FinalFrame | null = null;
  let title: string | null = null;

  const listener: StreamListener = {
    onStepEvent: (name, data) => {
      if (!isDelta(name)) {
        return;
      }
      const chunk = deltaText(data as MessageDeltaData);
      if (chunk) {
        acc.text += chunk;
        write(chunk);
      }
    },
    onTitle: (data) => {
      title = data.title;
    },
    onFinal: (frame) => {
      final = frame;
    },
    onError: (error) => {
      throw new Error(error.message ?? error.error ?? 'stream error');
    },
  };

  await subscribeStream(baseURL, token, streamId, listener, {});
  return { final, text: acc.text, title };
};

const stepLogin = async (): Promise<{
  baseURL: string;
  token: string;
  userId: string;
  client: ReturnType<typeof createHttpClient>;
}> => {
  heading('Step A — session');
  const session = await resolveSession();
  const source = session.profileName ? `profile "${session.profileName}"` : 'env credentials';
  record(
    'A.session',
    Boolean(session.token) && Boolean(session.user?.id),
    `${source}: ${session.user?.email ?? '(unknown)'} (${session.user?.id ?? '(unknown)'})`,
  );
  return {
    baseURL: session.baseURL,
    token: session.token,
    userId: session.user?.id ?? '',
    client: session.client,
  };
};

const stepNewConversation = async (
  baseURL: string,
  token: string,
  client: ReturnType<typeof createHttpClient>,
): Promise<string> => {
  heading('Step B — new conversation ("pong")');
  const start = await startGeneration(client, {
    endpoint: ENDPOINT,
    model: CHEAP_MODEL,
    text: 'Reply with exactly the word: pong',
    conversationId: null,
  });
  write(`  POST -> streamId=${start.streamId} status=${start.status}\n  reply: `);

  const { final, text } = await streamToCompletion(baseURL, token, start.streamId);
  const idsMatch = start.streamId === start.conversationId;
  const gotPong = text.toLowerCase().includes('pong');
  const finalOk = final !== null && final.responseMessage != null;
  record(
    'B.send+stream',
    idsMatch && gotPong && finalOk,
    `streamId===conversationId=${idsMatch}, streamed "${text.trim()}", final responseMessage=${finalOk}`,
  );
  return start.conversationId;
};

const stepFollowUp = async (
  baseURL: string,
  token: string,
  client: ReturnType<typeof createHttpClient>,
  conversationId: string,
): Promise<void> => {
  heading('Step C — follow-up (threading via active leaf)');
  const before = await getMessages(client, conversationId);
  const parentMessageId = resolveParentMessageId(before);
  write(
    `  fetched ${before.length} messages, resolved active leaf parentMessageId=${parentMessageId}\n  reply: `,
  );

  if (!parentMessageId) {
    record('C.followup', false, 'could not resolve active leaf');
    return;
  }

  const start = await startGeneration(client, {
    endpoint: ENDPOINT,
    model: CHEAP_MODEL,
    text: 'Now reply with exactly: pong2',
    conversationId,
    parentMessageId,
  });
  const { text } = await streamToCompletion(baseURL, token, start.streamId);

  const after = await getMessages(client, conversationId);
  const byId = new Map(after.map((m) => [m.messageId, m]));
  const leaf = resolveActiveLeafMessage(after);
  const chainOk = verifyChain(after, byId, parentMessageId);
  const gotPong2 = text.toLowerCase().includes('pong2');

  record(
    'C.followup',
    after.length === 4 && chainOk && gotPong2,
    `messageCount=${after.length} (expected 4), chainOk=${chainOk}, streamed "${text.trim()}", leaf=${leaf?.messageId ?? 'none'}`,
  );
};

const resolveActiveLeafMessage = (messages: TMessage[]): TMessage | null => {
  const parentId = resolveParentMessageId(messages);
  return messages.find((m) => m.messageId === parentId) ?? null;
};

/** Verifies user2 -> response1 -> user1 -> NO_PARENT, i.e. the follow-up threaded onto the prior leaf. */
const verifyChain = (
  messages: TMessage[],
  byId: Map<string, TMessage>,
  followupParentId: string,
): boolean => {
  const leaf = resolveActiveLeafMessage(messages);
  if (!leaf) {
    return false;
  }
  const responseToFollowup = messages.find(
    (m) =>
      !m.isCreatedByUser &&
      m.parentMessageId != null &&
      byId.get(m.parentMessageId)?.isCreatedByUser,
  );
  const followupUser = messages.find(
    (m) => m.isCreatedByUser && m.parentMessageId === followupParentId,
  );
  return Boolean(followupUser) && Boolean(responseToFollowup) && leaf.parentMessageId != null;
};

const stepReattach = async (
  baseURL: string,
  token: string,
  client: ReturnType<typeof createHttpClient>,
): Promise<void> => {
  heading('Step D — detach + reattach (?resume=true)');
  const start = await startGeneration(client, {
    endpoint: ENDPOINT,
    model: CHEAP_MODEL,
    text: COUNT_PROMPT,
    conversationId: null,
  });
  const streamId = start.streamId;
  write(`  streamId=${streamId}\n  [attached] `);

  const printer = { text: '' };
  const appendDelta = (data: MessageDeltaData): void => {
    const chunk = deltaText(data);
    if (chunk) {
      printer.text += chunk;
      write(chunk.replace(/\n/g, '\\n'));
    }
  };

  const controller = new AbortController();
  const firstDelta = { seen: false };
  let resolveFirst: () => void = () => undefined;
  const gotFirst = new Promise<void>((resolve) => {
    resolveFirst = resolve;
  });

  const attachListener: StreamListener = {
    onStepEvent: (name, data) => {
      if (!isDelta(name)) {
        return;
      }
      appendDelta(data as MessageDeltaData);
      if (!firstDelta.seen) {
        firstDelta.seen = true;
        resolveFirst();
      }
    },
    onError: (error) => {
      throw new Error(error.message ?? error.error ?? 'stream error');
    },
  };

  const attachPromise = subscribeStream(baseURL, token, streamId, attachListener, {
    signal: controller.signal,
  });
  await gotFirst;
  await delay(2000);
  const detachedChars = printer.text.length;
  controller.abort();
  await attachPromise;
  write(`\n  [detached after 2s, rendered ${detachedChars} chars]\n`);

  const status = await getStatus(client, streamId);
  write(
    `  status.active=${status.active} status.status=${status.status ?? 'n/a'}\n  [reattached] `,
  );

  const reattach = { syncApplied: false, gotFinal: false };
  const resumeListener: StreamListener = {
    onSync: (frame) => {
      reattach.syncApplied = true;
      const aggregated = contentPartsText(frame.resumeState?.aggregatedContent);
      if (aggregated.startsWith(printer.text) && aggregated.length > printer.text.length) {
        const gap = aggregated.slice(printer.text.length);
        write(gap.replace(/\n/g, '\\n'));
        printer.text = aggregated;
      }
      for (const event of frame.pendingEvents ?? []) {
        dispatchFrame(event, resumeListener);
      }
    },
    onStepEvent: (name, data) => {
      if (isDelta(name)) {
        appendDelta(data as MessageDeltaData);
      }
    },
    onFinal: () => {
      reattach.gotFinal = true;
    },
    onError: (error) => {
      throw new Error(error.message ?? error.error ?? 'stream error');
    },
  };

  if (status.active) {
    await subscribeStream(baseURL, token, streamId, resumeListener, { resume: true });
  }
  write('\n');

  const messages = await getMessages(client, streamId);
  const response = messages.find((m) => !m.isCreatedByUser);
  const persistedText = contentPartsText(response?.content) || response?.text || '';
  const renderedRemainder = printer.text.length > detachedChars;
  const complete = !(response?.unfinished === true) && persistedText.length > 0;

  record(
    'D.reattach',
    status.active && reattach.syncApplied && reattach.gotFinal && renderedRemainder && complete,
    `wasActive=${status.active}, syncApplied=${reattach.syncApplied}, finalOnResume=${reattach.gotFinal}, renderedRemainder=${renderedRemainder} (detached=${detachedChars}, total=${printer.text.length} chars), persisted complete=${complete}`,
  );
};

const stepAbort = async (
  baseURL: string,
  token: string,
  client: ReturnType<typeof createHttpClient>,
): Promise<void> => {
  heading('Step E — abort mid-stream');
  const start = await startGeneration(client, {
    endpoint: ENDPOINT,
    model: CHEAP_MODEL,
    text: COUNT_PROMPT,
    conversationId: null,
  });
  const streamId = start.streamId;
  write(`  streamId=${streamId}\n  streaming: `);

  const abortState = { deltaCount: 0, final: null as FinalFrame | null };
  let resolveFirst: () => void = () => undefined;
  const gotFirst = new Promise<void>((resolve) => {
    resolveFirst = resolve;
  });

  const listener: StreamListener = {
    onStepEvent: (name, data) => {
      if (!isDelta(name)) {
        return;
      }
      const chunk = deltaText(data as MessageDeltaData);
      if (chunk) {
        abortState.deltaCount += 1;
        write(chunk.replace(/\n/g, '\\n'));
        if (abortState.deltaCount === 1) {
          resolveFirst();
        }
      }
    },
    onFinal: (frame) => {
      abortState.final = frame;
    },
    onError: (error) => {
      throw new Error(error.message ?? error.error ?? 'stream error');
    },
  };

  const streamPromise = subscribeStream(baseURL, token, streamId, listener, {});
  await gotFirst;
  const abortResult = await abortGeneration(client, streamId);
  write(`\n  abort response: ${JSON.stringify(abortResult)}\n`);
  await streamPromise;

  const final = abortState.final;
  const abortedFlag = final?.aborted === true || final?.responseMessage?.unfinished === true;
  record(
    'E.abort',
    abortResult.success && abortResult.aborted === streamId && abortedFlag,
    `abort.success=${abortResult.success}, aborted===streamId=${abortResult.aborted === streamId}, final aborted/unfinished=${abortedFlag}`,
  );
};

const stepCrossClient = async (
  client: ReturnType<typeof createHttpClient>,
  conversationId: string,
): Promise<void> => {
  heading('Step F — cross-client shape (/api/convos + title)');
  let title = '';
  try {
    const genned = await getGenTitle(client, conversationId);
    title = genned.title;
  } catch {
    title = '';
  }

  const { conversations } = await listConversations(client, { limit: 25 });
  const listed = conversations.find((c) => c.conversationId === conversationId);
  if (!title) {
    const convo = await getConversation(client, conversationId);
    title = convo.title ?? listed?.title ?? '';
  }
  const displayTitle = title || listed?.title || '(untitled)';
  write(`  conversation ${conversationId} title: "${displayTitle}"\n`);

  const listedOk = Boolean(listed);
  const hasTitle = Boolean(title) && title !== 'New Chat';
  record(
    'F.crossClient',
    listedOk,
    `listed in /api/convos=${listedOk}, generated title=${hasTitle ? `"${title}"` : '(still default)'}`,
  );
};

const run = async (): Promise<void> => {
  const { baseURL, token, client } = await stepLogin();
  const conversationId = await stepNewConversation(baseURL, token, client);
  await stepFollowUp(baseURL, token, client, conversationId);
  await stepReattach(baseURL, token, client);
  await stepAbort(baseURL, token, client);
  await stepCrossClient(client, conversationId);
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
    write('\n\x1b[32mAll steps PASSED\x1b[0m\n');
  })
  .catch((error: unknown) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    write(`\n\x1b[31mProof crashed: ${detail}\x1b[0m\n`);
    process.exitCode = 1;
  });
