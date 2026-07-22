import { hostname } from 'node:os';

import type { LoginResult } from '../auth/login.js';
import type { Config, Profile } from '../config/store.js';

import {
  getActiveProfile,
  getProfile,
  loadConfig,
  saveConfig,
  setProfileToken,
  upsertProfile,
} from '../config/store.js';
import { requestLogin, verifyTwoFactorTemp } from '../auth/login.js';
import { listPats, mintPat, revokeCurrentPat, revokePat } from '../auth/pat.js';
import { createHttpClient, httpStatus } from '../http/client.js';
import { DEFAULT_BASE_URL } from '../config/env.js';
import { getCurrentUser, getBalance } from '../user/service.js';
import { createPrompter } from '../prompt.js';

export interface AuthLoginOptions {
  profileName?: string;
  baseURL?: string;
}

const out = (text: string): void => {
  process.stdout.write(`${text}\n`);
};

const keyPrefixOf = (token: string): string => token.slice(0, 12);

const isRevoked = (status: number | undefined): boolean =>
  status === 401 || status === 403 || status === 404;

interface Credentials {
  baseURL: string;
  email: string;
  password: string;
  twoFactorCode?: string;
}

const nonInteractiveCredentials = (defaultBaseURL: string): Credentials | null => {
  const email = process.env.LIBRECODE_EMAIL?.trim();
  const password = process.env.LIBRECODE_PASSWORD;
  if (!email || !password) {
    return null;
  }
  return {
    baseURL: process.env.LIBRECODE_BASE_URL?.trim() || defaultBaseURL,
    email,
    password,
    twoFactorCode: process.env.LIBRECODE_2FA_CODE?.trim() || undefined,
  };
};

const interactiveCredentials = async (
  defaultBaseURL: string,
  defaultEmail?: string,
): Promise<Credentials> => {
  const prompter = createPrompter();
  try {
    const baseURL = await prompter.text('Base URL', defaultBaseURL);
    const email = await prompter.text('Email', defaultEmail);
    const password = await prompter.hidden('Password');
    return { baseURL, email, password };
  } finally {
    prompter.close();
  }
};

const promptTwoFactor = async (): Promise<string> => {
  const prompter = createPrompter();
  try {
    return await prompter.text('Two-factor code');
  } finally {
    prompter.close();
  }
};

const authenticate = async (
  credentials: Credentials,
  interactive: boolean,
): Promise<LoginResult> => {
  const client = createHttpClient(credentials.baseURL);
  const response = await requestLogin(client, {
    email: credentials.email,
    password: credentials.password,
  });

  if (!response.twoFAPending) {
    if (!response.token || !response.user) {
      throw new Error('Login response did not include an access token.');
    }
    client.setToken(response.token);
    return { token: response.token, user: response.user };
  }

  if (!response.tempToken) {
    throw new Error('Server signalled 2FA but returned no temp token.');
  }
  const code = credentials.twoFactorCode ?? (interactive ? await promptTwoFactor() : undefined);
  if (!code) {
    throw new Error('Two-factor code required (set LIBRECODE_2FA_CODE for non-interactive runs).');
  }
  return verifyTwoFactorTemp(client, { tempToken: response.tempToken, token: code });
};

export const authLogin = async (options: AuthLoginOptions): Promise<void> => {
  const config = loadConfig();
  const profileName = options.profileName ?? config.defaultProfile ?? 'default';
  const existing = getProfile(config, profileName);
  const defaultBaseURL =
    options.baseURL ??
    existing?.baseURL ??
    process.env.LIBRECODE_BASE_URL?.trim() ??
    DEFAULT_BASE_URL;

  const scripted = nonInteractiveCredentials(defaultBaseURL);
  const credentials = scripted ?? (await interactiveCredentials(defaultBaseURL));
  if (!credentials.email || !credentials.password) {
    throw new Error('Email and password are required.');
  }

  const { token, user } = await authenticate(credentials, scripted === null);

  const client = createHttpClient(credentials.baseURL);
  client.setToken(token);
  const pat = await mintPat(client, { name: `librecode @ ${hostname()}` });

  await revokeSupersededPat(existing);

  const profile: Profile = {
    name: profileName,
    baseURL: credentials.baseURL,
    pat: pat.token,
    user: { id: user.id, email: user.email },
    state: existing?.state,
  };
  saveConfig(upsertProfile(config, profile));

  out(`Logged in as ${user.email} (${user.id})`);
  out(`Profile "${profileName}" -> ${credentials.baseURL}`);
  out(`Minted PAT "${pat.name}" (keyPrefix ${pat.keyPrefix})`);
};

/**
 * Best-effort revoke of the PAT the profile held before this login, so a
 * re-login never orphans a live token server-side. Uses the old PAT itself
 * against `DELETE /pat/current` (still PAT-usable); failures are swallowed
 * because the fresh token is already minted and must not be lost.
 */
