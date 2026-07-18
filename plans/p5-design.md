# P5 Design — ClickHouse Search + Meili Deletion (BINDING)

Status: design complete, DDL live-validated on ClickHouse 26.7.1.575 (2026-07-17).
Parents: `plans/datastack.md` §6 (BINDING, two amendments below), §7 row P5; `plans/goals.md`; `plans/p2-schema.md` (messages/conversations shapes, `search_text`); `plans/p2-conventions.md` §5 (SearchSyncDoc helpers — current code verified); `plans/p1-decisions.md` §2 (CH harness).
Verified against post-P2 source (branch `datastack`, HEAD `3e306c4d9`). Line refs are current-code anchors — re-anchor on symbols if drifted.

**Amendments to parent plans (both empirically forced):**
1. **datastack §6 DDL bug**: `convos_search` was specified with `INDEX idx_title text TYPE text(…)` — column `text` does not exist on that table and 26.7 rejects the CREATE (UNKNOWN_IDENTIFIER, reproduced live). Corrected DDL below indexes `title`.
2. **Module location**: the clickhouse module lives in **`packages/data-schemas/src/clickhouse/`**, not `packages/api/src/clickhouse/` (datastack §6 / p1-decisions dep table said packages/api). Rationale in §3. `@clickhouse/client ^1.23.1` becomes a `packages/data-schemas` dependency (not yet in the lockfile — real install needed).

ClickHouse-skill rules applied throughout (cited inline): `schema-pk-cardinality-order`, `schema-partition-start-without`, `schema-types-lowcardinality`, `schema-types-avoid-nullable`, `insert-async-small-batches`, `insert-batch-size`, `insert-mutation-avoid-update`, `insert-mutation-avoid-delete`, `insert-optimize-avoid-final`, `query-index-skipping-indices`; clickhouse-js-node-coding conventions (query_params always — template-literal interpolation is a **SQL injection** risk; `command()` + `wait_end_of_query: 1` for DDL; `JSONEachRow` inserts; `close()` on shutdown).

---

## 1. Module: `packages/data-schemas/src/clickhouse/`

| File | Contents |
|---|---|
| `client.ts` | lazy singleton, env wiring, `searchEnabled()`, `pingSearch()`, test injection, shutdown |
| `ddl.ts` | DDL statements + `ensureSearchSchema(database?)` |
| `rows.ts` | `MessageSearchRow`, `ConvoSearchRow`, `SearchRemovalKey`, `SearchSyncDoc` (moved from mongoMeili.ts, unchanged shape) |
| `sync.ts` | `insertAsync`, `syncMessagesToSearch`, `syncConversationToSearch`, `removeMessagesFromSearch`, `removeConversationsFromSearch`, `purgeConversationsFromSearch` |
| `queries.ts` | `searchMessagesIndex`, `searchConversationsIndex` |
| `reconcile.ts` | `reconcileSearchIndexes()` |

### 1.1 Client (`client.ts`)

```ts
import { createClient } from '@clickhouse/client';
import type { ClickHouseClient } from '@clickhouse/client';

let singleton: ClickHouseClient | null | undefined;

export function searchEnabled(): boolean {
  return isEnabled(process.env.SEARCH) && Boolean(process.env.CLICKHOUSE_URL);
}

export function getClickHouse(): ClickHouseClient | null {
  if (singleton !== undefined) return singleton;
  if (!searchEnabled()) return (singleton = null);
  singleton = createClient({
    url: process.env.CLICKHOUSE_URL,
    username: process.env.CLICKHOUSE_USER ?? 'default',
    password: process.env.CLICKHOUSE_PASSWORD ?? '',
    database: process.env.CLICKHOUSE_DATABASE ?? 'librechat',
    application: 'librechat',
    clickhouse_settings: { date_time_input_format: 'best_effort' },
  });
  return singleton;
}

export function setClickHouseForTests(client: ClickHouseClient | null | undefined): void { singleton = client; }
export async function closeClickHouse(): Promise<void> { const c = singleton; singleton = undefined; await c?.close(); }
export async function pingSearch(): Promise<boolean> {
  const c = getClickHouse();
  if (!c) return false;
  return (await c.ping()).success;   // ping() never throws (skill: reference/ping.md)
}
```

