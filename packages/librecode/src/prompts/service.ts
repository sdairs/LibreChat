import type {
  TPromptGroup,
  TCreatePrompt,
  TCreatePromptResponse,
  PromptGroupListResponse,
} from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { httpStatus } from '../http/client.js';
import { routes } from '../http/routes.js';

/** Cursor-paginated `/groups` query (§5). `name` is a case-insensitive substring. */
export interface PromptGroupFilter {
  limit?: number;
  cursor?: string;
  name?: string;
  category?: string;
}

/** GET /api/prompts/groups — cursor page; paginate on `has_more`/`after`. */
export const listPromptGroups = (
  client: HttpClient,
  filter: PromptGroupFilter = {},
): Promise<PromptGroupListResponse> => {
  const params = new URLSearchParams();
  if (filter.limit != null) {
    params.set('limit', String(filter.limit));
  }
  if (filter.cursor) {
    params.set('cursor', filter.cursor);
  }
  if (filter.name) {
    params.set('name', filter.name);
  }
  if (filter.category) {
    params.set('category', filter.category);
  }
  const query = params.toString();
  return client.get<PromptGroupListResponse>(`${routes.promptGroups}${query ? `?${query}` : ''}`);
};

/** GET /api/prompts/groups/:groupId — a single group (VIEW-gated). */
export const getPromptGroup = (client: HttpClient, groupId: string): Promise<TPromptGroup> =>
  client.get<TPromptGroup>(routes.promptGroupById(groupId));

/**
 * Resolves the text to insert for a group: the list/detail `productionPrompt`
 * when present, otherwise a fresh single-group fetch. Returns null when the
 * group has no production prompt.
 */
export const resolvePromptText = async (
  client: HttpClient,
  group: TPromptGroup,
): Promise<string | null> => {
  if (group.productionPrompt?.prompt) {
    return group.productionPrompt.prompt;
  }
  const id = group._id;
  if (!id) {
    return null;
  }
  const fresh = await getPromptGroup(client, id);
  return fresh.productionPrompt?.prompt ?? null;
};

/**
 * POST /api/prompts/groups/:groupId/use — increments `numberOfGenerations`
 * (§5). Fire-and-forget: a 429 (30/min limit) resolves quietly; other errors
 * rethrow so the caller can decide.
 */
export const recordPromptUsage = async (client: HttpClient, groupId: string): Promise<boolean> => {
  try {
    await client.post<unknown, Record<string, never>>(routes.promptGroupUse(groupId), {});
    return true;
  } catch (error) {
    if (httpStatus(error) === 429) {
      return false;
    }
    throw error;
  }
};

/** POST /api/prompts — create a group + its production prompt (PROMPTS.CREATE). */
export const createPromptGroup = (
  client: HttpClient,
  payload: TCreatePrompt,
): Promise<TCreatePromptResponse> =>
  client.post<TCreatePromptResponse, TCreatePrompt>(routes.prompts, payload);

/** DELETE /api/prompts/groups/:groupId — remove a group and its prompts. */
export const deletePromptGroup = (client: HttpClient, groupId: string): Promise<unknown> =>
  client.del<unknown>(routes.promptGroupById(groupId));

/** GET /api/categories — picker category metadata. */
export const listCategories = (
  client: HttpClient,
): Promise<Array<{ label: string; value: string }>> =>
  client.get<Array<{ label: string; value: string }>>(routes.categories);
