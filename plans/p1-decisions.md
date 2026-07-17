# P1 Decisions (spiked + empirically verified 2026-07-17)

Companion to `plans/datastack.md` (§5 tenant isolation, §7 P1, §8 risks 4/5) and `plans/p2-schema.md`. These decisions are binding for P1 implementation and all P2 domain ports.

## 1. Tenant isolation: PG RLS + lazy session-GUC pool wrapper (hybrid)

**DECIDED: RLS as the enforcement backstop, driven by a thin AsyncLocalStorage pool wrapper — the only DB entry point. Not DAL-level `withTenant` query rewriting.** Verified live on PG 17.10.

### Empirical findings that shaped the mechanism
- **GUC reset footgun (confirmed)**: after a `SET LOCAL` txn commits, `current_setting('app.tenant_id', true)` reverts to `''` — **not NULL** — for the session's lifetime (`RESET` and `DISCARD ALL` also land on `''`). With `tenant_id DEFAULT ''`, a stale pooled connection would silently see all default-tenant rows. **Fix (mandatory): `ALTER DATABASE librechat SET app.tenant_id = '__NONE__'`** — then fresh connections, post-txn resets, RESET, and DISCARD ALL all land on `__NONE__` → 0 rows, fully fail-closed.
- **Superuser bypasses RLS unconditionally** (even with FORCE). The docker bootstrap user `librechat` is superuser — the app must NOT connect as it.
- Table owner bypasses RLS without FORCE; irrelevant under the two-role setup below (app never connects as owner).
- `WITH CHECK` (inherited from `USING` on a FOR ALL policy) rejects cross-tenant INSERT/UPDATE-of-tenant_id at the engine — replaces the mongoose plugin's entire sanitize-guard apparatus.
- **Under a real tenant context, `DEFAULT ''` fails WITH CHECK** → INSERTs must set `tenant_id` explicitly from ALS.
- **Overhead** (50k rows, non-superuser, point reads): policy evaluation itself 1.00x; lazy session `set_config` (only when tenant changes on the connection) 1.04x; wrapping every op in `BEGIN; SET LOCAL; …; COMMIT` 2.6–3.5x (rejected as default; needed only if a transaction-mode pooler like pgbouncer is ever inserted — wrapper shape must support both).

### Mechanism (binding for P1/P2)
1. **Roles**: migrations run as `librechat` (owner/superuser). App connects as non-superuser, non-owner role **`librechat_app`** (DML grants only; created in seed migration / compose init SQL). Env: `DATABASE_URL` (app) + `MIGRATE_DATABASE_URL` (drizzle-kit).
2. **GUC**: `app.tenant_id`. Migration runs `ALTER DATABASE … SET app.tenant_id = '__NONE__'` (the fail-closed guarantee).
3. **Policy per table** (all tables; shared Drizzle helper `tenantPolicy(table)` + `.enableRLS()`):
   `CREATE POLICY tenant_isolation ON <t> AS PERMISSIVE FOR ALL TO librechat_app USING (current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true));`
   Column: `tenant_id text NOT NULL DEFAULT ''`.
4. **Pool wrapper** (`packages/data-schemas/src/db/`, sole export — raw pool never exported): on acquire, read ALS → GUC value = `tenantId ?? ''`, mapping `SYSTEM_TENANT_ID` → `'__SYSTEM__'`; if the connection's cached last-set value differs, issue `SELECT set_config('app.tenant_id', $1, false)` (session-level, lazy). Multi-statement transactions may use `SET LOCAL` inside the txn (safe: post-txn reset lands on DB default `__NONE__`). Strict mode (`TENANT_ISOLATION_STRICT=true` + no tenant) stays an app-level throw in the wrapper.
5. **Single-tenant fast path**: automatic — no-context ops map to GUC `''`; connections converge and never re-issue `set_config`. Zero per-query overhead. Deliberate semantic change: no-context + non-strict sees only `''`-tenant rows (Mongo saw ALL rows) — identical sets in single-tenant deployments; fail-closed improvement otherwise. Cross-tenant code already uses `runAsSystem` (~15 sites, audited).
6. **Keep verbatim**: `config/tenantContext.ts` ALS module (`SYSTEM_TENANT_ID`, `runAsSystem`, `scopedCacheKey`, middleware) — becomes the wrapper's input. Reserve `'__SYSTEM__'`/`'__NONE__'` as invalid tenant ids at the middleware boundary.
7. **Delete once ported**: `tenantIsolation.ts` plugin, `tenantBulkWrite.ts`, update-sanitize guards, aggregate `$match` injection.
8. Drizzle 0.45.2 / drizzle-kit 0.31.10 support `pgPolicy`/`pgRole`/`enableRLS` (no FORCE RLS — not needed). Configure `entities.roles` in drizzle.config so kit doesn't drop externally-managed roles. Hand-review generated policy DDL.

