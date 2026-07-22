import type {
  TUser,
  TLoginUser,
  TLoginResponse,
  TVerify2FATempRequest,
  TVerify2FATempResponse,
} from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

export interface LoginResult {
  token: string;
  user: TUser;
}

/** Raw login POST — returns either the token/user or the `twoFAPending` fork. */
export const requestLogin = (
  client: HttpClient,
  credentials: TLoginUser,
): Promise<TLoginResponse> => client.post<TLoginResponse, TLoginUser>(routes.login, credentials);

/** Completes the 2FA challenge with the temp token and sets the bearer on the client. */
export const verifyTwoFactorTemp = async (
  client: HttpClient,
  payload: TVerify2FATempRequest,
): Promise<LoginResult> => {
  const response = await client.post<TVerify2FATempResponse, TVerify2FATempRequest>(
    routes.twoFactorVerifyTemp,
    payload,
  );
  if (!response.token || !response.user) {
    throw new Error(response.message ?? 'Two-factor verification failed.');
  }
  client.setToken(response.token);
  return { token: response.token, user: response.user };
};

/**
 * Non-interactive password login; sets the bearer token on the client. Rejects
 * accounts that require 2FA (the interactive `auth login` handles that fork).
 */
export const passwordLogin = async (
  client: HttpClient,
  credentials: TLoginUser,
): Promise<LoginResult> => {
  const response = await requestLogin(client, credentials);
  if (response.twoFAPending) {
    throw new Error(
      'Account requires two-factor authentication; run `librecode auth login` interactively.',
    );
  }
  if (!response.token || !response.user) {
    throw new Error('Login response did not include an access token.');
  }
  client.setToken(response.token);
  return { token: response.token, user: response.user };
};
