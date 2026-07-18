import os from 'os';
import path from 'path';
import { createServer } from 'net';
import { promises as fs } from 'fs';
import { spawn } from 'child_process';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

import type { ChildProcess } from 'child_process';

import { TEMPLATE_DB } from './db';

const HOST = '127.0.0.1';

/** Ephemeral-server binary; overridable so CI/local can point at a non-PATH install. */
const CLICKHOUSE_BINARY = process.env.CLICKHOUSE_TEST_BINARY || 'clickhouse';

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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

interface ClickHouseTestState {
  proc: ChildProcess;
  dir: string;
}

declare global {
  var __LIBRECHAT_PG_TEST__: PgTestState | undefined;
  var __LIBRECHAT_CH_TEST__: ClickHouseTestState | undefined;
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

/** Two distinct free ports (ClickHouse needs both an HTTP and a native TCP port). */
async function twoFreePorts(): Promise<[number, number]> {
  const http = await freePort();
  let tcp = await freePort();
  while (tcp === http) {
    tcp = await freePort();
  }
  return [http, tcp];
}

/**
 * Minimal single-node ClickHouse server config. Users/profiles/quotas must live in a separate
 * users config (ClickHouse rejects them inline), referenced by absolute path so resolution never
 * depends on the process cwd. The `default` user has an empty password, matching the local dev
 * server and the production client defaults.
 */
function clickHouseConfig(dir: string, httpPort: number, tcpPort: number): string {
  return `<clickhouse>
    <logger><level>error</level><console>true</console></logger>
    <path>${dir}/data/</path>
    <tmp_path>${dir}/tmp/</tmp_path>
    <user_files_path>${dir}/user_files/</user_files_path>
    <format_schema_path>${dir}/format_schemas/</format_schema_path>
    <http_port>${httpPort}</http_port>
    <tcp_port>${tcpPort}</tcp_port>
    <listen_host>${HOST}</listen_host>
    <mark_cache_size>536870912</mark_cache_size>
    <mlock_executable>false</mlock_executable>
    <user_directories>
        <users_xml><path>${dir}/users.xml</path></users_xml>
    </user_directories>
</clickhouse>
`;
}

function clickHouseUsers(): string {
  return `<clickhouse>
    <profiles><default></default></profiles>
    <users>
        <default>
            <password></password>
            <networks><ip>::/0</ip></networks>
            <profile>default</profile>
            <quota>default</quota>
            <access_management>1</access_management>
        </default>
    </users>
    <quotas><default></default></quotas>
</clickhouse>
`;
}

async function waitForClickHouse(url: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/ping`);
      if (res.ok && (await res.text()).trim() === 'Ok.') {
        return;
      }
    } catch {
      // server not up yet — keep polling
    }
    await delay(250);
  }
  throw new Error(`ClickHouse did not become ready at ${url} within ${timeoutMs}ms`);
}

/**
 * Spawns an ephemeral ClickHouse server on random ports into a temp dir, waits for `/ping`, and
 * publishes its URL via `CLICKHOUSE_TEST_URL`. Stashes the process + dir on `globalThis` for the
 * teardown pass. Skipped entirely when `CLICKHOUSE_TEST_URL` is preset (CI/local reuse).
 */
async function spawnClickHouse(): Promise<void> {
  const [httpPort, tcpPort] = await twoFreePorts();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'librechat-ch-'));
  const configPath = path.join(dir, 'config.xml');
  const logPath = path.join(dir, 'server.log');

  await fs.writeFile(configPath, clickHouseConfig(dir, httpPort, tcpPort));
  await fs.writeFile(path.join(dir, 'users.xml'), clickHouseUsers());

  const log = await fs.open(logPath, 'a');
  const proc = spawn(CLICKHOUSE_BINARY, ['server', '--config-file', configPath], {
    stdio: ['ignore', log.fd, log.fd],
  });
  await log.close();

  const url = `http://${HOST}:${httpPort}`;
  try {
    await waitForClickHouse(url);
  } catch (error) {
    proc.kill('SIGKILL');
    const tail = await fs.readFile(logPath, 'utf8').catch(() => '');
    await fs.rm(dir, { recursive: true, force: true });
    throw new Error(
      `${(error as Error).message}\n--- clickhouse-server log ---\n${tail.slice(-2000)}`,
    );
  }

  process.env.CLICKHOUSE_TEST_URL = url;
  globalThis.__LIBRECHAT_CH_TEST__ = { proc, dir };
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

  globalThis.__LIBRECHAT_PG_TEST__ = { instance, databaseDir };

  // A preset CLICKHOUSE_TEST_URL means an operator-managed server (CI/local reuse) — reuse it and
  // leave teardown untouched. Otherwise spawn an ephemeral one, tracked for teardown.
  if (!process.env.CLICKHOUSE_TEST_URL) {
    await spawnClickHouse();
  }
}
