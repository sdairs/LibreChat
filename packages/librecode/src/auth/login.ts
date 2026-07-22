import type { TLoginResponse, TLoginUser, TUser } from 'librechat-data-provider';
import type { HttpClient } from '../http/client.js';

import { routes } from '../http/routes.js';

export interface LoginResult {
  token: string;
  user: TUser;
}

export const login = async (client: HttpClient, credentials: TLoginUser): Promise<LoginResult> => {
  const response = await client.post<TLoginResponse, TLoginUser>(routes.login, credentials);

  if (response.twoFAPending) {
    throw new Error(
      'Account requires two-factor authentication; interactive 2FA is not supported in M0 (PAT auth arrives in M1).',
    );
  }

  if (!response.token || !response.user) {
    throw new Error('Login response did not include an access token.');
  }

  client.setToken(response.token);
  return { token: response.token, user: response.user };
};