- Env: `CLICKHOUSE_URL` (e.g. `http://localhost:8123`), `CLICKHOUSE_USER` (default `default`), `CLICKHOUSE_PASSWORD` (default `''`), `CLICKHOUSE_DATABASE` (default `librechat`). `SEARCH` stays the sole feature gate (replaces `meiliEnabled` = MEILI_HOST+KEY+SEARCH at `mongoMeili.ts:95-101`).
- `date_time_input_format: 'best_effort'` is a client-level default (overridable per call — skill note); validated: ISO-8601 `Z` strings from `Date.toISOString()` parse and store the correct UTC instant on 26.7.
- `closeClickHouse()` wired into the same shutdown path as `closeDb()` (`api/server/index.js` SIGTERM handling; not test teardown — tests own their clients).

### 1.2 `insertAsync` + error/backpressure policy

```ts
export async function insertAsync<T>(table: string, rows: T[], wait: 0 | 1 = 0): Promise<void> {
  const client = getClickHouse();
  if (!client || rows.length === 0) return;
  try {
    await client.insert({
      table, values: rows, format: 'JSONEachRow',
      clickhouse_settings: { async_insert: 1, wait_for_async_insert: wait },
    });
  } catch (error) {
    logger.error(`[clickhouse] insert into ${table} failed; reconciliation will self-heal`, error);
  }
}
```

