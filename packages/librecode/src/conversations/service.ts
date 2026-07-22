import type {
  TMessage,
  TConversation,
  TForkConvoRequest,
  TForkConvoResponse,
  TDuplicateConvoResponse,
  TDeleteConversationResponse,
  ConversationListParams,
  ConversationListResponse,
} from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { postMultipart } from '../http/multipart.js';
import { routes } from '../http/routes.js';

export interface GenTitleResponse {
  title: string;
}

/** A message-search hit: a full message row enriched with its conversation's title/model. */
export type MessageSearchHit = TMessage & { title?: string; model?: string };

export interface MessageSearchResponse {
  messages: MessageSearchHit[];
  nextCursor: string | null;
}

/** The round-trippable LibreChat export document (flat form), consumed by the import route. */
export interface LibreChatExport {
  conversationId: string;
  endpoint?: string;
  title?: string;
  exportAt: string;
  recursive: false;
  options: { endpoint?: string; model?: string | null; spec?: string | null };
  messages: TMessage[];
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

// --- mutations (the {arg:{...}} wrapper matrix) -----------------------------

/** POST /api/convos/archive — `{arg}`-wrapped, 200. `isArchived:false` unarchives. */
export const archiveConversation = (
  client: HttpClient,
  conversationId: string,
  isArchived: boolean,
): Promise<TConversation> =>
  client.post<TConversation, { arg: { conversationId: string; isArchived: boolean } }>(
    routes.convosArchive,
    { arg: { conversationId, isArchived } },
  );

/** POST /api/convos/pin — `{arg}`-wrapped, 200. `pinned:false` unpins. */
export const pinConversation = (
  client: HttpClient,
  conversationId: string,
  pinned: boolean,
): Promise<TConversation> =>
  client.post<TConversation, { arg: { conversationId: string; pinned: boolean } }>(
    routes.convosPin,
    { arg: { conversationId, pinned } },
  );

/** POST /api/convos/update — `{arg}`-wrapped rename, 201. Title truncated to 1024 server-side. */
export const renameConversation = (
  client: HttpClient,
  conversationId: string,
  title: string,
): Promise<TConversation> =>
  client.post<TConversation, { arg: { conversationId: string; title: string } }>(
    routes.convosUpdate,
    { arg: { conversationId, title } },
  );

/** DELETE /api/convos — `{arg}`-wrapped in the request body, 201. Missing convo → 500. */
export const deleteConversation = (
  client: HttpClient,
  conversationId: string,
): Promise<TDeleteConversationResponse> =>
  client.del<TDeleteConversationResponse>(routes.convos, {
    data: { arg: { conversationId } },
  });

/** DELETE /api/convos/all — no body, 201. */
export const deleteAllConversations = (client: HttpClient): Promise<TDeleteConversationResponse> =>
  client.del<TDeleteConversationResponse>(routes.convosAll);

/** POST /api/convos/fork — RAW body (no wrapper), 200. */
export const forkConversation = (
  client: HttpClient,
  request: TForkConvoRequest,
): Promise<TForkConvoResponse> =>
  client.post<TForkConvoResponse, TForkConvoRequest>(routes.convosFork, request);

/** POST /api/convos/duplicate — RAW body (no wrapper), 201. `title` override is honored here. */
export const duplicateConversation = (
  client: HttpClient,
  conversationId: string,
  title?: string,
): Promise<TDuplicateConvoResponse> =>
  client.post<TDuplicateConvoResponse, { conversationId: string; title?: string }>(
    routes.convosDuplicate,
    { conversationId, title },
  );

// --- search (ClickHouse-backed, gated on GET /api/search/enable) -------------

/** GET /api/search/enable — literal boolean; false when SEARCH/ClickHouse are off. */
export const searchEnabled = (client: HttpClient): Promise<boolean> =>
  client.get<boolean>(routes.searchEnable);

/** GET /api/convos?search= — title search; response shape identical to the list (§2.2). */
export const searchConversations = (
  client: HttpClient,
  query: string,
): Promise<ConversationListResponse> =>
  listConversations(client, { search: query, sortBy: 'updatedAt', sortDirection: 'desc' });

/** GET /api/messages?search= — message-text search; single page, ≤100 hits, nextCursor always null. */
export const searchMessages = (client: HttpClient, query: string): Promise<MessageSearchResponse> =>
  client.get<MessageSearchResponse>(routes.messagesSearch(query));

// --- import / export ---------------------------------------------------------

export interface ImportResult {
  message: string;
}

/** POST /api/convos/import — multipart field `file`, JSON only, 201 `{message}`; ids regenerated. */
export const importConversationFile = (
  baseURL: string,
  token: string,
  filename: string,
  content: Buffer | string,
): Promise<ImportResult> =>
  postMultipart<ImportResult>(baseURL, token, routes.convosImport, {
    content,
    filename,
    contentType: 'application/json',
    field: 'file',
  });

/**
 * Serializes a fetched conversation + messages to the round-trippable LibreChat
 * export shape (flat `messages`, `recursive:false`) the import route consumes.
 * Mirrors the SPA's `exportJSON`; ids are regenerated on re-import.
 */
export const serializeConversation = (
  convo: TConversation,
  messages: TMessage[],
): LibreChatExport => ({
  conversationId: convo.conversationId ?? '',
  endpoint: convo.endpoint ?? undefined,
  title: convo.title ?? undefined,
  exportAt: new Date().toISOString(),
  recursive: false,
  options: {
    endpoint: convo.endpoint ?? undefined,
    model: convo.model ?? null,
    spec: convo.spec ?? null,
  },
  messages,
});
