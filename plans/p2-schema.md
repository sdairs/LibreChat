# P2 Postgres Schema — Single Source of Truth

Status: design complete (2026-07-17). Governs all P2 Drizzle table definitions and DAL ports.
Parents: `plans/goals.md`, `plans/datastack.md` (§0 hard fork, §4 store assignment, §5 design decisions, §6 CH DDL).
Verified against: all 40 files in `packages/data-schemas/src/schema/` (incl. unregistered `categories.ts`), method query patterns in `packages/data-schemas/src/methods/`, `api/server/controllers/UserController.js` delete orchestration, `package-lock.json` (uuid@11.1.1 hoisted).

NB for implementers: source line refs below are approximate (±40 lines after P0 refactors) — anchor on symbol names, not line numbers. Adversarially reviewed against source 2026-07-17; corrections folded in.

Inventory: 38 collection-like schemas → **37 PG tables** (`auditLog` → ClickHouse in P6, never PG) **+ 2 new PG tables** (`express_sessions` P2a, `kv` P3) **+ 4 library-managed LangGraph tables** (P3). `defaults.ts` and `index.ts` are not collections.

---

## 1. Shared conventions (read first — every table spec assumes these)

### 1.1 Drizzle file layout (`packages/data-schemas/src/db/`)

| File | Contents |
|---|---|
| `db/schema/base.ts` | shared column helpers: `pk()`, `tenant()`, `timestamps()` |
| `db/schema/auth.ts` | P2(a): `users`, `sessions`, `tokens`, `keys`, `balances`, `express_sessions` |
| `db/schema/access.ts` | P2(b): `roles`, `access_roles`, `acl_entries`, `system_grants`, `groups`, `configs` |
| `db/schema/chat.ts` | P2(c): `conversations`, `messages`, `conversation_tags`, `chat_projects`, `presets`, `shared_links`, `tool_calls`, `memories`, `favorites` |
| `db/schema/catalog.ts` | P2(d): `files`, `agents`, `agent_api_keys`, `agent_categories`, `mcp_servers`, `actions`, `assistants`, `prompts`, `prompt_groups`, `skills`, `skill_files`, `skill_sync_credentials`, `skill_sync_statuses` |
| `db/schema/ledger.ts` | P2(e): `transactions` (balances live in auth.ts; (e) is the atomic rewrite, not a new table) |
| `db/schema/misc.ts` | P2(f)+P3: `banners`, `categories`, `plugin_auths`, `kv` |
| `db/schema/index.ts` | re-export all tables |
| `db/client.ts` | `pg` Pool + drizzle instance + AsyncLocalStorage tenant wrapper (RLS `SET LOCAL app.tenant_id` or `withTenant` helper — P1 spike decides; schema below works for both) |
| `db/ids.ts` | `export const newId = () => uuidv7()` |
| `packages/data-schemas/drizzle.config.ts` + `drizzle/` | drizzle-kit config + generated SQL migrations (hand-correct expression/partial indexes — drizzle-kit exotic-DDL caveat, §5 of datastack) |

### 1.2 Naming

- Table names: **snake_case plural** (`conversation_tags`, not `conversationTag`).
- Column names: **snake_case**, declared explicitly in Drizzle; TS property names stay camelCase and match today's DAL field names (minimizes ~200-method churn).
- Reserved-word columns kept and quoted (`"order"` on `presets`, `agent_categories`); `groups` is a valid PG table name.
- Client-contract field names (incl. literal `_id` on conversationTag/chatProject/prompt/promptGroup/skillNode) are **mapped in the DAL**, never in DDL.

### 1.3 Primary keys and IDs

