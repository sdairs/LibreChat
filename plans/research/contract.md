# M0 Backend API Contract — verified against branch `librecode` HEAD (dbafe2e1b, 2026-07-22)

Re-verification of `plans/cli.md` §3/§4 for the M0 headless client. Every claim below was read from source at this HEAD; citations are `file:line`. Anything that differs from `plans/cli.md` is repeated in the **DRIFT** section at the end — read that first if you already know the old plan.

Storage headline: the datastack migration did **not** change any request/response shape used by M0. Users, sessions, conversations, and messages live in **Postgres via Drizzle** (`packages/data-schemas/src/methods/user.ts:1-18`, `conversation.ts`, `message.ts:1-18` — all import `drizzle-orm` and `~/db/schema`); conversation/message **search** is ClickHouse (`packages/data-schemas/src/clickhouse/{index,queries}.ts`, used via `searchConversationsIndex` in `conversation.ts:939`).

---

## 1. Auth

### 1.1 Login

`POST /api/auth/login` — route `api/server/routes/auth.js:43-52` (middleware: `logHeaders`, `loginLimiter`, `checkBan`, `validateEmailLogin`, local-or-LDAP passport, `setBalanceConfig`). Controller `api/server/controllers/auth/LoginController.js:5-26`.

Request body: `{ email, password }` (plus optional `token` for turnstile setups — not needed for M0).

Responses:
- **No 2FA** → `200 { token, user }` — `LoginController.js:16-21`. `user` is the full user row minus `password`, `totpSecret`, `__v`, with `id` added as string.
- **2FA enabled** → `200 { twoFAPending: true, tempToken }` — `LoginController.js:11-14`. Then `POST /api/auth/2fa/verify-temp` (`auth.js:92-98`) with body `{ tempToken, token }` (TOTP) **or** `{ tempToken, backupCode }` → `200 { token: authToken, user }` — `api/server/controllers/auth/TwoFactorAuthController.js:14-56`.

Both success paths call `setAuthTokens` (`api/server/services/AuthService.js:653-694`), which also sets two httpOnly cookies on the response: `refreshToken` and `token_provider=librechat` (`AuthService.js:674-685`, `sameSite: 'strict'`).

### 1.2 Access token (JWT)

- Signed with `JWT_SECRET`; payload exactly `{ id, username, provider, email }` — `packages/data-schemas/src/methods/user.ts:712-729` (`generateToken`).
- Lifetime `SESSION_EXPIRY`, default **15 min** (`DEFAULT_SESSION_EXPIRY = 1000*60*15`, `user.ts:21`; applied `AuthService.js:671-672`).
- Sent as `Authorization: Bearer <token>` — helper `packages/data-provider/src/headers-helpers.ts:7-13` (`setTokenHeader` sets `axios.defaults.headers.common`).
- Verified by passport JWT strategy `api/strategies/jwtStrategy.js:7-33` (`ExtractJwt.fromAuthHeaderAsBearerToken()`; loads user by `payload.id` from Postgres).

### 1.3 Refresh

`POST /api/auth/refresh` — `auth.js:53`, controller `refreshController` in `api/server/controllers/AuthController.js:155-303`.

- The refresh token is read **only from the `refreshToken` cookie** (`AuthController.js:156, 259`) — never accepted in the body. Verified against `JWT_REFRESH_SECRET` (`:265`), matched to a stored session (`findSession`, `:279-285`).
- Success → `200 { token, user }` and rotated cookies via `setAuthTokens` (`:288-290`).
- **No cookie → `200` with plain-text body `'Refresh token not provided'`** (`:260-262`) — a 200, not a 401; a Node client must check the body shape, not just status.
- Expired/no session → `401` text (`:297`) or `403` (`:291-295`).
- Refresh-token lifetime: `REFRESH_TOKEN_EXPIRY`, default **7 days** (`packages/data-schemas/src/methods/session.ts:23`).
- No CSRF middleware anywhere on `/api/auth/*` (`auth.js` full file) → a plain cookie jar suffices.

### 1.4 Logout

`POST /api/auth/logout` — `auth.js:42`, `requireJwtAuth`. Controller `api/server/controllers/auth/LogoutController.js:24-45+`: revokes the session matching the `refreshToken` cookie (`logoutUser`, `AuthService.js:178-181`), clears cookies. Send both the Bearer header and the cookie jar.

