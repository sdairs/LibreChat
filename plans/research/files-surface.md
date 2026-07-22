# M5 surface: files, prompts, memories (+ rag_api bring-up)

Verified against HEAD `54fdc3232` (branch `librecode`), 2026-07-22. All file:line citations are fresh reads at this commit. Live probes against the running backend at `http://localhost:3080` were unauthenticated GETs only (this doc records their status codes); nothing was mutated.

Supersedes the stale 2026-07-21 citations in `plans/cli.md` §9.2 / §9.5 — drift is listed in §8 at the bottom.

---

## 1. Uploads

### 1.1 Routes and middleware

Mounted at `/api/files` (`api/server/index.js:307`). The whole router requires a JWT bearer (`requireJwtAuth`, `api/server/routes/files/index.js:21`); all POSTs (except `/speech/*` and `/usage`) pass IP + per-user upload rate limiters (`index.js:32-46`). Multer field name is **`file`** (`upload.single('file')`, `index.js:48-49`).

| Route | Handler | Use |
|---|---|---|
| `POST /api/files` | `api/server/routes/files/files.js:632-689` | documents / agent files / non-image chat attachments |
| `POST /api/files/images` | `api/server/routes/files/images.js:17-67` | image chat attachments (requires `width`+`height`) |

The SPA picks the route purely on the form data: if both `width` and `height` are set it calls `/api/files/images`, otherwise `/api/files` (`client/src/data-provider/Files/mutations.ts:27-41`; data-service `uploadFile`/`uploadImage`, `packages/data-provider/src/data-service.ts:455-466`).

### 1.2 Multipart form fields (reference: `client/src/hooks/Files/useFileHandling.ts:191-267`)

| Field | Required | Notes |
|---|---|---|
| `endpoint` | yes | e.g. `openAI`, `agents`. `filterFile` rejects uploads without it (`process.js:1284-1286`) |
| `endpointType` | SPA always appends (may be `''`) | used to resolve endpoint file config (`multer.js:70-76`) |
| `file` | yes | binary part. SPA sends the filename `encodeURIComponent`-encoded; server `decodeURIComponent`s it (`multer.js:25`) |
| `file_id` | yes | **client-generated UUID v4**; validated with `isUUID.parse` (`process.js:1271-1282`). Server generates its own `req.file_id` (`multer.js:24`) and moves yours to `temp_file_id` (`files.js:639-640`) — the response echoes yours as `temp_file_id` |
| `conversationId` | optional | only when attaching within an existing convo (`useFileHandling.ts:196-202`) |
| `isTemporary` | optional `'true'` | temp-chat retention: file gets `expiredAt` (`useFileHandling.ts:203-205`; retention via `getRetentionExpiry`, `api/server/services/Files/retention.js:20-22`) |
| `width`, `height` | **required on `/api/files/images`** | `filterFile({image:true})` throws "No width/height provided" without them (`process.js:1316-1326`). Not sent on `/api/files` |
| `message_file` | `'true'` for chat attachments | SPA sets it whenever the upload is not from the agent-builder panel (`useFileHandling.ts:225-228`). Without it and without `agent_id`, agent upload throws (`process.js:680-682`) |
| `tool_resource` | optional | `execute_code` \| `file_search` \| `context` \| `ocr` \| `image_edit` (EToolResources). Drives server-side processing (§1.4) |
| `agent_id` | required for agent-panel uploads; SPA also appends `conversation.agent_id` on chat uploads when present (`useFileHandling.ts:233-235`) | triggers agent-permission check (§1.5) |
| assistants only: `version`, `model`, `assistant_id` | for `assistants`/`azureAssistants` endpoints (`useFileHandling.ts:241-267`) | out of CLI v1 scope |

### 1.3 Size/type limits — `GET /api/files/config`

