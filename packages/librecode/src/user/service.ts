import type { TUser, TUserFavorite, TBalanceResponse } from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';
import { httpStatus } from '../http/client.js';

/**
 * `GET /api/user` embeds `favorites` and `skillStates` (not on the base `TUser`
 * type), so a read-only account view needs no extra settings calls.
 */
export type AccountUser = TUser & {
  favorites?: TUserFavorite[];
  skillStates?: Record<string, boolean>;
};

export const getCurrentUser = (client: HttpClient): Promise<AccountUser> =>
  client.get<AccountUser>(routes.user);

/**
 * `GET /api/balance` — the shared `TBalanceResponse` (token credits + refill
 * settings) plus the persisted `user`/`tenantId` fields the API row carries.
 * Refill fields are absent when `autoRefillEnabled` is false.
 */
export type BalanceInfo = TBalanceResponse & {
  user?: string;
  tenantId?: string;
};

/** `GET /api/balance`: 204 → disabled, 404 → no record, else the balance. */
export type BalanceResult =
  | { status: 'disabled' }
  | { status: 'none' }
  | { status: 'ok'; balance: BalanceInfo };

export const getBalance = async (client: HttpClient): Promise<BalanceResult> => {
  try {
    const data = await client.get<BalanceInfo | string>(routes.balance);
    if (!data || typeof data !== 'object') {
      return { status: 'disabled' };
    }
    return { status: 'ok', balance: data };
  } catch (error) {
    if (httpStatus(error) === 404) {
      return { status: 'none' };
    }
    throw error;
  }
};
