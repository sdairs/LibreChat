# P1 Connection-Layer Handoff (binding for P2 agents and the test-harness work)

Produced by the P1 implementation agent 2026-07-17. Complements `plans/p1-decisions.md`. The db layer lives in `packages/data-schemas/src/db/` and is NOT exported from `src/index.ts` (kept out of the published entry graph); import relatively or via the `src/db/index.ts` barrel.

## Public API (P2 imports these)

```ts
// db/client.ts
type Schema = typeof import('./schema');
type Database    = NodePgDatabase<Schema>;
type DbTransaction = PgTransaction<NodePgQueryResultHKT, Schema, ExtractTablesWithRelations<Schema>>;
type DbClient    = Database | DbTransaction;               // p2-schema §1.10 trailing executor
interface TenantDb { db: Database; withTransaction<T>(fn:(tx:DbTransaction)=>Promise<T>):Promise<T>; setConfigCount():number; end():Promise<void>; }
function getDb(): Database;
function withTransaction<T>(fn: (tx: DbTransaction) => Promise<T>): Promise<T>;   // re-asserts SET LOCAL app.tenant_id
function createTenantDb(pool: Pool): TenantDb;             // ALS wrapper over a pool; used by getDb and the test harness

// db/tenant.ts
function getInsertTenantId(): string;                      // '' when absent; never '__SYSTEM__'
function resolveTenantGuc(): string;                       // throws TenantIsolationError in strict mode
class TenantIsolationError extends Error {}

// db/ids.ts
function newId(): string;                                  // uuidv7

// db/schema/base.ts
function pk(): /* uuid PK col builder, app-side uuidv7 default */;
function tenantIdColumn(): /* text NOT NULL DEFAULT '' */;
function timestamps(): { createdAt; updatedAt };           // timestamptz(3), $onUpdate, app-managed
function tenantPolicy(): PgPolicy;                         // NO-ARG — use inside pgTable third-arg array

// db/config.ts
TENANT_GUC='app.tenant_id', SYSTEM_GUC='__SYSTEM__', NONE_GUC='__NONE__', APP_ROLE='librechat_app'
```

**P2 table pattern:** `pgTable(name, { ...cols, tenantId: tenantIdColumn(), ...timestamps() }, (t) => [ primaryKey/index…, tenantPolicy() ]).enableRLS()`.

**Wrapper behavior:** `createTenantDb` monkeypatches the pool's `.query`/`.connect` (the only DB entry point). Each op resolves tenant from `tenantContext` ALS (`SYSTEM_TENANT_ID`→`__SYSTEM__`, real tenant→itself, absent→`''`); issues `SELECT set_config('app.tenant_id',$1,false)` only when the connection's cached value differs (Symbol on PoolClient). Strict mode throws before any PG round trip. Drizzle passes the real Pool through, so both `pool.query` and `db.transaction()` are covered.

## Migrations (packages/data-schemas/drizzle/)
- `0000_bootstrap.sql` (hand-written, idempotent): role `librechat_app LOGIN PASSWORD 'librechat_app'` (pg_roles-guarded); `ALTER DATABASE <current> SET app.tenant_id='__NONE__'` (DO block); GRANT CONNECT/USAGE; `ALTER DEFAULT PRIVILEGES … GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO librechat_app`.
- `0001_kv.sql` (generated, hand-reviewed): kv table + RLS + tenant_isolation policy + partial index `WHERE expires_at IS NOT NULL` + explicit GRANT.
- npm scripts in packages/data-schemas: `db:generate`, `db:migrate` (drizzle-kit CLI).

## Known wrinkles
1. **drizzle-orm symlink**: npm nests `drizzle-orm` in the workspace but hoists `drizzle-kit` to root; the kit CLI needs `node_modules/drizzle-orm` at root — a symlink to `packages/data-schemas/node_modules/drizzle-orm` was created and **is wiped by any `npm install`**. Recreate if `db:generate`/`db:migrate` fails to resolve drizzle-orm. Programmatic migrator (`drizzle-orm/node-postgres/migrator`) is unaffected — prefer it in code.
2. `isolatedDeclarations: false` in packages/data-schemas tsconfig — required by drizzle builder inference; published .d.ts surface unaffected (tsdown runs its own pass over the build entry graph which excludes src/db/**).
3. embedded-postgres is ESM-only, no types — load via dynamic `import()` from CJS globalSetup (the one justified dynamic import); minimal ctor interface: `{ databaseDir, user:'postgres', password:'postgres', port, persistent:false }`; methods `initialise()`, `start()`, `createDatabase(name)`, `stop()`.

## Harness requirements (from the spike + P1 agent)
1. Migrate with the programmatic migrator (`drizzle-orm/node-postgres/migrator`, `migrationsFolder = <pkg>/drizzle`), admin pool as embedded superuser `postgres`.
2. globalSetup: boot embedded-postgres on a free port (bind-0 probe) → `CREATE DATABASE template` → run migrations into `template` (creates cluster-global librechat_app role + template GUC default) → set `process.env.PG_TEST_URL` → stash instance on globalThis for teardown; close the template pool before any TEMPLATE clone.
3. `createTestDb()`: admin `CREATE DATABASE t_<id> TEMPLATE template` (retry on "source database … is being accessed"), then **`ALTER DATABASE t_<id> SET app.tenant_id='__NONE__'`** — per-DB GUC settings are NOT copied by TEMPLATE clones (ACLs/policies/default-privileges ARE). Then app pool `postgres://librechat_app:librechat_app@127.0.0.1:<port>/t_<id>`.
4. Deterministic wrapper tests: app pool `max: 1` wrapped via `createTenantDb` (use `.setConfigCount()`); plus a separate raw non-wrapped librechat_app pool (`max: 1`) for manual RLS assertions.
5. Tests MUST connect as `librechat_app` (non-owner) or RLS is silently inert.
6. CLICKHOUSE_TEST_URL seam: comment only until P5.
