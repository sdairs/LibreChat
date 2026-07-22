import { spawn } from 'node:child_process';

import { getOAuthStatus } from './service.js';

import type { HttpClient } from '../http/client.js';
import type { McpOAuthState } from './service.js';

/**
 * The deterministic MCP OAuth flow id. Single-tenant deployments key flows by
 * `userId:serverName`; there is no need to parse it out of the oauthUrl
 * (`packages/api/src/mcp/oauth/handler.ts`).
 */
export const buildFlowId = (userId: string, serverName: string): string =>
  `${userId}:${serverName}`;

/**
 * Attempts to open a URL in the system browser. Returns `true` when a handler
 * was spawned, `false` on headless / unsupported platforms — the caller should
 * print the URL either way so a user can open it manually.
 */
const browserCommand = (): string => {
  if (process.platform === 'darwin') {
    return 'open';
  }
  if (process.platform === 'win32') {
    return 'cmd';
  }
  return 'xdg-open';
};

export const openInBrowser = (url: string): boolean => {
  const command = browserCommand();
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
};

export interface PollOptions {
  intervalMs?: number;
  timeoutMs?: number;
  onTick?: (elapsedMs: number) => void;
  signal?: AbortSignal;
}

export type PollOutcome = McpOAuthState | 'TIMEOUT' | 'CANCELLED';

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Polls an OAuth flow to a terminal state (COMPLETED / FAILED), or gives up with
 * TIMEOUT / CANCELLED. Default cadence matches the SPA's short poll under the
 * backend's 10-minute PENDING window.
 */
export const pollOAuth = async (
  client: HttpClient,
  flowId: string,
  options: PollOptions = {},
): Promise<PollOutcome> => {
  const intervalMs = options.intervalMs ?? 2000;
  const timeoutMs = options.timeoutMs ?? 300_000;
  const start = Date.now();

  for (;;) {
    if (options.signal?.aborted) {
      return 'CANCELLED';
    }
    const elapsed = Date.now() - start;
    if (elapsed >= timeoutMs) {
      return 'TIMEOUT';
    }
    options.onTick?.(elapsed);

    const status = await getOAuthStatus(client, flowId);
    if (status.status === 'COMPLETED' || status.completed === true) {
      return 'COMPLETED';
    }
    if (status.status === 'FAILED' || status.failed === true) {
      return 'FAILED';
    }
    await delay(intervalMs);
  }
};
