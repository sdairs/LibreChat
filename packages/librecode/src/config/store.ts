import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

export interface ProfileUser {
  id: string;
  email: string;
}

/**
 * Per-profile local state — the CLI analog of the web client's localStorage.
 * Holds the last-used new-conversation defaults. Populated in M2.
 */
export interface ProfileState {
  endpoint?: string;
  model?: string;
  agentId?: string;
  spec?: string;
}

export interface Profile {
  name: string;
  baseURL: string;
  pat?: string;
  user?: ProfileUser;
  state?: ProfileState;
}

export interface Config {
  version: number;
  defaultProfile?: string;
  profiles: Profile[];
}

const CONFIG_VERSION = 1;
const CONFIG_FILE = 'config.json';
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export const configDir = (): string => {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg ? xdg : join(homedir(), '.config');
  return join(base, 'librecode');
};

export const configPath = (): string => join(configDir(), CONFIG_FILE);

const emptyConfig = (): Config => ({ version: CONFIG_VERSION, profiles: [] });

export const loadConfig = (): Config => {
  const path = configPath();
  if (!existsSync(path)) {
    return emptyConfig();
  }
  const raw = readFileSync(path, 'utf8');
  const parsed = JSON.parse(raw) as Config;
  return {
    version: parsed.version ?? CONFIG_VERSION,
    defaultProfile: parsed.defaultProfile,
    profiles: Array.isArray(parsed.profiles) ? parsed.profiles : [],
  };
};

export const saveConfig = (config: Config): void => {
  const dir = configDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  }
  const serialized = `${JSON.stringify(config, null, 2)}\n`;
  writeFileSync(configPath(), serialized, { mode: FILE_MODE });
};

export const getProfile = (config: Config, name: string): Profile | undefined =>
  config.profiles.find((profile) => profile.name === name);

export const getActiveProfile = (config: Config, override?: string): Profile | undefined => {
  if (override) {
    return getProfile(config, override);
  }
  if (config.defaultProfile) {
    return getProfile(config, config.defaultProfile);
  }
  return config.profiles[0];
};

export const upsertProfile = (config: Config, profile: Profile): Config => {
  const others = config.profiles.filter((existing) => existing.name !== profile.name);
  const defaultProfile = config.defaultProfile ?? profile.name;
  return { ...config, defaultProfile, profiles: [...others, profile] };
};

export const removeProfile = (config: Config, name: string): Config => {
  const profiles = config.profiles.filter((profile) => profile.name !== name);
  const defaultProfile = config.defaultProfile === name ? profiles[0]?.name : config.defaultProfile;
  return { ...config, defaultProfile, profiles };
};

export const setDefaultProfile = (config: Config, name: string): Config => ({
  ...config,
  defaultProfile: name,
});

export const setProfileToken = (config: Config, name: string, pat?: string): Config => {
  const profiles = config.profiles.map((profile) =>
    profile.name === name ? { ...profile, pat } : profile,
  );
  return { ...config, profiles };
};

export const setProfileState = (config: Config, name: string, patch: ProfileState): Config => {
  const profiles = config.profiles.map((profile) =>
    profile.name === name ? { ...profile, state: { ...profile.state, ...patch } } : profile,
  );
  return { ...config, profiles };
};
