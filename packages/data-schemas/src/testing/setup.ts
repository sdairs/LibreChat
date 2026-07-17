import os from 'os';
import path from 'path';
import { createServer } from 'net';
import { promises as fs } from 'fs';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

import { TEMPLATE_DB } from './db';

const HOST = '127.0.0.1';

/**
 * Minimal lifecycle surface of the ESM-only, effectively-untyped `embedded-postgres` default
 * export. Loaded via dynamic `import()` (the one justified dynamic import — see p1-handoff §3),
 * so the shape is declared locally rather than pulled from the package's types.
 */
export interface EmbeddedPostgresInstance {
  initialise(): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  createDatabase(name: string): Promise<void>;
}

interface EmbeddedPostgresOptions {
  databaseDir: string;
  user: string;
  password: string;
  port: number;
  persistent: boolean;
  authMethod: 'password';
}

interface EmbeddedPostgresCtor {
  new (options: EmbeddedPostgresOptions): EmbeddedPostgresInstance;
}

interface PgTestState {
  instance: EmbeddedPostgresInstance;
  databaseDir: string;
}

declare global {
  // eslint-disable-next-line no-var
  var __LIBRECHAT_PG_TEST__: PgTestState | undefined;
}

/** Probes for an unused TCP port by binding to 0 and reading back the assigned port. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, HOST, () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('failed to acquire a free port'));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

async function loadEmbeddedPostgres(): Promise<EmbeddedPostgresCtor> {
  const mod = (await import('embedded-postgres')) as { default: EmbeddedPostgresCtor };
  return mod.default;
}

/**
 * Jest globalSetup: boots one embedded Postgres cluster on a free port, migrates a `template`
 * database once (creating the cluster-global `librechat_app` role and the fail-closed GUC
 * default), then exposes the superuser admin connection via `PG_TEST_URL` for the workers.
 * Each test file clones the template through {@link createTestDb}. The cluster and instance are
 * stashed on `globalThis` for the teardown pass.
 */
export default async function globalSetup(): Promise<void> {
  const port = await freePort();
  const databaseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'librechat-pg-'));

  const EmbeddedPostgres = await loadEmbeddedPostgres();
  const instance = new EmbeddedPostgres({
    databaseDir,
    user: 'postgres',
    password: 'postgres',
    port,
    persistent: false,
    authMethod: 'password',
  });

  await instance.initialise();
  await instance.start();
  await instance.createDatabase(TEMPLATE_DB);

  const migrationsFolder = path.resolve(__dirname, '..', '..', 'drizzle');
  const templatePool = new Pool({
    host: HOST,
    port,
    user: 'postgres',
    password: 'postgres',
    database: TEMPLATE_DB,
    max: 1,
  });
  try {
    await migrate(drizzle(templatePool), { migrationsFolder });
  } finally {
    await templatePool.end();
  }

  process.env.PG_TEST_URL = `postgres://postgres:postgres@${HOST}:${port}/postgres`;

  // CLICKHOUSE_TEST_URL seam: P5 spawns an ephemeral ClickHouse server here and sets
  // process.env.CLICKHOUSE_TEST_URL (falling back to a pre-running server when provided).
  // Intentionally unwired until then so the PG-only harness stays self-contained.

  globalThis.__LIBRECHAT_PG_TEST__ = { instance, databaseDir };
}
