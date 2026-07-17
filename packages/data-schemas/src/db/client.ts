import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { PgTransaction } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/node-postgres';

import type { ExtractTablesWithRelations } from 'drizzle-orm';
import type { NodePgDatabase, NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';

import * as schema from './schema';
import { getDatabaseUrl, TENANT_GUC } from './config';
import { resolveTenantGuc } from './tenant';

type Schema = typeof schema;

/** Drizzle database handle bound to the tenant-aware pool wrapper. */
export type Database = NodePgDatabase<Schema>;

/** In-transaction executor handed to `withTransaction`/`db.transaction` callbacks. */
export type DbTransaction = PgTransaction<
  NodePgQueryResultHKT,
  Schema,
  ExtractTablesWithRelations<Schema>
>;

/**
 * Trailing executor param for DAL methods (p2-schema §1.10): either the ambient
 * database or an open transaction.
 */
export type DbClient = Database | DbTransaction;

/** A tenant-aware database plus its lifecycle/instrumentation handles. */
export interface TenantDb {
  db: Database;
  withTransaction<T>(fn: (tx: DbTransaction) => Promise<T>): Promise<T>;
  /** Count of `set_config` round trips issued by the wrapper (test instrumentation). */
  setConfigCount(): number;
  end(): Promise<void>;
}

const GUC_CACHE = Symbol('librechat.tenantGuc');

type CachedClient = PoolClient & { [GUC_CACHE]?: string };

/**
 * Minimal mutable view of the two `pg.Pool` methods the wrapper rebinds. pg types the
 * originals as heavily-overloaded signatures that cannot be structurally reassigned, so a
 * single cast at the driver boundary is unavoidable — justified because this wrapper is the
 * only Postgres entry point and must inject the tenant GUC on every checkout.
 */
interface MutablePool {
  query(...args: unknown[]): Promise<QueryResult<QueryResultRow>>;
  connect(): Promise<PoolClient>;
}

async function ensureGuc(
  client: CachedClient,
  desired: string,
  onSetConfig: () => void,
): Promise<void> {
  if (client[GUC_CACHE] === desired) {
    return;
  }
  await client.query({
    text: 'SELECT set_config($1, $2, false)',
    values: [TENANT_GUC, desired],
  });
  client[GUC_CACHE] = desired;
  onSetConfig();
}

/**
 * Wraps a raw pool so every drizzle op resolves the active tenant from AsyncLocalStorage and
 * lazily sets the session GUC (only when the connection's cached value differs). The raw pool
 * is never returned; callers get the drizzle handle and a `SET LOCAL`-reasserting transaction.
 */
export function createTenantDb(pool: Pool): TenantDb {
  let setConfigCalls = 0;
  const bump = (): void => {
    setConfigCalls += 1;
  };

  const rawConnect = pool.connect.bind(pool) as () => Promise<PoolClient>;
  const mutable = pool as unknown as MutablePool;

  mutable.connect = async (): Promise<PoolClient> => {
    const desired = resolveTenantGuc();
    const client = await rawConnect();
    await ensureGuc(client as CachedClient, desired, bump);
    return client;
  };

  mutable.query = async (...args: unknown[]): Promise<QueryResult<QueryResultRow>> => {
    const desired = resolveTenantGuc();
    const client = await rawConnect();
    try {
      await ensureGuc(client as CachedClient, desired, bump);
      const run = client.query.bind(client) as (
        ...a: unknown[]
      ) => Promise<QueryResult<QueryResultRow>>;
      return await run(...args);
    } finally {
      client.release();
    }
  };

  const db = drizzle(pool, { schema });

  const withTransaction = <T>(fn: (tx: DbTransaction) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config(${TENANT_GUC}, ${resolveTenantGuc()}, true)`);
      return fn(tx);
    });

  return {
    db,
    withTransaction,
    setConfigCount: () => setConfigCalls,
    end: () => pool.end(),
  };
}

let singleton: TenantDb | undefined;

function getTenantDb(): TenantDb {
  if (!singleton) {
    singleton = createTenantDb(new Pool({ connectionString: getDatabaseUrl() }));
  }
  return singleton;
}

/** The process-wide tenant-aware drizzle handle (lazily created from `DATABASE_URL`). */
export function getDb(): Database {
  return getTenantDb().db;
}

/**
 * Runs `fn` inside a transaction that re-asserts the tenant via `SET LOCAL`, so isolation
 * holds even behind a transaction-mode pooler.
 */
export function withTransaction<T>(fn: (tx: DbTransaction) => Promise<T>): Promise<T> {
  return getTenantDb().withTransaction(fn);
}

/**
 * Runs `fn` in a transaction, reusing `db` when it is already an open transaction (a caller's
 * `withTransaction`) and otherwise opening a fresh one that re-asserts the tenant via `SET LOCAL`.
 * Lets DAL methods that need internal atomicity compose without nesting singleton transactions
 * (p2-schema §4). Internal helpers still take a required `db: DbClient`.
 */
export function inTransaction<T>(db: DbClient, fn: (tx: DbTransaction) => Promise<T>): Promise<T> {
  if (db instanceof PgTransaction) {
    return fn(db);
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config(${TENANT_GUC}, ${resolveTenantGuc()}, true)`);
    return fn(tx);
  });
}

/**
 * Replaces the process-wide singleton with an explicit handle (or clears it with `undefined`).
 * The api-workspace test bridge injects a per-file {@link TenantDb} here so DAL methods calling
 * {@link getDb} hit the test database (p2-schema §7). Not for application use.
 */
export function setDbForTests(handle: TenantDb | undefined): void {
  singleton = handle;
}

/**
 * Ends the singleton's pools and clears it — for app/CLI shutdown, NOT tests (a test's `drop()`
 * already ends the injected pools; a second `end()` throws). Safe to call when unset.
 */
export async function closeDb(): Promise<void> {
  const current = singleton;
  singleton = undefined;
  await current?.end();
}
