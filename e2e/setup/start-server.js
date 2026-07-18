const fs = require('fs');
const path = require('path');
require('dotenv').config();

const DEFAULT_RUNTIME_ENV_PATH = path.resolve(__dirname, '../specs/.test-results/runtime-env.json');

/**
 * Fixed local-dev credentials for the app role, seeded by the bootstrap migration (mirrors
 * `packages/data-schemas` testing `db.ts`). The e2e server connects as this non-owner role so RLS
 * is enforced exactly as in production.
 */
const APP_ROLE = 'librechat_app';
const APP_PASSWORD = 'librechat_app';

let testDb;

function writeRuntimeEnv() {
  const runtimeEnvPath = process.env.E2E_RUNTIME_ENV_PATH || DEFAULT_RUNTIME_ENV_PATH;
  fs.mkdirSync(path.dirname(runtimeEnvPath), { recursive: true });
  fs.writeFileSync(
    runtimeEnvPath,
    JSON.stringify(
      {
        DATABASE_URL: process.env.DATABASE_URL,
        CLICKHOUSE_URL: process.env.CLICKHOUSE_URL,
      },
      null,
      2,
    ),
  );
}

/**
 * Boots the shared embedded-postgres cluster (+ ephemeral ClickHouse) and migrates a template DB —
 * the same mechanism the jest harness uses — then clones an isolated app database for this run and
 * publishes `DATABASE_URL`/`CLICKHOUSE_URL` for the spawned server. The clone is already migrated
 * from the template, so the server skips its in-process migrator.
 */
async function startDatabases() {
  const setup = require('@librechat/data-schemas/testing/setup');
  await setup.default();

  const { createTestDb } = require('@librechat/data-schemas/testing');
  testDb = await createTestDb();

  const adminUrl = new URL(process.env.PG_TEST_URL);
  process.env.DATABASE_URL = `postgres://${APP_ROLE}:${APP_PASSWORD}@${adminUrl.hostname}:${adminUrl.port}/${testDb.name}`;
  process.env.SKIP_DB_MIGRATIONS = 'true';

  if (process.env.CLICKHOUSE_TEST_URL) {
    process.env.CLICKHOUSE_URL = process.env.CLICKHOUSE_TEST_URL;
  }

  writeRuntimeEnv();
}

async function shutdown() {
  if (testDb) {
    await testDb.drop().catch(() => undefined);
    testDb = undefined;
  }
  const teardown = require('@librechat/data-schemas/testing/teardown');
  await teardown.default().catch(() => undefined);
}

process.once('SIGINT', async () => {
  await shutdown();
  process.exit(130);
});

process.once('SIGTERM', async () => {
  await shutdown();
  process.exit(143);
});

function startServer() {
  return startDatabases()
    .then(() => {
      require(path.resolve(__dirname, '../../api/server/index.js'));
    })
    .catch((error) => {
      console.error('[e2e] Failed to start test server:', error);
      process.exit(1);
    });
}

if (require.main === module) {
  startServer();
}

module.exports = {
  startServer,
};
