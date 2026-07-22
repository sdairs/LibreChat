import { buildChatPayload } from './payload.js';
import { httpStatus } from '../http/client.js';
import { routes } from '../http/routes.js';

import type {
  Agents,
  TFile,
  TPayload,
  TEphemeralAgent,
  TPendingSteer,
} from 'librechat-data-provider';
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

/**
 * Phase 1 of the two-phase chat flow: POST returns `{ streamId, conversationId }`.
 * The optional `signal` lets a caller cancel a hung start (the turn's
 * `AbortController`); the client's default request timeout bounds it regardless.
 */
export const startGeneration = async (
  client: HttpClient,
  request: ChatRequest,
  signal?: AbortSignal,
): Promise<StartGenerationResult> => {
  const { server, payload } = buildChatPayload(request);
  const result = await client.post<StartGenerationResult, TPayload>(server, payload, { signal });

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

/** ACK returned by /resume and /steer's underlying job. */
export interface ResumeAck {
  streamId: string;
  conversationId: string;
  status: string;
}

/**
 * Graph-identity fields echoed on a resume body. On current HEAD the server
 * replays these from `pendingAction.resumeContext` before its guards, so a
 * minimal body works — but the web client echoes them, and pre-feature paused
 * jobs (no resumeContext) still need them, so we send them too.
 */
export interface ResumeContextEcho {
  endpoint?: string;
  endpointType?: string;
  agentId?: string;
  model?: string;
  spec?: string;
  promptPrefix?: string;
  ephemeralAgent?: TEphemeralAgent;
  isTemporary?: boolean;
}

export interface ToolApprovalResumeRequest extends ResumeContextEcho {
  conversationId: string;
  actionId: string;
  decisions: Agents.ToolApprovalResolution[];
}

export interface AskUserQuestionResumeRequest extends ResumeContextEcho {
  conversationId: string;
  actionId: string;
  answer: string;
}

/** Graph-identity echo mapped onto the server's wire keys (`agent_id`, etc.). */
interface ResumeWireEcho {
  endpoint?: string;
  endpointType?: string;
  agent_id?: string;
  model?: string;
  spec?: string;
  promptPrefix?: string;
  ephemeralAgent?: TEphemeralAgent;
  isTemporary?: boolean;
}

interface ToolApprovalResumeWire extends ResumeWireEcho {
  conversationId: string;
  actionId: string;
  decisions: Agents.ToolApprovalResolution[];
}

interface AskUserQuestionResumeWire extends ResumeWireEcho {
  conversationId: string;
  actionId: string;
  answer: string;
}

const toResumeWire = (echo: ResumeContextEcho): ResumeWireEcho => ({
  endpoint: echo.endpoint,
  endpointType: echo.endpointType,
  agent_id: echo.agentId,
  model: echo.model,
  spec: echo.spec,
  promptPrefix: echo.promptPrefix,
  ephemeralAgent: echo.ephemeralAgent,
  isTemporary: echo.isTemporary,
});

/**
 * Resumes a run paused for tool approval. The decisions array must contain one
 * entry per paused `tool_call_id`; the continuation streams over the caller's
 * existing GET stream (no re-subscribe needed on the live path).
 */
export const resumeToolApproval = (
  client: HttpClient,
  request: ToolApprovalResumeRequest,
): Promise<ResumeAck> => {
  const body: ToolApprovalResumeWire = {
    ...toResumeWire(request),
    conversationId: request.conversationId,
    actionId: request.actionId,
    decisions: request.decisions,
  };
  return client.post<ResumeAck, ToolApprovalResumeWire>(routes.agentsResume, body);
};

/** Resumes a run paused on an ask_user_question with the user's free-text answer. */
export const resumeAskUserQuestion = (
  client: HttpClient,
  request: AskUserQuestionResumeRequest,
): Promise<ResumeAck> => {
  const body: AskUserQuestionResumeWire = {
    ...toResumeWire(request),
    conversationId: request.conversationId,
    actionId: request.actionId,
    answer: request.answer,
  };
  return client.post<ResumeAck, AskUserQuestionResumeWire>(routes.agentsResume, body);
};

/** Degradation codes returned by /steer on non-2xx responses (§5.1). */
export type SteerDegradationCode =
  | 'INVALID_CONVERSATION'
  | 'EMPTY_TEXT'
  | 'TOO_MANY_FILES'
  | 'INVALID_FILES'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NO_ACTIVE_RUN'
  | 'RUN_PAUSED'
  | 'STEER_TOO_LONG'
  | 'STEER_QUEUE_FULL'
  | 'STEER_UNSUPPORTED';

export interface SteerQueued {
  ok: true;
  steerId: string;
  position: number;
  conversationId: string;
}

export interface SteerRejected {
  ok: false;
  status?: number;
  code?: SteerDegradationCode;
  maxLength?: number;
}

export type SteerResult = SteerQueued | SteerRejected;

interface SteerWireResponse {
  status?: string;
  steerId?: string;
  position?: number;
  conversationId?: string;
  code?: SteerDegradationCode;
  maxLength?: number;
}

interface SteerWireBody {
  conversationId: string;
  text: string;
  files?: Partial<TFile>[];
}

interface SteerCancelWireBody {
  conversationId: string;
  steerId: string;
}

/** Queues a steer message onto a live run. Returns a discriminated result so the
 *  caller can render the queued chip or a friendly degradation message. */
export const steerGeneration = async (
  client: HttpClient,
  conversationId: string,
  text: string,
  files?: Partial<TFile>[],
): Promise<SteerResult> => {
  try {
    const body = await client.post<SteerWireResponse, SteerWireBody>(routes.agentsSteer, {
      conversationId,
      text,
      files,
    });
    return {
      ok: true,
      steerId: body.steerId ?? '',
      position: body.position ?? 0,
      conversationId: body.conversationId ?? conversationId,
    };
  } catch (error) {
    const status = httpStatus(error);
    const data = extractSteerError(error);
    return { ok: false, status, code: data.code, maxLength: data.maxLength };
  }
};

const extractSteerError = (error: unknown): { code?: SteerDegradationCode; maxLength?: number } => {
  if (typeof error !== 'object' || error === null) {
    return {};
  }
  const response = (error as { response?: { data?: SteerWireResponse } }).response;
  const data = response?.data;
  if (!data) {
    return {};
  }
  return { code: data.code, maxLength: data.maxLength };
};

export interface SteerCancelResult {
  removed: boolean;
}

/** Cancels a still-queued steer before it is injected. `removed:false` is not an error. */
export const cancelSteer = async (
  client: HttpClient,
  conversationId: string,
  steerId: string,
): Promise<SteerCancelResult> => {
  try {
    const result = await client.post<{ removed?: boolean }, SteerCancelWireBody>(
      routes.agentsSteerCancel,
      { conversationId, steerId },
    );
    return { removed: result.removed === true };
  } catch {
    return { removed: false };
  }
};
