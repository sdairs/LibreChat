# P7 Cutover — Work Order (BINDING)

Status: inventory verified against branch `datastack` (post-f716a56b6, 2026-07-17). Parents: `plans/datastack.md` §0/§7 row P7, `plans/goals.md`, `plans/p1-decisions.md`, `plans/p2-conventions.md` §6 (deletion ledger), `plans/p5-design.md`.
Line refs are current-code anchors — re-anchor on symbols if drifted.

**Preconditions.** The P6 audit wave has merged: `methods/auditLog.ts` on ClickHouse, `createMethods()` no longer takes a mongoose param (all 6 call sites updated: `api/models/index.js:6`, `packages/api/src/acl/accessControlService.ts:20`, `packages/api/src/shared-links/service.ts:19`, `packages/api/src/shared-links/access.ts:21`, `packages/api/src/mcp/registry/db/ServerConfigsDB.ts:108`, `packages/api/src/apiKeys/service.ts:79`), and `methods/auditLog.spec.ts` off mongodb-memory-server. If any of that is incomplete when P7 starts, T2 absorbs it. This memo does not audit auditLog.ts's transient contents.

**End state.** `mongod` never runs anywhere: no mongoose/mongodb imports, deps, env vars, compose services, helm subcharts, CI containers, or test harnesses. Fresh deployments boot against empty Postgres + ClickHouse, migrate + seed themselves, and pass the §8 smoke.

---

## 1. Boot path

### 1.1 What startup still does with Mongo (verified)

| Site | Today | Action |
|---|---|---|
| `api/db/connect.js` | `mongoose.connect(MONGO_URI)`, MONGO_* pool env parsing, `instrumentMongooseQueryMetrics(mongoose)`, `global.mongoose` cache, throws without MONGO_URI | **delete file** |
| `api/db/index.js` | `createModels(mongoose)` + re-export `connectDb` | **delete file** |
| `api/db/models.js` | `createModels(mongoose)` model bag (live consumers: none — only tests + config scripts) | **delete file** |
| `api/models/index.js` | DAL seam: `createMethods(…)` + `seedDatabase` (`initializeRoles`, `seedDefaultRoles`, `ensureDefaultCategories`, `seedSystemGrants`) | **keep**; drop `require('mongoose')` (line 1) once the P6 param drop lands |
| `api/server/index.js:42,120-121` | `require('~/db')` + `await connectDb()` + `logger.info('Connected to MongoDB')` | replace per §1.2 |
| `api/server/index.js:11,239-248` | `express-mongo-sanitize` + the Express-5 `req.query`-writable shim that exists solely for it | **delete both** (parameterized SQL via drizzle/`query_params`; `$`-key stripping is Mongo-injection defense only) |
| `api/server/experimental.js` | full duplicate boot (connectDb :206, seedDatabase :227, mongoSanitize :325) for the PM2/cluster path | **delete file** + root script `backend:experimental` (`package.json:42`) — cluster forking is outside the committed single-process model (datastack §0); nothing else references it |
| Health/readiness | `/health`, `/livez`, `/readyz` (`index.js:219-226`) are process-local; `packages/api` checks have **no Mongo probe** (re-verified) | unchanged |

### 1.2 Replacement startup sequence (DECIDED)

`startServer()` in `api/server/index.js` becomes, in order:

1. **`await migrateDatabase()`** — new export from `@librechat/data-schemas`: programmatic drizzle migrator (`drizzle-orm/node-postgres/migrator` `migrate()`, exactly the mechanism `testing/setup.ts:223` already uses), one-shot `pg.Pool` on `MIGRATE_DATABASE_URL ?? DATABASE_URL`, `migrationsFolder` resolved from the data-schemas package root (must work from `dist/` and inside the Docker image — ship `drizzle/` in the published package `files`). Idempotent (`0000_bootstrap.sql` is hand-written idempotent; drizzle journal handles the rest). Runs as the owner role; deployments that refuse owner creds at runtime set `SKIP_DB_MIGRATIONS=true` and run `db:migrate` out of band (log a warning, not an error).
2. **`await pingDb()`** — new tiny export: `SELECT 1` through `getDb()` (app role). Fails fast if `DATABASE_URL` is unset/unreachable — `getDb()` is lazy today, so without this the first failure would surface mid-request. `DATABASE_URL` becomes **required** (same fail-fast contract MONGO_URI had); consequently drop the `if (process.env.DATABASE_URL)` guard around `startExpiredSweeper` (`index.js:166-169`).
3. Existing `searchEnabled()` block: `ensureSearchSchema()` + startup `reconcileSearchIndexes()` + interval (unchanged, `index.js:123-138`).
4. Existing `await runAsSystem(seedDatabase)` (`index.js:150`) — this is already the full P7 bootstrap seed: roles, accessRoles, default categories, system grants. No new seeding work.
5. Rest unchanged.

**Failure behavior:** any throw in 1–4 propagates to `startServer().catch(…)` → `logger.error` → `process.exit(1)` (existing fail-fast contract, `index.js:394-404`). No retry loops.

**Shutdown:** register `closeDb()` + `closeClickHouse()` (both already exported from data-schemas) as cleanup tasks on the `setupGracefulShutdown` seam (`packages/api/src/app/shutdown.ts` cleanup-task API). Currently neither is called anywhere in `api/` — close the gap in the same task.

---

## 2. Remaining mongoose surface (exhaustive, verified by `rg`)

### 2.1 `packages/data-schemas` — deletions

- **`src/models/`** — all 38 model factories + `models/index.ts` (`createModels`) + `plugins/tenantIsolation.ts` + `tenantIsolation.spec.ts` + `tenantIsolation.coverage.spec.ts`: **delete directory**. Remove `export { createModels } from './models'` (`src/index.ts:7`). RLS is the enforcement layer (p1-decisions §1); the plugin only ever guarded the mongoose models that die with it. `mongoMeili` is already gone (P5) — only prose mentions remain.
- **`src/schema/`** — all 39 files + the `schema/index.ts` barrel + `export * from './schema'` (`src/index.ts:5`): **delete directory**. Two extractions first:
  - `GENESIS_HASH` / `PLATFORM_CHAIN_KEY` (`schema/auditLog.ts:12,15`) → move to wherever P6 put the audit module (`clickhouse/` or `methods/auditLog.ts`); re-point `src/index.ts:55` and `methods/auditLog.ts:17`.
  - `ITransaction` (defined in `schema/transaction.ts`, re-exported by `types/transaction.ts:1`) → inline into `types/transaction.ts`.
  - `conversationPreset` (`schema/defaults.ts`) is consumed only inside `schema/` — dies with the directory (methods/conversation.ts derives `NORMALIZED` from `COLUMN_SETTERS`, not from it).
- **`src/types/*.ts`** — **keep every file, de-mongoose in place**: these are the live contract types (`IUser`, `IMessage`, …) imported across `api/` and `packages/api`. Drop `extends Document`, `Types.ObjectId` → `string`, delete all `from 'mongoose'` imports (verified in: accessRole, aclEntry, action, agent, agentApiKey, agentCategory, assistant, auditLog, balance, banner, chatProject, config, convo, favorite, file, group, index, mcp, memory, message, pluginAuth, prompts, role, session, share, skill, skillSync, systemGrant, token, transaction, user).
- **`src/methods/*.ts`** — type-level sweep: `mongoose.FilterQuery<IUser>` (`user.ts:164,457`), `QueryOptions` (`token.ts:3`), `Types` (`transaction.ts:3`, `userGroup.ts:1` — userGroup has runtime `instanceof Types.ObjectId` branches at :146,:177,:257,:263 that become dead once ids are plain strings: delete the branches), `UpdateWriteOpResult` (`userGroup.ts:8`), `_mongoose` factory params (`expressSession.ts:146` + whatever the P6 wave leaves). Replace `FilterQuery`-typed params with the explicit param-object types they actually accept (P0 rule, finally closable). Scrub "mongoose `.lean()` boundary cast" comments opportunistically, not exhaustively.
- **`src/utils/principal.ts`** — ObjectId-normalization helper (`new Types.ObjectId(principalId)`): **delete**; ids are uuid strings end-to-end. Fix consumers: `utils/index.ts` export, `packages/api/src/{acl/accessControlService,middleware/capabilities,admin/grants,types/index}.ts`.
- **`src/utils/retention.ts`** — `FilterQuery` import (line 1): the Mongo-filter helpers were slated for deletion in P5 §6 row 15; delete them now if still present, keep the PG `visibleConversationCondition`.
- **`misc/ferretdb/`** — 9 `.ferretdb.spec.ts` files (jest-ignored via `/misc/`): **delete directory**.
- **`README.md`** — rewritten for the drizzle/CH reality (mongoose examples throughout); package.json `keywords` drops `"mongoose"`.

