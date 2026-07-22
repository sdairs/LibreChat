export interface Prompter {
  text(question: string, defaultValue?: string): Promise<string>;
  hidden(question: string): Promise<string>;
  close(): void;
}

const CTRL_C = '';
const BACKSPACE_KEYS = new Set(['', '\b']);

/**
 * Reads a single line from stdin. On a TTY it enables raw mode so it can mask
 * (or echo) keystrokes and handle backspace/Ctrl-C; on a pipe it parses chunks
 * and unshifts any bytes past the newline so the next prompt reads cleanly.
 */
const readLine = (echo: boolean): Promise<string> =>
  new Promise((resolve) => {
    const stdin = process.stdin;
    const isTty = stdin.isTTY === true;
    const previousRaw = isTty ? stdin.isRaw : false;
    let value = '';

    const finish = (rest: string): void => {
      stdin.removeListener('data', onData);
      if (isTty) {
        stdin.setRawMode(previousRaw);
      }
      stdin.pause();
      if (rest.length > 0) {
        stdin.unshift(Buffer.from(rest, 'utf8'));
      }
      process.stdout.write('\n');
      resolve(value);
    };

    const onData = (chunk: Buffer | string): void => {
      const data = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (let i = 0; i < data.length; i += 1) {
        const char = data[i];
        if (char === '\n' || char === '\r') {
          const skip = char === '\r' && data[i + 1] === '\n' ? 2 : 1;
          finish(data.slice(i + skip));
          return;
        }
        if (isTty && char === CTRL_C) {
          stdin.removeListener('data', onData);
          stdin.setRawMode(previousRaw);
          stdin.pause();
          process.stdout.write('\n');
          process.exit(130);
        }
        if (isTty && BACKSPACE_KEYS.has(char)) {
          if (value.length > 0) {
            value = value.slice(0, -1);
            if (echo) {
              process.stdout.write('\b \b');
            }
          }
          continue;
        }
        value += char;
        if (isTty && echo) {
          process.stdout.write(char);
        }
      }
    };

    if (isTty) {
      stdin.setRawMode(true);
    }
    stdin.resume();
    stdin.on('data', onData);
  });

export const createPrompter = (): Prompter => {
  const text = async (question: string, defaultValue?: string): Promise<string> => {
    const suffix = defaultValue ? ` [${defaultValue}]` : '';
    process.stdout.write(`${question}${suffix}: `);
    const answer = (await readLine(true)).trim();
    return answer || defaultValue || '';
  };

  const hidden = async (question: string): Promise<string> => {
    process.stdout.write(`${question}: `);
    const answer = await readLine(false);
    return answer.trim();
  };

  const close = (): void => undefined;

  return { text, hidden, close };
};
