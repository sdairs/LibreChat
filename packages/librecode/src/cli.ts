#!/usr/bin/env node
import type { CliArgs } from './args.js';

import {
  authLogin,
  authLogout,
  authStatus,
  authTokensList,
  authTokensRevoke,
} from './commands/auth.js';
import { profileAdd, profileList, profileRemove, profileUse } from './commands/profile.js';
import { parseArgs, stringFlag } from './args.js';

const HELP = [
  'librecode — LibreChat in the terminal',
  '',
  'Usage: librecode <command> [options]',
  '',
  'Auth:',
  '  auth login [--profile <name>] [--base-url <url>]   log in and mint a token',
  '  auth status                                        show the active identity',
  '  auth logout                                        revoke + forget the token',
  '  auth tokens                                        list personal access tokens',
  '  auth tokens revoke <id>                            revoke a token by id',
  '',
  'Profiles:',
  '  profile add <name> [--base-url <url>]              add a backend profile',
  '  profile list                                       list profiles',
  '  profile use <name>                                 set the default profile',
  '  profile remove <name>                              remove a profile',
  '',
  'Global:',
  '  --profile <name>                                   select a profile for a command',
  '',
  'The interactive chat TUI arrives in M2 (see plans/librecode.md).',
].join('\n');

const runAuth = async (args: CliArgs, profileName?: string): Promise<void> => {
  const [, sub, id] = args.positionals;
  if (sub === 'login') {
    await authLogin({ profileName, baseURL: stringFlag(args, 'base-url') });
    return;
  }
  if (sub === 'status') {
    await authStatus({ profileName });
    return;
  }
  if (sub === 'logout') {
    await authLogout({ profileName });
    return;
  }
  if (sub === 'tokens') {
    if (id === 'revoke') {
      await authTokensRevoke(args.positionals[3] ?? '', { profileName });
      return;
    }
    await authTokensList({ profileName });
    return;
  }
  process.stdout.write(`${HELP}\n`);
  process.exitCode = 1;
};

const runProfile = (args: CliArgs): void => {
  const [, sub, name] = args.positionals;
  if (sub === 'add') {
    profileAdd(name ?? '', { baseURL: stringFlag(args, 'base-url') });
    return;
  }
  if (sub === 'list') {
    profileList();
    return;
  }
  if (sub === 'use') {
    profileUse(name ?? '');
    return;
  }
  if (sub === 'remove') {
    profileRemove(name ?? '');
    return;
  }
  process.stdout.write(`${HELP}\n`);
  process.exitCode = 1;
};

const main = async (): Promise<void> => {
  const args = parseArgs(process.argv.slice(2));
  const profileName = stringFlag(args, 'profile');
  const command = args.positionals[0];

  if (command === 'auth') {
    await runAuth(args, profileName);
    return;
  }
  if (command === 'profile') {
    runProfile(args);
    return;
  }
  process.stdout.write(`${HELP}\n`);
};

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`librecode: ${message}\n`);
  process.exitCode = 1;
});
