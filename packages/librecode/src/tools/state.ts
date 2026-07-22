import { ArtifactModes } from 'librechat-data-provider';

import type { TEphemeralAgent } from 'librechat-data-provider';

/** The subset of `TEphemeralAgent` LibreCode drives as boolean toggles in M3 part 1. */
export type BooleanToggleKey =
  | 'web_search'
  | 'execute_code'
  | 'file_search'
  | 'artifacts'
  | 'skills'
  | 'memory';

/**
 * Per-conversation ephemeral-tools selection. Boolean toggles plus the set of
 * enabled MCP server names. HITL toggles (`ask_user_question`,
 * `run_in_background`) are intentionally left for M3 part 2.
 */
export interface ToolsState {
  web_search: boolean;
  execute_code: boolean;
  file_search: boolean;
  artifacts: boolean;
  skills: boolean;
  memory: boolean;
  mcp: Set<string>;
}

export const createToolsState = (): ToolsState => ({
  web_search: false,
  execute_code: false,
  file_search: false,
  artifacts: false,
  skills: false,
  memory: false,
  mcp: new Set<string>(),
});

const anyActive = (state: ToolsState): boolean =>
  state.web_search ||
  state.execute_code ||
  state.file_search ||
  state.artifacts ||
  state.skills ||
  state.memory ||
  state.mcp.size > 0;

/**
 * Serializes the state into the wire `TEphemeralAgent` shape, or `undefined`
 * when no toggle is active (so an empty object is never sent). `artifacts` maps
 * to the default artifact mode.
 */
export const toEphemeralAgent = (state: ToolsState): TEphemeralAgent | undefined => {
  if (!anyActive(state)) {
    return undefined;
  }
  const agent: TEphemeralAgent = {};
  if (state.web_search) {
    agent.web_search = true;
  }
  if (state.execute_code) {
    agent.execute_code = true;
  }
  if (state.file_search) {
    agent.file_search = true;
  }
  if (state.skills) {
    agent.skills = true;
  }
  if (state.memory) {
    agent.memory = true;
  }
  if (state.artifacts) {
    agent.artifacts = ArtifactModes.DEFAULT;
  }
  if (state.mcp.size > 0) {
    agent.mcp = [...state.mcp];
  }
  return agent;
};

/** A compact, human-readable summary of the active toggles for the status line. */
export const summarizeToolsState = (state: ToolsState): string[] => {
  const labels: string[] = [];
  if (state.web_search) {
    labels.push('web');
  }
  if (state.execute_code) {
    labels.push('code');
  }
  if (state.file_search) {
    labels.push('files');
  }
  if (state.artifacts) {
    labels.push('artifacts');
  }
  if (state.skills) {
    labels.push('skills');
  }
  if (state.memory) {
    labels.push('memory');
  }
  for (const server of state.mcp) {
    labels.push(`mcp:${server}`);
  }
  return labels;
};
