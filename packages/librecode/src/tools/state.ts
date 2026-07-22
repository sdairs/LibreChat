import { ArtifactModes } from 'librechat-data-provider';

import type { TEphemeralAgent } from 'librechat-data-provider';

/** The subset of `TEphemeralAgent` LibreCode drives as boolean toggles. */
export type BooleanToggleKey =
  | 'web_search'
  | 'execute_code'
  | 'file_search'
  | 'artifacts'
  | 'skills'
  | 'memory'
  | 'ask_user_question'
  | 'run_in_background';

/**
 * Per-conversation ephemeral-tools selection. Boolean toggles plus the set of
 * enabled MCP server names.
 */
export interface ToolsState {
  web_search: boolean;
  execute_code: boolean;
  file_search: boolean;
  artifacts: boolean;
  skills: boolean;
  memory: boolean;
  ask_user_question: boolean;
  run_in_background: boolean;
  mcp: Set<string>;
}

export const createToolsState = (): ToolsState => ({
  web_search: false,
  execute_code: false,
  file_search: false,
  artifacts: false,
  skills: false,
  memory: false,
  ask_user_question: false,
  run_in_background: false,
  mcp: new Set<string>(),
});

const anyActive = (state: ToolsState): boolean =>
  state.web_search ||
  state.execute_code ||
  state.file_search ||
  state.artifacts ||
  state.skills ||
  state.memory ||
  state.ask_user_question ||
  state.run_in_background ||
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
  if (state.ask_user_question) {
    agent.ask_user_question = true;
  }
  if (state.run_in_background) {
    agent.run_in_background = true;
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
  if (state.ask_user_question) {
    labels.push('ask');
  }
  if (state.run_in_background) {
    labels.push('background');
  }
  for (const server of state.mcp) {
    labels.push(`mcp:${server}`);
  }
  return labels;
};