---

## 2. Bootstrap

Mounts: `api/server/index.js:280` (`/api/auth`), `:301` (`/api/endpoints`), `:303` (`/api/models`), `:304` (`/api/config`, with `optionalJwtAuth`), `:293-295` (`/api/search`, `/api/messages`, `/api/convos`), `:311` (`/api/agents`).

- `GET /api/config` — `optionalJwtAuth` (`index.js:304`), handler `api/server/routes/config.js:207`. **Unauthenticated** callers get a trimmed pre-login payload only (social logins, turnstile, minimal `interface`) — `config.js:213-246`. **Authenticated** callers get the full `TStartupConfig` including `interface.*` flags, `modelSpecs`, `balance` (`config.js:248+`). M0 must call it *after* login to gate features.
- `GET /api/endpoints` — `requireJwtAuth` (`api/server/routes/endpoints.js:9`) → `TEndpointsConfig` (`Record<endpoint, TConfig|null>`; endpoint offerable iff non-null, sort by `.order`). Also `GET /api/endpoints/token-config` (`endpoints.js:10`).
- `GET /api/models` — `requireJwtAuth` (`api/server/routes/models.js:6`) → `TModelsConfig = Record<endpoint, string[]>`; default model = first array entry.
- `GET /api/search/enable` — `requireJwtAuth` (`api/server/routes/search.js:8-15`); returns `false` unless `SEARCH` env is enabled, else the result of `pingSearch()` (ClickHouse ping).

Data-service wrappers: `getAIEndpoints`/`getModels` in `packages/data-provider/src/data-service.ts` (unchanged pattern); URL builders in `api-endpoints.ts`.

---

## 3. Conversations and messages (Postgres-backed)

### 3.1 List

`GET /api/convos` — `api/server/routes/convos.js:38-74` (router-wide `requireJwtAuth`, `convos.js:33`).

Query params (`convos.js:39-56`, typed `ConversationListParams`, `packages/data-provider/src/types/queries.ts:15-23`):
`limit` (default 25), `cursor`, `isArchived`, `search`, `sortBy` (`title|createdAt|updatedAt`, default `updatedAt`), `sortDirection` (`asc|desc`, default `desc`), `tags` (repeatable), `projectId` (`unassigned` or id).

Response `{ conversations, nextCursor }` — implementation `packages/data-schemas/src/methods/conversation.ts:891-1052` (Drizzle keyset pagination; `nextCursor` is a base64 JSON keyset, opaque to the client). Each conversation is a **minimal projection**: `conversationId, endpoint, title, createdAt, updatedAt, user, model, agent_id, assistant_id, spec, iconURL, chatProjectId, pinned` (`conversation.ts:983-1045`; client type `MinimalConversation`, `queries.ts:25-28`). Full settings require the by-id fetch.

`search` goes through ClickHouse (`searchConversationsIndex`, `conversation.ts:936-948`).

URL builder: `endpoints.conversations(params)` → `/api/convos?...` (`packages/data-provider/src/api-endpoints.ts:113-119`); data-service `listConversations`/`getConversations` (`data-service.ts:826-835`).

### 3.2 Single conversation / messages

- `GET /api/convos/:conversationId` — `convos.js:76-85`; 200 full convo or 404 empty body.
- `GET /api/messages/:conversationId` — `api/server/routes/messages.js:280-309` (router-wide `requireJwtAuth`, `messages.js:23`); returns a **flat JSON array** of messages (parallel validation + fetch). Data-service `getMessagesByConvoId` (`data-service.ts:926-934`; returns `[]` client-side for `new`/`PENDING` ids).
- Title polling fallback: `GET /api/convos/gen_title/:conversationId` — `convos.js:87-113`. The server now **blocks with exponential backoff (~15.5 s max)** waiting for the cached title before answering `{ title }` or 404; one client-side retry loop on 404 is still reasonable but most calls resolve in a single request.

### 3.3 Send-turn threading inputs

Continuing a conversation = next chat POST with the same `conversationId`, `parentMessageId` = resolved active leaf, matching `endpoint`/`model`/`agent_id`. `TPayload` (`packages/data-provider/src/types.ts:122+`), `TSubmission` (`types.ts:156+`, `ephemeralAgent` at `:169`).

