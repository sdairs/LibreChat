# M4 Conversation-Management Surface — verified against branch `librecode` HEAD (54fdc3232, 2026-07-22)

Scope: everything the LibreCode TUI needs for milestone M4 (plans/librecode.md §6 item 4):
list/search/filter, bookmarks/tags, mutations (archive/pin/rename/delete), fork/duplicate,
share links, import/export. Datastack on this branch: **Postgres** (convos/messages, Drizzle DAL
in `packages/data-schemas/src/methods/`) + **ClickHouse** (search index, `packages/data-schemas/src/clickhouse/`).
All routes below live-probed for mounting (401 on unauthenticated GET = mounted behind JWT;
`GET /api/share/<bogus>` → 404 = public share sub-router mounted).

Companion docs: `plans/research/contract.md` (auth, chat core, message hydration),
`plans/research/tools-surface.md` (M3). This doc supersedes `plans/cli.md` §9.4 (drift in §8 below).

---

## 1. List / filter — `GET /api/convos`

Route: `api/server/routes/convos.js:38-74` (JWT via `router.use(requireJwtAuth)` :33).
DAL: `getConvosByCursor`, `packages/data-schemas/src/methods/conversation.ts:891-1052`.

### 1.1 Query params (all optional)

| Param | Parsing | Default | Notes |
|---|---|---|---|
| `limit` | `parseInt` (convos.js:39) | 25 | no server max cap |
| `cursor` | opaque string (:40) | — | base64 JSON keyset, see 1.3 |
| `isArchived` | `isEnabled()` — only literal `"true"`/`true` is truthy (:41) | false | filter is **exact-match both ways**: default lists only non-archived; `isArchived=true` lists only archived (conversation.ts:922) |
| `search` | `decodeURIComponent` (:42) | — | ClickHouse title search, see §2.2 |
| `sortBy` | string (:43) | `updatedAt` | allowlist `title\|createdAt\|updatedAt`; anything else → DAL throws → **500** (conversation.ts:913-918) |
| `sortDirection` | string (:44) | `desc` | anything ≠ `asc` coerces to `desc` (conversation.ts:919) |
| `projectId` | first value if array (:45-47) | — | must be `unassigned` or 24-hex Mongo-style id, else **400** `{error}` (:35-36,49-51); `unassigned` → `chat_project_id IS NULL` (conversation.ts:928-932) |
| `tags` | string or repeated `tags=a&tags=b` (:53-56) | — | PG `arrayOverlaps` — ANY-of semantics, not all-of (conversation.ts:924-926) |

Client param type: `ConversationListParams`, `packages/data-provider/src/types/queries.ts:15-23`
(note: it omits `limit`, which the server accepts). Query-string serialization: `buildQuery`
(`packages/data-provider/src/api-endpoints.ts:25-41`) — arrays become repeated keys, empty
arrays/empty strings dropped. Endpoint builder: `conversations()` `api-endpoints.ts:115-117`.

### 1.2 Response — `{ conversations: [...], nextCursor: string|null }`

Projection is fixed (conversation.ts:984-999 select → :1026-1045 mapping). Each row carries
**13 domain fields plus `_id`** (14 keys max), passed through `stripNulls` so null columns are
*absent*, not null:

`_id` (PG uuid), `conversationId`, `endpoint`, `title`, `createdAt`, `updatedAt`, `user`,
`model`, `agent_id`, `assistant_id`, `spec`, `iconURL`, `chatProjectId`, `pinned`.

The client-side type `MinimalConversation` (queries.ts:25-28) only declares 7 of these — it is
stale-narrow; trust the server projection above. **`isArchived` and `tags` are NOT in the list
projection** — the list is implicitly filtered by them instead. `pinned` IS returned but there is
no pinned-first server ordering; the web UI partitions pinned client-side.

### 1.3 Cursor

Base64(JSON `{primary, secondary, id}`) keyset over `(sortColumn, updatedAt, id)` —
built at conversation.ts:1017-1023, decoded at :1242-1261. Invalid cursors are silently ignored
(restart from beginning, logged warn). Treat as opaque; never construct one.

### 1.4 Single convo

`GET /api/convos/:conversationId` (convos.js:76-85) → full conversation doc (all settings fields,
`toConversationDoc`) or bare 404. Covered in contract.md §3.2.

### 1.5 Title polling

