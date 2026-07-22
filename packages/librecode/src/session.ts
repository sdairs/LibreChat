import type { HttpClient } from './http/client.js';
import type { ProfileUser } from './config/store.js';

import { getActiveProfile, getProfile, loadConfig } from './config/store.js';
import { createHttpClient } from './http/client.js';
import { resolveEnv } from './config/env.js';
import { passwordLogin } from './auth/login.js';

export interface Session {
  profileName: string | null;
  baseURL: string;
  token: string;
  client: HttpClient;
  user?: ProfileUser;
}

export interface ResolveSessionOptions {
  profileName?: string;
}

const fromToken = (
  profileName: string | null,
  baseURL: string,
  token: string,
  user?: ProfileUser,
): Session => {
  const client = createHttpClient(baseURL);
  client.setToken(token);
  return { profileName, baseURL, token, client, user };
};

/**
 * Resolves the client + bearer for a command. A stored profile PAT is preferred;
 * when no profile is authenticated the env-credential fallback logs in with a
 * password so scripts (and `npm run proof`) keep working without a profile.
 */
export const resolveSession = async (options: ResolveSessionOptions = {}): Promise<Session> => {
  const config = loadConfig();

  if (options.profileName) {
    const profile = getProfile(config, options.profileName);
    if (!profile) {
      throw new Error(`Profile "${options.profileName}" not found. Run: librecode profile list`);
    }
    if (!profile.pat) {
      throw new Error(
        `Profile "${options.profileName}" has no token. Run: librecode auth login --profile ${options.profileName}`,
      );
    }
    return fromToken(profile.name, profile.baseURL, profile.pat, profile.user);
  }

  const active = getActiveProfile(config);
  if (active?.pat) {
    return fromToken(active.name, active.baseURL, active.pat, active.user);
  }

  const env = resolveEnv();
  const client = createHttpClient(env.baseURL);
  const { token, user } = await passwordLogin(client, {
    email: env.email,
    password: env.password,
  });
  return {
    profileName: null,
    baseURL: env.baseURL,
    token,
    client,
    user: { id: user.id, email: user.email },
  };
};
