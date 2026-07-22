export interface SseEvent {
  event: string;
  data: string;
  id?: string;
}

export interface SseParser {
  feed(chunk: string): SseEvent[];
  flush(): SseEvent[];
}

const STRIP_LEADING_SPACE = /^ /;

/**
 * Incremental `text/event-stream` parser. Tolerates chunk boundaries that fall
 * mid-line, multi-line `data:` fields (joined with `\n`), CRLF line endings,
 * and comment lines (`:` prefix). Line terminators handled: `\n` and `\r\n`.
 */
export const createSseParser = (): SseParser => {
  let buffer = '';
  let dataLines: string[] = [];
  let eventName = '';
  let lastId: string | undefined;

  const reset = (): void => {
    dataLines = [];
    eventName = '';
  };

  const consumeLine = (rawLine: string, out: SseEvent[]): void => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    if (line === '') {
      if (dataLines.length > 0 || eventName !== '') {
        out.push({
          event: eventName === '' ? 'message' : eventName,
          data: dataLines.join('\n'),
          id: lastId,
        });
      }
      reset();
      return;
    }

    if (line.startsWith(':')) {
      return;
    }

    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(STRIP_LEADING_SPACE, '');

    if (field === 'data') {
      dataLines.push(value);
      return;
    }
    if (field === 'event') {
      eventName = value;
      return;
    }
    if (field === 'id') {
      lastId = value;
    }
  };

  const feed = (chunk: string): SseEvent[] => {
    buffer += chunk;
    const out: SseEvent[] = [];

    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const rawLine = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      consumeLine(rawLine, out);
      newlineIndex = buffer.indexOf('\n');
    }

    return out;
  };

  const flush = (): SseEvent[] => {
    const out: SseEvent[] = [];
    if (buffer !== '') {
      // A leftover partial line (no terminating newline) means the stream was
      // cut mid-frame. A truncated frame is not a complete event, so discard
      // the partial line and any half-accumulated event rather than dispatching
      // a malformed frame as if it were complete.
      buffer = '';
      reset();
      return out;
    }
    consumeLine('', out);
    return out;
  };

  return { feed, flush };
};
