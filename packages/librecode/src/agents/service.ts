import type { Agent, AgentListParams, AgentListResponse } from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

/** VIEW permission bit — the default the SPA's plain (non-builder) agent list uses. */
export const AGENT_VIEW_PERMISSION = 1;
export const DEFAULT_AGENT_LIMIT = 100;

const buildAgentsQuery = (params: AgentListParams): string => {
  const search = new URLSearchParams();
  search.set('requiredPermission', String(params.requiredPermission));
  search.set('limit', String(params.limit ?? DEFAULT_AGENT_LIMIT));
  if (params.cursor) {
    search.set('cursor', params.cursor);
  }
  if (params.search) {
    search.set('search', params.search);
  }
  if (params.category) {
    search.set('category', params.category);
  }
  if (params.promoted !== undefined) {
    search.set('promoted', String(params.promoted));
  }
  return `?${search.toString()}`;
};

/** Cursor-paginated agent marketplace listing (`GET /api/agents`). */
export const listAgents = (
  client: HttpClient,
  params: AgentListParams = { requiredPermission: AGENT_VIEW_PERMISSION },
): Promise<AgentListResponse> =>
  client.get<AgentListResponse>(`${routes.agents}${buildAgentsQuery(params)}`);

export const getAgent = (client: HttpClient, id: string): Promise<Agent> =>
  client.get<Agent>(routes.agentById(id));