Server-side guard: a `parentMessageId` that doesn't exist in the DB is rejected before job creation (`isUnpersistedPreliminaryParent`, `api/server/controllers/agents/request.js:205-214`) — the CLI must only use persisted messageIds as parents.

---

## 4. Chat send + stream (the biggest change vs the plan)

### 4.1 Two-phase architecture — POST returns JSON, SSE rides a separate GET

The agents controller is now the **ResumableAgentController**. `POST /api/agents/chat/:endpoint` does **not** stream. Flow:

1. `POST /api/agents/chat/:endpoint` (or `/api/agents/chat/` for saved agents) — routes `api/server/routes/agents/chat.js:109` (`/`) and `:119` (`/:endpoint`), mounted under `requireJwtAuth` at `agents/index.js:55` and `:476-477`. Middleware chain: PII filter, moderation, agent access, `validateConvoAccess`, `buildEndpointOption` (`chat.js:74-80`).
2. Server generates `conversationId` upfront if absent/`new`; **`streamId === conversationId` always** (`request.js:229-234`).
3. Server responds **immediately** with `200 { streamId, conversationId, status: 'started' }` (`request.js:253`) and continues generation in the background via `GenerationJobManager`.
4. Client subscribes: **`GET /api/agents/chat/stream/:streamId`** (`agents/index.js:71-170`) — this is the SSE connection (`Content-Type: text/event-stream`). Add `?resume=true` when reattaching (`:73`, `:134-153`). 404 = job finished and cleaned up (fetch messages from the DB instead); 403 = not your job.
5. Concurrency guard on the POST: `429` with violation info if too many pending requests (`request.js:222-227`); the web client also retries `503 { code: 'SERVER_NOT_READY' }` honoring `Retry-After` (`useResumableSSE.ts:169-190, 1510-1600`).

The old stream-on-POST behavior survives **only** for assistants endpoints (`client/src/hooks/SSE/useAdaptiveSSE.ts:28-31` routes assistants to legacy `useSSE`, everything else to `useResumableSSE`). M0 targets agents routes, so implement POST-then-subscribe only.

URL/body builder is still `createPayload` (`packages/data-provider/src/createPayload.ts:14-58`): `server = EndpointURLs[agents] + '/' + endpoint` (`:35`; `EndpointURLs` at `packages/data-provider/src/config.ts:2159-2163` → `/api/agents/chat`). Payload = `userMessage` + `endpointOption` + `{ endpoint, addedConvo, isTemporary, isRegenerate, editedContent, conversationId, isContinued, ephemeralAgent, manualSkills, timezone }` (`createPayload.ts:42-55`). `timezone` comes from `Intl.DateTimeFormat().resolvedOptions().timeZone` (`:6-12`) — works in Node. Strip nullish values with `removeNullishValues` before POSTing (web does: `useResumableSSE.ts:1512-1514`).

### 4.2 SSE wire format

On the stream GET, every frame is written as `event: <name>\ndata: <json>\n\n` (`agents/index.js:103-116`). Event names actually used:

- **`message`** (default) — everything below.
- **`error`** — `{ error }` payload, connection then ends (`agents/index.js:124-130`; legacy path `packages/api/src/utils/events.ts:20-23`).
- **`attachment`** as an SSE event name exists only on the *legacy* (assistants) path (`api/server/controllers/agents/callbacks.js:652-656`: emits `res.write('event: attachment...')` when no streamId, but `emitChunk(streamId, { event:'attachment', data })` on the resumable path). On the resumable stream, attachments arrive **inside `message` frames** as `{ event: 'attachment', data: TAttachment }`.

### 4.3 Frame taxonomy (discriminated by JSON keys inside `message` events)

Verified against server emitters and the client dispatch in `client/src/hooks/SSE/useResumableSSE.ts:781-1174` (the authoritative reference for M0; the legacy dispatch in `useSSE.ts:106-278` matches minus sync/steer):

