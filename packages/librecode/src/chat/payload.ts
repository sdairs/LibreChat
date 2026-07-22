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
  TEndpointOption,
  EndpointSchemaKey,
} from 'librechat-data-provider';

export interface ChatRequest {
  endpoint: string;
  model?: string;
  text: string;
  /** `null` starts a new conversation; a persisted id continues an existing one. */
  conversationId: string | null;
  /** Resolved active-leaf messageId, or `Constants.NO_PARENT` for a new conversation. */
  parentMessageId?: string;
  messageId?: string;
  isTemporary?: boolean;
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
  const conversation: Partial<TConversation> = {
    endpoint,
    model: request.model,
    conversationId: request.conversationId,
  };

  const convo = parseCompactConvo({ endpoint, conversation });
  const endpointOption = Object.assign({ endpoint }, convo) as TEndpointOption;

  const messageId = request.messageId ?? randomUUID();
  const parentMessageId = request.parentMessageId ?? Constants.NO_PARENT;
  const userMessage: TMessage = {
    text: request.text,
    sender: 'User',
    isCreatedByUser: true,
    parentMessageId,
    conversationId: request.conversationId,
    messageId,
  };

  const submission: TSubmission = {
    conversation,
    endpointOption,
    userMessage,
    messages: [],
    isTemporary: request.isTemporary ?? false,
  };

  const { server, payload } = createPayload(submission);
  return { server, payload: removeNullishValues(payload) as TPayload, messageId };
};
