import type { SlashCommand } from '@earendil-works/pi-tui';

/** The surface a slash command drives. M2b pickers extend this (endpoint/model/agent). */
export interface CommandContext {
  stop(): void;
  newConversation(): void;
  toggleTemporary(): void;
  toggleReasoning(): void;
  quit(): void;
  notice(message: string): void;
  help(): void;
}

export interface Command {
  name: string;
  description: string;
  argumentHint?: string;
  run(ctx: CommandContext, args: string): void;
}

/**
 * The M2-part-1 command set. M2b registers pickers (`/model`, `/agent`,
 * `/preset`, `/resume`) and `/retry` / `/edit` / `/continue` by pushing onto the
 * returned map; supply `getArgumentCompletions` on their `SlashCommand` entries.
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
