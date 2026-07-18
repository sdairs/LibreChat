# LibreChat Data Schemas Package

This package provides the database schema, data-access layer (DAL), types, and migrations for LibreChat. The system of record is **PostgreSQL** (via [Drizzle ORM](https://orm.drizzle.team/) on `pg`), with **ClickHouse** backing search and the append-only audit log.

## 📁 Package Structure

```
packages/data-schemas/
├── src/
│   ├── db/             # Postgres core: Drizzle schema, connection, migrations, ids, sweeper
│   │   └── schema/     # Drizzle table definitions grouped by domain (auth, chat, access, …)
│   ├── clickhouse/     # ClickHouse client, DDL, search sync + reconciliation, queries
│   ├── methods/        # DAL methods (one module per entity), created via createMethods()
│   ├── types/          # TypeScript type definitions (ids are string uuids)
│   ├── testing/        # Embedded-postgres test harness (createTestDb, seedUser, …)
│   ├── common/         # Shared constants and enums
│   ├── config/         # Configuration (winston logger, …)
│   └── index.ts        # Main package exports
```

## 🏗️ Architecture

### Postgres core (`src/db/`)

- `schema/` — Drizzle table definitions, grouped by domain in single-word files (`auth.ts`, `chat.ts`, `access.ts`, `catalog.ts`, `ledger.ts`, `misc.ts`). Column names keep the historical API field names (`_id`, `conversationId`, …) so the client contract is unchanged; values are uuids.
- `client.ts` / `index.ts` — connection pool (`getDb`, `closeDb`, `pingDb`), typed `Database`/`DbTransaction` handles.
- `migrate.ts` — `migrateDatabase()` applies SQL migrations on boot using `MIGRATE_DATABASE_URL` (owner role); the app connects as the restricted `DATABASE_URL` role and RLS enforces tenant isolation.
- `ids.ts` — `newId()` mints uuidv7 primary keys (time-ordered, preserving cursor-pagination tiebreakers).
- `tenant.ts` — tenant GUC plumbing for RLS (`getInsertTenantId`, `resolveTenantGuc`).
- `sweeper.ts` — TTL sweeper replacing legacy TTL indexes (`startExpiredSweeper`).

### ClickHouse (`src/clickhouse/`)

- `client.ts` — `@clickhouse/client` wrapper; enabled when `SEARCH=true` and `CLICKHOUSE_URL` is set.
- `ddl.ts` — idempotent table creation (`messages_search`, `convos_search`, `audit_log`).
- `sync.ts` / `reconcile.ts` — dual-write from the DAL plus interval reconciliation.
- `queries.ts` — search read paths (Meilisearch-parity ranking).

### DAL methods (`src/methods/`)

One module per entity exporting a factory that receives an optional deps object; `createMethods()` composes them into the `AllMethods` object consumed by `api/` through `~/models`. Methods take and return plain objects with string ids — no ORM documents leak out.

### Environment

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | App connection (restricted role, RLS enforced) |
| `MIGRATE_DATABASE_URL` | Owner connection used only by `migrateDatabase()` |
| `SKIP_DB_MIGRATIONS` | Skip boot migrations (pre-migrated databases, tests) |
| `CLICKHOUSE_URL` / `CLICKHOUSE_USER` / `CLICKHOUSE_PASSWORD` / `CLICKHOUSE_DATABASE` | ClickHouse connection (search + audit) |
| `SEARCH` | Enables ClickHouse-backed search |

## 🚀 Adding a New Entity

1. **Type** — add the interface in `src/types/<entity>.ts` (ids are `string`), export it from `src/types/index.ts`.
2. **Table** — add the Drizzle table to the matching domain file in `src/db/schema/`, export it from `schema/index.ts`, and write a SQL migration.
3. **Methods** — create `src/methods/<entity>.ts` exporting `create<Entity>Methods(db)`; register it in `src/methods/index.ts` and extend `AllMethods`.
4. **Tests** — add a `<entity>.spec.ts` beside the methods using the PG harness (`createTestDb`, `truncateAllTables`, `seedUser` from `src/testing/`). Tenant-isolation coverage lives in `*.tenant.spec.ts` suites.

## 🧪 Testing

Suites run against a real embedded Postgres (and ephemeral ClickHouse when `CLICKHOUSE_TEST_URL` is exported): the jest `globalSetup` boots a migrated template database and `createTestDb()` clones it per suite. No database mocking.

```bash
cd packages/data-schemas && npx jest
```

## 📝 Best Practices

1. **Consistent naming**: lowercase single-word filenames, PascalCase for types/interfaces.
2. **Type safety**: no `any`; ids are plain `string` uuids.
3. **Single-pass queries**: prefer one SQL statement over sequential round trips; parallelize independent reads.
4. **Tenant safety**: never bypass the tenant GUC; cross-tenant admin operations wrap in `runAsSystem`.
5. **Indexes**: define them in the Drizzle schema and mirror them in the SQL migration.

## 📚 Resources

- [Drizzle ORM Documentation](https://orm.drizzle.team/docs/overview)
- [ClickHouse Documentation](https://clickhouse.com/docs)
- [TypeScript Handbook](https://www.typescriptlang.org/docs/)