- Route returns `req.config.fileConfig` **only** — i.e. the (possibly empty/partial) `fileConfig` from `librechat.yaml` (`files.js:132-140`). The SPA merges it with defaults via `mergeFileConfig` (`client/src/components/Chat/Input/Files/AttachFileChat.tsx:61`). **The CLI must do the same merge** (import `mergeFileConfig` from data-provider) or reimplement the defaults.
- Defaults (`packages/data-provider/src/file-config.ts:415-469`): per-endpoint `fileLimit: 10`, `fileSizeLimit`/`totalSizeLimit`: 512 MB, `serverFileSizeLimit`: 512 MB (multer hard limit, `multer.js:95`), `avatarSizeLimit`: 2 MB, `fileTokenLimit`: 100000, plus `supportedMimeTypes` regex arrays for endpoints/`ocr`/`text`/`stt`. In the JSON response the regexes arrive as strings; `mergeFileConfig` revives them.
- Server enforces mimetype at the multer filter (`multer.js:59-86`) and again with size in `filterFile` (`process.js:1288-1314`). Unsupported type → 500 `{message}` (from the route's catch), oversize → `File size limit of X MB exceeded...`.
- Live probe: `GET /api/files/config` unauthenticated → **401** (JWT applies to the whole router).

### 1.4 Server-side processing by `tool_resource` (what each upload becomes)

Non-assistants uploads land in `processAgentFileUpload` unless they're plain image chat attachments (no `tool_resource`), which go through `processImageFile`:

- **(none) + image → vision attachment.** `/api/files/images` with no `tool_resource` → `processImageFile` (`images.js:41`, `process.js:451-490`): image is re-encoded to `appConfig.imageOutputType`, stored via the file strategy, `context: message_attachment`, `type: image/<fmt>`. At chat time image attachments are encoded for the provider's vision input.
- **(none) + non-image → context-ish document.** `POST /api/files` with `message_file=true` and no `tool_resource` still runs `processAgentFileUpload`'s default branch (plain storage upload, `process.js:897-908`).
- **`context`** (`process.js:739-866`): text is extracted server-side — configured OCR strategy, `document_parser` fallback, STT for audio, or plain text parse — stored as `source: 'text'` with the text in the DB record (15 MB extracted-text cap, `process.js:751-756`). Requires agent `context` capability for OCR path. **No rag_api needed.**
- **`file_search`** (`process.js:733-738`, `868-896`): dual storage — normal strategy upload **plus** `uploadVectors` → `POST ${RAG_API_URL}/embed` (`api/server/services/Files/VectorDB/crud.js:67-120`). Result has `embedded: true`. Requires agent `file_search` capability. **Fails without rag_api**: `uploadVectors` throws `RAG_API_URL not defined` → route responds 500 `{message}` (`files.js:667-677`). Image mimetypes are rejected for file_search (`process.js:676-678`).
- **`execute_code`** (`process.js:688-732`): streamed to the code-api file server (`uploadCodeEnvFile`) under identity `kind: 'user'` (chat attachment) or `kind: 'agent'` (agent setup file); persisted with `metadata.codeEnvRef {kind, id, storage_session_id, file_id}`. Requires `execute_code` capability. **No rag_api needed** (needs the code interpreter service instead).
- **`ocr`** is accepted as a tool_resource key (`files.js:40-46`) but uploads use `context` now; at run time `ocr` file_ids are folded into `context` (`packages/api/src/agents/resources.ts:240-244`).
- Non-message (`message_file` absent) agent uploads also link the file to the agent: `addAgentResourceFile` (`process.js:934-941`).

### 1.5 Upload authorization

For `POST /api/files`: unless the user has the `MANAGE_AGENTS` capability, `verifyAgentUploadPermission` runs when metadata carries `agent_id` (`files.js:646-664`). For `/api/files/images` the check runs only when `tool_resource != null` (`images.js:27-39`).

### 1.6 Response shape

`200 {"message": "File uploaded and processed successfully" | "Agent file uploaded and processed successfully", ...TFile}` (`process.js:489, 651, 788-791, 988`). Typed as `TFileUpload = TFile & { temp_file_id: string }` (`packages/data-provider/src/types/files.ts:167-169`). `TFile` fields: `types/files.ts:105-165` — the ones the CLI needs downstream: `file_id`, `temp_file_id`, `filepath`, `filename`, `type`, `bytes`, `embedded`, `source`, `width/height`, `context`, `expiresAt`, `metadata.codeEnvRef`, preview lifecycle `status`/`text`/`textFormat`/`previewError`.

### 1.7 Attaching uploads to a chat message

Put **TFile partials** in the `files` array of the user message; it rides the normal chat POST (spread via `createPayload`'s `...userMessage`, `packages/data-provider/src/createPayload.ts:42-56`). The SPA sends exactly:

```ts
{ file_id, filepath, type, height?, width? }   // client/src/hooks/Chat/useChatFunctions.ts:510-516
```

Server side, `req.body.files` becomes the run's attachments (agents: `api/server/controllers/agents/request.js:484,668`; non-agents: `api/server/middleware/buildEndpointOption.js:141-142`) and `primeResources` re-categorizes each file from its **DB record** (`packages/api/src/agents/resources.ts:91-135, 156-337`): `metadata.codeEnvRef` → `execute_code`; `embedded: true` → `file_search`; image in the request set with dims → `image_edit`; images otherwise ride as vision attachments. So the CLI never declares the tool at send time — the upload-time `tool_resource` decided it.

### 1.8 Upload TTL touch — `POST /api/files/usage`

Uploads held client-side across a long run can be reaped by the upload-window TTL. `POST /api/files/usage {"file_ids": [...]}` → `{marked: n}` is the owner-scoped keep-alive (`files.js:142-160`; types `TFilesUsageBody`/`TFilesUsageResponse`, `types/files.ts:240-246`). Best-effort/fire-and-forget; exempt from upload rate limits (`index.js:37`). Only needed if the CLI queues attachments for later sends.

---

## 2. Downloads

All under the JWT-protected `/api/files` router except the static image path.

### 2.1 `GET /api/files/download/:userId/:file_id` — stream

`files.js:541-630`. `:userId` is decorative (logging only); access control is the `fileAccess` middleware (§2.5). Response: `Content-Type: application/octet-stream`, `Content-Disposition` from the stored filename, and header **`X-File-Metadata`** = `encodeURIComponent(JSON.stringify(<allowlisted TFile fields>))` (`files.js:562-569`, allowlist `files.js:464-491`). With `?direct=true` and a URL-capable strategy (S3 etc.) you get a **302 redirect** to a signed URL instead (`files.js:595-608`) — follow redirects. Node note: the server itself normalizes web streams via `Readable.fromWeb` (`files.js:588-593`); on the CLI side, `response.body` from `fetch` is a web stream — `Readable.fromWeb(res.body).pipe(fs.createWriteStream(...))`, or use the 302 direct URL.

### 2.2 `GET /api/files/download-url/:userId/:file_id` — JSON signed URL

`files.js:503-539`. Returns `{url, filename, type, metadata}` (`FileDownloadURLResponse`, `types/files.ts:197-202`), `Cache-Control: no-store`. **501 Not Implemented** when the file's storage strategy has no `getDownloadURL` — the default `local` strategy is in that bucket, so on a stock local install use 2.1, not this.

### 2.3 `GET /api/files/code/download/:session_id/:fileId` — code-interpreter outputs

`files.js:310-359`. Both params must match `/^[A-Za-z0-9_-]{21}$/` (nanoid-21, `files.js:306-308`). **No query params are needed from the client**: the route itself passes `{kind: 'user', id: req.user.id}` to the code-api hop (`files.js:333-348`); the `?kind=&id=` strings in older notes describe that *internal* request (`api/server/services/Files/Code/crud.js:22-38`), not this route. Get `session_id`/`fileId` from the attachment event's file record: `filepath` for code outputs is `/api/files/code/download/<storage_session_id>/<fileId>` (built by `processCodeOutput`; note it is the **storage** session id, `callbacks.js:900-917`). Auth = same JWT bearer. Response streams with headers copied from the code-api.

### 2.4 Generated-image static paths

Generated/uploaded images stored by the `local` strategy get `filepath` like `/images/<userId>/<file_id>-<filename>` served statically: `app.use('/images/', createValidateImageRequest(appConfig.secureImageLinks), routes.staticRoute)` (`api/server/index.js:308`, `api/server/routes/static.js:9`). When `secureImageLinks` is **unset** (default) the middleware is a no-op — **no auth needed**, just GET the path (verified live: unauthenticated `/images/test.png` → 404 plain static miss, not 401). When `secureImageLinks: true`, validation is **cookie-based** (`refreshToken` cookie verified against `JWT_REFRESH_SECRET`, path must be `/images/<your-user-id>/...` — `api/server/middleware/validateImageRequest.js:53-160`); a bearer-token CLI cannot pass it — fall back to `GET /api/files/download/...` in that case. On S3/blob strategies `filepath` is already an absolute (possibly expiring) URL — fetch it directly; `GET /api/files` refreshes expired S3 URLs on list (`files.js:55-66`).

### 2.5 `fileAccess` middleware (applies to download, download-url, preview)

`api/server/middleware/accessResources/fileAccess.js:83-150`: 401 without user, 404 unknown file, tenant check, then **owner OR agent-inherited access** (file attached to any agent's `tool_resources.*.file_ids` where the user is author or has VIEW on the agent) → else 403 `{error:'Forbidden', message:'Insufficient permissions to access this file'}`.

### 2.6 `GET /api/files/:file_id/preview` — deferred preview poll

`files.js:392-439`. `{file_id, status: 'pending'|'ready'|'failed', text?, textFormat?, previewError?}` (`TFilePreview`, `types/files.ts:185-191`). Only matters if the CLI wants inline text previews of code-generated office files; poll ~2.5 s while `pending`. Endpoint helper: `filePreview()` (`api-endpoints.ts:314-315`).

---

## 3. File housekeeping

- **`GET /api/files`** → `TFile[]` for the user (`files.js:51-72`). Includes S3 URL refresh side-effect.
- **`GET /api/files/agent/:agent_id`** → `TFile[]` attached to that agent's `tool_resources` (empty array unless you are author or have EDIT on the agent) (`files.js:80-130`), `text` field excluded.
- **`GET /api/files/config`** → §1.3.
- **`DELETE /api/files`** (`files.js:162-304`), body = `DeleteFilesBody` (`types/files.ts:263-268`):

```jsonc
{
  "files": [{ "file_id": "<uuid | file-... | assistant-...>", "filepath": "..." }],  // both fields required per entry (files.js:167-180)
  "agent_id": "agent_xxx",          // optional — with tool_resource: UNLINK from agent only, files not deleted
  "tool_resource": "file_search",   // must be one of execute_code|file_search|image_edit|context|ocr (files.js:40-49,190-193)
  "assistant_id": "..."             // assistants variant
}
```

  Plain delete requires ownership of every file — any non-owned id → 403 with `unauthorizedFiles` (`files.js:236-267`). Deletion cascades to storage + vector DB (embedded files skip the vector hop when `RAG_API_URL` is unset — `VectorDB/crud.js:21-24`). Response `{message: 'Files deleted successfully'}` / `...removed successfully from agent`.

---

## 4. `attachment` SSE event

Emitted mid-stream as `event: attachment\ndata: <json>` (`api/server/controllers/agents/callbacks.js:652-658`; Open Responses variant uses `librechat:attachment`). Producer: `createToolEndCallback` (`callbacks.js:718-975`). Payload = `TAttachment` (`packages/data-provider/src/schemas.ts:897-904`): either a full `TFile` + metadata, or a file-less `{type, messageId, toolCallId, conversationId, [tool-key]: ...}` (`TAttachmentMetadata`, `schemas.ts:887-895`). Variants:

| Kind | Discriminator | Payload | Source |
|---|---|---|---|
| Generated image | full TFile (has `file_id`, `filepath`, `width/height`) + `messageId`/`toolCallId`/`conversationId` | download via §2.4/§2.1 | `callbacks.js:824-869` |
| Code output file | full TFile, `filepath` = `/api/files/code/download/...`, may carry `status:'pending'` then a **second event** with the same `file_id` and `status:'ready'|'failed'` | §2.3 | `callbacks.js:875-973` |
| File-search citations | `type:'file_search'`, `file_search: {sources: [...]}` + `name` | relevance-filtered sources (FILE_CITATIONS permission-gated server-side) | `api/server/services/Files/Citations/index.js:23-92` |
| Web-search citations | `type:'web_search'`, `web_search: SearchResultData` | `SearchResultData` shape: `packages/data-provider/src/types/web.ts:43-58` (organic/topStories/images/news/references...) | `callbacks.js:780-800` |
| Memory notice | `type:'memory'`, `memory: MemoryArtifact` | `{key, value?, tokenCount?, type:'update'|'delete'|'error', agentId?}` (`schemas.ts:870-877`) | `callbacks.js:802-822` |
| UI resources | `type:'ui_resources'`, `ui_resources: UIResource[]` (`schemas.ts:879-885`) | MCP UI extension; CLI can ignore in v1 | `callbacks.js:758-778` |

**Parse reference**: `client/src/hooks/SSE/useAttachmentHandler.ts` — key behavior the CLI must copy: attachments **with a `file_id` are upserted by `file_id`** per message (the pending→ready double-emission), never regressing `ready|failed` back to `pending` (`useAttachmentHandler.ts:70-113`); file-less types append. Attachments are also replayed on the message record: `TMessage.attachments` (`schemas.ts:906-915`) for non-SSE hydration.

---

## 5. Prompts library

Mounted at `/api/prompts` (`api/server/index.js:299`), all routes JWT + `PROMPTS.USE` permission (`api/server/routes/prompts.js:52-64`); create/delete additionally need `PROMPTS.CREATE`. Data types: `TPrompt` / `TPromptGroup` (`packages/data-provider/src/types.ts:630-654`), endpoint helpers `api-endpoints.ts:337-391`.

- **`GET /api/prompts/groups`** — cursor-paginated list (`prompts.js:161-241`). Query: `limit` (or legacy `pageSize`), `cursor` (from previous `after`), `name` (substring, case-insensitive), `category`. Special category values (`SystemCategories`, `config.ts:2852-2857`): `sys__my__prompts__sys` (mine only), `sys__shared__prompts__sys` (shared-with-me only), `sys__no__category__sys`; filter semantics in `packages/api/src/prompts/format.ts:84-165`. Response (`format.ts:9-39`): `{promptGroups: TPromptGroup[], pageNumber, pageSize, pages, has_more, after}` — treat `pageNumber/pages` as vestigial; paginate on `has_more`/`after`.
- **`GET /api/prompts/all`** — unpaginated array variant (`prompts.js:103-155`).
- **`GET /api/prompts/groups/:groupId`** — single group (VIEW-gated) (`prompts.js:76-97`).
- **Group → production prompt**: each `TPromptGroup` carries `productionId` and (on list responses) `productionPrompt: {prompt}` — the text to insert. `command` (slash alias), `oneliner`, `category`, `numberOfGenerations`, `isPublic` are the picker metadata. Full prompt versions: `GET /api/prompts?groupId=<uuid>` → `TPrompt[]` (`prompts.js:451-498`).
- **Insertion is purely client-side.** The SPA takes `productionPrompt.prompt`, runs `detectVariables` and, if there are non-special `{{variables}}`, opens a variable form before inserting into the composer (`client/src/components/Chat/Input/PromptsCommand.tsx:112-133`).
  - Variable syntax: `{{name}}`; extraction helpers `client/src/utils/prompts.ts:7-60`. Field options variant `{{name:opt1|opt2}}` is handled by the SPA's variable form.
  - **Special variables are NOT prompted for** — `{{current_date}}`, `{{current_datetime}}`, `{{iso_datetime}}`, `{{current_user}}` (`specialVariables`, `packages/data-provider/src/config.ts:2866-2871`) are substituted **server-side** at request time via `replaceSpecialVars` (`packages/data-provider/src/parsers.ts:447-480`, timezone-aware using the payload's `timezone`). CLI: leave them in the text.
- **Use counter**: `POST /api/prompts/groups/:groupId/use` (no body) → increments `numberOfGenerations` (`prompts.js:353-378`); rate-limited 30/min/user (`api/server/middleware/limiters/promptUsageLimiter.js:7-15`). Optional, fire-and-forget.
- **CRUD** (for completeness; M6+): `POST /api/prompts` `{prompt:{prompt,type:'text'|'chat'}, group:{name,category?,oneliner?,command?}}` (`prompts.js:249-292,337`); `POST /groups/:groupId/prompts`; `PATCH /groups/:groupId`; `PATCH /:promptId/tags/production`; `DELETE /:promptId?groupId=`; `DELETE /groups/:groupId` (`prompts.js:340-436,543-559`).
- **Categories** for the picker: `GET /api/categories` (`api/server/routes/categories.js:6-13`).
- Permission gating for the CLI: hide the library if the user's role lacks `PROMPTS.USE` (routes 403 with the standard permission error); creation UI behind `PROMPTS.CREATE`.

---

## 6. Memories

Mounted at `/api/memories` (`api/server/index.js:314`), route file `api/server/routes/memories.js`. All JWT + `MEMORIES` permission checks per verb: read = USE+READ, create = USE+CREATE, update/delete = USE+UPDATE, preferences = USE+OPT_OUT (`memories.js:26-50`).

- **`GET /api/memories`** (`memories.js:90-124`) → `{memories: TUserMemory[], totalTokens, tokenLimit: number|null, charLimit, usagePercentage: number|null}`. `TUserMemory = {key, value, updated_at, tokenCount?, agentId?, agentName?}` (`packages/data-provider/src/types/queries.ts:148-157`). Note: the server sends `charLimit` but the `MemoriesResponse` TS type omits it (`queries.ts:159-164`). `agentId` marks agent-partitioned memories (scope enum `MemoryScope`, `schemas.ts:865-868`).
- **`POST /api/memories`** `{key, value, agentId?}` → 201 `{created: true, memory}` (`memories.js:132-203`). Validation: non-empty strings, key ≤ 1000 chars, value ≤ `memory.charLimit` (default 10000), token-limit check against the partition; duplicate key → 409. 100 kb JSON body cap (`memories.js:24`).
- **`PATCH /api/memories/:key`** (`?agentId=` for agent partitions) body `{key?, value}` → `{updated: true, memory}`; renaming = create-new + delete-old semantics, 404 if the url key doesn't exist, 409 on rename collision (`memories.js:242-321`).
- **`DELETE /api/memories/:key`** (`?agentId=`) → `{deleted: true}`, 404 when missing (`memories.js:328-343`).
- **`PATCH /api/memories/preferences`** `{memories: boolean}` → `{updated: true, preferences: {memories}}` (`memories.js:211-234`). This is the per-user opt-out, persisted at `user.personalization.memories`.
- Endpoint helpers: `memories()`, `memory(key, agentId?)`, `memoryPreferences()` (`api-endpoints.ts:494-498`).
- **Gating**: memory feature availability comes from `librechat.yaml` `memory` config + `interface.memories` (schema `config.ts:1305`, default `true` at `config.ts:1399`); role permission seeding from interface config in `packages/api/src/app/permissions.ts:24-25,140-160,250-275` (`memory.disabled: true` force-disables USE). CLI heuristics: check startup config `interface.memories` and treat 403s from these routes as "feature off for this role".
- **In-turn notice**: the `attachment` SSE event with `type: 'memory'` (§4) — render "memory updated/deleted: <key>" and optionally patch a cached memories list the way `handleMemoryArtifact` does (`client/src/hooks/SSE/useAttachmentHandler.ts:41-51`, `client/src/utils/memory.ts`).

---

## 7. rag_api bring-up (for the M5 agent) — ⚠ repo-verified, NOT runtime-verified

Current state (per `plans/research/backend-dev.md`): backend runs bare via `npm run backend`; Postgres 17 is a `clickhousectl local postgres` container on `127.0.0.1:5432` (`librechat`/`librechat`); rag_api is **not running** and `RAG_API_URL` is **not in `.env`**.

What fails without it (verified in code):
- Upload with `tool_resource=file_search` → 500 `{message}` (throw `RAG_API_URL not defined`, `VectorDB/crud.js:69-71`).
- The agent `file_search` tool / legacy context RAG query at run time (`api/app/clients/tools/util/fileSearch.js`, `api/app/clients/prompts/createContextHandlers.js` — both read `process.env.RAG_API_URL`).
- Deletion of previously-embedded files silently skips the vector hop (`VectorDB/crud.js:21-24`) — harmless.
- Everything else in M5 (vision images, `context`/OCR, `execute_code` uploads, downloads, prompts, memories) works without it.

How docker-compose does it (the template to replicate, `docker-compose.yml:92-106`):
- Image: `registry.librechat.ai/danny-avila/librechat-rag-api-dev-lite:latest`; env `DB_HOST=postgres`, `POSTGRES_DB=rag_api`, `POSTGRES_USER=librechat`, `POSTGRES_PASSWORD=librechat`, `RAG_PORT=8000`, plus `env_file: .env` (this is how it inherits `JWT_SECRET` — required, because LibreChat authenticates to rag_api with a 5-minute HS256 JWT signed with `JWT_SECRET` (`packages/api/src/crypto/jwt.ts:9-14`; used in `VectorDB/crud.js:26,77`) — and the embeddings key, e.g. `OPENAI_API_KEY`/`RAG_OPENAI_API_KEY`).
- The `rag_api` **database** is created by `postgres-init/create-rag-db.sql` on first compose init (idempotent `CREATE DATABASE rag_api` guarded by a `pg_database` check). The clickhousectl Postgres never ran that init, so create it manually.
- API container gets `RAG_API_URL=http://rag_api:8000` (`docker-compose.yml:27`).

Concrete steps for the bare-backend setup (**unverified at runtime** — pgvector availability in the clickhousectl PG image is the main open question; check first):

```sh
# 0. Preflight: does this Postgres have pgvector? rag_api needs CREATE EXTENSION vector.
psql postgres://librechat:librechat@127.0.0.1:5432/librechat \
  -c "SELECT name FROM pg_available_extensions WHERE name='vector';"
# → if empty, this PG build lacks pgvector; run the compose pgvector image on another port
#   (see rag.yml for a self-contained vectordb+rag_api pair) instead of steps 1-3.

# 1. Create the database (mirrors postgres-init/create-rag-db.sql)
psql postgres://librechat:librechat@127.0.0.1:5432/librechat -c "CREATE DATABASE rag_api;"

# 2. Run rag_api in Docker against the host Postgres (host.docker.internal from a container)
docker run -d --name rag_api -p 8000:8000 \
  -e DB_HOST=host.docker.internal -e DB_PORT=5432 \
  -e POSTGRES_DB=rag_api -e POSTGRES_USER=librechat -e POSTGRES_PASSWORD=librechat \
  -e RAG_PORT=8000 \
  -e JWT_SECRET="$(grep '^JWT_SECRET=' .env | cut -d= -f2-)" \
  -e RAG_OPENAI_API_KEY="$(grep '^OPENAI_API_KEY=' .env | cut -d= -f2-)" \
  registry.librechat.ai/danny-avila/librechat-rag-api-dev-lite:latest

# 3. Point the backend at it and restart (RAG_API_URL is read from process.env at call time,
#    but the backend loads .env once at boot). COORDINATE: another agent may be live-testing.
echo 'RAG_API_URL=http://localhost:8000' >> .env && <restart backend>
```

Notes: the `-lite` image skips local-embedding extras (compose default); `rag.yml` shows the non-lite image with its own pgvector sidecar as the fallback path. rag_api's own env semantics (`RAG_OPENAI_API_KEY` fallback to `OPENAI_API_KEY`, table auto-creation on boot) are from the external `danny-avila/rag_api` project and are **not verifiable from this repo** — treat as expected-but-unverified.

---

## 8. Drift vs plans/cli.md §9.2 / §9.5 (as of 2026-07-21 citations)

1. **Code-output download query params — WRONG in cli.md.** §9.2/§9.5 say `?kind=user&id=<userId>` are "required" on `GET /api/files/code/download/:session_id/:fileId`. They are not client-supplied: the route injects `{kind:'user', id: req.user.id}` server-side (`files.js:333-348`). No query params needed; just the JWT.
2. **New endpoints not in cli.md**: `POST /api/files/usage` (queued-upload TTL touch, `files.js:142-160`) and `GET /api/files/:file_id/preview` (deferred preview lifecycle, `files.js:392-439`).
3. **Attachment double-emission**: code-output attachments now arrive twice (`status:'pending'` → `'ready'|'failed'`); consumers must upsert by `file_id`, not append (`callbacks.js:702-707,924-966`; `useAttachmentHandler.ts:70-113`). cli.md predates this.
4. **`GET /api/files/config` returns only the yaml-configured subset** — the 512 MB/10-file defaults must be merged client-side via `mergeFileConfig` (§1.3). cli.md calls it "live size/type limits", which overstates it.
5. **`width`/`height` are required, not optional**, on the images route; and they are what routes an upload to `/api/files/images` vs `/api/files` in the first place (§1.1-1.2). Also missing from cli.md's field list: `endpointType`, `isTemporary`, URI-encoded filename.
6. **DELETE with `agent_id`+`tool_resource` only unlinks** (removeAgentResourceFiles) and validates `tool_resource` against the 5-key allowlist — it does not delete file records (`files.js:190-234`).
7. **`download-url` is 501 on the local strategy** — CLI must default to the stream route (§2.2).
8. **Prompt groups list is cursor-paginated** (`limit`/`cursor` → `has_more`/`after`) with legacy `pageSize` shim; response shape documented in §5 (cli.md was vague but not wrong). Special-category filter values and the 30/min use-counter limit are new detail.
9. **Memories**: response includes `charLimit` (absent from the TS type) and supports `agentId` partitions (`?agentId=` on PATCH/DELETE, `agentId` in POST body) — newer than cli.md's summary. Preferences shape confirmed.
10. Line-number spot-checks that still hold: `files.js:632` (POST /files), `images.js:17`, `useFileHandling.ts:191-267`, `schemas.ts:887-904` (TAttachment), `index.js:308` (static images). `callbacks.js:824-860` for generated images is now `824-869`.
11. Auth probes (live, 2026-07-22): `/api/files/config` → 401 unauthenticated; `/health` → 200; static `/images/...` → 404 without auth (secureImageLinks off).
