import { AgentCapabilities, PermissionTypes, Permissions } from 'librechat-data-provider';

import type { TRole } from 'librechat-data-provider';
import type { BooleanToggleKey } from './state.js';

/** A boolean toggle offered (or explained) by `/tools`. */
export interface ToggleDescriptor {
  key: BooleanToggleKey;
  label: string;
  description: string;
  available: boolean;
  unavailableReason?: string;
}

/** An MCP server toggle offered by `/tools` / `/mcp`. */
export interface McpToggleDescriptor {
  serverName: string;
  connectionState?: string;
  requiresOAuth?: boolean;
  available: boolean;
  unavailableReason?: string;
}

export interface GatingInputs {
  capabilities: string[];
  role?: TRole;
  webSearchAuthenticated: boolean;
}

const hasCapability = (capabilities: string[], capability: AgentCapabilities): boolean =>
  capabilities.includes(capability);

const hasPermission = (
  role: TRole | undefined,
  type: PermissionTypes,
  permission: Permissions,
): boolean => {
  const group = role?.permissions?.[type] as Partial<Record<Permissions, boolean>> | undefined;
  return group?.[permission] === true;
};

interface ToggleRule {
  key: BooleanToggleKey;
  label: string;
  description: string;
  capability: AgentCapabilities;
  permissionType?: PermissionTypes;
}

const TOGGLE_RULES: ToggleRule[] = [
  {
    key: 'web_search',
    label: 'Web search',
    description: 'Let the model search the web',
    capability: AgentCapabilities.web_search,
    permissionType: PermissionTypes.WEB_SEARCH,
  },
  {
    key: 'execute_code',
    label: 'Code execution',
    description: 'Run code in the server sandbox',
    capability: AgentCapabilities.execute_code,
    permissionType: PermissionTypes.RUN_CODE,
  },
  {
    key: 'file_search',
    label: 'File search',
    description: 'Retrieve from uploaded files (RAG)',
    capability: AgentCapabilities.file_search,
    permissionType: PermissionTypes.FILE_SEARCH,
  },
  {
    key: 'artifacts',
    label: 'Artifacts',
    description: 'Structured artifact generation',
    capability: AgentCapabilities.artifacts,
  },
  {
    key: 'skills',
    label: 'Skills',
    description: 'Equip your accessible skill catalog',
    capability: AgentCapabilities.skills,
    permissionType: PermissionTypes.SKILLS,
  },
  {
    key: 'memory',
    label: 'Memory',
    description: 'Read and update personal memories',
    capability: AgentCapabilities.memory,
    permissionType: PermissionTypes.MEMORIES,
  },
  {
    key: 'ask_user_question',
    label: 'Ask-user question',
    description: 'Let the model pause and ask you a clarifying question',
    capability: AgentCapabilities.ask_user_question,
  },
  {
    key: 'run_in_background',
    label: 'Run in background',
    description: 'Allow long-running tools to continue in the background',
    capability: AgentCapabilities.run_in_background,
  },
];

/**
 * Client-side pre-gating for boolean toggles, mirroring the SPA
 * (`useAgentCapabilities` + `useHasAccess`). A toggle whose capability or role
 * permission is absent is omitted entirely — the server would silently drop it.
 * A capability+permission-satisfied toggle that fails a readiness check (e.g.
 * `web_search` with no provider configured) is kept but marked unavailable, so
 * `/tools` can explain why it cannot be enabled.
 */
export const gateToggles = (inputs: GatingInputs): ToggleDescriptor[] => {
  const descriptors: ToggleDescriptor[] = [];
  for (const rule of TOGGLE_RULES) {
    if (!hasCapability(inputs.capabilities, rule.capability)) {
      continue;
    }
    if (rule.permissionType && !hasPermission(inputs.role, rule.permissionType, Permissions.USE)) {
      continue;
    }
    if (rule.key === 'web_search' && !inputs.webSearchAuthenticated) {
      descriptors.push({
        key: rule.key,
        label: rule.label,
        description: rule.description,
        available: false,
        unavailableReason: 'no web search provider is configured on this backend',
      });
      continue;
    }
    descriptors.push({
      key: rule.key,
      label: rule.label,
      description: rule.description,
      available: true,
    });
  }
  return descriptors;
};

/** Whether MCP server toggles may be offered at all (capability + role gate). */
export const mcpToolsAllowed = (inputs: GatingInputs): boolean =>
  hasCapability(inputs.capabilities, AgentCapabilities.tools) &&
  hasPermission(inputs.role, PermissionTypes.MCP_SERVERS, Permissions.USE);

interface McpServerGateInput {
  serverName: string;
  connectionState?: string;
  requiresOAuth?: boolean;
}

/**
 * Builds MCP server toggle descriptors. When the `tools` capability or
 * `MCP_SERVERS USE` permission is missing, no server is offerable (empty list).
 * A server in the `error` state is kept but marked unavailable.
 */
export const gateMcpServers = (
  inputs: GatingInputs,
  servers: McpServerGateInput[],
): McpToggleDescriptor[] => {
  if (!mcpToolsAllowed(inputs)) {
    return [];
  }
  return servers.map((server) => {
    const errored = server.connectionState === 'error';
    return {
      serverName: server.serverName,
      connectionState: server.connectionState,
      requiresOAuth: server.requiresOAuth,
      available: !errored,
      unavailableReason: errored ? 'server connection is in an error state' : undefined,
    };
  });
};

/** The reason MCP toggles are unavailable, for `/tools` / `/mcp` messaging. */
export const mcpUnavailableReason = (inputs: GatingInputs): string => {
  if (!hasCapability(inputs.capabilities, AgentCapabilities.tools)) {
    return 'the agents "tools" capability is disabled on this backend';
  }
  if (!hasPermission(inputs.role, PermissionTypes.MCP_SERVERS, Permissions.USE)) {
    return 'your role lacks the MCP_SERVERS USE permission';
  }
  return 'no MCP servers are configured on this backend';
};
