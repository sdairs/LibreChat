import { createClient } from '@clickhouse/client';
import type { ClickHouseClient } from '@clickhouse/client';
import logger from '~/config/winston';

let singleton: ClickHouseClient | null | undefined;

function isEnvEnabled(value?: string | null): boolean {
  return typeof value === 'string' && value.toLowerCase().trim() === 'true';
}

/** `SEARCH` is the sole feature gate; ClickHouse must also be configured. */
export function searchEnabled(): boolean {
  return isEnvEnabled(process.env.SEARCH) && Boolean(process.env.CLICKHOUSE_URL);
}

/**
 * Lazily-created shared ClickHouse client. Returns `null` (cached) when search
 * is disabled so callers can no-op without repeatedly probing the environment.
 */
export function getClickHouse(): ClickHouseClient | null {
  if (singleton !== undefined) {
    return singleton;
  }
  if (!searchEnabled()) {
    singleton = null;
    return singleton;
  }
  singleton = createClient({
    url: process.env.CLICKHOUSE_URL,
    username: process.env.CLICKHOUSE_USER ?? 'default',
    password: process.env.CLICKHOUSE_PASSWORD ?? '',
    database: process.env.CLICKHOUSE_DATABASE ?? 'librechat',
    application: 'librechat',
    clickhouse_settings: { date_time_input_format: 'best_effort' },
  });
  return singleton;
}

/** Test seam: inject a client (or `null`/`undefined` to reset the singleton). */
export function setClickHouseForTests(client: ClickHouseClient | null | undefined): void {
  singleton = client;
}

/** Closes and clears the shared client; wired into the app shutdown path. */
export async function closeClickHouse(): Promise<void> {
  const client = singleton;
  singleton = undefined;
  await client?.close();
}

/** Health probe for `GET /api/search/enable`. `ping()` never throws. */
export async function pingSearch(): Promise<boolean> {
  const client = getClickHouse();
  if (!client) {
    return false;
  }
  return (await client.ping()).success;
}

/**
 * Fire-and-forget async insert of search rows. One awaited HTTP round trip
 * acknowledges receipt only; the server-side async-insert buffer absorbs
 * backpressure. Never throws — a search outage must not fail the caller's
 * write; reconciliation self-heals derived, rebuildable search data.
 */
export async function insertAsync<T>(table: string, rows: T[], wait: 0 | 1 = 0): Promise<void> {
  const client = getClickHouse();
  if (!client || rows.length === 0) {
    return;
  }
  try {
    await client.insert({
      table,
      values: rows,
      format: 'JSONEachRow',
      clickhouse_settings: { async_insert: 1, wait_for_async_insert: wait },
    });
  } catch (error) {
    logger.error(`[clickhouse] insert into ${table} failed; reconciliation will self-heal`, error);
  }
}
