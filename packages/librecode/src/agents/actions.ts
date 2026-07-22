import {
  AuthTypeEnum,
  openapiToFunction,
  extractDomainFromUrl,
  AuthorizationTypeEnum,
  TokenExchangeMethodEnum,
  validateAndParseOpenAPISpec,
} from 'librechat-data-provider';

import type { Agent, Action, FunctionTool, ActionMetadata } from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

/** A parsed OpenAPI spec ready to bind as an agent action. */
export interface ParsedActionSpec {
  functions: FunctionTool[];
  operationIds: string[];
  domain: string;
  serverUrl: string;
  rawSpec: string;
}

/**
 * Validates + parses an OpenAPI spec (JSON or YAML) into the `functions` array
 * and `domain` the actions endpoint expects — reusing the exact data-provider
 * helpers the SPA uses (`validateAndParseOpenAPISpec` + `openapiToFunction`),
 * both Node-safe. `domain` is `${protocol}//${hostname}` of the spec's first
 * server URL, which the server SSRF-checks against the spec on submit.
 */
export const parseActionSpec = (rawSpec: string): ParsedActionSpec => {
  const validation = validateAndParseOpenAPISpec(rawSpec);
  if (!validation.status || !validation.spec) {
    throw new Error(validation.message || 'Invalid OpenAPI spec');
  }
  const { functionSignatures } = openapiToFunction(validation.spec, true);
  if (functionSignatures.length === 0) {
    throw new Error('The spec defines no operations to expose as functions.');
  }
  const serverUrl = validation.spec.servers?.[0]?.url ?? validation.serverUrl ?? '';
  if (!serverUrl) {
    throw new Error('The spec has no server URL to derive the action domain from.');
  }
  const functions = functionSignatures.map((signature) => signature.toObjectTool());
  return {
    functions,
    operationIds: functions.map((fn) => fn.function?.name ?? '').filter((name) => name !== ''),
    domain: extractDomainFromUrl(serverUrl),
    serverUrl,
    rawSpec,
  };
};

export type ActionAuthConfig =
  | { type: AuthTypeEnum.None }
  | {
      type: AuthTypeEnum.ServiceHttp;
      apiKey: string;
      authorizationType: AuthorizationTypeEnum;
      customAuthHeader?: string;
    }
  | {
      type: AuthTypeEnum.OAuth;
      clientId: string;
      clientSecret: string;
      authorizationUrl: string;
      clientUrl: string;
      scope: string;
      tokenExchangeMethod: TokenExchangeMethodEnum;
    };

/** Assembles the `metadata` object POSTed to the actions endpoint from parsed spec + auth. */
export const buildActionMetadata = (
  parsed: ParsedActionSpec,
  auth: ActionAuthConfig,
  privacyPolicyUrl?: string,
): ActionMetadata => {
  const base: ActionMetadata = {
    raw_spec: parsed.rawSpec,
    domain: parsed.domain,
  };
  if (privacyPolicyUrl) {
    base.privacy_policy_url = privacyPolicyUrl;
  }
  if (auth.type === AuthTypeEnum.None) {
    return { ...base, auth: { type: AuthTypeEnum.None } };
  }
  if (auth.type === AuthTypeEnum.ServiceHttp) {
    return {
      ...base,
      api_key: auth.apiKey,
      auth: {
        type: AuthTypeEnum.ServiceHttp,
        authorization_type: auth.authorizationType,
        custom_auth_header: auth.customAuthHeader,
      },
    };
  }
  return {
    ...base,
    oauth_client_id: auth.clientId,
    oauth_client_secret: auth.clientSecret,
    auth: {
      type: AuthTypeEnum.OAuth,
      authorization_url: auth.authorizationUrl,
      client_url: auth.clientUrl,
      scope: auth.scope,
      token_exchange_method: auth.tokenExchangeMethod,
    },
  };
};

export interface CreateActionBody {
  action_id?: string;
  functions: FunctionTool[];
  metadata: ActionMetadata;
}

/** `POST /api/agents/actions/:agent_id` → `[updatedAgent, updatedAction]` tuple. */
export const createAction = (
  client: HttpClient,
  agentId: string,
  body: CreateActionBody,
): Promise<[Agent, Action]> =>
  client.post<[Agent, Action], CreateActionBody>(routes.agentActionsForAgent(agentId), body);

/** All actions across your EDIT-able agents; caller filters by `agent_id`. */
export const listActions = (client: HttpClient): Promise<Action[]> =>
  client.get<Action[]>(routes.agentActions);

export const deleteAction = (
  client: HttpClient,
  agentId: string,
  actionId: string,
): Promise<{ message: string }> =>
  client.del<{ message: string }>(routes.agentActionById(agentId, actionId));
