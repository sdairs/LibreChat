# P2 Methods-Port Conventions (BINDING for all P2 domain agents)

Status: design complete (2026-07-17). Parents: `plans/p2-schema.md` (table specs — BINDING), `plans/p1-handoff.md` (db API), `plans/p1-decisions.md` (RLS mechanism, harness, sanctioned behavior changes). Verified against `methods/index.ts`, `db/client.ts`, `src/testing/*`, `models/plugins/mongoMeili.ts`, `api/models/index.js`, `api/jest.config.js`, `dal.characterization.spec.ts`.

---

## 1. Factory contract — `methods/index.ts` stays UNTOUCHED

**DECIDED: feasible, mandatory.** `createMethods(mongoose, deps)` is called from 4 sites (`api/models/index.js:6`, `packages/api/src/apiKeys/service.ts:79`, `packages/api/src/mcp/registry/db/ServerConfigsDB.ts:108`, `packages/api/src/acl/accessControlService.ts:20`), all passing a live mongoose instance; cross-domain wiring is plain function injection (`getMessages`, `removeAllPermissions`, `getSoleOwnedResourceIds`, …) which is store-agnostic.

- Ported domain files keep their exported `createXMethods(mongoose: typeof import('mongoose'), deps?)` signature **verbatim**; the body simply stops using `mongoose` (rename the param `_mongoose`). Method names, param lists, and return types stay the P0-hardened surface — sole signature change allowed: `session?: ClientSession` trailing params become `db: DbClient = getDb()` (§4).
- `methods/index.ts` is edited only by the final P2 cleanup agent (drop the `_mongoose` params everywhere at once).
- **Never capture the db at factory/module scope.** Bind per call: `db: DbClient = getDb()` default parameter, or `getDb()` inside the method body. This is what makes the test bridge (§7) work.
- Coupled domains port in the same PR: `message`+`conversation`(+`chatProject` stats writes) — they share injected deps and transactions; `transaction`+`spendTokens`+`tx` balance rewrite is one unit (P2(e)); `prompt`+`promptGroup`; `skill`+`skillFile`+`skillSync`.

## 2. Return-shape mapping (PG row → lean-doc parity)

Every domain file defines pure `toXDoc(row)` mappers at the top of the file (no new files). Shared single-pass helper in **new `db/docs.ts`**: `stripNulls<T>(obj)` — deletes `null`-valued keys in one pass (lean docs omit absent fields).

