import type {
  TConversationTag,
  TConversationTagRequest,
  TTagConversationResponse,
} from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

/** GET /api/tags — the user's tags, ordered by `position` asc. */
export const listTags = (client: HttpClient): Promise<TConversationTag[]> =>
  client.get<TConversationTag[]>(routes.tags);

/**
 * POST /api/tags — create (or fetch existing) a tag. With `addToConversation` +
 * `conversationId`, also appends the tag to that conversation.
 */
export const createTag = (
  client: HttpClient,
  request: TConversationTagRequest,
): Promise<TConversationTag> =>
  client.post<TConversationTag, TConversationTagRequest>(routes.tags, request);

/** PUT /api/tags/:tag — rename/redescribe/reposition; rename cascades into convos. */
export const updateTag = (
  client: HttpClient,
  tag: string,
  request: TConversationTagRequest,
): Promise<TConversationTag> =>
  client.put<TConversationTag, TConversationTagRequest>(routes.tagByName(tag), request);

/** DELETE /api/tags/:tag — removes the tag and strips it from every convo. */
export const deleteTag = (client: HttpClient, tag: string): Promise<TConversationTag> =>
  client.del<TConversationTag>(routes.tagByName(tag));

/**
 * PUT /api/tags/convo/:conversationId — FULL-REPLACE the conversation's tag set;
 * the server reconciles adds/removes and returns the new tag list.
 */
export const setConversationTags = (
  client: HttpClient,
  conversationId: string,
  tags: string[],
): Promise<TTagConversationResponse> =>
  client.put<TTagConversationResponse, { tags: string[] }>(routes.tagsForConvo(conversationId), {
    tags,
  });
