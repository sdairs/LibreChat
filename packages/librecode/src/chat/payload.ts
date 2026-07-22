import { randomUUID } from 'node:crypto';

import {
  Constants,
  createPayload,
  parseCompactConvo,
  removeNullishValues,
} from 'librechat-data-provider';

import type {
  TPayload,
  TMessage,
  TSubmission,
  TConversation,
  TEditedContent,
  TEndpointOption,
  TEphemeralAgent,
  EndpointSchemaKey,
} from 'librechat-data-provider';

export interface ChatRequest {
  endpoint: string;
  endpointType?: string;
  model?: string;
  agentId?: string;
  spec?: string;
  /** Expiry string sent on `endpointOption.key` for userProvide / agents endpoints (§5). */
  key?: string;
  text: string;
  /** `null` starts a new conversation; a persisted id continues an existing one. */
  conversationId: string | null;
  /** Resolved active-leaf messageId, or `Constants.NO_PARENT` for a new conversation. */
  parentMessageId?: string;
  messageId?: string;
  /** Regenerate/continue: the user message's own id, pinned so its row is reused. */
  overrideParentMessageId?: string;
  /** Regenerate/continue: `'<targetResponseId>_'`; edit-assistant: the real assistant id. */
  responseMessageId?: string;
  isTemporary?: boolean;
  isRegenerate?: boolean;
  isContinued?: boolean;
  /** Submission flag; the server derives `isEdited` from `editedContent` (§3). */
  isEdited?: boolean;
  editedContent?: TEditedContent;
  /**
   * Per-turn ephemeral tool toggles (web/code/file search, MCP servers, …).
   * Honored on non-agents endpoints (agent_id forced to `ephemeral`); ignored by
   * persisted-agent runs. Sent on every turn — server state is per-request.
   */
  ephemeralAgent?: TEphemeralAgent;
}

export interface BuiltPayload {
  server: string;
  payload: TPayload;
  messageId: string;
}

/**
 * Assembles the agents chat POST body through the data-provider's own
 * `parseCompactConvo` + `createPayload` + `removeNullishValues` machinery, so
 * the wire shape matches the web client exactly.
 */
export const buildChatPayload = (request: ChatRequest): BuiltPayload => {
  const endpoint = request.endpoint as EndpointSchemaKey;
  const endpointType = request.endpointType as TConversation['endpointType'];
  const conversation: Partial<TConversation> = {
    endpoint,
    endpointType,
    model: request.model,
    agent_id: request.agentId,
    spec: request.spec,
    conversationId: request.conversationId,
  };

  const convo = parseCompactConvo({
    endpoint,
    endpointType: endpointType ?? undefined,
    conversation,
  });
  const endpointOption = Object.assign({ endpoint }, convo) as TEndpointOption;
  if (request.key !== undefined) {
    endpointOption.key = request.key;
  }

  const messageId = request.messageId ?? randomUUID();
  const parentMessageId = request.parentMessageId ?? Constants.NO_PARENT;
  const userMessage: TMessage = {
    text: request.text,
    sender: 'User',
    isCreatedByUser: true,
    parentMessageId,
    conversationId: request.conversationId,
    messageId,
    overrideParentMessageId: request.overrideParentMessageId,
    responseMessageId: request.responseMessageId,
  };

  const submission: TSubmission = {
    conversation,
    endpointOption,
    userMessage,
    messages: [],
    isTemporary: request.isTemporary ?? false,
    isRegenerate: request.isRegenerate,
    isContinued: request.isContinued,
    isEdited: request.isEdited,
    editedContent: request.editedContent,
    ephemeralAgent: request.ephemeralAgent,
  };

  const { server, payload } = createPayload(submission);
  return { server, payload: removeNullishValues(payload) as TPayload, messageId };
};
