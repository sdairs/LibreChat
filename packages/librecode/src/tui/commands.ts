import { homedir } from 'node:os';
import { readdirSync, statSync } from 'node:fs';
import { join, dirname, basename, isAbsolute } from 'node:path';

import type { SlashCommand, AutocompleteItem } from '@earendil-works/pi-tui';

const PATH_COMPLETION_LIMIT = 20;

/** Filesystem path completions for `/attach`, resolving `~` and relative dirs. */
const completePath = (prefix: string): AutocompleteItem[] | null => {
  const expanded = prefix.startsWith('~') ? join(homedir(), prefix.slice(1)) : prefix;
  const endsWithSep = expanded.endsWith('/');
  const dir = endsWithSep ? expanded : dirname(expanded) || '.';
  const partial = endsWithSep ? '' : basename(expanded);
  const searchDir = isAbsolute(dir) ? dir : join(process.cwd(), dir);
  try {
    const entries = readdirSync(searchDir);
    const items: AutocompleteItem[] = [];
    for (const entry of entries) {
      if (partial && !entry.toLowerCase().startsWith(partial.toLowerCase())) {
        continue;
      }
      let isDir = false;
      try {
        isDir = statSync(join(searchDir, entry)).isDirectory();
      } catch {
        continue;
      }
      const base = endsWithSep ? expanded : `${dir}/`.replace(/\/+$/, '/');
      const value = `${base}${entry}${isDir ? '/' : ''}`;
      items.push({ value, label: `${entry}${isDir ? '/' : ''}` });
      if (items.length >= PATH_COMPLETION_LIMIT) {
        break;
      }
    }
    return items;
  } catch {
    return null;
  }
};

/** The surface a slash command drives. */
export interface CommandContext {
  stop(): void;
  newConversation(): void;
  toggleTemporary(): void;
  toggleReasoning(): void;
  quit(): void;
  notice(message: string): void;
  help(): void;
  showModelPicker(): void;
  setModel(name: string): void;
  showAgentPicker(query: string): void;
  showResumePicker(args?: string): void;
  preset(args: string): void;
  retry(): void;
  edit(): void;
  continueGeneration(): void;
  showToolsPicker(): void;
  showMcpMenu(): void;
  steer(args: string): void;
  rename(title: string): void;
  archive(archived: boolean): void;
  pin(pinned: boolean): void;
  delete(args: string): void;
  fork(): void;
  duplicate(): void;
  tag(): void;
  tags(): void;
  share(args: string): void;
  search(args: string): void;
  export(args: string): void;
  attach(args: string): void;
  files(): void;
  prompts(args: string): void;
  memory(args: string): void;
  agents(args: string): void;
  whoami(): void;
  balance(): void;
}

export interface Command {
  name: string;
  description: string;
  argumentHint?: string;
  run(ctx: CommandContext, args: string): void;
  getArgumentCompletions?(argumentPrefix: string): AutocompleteItem[] | null;
}

/**
 * The full M2 command set. Pickers (`/model`, `/agent`, `/preset`, `/resume`)
 * and resubmits (`/retry`, `/edit`, `/continue`) drive their flows through the
 * {@link CommandContext}. `/model <name>` sets a model directly; bare `/model`
 * opens the picker.
 */