| Key/shape | Meaning | Server source |
|---|---|---|
| `{ created: true, message, streamId }` | User message persisted; merge `message` into your user message (authoritative `messageId`/`conversationId`; carries `files`, `manualSkills` if sent) | `request.js:497-517` |
| `{ event: '<StepEvents.*>', data }` | Agent step stream: `on_run_step`, `on_run_step_delta`, `on_run_step_completed`, `on_message_delta`, `on_reasoning_delta`, `on_agent_update` — enum `packages/data-provider/src/types/runs.ts:34-46` | agent callbacks |
| `{ event: 'on_context_usage' \| 'on_token_usage', data }` | Live context-budget / token+cost telemetry — `UsageEvents`, `runs.ts:56-59` | GenerationJobManager |
| `{ event: 'on_pending_action', data: PendingAction }` | HITL pause (tool approval / ask-user) — `ApprovalEvents`, `runs.ts:66-68`; respond via `POST /api/agents/chat/resume` | ApprovalLifecycle |
| `{ event: 'on_steer_applied', data: TSteerAppliedEvent }` | A queued steer was injected mid-run — `SteerEvents`, `runs.ts:77-79` | SteeringLifecycle |
| `{ event: 'attachment', data: TAttachment }` | Generated images, code-output files, citations, memory notices | `callbacks.js:652-656` |
| `{ event: 'title', data: { conversationId, title } }` | Server-generated conversation title (fires in parallel with turn 1) | `request.js:452-458` |
| `{ sync: true, resumeState, pendingEvents }` | Only on `?resume=true` reattach: full catch-up state + gap events | `agents/index.js:140` |
| `{ type: '<ContentTypes.*>', ... }` | Content-part frames (`text`, `think`, `tool_call`, `image_url`, …) — enum `runs.ts:4-17`; mostly seen inside `pendingEvents` replay on this branch | content handlers |
| `{ final: true, conversation, title, requestMessage, responseMessage, pendingSteers? }` | End of turn. `responseMessage.unfinished: true` when stopped early; abort-final adds `aborted: true` and possibly `earlyAbort: true` (no DB rows written) | `request.js:786-828`; abort variant `packages/api/src/stream/GenerationJobManager.ts:875-905`; error-final `controllers/agents/errors.js:129` |
| `{ text/response, message, ... }` (no discriminator) | Legacy cumulative-text fallback, non-agent streams only | `api/server/utils/handleText.js` |

`resumeState` fields consumed by the client (shape reference `useResumableSSE.ts:940-1147`): `conversationId`, `userMessage`, `responseMessageId`, `aggregatedContent`, `runSteps[]`, `collectedUsage[]`, `contextUsage`, `iconURL`, `model`, `sender`, `pendingAction?`, `pendingSteers?`, `titleEvent?`, `replayEvents[]`. M0 reattach recipe: apply `runSteps` as `on_run_step` events, install `aggregatedContent` as the in-progress response content, then process `replayEvents` and `pendingEvents` in order.

### 4.4 Abort

`POST /api/agents/chat/abort` — `agents/index.js:271` (after `requireJwtAuth`). Body: any of `{ streamId, conversationId, abortKey }` (`:276-285`; `streamId === conversationId`, so `{ streamId: conversationId }` suffices). Success → `{ success: true, aborted: <streamId>, pendingSteers? }` (`:411-417`); unknown job → `404 { error: 'Job not found', streamId }` (`:421`). Subscribers also receive an aborted `final` frame on the stream. Partial response is saved server-side before the route returns.

### 4.5 Status / discovery / resume

