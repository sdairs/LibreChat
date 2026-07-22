import { httpStatus } from '../http/client.js';
import { routes } from '../http/routes.js';

import type { HttpClient } from '../http/client.js';

export interface McpToolInfo {
  name: string;
  pluginKey: string;
  description?: string;
}

export interface McpAuthField {
  authField: string;
  label?: string;
  description?: string;
  sensitive?: boolean;
}

export interface McpServerInfo {
  name: string;
  icon?: string;
  authenticated: boolean;
  authConfig: McpAuthField[];
  tools: McpToolInfo[];
}

export interface McpToolsResponse {
  servers: Record<string, McpServerInfo>;
}

export type McpConnectionState = 'connected' | 'connecting' | 'disconnected' | 'error';

export interface McpConnectionStatusEntry {
  requiresOAuth: boolean;
  connectionState: McpConnectionState;
  error?: string;
}

export interface McpConnectionStatusResponse {
  success: boolean;
  connectionStatus: Record<string, McpConnectionStatusEntry>;
  oauthTimeout: number;
}

export interface McpServerConnectionStatusResponse {
  success: boolean;
  serverName: string;
  connectionStatus: McpConnectionState;
  requiresOAuth: boolean;
}

export interface McpAuthValuesResponse {
  success: boolean;
  serverName: string;
  authValueFlags: Record<string, boolean>;
}

export interface McpReinitializeResponse {
  success: boolean;
  message?: string;
  serverName?: string;
  oauthRequired?: boolean;
  oauthUrl?: string | null;
  connectionDeferred?: boolean;
}

export type McpOAuthState = 'PENDING' | 'COMPLETED' | 'FAILED';

export interface McpOAuthStatusResponse {
  status: McpOAuthState;
  completed?: boolean;
  failed?: boolean;
  error?: string;
}

interface UserPluginBody {
  pluginKey: string;
  action: 'install' | 'uninstall';
  auth: Record<string, string>;
  isEntityTool: boolean;
}

/** `Constants.mcp_prefix` — the `POST /api/user/plugins` pluginKey namespace. */
const MCP_PLUGIN_PREFIX = 'mcp_';

export const getMcpTools = (client: HttpClient): Promise<McpToolsResponse> =>
  client.get<McpToolsResponse>(routes.mcpTools);

export const getConnectionStatus = (client: HttpClient): Promise<McpConnectionStatusResponse> =>
  client.get<McpConnectionStatusResponse>(routes.mcpConnectionStatus);

export const getServerConnectionStatus = (
  client: HttpClient,
  serverName: string,
): Promise<McpServerConnectionStatusResponse> =>
  client.get<McpServerConnectionStatusResponse>(routes.mcpServerConnectionStatus(serverName));

export const getAuthValues = (
  client: HttpClient,
  serverName: string,
): Promise<McpAuthValuesResponse> =>
  client.get<McpAuthValuesResponse>(routes.mcpAuthValues(serverName));

/** Installs (or updates) per-user credential variables for an MCP server. */
export const setCredentials = (
  client: HttpClient,
  serverName: string,
  auth: Record<string, string>,
): Promise<unknown> =>
  client.post<unknown, UserPluginBody>(routes.userPlugins, {
    pluginKey: `${MCP_PLUGIN_PREFIX}${serverName}`,
    action: 'install',
    auth,
    isEntityTool: true,
  });

/** Clears all per-user credential variables for an MCP server. */
export const clearCredentials = (client: HttpClient, serverName: string): Promise<unknown> =>
  client.post<unknown, UserPluginBody>(routes.userPlugins, {
    pluginKey: `${MCP_PLUGIN_PREFIX}${serverName}`,
    action: 'uninstall',
    auth: {},
    isEntityTool: true,
  });

export const reinitialize = (
  client: HttpClient,
  serverName: string,
): Promise<McpReinitializeResponse> =>
  client.post<McpReinitializeResponse, Record<string, never>>(
    routes.mcpReinitialize(serverName),
    {},
  );

/**
 * Polls a single OAuth flow status. A 404 (no such flow) is normalized to a
 * synthetic PENDING with `failed: false` so callers can treat "no flow yet" and
 * "flow pending" uniformly during the browser bounce.
 */
export const getOAuthStatus = async (
  client: HttpClient,
  flowId: string,
): Promise<McpOAuthStatusResponse> => {
  try {
    return await client.get<McpOAuthStatusResponse>(routes.mcpOAuthStatus(flowId));
  } catch (error) {
    if (httpStatus(error) === 404) {
      return { status: 'PENDING', completed: false, failed: false };
    }
    throw error;
  }
};

export const cancelOAuth = (client: HttpClient, serverName: string): Promise<unknown> =>
  client.post<unknown, Record<string, never>>(routes.mcpOAuthCancel(serverName), {});