### Per-table checklist for P2 agents
1. `tenant_id: text('tenant_id').notNull().default('')` + shared `tenantPolicy(table)` + `.enableRLS()`.
2. Include `tenant_id` in composite indexes where Mongo had `{x: 1, tenantId: 1}`. The OR-form policy qual is a filter, not an index condition — DAL queries keep explicit `user`/`tenant` predicates for selectivity.
3. INSERTs set `tenant_id` explicitly from ALS via shared helper (`''` when absent; never `'__SYSTEM__'` as a stored value).
4. Never reference the GUC or write `tenant_id` in UPDATE payloads; cross-tenant ops use `runAsSystem`.
5. Tests must connect as the non-owner role, or RLS is silently inert.

## 2. Test harness: embedded-postgres + ephemeral clickhouse server

**DECIDED. PG: `embedded-postgres@17.10.0-beta.17` (exact pin, root devDependency).** Actively maintained (last publish 2026-06); PG 17; darwin-arm64 + linux binaries via optionalDependencies; measured warm boot ~700ms, 3 parallel instances 955ms, `createDatabase()` 45–70ms. Rejected: `@testcontainers/postgresql` (4.6s start, Docker-in-CI; documented fallback), PGlite (PG 18 only, single-connection — serializes concurrent txns, no wire protocol → can't exercise the pool wrapper), shared dockerized PG (external mutable state).

**CH: globalSetup spawns one ephemeral `clickhouse server`** (tmp dir, random ports, ~15-line XML, ready in 0.4s; binary on PATH — local 26.7.1; CI installs static binary). Note: `clickhouse local --http_port` does NOT serve HTTP. Fallback env `CLICKHOUSE_TEST_URL` points the helper at any running server. Validated P5 DDL shapes on it (text index, ReplacingMergeTree, hasAnyTokens, FINAL).

### Harness shape (P1 implements; new files `packages/data-schemas/src/testing/{global.ts,db.ts}`, exported for api/packages/api reuse)
- **globalSetup** (per workspace jest config): boot embedded-postgres on a free port (bind-0 probe); create a `template` database; run drizzle migrations into it once; create the `librechat_app` role; set `process.env.PG_TEST_URL` (globalSetup env propagates to workers). Spawn ephemeral CH → `CLICKHOUSE_TEST_URL` (P5+).
- **globalTeardown**: stop PG, kill CH, rm tmpdirs.
- **Per test file**: `const { db, pool, drop } = await createTestDb()` in beforeAll; `drop()` in afterAll. `createTestDb()` = `CREATE DATABASE t_<uuid> TEMPLATE template` (~70ms; policies/indexes clone with it) + new `pg.Pool` **connecting as `librechat_app`** + drizzle instance.
- Isolation: database-per-test-file (matches today's mongodb-memory-server-per-file semantics); jest workers never share a DB.
- Measured projection: <1s setup + ~70ms/file for the data-schemas suite. First-ever run pays ~5s initdb (cold cache).

### Deps to add
| Package | Version | Where |
|---|---|---|
| `drizzle-orm` | `^0.45.2` | packages/data-schemas dependencies |
| `pg` | `^8.22.0` | packages/data-schemas dependencies |
| `uuid` | `^11.1.1` | packages/data-schemas dependencies (v7() with monotonic sequencing) |
| `drizzle-kit` | `^0.31.10` | packages/data-schemas devDependencies |
| `@types/pg` | `^8.20.0` | packages/data-schemas devDependencies |
| `embedded-postgres` | `17.10.0-beta.17` exact | root devDependencies |
| `@clickhouse/client` | `^1.23.1` | packages/api dependencies (P5, not P1) |

## 3. Deferred cleanups logged during Wave 1
- Dead `isRedis` flag threading in `packages/api/src/stream/` (`createStreamServices.ts`, `GenerationJobManager.ts` branches, `types/stream.ts`, `app/metrics.ts` `'memory' | 'redis'` union) — functional no-op now; remove during P7 cleanup or a dedicated stream refactor.
- Stale JSDoc example in `GenerationJobManager.ts:266-271` referencing deleted `ioredisClient`.
- `bun.lock` stale (pre-existing; no bun binary here) — regenerate or delete when convenient.
- `getMessagesByCursor` second-precision lossy cursor + `getConvosByCursor` missing id tiebreaker: characterization tests document current behavior; P2 keyset port fixes both intentionally (update those tests when porting).