const revokeSupersededPat = async (previous?: Profile): Promise<void> => {
  if (!previous?.pat) {
    return;
  }
  try {
    const oldClient = createHttpClient(previous.baseURL);
    oldClient.setToken(previous.pat);
    await revokeCurrentPat(oldClient);
    out(`Revoked previous PAT (keyPrefix ${keyPrefixOf(previous.pat)}).`);
  } catch {
    /* the previous token may already be expired/invalid — nothing to clean up */
  }
};

export interface AuthCommandOptions {
  profileName?: string;
}

type AuthenticatedProfile = Profile & { pat: string };

const resolveProfileFor = (config: Config, override?: string): AuthenticatedProfile => {
  const profile = getActiveProfile(config, override);
  if (!profile) {
    throw new Error('No profile configured. Run: librecode auth login');
  }
  if (!profile.pat) {
    throw new Error(`Profile "${profile.name}" has no token. Run: librecode auth login`);
  }
  return { ...profile, pat: profile.pat };
};

export const authStatus = async (options: AuthCommandOptions): Promise<void> => {
  const config = loadConfig();
  const profile = resolveProfileFor(config, options.profileName);
  const client = createHttpClient(profile.baseURL);
  client.setToken(profile.pat);

  out(`Profile: ${profile.name}${config.defaultProfile === profile.name ? ' (default)' : ''}`);
  out(`Base URL: ${profile.baseURL}`);
  out(`Token keyPrefix: ${keyPrefixOf(profile.pat)}`);

  try {
    const user = await getCurrentUser(client);
    out(`Authenticated: yes`);
    out(`User: ${user.email} (${user.id})`);
    await printBalance(client);
  } catch (error) {
    const status = httpStatus(error);
    out(`Authenticated: no${status ? ` (HTTP ${status})` : ''}`);
  }
};

const printBalance = async (client: ReturnType<typeof createHttpClient>): Promise<void> => {
  try {
    const result = await getBalance(client);
    if (result.status !== 'ok') {
      return;
    }
    const { balance } = result;
    const refill = balance.autoRefillEnabled
      ? `, auto-refill ${balance.refillAmount ?? 0} every ${balance.refillIntervalValue ?? 0} ${balance.refillIntervalUnit ?? ''}`.trimEnd()
      : '';
    out(`Balance: ${balance.tokenCredits.toLocaleString()} token credits${refill}`);
  } catch {
    /* balance is best-effort in status output */
  }
};

export const authLogout = async (options: AuthCommandOptions): Promise<void> => {
  const config = loadConfig();
  const profile = resolveProfileFor(config, options.profileName);
  const client = createHttpClient(profile.baseURL);
  client.setToken(profile.pat);

  try {
    await revokeCurrentPat(client);
    out(`Revoked server-side token for profile "${profile.name}".`);
  } catch (error) {
    if (!isRevoked(httpStatus(error))) {
      throw error;
    }
    out(`Server token already invalid; clearing local token.`);
  }

  saveConfig(setProfileToken(config, profile.name, undefined));
  out(`Removed local token from profile "${profile.name}".`);
};

const formatDate = (value?: string): string => (value ? value : '-');

/**
 * Token management (list, revoke-by-id) is session-only server-side, so a PAT
 * bearer is rejected. Mint a short-lived JWT with a fresh password login
 * (scripted via env, else interactive with the profile's email pre-filled) and
 * run the management call under it. The JWT is never persisted.
 */
const managementClient = async (
  profile: AuthenticatedProfile,
): Promise<ReturnType<typeof createHttpClient>> => {
  const scripted = nonInteractiveCredentials(profile.baseURL);
  const credentials =
    scripted ?? (await interactiveCredentials(profile.baseURL, profile.user?.email));
  out('Token management requires re-authentication (session-only endpoint).');
  const { token } = await authenticate(credentials, scripted === null);
  const client = createHttpClient(profile.baseURL);
  client.setToken(token);
  return client;
};

export const authTokensList = async (options: AuthCommandOptions): Promise<void> => {
  const config = loadConfig();
  const profile = resolveProfileFor(config, options.profileName);
  const client = await managementClient(profile);

  const tokens = await listPats(client);
  out(`${tokens.length} token(s) for profile "${profile.name}":`);
  for (const token of tokens) {
    out(
      `  ${token.id}  ${token.keyPrefix}  ${token.name}  ` +
        `created=${formatDate(token.createdAt)} lastUsed=${formatDate(token.lastUsedAt)} ` +
        `expires=${formatDate(token.expiresAt)}`,
    );
  }
};

export const authTokensRevoke = async (id: string, options: AuthCommandOptions): Promise<void> => {
  if (!id) {
    throw new Error('Usage: librecode auth tokens revoke <id>');
  }
  const config = loadConfig();
  const profile = resolveProfileFor(config, options.profileName);
  const client = await managementClient(profile);

  await revokePat(client, id);
  out(`Revoked token ${id}.`);
};
