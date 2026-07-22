import type { Profile } from '../config/store.js';

import {
  getProfile,
  loadConfig,
  removeProfile,
  saveConfig,
  setDefaultProfile,
  upsertProfile,
} from '../config/store.js';
import { DEFAULT_BASE_URL } from '../config/env.js';

export interface ProfileAddOptions {
  baseURL?: string;
}

const out = (text: string): void => {
  process.stdout.write(`${text}\n`);
};

export const profileAdd = (name: string, options: ProfileAddOptions): void => {
  if (!name) {
    throw new Error('Usage: librecode profile add <name> [--base-url <url>]');
  }
  const config = loadConfig();
  if (getProfile(config, name)) {
    throw new Error(`Profile "${name}" already exists.`);
  }
  const profile: Profile = { name, baseURL: options.baseURL ?? DEFAULT_BASE_URL };
  saveConfig(upsertProfile(config, profile));
  out(`Added profile "${name}" -> ${profile.baseURL}`);
  out(`Run: librecode auth login --profile ${name}`);
};

export const profileList = (): void => {
  const config = loadConfig();
  if (config.profiles.length === 0) {
    out('No profiles configured. Run: librecode auth login');
    return;
  }
  out(`${config.profiles.length} profile(s):`);
  for (const profile of config.profiles) {
    const marker = config.defaultProfile === profile.name ? '*' : ' ';
    const auth = profile.pat ? 'authenticated' : 'no token';
    const user = profile.user ? ` ${profile.user.email}` : '';
    out(`  ${marker} ${profile.name}  ${profile.baseURL}  [${auth}]${user}`);
  }
};

export const profileUse = (name: string): void => {
  if (!name) {
    throw new Error('Usage: librecode profile use <name>');
  }
  const config = loadConfig();
  if (!getProfile(config, name)) {
    throw new Error(`Profile "${name}" not found.`);
  }
  saveConfig(setDefaultProfile(config, name));
  out(`Default profile set to "${name}".`);
};

export const profileRemove = (name: string): void => {
  if (!name) {
    throw new Error('Usage: librecode profile remove <name>');
  }
  const config = loadConfig();
  if (!getProfile(config, name)) {
    throw new Error(`Profile "${name}" not found.`);
  }
  const next = removeProfile(config, name);
  saveConfig(next);
  out(`Removed profile "${name}".`);
  if (next.defaultProfile) {
    out(`Default profile is now "${next.defaultProfile}".`);
  }
};
