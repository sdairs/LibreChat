import { buildChatPayload } from './payload.js';
import { routes } from '../http/routes.js';

import type { TPayload, TPendingSteer } from 'librechat-data-provider';
import type { ChatRequest } from './payload.js';
import type { HttpClient } from '../http/client.js';
import type { ResumeState, PendingActionData } from '../stream/events.js';

export interface StartGenerationResult {
  streamId: string;
  conversationId: string;
  status: string;
}

export interface AbortResult {
  success: boolean;
  aborted: string;
  pendingSteers?: TPendingSteer[];
}

export interface ChatStatus {
  active: boolean;
  streamId?: string;
  status?: string;
  createdAt?: number;
  resumeState?: ResumeState;
  pendingAction?: PendingActionData;
  unrecoveredSteers?: TPendingSteer[];
}

export interface ActiveJobs {
  activeJobIds: string[];
}

/** Phase 1 of the two-phase chat flow: POST returns `{ streamId, conversationId }`. */
export const startGeneration = async (
  client: HttpClient,
  request: ChatRequest,
): Promise<StartGenerationResult> => {
  const { server, payload } = buildChatPayload(request);
  const result = await client.post<StartGenerationResult, TPayload>(server, payload);

  if (!result || typeof result.streamId !== 'string') {
    throw new Error('Chat POST did not return a streamId; response was not the expected JSON.');
  }

  return result;
};

/** Aborts an in-flight job. `streamId === conversationId`, so either id works. */
export const abortGeneration = (client: HttpClient, streamId: string): Promise<AbortResult> =>
  client.post<AbortResult, { streamId: string }>(routes.agentsAbort, { streamId });

export const getStatus = (client: HttpClient, conversationId: string): Promise<ChatStatus> =>
  client.get<ChatStatus>(routes.agentsStatus(conversationId));

export const getActiveJobs = (client: HttpClient): Promise<ActiveJobs> =>
  client.get<ActiveJobs>(routes.agentsActive);
