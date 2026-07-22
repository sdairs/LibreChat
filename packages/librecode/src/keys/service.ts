import { isAgentsEndpoint } from 'librechat-data-provider';

import type { TUpdateUserKeyRequest } from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

/** Keys for any azure-configured endpoint are stored under this fixed name (SPA parity). */
export const AZURE_KEY_NAME = 'azureOpenAI';

/** One hour, in milliseconds — the synthetic expiry the agents endpoint always sends. */
const AGENTS_KEY_TTL_MS = 60 * 60 * 1000;

export type UserKeyStatus =
  | { state: 'absent' }
  | { state: 'never' }
  | { state: 'valid'; expiresAt: string }
  | { state: 'expired'; expiresAt: string };

interface RawKeyResponse {
  expiresAt: string | null;
}

/**
 * Resolves the tri-state key status for an endpoint: `absent` (no key stored),
 * `never` (stored without expiry), `valid`/`expired` (stored with an ISO expiry).
 */
export const checkUserKey = async (client: HttpClient, name: string): Promise<UserKeyStatus> => {
  const response = await client.get<RawKeyResponse>(routes.keyQuery(name));
  const expiresAt = response?.expiresAt ?? null;
  if (expiresAt === null) {
    return { state: 'absent' };
  }
  if (expiresAt === 'never') {
    return { state: 'never' };
  }
  const time = new Date(expiresAt).getTime();
  if (Number.isNaN(time)) {
    return { state: 'never' };
  }
  return time <= Date.now() ? { state: 'expired', expiresAt } : { state: 'valid', expiresAt };
};

export const needsKeyPrompt = (status: UserKeyStatus): boolean =>
  status.state === 'absent' || status.state === 'expired';

/** `PUT /api/keys` — the value is encrypted at rest; `expiresAt: ''` means never. */
export const putUserKey = (client: HttpClient, request: TUpdateUserKeyRequest): Promise<void> =>
  client.put<void, TUpdateUserKeyRequest>(routes.keys, request);

export const deleteUserKey = (client: HttpClient, name: string): Promise<void> =>
  client.del<void>(routes.keyByName(name));

/**
 * The `key` field sent on the chat payload: never the secret, always the expiry
 * string (`'never'` included). The agents endpoint sends a synthetic `now + 1h`.
 */
export const chatKeyValue = (endpoint: string, status: UserKeyStatus): string => {
  if (isAgentsEndpoint(endpoint)) {
    return new Date(Date.now() + AGENTS_KEY_TTL_MS).toISOString();
  }
  if (status.state === 'valid' || status.state === 'expired') {
    return status.expiresAt;
  }
  return 'never';
};

/** Converts an epoch-ms expiry (or `null` for never) to the `PUT` request's `expiresAt`. */
export const toExpiresAt = (expiryMs: number | null): string =>
  expiryMs === null ? '' : new Date(expiryMs).toISOString();