### 2.2 `packages/api` — de-mongoose

Runtime value usage (each needs a real code change):

| File | Usage | Action |
|---|---|---|
| `acl/accessControlService.ts:1,11,19` | `Types` value, `ClientSession`/`DeleteResult` types, `constructor(mongoose)` | drop ctor param (P6 leftover), ids `string`, delete session/DeleteResult types (methods return typed counts already) |
| `mcp/registry/db/ServerConfigsDB.ts:1,104-109` + `mcp/registry/MCPServersRegistry.ts:147,174-181` | `constructor(mongoose)` + "mongoose instance is required" guard threaded from `api/server/services/initializeMCPs.js:1,30` | drop the param through the chain; `initializeMCPs.js` stops requiring mongoose |
| `shared-links/service.ts:1` + `shared-links/access.ts:9,19` | `mongoose` default import fed to `createMethods`/`AccessControlService`; `deps.mongoose` | drop; `api/server/middleware/canAccessSharedLink.js:1,4` stops requiring mongoose |
| `auth/refresh.ts:176` | `Types.ObjectId.isValid(options.userId)` gate | replace with a uuid validity check (`validate` from `uuid`) — semantics preserved (reject garbage before the DB read) |
| `skills/deployment.ts:27,667,727,730,1052` | `DEPLOYMENT_AUTHOR_ID = new Types.ObjectId('de91…')`, `stableObjectId(seed)` for deterministic ids | replace with deterministic UUIDs (uuidv5 over a fixed namespace, or the existing seed-hash truncated into uuid shape). Determinism across boots is load-bearing (dedupe + cursor tiebreakers, datastack §3); verify the skills tables' `author uuid` FK story for the synthetic author in-task (`db/schema/catalog.ts:383` is `FK users CASCADE` — the deployment path must seed/resolve a real system user or the column must be nullable; whichever the current passing suites rely on, keep) |
| `skills/sync/github.ts:29,803` | `SYSTEM_AUTHOR_ID = new Types.ObjectId('000…')` | same treatment (nil UUID is the natural replacement) |
| `agents/handlers.ts:2` | `Types` import (type positions) | type sweep |
| `telemetry/sdk.ts:7-8,318-319` | `MongoDBInstrumentation` + `MongooseInstrumentation` registered | delete both; add `@opentelemetry/instrumentation-pg` in the same change (span parity for the pg Pool) |
| `app/metrics.ts:6,171-345,471-486` | `instrumentMongooseQueryMetrics`, `mongoose_queries_total` / `mongoose_query_duration_seconds` collectors | delete (sole caller was `api/db/connect.js`); equivalent `pg` query metrics are a post-P7 follow-up, not in scope. Update `app/metrics.spec.ts`. Also finish the p1-decisions §3 logged cleanup: dead `'memory' | 'redis'` union + `isRedis` threading in `stream/`, stale `ioredisClient` JSDoc in `GenerationJobManager.ts` |
| `db/utils.ts` | `ensureRequiredCollectionsExist` — **zero consumers** (verified) | delete file |

