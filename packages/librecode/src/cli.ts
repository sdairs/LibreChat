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
import { importCommand, exportCommand } from './commands/transfer.js';
import { parseArgs, stringFlag } from './args.js';
import { startTui } from './tui/index.js';

const HELP = [
  'librecode — LibreChat in the terminal',
  '',
  'Usage: librecode [chat] [options]',
  '       librecode <command> [options]',
  '',
  'Chat (default):',
  '  chat [--endpoint <name>] [--model <name>] [--resume]  open the interactive chat TUI',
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
  'Conversations:',
  '  import <file.json>                                 import a conversation export',
  '  export [conversationId] [--out <path>]             export a conversation to JSON',
  '',
  'Global:',
  '  --profile <name>                                   select a profile for a command',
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
  if (command === 'import') {
    await importCommand(args.positionals[1] ?? '', { profileName });
    return;
  }
  if (command === 'export') {
    await exportCommand(args.positionals[1], { profileName, out: stringFlag(args, 'out') });
    return;
  }
  if (command === 'help' || stringFlag(args, 'help') !== undefined || args.flags.has('help')) {
    process.stdout.write(`${HELP}\n`);
    return;
  }
  if (command === undefined || command === 'chat') {
    await startTui({
      profileName,
      endpoint: stringFlag(args, 'endpoint'),
      model: stringFlag(args, 'model'),
      resume: args.flags.has('resume'),
    });
    return;
  }
  process.stdout.write(`${HELP}\n`);
  process.exitCode = 1;
};

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`librecode: ${message}\n`);
  process.exitCode = 1;
});
