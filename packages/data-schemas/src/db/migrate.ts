import path from 'path';
import { Pool } from 'pg';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

import { getMigrateDatabaseUrl } from './config';
import logger from '../config/winston';
import { getDb } from './client';

/**
 * `drizzle/` ships at the package root (package.json `files`). Every dist chunk emits to the
 * top-level `dist/` dir, so the migrations live one level up from `__dirname` at runtime —
 * resolving off the package root keeps this working from `dist/` and inside the Docker image.
 */
const migrationsFolder = path.resolve(__dirname, '..', 'drizzle');

/**
 * Applies pending drizzle migrations through a one-shot owner-role pool
 * (`MIGRATE_DATABASE_URL`, falling back to `DATABASE_URL`). Idempotent: the drizzle journal
 * skips already-applied migrations and `0000_bootstrap.sql` is hand-written idempotent.
 * Deployments that refuse owner creds at runtime set `SKIP_DB_MIGRATIONS=true` and run
 * `db:migrate` out of band — a warning, not an error.
 */
export async function migrateDatabase(): Promise<void> {
  if (process.env.SKIP_DB_MIGRATIONS === 'true') {
    logger.warn(
      '[migrateDatabase] SKIP_DB_MIGRATIONS=true — skipping in-process migrations; run `db:migrate` out of band',
    );
    return;
  }

  const pool = new Pool({ connectionString: getMigrateDatabaseUrl(), max: 1 });
  try {
    await migrate(drizzle(pool), { migrationsFolder });
    logger.info('[migrateDatabase] Migrations applied');
  } finally {
    await pool.end();
  }
}

/**
 * Fail-fast `SELECT 1` through the app-role pool. `getDb()` is lazy, so without this an unset or
 * unreachable `DATABASE_URL` would first surface mid-request instead of at boot.
 */
export async function pingDb(): Promise<void> {
  await getDb().execute(sql`SELECT 1`);
  logger.info('[pingDb] Database connection OK');
}
