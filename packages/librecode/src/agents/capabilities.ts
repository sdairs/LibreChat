import { AgentCapabilities } from 'librechat-data-provider';

import type { ToggleRow } from '../tui/picker.js';

/**
 * System capability tools — the "toggles" that materialize as literal `tools`
 * entries on a saved agent (the same enum values). `artifacts` is deliberately
 * excluded: it is a string FIELD on the agent, not a tool; `context` is likewise
 * driven by `tool_resources`, not a tool.
 */
export const SYSTEM_CAPABILITY_TOOLS = [
  'execute_code',
  'file_search',
  'web_search',
  'memory',
  'ask_user_question',
] as const;

interface CapabilityRule {
  tool: string;
  label: string;
  description: string;
  capability: AgentCapabilities;
  requiresWebSearch?: boolean;
}

const RULES: CapabilityRule[] = [
  {
    tool: 'execute_code',
    label: 'Code execution',
    description: 'Run code in the server sandbox',
    capability: AgentCapabilities.execute_code,
  },
  {
    tool: 'file_search',
    label: 'File search',
    description: 'Retrieve from attached files (RAG)',
    capability: AgentCapabilities.file_search,
  },
  {
    tool: 'web_search',
    label: 'Web search',
    description: 'Search the web',
    capability: AgentCapabilities.web_search,
    requiresWebSearch: true,
  },
  {
    tool: 'memory',
    label: 'Memory',
    description: 'Read and update personal memories',
    capability: AgentCapabilities.memory,
  },
  {
    tool: 'ask_user_question',
    label: 'Ask-user question',
    description: 'Let the agent pause to ask a clarifying question',
    capability: AgentCapabilities.ask_user_question,
  },
];

/**
 * Builds capability-toggle rows for the agent builder, gated by the agents
 * endpoint capabilities (an omitted capability is not offered — the server would
 * silently drop the tool). `web_search` is kept but marked unavailable when no
 * search provider is configured. `enabled` reflects the agent's current tools.
 */
export const agentCapabilityRows = (
  capabilities: string[],
  webSearchAuthenticated: boolean,
  currentTools: string[],
): ToggleRow[] => {
  const current = new Set(currentTools);
  const rows: ToggleRow[] = [];
  for (const rule of RULES) {
    if (!capabilities.includes(rule.capability)) {
      continue;
    }
    const enabled = current.has(rule.tool);
    if (rule.requiresWebSearch && !webSearchAuthenticated && !enabled) {
      rows.push({
        id: rule.tool,
        label: rule.label,
        description: rule.description,
        enabled: false,
        available: false,
        unavailableReason: 'no web search provider is configured on this backend',
      });
      continue;
    }
    rows.push({
      id: rule.tool,
      label: rule.label,
      description: rule.description,
      enabled,
      available: true,
    });
  }
  return rows;
};
