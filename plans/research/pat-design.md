# PAT implementation blueprint (librecode plan §2.2, milestone M1)

Status: design, 2026-07-22, verified against branch `librecode` (dbafe2e1b). Design only — no source code here. All file:line references re-checked on this branch.

## 0. Verified current state (read before implementing)

### 0.1 Persistence is Drizzle + Postgres, NOT Mongo

`packages/data-schemas` is fully migrated: models are **Drizzle ORM tables on Postgres with RLS tenant policies**, exposed through factory-built method objects that preserve a Mongo-shaped facade (`IUser` with `_id`, string ids, `toUserDoc` projections).

- Tables: `packages/data-schemas/src/db/schema/{auth,access,catalog,chat,ledger,misc}.ts`. Auth-domain tables (`users`, `sessions`, `tokens`, `keys`, `balances`, `expressSessions`) live in `auth.ts`.
- Column helpers: `pk()`, `tstz()`, `timestamps()`, `tenantIdColumn()`, `tenantPolicy()` from `schema/base.ts`. All tables call `.enableRLS()` and include `tenantPolicy()`.
- DB access: `getDb()`, `newId()`, `getInsertTenantId()` from `~/db` (`src/db/`). Tenant scoping rides an AsyncLocalStorage GUC (`src/db/tenant.ts`); pre-auth queries run with empty tenant in non-strict mode — exactly how the JWT strategy's `getUserById` already works pre-`tenantContextMiddleware`.
- Methods registry: `src/methods/index.ts` — `createMethods(deps)` composes per-domain factories into `AllMethods` (type union at `index.ts:136`). `/api` consumes it once in `api/models/index.js` (`createMethods({...})`, re-exported spread).
- Migrations: drizzle-kit. `packages/data-schemas/drizzle.config.ts`, SQL files in `packages/data-schemas/drizzle/` (latest `0007_tokens_user_id_nullable.sql`). New table ⇒ `npm run db:generate` in that workspace produces `0008_*.sql`.
- TTL: no Mongo TTL indexes; a Postgres sweeper (`src/db/sweeper.ts`) batch-deletes expired rows. `agent_api_keys` is registered there (`sweeper.ts:79-82`, predicate `expires_at < now()`).

**Consequence:** plan §8's sentence "real in-memory MongoDB, per repo testing philosophy" is stale. The harness is **embedded Postgres** (§5 below).

### 0.2 The auth chain PATs must join

- Strategy registration: `api/server/index.js:261` — `passport.use(jwtLogin())`; conditional extra strategies follow the same pattern (`passport.use('openidJwt', openIdJwtLogin(config))` in `api/server/socialLogins.js:69`).
- `api/strategies/jwtStrategy.js` (35 lines): passport-jwt verify → `getUserById(payload.id, '-password -__v -totpSecret -backupCodes')`, then normalizes the user: `user.id = user._id.toString()`, `user.idOnTheSource ??= null`, role fallback to `SystemRoles.USER` with `updateUser` write-back. **PAT auth must reproduce this exact user shape** or downstream permission/tenant code diverges.
- `api/server/middleware/requireJwtAuth.js`: custom middleware, not bare `passport.authenticate`. `getAuthStrategies(req)` (lines 39–56) computes an ordered strategy list (`['openidJwt','jwt']` or `['jwt']`) from cookies/env; `authenticateWithStrategy` walks it with fallback logging; on success sets `req.user`, `req.authStrategy`, then chains `tenantContextMiddleware` → CloudFront cookie refresh (lines 183–191). `requireRumProxyAuth` (line 198) reuses `getAuthStrategies`.
- `api/server/middleware/optionalJwtAuth.js`: separate, simpler; picks one strategy and chains `tenantContextMiddleware` when a user authenticates.
- Auth routes: `api/server/routes/auth.js`, mounted at `/api/auth` (`api/server/index.js:280`, behind `preAuthTenantMiddleware`). Login returns `{ token, user }` (JWT, default 15 min); 2FA temp-token fork on `POST /2fa/verify-temp`.

### 0.3 The existing `sk-` machinery (the template to copy)