- `GET /api/agents/chat/active` → `{ activeJobIds: string[] }` (`agents/index.js:178-184`) — find in-flight generations after CLI restart.
- `GET /api/agents/chat/status/:conversationId` → inactive: `{ active: false, unrecoveredSteers? }`; active: `{ active, streamId, status, aggregatedContent, createdAt, resumeState, pendingAction?, unrecoveredSteers? }` (`agents/index.js:192-263`). A job paused on HITL (`status: 'requires_action'`) counts as active.
- Reattach: `GET /api/agents/chat/stream/:streamId?resume=true` → first frame is `sync` (`agents/index.js:134-153`), then live frames. Client resume-on-load reference: `client/src/hooks/SSE/useResumeOnLoad.ts`.
- HITL resume: `POST /api/agents/chat/resume` (`chat.js:99`; server restores the paused turn's config, `chat.js:36-72`).
- Steering: `POST /api/agents/chat/steer` and `/chat/steer/cancel` (`agents/index.js:441-462`).

---

## 5. Node-portability gaps (all four re-confirmed)

1. **Cookie jar + refresh loop** — the axios interceptors that queue requests and refresh on 401 are gated `if (typeof window !== 'undefined')` (`packages/data-provider/src/request.ts:283`) → inert in Node. The CLI implements: persist `Set-Cookie` (`refreshToken`, `token_provider`) from login; on 401, `POST /api/auth/refresh` with the cookie; treat a 200 *text* body as failure (see §1.3); retry with the new Bearer token. (Made obsolete by M1 PATs.)
2. **SSE transport** — both web hooks use browser-only `sse.js` (XHR): `useSSE.ts:3`, `useResumableSSE.ts:3`. Nothing SSE lives in data-provider. The CLI needs a fetch-based GET + incremental `text/event-stream` parser + the §4.3 dispatch. Note the transport is now a **GET** (simpler than the streaming-POST the plan assumed).
3. **BASE_URL** — resolves via `document.querySelector('base')` only when `typeof process === 'undefined'` or `process.browser === true`; in plain Node it stays `''` (`packages/data-provider/src/api-endpoints.ts:6-21`). Set `axios.defaults.baseURL` (and prefix SSE URLs) with the profile's backend URL.
4. **Multipart** — `request.postMultiPart` still hardcodes `headers: { 'Content-Type': 'multipart/form-data' }` with no boundary (`request.ts:23-29`); broken with Node `form-data`. Not needed for M0 (no uploads); implement a proper multipart helper at M5.

Data-provider remains plain-Node safe otherwise: deps are only `axios, dayjs, js-yaml, zod` (`packages/data-provider/package.json`), and `createPayload`'s `Intl` call works in Node.

---

## 6. Threading: last-sibling active-leaf rule

- `buildTree` is in data-provider and **pure/Node-safe** — `packages/data-provider/src/messages.ts:5-50`. Builds the forest from the flat array, tracking `children`, `depth`, `siblingIndex` (insertion order per parent).
- The web client's leaf derivation is now `selectActiveBranchTail` (`client/src/utils/messages.ts:29-58`): walk from the roots, at each level pick `siblings[siblings.length - siblingIdx - 1]` where `siblingIdx` defaults to 0 — i.e. **the last (most recently appended) sibling**, exactly the rule in the plan; nonzero `siblingIdx` only exists for the web branch-switcher UI. Messages arrive from `GET /api/messages/:conversationId` in insertion order, so "last sibling" = latest branch.
- M0: run `buildTree`, walk with `siblingIdx = 0` at every level; the resulting leaf's `messageId` is the next `parentMessageId`. Remember the server rejects unpersisted parents (`request.js:205-214`).

---

## 7. DRIFT vs `plans/cli.md`

1. **[MAJOR — changes M0's SSE client design] Chat streaming is two-phase.** cli.md §3.3 describes SSE frames arriving on the `POST /api/agents/chat/:endpoint` response, and librecode.md §4 plans a "fetch-based streaming POST". On this HEAD the POST returns `{ streamId, conversationId, status: 'started' }` immediately (`request.js:253`) and **all** SSE arrives on `GET /api/agents/chat/stream/:streamId` (`agents/index.js:71`). Stream-on-POST survives only for assistants endpoints (`useAdaptiveSSE.ts:28-31`). Consequences for M0: the SSE client is a plain GET (no streaming-POST body needed); `streamId === conversationId`; a new conversation's id comes from the POST response, not the `created` frame; reattach and first attach are the same code path (`?resume=true` flag).
2. **Frame taxonomy additions.** New since the plan: `{ event: 'on_steer_applied' }` (`runs.ts:77-79`), `pendingSteers`/`unrecoveredSteers` on final/abort/status payloads, and `title` arriving with a `data` envelope `{ event:'title', data:{conversationId,title} }` (`request.js:452-458`). `final` frames now also carry `requestMessage` and `title`. On the resumable stream, attachments are `message`-event frames `{ event:'attachment', data }`, not a distinct SSE event name (that name only survives on the legacy assistants path).
3. **`createPayload` gained fields**: `manualSkills` and `timezone` (`createPayload.ts:26-27, 53-54`); `TSubmission` carries `manualSkills` too. Harmless to omit in M0; `timezone` is free in Node.
4. **Conversation list**: params grew `sortDirection` and `projectId` (`convos.js:43-47`); the response rows are minimal 13-field projections (`conversation.ts:983-1045`), not full conversations — fetch `/api/convos/:id` for settings before resuming. Citation shift: data-service `getConversations` now `data-service.ts:833-835`, `getMessagesByConvoId` now `:926-934`.
5. **`gen_title` polling is server-blocking now** (`convos.js:87-113` sleeps with backoff up to ~15.5 s before 404) — cli.md's "404-retry" loop still works but is usually a single call. Title also arrives on the live stream, so M0 only needs this as fallback.
6. **Refresh failure is a 200** with text body `'Refresh token not provided'` (`AuthController.js:260-262`) — cli.md implied normal 401 handling; the CLI's refresh wrapper must treat non-JSON 200 as failure. A second cookie `token_provider` is set alongside `refreshToken` (`AuthService.js:680-685`).
7. **Datastack**: cli.md's citations to `AuthService.js:671-672/674-685`, `user.ts:712-729`, `jwtStrategy.js:7-33` all still hold, but the backing store is Postgres/Drizzle, not Mongo, and session/refresh-token constants moved: `DEFAULT_SESSION_EXPIRY` → `user.ts:21`, `DEFAULT_REFRESH_TOKEN_EXPIRY` → `session.ts:23`. Search is ClickHouse (`SEARCH` env + `pingSearch`, `search.js:10-15`) — consistent with cli.md §9.4.
8. **Line-number shifts (same behavior)**: login route `auth.js:43-52` ✓; chat POST routes now `chat.js:109` and `:119` (was 74-119); abort route now `agents/index.js:271` (was 266-271); stream route `agents/index.js:71` ✓; `EndpointURLs` `config.ts:2159-2163` ✓; `buildTree` `messages.ts:5-50` ✓; leaf walk renamed to `selectActiveBranchTail`, still `client/src/utils/messages.ts:29-58` ✓; `request.ts` window-gate at `:283`, `postMultiPart` at `:23-29` ✓; BASE_URL logic `api-endpoints.ts:6-21` (was 6-16) ✓.
9. **New M0-relevant guard**: POST chat rejects an unpersisted `parentMessageId` (`request.js:205-214`) and enforces a per-user pending-request cap with 429 (`request.js:222-227`).

## 8. M0 recipe (condensed)

1. `POST /api/auth/login` `{email,password}` → capture `token` + cookie jar (handle `twoFAPending` fork).
2. `GET /api/config` (authed) → `GET /api/endpoints` → `GET /api/models` (both Bearer).
3. `GET /api/convos?limit=25` → pick conversation → `GET /api/convos/:id` + `GET /api/messages/:id`.
4. `buildTree` + last-sibling walk → `parentMessageId`.
5. `createPayload` from a `TSubmission` (set `axios.defaults.baseURL` first) → `POST <server>` → `{ streamId }`.
6. `GET /api/agents/chat/stream/<streamId>` (Bearer header) → dispatch frames per §4.3 until `final`.
7. Reattach test: kill the client mid-stream, then `GET /api/agents/chat/status/:conversationId` → if active, `GET .../stream/:streamId?resume=true`, apply `sync`, continue.
8. Abort test: `POST /api/agents/chat/abort` `{ streamId }` while a second run streams.

## Addendum — discovered during M0 implementation (verified live)

- **`/api/agents/*` requires a browser-shaped `User-Agent`.** `api/server/routes/agents/index.js:57` mounts `uaParser` (`api/server/middleware/uaParser.js`), which rejects non-browser UAs with SSE `event: error` / `{"message":"Illegal request"}` on the chat POST, stream GET, abort, and status routes. Any Node client must send a browser UA on both axios and the SSE fetch. Auth/config/convos routes are unaffected.
- Frame order observed live: `created` → `on_context_usage` → `on_run_step` → `on_message_delta`×N → `on_token_usage` → `final`. `on_message_delta.data` = `{id, delta:{content:[{type:'text',text}]}}`.
- Abort returns `{success:true, aborted:<streamId>}`; the subscribed stream then receives `final` with `aborted:true`.
- Resume (`?resume=true`) yields a leading `sync` frame carrying `resumeState.aggregatedContent` (+ `pendingEvents` replayable through the same dispatcher).