`GET /api/convos/gen_title/:conversationId` (convos.js:87-113): long-polls the title cache with
exponential backoff 500ms→8s (~15.5s max), 200 `{title}` (cache entry is then deleted — one-shot)
or 404 `{message}`. Prefer the SSE `title` event; use this only as reconnect fallback.

---

## 2. Search (ClickHouse-backed)

### 2.1 Gate — `GET /api/search/enable`

`api/server/routes/search.js:10-15` (JWT required): returns literal `false` when env `SEARCH`
is not enabled, else `pingSearch()` result (boolean body). Server-side enablement =
`SEARCH=true` **and** `CLICKHOUSE_URL` set (`packages/data-schemas/src/clickhouse/client.ts:12-14`);
ping never throws (client.ts:52-58). Data-service: `searchEnabled()` → `endpoints.searchEnabled()`
(`/api/search/enable`, api-endpoints.ts:153).

**Trap:** `api-endpoints.ts:150-151` still defines a `search()` builder for `GET /api/search?q=` —
**no such backend route exists** (search.js only has `/enable`) and nothing in data-service uses it.

### 2.2 Convo search — `GET /api/convos?search=<q>`

DAL flow (conversation.ts:936-948): `searchConversationsIndex(q, {user})` queries CH table
`convos_search` over the **title** column (`clickhouse/queries.ts:53-58` → shared `searchIndex`
:24-45): `hasAnyTokens` (case-insensitive, ANY-token OR-match), scoped by explicit
`(tenant_id, user_id)`, `ORDER BY updated_at DESC`, **`LIMIT 100`** (`SEARCH_HIT_LIMIT`,
queries.ts:5). Returned ids feed an `IN (...)` condition on the normal PG query, so response
shape/projection/pagination are identical to §1.2 — but the candidate set is capped at 100
convos. Zero hits → `{conversations: [], nextCursor: null}` immediately; CH outage → 500.
No match highlighting of any kind.

### 2.3 Message search — `GET /api/messages?search=<q>`

Route: `api/server/routes/messages.js:25-106` (search branch :53-96).
Flow: `searchMessages(q, {user}, true)` (`packages/data-schemas/src/methods/message.ts:886-897`)
→ CH `messages_search` over the **text** column, same 100-hit cap → full message rows rehydrated
from PG (`getMessages({messageIds})`) — hits are complete `TMessage` docs, not snippets, **no
highlighting** (the legacy Meilisearch `_formatted` payload is gone on this branch).
The route then intersects hits with the user's visible convos (`getConvosQueried`,
conversation.ts:1054-1107) and enriches each hit with `title` + `model` from its conversation
(messages.js:80-94).

Response: `{ messages: TMessage[], nextCursor: null }` — **`nextCursor` is always null for
search** (message.ts:893,896); the `cursor` query param only affects the convo-map subset, not
the hits. Practically: one page, ≤100 results, recency-ordered.

Param/response types: `MessagesListParams` / `MessagesListResponse`, queries.ts:57-71;
data-service `listMessages` (data-service.ts:893-895).

TUI recommendation: use `?search=` on `/api/convos` for the conversation picker and `?search=` on
`/api/messages` for a "search in chats" results pane (group hits by `conversationId`, show
`title`, open convo at `messageId`).

---

## 3. Bookmarks / tags — `/api/tags`

Route file: `api/server/routes/tags.js`. **Every route** is behind JWT *and*
`generateCheckAccess({permissionType: PermissionTypes.BOOKMARKS, permissions: [Permissions.USE]})`
(tags.js:17-24, applied via `router.use`) — a role without BOOKMARKS.USE gets 403 on all of them.
Client gate: `interface.bookmarks` startup flag.

DAL: `packages/data-schemas/src/methods/conversationTag.ts`. Tag doc shape (`LeanConversationTag`,
conversationTag.ts:12-24, stripNulls applied): `{_id, user, tag, description?, count, position,
createdAt?, updatedAt?, tenantId?}` — `count` = number of convos carrying the tag, `position` =
1-based sort order.

