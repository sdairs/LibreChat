import { EModelEndpoint, isAgentsEndpoint } from 'librechat-data-provider';

import type { TModelsConfig, TEndpointsConfig, TStartupConfig } from 'librechat-data-provider';
import type { ProfileState } from '../config/store.js';

export interface Selection {
  endpoint: string;
  endpointType?: string;
  model?: string;
  agentId?: string;
  spec?: string;
}

export interface SelectionOverride {
  endpoint?: string;
  model?: string;
}

export interface SelectionInputs {
  startupConfig: TStartupConfig;
  endpointsConfig: TEndpointsConfig;
  modelsConfig: TModelsConfig;
  state?: ProfileState;
  override?: SelectionOverride;
}

/** Offerable endpoints: non-null config entries, ascending by `.order` (SPA parity). */
export const mapEndpoints = (endpointsConfig: TEndpointsConfig): string[] => {
  const config = endpointsConfig ?? {};
  return Object.keys(config)
    .filter((key) => config[key] != null)
    .sort((a, b) => {
      const orderA = config[a]?.order ?? Number.MAX_SAFE_INTEGER;
      const orderB = config[b]?.order ?? Number.MAX_SAFE_INTEGER;
      return orderA - orderB;
    });
};

const isOfferable = (endpointsConfig: TEndpointsConfig, endpoint?: string): boolean =>
  endpoint != null && endpointsConfig?.[endpoint] != null;

const resolveEndpoint = (inputs: SelectionInputs): string => {
  const { endpointsConfig, state, override } = inputs;
  if (isOfferable(endpointsConfig, override?.endpoint)) {
    return override!.endpoint!;
  }
  if (isOfferable(endpointsConfig, state?.endpoint)) {
    return state!.endpoint!;
  }
  const [first] = mapEndpoints(endpointsConfig);
  return first ?? EModelEndpoint.openAI;
};

const resolveModel = (inputs: SelectionInputs, endpoint: string): string | undefined => {
  if (isAgentsEndpoint(endpoint)) {
    return undefined;
  }
  const available = inputs.modelsConfig[endpoint] ?? [];
  const wanted =
    inputs.override?.model ??
    (inputs.state?.endpoint === endpoint ? inputs.state?.model : undefined);
  if (wanted && available.includes(wanted)) {
    return wanted;
  }
  return wanted ?? available[0];
};

/**
 * New-conversation default: profile-state last-used endpoint/model (an
 * `--endpoint`/`--model` override wins), else the first offerable endpoint and
 * its first model. modelSpecs `enforce`/`prioritize`, presets, `userProvide`
 * keys, and agent selection are M2b — extend by resolving `spec`/`agentId`
 * before falling through to this endpoint/model pass.
 */
export const resolveDefaultSelection = (inputs: SelectionInputs): Selection => {
  const endpoint = resolveEndpoint(inputs);
  const endpointType = inputs.endpointsConfig?.[endpoint]?.type;
  const model = resolveModel(inputs, endpoint);
  const agentId = isAgentsEndpoint(endpoint) ? inputs.state?.agentId : undefined;
  return { endpoint, endpointType, model, agentId, spec: undefined };
};