Type-only imports (mechanical sweep, `Types.ObjectId`→`string`, `FilterQuery`→explicit param types, `ClientSession`→gone, `DeleteResult`→`{ deletedCount: number }` local type, `AnyBulkWriteOperation`→domain type): `admin/{config,grants,groups,roles,skills,users}.ts`, `agents/{initialize,resources,skillFiles,skills}.ts`, `apiKeys/{handlers,middleware,permissions,service}.ts`, `app/service.ts`, `auth/openid.ts`, `files/agents/auth.ts`, `middleware/capabilities.ts`, `prompts/format.ts`, `skills/{handlers,import,skillStates}.ts`, `types/{error,principal,prompts}.ts` (`error.ts` types errors as `MongooseError` — retype against the PG error shape / `isUniqueViolation`).

### 2.3 `api/` (JS) — remnants after §1

JSDoc/comment-only mongoose refs to scrub: `server/services/PermissionService.js` (~15 `@param {mongoose.…}` lines + dead `session` param plumbing at :62,:72,:119 — `withTransaction` is already the real mechanism at :850), `server/services/PluginService.js:115`, `server/routes/prompts.js:505`, `server/services/Files/process.js:722`, `typedefs.js:861,903,1758`. `api/test/jestSetup.js:25` (dummy `MONGO_URI`) and `api/test/.env.test.example` die in T5/T6.

**Gate for §2:** `rg -l "mongoose|mongodb" api packages --glob '!node_modules' --glob '!*.md'` → empty.

---

## 3. Test-harness debt (every remaining mongodb-memory-server boot)

Rewire pattern = p2-conventions §7 (already proven; `api/jest.config.js` and `packages/api/jest.config.mjs` both run the PG globalSetup today): `createTestDb()` + `setDbForTests(t.app)` per file, `seedUser` for FK-real users, `truncateAllTables` between tests, assertions unchanged.

