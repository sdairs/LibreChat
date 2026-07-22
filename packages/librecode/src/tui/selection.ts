import { EModelEndpoint, isAgentsEndpoint, isAssistantsEndpoint } from 'librechat-data-provider';

import type {
  TPreset,
  TModelSpec,
  TModelsConfig,
  TEndpointsConfig,
  TStartupConfig,
} from 'librechat-data-provider';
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

export interface SelectionConfig {
  startupConfig: TStartupConfig;
  endpointsConfig: TEndpointsConfig;
  modelsConfig: TModelsConfig;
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

const endpointTypeOf = (config: SelectionConfig, endpoint: string): string | undefined =>
  config.endpointsConfig?.[endpoint]?.type;

const firstModel = (config: SelectionConfig, endpoint: string): string | undefined =>
  (config.modelsConfig[endpoint] ?? [])[0];

/** Whether raw model selection is offered at all (`interface.modelSelect`, default true). */
export const modelSelectEnabled = (startupConfig: TStartupConfig): boolean =>
  startupConfig.interface?.modelSelect !== false;

/** The spec list the client may offer; empty when no modelSpecs are configured. */
export const specList = (startupConfig: TStartupConfig): TModelSpec[] =>
  startupConfig.modelSpecs?.list ?? [];

/** `enforce: true` → only specs are valid; the server hard-rejects raw endpoint/model. */
export const specsEnforced = (startupConfig: TStartupConfig): boolean =>
  startupConfig.modelSpecs?.enforce === true;

const specsPrioritized = (startupConfig: TStartupConfig): boolean =>
  startupConfig.modelSpecs?.prioritize !== false;

const findSpec = (startupConfig: TStartupConfig, name?: string): TModelSpec | undefined =>
  name == null ? undefined : specList(startupConfig).find((spec) => spec.name === name);

const hasModelSelection = (state?: ProfileState): boolean =>
  Boolean(state && (state.spec || state.agentId || state.model || state.endpoint));

/**
 * Whether the user's own last selection should win over a soft-default spec:
 * raw model selection is on and at least one non-agents/assistants endpoint is
 * offerable (`hasEphemeralModelOptions`, SPA `endpoints.ts:182-213`).
 */
const hasEphemeralModelOptions = (inputs: SelectionInputs): boolean => {
  if (!modelSelectEnabled(inputs.startupConfig)) {
    return false;
  }
  const added = inputs.startupConfig.modelSpecs?.addedEndpoints ?? [];
  const nonAgentAdded =
    added.length === 0 || added.some((e) => !isAgentsEndpoint(e) && !isAssistantsEndpoint(e));
  if (!nonAgentAdded) {
    return false;
  }
  return mapEndpoints(inputs.endpointsConfig).some(
    (endpoint) => !isAgentsEndpoint(endpoint) && !isAssistantsEndpoint(endpoint),
  );
};

interface SpecResult {
  default?: TModelSpec;
  last?: TModelSpec;
  softDefault?: TModelSpec;
}

/** Reimplements the SPA's `getDefaultModelSpec` (`client/src/utils/endpoints.ts:359-410`). */
const getDefaultModelSpec = (inputs: SelectionInputs): SpecResult | undefined => {
  const list = specList(inputs.startupConfig);
  if (list.length === 0) {
    return undefined;
  }

  const hardDefault = list.find((spec) => spec.default);
  if (hardDefault) {
    return { default: hardDefault };
  }

  const lastSpec = findSpec(inputs.startupConfig, inputs.state?.spec);
  const softDefault = list.find((spec) => spec.softDefault);

  if (lastSpec && lastSpec !== softDefault) {
    return { last: lastSpec };
  }

  if (softDefault) {
    if (lastSpec === softDefault) {
      return { softDefault };
    }
    if (hasModelSelection(inputs.state) && hasEphemeralModelOptions(inputs)) {
      return undefined;
    }
    return { softDefault };
  }

  if (specsPrioritized(inputs.startupConfig) || !modelSelectEnabled(inputs.startupConfig)) {
    return { default: list[0] };
  }

  return undefined;
};

const resolveDefaultSpec = (inputs: SelectionInputs): TModelSpec | undefined => {
  const result = getDefaultModelSpec(inputs);
  if (!result) {
    return undefined;
  }
  const chosen = result.default ?? result.last ?? result.softDefault;
  if (!chosen) {
    return undefined;
  }
  const shouldApply =
    result.softDefault != null
      ? !hasModelSelection(inputs.state)
      : specsPrioritized(inputs.startupConfig) ||
        !modelSelectEnabled(inputs.startupConfig) ||
        result.last != null;
  return shouldApply ? chosen : undefined;
};

/** Builds the selection carried by a chosen model spec (SPA `getModelSpecPreset`). */
export const selectionFromSpec = (config: SelectionConfig, spec: TModelSpec): Selection => {
  const preset = spec.preset ?? {};
  const endpoint = preset.endpoint ?? EModelEndpoint.openAI;
  if (isAgentsEndpoint(endpoint)) {
    return {
      endpoint,
      endpointType: endpointTypeOf(config, endpoint),
      agentId: preset.agent_id ?? undefined,
      model: undefined,
      spec: spec.name,
    };
  }
  return {
    endpoint,
    endpointType: endpointTypeOf(config, endpoint),
    model: preset.model ?? firstModel(config, endpoint),
    agentId: undefined,
    spec: spec.name,
  };
};

/** Applies a preset to a new conversation. A preset always clears any active spec (§4). */
export const selectionFromPreset = (config: SelectionConfig, preset: TPreset): Selection => {
  const endpoint = preset.endpoint ?? EModelEndpoint.openAI;
  if (isAgentsEndpoint(endpoint)) {
    return {
      endpoint,
      endpointType: endpointTypeOf(config, endpoint),
      agentId: preset.agent_id ?? undefined,
      model: undefined,
      spec: undefined,
    };
  }
  return {
    endpoint,
    endpointType: endpointTypeOf(config, endpoint),
    model: preset.model ?? firstModel(config, endpoint),
    agentId: undefined,
    spec: undefined,
  };
};

/** Switches to an endpoint, resolving its default model and clearing spec/agent. */
export const selectionForEndpoint = (config: SelectionConfig, endpoint: string): Selection => {
  if (isAgentsEndpoint(endpoint)) {
    return { endpoint, endpointType: endpointTypeOf(config, endpoint), model: undefined };
  }
  return {
    endpoint,
    endpointType: endpointTypeOf(config, endpoint),
    model: firstModel(config, endpoint),
  };
};

/** Selecting a raw model clears any active spec but keeps the endpoint. */
export const selectionForModel = (
  config: SelectionConfig,
  endpoint: string,
  model: string,
): Selection => ({
  endpoint,
  endpointType: endpointTypeOf(config, endpoint),
  model,
});

/** Selecting a saved agent moves to the agents endpoint and clears model + spec. */
export const selectionForAgent = (config: SelectionConfig, agentId: string): Selection => {
  const endpoint = EModelEndpoint.agents;
  return { endpoint, endpointType: endpointTypeOf(config, endpoint), agentId, model: undefined };
};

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
 * New-conversation default: hard-default spec → last-used spec → soft-default
 * (yielding to the user's own selection) → last-used endpoint/model → first
 * offerable endpoint and its first model. An explicit `--endpoint`/`--model`
 * override skips spec resolution so the flags always win.
 */
export const resolveDefaultSelection = (inputs: SelectionInputs): Selection => {
  const hasOverride = Boolean(inputs.override?.endpoint || inputs.override?.model);
  if (!hasOverride) {
    const spec = resolveDefaultSpec(inputs);
    if (spec) {
      return selectionFromSpec(inputs, spec);
    }
  }

  const endpoint = resolveEndpoint(inputs);
  const endpointType = inputs.endpointsConfig?.[endpoint]?.type;
  const model = resolveModel(inputs, endpoint);
  const agentId = isAgentsEndpoint(endpoint) ? inputs.state?.agentId : undefined;
  return { endpoint, endpointType, model, agentId, spec: undefined };
};