- Model: `packages/data-schemas/src/methods/agentApiKey.ts` — prefix `sk-`, 32 random bytes hex (`getRandomValues(32)` → 64 hex chars), SHA-256 hex digest via `hashToken` (`src/crypto/index.ts:21-25`), display `keyPrefix = key.slice(0, 8)`. Table `agent_api_keys` (`schema/catalog.ts:153-192`) with hidden `key_hash` and a `publicAgentApiKeysColumns` projection for default reads.
- Middleware: `packages/api/src/apiKeys/middleware.ts` — `createRequireApiKeyAuth(deps)` validates the bearer, loads the user via `findUser({_id})`, sets `req.user`/`req.apiKeyId`. **Not passport, and it does NOT normalize the user like jwtStrategy does (no `idOnTheSource`/role fallback), and does NOT chain `tenantContextMiddleware`** — fine for the narrow OpenAI-compat surface, insufficient for all `requireJwtAuth` routes.
- Handlers: `packages/api/src/apiKeys/handlers.ts` — `createApiKeyHandlers(deps)` returning express handlers (mint returns the raw key once at 201; list; get; delete 204/404).
- Thin `/api` wiring: `api/server/routes/apiKeys.js` — builds handlers from `~/models` methods, mounts with `requireJwtAuth` + a permission gate. Mounted at `/api/api-keys` (`api/server/index.js:291`).

Reusable as-is: `hashToken`, `getRandomValues`, prefix+hash+`keyPrefix` scheme, hidden-column + public-projection pattern, handler shape, thin-route wiring pattern, sweeper registration pattern. New: the passport strategy, the `requireJwtAuth` routing hook, the table + methods, the `/api/auth/pat` routes.

### 0.4 Why not reuse `agent_api_keys` rows with a second prefix

Rejected: `sk-` keys are feature-gated by `REMOTE_AGENTS`/`USE` permission and semantically agent-surface credentials; mixing account-wide session-equivalent tokens into the same table couples revocation UX and permission gates. Plan §2.2 explicitly keeps `sk-` untouched. Separate table, same shape.

## 1. Token format

- **Prefix `lcp_`** (LibreChat Personal). Distinct from `sk-` and from JWTs (which start `eyJ`), so an O(1) `startsWith` on the Authorization header routes auth with zero ambiguity.
- Value: `lcp_` + `getRandomValues(32)` → `lcp_` + 64 hex chars, 68 chars total, 256 bits entropy.
- Stored: `key_hash` = SHA-256 hex of the full token string (via existing `hashToken`); unsalted is fine at this entropy (same decision as `sk-`), lookup is by exact hash-index match.
- Display: `key_prefix` = `token.slice(0, 12)` (`lcp_` + 8 hex — 8 hex chars of the random part, matching the ~8-visible-chars intent of the `sk-` scheme while keeping the recognizable prefix).
- Shown in full exactly once, in the mint response. Never logged.

## 2. Storage: `packages/data-schemas`

### 2.1 New table `personal_access_tokens` — MODIFY `src/db/schema/auth.ts`

Mirror `agent_api_keys` (`catalog.ts:153-192`) column-for-column; it lives in `auth.ts` because it is an account credential, not agent catalog:

| column | type | notes |
|---|---|---|
| `id` | `pk()` | |
| `user_id` | `uuid` FK → `users.id`, `onDelete: 'cascade'`, not null | |
| `name` | `text` not null | e.g. `librecode @ hostname` |
| `key_hash` | `text` not null | hidden from default reads |
| `key_prefix` | `text` not null | |
| `last_used_at` | `tstz` nullable | |
| `expires_at` | `tstz` nullable | null = non-expiring (prototype default) |
| `tenant_id` | `tenantIdColumn()` | |
| `created_at`/`updated_at` | `timestamps()` | |

Indexes: `user_id`; `key_hash`; partial on `expires_at WHERE expires_at IS NOT NULL`; plus `tenantPolicy()` and `.enableRLS()`. Export `publicPersonalAccessTokensColumns` (everything except `key_hash`) alongside, exactly like `publicAgentApiKeysColumns` (`catalog.ts:184-195`).

Also MODIFY:
- `src/db/schema/index.ts` — export the new table + public columns (agentApiKeys precedent at line 24).
- `src/db/sweeper.ts` — append `{ name: 'personal_access_tokens', table, predicate: expires_at < now() }` to the TTL list next to `agent_api_keys` (`sweeper.ts:79-82`).
- Generate migration `0008_*.sql` with `npm run db:generate` (workspace `packages/data-schemas`).

### 2.2 New methods — CREATE `src/methods/pat.ts` (+ `src/types/pat.ts`)

Factory `createPatMethods()` modeled on `createAgentApiKeyMethods` (`methods/agentApiKey.ts:13-185`):