- Per `insert-async-small-batches`: search writes are turn-end single/few-row inserts → server-side async_insert buffering, `wait_for_async_insert: 0` fire-and-forget (search writes); reconciliation backfill and P6 audit pass `wait = 1`.
- **Backpressure policy: none app-side.** The async-insert buffer is the absorber; one awaited HTTP roundtrip per turn (ack of receipt only). No app queue, no retry loop (delete Meili's 3×-exponential-backoff pattern, `mongoMeili.ts:490-506`). Failures are logged and abandoned — CH search data is derived and wholesale-rebuildable; reconciliation (§4) self-heals. `insertAsync` **never throws**: a search outage must never fail `saveMessage`.
- Date serialization: all `DateTime64(3)` values sent as `date.toISOString()` (validated). `JSONEachRow` is sanctioned for these row sizes (`insert-format-native` matters for bulk streams, not per-turn rows; the 1M bench script may use larger batches but stays JSONEachRow for simplicity).

### 1.3 Typed rows (`rows.ts`)

```ts
export interface MessageSearchRow {
  message_id: string; conversation_id: string; user_id: string;
  tenant_id: string; sender: string; text: string;
  updated_at: string;            // ISO-8601, best_effort-parsed
  is_deleted: 0 | 1;
}
export interface ConvoSearchRow {
  conversation_id: string; user_id: string; tenant_id: string;
  title: string; tags: string[]; updated_at: string; is_deleted: 0 | 1;
}
export interface SearchRemovalKey { messageId?: string; conversationId: string; userId: string; }
```
`SearchSyncDoc` moves here verbatim from `mongoMeili.ts:761-772` (imports in `methods/message.ts:8`, `methods/conversation.ts` re-pointed).

### 1.4 Exports

Package index (`src/index.ts`) re-exports **only** the api-facing surface: `ensureSearchSchema`, `reconcileSearchIndexes`, `pingSearch`, `closeClickHouse`, `searchEnabled`, `removeMessagesFromSearch`, `removeConversationsFromSearch` (the last two are the P4-sweeper seam). Sync/query helpers stay package-internal, exactly like today's mongoMeili helpers (verified: not exported from index.ts).

---

## 2. DDL + migration mechanism

### 2.1 Final DDL (validated on 26.7.1.575; production copies of these strings live in `ddl.ts`)

```sql
CREATE DATABASE IF NOT EXISTS {db};

CREATE TABLE IF NOT EXISTS {db}.messages_search
(
    message_id      UUID,
    conversation_id UUID,
    user_id         UUID,
    tenant_id       LowCardinality(String) DEFAULT '',
    sender          LowCardinality(String),
    text            String,
    updated_at      DateTime64(3),
    is_deleted      UInt8 DEFAULT 0,
    INDEX idx_text text TYPE text(tokenizer = splitByNonAlpha) GRANULARITY 1
)
ENGINE = ReplacingMergeTree(updated_at, is_deleted)
ORDER BY (tenant_id, user_id, conversation_id, message_id);

CREATE TABLE IF NOT EXISTS {db}.convos_search
(
    conversation_id UUID,
    user_id         UUID,
    tenant_id       LowCardinality(String) DEFAULT '',
    title           String,
    tags            Array(String),
    updated_at      DateTime64(3),
    is_deleted      UInt8 DEFAULT 0,
    INDEX idx_title title TYPE text(tokenizer = splitByNonAlpha) GRANULARITY 1   -- AMENDED: was `text`, column doesn't exist
)
ENGINE = ReplacingMergeTree(updated_at, is_deleted)
ORDER BY (tenant_id, user_id, conversation_id);
```

Rule compliance: ORDER BY ascends in cardinality tenant→user→convo→message and is exactly the filter set (`schema-pk-cardinality-order`, `schema-pk-prioritize-filters`); no `PARTITION BY` (`schema-partition-start-without` — FINAL cost is already bounded by the (tenant,user) prefix); `LowCardinality` on tenant/sender only (`schema-types-lowcardinality`); no `Nullable`, defaults instead (`schema-types-avoid-nullable`); text skip-index GRANULARITY 1 per §6 (`query-index-skipping-indices`).

Live-validated behaviors (throwaway db `p5_spike`, dropped): CREATEs parse; `hasAnyTokens(text, ['a','b'])` **and** `hasAnyTokens(text, 'raw query string')` both work (string needle is tokenized server-side — pass the user's raw query, no app-side tokenizing; `tokens(s, 'splitByNonAlpha')` exists if ever needed); newer-version row replaces under FINAL; same-key `is_deleted=1` row hides the record under FINAL; lightweight `DELETE` with `lightweight_deletes_sync = 0` returns immediately and settles asynchronously (~<1s locally); HTTP `param_*` binding works with `{u:UUID}`/`{q:String}`/`{n:UInt32}`; ISO-`Z` input under best_effort stores correct UTC; `GROUP BY user_id` + `count()`/`max(updated_at)` over FINAL dedups correctly (tombstones excluded from counts).

### 2.2 Mechanism — idempotent startup DDL, no versioned runner (DECIDED)

- `ensureSearchSchema(database = env default)` in `ddl.ts` runs the statements via `client.command({ query, clickhouse_settings: { wait_end_of_query: 1 } })` (skill convention for DDL). Called from `api/server/index.js` startup (before the first reconciliation pass, replacing the `indexSync()` call site) and from the test harness per test database. CLI alternative rejected: one more operator step with zero benefit on a single-instance deployment.
- **`CREATE … IF NOT EXISTS` is sufficient; a versioned runner is rejected.** Justification: (a) two derived tables, wholesale-rebuildable from PG — the escape hatch for any future breaking shape change is `DROP TABLE` + `ensureSearchSchema()` + reconciliation full-backfill, no migration history needed; (b) hard fork, greenfield — no legacy shapes to step through; (c) ClickHouse DDL is non-transactional, so a versioned runner can't give atomicity anyway, only bookkeeping; (d) additive evolution appends `ALTER TABLE … ADD COLUMN IF NOT EXISTS` / `ADD INDEX IF NOT EXISTS` statements to the same idempotent list in `ddl.ts`. P6 adds `audit_log` to this list (audit is CH-TTL-retained, also rebuild-tolerant per its own chain-verify semantics).
- Database naming: `CLICKHOUSE_DATABASE`, default **`librechat`**. Tests: per-file `s_<uuid8>` databases on the ephemeral server (§7). Compose: default database via env.

---

## 3. Dual-write insertion points (exact, post-P2)

### 3.1 Writer location (DECIDED): data-schemas-internal clickhouse module, direct import swap

Every producer and consumer of search sync lives in `packages/data-schemas` after P2: `methods/message.ts`, `methods/conversation.ts`, `methods/share.ts` import the helpers by relative path (`~/models/plugins/mongoMeili`), and P6's `methods/auditLog.ts` is also a data-schemas method. `packages/api` depends on data-schemas, never the reverse — a `packages/api/src/clickhouse/` module would be unreachable from the call sites without an injection seam (`setSearchWriter()` wired at startup), which buys nothing and breaks data-schemas' own integration tests (they'd need the real writer from a package they can't depend on). **Decision: no injection; the clickhouse module is data-schemas code; call sites change only their import path.** This also satisfies CLAUDE.md ("database-specific shared logic goes in `packages/data-schemas`"). `packages/api`/`api` consume the exported surface (§1.4). p1-decisions' dep-table row (`@clickhouse/client` → packages/api) is amended accordingly.

### 3.2 Visibility rule (§6 parity — MUST HOLD)

`isSyncableDoc` stays verbatim (`mongoMeili.ts:811-812`): `doc.isTemporary === false && (expiredAt == null || expiredAt > now)`. Change of consequence: **non-syncable docs on a save/update path emit a tombstone row** (same ORDER BY key, `updated_at = new Date()`, `is_deleted: 1`) instead of Meili `deleteDocument` — covers the visible→temporary/expired flip. Rows never syncable (fresh temporary saves) short-circuit to no write at all only when no prior version can exist is NOT knowable cheaply — always emit the tombstone; it is one async row and keeps the logic branch-free. `unfinished` messages are skipped entirely (today's rule, `mongoMeili.ts:884`).

**Tombstones require the full ORDER BY key.** ReplacingMergeTree replaces only rows with identical `(tenant_id, user_id, conversation_id[, message_id])` — therefore every removal path must supply `SearchRemovalKey` tuples, and delete RETURNING clauses are extended from `{ messageId }` to `{ messageId, conversationId, userId }` (`tenant_id` from `getInsertTenantId()`).

### 3.3 Insertion-point table (each row = one code change; helper names preserved so call sites are import swaps unless noted)

| Site (current code) | Today | P5 action |
|---|---|---|
| `saveMessage` — `methods/message.ts:493` | `syncMessagesToSearch([toSearchDoc(row)])` | same call; helper now builds `MessageSearchRow` (text = `row.searchText`, updated_at = `row.updatedAt.toISOString()`) → `insertAsync('messages_search', …)`; non-syncable → tombstone row |
| `recordMessage` — `message.ts:607` | same | same |
| `updateMessage` — `message.ts:654` | same | same |
| `updateMessageText` — `message.ts:616-629` | **no sync (P2 gap** — mongoose-era `post('updateOne')` hook did sync**)** | add `.returning()` + `syncMessagesToSearch([toSearchDoc(row)])` |
| `bulkSaveMessages` — `message.ts:555-561` | **no sync** (Mongo bulkWrite bypassed hooks; indexSync covered it) | add `.returning(<search columns>)` + one batched `syncMessagesToSearch(rows)` — closes the import-pipeline gap instead of waiting a reconciliation cycle |
| `deleteMessagesSince` — `message.ts:697-708` | `removeMessagesFromSearch(ids)` | RETURNING extended to keys; helper inserts tombstone rows via `insertAsync` (small, branch-of-conversation-sized) |
| `deleteMessages` — `message.ts:774-782` | `removeMessagesFromSearch(ids)` | split: filter contains `conversationId`/`conversationIds` → `purgeConversationsFromSearch(ids, { messagesOnly: true })` = lightweight `DELETE FROM messages_search WHERE conversation_id IN ({ids:Array(UUID)})` (needs no keys; §6-validated); other filters (messageId, unfinished, user-purge) → tombstones from extended RETURNING |
| `saveConvo` — `conversation.ts:624` | `syncConversationToSearch(toConversationSearchDoc(row))` | same call; **drop the title-unchanged skip** (`mongoMeili.ts:909-921` does a Meili `getDocument` read-before-write — with CH an async insert is cheaper than the read; ReplacingMergeTree dedups) |
| `upsertBulkConvo` (from `bulkSaveConvos`) — `conversation.ts:869-877` | **no sync** | extend `.returning()` + `syncConversationToSearch` per row (import path) |
| `deleteConvos` — `conversation.ts:1151` | `removeConversationsFromSearch(conversationIds)` | helper becomes lightweight `DELETE FROM convos_search WHERE conversation_id IN (…)`; the paired `deleteMessages({conversationIds, user})` call at `:1156` triggers the messages_search purge — **ownership rule: `deleteMessages` purges `messages_search`, `deleteConvos` purges `convos_search`; never both tables from one method** (prevents double DELETEs) |
| `deleteNullOrEmptyConversations` — `conversation.ts:387` | no-op convo delete | nothing to wire |
| shared links (`methods/share.ts`) | read-only consumer | no writes |
| **P4 sweeper seam** (`onSearchExpired`) | not yet built | sweeper's `deleteExpired` for `messages`/`conversations` must `RETURNING message_id/conversation_id, user_id` and call the exported `removeMessagesFromSearch` / `removeConversationsFromSearch` (tombstone inserts — the §6 "sweeper emits is_deleted tombstones" rule). Exported from the package index for whichever workspace hosts the sweeper. |

Lightweight-DELETE settings on purge paths: `clickhouse_settings: { lightweight_deletes_sync: 0 }` via `client.command` — fire-and-forget like inserts, wrapped in the same never-throw catch. Mutation-avoidance rules honored: request path is insert-only except conversation-scoped bulk purges (occasional, exactly the sanctioned use — `insert-mutation-avoid-delete`); no `ALTER UPDATE` anywhere (`insert-mutation-avoid-update`); no `OPTIMIZE FINAL` ever (`insert-optimize-avoid-final`).

All queries/DDL use `query_params` binding — never template-literal interpolation of user/tenant/query strings (**SQL injection**), per the clickhouse-js skill.

---

## 4. Reconciliation job (replaces `api/db/indexSync.js`)

`reconcileSearchIndexes()` in `clickhouse/reconcile.ts` — a plain exported async fn, no self-scheduling (so the P4 sweeper can adopt it onto its cadence later; seam = the function).

Wiring: `api/server/index.js:115` and `api/server/experimental.js:204` replace `indexSync()` with:
```js
if (searchEnabledFn()) {
  await ensureSearchSchema();
  reconcileSearchIndexes().catch(...);           // startup pass (empty CH ⇒ full backfill)
  setInterval(() => reconcileSearchIndexes().catch(...), RECONCILE_MS).unref();
}
```
`SEARCH_RECONCILE_INTERVAL_MS` env, default `600000` (10 min). Single instance ⇒ no FlowStateManager lock (the `MEILI_SYNC` flow machinery dies); a module-level `running` boolean guards overlap.

Runs under `runAsSystem` (cross-tenant), grouping both sides by `(tenant_id, user_id)`.

PG side (one query per table; `messages` uses the `(user_id, updated_at)` index from p2-schema):
```sql
SELECT tenant_id, user_id, count(*)::int AS n,
       (extract(epoch FROM max(updated_at)) * 1000)::bigint AS max_u
FROM messages
WHERE is_temporary = false AND (expired_at IS NULL OR expired_at > now())
GROUP BY tenant_id, user_id;
-- conversations: identical shape on conversations
```

CH side (epoch-ms projection avoids server-timezone string comparison — validated that `max(updated_at)` renders in server tz):
```sql
SELECT tenant_id, user_id, count() AS n,
       toUnixTimestamp64Milli(max(updated_at)) AS max_u
FROM messages_search FINAL
GROUP BY tenant_id, user_id
-- convos_search: identical shape
```

Diff rules per (tenant, user):
- PG group missing in CH, or `n` differs, or `max_u` differs (exact ms equality — CH stores PG's `updated_at` verbatim) → **rebuild the user slice**: `DELETE FROM messages_search WHERE tenant_id = {t:String} AND user_id = {u:UUID}` with `lightweight_deletes_sync: 1` (background job — wait so the re-insert can't race the mutation snapshot), then keyset-batch PG reads (visibility predicate above, `ORDER BY id`, batch 10 000 — `insert-batch-size`) inserted with `insertAsync(…, wait = 1)`.
- CH group with no PG group → **orphan**: same lightweight DELETE, no re-insert. This also mops up FK-CASCADE user deletions that bypass the DAL delete methods entirely.

Per-user wholesale rebuild is deliberately chosen over row-level diffing: slices are small (ORDER BY prefix), the data is derived, and it deletes the entire `_meiliIndex`-bookkeeping mental model. FINAL in the aggregate is acceptable for a 10-min background job; if the 1M bench (§7) shows otherwise, fall back to `GROUP BY` over an inner `argMax(is_deleted, updated_at)` dedup subquery (no FINAL).

Deleted with this: `api/db/indexSync.js` (+`.spec.js`), `api/db/utils.js#batchResetMeiliFlags` (+`.spec.js`), `config/reset-meili-sync.js`, `_meiliIndex` everywhere, `MEILI_SYNC_*`/`MEILI_NO_SYNC` envs, the `MEILI_SYNC` flow lock. Manual full-rebuild story: `DROP TABLE` in `clickhouse client` + restart (startup pass rebuilds) — no dedicated CLI script.

---

## 5. Endpoint re-pointing (all four)

Common read shape (both id-lookups; `query_params`, validated live):
```sql
SELECT message_id FROM messages_search FINAL
WHERE tenant_id = {t:String} AND user_id = {u:UUID} AND hasAnyTokens(text, {q:String})
ORDER BY updated_at DESC LIMIT {n:UInt32}
-- convos: SELECT conversation_id FROM convos_search FINAL WHERE … hasAnyTokens(title, {q:String}) …
```
`{q}` = raw user query string (server tokenizes with the index tokenizer — validated). `{t}` = `getInsertTenantId()` from ALS (CH has no RLS; **every** query carries explicit tenant+user predicates, mirroring the PG-side rule). `{n}` = `SEARCH_HIT_LIMIT = 100` const (supersedes Meili's implicit default of 20 — a strict superset of today's hits; page shapes below are unchanged). FINAL cost bounded by the `(tenant_id, user_id)` ORDER BY prefix (§6; `insert-optimize-avoid-final` — FINAL keyword, never OPTIMIZE). Recency ordering is behavior-preserving (datastack §6: today's results are already recency-ordered).

New reader signatures (replacing the Meili-shaped `SearchParams` opts): `searchMessagesIndex(q: string, opts: { user: string; limit?: number }): Promise<string[]>`, `searchConversationsIndex(q, opts)` same.

1. **`GET /api/messages?search`** — `api/server/routes/messages.js:53-96`. Route logic unchanged except `:54`: `db.searchMessages(search, { filter: \`user = "${user}"\` }, true)` → `db.searchMessages(search, { user })`. `methods/message.ts:841-852 searchMessages` keeps `{ hits, nextCursor: null }` (**`nextCursor` stays `null`** — frozen semantics) and its PG hydration via `getMessages({ messageIds })`; only `searchMessagesIndex` swaps to the CH query. Downstream `getConvosQueried` convoMap filtering + `getMessages` enrichment (`messages.js:58-94`) untouched.
2. **`GET /api/convos?search`** — `methods/conversation.ts:925-937` (`getConvosByCursor`). `searchConversationsIndex(search, { filter })` → `(search, { user })`; error log text `'Error during meiliSearch'` → `'Error during search'`. The returned ids keep feeding `inArray(conversations.conversationId, matchingIds)` inside the existing keyset pipeline — pagination, archived/tags/project filters, and `visibleConversationCondition()` (PG-side visibility re-check) all preserved.
3. **`GET /api/share?search`** — `methods/share.ts:752-768` (`getSharedLinks`; route `api/server/routes/share.js`). Same one-line swap to `{ user }`; empty-result and error-swallow branches unchanged (log text updated).
4. **`GET /api/search/enable`** — `api/server/routes/search.js`. Body becomes: `if (!isEnabled(process.env.SEARCH)) return res.send(false); return res.send(await pingSearch());` — `SEARCH` env remains the feature gate; `pingSearch()` is the CH health probe (`ping()` never throws). Meili import deleted.

PG hydration is identical to today in all four paths (ids → PG rows); no CH column is ever surfaced to the client.

---

## 6. Deletion inventory (verified against current tree)

| # | Item | Location (verified) | Action |
|---|---|---|---|
| 1 | mongoMeili plugin + legacy statics/hooks | `packages/data-schemas/src/models/plugins/mongoMeili.ts` (whole file: plugin lines 1-753; §5 helpers 754-975 reimplemented in `clickhouse/`) | delete file; move `SearchSyncDoc` to `clickhouse/rows.ts` |
| 2 | plugin application sites | `models/message.ts`, `models/convo.ts` (grep `mongoMeili`) | remove plugin registration + conditional wiring |
| 3 | plugin specs | `models/plugins/mongoMeili.spec.ts`, `mongoMeili.findOneAndUpdate.spec.ts` | delete |
| 4 | `_meiliIndex` schema fields + indexes | `schema/message.ts:100` (field), `:196` (`{_meiliIndex, isTemporary, expiredAt}` index); `schema/convo.ts:67` (index; convo field is plugin-`schema.add`ed) | delete |
| 5 | meiliLogger (both) | `packages/data-schemas/src/config/meiliLogger.ts` + export `src/index.ts:57`; `api/config/meiliLogger.js` (**already orphaned — zero requires**) | delete both + export line |
| 6 | startup Meili error catch | `api/server/index.js:396-403`, `api/server/experimental.js:448-453` (`'fetch failed'` → "Meilisearch error, search will be disabled") | delete the whole `fetch failed` branch in both |
| 7 | meilisearch dep | `api/package.json:96`, `packages/data-schemas/package.json:103` (`meilisearch ^0.38.0`) | remove; lockfile regen |
| 8 | MEILI_* env | `.env.example:549-559` (`MEILI_NO_ANALYTICS`, `MEILI_HOST`, `MEILI_MASTER_KEY`, `MEILI_NO_SYNC`) + `MEILI_SYNC_BATCH_SIZE`/`MEILI_SYNC_DELAY_MS`/`MEILI_SYNC_THRESHOLD` refs | replace block with `CLICKHOUSE_URL/USER/PASSWORD/DATABASE`, `SEARCH_RECONCILE_INTERVAL_MS`; `SEARCH` stays |
| 9 | compose | `docker-compose.yml`: service `meilisearch` (:62-72), `MEILI_HOST` env (:20), `meilisearch,chat-meilisearch` in NO_PROXY (:26,:29), bind mount `./meili_data_v1.35.1`; `deploy-compose.yml`: same (:23,:29,:32,:79-91) | delete; add `clickhouse` service (`clickhouse/clickhouse-server:26.7`, named volume `ch_data`, `CLICKHOUSE_URL=http://clickhouse:8123` on api, `clickhouse` in NO_PROXY) |
| 10 | helm Meili subchart | `helm/librechat/values.yaml` (MEILI keys), `templates/configmap-env.yaml` (MEILI_HOST wiring), `Chart.yaml` meilisearch dependency | delete (mirror of the PR-phase Redis-subchart removal) |
| 11 | indexSync | `api/db/indexSync.js`, `api/db/indexSync.spec.js`, re-export + require-order comment `api/db/index.js:5-13`, call sites `api/server/index.js:115`, `experimental.js:28,204` | delete; call sites become §4 wiring |
| 12 | batchResetMeiliFlags | `api/db/utils.js` (whole file — `batchResetMeiliFlags` + private `parseEnvInt` are its only exports), `api/db/utils.spec.js` | delete |
| 13 | reset script | `config/reset-meili-sync.js` + its `package.json` script entry | delete |
| 14 | test mocks on helpers | `methods/share.test.ts:9,22,25` (mocks `~/models/plugins/mongoMeili`), similar blocks in `message.spec.ts`, `conversation.spec.ts` | re-point mocks/imports to `~/clickhouse` or convert to real-CH integration per §7 |
| 15 | retention query helpers | `utils/retention.ts#buildRetentionVisibilityFilter`/`legacyPermanentExpirationFilter` — remaining consumers are only mongoMeili.ts + api/db/utils.js | delete the Mongo-filter helpers once #1/#12 land (keep the PG `visibleConversationCondition`) |
| 16 | Meili types in method files | `SearchParams` imports (`methods/message.ts:4`, share/conversation equivalents) | replaced by the new opts type |

**Stays**: `SEARCH` env (feature gate, `routes/search.js` + `client` via `/api/search/enable`); `messages.search_text` column (feeds CH; CDC-ready hedge, p2-schema §2c).

---

## 7. Test plan

### 7.1 Harness (implements the p1-decisions §2 CH seam — currently a comment at `testing/setup.ts:112-114`)

- `testing/setup.ts` (globalSetup): after PG boot — if `process.env.CLICKHOUSE_TEST_URL` is preset, use it (CI/local reuse); else spawn ephemeral `clickhouse server`: mkdtemp dir, free-port probe (reuse `freePort()`), write minimal XML (`path`, `http_port`, `tcp_port`, default user no password), `spawn('clickhouse', ['server', '--config-file', …])`, poll `GET /ping` until `Ok.` (~0.4s budget, 10s timeout), set `process.env.CLICKHOUSE_TEST_URL`, stash `{ proc, dir }` on `globalThis` beside the PG state. `testing/teardown.ts`: SIGKILL + rm tmpdir. CI installs the static binary (curl clickhouse.com/install script) — noted in the task card. The api-workspace jest shims (`test/pgSetup.js` → `data-schemas/testing/setup`) pick this up with zero changes.
- New `testing/search.ts` (exported via `./testing`): `createTestSearch(): Promise<TestSearch>` — creates database `s_<uuid8>` on `CLICKHOUSE_TEST_URL`, runs `ensureSearchSchema(dbName)`, builds a client bound to that db, calls `setClickHouseForTests(client)`, sets `SEARCH=true` for the file; `drop()` = `DROP DATABASE` + `close()` + `setClickHouseForTests(undefined)`. Per-file DB isolation mirrors `createTestDb()`. Helper `awaitSettled(fn, timeout)` for async-insert/async-delete visibility polling (inserts with `wait=0` and `lightweight_deletes_sync=0` are eventually visible).

### 7.2 Suites

| Suite | Coverage |
|---|---|
| `clickhouse/client.spec.ts` (unit) | disabled gate (no `CLICKHOUSE_URL` ⇒ helpers no-op, reads return `[]`), `insertAsync` settings (spy: `async_insert:1`, `wait_for_async_insert` 0/1), never-throws on injected failing client, `pingSearch` false on dead URL |
| `clickhouse/ddl.spec.ts` (real CH) | `ensureSearchSchema` idempotent (×2), `system.tables` engine/sorting-key assertions |
| `methods/search.integration.spec.ts` (real PG+CH) | dual-write: saveMessage→FINAL row with `search_text`; edit→replaced; temporary save→hidden; visible→temporary flip→tombstone hides; un-temporary→reappears; `deleteMessagesSince`→tombstoned; `deleteConvos`→both tables purged (settle-poll); `bulkSaveMessages`/`bulkSaveConvos`→rows present; `updateMessageText`→text updated; tenant/user scoping (user B never sees user A ids) |
| `clickhouse/reconcile.spec.ts` (real PG+CH) | empty CH→full backfill; deleted CH user-slice→rebuilt; CH orphan user→deleted; tampered `updated_at`→rebuilt; temporary/expired PG rows never backfilled |
| api e2e (api workspace, supertest per existing route-spec pattern) | the four endpoints with `SEARCH=true`: messages?search (hydrated shape, `nextCursor: null`), convos?search (keyset + search combined), share?search, /enable true/false (env off, server down) |

### 7.3 Scale validation (risk #6 closure)

Script `packages/data-schemas/scripts/searchbench.ts` (tsx; targets `CLICKHOUSE_URL`, own throwaway db):
1. Generate 1 000 000 `messages_search` rows — 200 users × 5 000 messages, ~40-word synthetic texts with a known term distribution (rare/medium/common), plus 5% tombstone versions; insert in 10 000-row batches (`insert-batch-size`), `wait=1`.
2. Warm, then 100 iterations each of: the §5 message query (random user × term class), the convo query, and the §4 reconciliation aggregates. Report p50/p95/p99.
3. **Acceptance**: search p95 ≤ 150 ms and p50 ≤ 50 ms warm on dev hardware; reconciliation aggregate ≤ 5 s. Miss ⇒ apply the documented mitigations in order: drop FINAL from the id-lookup + dedupe app-side by `(message_id, argMax(updated_at))`; only then revisit schema. Results recorded in the P5 PR description.

---

## 8. Work decomposition (orchestrator)

| Task | Scope | Depends on |
|---|---|---|
| **P5.1 clickhouse core** | add `@clickhouse/client ^1.23.1` to data-schemas (real install — not in lockfile); `client.ts`/`ddl.ts`/`rows.ts` (§1, §2); package-index exports; `client.spec.ts` unit tests (no live CH needed) | — |
| **P5.2 test harness seam** | `setup.ts`/`teardown.ts` CH spawn + `CLICKHOUSE_TEST_URL` fallback; `testing/search.ts` + `./testing` barrel; `ddl.spec.ts` as the harness proof; CI binary-install step | P5.1 |
| **P5.3 dual-write swap** | `sync.ts`; every §3.3 row: import swaps, RETURNING key extensions, the three gap fixes (updateMessageText, bulkSaveMessages, bulkSaveConvos), purge split + ownership rule, drop title-skip; move `SearchSyncDoc`; `search.integration.spec.ts`; re-point existing spec mocks | P5.1, P5.2 |
| **P5.4 read path + endpoints** | `queries.ts`; new `{user}` opts through `message.ts:841`/`conversation.ts:928`/`share.ts:754`; `routes/messages.js:54` opts; `routes/search.js` → `pingSearch`; api e2e specs | P5.1, P5.2 (parallel with P5.3) |
| **P5.5 reconciliation** | `reconcile.ts` (§4 SQL both sides, rebuild/orphan rules, overlap guard); replace `indexSync` wiring in `api/server/index.js` + `experimental.js` + `ensureSearchSchema()` startup call; `SEARCH_RECONCILE_INTERVAL_MS`; `reconcile.spec.ts` | P5.3 |
| **P5.6 Meili excision** | the entire §6 inventory (16 rows); lockfile regen; full build + both workspaces' suites green with `meilisearch` absent | P5.3, P5.4, P5.5 |
| **P5.7 scale validation** | `searchbench.ts`, run @1M, record numbers, apply mitigation ladder if thresholds missed | P5.3, P5.4 (parallel with P5.6) |

Sequencing: P5.1 → P5.2 → {P5.3 ∥ P5.4} → P5.5 → {P5.6 ∥ P5.7}. P4-sweeper handoff: the exported `removeMessagesFromSearch`/`removeConversationsFromSearch` + "extend deleteExpired RETURNING to (id, conversation_id, user_id)" note goes into the P4 task card.
