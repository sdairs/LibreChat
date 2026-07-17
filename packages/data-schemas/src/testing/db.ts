import { Pool } from 'pg';

import type { Database, TenantDb } from '../db/client';

import { APP_ROLE, NONE_GUC, TENANT_GUC } from '../db/config';
import { createTenantDb } from '../db/client';
import { newId } from '../db/ids';

/** Fixed local-dev password for {@link APP_ROLE}, seeded by the bootstrap migration. */
const APP_PASSWORD = 'librechat_app';

/** SQLSTATE raised by `CREATE DATABASE … TEMPLATE` while the source still has connections. */
const SOURCE_IN_USE = '55006';

/** Name of the migrated source database that every test DB clones from. */
export const TEMPLATE_DB = 'template';

/**
 * A single isolated Postgres database cloned from the migrated template, with the pools a
 * test file needs. Mirrors the per-file mongodb-memory-server lifecycle: one DB per test file,
 * torn down in `afterAll` via {@link drop}.
 */
export interface TestDb {
  /** The `t_<id>` database name backing this handle. */
  name: string;
  /**
   * Tenant-aware wrapper over an app pool (`max: 1`) connected as {@link APP_ROLE}. Use `.db`
   * for drizzle, `.setConfigCount()` to assert the wrapper's lazy `set_config` round trips.
   */
  app: TenantDb;
  /** Convenience alias for `app.db` — the tenant-aware drizzle handle. */
  db: Database;
  /**
   * A raw, non-wrapped {@link APP_ROLE} pool (`max: 1`) for manual RLS/GUC assertions that must
   * observe the connection without the wrapper injecting a tenant GUC.
   */
  rawPool: Pool;
  /** Ends both pools and drops the database. Idempotent-safe within a single test file. */
  drop(): Promise<void>;
}

interface PgEndpoint {
  host: string;
  port: number;
}

function adminUrl(): string {
  const url = process.env.PG_TEST_URL;
  if (!url) {
    throw new Error('PG_TEST_URL is not set — the Postgres jest globalSetup did not run');
  }
  return url;
}

function endpointOf(url: string): PgEndpoint {
  const parsed = new URL(url);
  return { host: parsed.hostname, port: Number(parsed.port) };
}

function appUrl({ host, port }: PgEndpoint, database: string): string {
  return `postgres://${APP_ROLE}:${APP_PASSWORD}@${host}:${port}/${database}`;
}

function isSourceInUse(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'code' in error && error.code === SOURCE_IN_USE
  );
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function cloneTemplate(admin: Pool, name: string): Promise<void> {
  const attempts = 20;
  for (let i = 0; i < attempts; i += 1) {
    try {
      await admin.query(`CREATE DATABASE "${name}" TEMPLATE ${TEMPLATE_DB}`);
      return;
    } catch (error) {
      if (!isSourceInUse(error) || i === attempts - 1) {
        throw error;
      }
      await delay(50);
    }
  }
}

/**
 * Creates one isolated test database cloned from the migrated template and returns the pools a
 * test file needs. `CREATE DATABASE … TEMPLATE` copies ACLs, RLS policies, and default privileges
 * but NOT per-database settings, so the fail-closed `app.tenant_id = '__NONE__'` GUC is re-applied
 * on the clone here. Pools connect as {@link APP_ROLE} (non-owner) so RLS is actually enforced.
 */
export async function createTestDb(): Promise<TestDb> {
  const url = adminUrl();
  const endpoint = endpointOf(url);
  const name = `t_${newId().replace(/-/g, '')}`;

  const admin = new Pool({ connectionString: url, max: 1 });
  try {
    await cloneTemplate(admin, name);
    await admin.query(`ALTER DATABASE "${name}" SET ${TENANT_GUC} = '${NONE_GUC}'`);
  } finally {
    await admin.end();
  }

  const connectionString = appUrl(endpoint, name);
  const app = createTenantDb(new Pool({ connectionString, max: 1 }));
  const rawPool = new Pool({ connectionString, max: 1 });

  const drop = async (): Promise<void> => {
    await Promise.all([app.end(), rawPool.end()]);
    const dropper = new Pool({ connectionString: url, max: 1 });
    try {
      await dropper.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await dropper.end();
    }
  };

  return { name, app, db: app.db, rawPool, drop };
}

/** Admin (superuser) connection string aimed at a specific database on the test cluster. */
function adminUrlForDb(name: string): string {
  const url = new URL(adminUrl());
  url.pathname = `/${name}`;
  return url.toString();
}

/**
 * Truncates every application table in the test database via a superuser admin pool ({@link APP_ROLE}
 * lacks TRUNCATE), resetting identity sequences and cascading FKs in one statement. Drizzle's
 * migration bookkeeping (its own `drizzle` schema) is left intact by scoping to `public`. Use in
 * `beforeEach` where mongo specs previously dropped the database.
 */
export async function truncateAllTables(t: TestDb): Promise<void> {
  const admin = new Pool({ connectionString: adminUrlForDb(t.name), max: 1 });
  try {
    const { rows } = await admin.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables
       WHERE schemaname = 'public' AND tablename NOT LIKE 'drizzle%' AND tablename NOT LIKE '__drizzle%'`,
    );
    if (rows.length === 0) {
      return;
    }
    const targets = rows.map((row) => `"public"."${row.tablename}"`).join(', ');
    await admin.query(`TRUNCATE ${targets} RESTART IDENTITY CASCADE`);
  } finally {
    await admin.end();
  }
}