| Route | Body | Response | Notes |
|---|---|---|---|
| `GET /api/tags` (tags.js:32-44) | — | 200 `TConversationTag[]` ordered by `position` asc | |
| `POST /api/tags` (:52-60) | `{tag, description?, addToConversation?, conversationId?}` | 200 tag doc | existing tag short-circuits and is returned as-is (conversationTag.ts:149-156); with `addToConversation:true` + uuid `conversationId`, appends tag to that convo and starts `count` at 1 (:165,183-192) |
| `PUT /api/tags/:tag` (:68-81) | `{tag?, description?, position?}` | 200 updated doc / 404 `{error:'Tag not found'}` | rename cascades `array_replace` into every convo's `tags` (:267-271); rename onto an existing tag → 500 (`Tag already exists` is swallowed into the generic error); `position` shifts siblings (:201-236) |
| `DELETE /api/tags/:tag` (:89-102) | — | 200 deleted doc / 404 | strips the tag from all convos and closes the position gap (:316-329) |
| `PUT /api/tags/convo/:conversationId` (:110-122) | `{tags: string[]}` | 200 `string[]` (the convo's new tag set) | full-replace reconciliation: increments/upserts added tags, decrements removed (conversationTag.ts:342-399); convo must exist and be uuid → else 500 |

`:tag` path params are `decodeURIComponent`-ed server-side (tags.js:70,91) — always
`encodeURIComponent` when building the URL (the data-provider builder does:
api-endpoints.ts:466-467). Data-service: `getConversationTags/createConversationTag/
updateConversationTag/deleteConversationTag/addTagToConversation` (data-service.ts:1230-1256).
Request/response types: `TConversationTagRequest` etc., `packages/data-provider/src/types.ts:392-409`.

**Trap:** data-service `rebuildConversationTags()` (data-service.ts:1259-1261) posts to
`/api/tags/rebuild` — **no such server route**; dead client code, do not port.

List filtering by tag: `GET /api/convos?tags=<tag>` (§1.1) — OR-semantics across multiple tags.

---

## 4. Mutations — archive / pin / rename / delete

All in `api/server/routes/convos.js`. **The `{arg:{...}}` wrapper matrix** (the quirk to get right):

| Route | Body wrapper | Middleware | Success code | Response |
|---|---|---|---|---|
| `POST /api/convos/archive` (:189-215) | `{arg:{conversationId, isArchived}}` | `validateConvoAccess` | **200** | updated `TConversation` |
| `POST /api/convos/pin` (:217-243) | `{arg:{conversationId, pinned}}` | `validateConvoAccess` | **200** | updated `TConversation` |
| `POST /api/convos/update` (:255-287) | `{arg:{conversationId, title}}` | `validateConvoAccess` | **201** | updated `TConversation` |
| `DELETE /api/convos` (:115-163) | `{arg:{conversationId, source?, thread_id?, endpoint?}}` | `configMiddleware` | **201** | `{acknowledged, deletedCount, messages:{acknowledged,deletedCount}, conversationIds}` |
| `DELETE /api/convos/all` (:165-180) | none | `configMiddleware` | **201** | same shape |
| `POST /api/convos/fork` (:350-369) | **raw** body | fork limiters | 200 | `{conversation, messages}` |
| `POST /api/convos/duplicate` (:371-385) | **raw** body | fork limiters | **201** | `{conversation, messages}` |
| `POST /api/convos/import` (:318-340) | multipart | import limiters | **201** | `{message}` |

Validation details:
- archive: `isArchived` must be a real boolean (400 otherwise, :196-198). pin: same for `pinned`
  (:224-230). update: `title` must be string, trimmed + truncated to **1024** chars
  (`MAX_CONVO_TITLE_LENGTH` :246, :270).
- `validateConvoAccess` (`api/server/middleware/validate/convoAccess.js:31-79`): reads
  `body.conversationId ?? body.arg.conversationId`, skips new/unknown convos, denies (403 via
  `denyRequest` + violation scoring, env `CONVO_ACCESS_VIOLATION_SCORE`) when the convo belongs to
  another user; caches "authorized" 10 min.
- `DELETE /api/convos` with an empty `arg` → 400 `{error:'no parameters provided'}` (:120-124).
  Deleting a **nonexistent** conversationId → the DAL throws (`Conversation not found or already
  deleted.`, conversation.ts:1143-1145) → **500**, not 404. Same for `/all` when the user has zero
  convos. Treat 500 here as possibly-benign.
- Delete cascades (conversation.ts:1122-1197 + convos.js:146-157): messages, ClickHouse search rows,
  tag-count decrements, agent HITL checkpoints, tool calls, and the convo's shared links
  (`deleteConvoSharedLinksWithCleanup`). `/all` additionally wipes all the user's shared links.

Data-service reference (wrapping already handled): `archiveConversation`/`pinConversation`/
`updateConversation` post `{arg: payload}` (data-service.ts:841-850,878-885), `deleteConversation`
sends `{data:{arg: payload}}` on DELETE (:819-821), `clearAllConversations` bare DELETE (:823-825).
Types: `TUpdateConversationRequest` types.ts:298-301, `TDeleteConversationRequest/Response`
:342-356, `TArchiveConversationRequest` :358-362, `TPinConversationRequest` :365-370.

There is **no dedicated unarchive/unpin route** — same route with `isArchived:false` / `pinned:false`.

---

## 5. Fork / duplicate

### 5.1 `POST /api/convos/fork` (convos.js:350-369)

Raw JSON body (`TForkConvoRequest`, types.ts:421-427):

```json
{
  "conversationId": "<uuid>",
  "messageId": "<target messageId>",
  "option": "directPath" | "includeBranches" | "targetLevel",
  "splitAtTarget": false,
  "latestMessageId": "<required iff splitAtTarget>"
}
```

- `option` values are the `ForkOptions` enum (`packages/data-provider/src/config.ts:2815-2824`);
  omitted/empty → **`targetLevel`** (fork.js:97,132). Semantics
  (`api/server/utils/import/fork.js`): `directPath` = ancestor chain only (:123-128);
  `includeBranches` = path + siblings along it (:129-131, impl :180-214); `targetLevel` = path,
  siblings, and all descendants down to the target's level (:132-135, impl :222-284).
- `splitAtTarget:true` re-roots the tree at the target's level and forks from `latestMessageId`;
  missing `latestMessageId` → throw → 500 (fork.js:111-116, impl :293-360).
- The route always passes `records:true` (convos.js:359), so the response is the persisted
  `{conversation, messages}` (`TForkConvoResponse`) — fresh ids throughout
  (`cloneMessagesWithTimestamps` remaps every messageId and fixes child-after-parent timestamps,
  fork.js:16-76). `newTitle` is accepted by the util but **not** plumbed through the route body.

### 5.2 `POST /api/convos/duplicate` (convos.js:371-385)

Raw body `{conversationId, title?}` (`title` override works here, unlike fork) → **201**
`{conversation, messages}`. Whole-conversation clone via `targetLevel` from the last message
(fork.js:510-548).

### 5.3 Rate limits (shared budget for fork+duplicate — convos.js:290-291)

`FORK_IP_MAX`=30/`FORK_IP_WINDOW`=1min, `FORK_USER_MAX`=**7**/`FORK_USER_WINDOW`=1min
(`api/server/middleware/limiters/forkLimiters.js:7-10`). 429 body is the standard limiter payload.

---

## 6. Share links — `/api/share`

Route file: `api/server/routes/share.js`. DAL: `packages/data-schemas/src/methods/share.ts`.
Instance gate: env `ALLOW_SHARED_LINKS` (default on) controls whether the *public* sub-router
(GET `/:shareId`, `/:shareId/config`, `/:shareId/fork`, share-file routes) is even registered
(share.js:69-70,223).

### 6.1 Create — `POST /api/share/:conversationId`

share.js:444-482. JWT + role permission `SHARED_LINKS.CREATE` (`checkSharedLinksAccess`,
:50-54) — 403 without it. Body: `{targetMessageId?: string, snapshotFiles?: boolean}`
(`snapshotFiles:false` opts the link out of file snapshots, :461-462).
Response 200: `{_id, shareId, conversationId, targetMessageId?}` (share.ts:961).
Failure modes worth handling (all surface as 500 with generic message): share already exists for
that convo(+target) → `SHARE_EXISTS`; convo not owned → `CONVERSATION_NOT_FOUND`; empty convo →
`NO_MESSAGES` (share.ts:901-930). Whether the link is **public** is decided at create time from
the role's `SHARED_LINKS.SHARE_PUBLIC` permission (`grantPublic`, share.js:457-459,472).

### 6.2 Read own link for a convo — `GET /api/share/link/:conversationId`

share.js:422-442 → `{_id, success, shareId, targetMessageId, snapshotFiles, conversationId}`;
no active link → `{shareId: null, success: false}` (share.ts:1006-1008). Use `success` to decide
create vs update.

### 6.3 List own links — `GET /api/share`

share.js:387-420. Params: `cursor` (ISO date of last row), `pageSize` (default 10),
`sortBy` ∈ `createdAt|title` (default createdAt), `sortDirection` (default desc), `search`
(ClickHouse convo-title search reused, share.ts:752-766 — CH outage degrades to empty list, not
500). Response: `{links: [{shareId, title, createdAt, conversationId}], nextCursor, hasNextPage}`
(share.ts:790-799; types queries.ts:77-98).

### 6.4 Update — `PATCH /api/share/:shareId`

share.js:484-522. Body `{targetMessageId?: string, snapshotFiles?: boolean}` (non-string
targetMessageId → 400). **Rotates the shareId**: response `{_id, shareId: <NEW id>,
conversationId, targetMessageId}` (share.ts:1060,1074,1104-1109) — the old URL dies; re-print the
new URL after every update. Also refreshes the message snapshot to the convo's current messages.

### 6.5 Delete — `DELETE /api/share/:shareId`

share.js:524-537 → 200 `{success: true, shareId, message}` (via `deleteSharedLinkWithCleanup`)
or 404 `{message:'Share not found'}`.

### 6.6 Public fetch — `GET /api/share/:shareId`

share.js:237-260, `optionalJwtAuth` + `canAccessSharedLink`
(`packages/api/src/shared-links/access.ts:28-117`). Access rules: link must have the public ACL
grant; **anonymous** access additionally requires env `ALLOW_SHARED_LINKS_PUBLIC=true`
(access.ts:70-84) — otherwise 401 for anonymous / ACL check for authenticated users; non-public
links are visible to principals with VIEW (owner). Response (`SharedMessagesResult`,
share.ts:708-721): `{shareId, title, createdAt, updatedAt, conversationId, messages}` — convo id
and message ids are **re-anonymized per request**, message fields allowlisted/sanitized.
Related: `GET /api/share/:shareId/config` (startup payload for the share view, :226-235) and
`POST /api/share/:shareId/fork` (JWT, body `{targetMessageIndex?}` — an *index* into the shared
payload, not an id, because ids are re-anonymized; 201 `{conversation, messages}`, :262-290,
fork.js:403-500). Snapshotted share files: `GET /api/share/:shareId/files/:file_id[/download|/preview]`.

### 6.7 Share URL construction (web parity)

`client/src/utils/share.ts:3-6`: `new URL(`${apiBaseUrl()}/share/${shareId}`,
window.location.origin)` → **`<origin>/share/<shareId>`** — the SPA route, *not* `/api/share/...`.
The TUI should print `<serverBaseUrl>/share/<shareId>`.

---

## 7. Import / export

### 7.1 Import — `POST /api/convos/import`

convos.js:318-340. Multipart, **field name `file`** (`upload.single('file')`, :298), JSON only —
multer filter accepts `application/json` mimetype or `.json` extension
(`api/server/routes/files/multer.js:31-39`). Size limit: env
`CONVERSATION_IMPORT_MAX_FILE_SIZE_BYTES`, default **250 MiB**
(`packages/api/src/utils/import.ts:4-20`); oversize → **413** `{message}` (convos.js:300-310).
Rate limits: `IMPORT_IP_MAX`=100/15min, `IMPORT_USER_MAX`=50/15min
(`api/server/middleware/limiters/importLimiters.js:7-10`).
Success: **201 `{message: 'Conversation(s) imported successfully'}`** — the imported
conversationIds are **not returned** (TODO at convos.js:327); refresh the convo list afterward.
Failure (bad JSON/unsupported format): 500 `'Error processing file'`.

Format auto-detection (`api/server/utils/import/importers.js:16-45`):
- array + `[0].chat_messages` → **Claude** export
- array + `[0].mapping` (or empty array) → **ChatGPT** export
- object with `version` + `history[]` → **ChatbotUI v1**
- object with `conversationId` **and** (`messagesTree` **or** `messages`) → **LibreChat**
- anything else → `Unsupported import type` → 500.

### 7.2 Export — confirmed: **no export endpoint**

`GET/POST /api/convos/export` does not exist; the web SPA exports entirely client-side
(`client/src/hooks/Conversations/useExportConversation.ts` — json/text/markdown/csv/screenshot,
`exportJSON` at :236-268). The TUI must serialize fetched messages itself.

### 7.3 LibreChat JSON export format (round-trips through import)

Shape the web client writes (useExportConversation.ts:236-262) and the importer consumes
(`importLibreChatConvo`, importers.js:216-315):

```json
{
  "conversationId": "<uuid>",            // REQUIRED (detection)
  "endpoint": "<endpoint>",              // optional; falls back to options.endpoint, then first configured endpoint
  "title": "<title>",
  "exportAt": "...",                     // ignored by importer
  "branches": true,                      // ignored by importer
  "recursive": true,                     // controls which message key the importer walks
  "options": { ...preset fields... },    // optional; merged into the new convo's settings
  "messagesTree": [ ...nested, each with "children": [...] ],  // when recursive:true
  "messages": [ ...flat TMessage[] ]                            // when recursive:false
}
```

Importer requirements per message: `messageId` + `parentMessageId` linkage (flat form) or
`children` nesting (tree form + top-level `recursive:true`, importers.js:251-287); messages with
neither `text` nor `content` are dropped (:264); `createdAt` optional (coerced/fixed so children
follow parents, fork.js:31-70). All ids are **regenerated** on import; carried-through fields
include `text`, `content`, `sender`, `isCreatedByUser`, `model`, `endpoint`, `files`,
`attachments`, timestamps. The convo's `createdAt` becomes the first message's date
(:303-308). Recommended TUI export: fetch `GET /api/messages/:conversationId`, emit the **flat**
form (`recursive:false`, `messages: [...]`) plus `conversationId`, `endpoint`, `title`, and
`options` from `GET /api/convos/:conversationId` — simplest faithful round-trip.

---

## 8. DRIFT vs `plans/cli.md` §9.4 (2026-07-21 audit)

Still accurate: the `{arg}` wrapper split (archive/pin/update/delete wrapped; fork/duplicate/import
raw); `GET /api/search/enable` + `?search=` on convos/messages with no standalone results endpoint;
BOOKMARKS gating; importer format list; "no export endpoint"; cited line ranges for
`convos.js:87-113` and `importers.js:16-45` still match HEAD.

New/corrected:
1. **Success codes are irregular** (§4 table): update/delete/delete-all/duplicate/import return
   **201**, archive/pin 200 — cli.md didn't record this.
2. **Search caps**: both search paths cap at **100 CH hits** (`SEARCH_HIT_LIMIT`,
   queries.ts:5); message search always returns `nextCursor: null` (single page); convo search
   caps the candidate set at 100 even though PG pagination still applies. No highlighting/snippets.
3. **List route**: cli.md omitted `projectId` filtering (incl. `unassigned` and the 400 on bad
   ids), the `limit` param, the exact projection (13 fields + `_id`, no `isArchived`/`tags` in
   rows), and invalid `sortBy` → 500.
4. **Share PATCH rotates the shareId** — every update invalidates the previous URL.
5. **Anonymous public share fetch needs `ALLOW_SHARED_LINKS_PUBLIC=true`** and per-link public ACL
   (granted at create time from the role's `SHARE_PUBLIC` permission); `ALLOW_SHARED_LINKS`
   only controls route registration.
6. **Share list params** use `pageSize` (not `limit`), cursor is an ISO date, `sortBy` allowlist
   `createdAt|title`.
7. **Dead client code to not port**: `endpoints.search()` (`/api/search?q=` — no backend route)
   and `rebuildConversationTags()` (`/api/tags/rebuild` — no backend route).
8. **Delete of a missing convo → 500, not 404** (DAL throws); `{arg:{}}` → 400.
9. Fork's `newTitle` exists in the util but is not exposed by the route; use `duplicate` for
   title-on-clone.
10. Fork/duplicate share one rate budget: **7/user/min** default — a TUI retry loop can trip it.

## 9. Risks / implementation notes for M4

- Wrapper mistakes fail quietly: sending `{conversationId,...}` unwrapped to archive/pin/update
  yields 400 (`conversationId is required`) — mirror data-service exactly.
- `isEnabled(req.query.isArchived)` accepts only `"true"`; `isArchived=1` silently means false.
- Multi-word search: `hasAnyTokens` is OR-of-tokens; expect broader matches than substring search.
- CH outage: convo search → 500; share-list search → silent empty; message search → 500. Gate all
  search UI on `GET /api/search/enable` and degrade to title-substring filtering client-side.
- After archive/delete/tag mutations the list projection lacks `isArchived`/`tags`, so local cache
  updates must be inferred from the mutation, not re-read from list rows.
- Import gives no ids back — refresh the conversation list (sort `updatedAt desc`) to surface the
  imported convo(s).
- Tag rename/delete cascades into `conversations.tags` server-side — invalidate any cached convo
  tag state after tag CRUD.
