import type { SlashCommand, AutocompleteItem } from '@earendil-works/pi-tui';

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
  showResumePicker(): void;
  preset(args: string): void;
  retry(): void;
  edit(): void;
  continueGeneration(): void;
  showToolsPicker(): void;
  showMcpMenu(): void;
  steer(args: string): void;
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
      description: 'Resume a saved conversation (picker)',
      run: (ctx) => ctx.showResumePicker(),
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