- `createPat({ userId, name, expiresAt? })` → `{ id, name, keyPrefix, token, createdAt, expiresAt? }` (full token only here).
- `validatePat(token)` → `{ userId, patId } | null` — hash lookup, expiry check, `last_used_at` touch. **Divergence from `validateAgentApiKey` (which awaits an UPDATE on every call, `agentApiKey.ts:104-107`): PATs sit on the hot path of every request, so throttle the touch — only write when `last_used_at` is null or older than ~5 minutes, and do not await it (fire-and-forget with `.catch(log)`)** — per repo perf rules on request-startup DB round trips.
- `listPats(userId)` → public columns, `createdAt` desc.
- `deletePat(patId, userId)` → boolean (hard delete = revoke; matches `sk-` semantics, no tombstone needed).
- `deleteAllPats(userId)` → count (account-deletion hygiene; wire wherever `deleteAllAgentApiKeys` is called on user delete).

Types in `src/types/pat.ts` (`PatCreateData`, `PatCreateResult`, `PatListItem`), exported from `src/types/index.ts` — precedent `src/types/agentApiKey.ts`.

MODIFY `src/methods/index.ts`: import factory, add `PatMethods` to `AllMethods` (line ~136), instantiate in `createMethods()` (no deps needed — tier-1 factory like `createAgentApiKeyMethods`). This automatically surfaces the methods through `api/models/index.js`.

## 3. Authentication: strategy + middleware insertion

### 3.1 Verify logic — CREATE `packages/api/src/pat/verify.ts`

Pure, dependency-injected (pattern: `apiKeys/middleware.ts` deps interface), so it is testable against real PG and reusable by the `/api` strategy wrapper:

```
createPatVerify({ validatePat, getUserById, updateUser }) =>
  async (token) => {
    if (!token.startsWith('lcp_')) return null
    validation = await validatePat(token);         if (!validation) return null
    user = await getUserById(validation.userId, '-password -__v -totpSecret -backupCodes')
    if (!user) return null
    // EXACT parity with api/strategies/jwtStrategy.js:15-23:
    user.id = user._id.toString()
    user.idOnTheSource ??= null
    if (!user.role) { user.role = SystemRoles.USER; await updateUser(user.id, { role }) }
    return { user, patId: validation.patId }
  }
```

### 3.2 Passport strategy — CREATE `api/strategies/patStrategy.js` (thin JS)

`requireJwtAuth` drives everything through `passport.authenticate(strategyName, …)` with uniform failure/fallback/tenant-chaining logic, so PAT joins as **one more named passport strategy**, not a parallel middleware. Thin wrapper (~25 lines, the allowed `/api` wiring):

- Minimal class extending `passport.Strategy` (passport is already an `/api` dep): `authenticate(req)` extracts the bearer (`req.headers.authorization`, `Bearer ` + token), calls the injected `createPatVerify` (built from `~/models` methods), then `this.success(user)` / `this.fail(401)`; also set `req.patId` on success (parallel to `req.apiKeyId` in `apiKeys/middleware.ts:92`) so revoke-current and audit logging can identify the token.
- Export factory `patLogin()`; register in `api/server/index.js` next to line 261: `passport.use('pat', patLogin())`. Add to `api/strategies/index.js` exports.

### 3.3 Insertion point — MODIFY `api/server/middleware/requireJwtAuth.js`

Single hook in `getAuthStrategies` (lines 39–56): before the openid logic, sniff the header —

```
if (req.headers.authorization?.startsWith('Bearer lcp_')) {
  return { …flags…, strategies: ['pat'] };
}
```

Everything downstream is untouched and identical for PAT bearers: `authenticateWithStrategy` walks `['pat']`, success sets `req.user` + `req.authStrategy = 'pat'`, then the existing chain runs `tenantContextMiddleware` → CloudFront refresh → route (lines 183–191). Failure falls out at the existing 401 with the same logging. `requireRumProxyAuth` picks PAT up for free because it calls the same `getAuthStrategies`.

Non-PAT requests take a code path byte-identical to today (one extra `startsWith` on a string that begins `Bearer eyJ…`).

Also MODIFY `api/server/middleware/optionalJwtAuth.js` with the same sniff (choose `'pat'` as the single strategy when the header matches) — it chains `tenantContextMiddleware` already. This covers partially-authenticated routes like `GET /api/config`.

