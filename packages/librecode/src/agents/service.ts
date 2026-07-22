import type {
  Agent,
  Action,
  AgentListParams,
  AgentCreateParams,
  AgentUpdateParams,
  AgentListResponse,
  AgentModelParameters,
} from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

/**
 * Create payload. `model_parameters` is optional (the server sanitizes/defaults
 * it) and `conversation_starters` is added back — the server's create schema
 * accepts it even though the data-provider `AgentCreateParams` omits it.
 */
export type AgentCreateInput = Omit<AgentCreateParams, 'model_parameters'> & {
  model_parameters?: AgentModelParameters;
  conversation_starters?: string[];
};

export type AgentUpdateInput = AgentUpdateParams & {
  conversation_starters?: string[];
};

/** VIEW permission bit — the default the SPA's plain (non-builder) agent list uses. */
export const AGENT_VIEW_PERMISSION = 1;
/** EDIT permission bit — the builder's "my editable agents" list filter. */
export const AGENT_EDIT_PERMISSION = 2;
export const DEFAULT_AGENT_LIMIT = 100;

/**
 * One entry of `GET /api/agents/:id/versions`: a full snapshot of the agent state
 * at that point (all contract fields), plus version metadata. Entries are appended
 * chronologically — index 0 is oldest, the last mirrors the current state.
 */
export type AgentVersion = Partial<Agent> & {
  updatedAt?: string;
  updatedBy?: string;
  actionsHash?: string;
};

/** `POST /api/agents/:id/duplicate` envelope — note it differs from create's bare agent. */
export interface AgentDuplicateResponse {
  agent: Agent;
  actions: Action[];
}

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

/** The reduced safe subset (`GET /api/agents/:id`, VIEW ACL) — no instructions/tools. */
export const getAgent = (client: HttpClient, id: string): Promise<Agent> =>
  client.get<Agent>(routes.agentById(id));

/** The full document (`GET /api/agents/:id/expanded`, EDIT ACL) — required for editing. */
export const getAgentExpanded = (client: HttpClient, id: string): Promise<Agent> =>
  client.get<Agent>(routes.agentExpanded(id));

export const getAgentVersions = (client: HttpClient, id: string): Promise<AgentVersion[]> =>
  client.get<AgentVersion[]>(routes.agentVersions(id));

export const createAgent = (client: HttpClient, params: AgentCreateInput): Promise<Agent> =>
  client.post<Agent, AgentCreateInput>(routes.agents, params);

export const updateAgent = (
  client: HttpClient,
  id: string,
  params: AgentUpdateInput,
): Promise<Agent> => client.patch<Agent, AgentUpdateInput>(routes.agentById(id), params);

export const duplicateAgent = (client: HttpClient, id: string): Promise<AgentDuplicateResponse> =>
  client.post<AgentDuplicateResponse, Record<string, never>>(routes.agentDuplicate(id), {});

/** Reverts to `versionIndex` in the RAW chronological versions array — does NOT create a version. */
export const revertAgentVersion = (
  client: HttpClient,
  id: string,
  versionIndex: number,
): Promise<Agent> =>
  client.post<Agent, { version_index: number }>(routes.agentRevert(id), {
    version_index: versionIndex,
  });

export const deleteAgent = (client: HttpClient, id: string): Promise<void> =>
  client.del<void>(routes.agentById(id));

/**
 * The server silently drops unknown/unauthorized `tools` entries on
 * create/update/duplicate/revert. Diffs what was sent against what came back so
 * the CLI can surface the drop (there is no error otherwise).
 */
export const droppedTools = (sent: string[], returned: string[]): string[] => {
  const kept = new Set(returned);
  return sent.filter((tool) => !kept.has(tool));
};

const VERSION_COMPARE_FIELDS: (keyof AgentVersion)[] = [
  'name',
  'description',
  'instructions',
  'provider',
  'model',
  'artifacts',
  'tools',
  'conversation_starters',
  'model_parameters',
  'category',
];

const fieldChanged = (a: unknown, b: unknown): boolean => JSON.stringify(a) !== JSON.stringify(b);

/**
 * Summarizes which contract fields differ between two adjacent version snapshots,
 * for the version-history display (e.g. `name, instructions, tools`).
 */
export const summarizeVersionChange = (
  previous: AgentVersion | undefined,
  current: AgentVersion,
): string[] => {
  if (!previous) {
    return ['created'];
  }
  const changed: string[] = [];
  for (const field of VERSION_COMPARE_FIELDS) {
    if (fieldChanged(previous[field], current[field])) {
      changed.push(String(field));
    }
  }
  return changed.length > 0 ? changed : ['no field change'];
};
