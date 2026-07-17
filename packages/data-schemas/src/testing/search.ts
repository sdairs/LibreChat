import { randomUUID } from 'crypto';
import { createClient } from '@clickhouse/client';

import type { ClickHouseClient } from '@clickhouse/client';

import { setClickHouseForTests, ensureSearchSchema } from '../clickhouse';

/**
 * One isolated ClickHouse search database on the harness server, with a client bound to it and
 * the search schema created. Mirrors the per-file Postgres {@link import('./db').TestDb} lifecycle:
 * one database per test file, torn down in `afterAll` via {@link drop}.
 */
export interface TestSearch {
  /** The `s_<hex8>` database name backing this handle. */
  name: string;
  /** A ClickHouse client bound to {@link name}, also injected as the module singleton. */
  client: ClickHouseClient;
  /** The harness server URL this database lives on. */
  url: string;
  /** Resets the injected singleton and `SEARCH` env, closes the client, and drops the database. */
  drop(): Promise<void>;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function testUrl(): string {
  const url = process.env.CLICKHOUSE_TEST_URL;
  if (!url) {
    throw new Error('CLICKHOUSE_TEST_URL is not set — the ClickHouse jest globalSetup did not run');
  }
  return url;
}

/**
 * Creates one isolated `s_<hex8>` search database and returns a handle bound to it. The database is
 * created first via a `default`-bound admin client because the server rejects
 * `CREATE DATABASE … IF NOT EXISTS` when the client's own session database does not yet exist (the
 * P5.1 bootstrap-ordering finding); only then is the target-bound client injected and the schema
 * created. Sets `SEARCH=true` for the file so `searchEnabled()`-gated code runs.
 */
export async function createTestSearch(): Promise<TestSearch> {
  const url = testUrl();
  const name = `s_${randomUUID().replace(/-/g, '').slice(0, 8)}`;

  const admin = createClient({ url, database: 'default' });
  try {
    await admin.command({
      query: `CREATE DATABASE IF NOT EXISTS ${name}`,
      clickhouse_settings: { wait_end_of_query: 1 },
    });
  } finally {
    await admin.close();
  }

  const client = createClient({
    url,
    database: name,
    application: 'librechat-test',
    clickhouse_settings: { date_time_input_format: 'best_effort' },
  });

  const priorSearch = process.env.SEARCH;
  setClickHouseForTests(client);
  process.env.SEARCH = 'true';

  await ensureSearchSchema(name);

  const drop = async (): Promise<void> => {
    setClickHouseForTests(undefined);
    if (priorSearch === undefined) {
      delete process.env.SEARCH;
    } else {
      process.env.SEARCH = priorSearch;
    }
    await client.close();
    const dropper = createClient({ url, database: 'default' });
    try {
      await dropper.command({
        query: `DROP DATABASE IF EXISTS ${name}`,
        clickhouse_settings: { wait_end_of_query: 1 },
      });
    } finally {
      await dropper.close();
    }
  };

  return { name, client, url, drop };
}

/**
 * Polls `predicate` until it resolves true or the timeout elapses. For asserting on data written
 * with `wait=0` async inserts or `lightweight_deletes_sync=0` deletes, which are only eventually
 * visible.
 */
export async function awaitSettled(
  predicate: () => Promise<boolean>,
  timeoutMs = 5000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`awaitSettled: predicate did not become true within ${timeoutMs}ms`);
    }
    await delay(intervalMs);
  }
}