- Every table: `id uuid PRIMARY KEY` — **app-side uuidv7** via Drizzle `.$defaultFn(newId)`. No `gen_random_uuid()` (v4 breaks cursor tiebreakers, §3/§5 of datastack).
- **uuidv7 package — DECIDED: `uuid` npm package, add explicit dep `"uuid": "^11.1.1"` to `packages/data-schemas`** (already resolves to 11.1.1 transitively in the lockfile; `v7()` shipped in uuid@10; v11's intra-ms monotonic sequencing preserves ObjectId-style insertion ordering — sufficient under the single-process deployment model). Import: `import { v7 as uuidv7 } from 'uuid'`.
- Client-facing ID columns are `uuid` type **only where values are genuine UUIDs**: `conversation_id`, `message_id`, `parent_message_id`, `preset_id`, `file_id`, `target_message_id`, `last_conversation_id`. `NO_PARENT` = nil UUID.
- **TEXT, not uuid** (verified prefixed/nanoid values): `agents.agent_id` (`agent_${nanoid()}`, v1.js:425), `shared_links.share_id` (`nanoid()`, share.ts:802), `assistants.assistant_id` (`asst_…`), `actions.action_id`, `mcp server names`, `memories.agent_id`, `conversations.agent_id/assistant_id`, `banners.banner_id`, `tool_calls.tool_id`, `files.temp_file_id`.

### 1.4 Timestamps

- `created_at timestamptz(3) NOT NULL DEFAULT now()`, `updated_at timestamptz(3) NOT NULL DEFAULT now()` on **every** table (including the 8 Mongo schemas without `timestamps: true`: session, balance, role, key, token, action, categories, memory — uniformity costs nothing, greenfield).
- **`updated_at` is app-managed — DECIDED**: Drizzle `.$onUpdate(() => new Date())`, **no DB triggers**. Reason: `bulkSaveMessages(overrideTimestamp)`, `saveConvo(createdAtOnInsert)`, and the import pipeline must set explicit timestamps; a trigger would fight them. Explicit values in the update payload always win. **Opt-out required for deliberate no-bump updates** (Mongo `{timestamps: false}` sites): `removeSkillsFromAgentAllowlists` (skill.ts:~1528) and the bulk project-membership refresh (conversation.ts:~522) must NOT bump `updated_at` (it feeds cursor ordering) — these ports bypass `$onUpdate` by setting `updated_at = <existing>` explicitly or using a raw update that omits the column.
- Precision 3 (ms) matches Mongo `Date` and CH `DateTime64(3)`.

### 1.5 tenant_id

- **Every table**: `tenant_id text NOT NULL DEFAULT ''`.
- Single-tenant value is `''`. Mongo's "field absent = platform scope" semantics (systemGrant, auditLog) map to `''` — update the `$exists: false` query sites accordingly.
- Works for both P1-spike outcomes: RLS policy `USING (tenant_id = current_setting('app.tenant_id', true))` or mandatory `withTenant()` DAL helper. Index column order below keeps `tenant_id` in the positions the Mongo indexes had it (usually last), which serves both approaches.

### 1.6 TTL replacement (11 Mongo TTL indexes → `P4 sweeper`)

Each gets a **partial index `WHERE <col> IS NOT NULL`** (except `sessions.expiration`/`tokens.expires_at`, NOT NULL → plain index) and a P4 sweeper rule. `expireAfterSeconds` offsets are part of the semantics — replicate exactly:

| # | Table.column | Mongo expireAfterSeconds | Sweeper predicate | CH tombstone? |
|---|---|---|---|---|
| 1 | `acl_entries.expired_at` | 0 | `expired_at < now()` | no |
| 2 | `agent_api_keys.expires_at` | 0 | `expires_at < now()` | no |
| 3 | `conversations.expired_at` | 0 | `expired_at < now()` | **yes → convos_search** |
| 4 | `keys.expires_at` | 0 | `expires_at < now()` | no |
| 5 | `messages.expired_at` | 0 | `expired_at < now()` | **yes → messages_search** |
| 6 | `sessions.expiration` | 0 | `expiration < now()` | no |
| 7 | `shared_links.expired_at` | 0 | `expired_at < now()` | no |
| 8 | `tokens.expires_at` | 0 | `expires_at < now()` | no |
| 9 | `tool_calls.expired_at` | 0 | `expired_at < now()` | no |
| 10 | `users.expires_at` | **604800** (unverified-user cleanup; verification `$unset`s it) | `expires_at + interval '7 days' < now()` | no |
| 11 | `files.expires_at` | **3600** (short-lived upload TTL) | `expires_at + interval '1 hour' < now()` | no |

App-swept retention fields (NOT Mongo TTL, already app logic — keep app-swept): `files.expired_at` (storage cleanup first, then row delete), auditLog retention (CH TTL/DELETE in P6). `express_sessions.expire` and `kv.expires_at` join the same P4 sweeper.

### 1.7 FK policy (greenfield, §0)

- `ON DELETE CASCADE` to `users(id)` for strictly user-owned rows: sessions, tokens, keys, balances, transactions, conversations, messages, conversation_tags, chat_projects, presets, shared_links, tool_calls, memories, favorites, files, agent_api_keys, plugin_auths, assistants, actions, agents(author), skills(author), skill_files(author), prompts(author), prompt_groups(author) — matches today's `deleteUser*` orchestration outcomes.
- `ON DELETE SET NULL` (column becomes nullable): `mcp_servers.author` (shared servers survive owner deletion — today only sole-owned servers are deleted, UserController.js:137-196), `acl_entries.granted_by`, `acl_entries.role_id`, `system_grants.granted_by`, `skill_sync_credentials.created_by/updated_by`, `prompt_groups.production_id`, `conversations.chat_project_id`.
- **No FK** (polymorphic or write-order hazard): `acl_entries.resource_id/principal_id`, `system_grants.principal_id`, `configs.principal_id`, `messages.conversation_id` (message upsert precedes convo upsert in the chat flow), `files.conversation_id/message_id`, `transactions.conversation_id/message_id`, `shared_links.message_ids[]`, `groups.member_ids[]` (external Entra ids).
- **P2 implementation directive**: with CASCADEs live, `deleteUserController` must be reordered — storage-backed cleanup (files S3/local objects, shared-link snapshots, MCP sole-owner logic, agent avatars) runs **before** `DELETE FROM users`, which becomes the final DB step. Today `db.deleteUserById` runs mid-sequence (UserController.js:371) — that ordering would leak storage under CASCADE.

### 1.8 Cursor pagination (§4(c))

- Keyset cursors keep their base64-JSON wire shape; `_id` payload members become `id` (uuidv7 string — time-ordered, preserving ObjectId-tiebreaker semantics).
- Canonical composite ORDER BY + index: `(sort_col DESC, updated_at DESC, id ASC)` — matches today's `{sortCol: -1, updatedAt: -1, _id: 1}` sorts.
- Per-endpoint semantics preserved exactly: message search `nextCursor` stays `null`; `getMessagesPaginated` keeps its single-field `created_at` cursor; convo cursor gains the id tiebreaker (documented upgrade, §4).

### 1.9 Types, enums, hidden fields

- Mongo String→`text`, Boolean→`boolean`, Date→`timestamptz(3)`, Mixed/subdoc/object-array→`jsonb`, [String]→`text[]` (uuid[] where values are UUIDs), ObjectId→`uuid`.
- Numbers: counts/positions/versions/permBits/tokens→`integer`; `bytes`→`bigint`; money/rate floats (`token_credits`, `rate`, `raw_amount`, `token_value`, `refill_amount`)→`double precision` (matches JS number semantics; revisit `numeric` only if a real precision bug appears).
- **Enum-ish strings stay `text`**; no PG ENUM types. CHECK-constraint candidates are listed per table — add only if cheap in the initial migration; never a blocker.
- `select: false` fields (users.password/totp_secret/backup_codes/pending_*, agent_api_keys.key_hash, skill_sync_credentials.encrypted_token/token_hash, messages nothing): Drizzle has no select:false — convention: each table with hidden columns exports a `public<Table>Columns` object; default reads use it, opt-in reads name the sensitive columns explicitly.
- Email: **no citext**. App-side lowercase+trim (normalization already exists, `methods/user.ts:128-146`; port mongoose `lowercase: true` into `createUser`/`updateUser`), plain `UNIQUE (email, tenant_id)`. Optional `CHECK (email = lower(email))` as a belt.
- Mongoose maxlength/regex validators move to DAL-level validation (already duplicated in methods for skills); CHECK candidates noted per table.

### 1.10 Transactions

- Drizzle `db.transaction(async (tx) => …)` replaces mongoose sessions. Convention: **every DAL method accepts an optional trailing executor param** `db: DbClient = defaultDb` where `type DbClient = NodePgDatabase<Schema> | PgTransactionClient` — this is the port of the ~18 `.session()` threads in `methods/userGroup.ts` and 4 in `methods/config.ts`, plus the ACL grant/revoke transaction (PermissionService.js:720-902). Delete `utils/transactions.ts` (`supportsTransactions` probe).

---

## 2. Table specs

Legend: PK = `id uuid PK $defaultFn(uuidv7)`; TS = `created_at`/`updated_at` per §1.4; TEN = `tenant_id text NOT NULL DEFAULT ''`. All three implied on every table, not repeated in column lists. `NULL` means nullable, no default.

---

### 2a. auth.ts — P2(a)

#### users

| column | type | null/default |
|---|---|---|
| name | text | NULL |
| username | text | NOT NULL DEFAULT '' (app-lowercased) |
| email | text | NOT NULL (app-lowercased+trimmed) |
| email_verified | boolean | NOT NULL DEFAULT false |
| password | text | NULL — **hidden** |
| avatar | text | NULL |
| provider | text | NOT NULL DEFAULT 'local' |
| role | text | NOT NULL DEFAULT 'USER' |
| google_id, facebook_id, openid_id, openid_issuer, saml_id, ldap_id, github_id, discord_id, apple_id | text | NULL (9 columns) |
| plugins | jsonb | NULL (untyped array) |
| two_factor_enabled | boolean | NOT NULL DEFAULT false |
| totp_secret | text | NULL — **hidden** |
| backup_codes | jsonb | NULL — **hidden** (`[{codeHash,used,usedAt}]`) |
| pending_totp_secret | text | NULL — **hidden** |
| pending_backup_codes | jsonb | NULL — **hidden** |
| refresh_token | jsonb | NULL (`[{refreshToken}]` subdoc array, §5 JSONB-initially) |
| expires_at | timestamptz | NULL — TTL #10 (unverified-user sweep, +7d offset) |
| terms_accepted | boolean | NOT NULL DEFAULT false |
| terms_accepted_at | timestamptz | NULL |
| personalization | jsonb | NOT NULL DEFAULT '{}' (`{memories: bool}`) |
| favorites | jsonb | NOT NULL DEFAULT '[]' (`[{agentId,model,endpoint,spec}]`) |
| skill_states | jsonb | NOT NULL DEFAULT '{}' (Map<string,bool>) |
| id_on_the_source | text | NULL |

Indexes:
- `UNIQUE (email, tenant_id)`
- `(role, tenant_id)`
- `(id_on_the_source, openid_issuer, tenant_id)`
- Partial uniques (7): `UNIQUE (<oauth_id>, tenant_id) WHERE <oauth_id> IS NOT NULL` for google_id, facebook_id, saml_id, ldap_id, github_id, discord_id, apple_id
- `UNIQUE (openid_id, openid_issuer, tenant_id) WHERE openid_id IS NOT NULL`
- Partial `(expires_at) WHERE expires_at IS NOT NULL` — sweeper

Notes: `searchUsers` regex search (`user.ts:498`) → `ILIKE '%p%'` on email/name/username; add `pg_trgm` GIN indexes only if it measurably regresses (candidate, not initial DDL). CHECK candidates: `email = lower(email)`, `role` values.

#### sessions (refresh tokens — NOT express-session)

| column | type | null/default |
|---|---|---|
| refresh_token_hash | text | NOT NULL |
| expiration | timestamptz | NOT NULL — TTL #6 |
| user_id | uuid | NOT NULL FK users CASCADE |

Indexes: `(user_id)`, `(refresh_token_hash)`, `(expiration)` — sweeper.

#### tokens (MCP OAuth / password-reset / 2FA etc.)

| column | type | null/default |
|---|---|---|
| user_id | uuid | NOT NULL FK users CASCADE |
| email | text | NULL |
| type | text | NULL |
| identifier | text | NULL |
| token | text | NOT NULL |
| metadata | jsonb | NULL (Mongo Map) |
| expires_at | timestamptz | NOT NULL — TTL #8 |

Indexes: `(user_id, type, identifier)` (covers `findToken`'s `$and` combos), `(identifier)`, `(email)`, `(expires_at)` — sweeper.

#### keys (user-provided endpoint API keys)

| column | type | null/default |
|---|---|---|
| user_id | uuid | NOT NULL FK users CASCADE |
| name | text | NOT NULL |
| value | text | NOT NULL (encrypted) |
| expires_at | timestamptz | NULL — TTL #4 |

Indexes: `UNIQUE (user_id, name, tenant_id)` — **new** (upsert target for `updateKey`; Mongo upserted on a non-unique key), partial `(expires_at) WHERE NOT NULL` — sweeper.

#### balances

| column | type | null/default |
|---|---|---|
| user_id | uuid | NOT NULL FK users CASCADE |
| token_credits | double precision | NOT NULL DEFAULT 0 |
| auto_refill_enabled | boolean | NOT NULL DEFAULT false |
| refill_interval_value | integer | NOT NULL DEFAULT 30 |
| refill_interval_unit | text | NOT NULL DEFAULT 'days' — CHECK candidate (`REFILL_INTERVAL_UNITS`) |
| last_refill | timestamptz | NOT NULL DEFAULT now() |
| refill_amount | double precision | NOT NULL DEFAULT 0 |

Indexes: `UNIQUE (user_id, tenant_id)` — **new** (one balance per user; upsert/ON CONFLICT target; Mongo relied on upsert races + dup-key catch).

#### express_sessions (new — P2(a), PG session store for OpenID/SAML)

| column | type | null/default |
|---|---|---|
| sid | text | **PK** (no uuid id — store contract) |
| sess | jsonb | NOT NULL |
| expire | timestamptz | NOT NULL |

Indexes: `(expire)` — sweeper. No FK (pre-auth rows). `tenant_id` present per §1.5 but always `''` (store is tenant-unaware). Compatible with `connect-pg-simple` (`tableName: 'express_sessions'`, `createTableIfMissing: false` — Drizzle owns DDL); alternative: 30-line custom store over this table. Replaces memorystore at `socialLogins.js:52,122` (`OPENID_SESSION`/`SAML_SESSION` caches).

---

### 2b. access.ts — P2(b)

#### roles

| column | type | null/default |
|---|---|---|
| name | text | NOT NULL |
| description | text | NOT NULL DEFAULT '' |
| permissions | jsonb | NOT NULL DEFAULT '{}' (nested PermissionTypes→Permissions→bool; always read/written wholesale — JSONB, not columns) |

Indexes: `UNIQUE (name, tenant_id)`. Raw-driver `$unset` migration (`role.ts:82-101`) is **deleted, not ported** (P3/§0).

#### access_roles

| column | type | null/default |
|---|---|---|
| access_role_id | text | NOT NULL (e.g. `agent_viewer`) |
| name | text | NOT NULL |
| description | text | NULL |
| resource_type | text | NOT NULL DEFAULT 'agent' — CHECK candidate (agent, project, file, promptGroup, mcpServer, remoteAgent, skill, sharedLink) |
| perm_bits | integer | NOT NULL |

Indexes: `UNIQUE (access_role_id, tenant_id)`, `(resource_type, perm_bits DESC)` (covers `.sort({permBits:-1})` listing, accessRole.ts:283). Seeded via `$setOnInsert` (accessRole.ts:253) → `INSERT … ON CONFLICT DO NOTHING`.

#### acl_entries

| column | type | null/default |
|---|---|---|
| principal_type | text | NOT NULL — CHECK candidate (user, group, role, public) |
| principal_id | text | NULL (polymorphic: uuid-string for user/group, role name for role, NULL for public — Mongo Mixed; cast `::uuid` in typed queries when joining users/groups) |
| principal_model | text | NULL (User, Group, Role) |
| resource_type | text | NOT NULL — CHECK candidate (`ResourceType` enum) |
| resource_id | uuid | NOT NULL (polymorphic — no FK) |
| perm_bits | integer | NOT NULL DEFAULT 1 — CHECK candidate `0..MAX_PERM_BITS` |
| role_id | uuid | NULL FK access_roles SET NULL |
| inherited_from | uuid | NULL (no FK) |
| granted_by | uuid | NULL FK users SET NULL |
| granted_at | timestamptz | NOT NULL DEFAULT now() |
| expired_at | timestamptz | NULL — TTL #1 |

Indexes (1:1 translation of the 5 Mongo indexes):
- `(principal_id, principal_type, resource_type, resource_id, tenant_id)`
- `(resource_id, principal_type, principal_id, tenant_id)`
- `(principal_id, perm_bits, resource_type, tenant_id)`
- `(principal_type, resource_type, perm_bits, resource_id)` — public-resources path
- Partial `(expired_at) WHERE expired_at IS NOT NULL` — sweeper
- Partial `(inherited_from) WHERE inherited_from IS NOT NULL` (Mongo sparse)

#### system_grants

| column | type | null/default |
|---|---|---|
| principal_type | text | NOT NULL |
| principal_id | text | NOT NULL (polymorphic) |
| capability | text | NOT NULL (validated app-side via `isValidCapability`) |
| granted_by | uuid | NULL FK users SET NULL |
| granted_at | timestamptz | NOT NULL DEFAULT now() |
| expires_at | timestamptz | NULL (reserved; NOT swept yet — do not add to P4) |

Indexes: `UNIQUE (principal_type, principal_id, capability, tenant_id)`, `(capability, tenant_id)`, `(principal_type, capability, tenant_id)`.
**Semantic change**: platform-level grants = `tenant_id = ''` (replaces "field omitted" / `$exists:false` queries — update `admin/` query sites).

#### groups

| column | type | null/default |
|---|---|---|
| name | text | NOT NULL |
| description | text | NULL |
| email | text | NULL |
| avatar | text | NULL |
| member_ids | text[] | NOT NULL DEFAULT '{}' (external `idOnTheSource` strings — no FK) |
| source | text | NOT NULL DEFAULT 'local' — CHECK candidate (local, entra) |
| id_on_the_source | text | NULL (required app-side when source != 'local') |

Indexes: `(name)`, `(email)`, `UNIQUE (id_on_the_source, source, tenant_id) WHERE id_on_the_source IS NOT NULL`, `GIN (member_ids)` (replaces Mongo multikey `{memberIds:1}`).

#### configs

| column | type | null/default |
|---|---|---|
| principal_type | text | NOT NULL |
| principal_id | text | NOT NULL |
| principal_model | text | NOT NULL |
| priority | integer | NOT NULL |
| overrides | jsonb | NOT NULL DEFAULT '{}' |
| tombstones | text[] | NOT NULL DEFAULT '{}' |
| is_active | boolean | NOT NULL DEFAULT true |
| config_version | integer | NOT NULL DEFAULT 0 |

Indexes: `UNIQUE (principal_type, principal_id, tenant_id)`, `(principal_type, principal_id, is_active, tenant_id)`, `(priority, is_active, tenant_id)`.

---

### 2c. chat.ts — P2(c)

#### conversations

Normalized columns = every field that is filtered, sorted, projected (`getConvosByCursor` projection, conversation.ts:644), or uniquely identified. **Everything else from the `conversationPreset` spread (defaults.ts) lives in `settings jsonb`** — read/written wholesale, merged to top-level in the DAL so the client contract is unchanged.

| column | type | null/default |
|---|---|---|
| conversation_id | uuid | NOT NULL (client-facing) |
| user_id | uuid | NOT NULL FK users CASCADE |
| title | text | NOT NULL DEFAULT 'New Chat' |
| endpoint | text | NULL |
| endpoint_type | text | NULL |
| model | text | NULL |
| agent_id | text | NULL (prefixed nanoid) |
| assistant_id | text | NULL |
| spec | text | NULL |
| icon_url | text | NULL |
| is_archived | boolean | NOT NULL DEFAULT false (promoted from preset spread — filtered in `getConvosByCursor`; Mongo `$exists:false` fallback branch dies: NOT NULL default covers it) |
| is_temporary | boolean | NOT NULL DEFAULT false |
| pinned | boolean | NULL |
| tags | text[] | NOT NULL DEFAULT '{}' |
| chat_project_id | uuid | NULL FK chat_projects SET NULL (replaces `$unset` on project delete, chatProject.ts:379) |
| files | uuid[] | NULL (file_ids; `getConvoFiles`) |
| expired_at | timestamptz | NULL — TTL #3 (+ CH tombstone) |
| settings | jsonb | NULL — remaining `conversationPreset` fields: temperature, top_p, topP, topK, maxOutputTokens, maxTokens, max_tokens, presence_penalty, frequency_penalty, promptPrefix, chatGptLabel, modelLabel, examples, file_ids, resendImages, resendFiles, imageDetail, promptCache, promptCacheTtl, thinking, thinkingBudget, thinkingLevel, effort, system, instructions, stop, greeting, tools, maxContextTokens, useResponsesApi, web_search, url_context, disableStreaming, fileTokenLimit, reasoning_effort, reasoning_summary, reasoning_mode, reasoning_context, verbosity, region |

DROPPED: `messages[]` (ObjectId array — §4, nothing reads it), `_meiliIndex` + `{_meiliIndex,isTemporary,expiredAt}` sync index (Meili dead), `{createdAt,updatedAt}` compound index (indexSync-era).

Indexes:
- `UNIQUE (conversation_id, user_id, tenant_id)` — `saveConvo` ON CONFLICT target
- `(user_id, chat_project_id, updated_at DESC, id DESC)` — primary cursor
- `(user_id, chat_project_id, created_at DESC, id DESC)`
- `(user_id, is_temporary, expired_at)` — retention/search-visibility filter (mongoMeili.ts:99-137 parity)
- `GIN (tags)` — `tags && $1` filter
- Partial `(expired_at) WHERE expired_at IS NOT NULL` — sweeper
- Candidate (add only if title-sort is slow): `(user_id, title, updated_at DESC, id DESC)` — `sortBy` ∈ {title, createdAt, updatedAt} (conversation.ts:596)

Dual-write (P5): after commit, async insert to `convos_search` (title, tags, updated_at); skip when `is_temporary OR expired_at IS NOT NULL`.

#### messages

| column | type | null/default |
|---|---|---|
| message_id | uuid | NOT NULL (client-facing) |
| conversation_id | uuid | NOT NULL (**no FK** — message upsert precedes convo upsert) |
| user_id | uuid | NOT NULL FK users CASCADE |
| parent_message_id | uuid | NULL (nil UUID = NO_PARENT) |
| model | text | NULL |
| endpoint | text | NULL |
| sender | text | NULL |
| text | text | NULL |
| summary | text | NULL |
| **search_text** | text | NULL — **§6 CDC-ready hedge**: app-computed at every save = `parseTextParts(content, false, {includeSteer:true})` when `content` present, else `text`. Fed verbatim to `messages_search` dual-write; makes the PG row self-contained for a future ClickPipes flip. |
| token_count | integer | NULL |
| summary_token_count | integer | NULL |
| is_created_by_user | boolean | NOT NULL DEFAULT false |
| is_temporary | boolean | NOT NULL DEFAULT false |
| unfinished | boolean | NOT NULL DEFAULT false |
| error | boolean | NOT NULL DEFAULT false |
| finish_reason | text | NULL |
| feedback | jsonb | NULL (`{rating, tag, text}`) |
| files | jsonb | NULL |
| content | jsonb | NULL (content-parts array) |
| attachments | jsonb | NULL |
| metadata | jsonb | NULL |
| context_meta | jsonb | NULL (`{calibrationRatio, encoding}`) |
| thread_id | text | NULL (OpenAI assistants) |
| icon_url | text | NULL |
| manual_skills | text[] | NULL |
| always_applied_skills | text[] | NULL |
| quotes | text[] | NULL |
| added_convo | boolean | NULL |
| expired_at | timestamptz | NULL — TTL #5 (+ CH tombstone) |

DROPPED: `_meiliIndex` + sync index; `conversationSignature`, `clientId`, `invocationId` (Bing-era, zero references outside the schema file — verified).

Indexes:
- `UNIQUE (message_id, user_id, tenant_id)` — `saveMessage`/`recordMessage` ON CONFLICT target (also deletes the dup-key-11000 handler, message.ts:161-176)
- `(conversation_id, user_id, created_at)` — `getMessages` sorted read + delete-since
- `(created_at)` — `getMessagesPaginated` single-field cursor
- `(user_id, updated_at)` — P5 reconciliation (per-user count/max(updated_at) vs CH)
- Partial `(expired_at) WHERE expired_at IS NOT NULL` — sweeper

#### conversation_tags

| column | type | null/default |
|---|---|---|
| tag | text | NOT NULL (tightened from Mongo-optional — unique key member) |
| user_id | uuid | NOT NULL FK users CASCADE |
| description | text | NULL |
| count | integer | NOT NULL DEFAULT 0 |
| position | integer | NOT NULL DEFAULT 0 |

Indexes: `UNIQUE (tag, user_id, tenant_id)` — upsert target; `(user_id, position)`. Client contract exposes `_id` (schemas.ts:1219) → DAL maps `id`→`_id`, UUID value.

#### chat_projects

| column | type | null/default |
|---|---|---|
| name | text | NOT NULL (≤100 app-validated) |
| description | text | NOT NULL DEFAULT '' (≤1000) |
| user_id | uuid | NOT NULL FK users CASCADE |
| conversation_count | integer | NOT NULL DEFAULT 0 |
| last_conversation_at | timestamptz | NULL |
| last_conversation_id | uuid | NULL |

Indexes (cursor triple per Mongo): `(user_id, name, id)`, `(user_id, created_at DESC, id DESC)`, `(user_id, last_conversation_at DESC, id DESC)`. Client contract exposes `_id` (types.ts:306). Null-`last_conversation_at` cursor branch (chatProject.ts:169) ports to `… OR last_conversation_at IS NULL` explicit predicate — PG `<` also doesn't match NULL, keep NULLS LAST ordering: `ORDER BY last_conversation_at DESC NULLS LAST, id DESC`.

#### presets

| column | type | null/default |
|---|---|---|
| preset_id | uuid | NOT NULL (client-facing) |
| user_id | uuid | NULL FK users CASCADE (Mongo `user` default null) |
| title | text | NOT NULL DEFAULT 'New Chat' |
| default_preset | boolean | NULL |
| "order" | integer | NULL |
| settings | jsonb | NULL — same `conversationPreset` bag as conversations.settings (incl. endpoint/endpointType/model/agent_id/assistant_id — presets are never filtered by these; read wholesale, `getPresets` filters only on `user`) |

Indexes: `UNIQUE (preset_id, tenant_id)`, `(user_id, default_preset)`.

#### shared_links

| column | type | null/default |
|---|---|---|
| conversation_id | uuid | NOT NULL |
| title | text | NULL |
| user_id | uuid | NULL FK users CASCADE |
| share_id | text | NULL (**nanoid**, share.ts:802 — not uuid) |
| target_message_id | uuid | NULL |
| message_ids | uuid[] | NOT NULL DEFAULT '{}' (refs `messages.id` internal PKs; replaces ObjectId array + `populate` → hydrate `WHERE id = ANY($1)` with column exclusion matching `select: '-_id -__v -user'`) |
| snapshot_files | boolean | NULL |
| file_snapshots | jsonb | NULL (immutable snapshot subdocs) |
| expired_at | timestamptz | NULL — TTL #7 |

Indexes: `UNIQUE (share_id, tenant_id) WHERE share_id IS NOT NULL` (Mongo was non-unique; lookups are by shareId — greenfield tighten), `(conversation_id, user_id, target_message_id, tenant_id)`, `(user_id)`, `(updated_at DESC)`, partial `(expired_at)` — sweeper. Shared-links search page (`share.ts:613-640`) keeps its single-field `(sort_col) $lt/$gt` cursor; index `(user_id, created_at DESC)` covers default sort.

#### tool_calls

| column | type | null/default |
|---|---|---|
| conversation_id | uuid | NOT NULL |
| message_id | uuid | NOT NULL |
| tool_id | text | NOT NULL |
| user_id | uuid | NOT NULL FK users CASCADE |
| result | jsonb | NULL |
| attachments | jsonb | NULL |
| block_index | integer | NULL |
| part_index | integer | NULL |
| expired_at | timestamptz | NULL — TTL #9 |

Indexes: `(message_id, user_id, tenant_id)`, `(conversation_id, user_id, tenant_id)`, partial `(expired_at)` — sweeper.

#### memories

| column | type | null/default |
|---|---|---|
| user_id | uuid | NOT NULL FK users CASCADE |
| key | text | NOT NULL — CHECK candidate `key ~ '^[a-z_]+$'` |
| value | text | NOT NULL |
| agent_id | text | NULL (prefixed nanoid; NULL = shared personal pool) |
| token_count | integer | NOT NULL DEFAULT 0 |

Indexes: `UNIQUE NULLS NOT DISTINCT (user_id, agent_id, key, tenant_id)` — **PG15+ syntax (we run PG17)**; `setMemory` upsert target — nullable `agent_id` must not create duplicate rows (Mongo's index was non-unique; the upsert filter provided dedup). Mongo's explicit `updated_at` field merges into the standard timestamp column.

#### favorites (Mongo model `ToolFavorite`)

| column | type | null/default |
|---|---|---|
| user_id | uuid | NOT NULL FK users CASCADE |
| item_type | text | NOT NULL — CHECK candidate (builtin, tool, mcp, skill) |
| item_id | text | NOT NULL (≤256) |

Indexes: `UNIQUE (user_id, item_type, item_id)` — **deliberately excludes tenant_id** (preserved Mongo design: user ids globally unique, idempotent toggle); `(user_id, created_at)` — list order.

---

### 2d. catalog.ts — P2(d)

#### files

| column | type | null/default |
|---|---|---|
| user_id | uuid | NOT NULL FK users CASCADE (storage-first delete ordering, §1.7) |
| conversation_id | uuid | NULL (no FK) |
| message_id | uuid | NULL |
| file_id | uuid | NOT NULL (client-facing) |
| temp_file_id | text | NULL |
| bytes | bigint | NOT NULL |
| filename | text | NOT NULL |
| filepath | text | NOT NULL |
| storage_key | text | NULL |
| storage_region | text | NULL |
| object | text | NOT NULL DEFAULT 'file' |
| embedded | boolean | NULL |
| type | text | NOT NULL (mime) |
| text | text | NULL (extract/preview) |
| text_format | text | NULL — CHECK candidate (html, text) |
| status | text | NULL — CHECK candidate (pending, ready, failed) |
| preview_error | text | NULL (≤200 app-validated) |
| preview_revision | text | NULL |
| context | text | NULL |
| usage | integer | NOT NULL DEFAULT 0 |
| source | text | NOT NULL DEFAULT 'local' |
| model | text | NULL |
| width | integer | NULL |
| height | integer | NULL |
| metadata | jsonb | NULL (`{codeEnvRef}`) |
| expires_at | timestamptz | NULL — TTL #11 (+1h offset; upload TTL) |
| expired_at | timestamptz | NULL — app-swept retention (storage first, then row) |

DROPPED: `{createdAt, updatedAt}` compound index (sync-era).

Indexes: `UNIQUE (file_id, tenant_id)` (Mongo non-unique index; lookups/upserts are by file_id — tighten), `(user_id)`, `(conversation_id)`, `(message_id)`, `(status)`, `UNIQUE (filename, conversation_id, context, tenant_id) WHERE context = 'execute_code'` (direct partial-unique port; `createFileForImmediatePersist` `$setOnInsert` → `ON CONFLICT DO NOTHING` + select), partial `(expired_at) WHERE NOT NULL`, partial `(expires_at) WHERE NOT NULL` — sweeper ×2.

#### agents

| column | type | null/default |
|---|---|---|
| agent_id | text | NOT NULL (client field `id`, `agent_${nanoid()}` — DAL maps column↔contract name) |
| name | text | NULL |
| description | text | NULL |
| instructions | text | NULL |
| avatar | jsonb | NULL |
| provider | text | NOT NULL |
| model | text | NOT NULL |
| model_parameters | jsonb | NULL |
| artifacts | text | NULL |
| access_level | integer | NULL |
| recursion_limit | integer | NULL |
| tools | text[] | NULL |
| skills | text[] | NULL |
| skills_enabled | boolean | NULL |
| tool_kwargs | jsonb | NULL |
| actions | text[] | NULL |
| author | uuid | NOT NULL FK users CASCADE |
| author_name | text | NULL |
| hide_sequential_outputs | boolean | NULL |
| end_after_tools | boolean | NULL |
| stateful_code_sessions | boolean | NULL |
| agent_ids | text[] | NULL (dead: zero reads/writes outside schema+type files — all live `agent_ids` refs are `subagents.agent_ids` inside jsonb. Keep column for type parity or drop; do NOT confuse with agent.ts:709-714 which writes `tool_resources.<key>.file_ids` jsonb paths) |
| edges | jsonb | NOT NULL DEFAULT '[]' |
| conversation_starters | text[] | NOT NULL DEFAULT '{}' |
| tool_resources | jsonb | NOT NULL DEFAULT '{}' |
| versions | jsonb | NOT NULL DEFAULT '[]' |
| category | text | NOT NULL DEFAULT 'general' |
| support_contact | jsonb | NULL |
| is_promoted | boolean | NOT NULL DEFAULT false |
| mcp_server_names | text[] | NOT NULL DEFAULT '{}' |
| tool_options | jsonb | NULL |
| subagents | jsonb | NULL |
| memory_scope | text | NULL — CHECK candidate (user, agent) |

Indexes: `UNIQUE (agent_id, tenant_id)`, `(updated_at DESC, id ASC)` — cursor (agent.ts:920), `(category)`, `(is_promoted) WHERE is_promoted` partial, `GIN (mcp_server_names)`, `GIN (edges jsonb_path_ops)` — replaces Mongo `{'edges.to':1}`; query `edges @> '[{"to":"<id>"}]'`.

#### agent_api_keys

| column | type | null/default |
|---|---|---|
| user_id | uuid | NOT NULL FK users CASCADE |
| name | text | NOT NULL (≤100) |
| key_hash | text | NOT NULL — **hidden** |
| key_prefix | text | NOT NULL |
| last_used_at | timestamptz | NULL |
| expires_at | timestamptz | NULL — TTL #2 |

Indexes: `(user_id)`, `(key_hash)`, `(key_prefix)`, `(user_id, name, tenant_id)`, partial `(expires_at) WHERE NOT NULL` — sweeper.

#### agent_categories

| column | type | null/default |
|---|---|---|
| value | text | NOT NULL (app-lowercased) |
| label | text | NOT NULL |
| description | text | NOT NULL DEFAULT '' |
| "order" | integer | NOT NULL DEFAULT 0 |
| is_active | boolean | NOT NULL DEFAULT true |
| custom | boolean | NOT NULL DEFAULT false |

Indexes: `UNIQUE (value, tenant_id)` — `ensureDefaultCategories` `$setOnInsert` → `ON CONFLICT DO NOTHING`; `(is_active, "order")`; `("order", label)`.

#### mcp_servers

| column | type | null/default |
|---|---|---|
| server_name | text | NOT NULL |
| config | jsonb | NOT NULL |
| author | uuid | **NULL** FK users **SET NULL** — relaxed from Mongo-required: shared servers must survive owner deletion (sole-owner logic, UserController.js:137-196); Mongo left dangling ObjectIds, PG nulls them |

Indexes: `UNIQUE (server_name, tenant_id)`, `(updated_at DESC, id ASC)` — cursor (mcpServer.ts:257), `(author)`.

#### actions

| column | type | null/default |
|---|---|---|
| user_id | uuid | NOT NULL FK users CASCADE |
| action_id | text | NOT NULL |
| type | text | NOT NULL DEFAULT 'action_prototype' |
| settings | jsonb | NULL |
| agent_id | text | NULL |
| assistant_id | text | NULL |
| metadata | jsonb | NOT NULL (api_key, auth{}, domain, privacy_policy_url, raw_spec, oauth_client_id/secret; `domain` required — app-validated) |

Indexes: `UNIQUE (action_id, user_id, tenant_id)` — `updateAction` upsert target; `(user_id)`.

#### assistants

| column | type | null/default |
|---|---|---|
| user_id | uuid | NOT NULL FK users CASCADE |
| assistant_id | text | NOT NULL (`asst_…`) |
| avatar | jsonb | NULL |
| conversation_starters | text[] | NOT NULL DEFAULT '{}' |
| access_level | integer | NULL |
| file_ids | text[] | NULL |
| actions | text[] | NULL |
| append_current_datetime | boolean | NOT NULL DEFAULT false |

Indexes: `UNIQUE (assistant_id, user_id, tenant_id)` — upsert target.

#### prompts

| column | type | null/default |
|---|---|---|
| group_id | uuid | NOT NULL FK prompt_groups CASCADE |
| author | uuid | NOT NULL FK users CASCADE |
| prompt | text | NOT NULL |
| type | text | NOT NULL — CHECK candidate (text, chat) |

DROPPED: `{createdAt,updatedAt}` compound index; the `labels` write at `prompt.ts:844` (`$set:{labels}`) — **field is not in the Mongo schema and is silently discarded by strict mode today; delete the dead write, do not add a column**. Raw `dropIndex` (prompt.ts:498) deleted per P3.

Indexes: `(group_id, created_at DESC)` (version listing), `(author)`. Client contract addresses prompt `_id` in URLs — DAL maps, UUID values.

#### prompt_groups

| column | type | null/default |
|---|---|---|
| name | text | NOT NULL |
| number_of_generations | integer | NOT NULL DEFAULT 0 |
| oneliner | text | NOT NULL DEFAULT '' |
| category | text | NOT NULL DEFAULT '' |
| production_id | uuid | **NULL** FK prompts SET NULL — circular FK with prompts; `createPromptGroup` inserts group with NULL then sets it after the prompt insert, in one transaction (Mongo did `$setOnInsert productionId: null` despite "required", prompt.ts:443) |
| author | uuid | NOT NULL FK users CASCADE |
| author_name | text | NOT NULL |
| command | text | NULL — CHECK candidate `command ~ '^[a-z0-9-]+$'`, ≤ `Constants.COMMANDS_MAX_LENGTH` |

Indexes: `(name)`, `(category)`, `(author)`, `(command)`, `(number_of_generations DESC, updated_at DESC, id ASC)` — cursor (prompt.ts:341/356: `$or` keyset over (numberOfGenerations, updatedAt, _id) ports verbatim with `id`). `$lookup` production prompt (prompt.ts:615) → `LEFT JOIN prompts p ON p.id = prompt_groups.production_id`.

#### skills

| column | type | null/default |
|---|---|---|
| name | text | NOT NULL (kebab-case ≤64; reserved-prefix/word validation stays app-side in methods) |
| display_title | text | NULL (≤128) |
| description | text | NOT NULL (≤1024) |
| body | text | NOT NULL DEFAULT '' (≤100k) |
| frontmatter | jsonb | NOT NULL DEFAULT '{}' |
| disable_model_invocation | boolean | NOT NULL DEFAULT false |
| user_invocable | boolean | NOT NULL DEFAULT true |
| allowed_tools | text[] | NULL (NULL ≠ '{}' distinction preserved) |
| category | text | NOT NULL DEFAULT '' |
| author | uuid | NOT NULL FK users CASCADE |
| author_name | text | NOT NULL |
| version | integer | NOT NULL DEFAULT 1 |
| source | text | NOT NULL DEFAULT 'inline' — CHECK candidate (inline, github, notion) |
| source_metadata | jsonb | NULL |
| file_count | integer | NOT NULL DEFAULT 0 |
| always_apply | boolean | NOT NULL DEFAULT false |

Indexes: `UNIQUE (name, author, tenant_id)`, `(author, tenant_id)`, `(category, updated_at DESC)`, `(updated_at DESC, id ASC)` — cursor (skill.ts:1011/1481), partial `(tenant_id) WHERE always_apply` or plain `(always_apply, tenant_id)` — `listAlwaysApplySkills` per-request lookup, **expression indexes** (hand-write in migration): `(source, (source_metadata->>'upstreamId'), tenant_id)` and `(source, (source_metadata->>'sourceId'), tenant_id)` (column order matches Mongo `{source, sourceMetadata.*, tenantId}`).

#### skill_files

| column | type | null/default |
|---|---|---|
| skill_id | uuid | NOT NULL FK skills CASCADE |
| relative_path | text | NOT NULL (≤500; path validation stays app-side) |
| file_id | uuid | NOT NULL |
| filename | text | NOT NULL |
| filepath | text | NOT NULL |
| storage_key | text | NULL |
| storage_region | text | NULL |
| source | text | NOT NULL |
| source_metadata | jsonb | NULL |
| mime_type | text | NOT NULL |
| bytes | bigint | NOT NULL |
| category | text | NOT NULL DEFAULT 'other' — CHECK candidate (script, reference, asset, other) |
| is_executable | boolean | NOT NULL DEFAULT false |
| author | uuid | NOT NULL FK users CASCADE |
| content | text | NULL |
| is_binary | boolean | NULL |
| code_env_ref | jsonb | NULL |

Indexes: `UNIQUE (skill_id, relative_path)`, `(skill_id, category)`, `(file_id)`.

#### skill_sync_credentials

| column | type | null/default |
|---|---|---|
| provider | text | NOT NULL ('github') |
| credential_key | text | NOT NULL (≤64, `^[a-zA-Z0-9][a-zA-Z0-9_-]*$` app-side) |
| encrypted_token | text | NOT NULL — **hidden** |
| token_hash | text | NOT NULL — **hidden** |
| created_by | uuid | NULL FK users SET NULL |
| updated_by | uuid | NULL FK users SET NULL |

Indexes: `UNIQUE (provider, credential_key)`. (Mongo schema had no tenantId — the uniform `tenant_id ''` column is new; global scope preserved by never scoping queries.)

#### skill_sync_statuses

| column | type | null/default |
|---|---|---|
| provider | text | NOT NULL |
| source_id | text | NOT NULL (≤128) |
| status | text | NOT NULL DEFAULT 'idle' — CHECK candidate (idle, running, succeeded, failed, skipped) |
| credential_key | text | NULL |
| owner | text | NULL |
| repo | text | NULL |
| ref | text | NULL |
| paths | text[] | NULL |
| started_at | timestamptz | NULL |
| finished_at | timestamptz | NULL |
| last_success_at | timestamptz | NULL |
| last_failure_at | timestamptz | NULL |
| error_code | text | NULL |
| error_message | text | NULL |
| synced_skill_count | integer | NOT NULL DEFAULT 0 |
| synced_file_count | integer | NOT NULL DEFAULT 0 |
| deleted_skill_count | integer | NOT NULL DEFAULT 0 |
| deleted_file_count | integer | NOT NULL DEFAULT 0 |
| lock_owner | text | NULL |
| lock_expires_at | timestamptz | NULL |

Indexes: `UNIQUE (provider, source_id, tenant_id)` — upsert target (skillSync.ts:125/249), `(lock_expires_at)`.

---

### 2e. ledger.ts — P2(e)

#### transactions

| column | type | null/default |
|---|---|---|
| user_id | uuid | NOT NULL FK users CASCADE |
| conversation_id | uuid | NULL (no FK — convo may be deleted/absent) |
| token_type | text | NOT NULL — CHECK candidate (prompt, completion, credits) |
| model | text | NULL |
| context | text | NULL |
| value_key | text | NULL |
| rate | double precision | NULL |
| raw_amount | double precision | NULL |
| token_value | double precision | NULL |
| rate_detail | jsonb | NULL — **new column, bug fix**: `spendTokens` computes `rateDetail` (transaction.ts:171,214) but the field is absent from the Mongo schema and silently dropped by strict mode; persist it |
| input_tokens | integer | NULL |
| write_tokens | integer | NULL |
| read_tokens | integer | NULL |
| message_id | uuid | NULL |

Indexes: `(user_id, created_at DESC)` (`getTransactions` + user-stats), `(conversation_id)`, `(model)`.

**Atomic rewrite (replaces the CAS retry loop, transaction.ts:211-285):**

```sql
BEGIN;
INSERT INTO transactions (…) VALUES (…);
INSERT INTO balances (id, user_id, token_credits, tenant_id) VALUES ($id, $u, GREATEST(0, $delta), $t)
  ON CONFLICT (user_id, tenant_id)
  DO UPDATE SET token_credits = GREATEST(0, balances.token_credits + $delta),
                last_refill   = COALESCE($lastRefill, balances.last_refill), …
  RETURNING *;
COMMIT;
```

Delete: retry/backoff loop, dup-key-11000 upsert-race handling, `updateBalance` optimistic-concurrency machinery. Refill `setValues` map onto the same `DO UPDATE SET`.

---

### 2f. misc.ts — P2(f) + P3

#### banners

| column | type | null/default |
|---|---|---|
| banner_id | text | NOT NULL |
| message | text | NOT NULL |
| display_from | timestamptz | NOT NULL DEFAULT now() |
| display_to | timestamptz | NULL |
| type | text | NOT NULL DEFAULT 'banner' — CHECK candidate (banner, popup) |
| is_public | boolean | NOT NULL DEFAULT false |
| persistable | boolean | NOT NULL DEFAULT false |

Indexes: `(display_from, display_to)` — `getBanner` predicate `display_from <= now() AND (display_to >= now() OR display_to IS NULL)`.

#### categories (prompt categories — the unregistered schema; registered in P2)

| column | type | null/default |
|---|---|---|
| label | text | NOT NULL |
| value | text | NOT NULL |

Indexes: `UNIQUE (label, tenant_id)`, `UNIQUE (value, tenant_id)`. Seeded by `ensureDefaultCategories` → `INSERT … ON CONFLICT DO NOTHING`.

#### plugin_auths

| column | type | null/default |
|---|---|---|
| auth_field | text | NOT NULL |
| value | text | NOT NULL (encrypted) |
| user_id | uuid | NOT NULL FK users CASCADE (Mongo stored ObjectId-as-String) |
| plugin_key | text | NULL |

Indexes: `(user_id, auth_field)`, `(user_id, plugin_key)`. (Mongo had none beyond tenantId — these cover `findOnePluginAuth`/`deletePluginAuth` filters. Candidate tighten: `UNIQUE (user_id, plugin_key, auth_field, tenant_id)` — verify no legit duplicates in updateAuth flow before adding.)

#### kv (P3 — keyv backend for BAN ×2 + ENCODED_DOMAINS; replaces keyvMongo)

| column | type | null/default |
|---|---|---|
| namespace | text | NOT NULL — **PK (namespace, key)**, no uuid id |
| key | text | NOT NULL |
| value | jsonb | NOT NULL |
| expires_at | timestamptz | NULL |

Indexes: PK `(namespace, key)`, partial `(expires_at) WHERE NOT NULL` — P4 sweeper. Ops: get = `SELECT value WHERE namespace=$1 AND key=$2 AND (expires_at IS NULL OR expires_at > now())`; set = `INSERT … ON CONFLICT (namespace, key) DO UPDATE`. GridFS path: dead code, delete.

---

### 2g. Not Drizzle-managed / not PG

| Source | Disposition |
|---|---|
| `auditLog` schema (+ methods/auditLog.ts) | **No PG table.** Skipped in P2 (stays on Mongo per the P0–P6 dev convenience), moves to ClickHouse `audit_log` in P6 — DDL already fixed in `plans/datastack.md` §6. Mongo→CH field map: camelCase→snake_case columns exactly as the §6 DDL lists (actor/target/context subdocs flatten to `actor_*`/`target_*`/`request_id`/`ip`/`user_agent`/`session_id`; `metadata`→JSON; `chainKey`→`chain_key` with `''`-tenant platform chain). Append-only pre-hooks are replaced by CH's insert-only usage + the single sanctioned `recordAuditEntry` write path. |
| Raw `checkpoints` / `checkpoint_writes` collections (#39/#40, `packages/api/src/agents/checkpointer.ts:483-575`) | **P3**: `@langchain/langgraph-checkpoint-postgres` `PostgresSaver` — its `setup()` owns 4 tables (`checkpoints`, `checkpoint_blobs`, `checkpoint_writes`, `checkpoint_migrations`). Put them in a dedicated PG schema `langgraph` (pass a schema-scoped pool/search_path) so Drizzle migrations never collide. Not in Drizzle schema files. |
| `defaults.ts` (`conversationPreset`) | Not a collection. Its field list is the authoritative key set of `conversations.settings` / `presets.settings` JSONB (typed via existing `TConversation`/`TPreset` from data-provider — do not define new types). |

---

## 3. Atomic-op / aggregation → SQL map (every §3/§5 site, one line each)

### Upserts (`findOneAndUpdate(upsert:true)` → `INSERT … ON CONFLICT … DO UPDATE … RETURNING *`)

| Site | Conflict target |
|---|---|
| `saveMessage` / `recordMessage` (message.ts:137,243) | `(message_id, user_id, tenant_id)` — also deletes dup-key-11000 handler (message.ts:161-176) |
| `bulkSaveMessages` (message.ts:196, tenantSafeBulkWrite) | multi-row `INSERT … ON CONFLICT DO UPDATE` (single statement; `overrideTimestamp` = pass explicit timestamps) |
| `saveConvo` (conversation.ts:297) incl. `$setOnInsert createdAt` + `$unset` fields | `(conversation_id, user_id, tenant_id)`; `$setOnInsert` → only in VALUES, not in DO UPDATE SET; `$unset` → `SET col = NULL` / `settings = settings - 'key'` |
| `bulkSaveConvos` | multi-row same |
| `setMemory` (memory.ts:100) | `(user_id, agent_id, key, tenant_id)` NULLS NOT DISTINCT |
| balance upsert (user.ts:246, transaction refill) | `(user_id, tenant_id)` |
| `updateKey` (key.ts:135) | `(user_id, name, tenant_id)` |
| preset save (preset.ts:246) | `(preset_id, tenant_id)` — **but Mongo's runtime upsert filters `{presetId, user}`**: preset_id is client-supplied, so a bare `DO UPDATE` would let user B silently overwrite user A's preset (today that's a dup-key error). Use `ON CONFLICT (preset_id, tenant_id) DO UPDATE ... WHERE presets.user_id = excluded.user_id` and treat 0 rows as a conflict error |
| `updateAction` (action.ts:28) | `(action_id, user_id, tenant_id)` |
| assistant update (methods/assistant.ts upsert) | `(assistant_id, user_id, tenant_id)` |
| conversationTag upsert (conversationTag.ts:225 `$setOnInsert createdAt`) | `(tag, user_id, tenant_id)` |
| config upsert (config.ts:168-236) | `(principal_type, principal_id, tenant_id)` |
| skillSync status upserts (skillSync.ts:125,249,302) | `(provider, source_id, tenant_id)` |
| group by external id (userGroup.ts:653) | `(id_on_the_source, source, tenant_id)` partial-unique |
| pluginAuth set (pluginAuth.ts:99) | find-then-update today; port as `ON CONFLICT` once the unique candidate is confirmed, else keep two-step in a txn |

### Insert-if-absent (`$setOnInsert`-only → `INSERT … ON CONFLICT DO NOTHING` + follow-up `SELECT` when the row is needed)

favorite.ts:62 (`(user_id,item_type,item_id)`), file.ts:322 immediate-persist (`execute_code` partial unique), prompt.ts:443-452 (group + prompt pair — becomes one PG transaction, fixes the two-step non-atomicity), accessRole.ts:253 seeding, agentCategory.ts:90 seeding, systemGrant.ts:287,470 grants (unique quad).

### `$inc` (→ `SET col = col + $n` inside the same UPDATE)

| Site | SQL fragment |
|---|---|
| chatProject.ts:247 | `conversation_count = conversation_count + 1` |
| config.ts:175,233,272,296 | `config_version = config_version + 1` |
| conversationTag.ts:260,374,421,431,473 | `count = count ± 1`; `position = position ± 1` (range shifts: `UPDATE conversation_tags SET position = position - 1 WHERE user_id=$1 AND position > $2`) |
| prompt.ts:416 | `number_of_generations = number_of_generations + 1` |
| skill.ts:1475,1651 | `version = version + 1`, `file_count = file_count + $delta` |
| file.ts:406 | `usage = usage + $1` (+ `expires_at = NULL, temp_file_id = NULL` for the `$unset`) |
| user.ts:229 (startBalance) | folded into balances upsert above |

### `$addToSet` / `$pull` / `$pullAll`

| Site | SQL shape |
|---|---|
| group member add (userGroup.ts:701) | `member_ids = CASE WHEN $1 = ANY(member_ids) THEN member_ids ELSE array_append(member_ids, $1) END` |
| group member remove (userGroup.ts:740,1155,1324) | `member_ids = array_remove(member_ids, $1)` |
| convo tag add (conversationTag.ts:237) | same append-if-absent on `tags` |
| convo tag remove (conversationTag.ts:370) | `tags = array_remove(tags, $1)` |
| convo tag rename positional `tags.$` (conversationTag.ts:314) | `tags = array_replace(tags, $old, $new)` |
| convo tags wholesale (conversationTag.ts:443) | `tags = $1::text[]` |
| agent edges pull (agent.ts:742,817) | `edges = COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(edges) e WHERE e->>'to' <> $1), '[]'::jsonb)` (`$in` variant: `e->>'to' <> ALL($1)`) |
| user favorites pull (agent.ts:750,826,1030) | `favorites = COALESCE((SELECT jsonb_agg(e) FROM jsonb_array_elements(favorites) e WHERE e->>'agentId' <> ALL($1)), '[]'::jsonb)` |
| agent skills pull (skill.ts:1535) | `skills = (SELECT COALESCE(array_agg(s), '{}') FROM unnest(skills) s WHERE s <> ALL($1))` |
| agent file-resource `$pull`/`$pullAll` (agent.ts:668-674 removeAgentResourceFiles, 709-714 removeFileReferencesFromAllAgents) | these pull from `tool_resources.<key>.file_ids` **jsonb paths**, NOT array columns — jsonb rewrite shape: `jsonb_set(tool_resources, '{<key>,file_ids}', (SELECT COALESCE(jsonb_agg(e), '[]') FROM jsonb_array_elements_text(tool_resources#>'{<key>,file_ids}') e WHERE e.value NOT IN (...)))` per key |
| agent file-attach `$addToSet` (agent.ts:627-632 addAgentResourceFile: `tools` + `tool_resources.<key>.file_ids`) | high-traffic: append-if-absent on `tools` text[] (`array_append` guarded by `NOT (x = ANY(tools))`) + jsonb append-if-absent on the `tool_resources` path; port the conditional path-init `$set` at agent.ts:614-625 (`jsonb_set` with create_missing when key absent) in the same statement or txn |
| agent versions `$push` (agent.ts:487-546 updateAgent) | plain jsonb append: `versions = versions \|\| $1::jsonb` (it is `$push`, not `$addToSet`; dedup is app-side version compare) |
| config tombstone add (config.ts:271) | append-if-absent on `tombstones text[]` |
| config tombstone regex pull (config.ts:295) | `tombstones = (SELECT COALESCE(array_agg(t), '{}') FROM unnest(tombstones) t WHERE t !~ $pathAndDescendantsRegex)` |
| config `$unset overrides.<path>` (config.ts:270,294) | `overrides = overrides #- $1::text[]` |
| user personalization set (user.ts:398) | `personalization = jsonb_set(COALESCE(personalization,'{}'), '{memories}', to_jsonb($1::boolean))` |

### `updateMany` / bulk

role.ts:579,599,614 → `UPDATE users SET role = $1 WHERE role = $2` / `WHERE id = ANY($ids)`; conversationTag decrements (conversationTag.ts:421-431 bulkWrite) → single `UPDATE … FROM (VALUES …) v` or per-tag statements in one txn; message.ts:151 `isTemporary` normalize → `UPDATE messages SET is_temporary = false WHERE id=$1 AND is_temporary IS DISTINCT FROM false` (moot once column is NOT NULL DEFAULT false — delete the follow-up write).

### Delete-since & scoped deletes

`deleteMessagesSince` (message.ts:321) → `DELETE FROM messages WHERE conversation_id=$1 AND user_id=$2 AND created_at > (SELECT created_at FROM messages WHERE message_id=$3 AND user_id=$2)`; `deleteConvos` → one txn: `DELETE messages` by conversation_ids + `DELETE conversations` + tag-count reconcile; `deleteNullOrEmptyConversations` (conversation.ts:143) → `DELETE FROM conversations WHERE conversation_id IS NULL` becomes unrepresentable (NOT NULL) — port as a no-op/removal.

### Aggregations (~5 sites + wrapper)

| Site | SQL |
|---|---|
| agentCategory.ts:47 category counts | `SELECT category, count(*)::int FROM agents WHERE category IS NOT NULL GROUP BY category` |
| aclEntry.ts:590 sole-owner check | `SELECT DISTINCT resource_id FROM acl_entries WHERE resource_type=$1 AND resource_id = ANY($2) AND perm_bits & $owner_bit <> 0 AND NOT (principal_type='user' AND principal_id=$user)` (resources with another owner) |
| prompt.ts:615 `$lookup` production prompt | `SELECT pg.*, row_to_json(p.*) AS production_prompt FROM prompt_groups pg LEFT JOIN prompts p ON p.id = pg.production_id WHERE …` |
| agent.ts:399 version projection | `SELECT …, jsonb_array_length(versions) AS version FROM agents WHERE …` (or read `versions` and count app-side) |
| aclEntry.ts:559 `aggregateAclEntries(pipeline)` generic wrapper | **deleted**; its 3 callers get typed SQL methods: `PermissionsController.js:203` → principal counts per resource (`GROUP BY resource_id` + counts), `packages/api/src/apiKeys/permissions.ts:64` → effective-permission rollup (`bit_or(perm_bits)` grouped), `services/Agents/ownerContact.js:20` → owner lookup `JOIN users ON users.id = acl_entries.principal_id::uuid` |
| tenantIsolation.ts:158 `$match` injection | replaced by RLS `SET LOCAL app.tenant_id` or `withTenant()` — P1 spike outcome |

### Transactions (mongoose sessions → `db.transaction`)

ACL grant/revoke (PermissionService.js:720-902); userGroup.ts ~18 `.session()` sites; config.ts 4 sites; transaction+balance (§2e); prompt group+prompt create; share create+snapshot (share.ts:556,927,1063 multi-step writes). Executor-threading convention per §1.10.

---

## 4. Dropped fields / indexes ledger (complete)

| Dropped | Justification |
|---|---|
| `conversation.messages[]` | §4 audit: rewritten every save, nothing reads it (share populate uses SharedLink's own `messages`) |
| `message._meiliIndex`, `convo._meiliIndex` + `{_meiliIndex,isTemporary,expiredAt}` indexes | Meili deleted; replaced by P5 reconciliation job |
| `message.conversationSignature`, `message.clientId`, `message.invocationId` | Bing-era; zero references outside schema file (grep-verified api/, packages/, client/) |
| `convo.{createdAt,updatedAt}`, `file.{createdAt,updatedAt}`, `prompt.{createdAt,updatedAt}` compound indexes | indexSync/maintenance-era; no query uses them |
| prompt `labels` write (prompt.ts:844) | field not in schema — silently dropped by Mongo strict mode today; delete the dead write |
| `deleteNullOrEmptyConversations` null-conversationId branch | unrepresentable under NOT NULL |
| mongoMeili `\|`-escaping, dup-key-11000 handlers, `supportsTransactions()` probe, `utils/transactions.ts`, `utils/objectId.ts` cursor ObjectId validation | Mongo-era machinery, §0 delete-don't-shim |
| Mongoose `immutable`/pre-hook guards on auditLog | replaced by CH insert-only usage (P6) |

Relaxations/tightenings vs Mongo (intentional): `mcp_servers.author` now nullable (SET NULL); `prompt_groups.production_id` now honestly nullable; NEW uniques on `keys(user_id,name)`, `balances(user_id)`, `files(file_id)`, `shared_links(share_id)`, `memories` quad, `actions(action_id,user_id)`, `assistants(assistant_id,user_id)` — all are existing upsert/lookup keys, formalized; NEW column `transactions.rate_detail` (restores silently-dropped data); `messages.search_text` (§6 hedge).

---

## 5. Completeness checklist (40 schema files)

| Schema file | PG table | Phase |
|---|---|---|
| accessRole.ts | access_roles | b |
| aclEntry.ts | acl_entries | b |
| action.ts | actions | d |
| agent.ts | agents | d |
| agentApiKey.ts | agent_api_keys | d |
| agentCategory.ts | agent_categories | d |
| assistant.ts | assistants | d |
| auditLog.ts | — (ClickHouse, P6) | — |
| balance.ts | balances | a |
| banner.ts | banners | f |
| categories.ts (unregistered) | categories | f |
| chatProject.ts | chat_projects | c |
| config.ts | configs | b |
| conversationTag.ts | conversation_tags | c |
| convo.ts | conversations | c |
| defaults.ts | — (settings JSONB key set) | — |
| favorite.ts | favorites | c |
| file.ts | files | d |
| group.ts | groups | b |
| index.ts | — (barrel) | — |
| key.ts | keys | a |
| mcpServer.ts | mcp_servers | d |
| memory.ts | memories | c |
| message.ts | messages | c |
| pluginAuth.ts | plugin_auths | f |
| preset.ts | presets | c |
| prompt.ts | prompts | d |
| promptGroup.ts | prompt_groups | d |
| role.ts | roles | b |
| session.ts | sessions | a |
| share.ts | shared_links | c |
| skill.ts | skills | d |
| skillFile.ts | skill_files | d |
| skillSyncCredential.ts | skill_sync_credentials | d |
| skillSyncStatus.ts | skill_sync_statuses | d |
| systemGrant.ts | system_grants | b |
| token.ts | tokens | a |
| toolCall.ts | tool_calls | c |
| transaction.ts | transactions | e |
| user.ts | users | a |
| — (new) | express_sessions | a |
| — (new) | kv | P3 |
| — (raw collections #39/#40) | langgraph.* (library-managed ×4) | P3 |

---

## 6. Open questions (flag to orchestrator; none block P2 start)

1. **RLS vs `withTenant` helper** — P1 spike decides; this schema serves both (§1.5).
2. `plugin_auths` unique candidate `(user_id, plugin_key, auth_field, tenant_id)` — confirm `updateAuth` never legitimately duplicates before tightening.
3. `pg_trgm` for `searchUsers`/principal-picker `ILIKE` — measure first, add expression GIN only if needed.
4. `token_credits` as `double precision` (JS-parity) vs `numeric` — parity chosen; revisit only on observed precision drift.
5. Title-sort convo index (`user_id, title, …`) — ship without, add if `sortBy=title` shows in slow logs.
