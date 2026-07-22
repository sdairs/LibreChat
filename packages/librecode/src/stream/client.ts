import { dispatchFrame } from './events.js';
import { createSseParser } from './parser.js';
import { userAgent } from '../http/client.js';
import { routes } from '../http/routes.js';

import type { SseEvent } from './parser.js';
import type { RawFrame, StreamListener, StreamErrorPayload } from './events.js';

export interface SubscribeOptions {
  resume?: boolean;
  signal?: AbortSignal;
}

/** Thrown when the stream GET returns 404 — the job finished and was cleaned up. */
export class StreamNotFoundError extends Error {
  readonly streamId: string;
  constructor(streamId: string) {
    super(`Stream not found: ${streamId}`);
    this.name = 'StreamNotFoundError';
    this.streamId = streamId;
  }
}

const ERROR_EVENT = 'error';

const parseErrorPayload = (data: string): StreamErrorPayload => {
  if (data === '') {
    return { message: 'Unknown stream error' };
  }
  try {
    const parsed = JSON.parse(data) as StreamErrorPayload;
    return parsed;
  } catch {
    return { message: data };
  }
};

const routeEvent = (event: SseEvent, listener: StreamListener): void => {
  if (event.event === ERROR_EVENT) {
    listener.onError?.(parseErrorPayload(event.data));
    return;
  }
  if (event.data === '') {
    return;
  }
  const raw = JSON.parse(event.data) as RawFrame;
  dispatchFrame(raw, listener);
};

/**
 * Subscribes to a generation job's SSE stream over a fetch GET and dispatches
 * every frame to the listener. Resolves when the server ends the stream (after
 * the `final` frame) or when the caller's `AbortSignal` fires. Set
 * `options.resume` to reattach to an in-flight job (yields a leading `sync`
 * frame).
 */
export const subscribeStream = async (
  baseURL: string,
  token: string,
  streamId: string,
  listener: StreamListener,
  options: SubscribeOptions = {},
): Promise<void> => {
  const url = `${baseURL}${routes.agentsStream(streamId, options.resume ?? false)}`;
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'text/event-stream',
      'User-Agent': userAgent,
    },
    signal: options.signal,
  });

  if (response.status === 404) {
    throw new StreamNotFoundError(streamId);
  }
  if (!response.ok || !response.body) {
    throw new Error(`Stream subscribe failed: HTTP ${response.status}`);
  }

  listener.onOpen?.();

  const parser = createSseParser();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      const chunk = decoder.decode(value, { stream: true });
      for (const event of parser.feed(chunk)) {
        routeEvent(event, listener);
      }
    }
    for (const event of parser.flush()) {
      routeEvent(event, listener);
    }
  } catch (error) {
    if (options.signal?.aborted) {
      return;
    }
    throw error;
  } finally {
    reader.releaseLock();
  }
};
