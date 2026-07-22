import type {
  TMessage,
  TConversation,
  ConversationListParams,
  ConversationListResponse,
} from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

export interface GenTitleResponse {
  title: string;
}

export interface ListConversationsParams extends ConversationListParams {
  limit?: number;
}

const buildConvosQuery = (params: ListConversationsParams): string => {
  const search = new URLSearchParams();

  if (params.limit !== undefined) {
    search.set('limit', String(params.limit));
  }
  if (params.cursor !== undefined) {
    search.set('cursor', params.cursor);
  }
  if (params.isArchived !== undefined) {
    search.set('isArchived', String(params.isArchived));
  }
  if (params.search !== undefined) {
    search.set('search', params.search);
  }
  if (params.sortBy !== undefined) {
    search.set('sortBy', params.sortBy);
  }
  if (params.sortDirection !== undefined) {
    search.set('sortDirection', params.sortDirection);
  }
  if (params.projectId !== undefined) {
    search.set('projectId', params.projectId);
  }
  if (params.tags !== undefined) {
    for (const tag of params.tags) {
      search.append('tags', tag);
    }
  }

  const query = search.toString();
  return query ? `?${query}` : '';
};

export const listConversations = (
  client: HttpClient,
  params: ListConversationsParams = {},
): Promise<ConversationListResponse> =>
  client.get<ConversationListResponse>(`${routes.convos}${buildConvosQuery(params)}`);

export const getMessages = (client: HttpClient, conversationId: string): Promise<TMessage[]> =>
  client.get<TMessage[]>(routes.messages(conversationId));

export const getConversation = (
  client: HttpClient,
  conversationId: string,
): Promise<TConversation> => client.get<TConversation>(routes.convoById(conversationId));

/** Title-polling fallback; the server blocks with backoff (~15.5s) before answering. */
export const getGenTitle = (
  client: HttpClient,
  conversationId: string,
): Promise<GenTitleResponse> => client.get<GenTitleResponse>(routes.genTitle(conversationId));
