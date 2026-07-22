import type { TUser, TUserFavorite } from 'librechat-data-provider';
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

/** `IBalance` minus `_id` — refill fields are absent when `autoRefillEnabled` is false. */
export interface BalanceInfo {
  user: string;
  tokenCredits: number;
  autoRefillEnabled: boolean;
  refillIntervalValue?: number;
  refillIntervalUnit?: string;
  lastRefill?: string;
  refillAmount?: number;
  tenantId?: string;
}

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