Explicitly NOT accepted: PATs in cookies, `POST /api/auth/refresh` (meaningless for PATs), and the `sk-` OpenAI-compat surface (unchanged; `verify.ts` returns null for non-`lcp_` and `validateAgentApiKey` won't match an `lcp_` hash — the two populations cannot cross).

## 4. Endpoints: `/api/auth/pat`

### 4.1 Handlers — CREATE `packages/api/src/pat/handlers.ts` (+ `packages/api/src/pat/index.ts`)

`createPatHandlers(deps)` modeled on `apiKeys/handlers.ts:51-142`; deps = `{ createPat, listPats, deletePat }`. Export the module from `packages/api/src/index.ts` (as `apiKeys` is).

| endpoint | auth | request | response |
|---|---|---|---|
| `POST /api/auth/pat` | `requireJwtAuth` **+ non-PAT guard** | `{ name: string (required, trimmed non-empty), expiresAt?: ISO date }` | `201 { id, name, token, keyPrefix, createdAt, expiresAt? }` — only place the full token ever appears. `400` on missing name / invalid or past expiresAt. |
| `GET /api/auth/pat` | `requireJwtAuth` (PAT ok) | — | `200 { tokens: PatListItem[] }` (public columns only: id, name, keyPrefix, lastUsedAt, expiresAt, createdAt) |
| `DELETE /api/auth/pat/current` | `requireJwtAuth`, PAT-authed only | — | `204`; resolves `req.patId`; `400` if the request was not PAT-authenticated. Enables `librecode auth logout` without persisting the mint-time id. |
| `DELETE /api/auth/pat/:id` | `requireJwtAuth` (PAT ok) | — | `204`, `404` if not found / not owner (delete is `AND user_id =` scoped) |

**Non-PAT guard on mint**: a tiny middleware/handler check `req.authStrategy === 'pat' → 403` — a stolen PAT must not mint fresh PATs (escalation/persistence). The CLI flow (§2.1 of the plan) always has a real JWT at mint time. List and revoke stay PAT-accessible so `auth tokens`/`auth logout` work without a password.

No new permission gate (unlike `sk-`'s `REMOTE_AGENTS/USE`): PATs are equivalent to a session, which every user already has. Optional hardening (post-M1): a mint rate-limiter alongside the existing `middleware.limiters`.

### 4.2 Route wiring — MODIFY `api/server/routes/auth.js` (thin)

Pattern of `api/server/routes/apiKeys.js:15-34`: build `createPatHandlers` from `~/models` methods at module top, then four `router.post/get/delete('/pat…', middleware.requireJwtAuth, …)` lines (register `/pat/current` before `/pat/:id`). Already mounted at `/api/auth` — no `api/server/index.js` route change.

### 4.3 data-provider (deferred, not M1-blocking)

The CLI builds its own HTTP layer (plan §4), so no data-provider change is required for M1. When the web UI grows a token-management settings pane: add `apiEndpoints.pat` to `packages/data-provider/src/api-endpoints.ts`, service fns to `data-service.ts`, types to `types/queries.ts`, keys to `keys.ts`, per frontend rules.

## 5. Test plan (Jest, real embedded Postgres — no Mongo anywhere)

Harness facts (verified): `packages/data-schemas/jest.config.mjs` boots one embedded-postgres cluster per run via `globalSetup: src/testing/setup.ts` (~700 ms) and migrates a template DB; per-suite `createTestDb()` + `setDbForTests()` + `truncateAllTables()` + `seedUser()` from `@librechat/data-schemas/testing`. `packages/api` (`jest.config.mjs` → `test/pgSetup.js`) and `/api` (`jest.config.js:19` → `test/pgSetup.js`) both shim to the same setup. `mongodb-memory-server` appears in no backend package.json. Canonical spec pattern: `packages/data-schemas/src/methods/key.spec.ts:26-50` (tenant-wrapped `tenantStorage.run`, real inserts, direct Drizzle assertions).

### 5.1 `packages/data-schemas/src/methods/pat.spec.ts`

Real-PG method tests (mirror `key.spec.ts` scaffolding):
- create: returns full `lcp_`-prefixed 68-char token once; row stores SHA-256 hash (assert via direct Drizzle select naming `key_hash`), not the token; `keyPrefix` = first 12 chars.
- validate: round-trips `{ userId, patId }`; wrong token → null; tampered last char → null; `sk-`-style string → null.
- expiry: `expiresAt` in the past → null; future → valid; null → valid.
- lastUsedAt throttle: first validate touches; immediate second validate does not write again (assert unchanged timestamp); stale (>threshold, injected clock or pre-set row) does.
- list: public columns only (no `keyHash` property), desc order, only own rows.
- delete: own → true + row gone; other user's id → false; `deleteAllPats` count.
- cascade: deleting the seeded user removes rows.
- sweeper: expired row is deleted by the sweep, non-expiring row survives (pattern from `db/sweeper.spec.ts`).
- tenant isolation: row created under tenant A not visible/validating under tenant B (pattern from `*.tenant.spec.ts` suites).

### 5.2 `packages/api/src/pat/verify.spec.ts` and `handlers.spec.ts`

Real methods from `createMethods()` against a `createTestDb()` DB (deps injected = real functions, per no-mocks philosophy):
- verify: valid token → user with `id` string, `idOnTheSource === null`, role backfilled to `USER` (and persisted — spy on real `updateUser`); no `password`/`totpSecret` fields; invalid/expired/unknown-user → null.
- handlers: mint 201 shape incl. one-time token; missing name 400; past expiresAt 400; list excludes hashes; delete 204/404; ownership enforcement via two seeded users.

### 5.3 `/api` workspace

- `api/strategies/patStrategy.spec.js`: wrapper-level (module-mock style like `jwtStrategy.spec.js` — acceptable here because the real verify logic is covered in 5.2): bearer extraction, missing/malformed header → fail(401), success passes user through and sets `req.patId`.
- `api/server/middleware/requireJwtAuth` PAT routing spec (extend existing middleware spec dir): with a registered fake-but-real passport `pat` strategy — `Authorization: Bearer lcp_…` selects `['pat']`; `Bearer eyJ…` still selects `['jwt']`; openid cookie combination unaffected; on PAT success `req.authStrategy === 'pat'` and `tenantContextMiddleware` chained (assert ALS context present downstream).
- Integration (supertest, real PG via `api/test/pgSetup.js`): express app with `passport.use(jwtLogin())` + `passport.use('pat', patLogin())` + the real auth router + one `requireJwtAuth`-protected probe route. Flow: seed user → mint via JWT → probe route 200 with PAT bearer → list shows it → PAT-mint attempt 403 → `DELETE /pat/current` with PAT → probe route 401. This is the M1 acceptance test.

### 5.4 Manual (per plan §8)

`librecode` M0 script pointed at a live backend: password login → mint → JWT discarded → chat SSE stream under PAT bearer → revoke from web-UI-less second terminal → stream/API calls 401.

## 6. File manifest

| action | file | responsibility |
|---|---|---|
| MODIFY | `packages/data-schemas/src/db/schema/auth.ts` | `personal_access_tokens` table + `publicPersonalAccessTokensColumns` |
| MODIFY | `packages/data-schemas/src/db/schema/index.ts` | export table + projection |
| MODIFY | `packages/data-schemas/src/db/sweeper.ts` | TTL sweep registration |
| CREATE | `packages/data-schemas/drizzle/0008_*.sql` | generated via `npm run db:generate` |
| CREATE | `packages/data-schemas/src/types/pat.ts` | `PatCreateData/PatCreateResult/PatListItem` |
| MODIFY | `packages/data-schemas/src/types/index.ts` | export types |
| CREATE | `packages/data-schemas/src/methods/pat.ts` | `createPatMethods` (create/validate/list/delete/deleteAll) |
| MODIFY | `packages/data-schemas/src/methods/index.ts` | wire into `AllMethods` + `createMethods` |
| CREATE | `packages/data-schemas/src/methods/pat.spec.ts` | §5.1 |
| CREATE | `packages/api/src/pat/verify.ts` | DI verify fn, jwtStrategy-parity user normalization |
| CREATE | `packages/api/src/pat/handlers.ts` | mint/list/revoke express handlers + non-PAT mint guard |
| CREATE | `packages/api/src/pat/index.ts` | module exports |
| MODIFY | `packages/api/src/index.ts` | export `pat` module |
| CREATE | `packages/api/src/pat/verify.spec.ts`, `handlers.spec.ts` | §5.2 |
| CREATE | `api/strategies/patStrategy.js` | thin passport Strategy wrapper (`patLogin()`) |
| MODIFY | `api/strategies/index.js` | export `patLogin` |
| MODIFY | `api/server/index.js` | `passport.use('pat', patLogin())` at ~line 261 |
| MODIFY | `api/server/middleware/requireJwtAuth.js` | `lcp_` sniff in `getAuthStrategies` |
| MODIFY | `api/server/middleware/optionalJwtAuth.js` | same sniff |
| MODIFY | `api/server/routes/auth.js` | mount 4 `/pat` routes via `createPatHandlers` |
| CREATE | `api/strategies/patStrategy.spec.js`, middleware/integration specs | §5.3 |

Build order within M1: schema+migration → methods (+spec) → packages/api verify/handlers (+specs) → `/api` wiring (+specs) → integration spec → CLI `auth` commands consume `POST/GET/DELETE /api/auth/pat`.
