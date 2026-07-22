export interface CliArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

/**
 * Minimal zero-dependency parser: `--flag value` and `--flag` (boolean), the
 * rest are positionals. A value that begins with `--` is treated as the next
 * flag rather than the current flag's argument.
 */
export const parseArgs = (argv: string[]): CliArgs => {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(key, next);
      i += 1;
      continue;
    }
    flags.set(key, true);
  }

  return { positionals, flags };
};

export const stringFlag = (args: CliArgs, name: string): string | undefined => {
  const value = args.flags.get(name);
  return typeof value === 'string' ? value : undefined;
};