export const buildRegistry = (): Map<string, Command> => {
  const commands: Command[] = [
    {
      name: 'stop',
      description: 'Abort the current generation',
      run: (ctx) => ctx.stop(),
    },
    {
      name: 'new',
      description: 'Start a fresh conversation',
      run: (ctx) => ctx.newConversation(),
    },
    {
      name: 'resume',
      description: 'Resume a conversation · /resume archived | tag <name> | <search>',
      argumentHint: '[archived | tag <name> | <search>]',
      run: (ctx, args) => ctx.showResumePicker(args),
    },
    {
      name: 'model',
      description: 'Pick an endpoint + model (or /model <name>)',
      argumentHint: '[name]',
      run: (ctx, args) => (args ? ctx.setModel(args) : ctx.showModelPicker()),
    },
    {
      name: 'agent',
      description: 'Pick a saved agent (picker)',
      argumentHint: '[search]',
      run: (ctx, args) => ctx.showAgentPicker(args),
    },
    {
      name: 'preset',
      description: 'Apply a preset, or /preset save <name>',
      argumentHint: '[save <name>]',
      run: (ctx, args) => ctx.preset(args),
    },
    {
      name: 'retry',
      description: 'Regenerate the last assistant response',
      run: (ctx) => ctx.retry(),
    },
    {
      name: 'edit',
      description: 'Edit and resend the last message',
      run: (ctx) => ctx.edit(),
    },
    {
      name: 'continue',
      description: 'Continue last response (unsupported by this backend)',
      run: (ctx) => ctx.continueGeneration(),
    },
    {
      name: 'tools',
      description: 'Toggle ephemeral tools for this conversation',
      run: (ctx) => ctx.showToolsPicker(),
    },
    {
      name: 'mcp',
      description: 'Manage MCP servers (tools, credentials, auth)',
      run: (ctx) => ctx.showMcpMenu(),
    },
    {
      name: 'steer',
      description: 'Steer the live run (/steer <text> · /steer cancel <id|last>)',
      argumentHint: '<text> | cancel <id|last>',
      run: (ctx, args) => ctx.steer(args),
    },
    {
      name: 'search',
      description: 'Search conversations / messages (picker → open)',
      argumentHint: '[messages] <query>',
      run: (ctx, args) => ctx.search(args),
    },
    {
      name: 'rename',
      description: 'Rename the active conversation',
      argumentHint: '<title>',
      run: (ctx, args) => ctx.rename(args),
    },
    {
      name: 'archive',
      description: 'Archive the active conversation',
      run: (ctx) => ctx.archive(true),
    },
    {
      name: 'unarchive',
      description: 'Unarchive the active conversation',
      run: (ctx) => ctx.archive(false),
    },
    {
      name: 'pin',
      description: 'Pin the active conversation',
      run: (ctx) => ctx.pin(true),
    },
    {
      name: 'unpin',
      description: 'Unpin the active conversation',
      run: (ctx) => ctx.pin(false),
    },
    {
      name: 'delete',
      description: 'Delete the active conversation (/delete all wipes every convo)',
      argumentHint: '[all]',
      run: (ctx, args) => ctx.delete(args),
    },
    {
      name: 'fork',
      description: 'Fork the active conversation (option picker)',
      run: (ctx) => ctx.fork(),
    },
    {
      name: 'duplicate',
      description: 'Duplicate the active conversation',
      run: (ctx) => ctx.duplicate(),
    },
    {
      name: 'tag',
      description: 'Apply tags to the active conversation (multi-toggle)',
      run: (ctx) => ctx.tag(),
    },
    {
      name: 'tags',
      description: 'Manage your tags (rename / delete)',
      run: (ctx) => ctx.tags(),
    },
    {
      name: 'share',
      description: 'Share links: create · /share list|revoke|refresh',
      argumentHint: '[list|revoke|refresh]',
      run: (ctx, args) => ctx.share(args),
    },
    {
      name: 'export',
      description: 'Export the active conversation to LibreChat JSON',
      argumentHint: '[path]',
      run: (ctx, args) => ctx.export(args),
    },
    {
      name: 'attach',
      description: 'Attach a file to the next message (/attach <path>; bare = manage pending)',
      argumentHint: '[path]',
      run: (ctx, args) => ctx.attach(args),
      getArgumentCompletions: (prefix) => completePath(prefix),
    },
    {
      name: 'files',
      description: 'Browse your uploaded files (download / delete)',
      run: (ctx) => ctx.files(),
    },
    {
      name: 'prompts',
      description: 'Insert from the prompt library (/prompts [search]; fills {{variables}})',
      argumentHint: '[search]',
      run: (ctx, args) => ctx.prompts(args),
    },
    {
      name: 'memory',
      description: 'Manage memories · /memory on|off toggles personalization',
      argumentHint: '[on|off]',
      run: (ctx, args) => ctx.memory(args),
    },
    {
      name: 'agents',
      description: 'Manage agents · /agents new | versions <agent> | (bare) browse & edit',
      argumentHint: '[new | versions <agent>]',
      run: (ctx, args) => ctx.agents(args),
    },
    {
      name: 'whoami',
      description: 'Show your account identity (name, email, role, favorites)',
      run: (ctx) => ctx.whoami(),
    },
    {
      name: 'balance',
      description: 'Show your token balance and auto-refill settings',
      run: (ctx) => ctx.balance(),
    },
    {
      name: 'temp',
      description: 'Toggle temporary chat for the next conversation',
      run: (ctx) => ctx.toggleTemporary(),
    },
    {
      name: 'reasoning',
      description: 'Toggle reasoning block visibility',
      run: (ctx) => ctx.toggleReasoning(),
    },
    {
      name: 'help',
      description: 'List available commands',
      run: (ctx) => ctx.help(),
    },
    {
      name: 'quit',
      description: 'Exit librecode',
      run: (ctx) => ctx.quit(),
    },
  ];

  return new Map(commands.map((command) => [command.name, command]));
};

/** Adapts the registry into pi-tui `SlashCommand` descriptors for autocomplete. */
export const toSlashCommands = (registry: Map<string, Command>): SlashCommand[] =>
  [...registry.values()].map((command) => ({
    name: command.name,
    description: command.description,
    argumentHint: command.argumentHint,
    getArgumentCompletions: command.getArgumentCompletions?.bind(command),
  }));

export interface ParsedCommand {
  name: string;
  args: string;
}

/** Splits a submitted `/name args…` line; returns null when it isn't a command. */
export const parseCommand = (text: string): ParsedCommand | null => {
  if (!text.startsWith('/')) {
    return null;
  }
  const trimmed = text.slice(1);
  const spaceIndex = trimmed.indexOf(' ');
  if (spaceIndex === -1) {
    return { name: trimmed, args: '' };
  }
  return { name: trimmed.slice(0, spaceIndex), args: trimmed.slice(spaceIndex + 1).trim() };
};
