import { createClient } from '@clickhouse/client';
import { getClickHouse } from './client';

const IDENTIFIER = /^[A-Za-z0-9_]+$/;

function defaultDatabase(): string {
  return process.env.CLICKHOUSE_DATABASE ?? 'librechat';
}

/**
 * Idempotent DDL for the search schema. `IF NOT EXISTS` on every statement makes
 * re-runs safe; additive evolution appends `ALTER TABLE … ADD COLUMN/INDEX IF NOT
 * EXISTS` here. `database` is an operator-controlled identifier (never user
 * input) — ClickHouse cannot bind object names, so it is validated and
 * interpolated.
 */
export function searchSchemaDdl(database: string): string[] {
  return [
    `CREATE DATABASE IF NOT EXISTS ${database}`,
    `CREATE TABLE IF NOT EXISTS ${database}.messages_search
(
    message_id      UUID,
    conversation_id UUID,
    user_id         UUID,
    tenant_id       LowCardinality(String) DEFAULT '',
    sender          LowCardinality(String),
    text            String,
    updated_at      DateTime64(3),
    is_deleted      UInt8 DEFAULT 0,
    INDEX idx_text text TYPE text(tokenizer = splitByNonAlpha) GRANULARITY 1
)
ENGINE = ReplacingMergeTree(updated_at, is_deleted)
ORDER BY (tenant_id, user_id, conversation_id, message_id)`,
    `CREATE TABLE IF NOT EXISTS ${database}.convos_search
(
    conversation_id UUID,
    user_id         UUID,
    tenant_id       LowCardinality(String) DEFAULT '',
    title           String,
    tags            Array(String),
    updated_at      DateTime64(3),
    is_deleted      UInt8 DEFAULT 0,
    INDEX idx_title title TYPE text(tokenizer = splitByNonAlpha) GRANULARITY 1
)
ENGINE = ReplacingMergeTree(updated_at, is_deleted)
ORDER BY (tenant_id, user_id, conversation_id)`,
  ];
}

/**
 * Bootstraps the target database via a short-lived `default`-bound admin client.
 * The shared client's session is bound to the target database, and ClickHouse
 * rejects every statement — including `CREATE DATABASE IF NOT EXISTS` — when the
 * session database does not yet exist (the P5.1 bootstrap-ordering finding, same
 * workaround as `testing/search.ts`). Skipped when `CLICKHOUSE_URL` is unset
 * (test-injected clients pre-create their database).
 */
async function ensureDatabase(database: string): Promise<void> {
  const url = process.env.CLICKHOUSE_URL;
  if (!url) {
    return;
  }
  const admin = createClient({
    url,
    username: process.env.CLICKHOUSE_USER ?? 'default',
    password: process.env.CLICKHOUSE_PASSWORD ?? '',
    database: 'default',
    application: 'librechat',
  });
  try {
    await admin.command({
      query: `CREATE DATABASE IF NOT EXISTS ${database}`,
      clickhouse_settings: { wait_end_of_query: 1 },
    });
  } finally {
    await admin.close();
  }
}

/**
 * Creates the search database and tables if absent. No-ops when search is
 * disabled (no client). Runs each statement to completion (`wait_end_of_query`)
 * so a following reconciliation pass cannot race an unfinished CREATE.
 */
export async function ensureSearchSchema(database: string = defaultDatabase()): Promise<void> {
  const client = getClickHouse();
  if (!client) {
    return;
  }
  if (!IDENTIFIER.test(database)) {
    throw new Error(`[clickhouse] invalid database identifier: ${database}`);
  }
  await ensureDatabase(database);
  const statements = searchSchemaDdl(database);
  for (let i = 0; i < statements.length; i++) {
    await client.command({
      query: statements[i],
      clickhouse_settings: { wait_end_of_query: 1 },
    });
  }
}