| # | File | Disposition |
|---|---|---|
| 1 | `api/app/clients/tools/util/handleTools.test.js` | rewire — replace `User` model `.save()` (:57,:105) with DAL `createUser`/`seedUser`; PluginService writes are PG already |
| 2 | `api/cache/banViolation.spec.js` | rewire — ban store is PG-backed keyv; drop the memory server, keep the `~/models` mock |
| 3 | `api/server/controllers/UserController.spec.js` | rewire — replace the `mongoose.models.Group` mock internals (:48-49) with DAL userGroup methods |
| 4 | `api/server/index.spec.js` | rewire — replace `process.env.MONGO_URI = mongoServer.getUri()` (:158) with `createTestDb()` + `DATABASE_URL`/`setDbForTests` injection before requiring the server module |
| 5 | `api/server/index.metrics.spec.js` | rewire — same as #4; also loses the mongoose-metrics assertions deleted in §2.2 |
| 6 | `api/server/routes/__tests__/mcp.spec.js` | rewire — drop `require('~/db/models')` (:178) + memory server; registry/DB paths are PG |
| 7 | `api/server/routes/__tests__/messages-delete.spec.js` | rewire — IDOR assertions stay verbatim; seed via DAL `saveMessage` instead of a hand-built mongoose `Message` model (:97) |
| 8 | `api/server/routes/agents/__tests__/responses.spec.js` | rewire — heaviest suite (12 mongoose refs); seed via DAL |
| 9 | `api/server/services/GraphApiService.spec.js` | rewire — mongo is incidental (boot deps); if no DB assertion remains after dropping it, keep as unit test without DB |
| 10 | `api/strategies/appleStrategy.test.js` | rewire — `User.deleteMany` (:75) → `truncateAllTables`; real `findUser`/`createUser` on PG |
| 11 | `api/test/migrate-orphaned-agent-files.spec.js` | **delete** with its script (§4) |
| 12 | `config/__tests__/migrate-prompt-permissions.spec.js` | **delete** with its script; also delete `config/jest.config.js`, root `test:config` script (`package.json:74`), and the `npm run test:config` step in `.github/workflows/config-review.yml:88` (nothing else remains under `config/__tests__/`) |
| 13 | `config/__tests__/migrate-shared-link-permissions.spec.js` | **delete** (same PR as #12) |
| 14 | `packages/api/src/middleware/balance.spec.ts` | rewire — seed balances via DAL/drizzle rather than a raw `balanceSchema` model |
| 15 | `packages/data-schemas/src/models/plugins/tenantIsolation.spec.ts` + `.coverage.spec.ts` | **delete** with the plugin (§2.1); RLS coverage lives in the `*.tenant.spec.ts` suites |
| 16 | `packages/data-schemas/src/methods/auditLog.spec.ts` | P6 wave's responsibility; T2 only verifies it no longer references mongodb-memory-server |
| 17 | `e2e/setup/start-server.js` | rewire — replace the MongoMemoryServer fallback (:141) + `MONGO_URI` plumbing with embedded-postgres via `@librechat/data-schemas/testing` setup (+ ephemeral CH / `CLICKHOUSE_TEST_URL`), exporting `DATABASE_URL` to the spawned server |
| 18 | `packages/data-schemas/jest.config.mjs:12` comment ("mongodb-memory-server suites are unaffected") | scrub; drop `mongodb-memory-server` devDependency (§6) |

`dal.characterization.spec.ts` is already on the PG harness; its `import mongoose` exists only to satisfy the factory signature and dies with the P6 param drop.

**Known gap (found in final verification, 2026-07-18):** the mock-config Playwright suite was missing from this inventory — `e2e/specs/mock/{db.ts,permissions,shared-links,model-spec-skills,agent-file-ownership}.spec.ts` still import the (now uninstalled) `mongodb` driver and seed via raw Mongo collections. `e2e/setup/start-server.js` (#17) plus `setup/env.ts`/`setup/record.js` are fully de-mongoed; the mock specs need a PG/DAL rewire as a follow-up task before `playwright.config.mock.ts` can run again. The default e2e config (`testIgnore: ['**/mock/**']`) is unaffected.

**Gate:** `rg -l "mongodb-memory-server|MongoMemoryServer" .` (excluding lockfiles) → empty; `cd api && npx jest`, `cd packages/api && npx jest`, `cd packages/data-schemas && npx jest` all green.

---

## 4. `config/*.js` CLI scripts (28 files; 21 touch Mongo incl. connect.js)

Port pattern: drop `mongoose`/`createModels`; use `~/models` DAL (PG) or drizzle via `getDb()`; `config/connect.js` becomes a 10-line "assert `DATABASE_URL`, warm `getDb()` with `SELECT 1`" helper; every script ends with `closeDb()` before `silentExit` (pool keeps the process alive otherwise). Scripts run tenant-less (`''` tenant) — correct for single-tenant; cross-tenant admin ops wrap in `runAsSystem`.

**Port (13 + helper)** — all referenced in root `package.json` scripts (create-user :31, invite-user :32, list-users :33, reset-password :34, ban-user :35, delete-user :36, update-banner :37, delete-banner :38, add-balance :13, set-balance :14, list-balances :15, user-stats :16, reset-terms :97, plus `b:balance`/`b:list-balances` :95-96):
`connect.js` (rewrite), `add-balance.js`, `ban-user.js`, `create-user.js`, `delete-banner.js`, `delete-user.js`, `invite-user.js`, `list-balances.js`, `list-users.js`, `reset-password.js`, `reset-terms.js`, `set-balance.js`, `update-banner.js`, `user-stats.js` (raw `User.find({})`/message counts → SQL counts via DAL/drizzle).

**Delete (5)** — upstream Mongo-era migrations, forbidden by the hard-fork stance (datastack §0), plus their `package.json` entries (lines 98, 100-111) and specs (§3 #11-13):
`migrate-agent-permissions.js`, `migrate-prompt-permissions.js`, `migrate-shared-link-permissions.js`, `migrate-terms-timestamp.js`, `migrate-orphaned-agent-files.js`.

**No DB — untouched:** `deployed-update.js`, `flush-cache.js` (already Redis/Mongo-free), `helpers.js`, `jest.config.js` (deleted per §3 #12), `packages.js`, `prepare.js`, `smart-reinstall.js`, `stop-backend.js`, `update.js`, `test-subdirectory-setup.sh`, `translations/`. Pre-existing wart, fix opportunistically: `package.json:30` references nonexistent `config/upgrade.js`.

---

## 5. Env + infra

### 5.1 `.env.example`
- Delete lines 17-31 (`MONGO_URI`, `MONGO_MAX_POOL_SIZE`, `MONGO_MIN_POOL_SIZE`, `MONGO_MAX_CONNECTING`, `MONGO_MAX_IDLE_TIME_MS`, `MONGO_WAIT_QUEUE_TIMEOUT_MS`, `MONGO_AUTO_INDEX`, `MONGO_AUTO_CREATE`).
- Add in their place: `DATABASE_URL=postgresql://librechat_app:librechat_app@127.0.0.1:5432/librechat`, `MIGRATE_DATABASE_URL=postgresql://librechat:librechat@127.0.0.1:5432/librechat`, optional `SKIP_DB_MIGRATIONS=`. `CLICKHOUSE_URL/USER/PASSWORD/DATABASE` + `SEARCH_RECONCILE_INTERVAL_MS` already exist (:551-557) — no change.
- `api/test/.env.test.example`: replace the Mongo test-URI note with PG/CH test-env notes (`DATABASE_URL` unused under the jest harness; `CLICKHOUSE_TEST_URL` optional).

### 5.2 `docker-compose.yml`
- Delete service `mongodb` (image `mongo:8.0.20`, `./data-node` bind, `--noauth`); `api.depends_on` → `postgres`, `clickhouse`, `rag_api`; delete `MONGO_URI` env; add `DATABASE_URL=postgresql://librechat_app:librechat_app@postgres:5432/librechat` + `MIGRATE_DATABASE_URL=postgresql://librechat:librechat@postgres:5432/librechat`; drop `mongodb,chat-mongodb` from both NO_PROXY lines (keep `clickhouse`, add `postgres`).
- **Consolidate PG (datastack §4)**: replace `vectordb` (pg15) with one service `postgres`: image `pgvector/pgvector:<current 0.8.x>-pg17` (pgvector build satisfies both app DB and rag_api), `POSTGRES_USER=librechat`, `POSTGRES_PASSWORD=librechat`, `POSTGRES_DB=librechat`, named volume `pgdata`, init script mounted at `/docker-entrypoint-initdb.d/` that `CREATE DATABASE rag_api` (rag_api's tables live in their own DB on the same instance). `rag_api` env → `DB_HOST=postgres`, `POSTGRES_DB=rag_api`, creds as above. Drop volume `pgdata2`; keep `ch_data`.
- Healthchecks: `postgres`: `pg_isready -U librechat`; `clickhouse`: `wget -qO- http://localhost:8123/ping`; make `api.depends_on` use `condition: service_healthy`.
- `deploy-compose.yml`: identical swaps (mongodb service :70-78, MONGO_URI :22, NO_PROXY :29,:32, vectordb :91-99, rag DB_HOST :103).
- `docker-compose.override.yml.example`: delete the mongo-express block (:63-76) and the "MONGODB v4.4.18 for older CPUs" block (:77+); update the header service-name list (:9).
- `.devcontainer/docker-compose.yml`: mongodb service + `MONGO_URI` → postgres + clickhouse equivalents.

### 5.3 Helm (`helm/librechat`)
Meilisearch is already gone from the chart (verified — no meili keys anywhere). Remaining:
- `Chart.yaml:31-34`: delete the bitnami `mongodb` dependency.
- `values.yaml:366-380`: delete the `mongodb:` block. Add `librechat.databaseUrl`/`existingSecret` style values for `DATABASE_URL`, `MIGRATE_DATABASE_URL`, `CLICKHOUSE_URL/USER/PASSWORD/DATABASE`. **DECIDED: no bundled PG/CH subcharts** — the remote model is ClickHouse Cloud + Managed Postgres (goals.md); the chart consumes external endpoints via secret refs (mirror the PR-phase Redis-subchart removal).
- `templates/configmap-env.yaml:12-14`: delete the `MONGO_URI` wiring; add the DATABASE_URL/CLICKHOUSE wiring (URL values with creds belong in a Secret template, not the ConfigMap). Sweep `_helpers.tpl` for `mongodb.service.nameOverride`.
- `langfuseFanout` Redis stays (sanctioned external sidecar, datastack §7/PR).

### 5.4 CI (`.github/workflows`)
- `docker-smoke.yml:82-122`: replace the `mongo:8.0.20` container + `MONGO_URI` env with `postgres` (pgvector image) + `clickhouse-server` containers and `DATABASE_URL`/`MIGRATE_DATABASE_URL`/`CLICKHOUSE_URL` — this workflow becomes the automated §8 boot smoke.
- `backend-review.yml:227`: delete `MONGO_URI: ${{ secrets.MONGO_URI }}` (PG/CH harnesses are self-contained; the CH binary install step :370-374 already exists).
- `agents-integration-tests.yml`: job name/comments still say "in-process MongoDB" (:4,:24) — the specs run on the PG harness now; rename + scrub.
- `config-review.yml:88`: drop `npm run test:config` (§3 #12).

### 5.5 rag_api note
No rag_api code change: only `DB_HOST`/`POSTGRES_DB` env re-point to the consolidated instance. Future option (not P7): CH `vector_similarity` to remove rag_api's DB entirely.

---

## 6. Dependencies + lockfiles

| package.json | Remove |
|---|---|
| `api/package.json` | deps: `mongoose` (:100), `mongodb` (:99), `express-mongo-sanitize` (:75), `@opentelemetry/instrumentation-mongodb` (:57), `@opentelemetry/instrumentation-mongoose` (:58); devDeps: `mongodb-memory-server` (:133) |
| `packages/api/package.json` | deps: `@langchain/langgraph-checkpoint-mongodb` (:162 — zero imports remain, verified); devDeps: `mongodb`; peerDeps: `mongodb`, `mongoose`, both otel mongo instrumentations. Add: `@opentelemetry/instrumentation-pg` (§2.2) |
| `packages/data-schemas/package.json` | deps: `mongoose` (:104); devDeps: `mongodb-memory-server` (:90); keyword `"mongoose"` (:114) |
| root | nothing to remove (verified) |

- Regenerate `package-lock.json` with `npm install`; recreate the root `node_modules/drizzle-orm` symlink afterwards (p1-handoff wrinkle 1 — every install wipes it).
- **`bun.lock`: delete** (stale since PR-phase, no bun binary in this environment; p1-decisions §3 logged it). Leave the `b:*` scripts — bun regenerates a lockfile on demand if anyone ever uses them.

---

## 7. Client-contract guard (`packages/data-provider`)

Verified: zero structural Mongo assumptions in types/endpoints/data-service — `_id`-named fields are `string`-typed (frozen names, UUID values per datastack §3). Exactly three **sanctioned** edits, none visible to the client:

1. `src/utils.ts:11-20` `SENSITIVE_ENV_VARS`: remove `MEILI_MASTER_KEY`, `MONGO_URI`, `REDIS_URI`, `REDIS_PASSWORD` (all dead); add `DATABASE_URL`, `MIGRATE_DATABASE_URL`, `CLICKHOUSE_URL`, `CLICKHOUSE_PASSWORD`. Update `specs/utils.spec.ts`.
2. `src/config.ts:852-905` `checkpointerTypeSchema = z.enum(['mongo','memory'])`: rename `'mongo'` → `'postgres'` (operator-facing librechat.yaml enum, not client API; verify `client/src` doesn't reference it — expected zero) and update `packages/api/src/agents/checkpointer.ts:315-331` (`type: 'mongo'` historical mapping) + JSDoc.
3. Comment scrub (`accessPermissions.ts:24`, `types/mcpServers.ts:8`, `types/skills.ts:10,367`, `types/assistants.ts:306` — "ObjectId" wording only).

**Gate:** `git diff packages/data-provider/src` shows only the three items above; `npm run build:data-provider` green; client bundle untouched (`git diff client/` empty).

---

## 8. Post-cutover boot smoke (Definition of Done for the whole phase)

Environment: fresh empty PG (pgvector-pg17) + fresh CH, **no mongo container running anywhere on the machine** (`! pgrep mongod`), `.env` = §5.1 values, `SEARCH=true`.

1. `npm run backend` → log order: migrations applied → `SELECT 1` ok → search schema ensured → seed complete → `Server listening`; `/health`, `/livez`, `/readyz` all 200.
2. `POST /api/auth/register` → 200; `POST /api/auth/login` → JWT + refresh cookie.
3. `POST /api/convos/import` with a small conversation JSON (exercises `bulkSaveConvos`/`bulkSaveMessages` + CH dual-write); `GET /api/convos` lists it.
4. Within ~2s: `GET /api/messages?search=<known term>` and `GET /api/convos?search=` return the hit; `GET /api/search/enable` → `true`.
5. `GET /api/admin/audit-log` (admin creds) lists the register/login entries with a verifying hash chain (CH-backed).
6. Restart the process against the same DBs: idempotent re-migration + re-seed, login still valid (PG session/refresh), search still serves.
7. Sweeps: `rg -il "mongo|meili" api/ packages/*/src client/src config/ helm/ docker-compose*.yml deploy-compose.yml .env.example` → empty (case-insensitive, docs/lockfiles excluded); full monorepo `npm run build` + all workspace jest suites green; e2e suite green on the rewired `start-server.js`.

Automate 1-6 as the rewritten `docker-smoke.yml` where practical.

---

## 9. Work decomposition (6 bounded tasks)

| Task | Scope (sections) | Depends on | Gate |
|---|---|---|---|
| **T1 boot** | §1: delete `api/db/*`, `experimental.js`, mongo-sanitize + shim; add `migrateDatabase()`/`pingDb()` to data-schemas + startup sequence + shutdown wiring; `api/models/index.js` tidy | P6 wave merged | server boots on empty PG+CH with no mongod running; kill -TERM closes pools cleanly |
| **T2 data-schemas de-mongoose** | §2.1: types rewrite, schema/ + models/ + tenantIsolation + ferretdb deletion, constant/type moves, methods type sweep, principal/retention utils, README | P6 wave merged (else absorbs param drop) | `rg -l mongoose packages/data-schemas/src` → empty; `npx jest` green; build green |
| **T3 packages/api de-mongoose** | §2.2 tables + §2.3 JSDoc scrub; telemetry/metrics swap; checkpointer `'postgres'` rename half of §7.2 | T2 (types) | `rg -l "mongoose|mongodb" packages/api/src api` → empty; suites green |
| **T4 CLI scripts** | §4: port 13 + connect.js, delete 5 migrations + specs + script entries + `config/jest.config.js` + config-review.yml step | T1 (connect helper), T2 | each ported script runs against the compose stack; `npm run create-user` end-to-end |
| **T5 harness rewires** | §3 rows 1-10, 14, 17, 18 | T1-T3 | §3 gate |
| **T6 env/infra/deps/contract** | §5 all, §6 all, §7 items 1+3 | T1-T5 (final) | §8 smoke, full green board |

Sequencing: (T1 ∥ T2) → T3 → (T4 ∥ T5) → T6. Every task ends with zero TS/ESLint diagnostics and no new `any`/`as unknown as` (CLAUDE.md). Deletions outside this memo's inventory require updating this memo first.
