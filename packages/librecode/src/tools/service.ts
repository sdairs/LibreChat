import { routes } from '../http/routes.js';

import type { HttpClient } from '../http/client.js';

export interface ToolAuthResponse {
  authenticated: boolean;
  message?: string;
  authTypes?: [string, string][];
}

/** A persisted tool-call result row (`GET /api/agents/tools/calls`). */
export interface ToolCallRecord {
  _id?: string;
  conversationId?: string;
  messageId?: string;
  toolId?: string;
  user?: string;
  result?: unknown;
  blockIndex?: number;
  partIndex?: number;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * Readiness of `web_search` (per-category provider key check). Only `web_search`
 * and `execute_code` answer this route; other tool ids 404. Failures degrade to
 * `authenticated: false` so `/tools` gates conservatively.
 */
export const getWebSearchAuth = async (client: HttpClient): Promise<boolean> => {
  try {
    const auth = await client.get<ToolAuthResponse>(routes.toolAuth('web_search'));
    return auth.authenticated === true;
  } catch {
    return false;
  }
};

export const getToolCalls = (
  client: HttpClient,
  conversationId: string,
): Promise<ToolCallRecord[]> =>
  client.get<ToolCallRecord[]>(routes.agentsToolCalls(conversationId));