Rules, in order applied inside `toXDoc`:
1. **Renames**: `row.userId` → `user`, `row.id` → `_id` (uuid **string**); domain-specific column↔contract renames per p2-schema (`agents.agent_id` → `id` client field, etc.). `author`, `createdAt`, `updatedAt` keep their names.
2. **`_id` is always present** on returned docs as the uuid string (api code calls `._id.toString()` — works on strings). Mandatory-contract `_id` domains: conversationTag, chatProject, prompt, promptGroup, skillNode. Each agent greps `api/` for `Types.ObjectId(` / `.equals(` on their domain's ids (2 files use `Types.ObjectId(` in `api/server`) and fixes those call sites in the same PR.
3. **Dates stay `Date` objects** (drizzle `timestamp` default mode) — never ISO strings; route-layer JSON serialization is unchanged.
4. **null vs missing**: `stripNulls` last, so optional columns read as absent (Mongo-lean parity). Exceptions where a literal `null` is part of today's read contract (e.g. `expiredAt: null` after un-temporary) are re-added explicitly after `stripNulls`, with a one-line comment.
5. **JSONB subdocs** come back parsed; type them at the column with `.$type<T>()` using existing `packages/data-provider` types (`TConversation`, `TPreset`, subdoc shapes) — never `Record<string, unknown>`, never `as unknown as`.
6. **Settings merge (conversations/presets)**: read = `stripNulls({ ...(row.settings ?? {}), ...mappedColumns })` — normalized columns win. Write = shared `splitSettings(payload)` partition using a `const NORMALIZED = new Set([...])` built from the column list (authoritative key set = `conversationPreset` in `schema/defaults.ts`); unknown keys go into `settings`. `$unset` of a settings key = `settings - 'key'` jsonb operator; `$unset` of a column = `SET col = NULL`. A round-trip test (`saveConvo(x)` → `getConvo` deep-equals today's shape) is required.
7. `__v` is gone; do not fabricate it. Hidden columns (§1.9 of p2-schema): default selects use the exported `public<Table>Columns` object; opt-in reads name sensitive columns explicitly (parity with `select: false` + `+password`).

## 3. Error semantics (codified from today's methods)

- **Wrapped-throw pattern stays**: read/list/delete methods that today `catch → logger.error → throw new Error('Error getting X')` keep the exact same wrapper messages (api relies on messages in a few log paths; cheap to preserve).
- **Not-found = `null`**, never throw: `findUser`, `updateUser`, `getConvo`, `deleteGroup`, `saveConvo` with `noUpsert`, etc. Port `findOneAndUpdate(new:true)` misses as `UPDATE … RETURNING` → 0 rows → `null`.
- **Duplicate-key**: Mongo `code === 11000` → PG SQLSTATE `23505`. Shared guard in `db/docs.ts`: `isUniqueViolation(err): boolean` (checks `err.code === '23505'`, walking `err.cause` — drizzle wraps driver errors). Site-by-site:
  - Race-idempotency catches (systemGrant.ts:310, config.ts:188, role.ts:274/542, favorite.ts, auditLog.ts:99, skillSync.ts:287/318, mcpServer retry loop): replaced by `ON CONFLICT DO NOTHING/DO UPDATE` per the p2-schema §3 table — **delete the catch**, don't translate it.
  - saveMessage dup-key fallback (message.ts:233) and transaction.ts:284 CAS retry: **deleted** (upsert/atomic rewrite make them unreachable — p2-schema §2e, §3).
  - skill.ts:1080 fabricates `code = 11000` as a thrown contract for name conflicts: keep the throw, set **both** `code = 11000` and `sqlState = '23505'` during P2 (callers checked in the skill PR; drop 11000 in the final cleanup if nothing reads it).
  - **Preset conflict rule** (p2-schema §3): `ON CONFLICT (preset_id, tenant_id) DO UPDATE … WHERE presets.user_id = excluded.user_id`; 0 rows returned ⇒ throw a conflict `Error` (today: dup-key propagates). Do not silently no-op.

## 4. Transactions — trailing `DbClient` executor

`session?: ClientSession` params (userGroup ~18 sites, config 4, share, prompt-pair, ACL grant/revoke) become a trailing `db: DbClient = getDb()`. Internal helpers take `db: DbClient` **required**.

- Orchestration: `withTransaction(async (tx) => { … })` (re-asserts `SET LOCAL app.tenant_id` — never `db.transaction` directly on the singleton).
- Methods that need internal atomicity but may already be inside a caller's txn use a new shared helper in `db/client.ts` (**P2(b) agent adds**):

```ts
export function inTransaction<T>(db: DbClient, fn: (tx: DbTransaction) => Promise<T>): Promise<T> {
  if (db instanceof PgTransaction) return fn(db);
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config(${TENANT_GUC}, ${resolveTenantGuc()}, true)`);
    return fn(tx);
  });
}
```

Worked example — the userGroup `.session()` thread (today: `queryGroupIds(memberId, session)` → `groupsQuery.session(session)`):

```ts
async function queryGroupIds(memberId: string, db: DbClient = getDb()): Promise<string[]> {
  const rows = await db.select({ id: groups.id }).from(groups)
    .where(sql`${memberId} = ANY(${groups.memberIds})`);
  return rows.map((r) => r.id);
}
// caller (ACL grant/revoke orchestration):
await withTransaction(async (tx) => {
  const ids = await queryGroupIds(memberId, tx);
  await removeMemberById(groupId, memberId, tx);
});
```

`api/server/services/PermissionService.js` gets its mongoose-session block replaced by `withTransaction` imported from `@librechat/data-schemas` (export it from `src/index.ts` — see §7); the JS wrapper stays thin. Delete `utils/transactions.ts` (`supportsTransactions`) in the P2(b) PR (last consumer). `readPrimary` replica hints are dropped (single PG; no replica read routing).

## 5. Meili-sync transition (P2(c) until P5)

The P0 helpers (`mongoMeili.ts:899-998`) are **mongoose-shaped**: they need a `Model` (schema attribute list + `_meiliIndex` write-back via `model.updateOne({_id})`) and hydrated docs (`toJSON()`, `$locals`, `$isDefault`, `_id`). A pure adapter is **insufficient**: (a) `indexDocument` writes `_meiliIndex` back to Mongo — with an adapter's `_id: undefined`, mongoose strips the key and `updateOne({}, …)` would hit an arbitrary doc; (b) `removeFromSearch` re-queries Mongo for ids, which is empty once data lives in PG.

**DECIDED: minimal helper change in `mongoMeili.ts`, done once by the P2(c) agent** (plugin + statics still die wholesale in P5):
1. Replace the doc input with a structural type — no mongoose `Document`:
   ```ts
   export interface SearchSyncDoc {
     messageId?: string; conversationId?: string; title?: string;
     text?: string; content?: unknown; unfinished?: boolean;
     isTemporary: boolean; expiredAt: Date | null;
   }
   ```
   `preprocessForIndex` consumes the object directly (no `toJSON()`); visibility check collapses to `doc.isTemporary === false && hasActiveExpiration(doc.expiredAt)` — PG columns are NOT NULL/explicit, so the `$isDefault`/`$locals` legacy-flag machinery is deleted with the change.
2. Delete `_meiliIndex` bookkeeping entirely; always `index.updateDocuments([obj], { primaryKey })` (Meili upserts by primary key — add/update split unnecessary).
3. Removal helpers take explicit ids: `removeMessagesFromSearch(messageIds: string[])`, `removeConversationsFromSearch(conversationIds: string[])`. DAL supplies them from `DELETE … RETURNING message_id/conversation_id` (removal may now run after the DB delete — the before-delete ordering existed only because the helper re-queried Mongo).
4. Attribute lists become static consts (the `meiliIndex: true` fields from schema/message.ts + schema/convo.ts) instead of `collectAttributesToIndex(model.schema)`.
5. Read path: ported `searchMessages`/`getConvosByCursor(search)` stop calling the `Model.meiliSearch` static; add standalone `searchMessagesIndex(q, opts)` / `searchConversationsIndex(q, opts)` in `mongoMeili.ts` wrapping the Meili client directly (ids only — hydrate=false semantics); the DAL hydrates from PG by returned ids. `nextCursor: null` for message search is preserved.

Ported `saveMessage`/`saveConvo` build the `SearchSyncDoc` from the RETURNING row (`text` = the new `search_text` column value) and keep calling the sync helpers exactly where P0 placed them. Mongo-era `|`-escaping in `preprocessForIndex` is deleted (§0 datastack).

## 6. Mongoose coexistence during P2

- `models/index.ts` / `createModels` are **untouched all of P2**; ported domains' mongoose models stay registered (types, unported domains, and `collectAttributesToIndex` until the §5 change lands).
- Direct `mongoose.models.X` sites in api/ (inventoried: `UserController.js:139-140` MCPServer/AclEntry, `SkillStatesController.js:19` Skill, `routes/accessPermissions.js:136` SharedLink, `routes/share.js:60,497` Conversation/SharedLink, `api/db/indexSync.js` Message/Conversation, `services/start/migration.js`): **each domain PR ports the sites touching its models to DAL methods** (add a typed method if none fits). Exceptions left alone: `indexSync.js` (dies in P5), `start/migration.js` (dies in P3).
- `tenantIsolation` plugin: stays registered; ported domains simply bypass it (RLS replaces it). Do not unregister per-domain. Its coverage specs stay green because unported models still flow through it.
- **May be deleted per-domain**: dead code inside the rewritten method file (dup-key handlers, CAS loop, `supportsTransactions` calls, `$unset` raw migrations per p2-schema, mongo-era domain specs being replaced). **Waits for final P2 cleanup**: `_mongoose` params, `utils/tenantBulkWrite.ts` (after last consumer). **Waits for P5**: `mongoMeili.ts` plugin body, `_meiliIndex` schema fields. **Waits for P7**: `schema/*.ts`, `models/*.ts`, `createModels`, mongoose deps.

## 7. api-workspace test bridge (PG-backed methods under api/ jest)

`getDb()` memoizes a singleton `TenantDb` built from `DATABASE_URL` on **first call** (`db/client.ts:123-135`) — env-var timing is not a reliable hook. **DECIDED: explicit injection.**

- **P2(a) agent adds to `db/client.ts`** (and re-exports from `src/index.ts` alongside `getDb`, `withTransaction`, `inTransaction`, `DbClient`, `getInsertTenantId`):
  ```ts
  export function setDbForTests(handle: TenantDb | undefined): void { singleton = handle; }
  export async function closeDb(): Promise<void> { const s = singleton; singleton = undefined; await s?.end(); }
  ```
  Main-entry export guarantees CJS module-state sharing with method code (same dist bundle). `closeDb()` is for app/CLI shutdown, **not** tests (a test's `drop()` already ends the injected pools; double-`end()` throws).
- **P2(a) agent adds package plumbing**: tsdown entries + package.json subpath export `"./testing"` → `src/testing/index.ts` barrel (`createTestDb`, `TestDb`, `truncateAllTables`, `seedUser`) and `"./testing/setup"` / `"./testing/teardown"` for jest. `embedded-postgres` is a root devDependency — hoisted, resolvable from api/. Verify with a smoke assertion `getDb() === t.app.db` after injection (guards against chunk-duplicated module state).
- **api/jest.config.js** gains `globalSetup: '<rootDir>/test/pgSetup.js'` / `globalTeardown: '<rootDir>/test/pgTeardown.js'` — 2-line CJS shims requiring `@librechat/data-schemas/testing/setup|teardown`. Runs unconditionally (~700ms once per suite); Mongo suites are unaffected and keep their per-file memory server.
- **Per ported-domain api spec file**:
  ```js
  const { setDbForTests } = require('@librechat/data-schemas');
  const { createTestDb } = require('@librechat/data-schemas/testing');
  let t;
  beforeAll(async () => { t = await createTestDb(); setDbForTests(t.app); });
  afterAll(async () => { setDbForTests(undefined); await t.drop(); });
  ```
  Per-file DB isolation matches today's memory-server-per-file; jest workers never share a DB. dist must be rebuilt (`npm run build`) after data-schemas changes before running api jest.
- **Seeding**: new `src/testing/seed.ts` — `seedUser(db, overrides?): Promise<string>` inserting a real `users` row (FKs are real now; the Mongo habit of synthetic `user_<uuid>` strings breaks on `user_id uuid NOT NULL REFERENCES users`). Role/accessRole/category seeds = call the ported `initializeRoles`/`seedDefaultRoles`/`ensureDefaultCategories` once P2(b)/(f) land.
- **Reset between tests**: `truncateAllTables(t)` helper in `testing/db.ts` (admin-pool `TRUNCATE … RESTART IDENTITY CASCADE` over all public tables — app role can't truncate, superuser can). Use in `beforeEach` where specs previously `dropDatabase()`d.
- **Teardown / open handles**: every pool created must be ended in `afterAll` (`t.drop()` ends app + raw pools and force-drops the DB); never leave a `setDbForTests` binding pointing at ended pools (reset to `undefined` first). globalTeardown stops the cluster.

## 8. Test-port rules per domain

- Rewrite the domain's mongo specs **in place** (same file names): keep every behavioral assertion (upsert idempotency, cursor wire shapes, ACL semantics, count/position arithmetic); change only the boot block (per §7), id fixtures (24-hex `hexId()` → `newId()`), and FK-satisfying seeds (`seedUser`). Specs call the domain factory directly (`createUserMethods(mongoose)` — param unused) rather than full `createMethods`.
- Tenant specs (`*.tenant.spec.ts`, `aclEntry.parity.spec.ts`) become RLS assertions: use `t.rawPool` for unwrapped visibility checks, `runAsSystem` for cross-tenant, and `t.app.setConfigCount()` where wrapper-behavior is the subject. Tests MUST run as `librechat_app` (harness default) or RLS is silently inert (p1-handoff §5).
- **`dal.characterization.spec.ts` stays on Mongo** until every method it exercises is PG-backed. **Flip criteria**: waves (a), (c), (e) merged AND no method it calls still reads `mongoose.models`. Then a **dedicated agent** (not a domain agent) flips its boot to the PG harness and updates fixtures; all assertions must pass unchanged **except the two sanctioned behavior changes** (p1-decisions §3):
  1. `getConvosByCursor` gains the `id` tiebreaker — cursor payload members named `_id` become `id` (uuidv7 string), base64-JSON wire shape preserved (p2-schema §1.8).
  2. `getMessagesByCursor` loses its second-precision lossy cursor — full ms-precision `created_at` values.
  No third change is permitted without updating this memo.

## 9. Code conventions

- **Locations**: table defs in `db/schema/{auth,access,chat,catalog,ledger,misc}.ts` (p2-schema §1.1), pattern = `pgTable(name, { …cols, tenantId: tenantIdColumn(), …timestamps() }, (t) => [ …indexes, tenantPolicy() ]).enableRLS()` (see `misc.ts` kv as the exemplar); re-export from `db/schema/index.ts`. Method rewrites stay in `methods/<domain>.ts`. Shared: `db/docs.ts` (`stripNulls`, `isUniqueViolation`), `db/client.ts` (`inTransaction`, `setDbForTests`, `closeDb`).
- **No `any`, no `as unknown as`**, no `Record<string, unknown>` where a data-provider type exists; jsonb columns get `.$type<T>()`. All TS/ESLint diagnostics resolved. Import order per CLAUDE.md (packages by ascending length, `import type` blocks, locals by descending length).
- **Inserts**: every `.values()` object includes `tenantId: getInsertTenantId()` (mandatory — RLS `WITH CHECK` rejects the `''` default under a real tenant, p1-decisions §1). Multi-row inserts too. PKs come from `pk()`/`newId()`; never `gen_random_uuid()`.
- **Timestamps**: rely on `timestamps()`/`$onUpdate`; explicit values in the payload win (bulk/import). The two deliberate no-bump sites (p2-schema §1.4) set `updated_at = <existing>` explicitly.
- **Forbidden**: constructing or importing a raw `pg` Pool in methods; referencing `current_setting('app.tenant_id')` in method SQL; `tenant_id` in any UPDATE SET payload; cross-tenant reads outside `runAsSystem`; `sql.raw` with interpolated values (always the `sql` tag); dynamic imports; capturing `getDb()` at module/factory scope; new looping passes over rows that `toXDoc` could absorb (single-pass mapping).
- **Migrations**: `db:generate` then hand-review — expression/partial indexes, `NULLS NOT DISTINCT`, and policies must match p2-schema exactly (drizzle-kit exotic-DDL caveat). If the kit CLI can't resolve drizzle-orm, recreate the root `node_modules/drizzle-orm` symlink (p1-handoff wrinkle 1) — never `npm install`. Migrations are append-only.

---

## Per-domain Definition of Done

1. Drizzle tables in the assigned `db/schema/*.ts` file match p2-schema column-for-column, index-for-index (incl. partial/expression indexes and `tenantPolicy()` + `.enableRLS()`); generated migration hand-reviewed and appended.
2. `createXMethods` signature unchanged (`_mongoose` param retained); `methods/index.ts` untouched; no method captures `getDb()` at factory scope.
3. `toXDoc` mappers give lean-doc parity: `_id` string, renamed refs (`user`, contract names), `Date` objects, `stripNulls`, documented null exceptions; conversations/presets settings round-trip test green.
4. Upserts/atomic ops use the exact ON CONFLICT targets and SQL shapes from p2-schema §3; dup-key catches deleted, not translated; `isUniqueViolation` used where a conflict is still a contract.
5. Former `session?:` params are `db: DbClient = getDb()`; multi-write flows use `withTransaction`/`inTransaction`; no nested singleton transactions.
6. Every INSERT sets `tenantId: getInsertTenantId()`; no GUC references, no raw pools, no `tenant_id` in UPDATE payloads.
7. (message/convo only) Sync to search via the §5 reworked helpers with `SearchSyncDoc` built from RETURNING rows; removals pass explicit id arrays; search reads hydrate from PG.
8. api/ direct `mongoose.models.<MyModel>` sites and `Types.ObjectId(`/`.equals(` call sites for this domain ported in the same PR.
9. Domain specs rewritten per §8 on the PG harness (factory-direct, `seedUser`, `truncateAllTables`, non-owner role); tenant specs assert RLS; suite has no open-handle warnings.
10. `dal.characterization.spec.ts` still green on Mongo (untouched) unless you are the designated flip agent.
11. `cd packages/data-schemas && npx jest <domain>` green; `npm run build` green; zero TS/ESLint diagnostics; no `any`/`as unknown as` introduced.
12. Deletions limited to §6's per-domain allowance; everything else logged for the final P2 cleanup agent.
