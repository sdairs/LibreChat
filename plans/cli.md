# Plan: TUI CLI Client (LibreChat in the terminal)

Status: research complete (2026-07-20, deepened 2026-07-21). **Implementation plan drafted at `plans/librecode.md` (2026-07-21)** — this document remains the research/citation reference behind it. Governing goals/principles: `plans/goals.md`. Independent of `plans/datastack.md` and `plans/desktop.md` at the API-contract level; like the desktop shell, this is **another client of the same backend** — zero backend changes required for v1.

Research provenance: two agents run 2026-07-20 — one repo audit of the client↔server surface (branch `desktop`), one web survey of TUI frameworks. **Deepened 2026-07-21**: five parallel repo-audit agents mapped the full capability surface (files/RAG, agents/MCP/HITL, conversation management, content features, endpoint/config discovery) — results in §9. File:line citations are against that HEAD; re-verify before implementation (same discipline as `plans/desktop-verification.md`).

## 1. Objective / End State

A TypeScript TUI chat client for the LibreChat backend, run from the terminal, with feature parity on the core chat loop:

- Login against a configured backend URL (localhost or remote), persist session.
- List conversations, **resume a chat started in the web/desktop UI** (and vice versa — messages sent from the CLI appear in the web UI's history).
- Send messages and render the streamed response (markdown, reasoning deltas, tool-call progress) live in the terminal.
- Pick endpoint/model/agent; stop generation mid-stream.

## 2. Shape decision (user decision 2026-07-20)

Two architectures were considered:

- **Shape A (chosen for v1): thin client, agent loop stays server-side.** The CLI speaks the exact HTTP+SSE contract the React SPA speaks. Conversations, agents, MCP, RAG all keep working because the server does all of it. This is the CLI analog of the desktop remote-URL shell.
- **Shape B (deferred, still interesting): local coding-agent loop** (à la Pi/Claude Code) using LibreChat purely as a model gateway via an OpenAI-compatible passthrough endpoint. Deferred because LibreChat has no native-route completions passthrough today; the existing OpenAI-compatible surface (see §4.5) is agent-scoped. Shape A ships first to validate the idea; Shape B becomes attractive once PAT-style auth exists (§7).

## 3. Backend API surface (repo audit, branch `desktop`)

### 3.1 Auth

- Login: `POST /api/auth/login` (`api/server/routes/auth.js:43-52`) → `LoginController` (`api/server/controllers/auth/LoginController.js:5-26`) returns `{ token, user }`. 2FA fork: `{ twoFAPending, tempToken }` → `POST /api/auth/2fa/verify-temp` (`auth.js:92-98`).
- Access token: JWT signed with `JWT_SECRET`, payload `{ id, username, provider, email }` (`packages/data-schemas/src/methods/user.ts:712-729`). Lifetime `SESSION_EXPIRY`, default **15 min** (`AuthService.js:671-672`). Attached as `Authorization: Bearer` (`packages/data-provider/src/headers-helpers.ts:7-12`); verified by the JWT passport strategy (`api/strategies/jwtStrategy.js:7-33`).
- Refresh: `POST /api/auth/refresh` (`auth.js:53`, controller `AuthController.js:155-303`). **The 7-day refresh token is delivered ONLY as an httpOnly cookie** (`AuthService.js:674-685`, read at `AuthController.js:259`), never in the JSON body. Default lifetime `REFRESH_TOKEN_EXPIRY` = 7 days. No CSRF token on these routes → a Node cookie jar is sufficient.
- Logout: `POST /api/auth/logout` (`auth.js:42`).

### 3.2 Conversation resume (the headline feature — all read endpoints exist)

- List: `GET /api/convos` — cursor-paginated (`limit` default 25, `cursor`, `search`, `sortBy`, `isArchived`, `tags`), returns `{ conversations, nextCursor }` (`api/server/routes/convos.js:38-74`; data-service `getConversations`, `data-service.ts:827-835`).
- Single conversation: `GET /api/convos/:conversationId` (`convos.js:76-85`).
- Message history: `GET /api/messages/:conversationId` (`api/server/routes/messages.js:280`; data-service `getMessagesByConvoId`, `data-service.ts:891-934`).
- Continuing = send the next message with the same `conversationId` + `parentMessageId` and matching `endpoint`/`model`/`agent_id`. Payload fields on `TPayload` (`packages/data-provider/src/types.ts:122-142`) + `TSubmission.endpointOption` (`types.ts:156-175`).

### 3.3 Sending + streaming

- Everything routes through the agents controller on this branch (no separate `/api/ask`/`/api/edit`): **`POST /api/agents/chat/:endpoint`** (`api/server/routes/agents/chat.js:74-119`, mounted with `requireJwtAuth` at `agents/index.js:55`). URL+body built by `createPayload` (`packages/data-provider/src/createPayload.ts:14-58`); `EndpointURLs` map at `packages/data-provider/src/config.ts:2159-2163`.
- SSE wire format: server writes via `sendEvent` (`packages/api/src/utils/events.ts:8-13`) — **nearly all frames arrive as SSE event `message`**, type discriminated by JSON keys; errors as SSE event `error`; attachments as event `attachment`.
- Discriminator keys (as parsed in `client/src/hooks/SSE/useSSE.ts:106-278`):
  - `created` → persisted user message (capture `messageId`/`conversationId`)
  - `event` → agent step events, `StepEvents` enum (`packages/data-provider/src/types/runs.ts:34-46`): `on_message_delta`, `on_reasoning_delta`, `on_run_step`, `on_run_step_completed`, … plus `on_context_usage`/`on_token_usage` (`runs.ts:56-59`) and HITL `on_pending_action` (`runs.ts:66-68`)
  - `type` → content-part events, `ContentTypes` enum (`runs.ts:4-17`)
  - `sync` → id reconciliation; `final` → end of turn; fallback cumulative `text`/`response` for legacy streams
- Abort: `POST /api/agents/chat/abort` with `{ streamId, conversationId, abortKey }` (`agents/index.js:266-271`).
- Resumable streams: `GET /api/agents/chat/stream/:streamId?resume=true` (`agents/index.js:71`) — the CLI can reattach to an in-flight generation (kill terminal mid-response, reopen, resume).

### 3.4 Bootstrap sequence (minimum to send a message)

Login → `GET /api/config` (feature/auth discovery, partially unauthenticated) → `GET /api/endpoints` + `GET /api/models` (both `requireJwtAuth`) → `GET /api/agents` if targeting agents → chat. Routes: `api/server/routes/{config,endpoints,models}.js`; data-service wrappers `data-service.ts:243-263`.

### 3.5 Existing API keys do NOT cover this (important)

LibreChat has long-lived `sk-` API keys (`POST/GET /api/api-keys`, `api/server/routes/apiKeys.js:28-34`; generation/validation `packages/data-schemas/src/methods/agentApiKey.ts`) — but they authenticate **only** the OpenAI-compatible remote-agents surface (`POST /api/agents/v1/chat/completions`, `/api/agents/v1/responses` — `api/server/routes/agents/{openai,responses}.js`), require an agent id as `model`, and are feature-gated. They are NOT accepted by the native `/api/agents/chat/*` routes. v1 therefore uses email/password → JWT + cookie-jar refresh.

## 4. What the CLI must build itself (data-provider portability audit)

`packages/data-provider` runs in plain Node (deps: axios, dayjs, js-yaml, zod — no browser-only deps; CJS+ESM exports, no `/node` subpath needed). Reusable as-is: endpoint builders, `createPayload`, `removeNullishValues`, all types including the `runs.ts` event enums. Gaps:

1. **Cookie jar + refresh loop.** The axios refresh-on-401 interceptors are gated on `typeof window !== 'undefined'` (`packages/data-provider/src/request.ts:283-375`) — inert in Node. CLI implements: persist `Set-Cookie` from login, 401 → `POST /api/auth/refresh` (cookie attached) → retry.
2. **SSE transport + dispatch.** The web client uses browser-only `sse.js` (XHR); all parse/dispatch lives in `client/src/hooks/SSE/*`, none in data-provider. CLI implements a fetch-based POST + incremental `text/event-stream` parser + key-discriminated dispatch (~150 lines; §3.3 is the spec, `useSSE.ts` the reference).
3. **Base URL.** `BASE_URL` resolves to `''` in Node (`api-endpoints.ts:6-16`) — set `axios.defaults.baseURL` to the configured backend explicitly.
4. **Multipart uploads.** `request.postMultiPart` hardcodes `Content-Type: multipart/form-data` with no boundary (`request.ts:23-29`) — fine in browsers (auto-filled), broken with Node's `form-data`. CLI implements its own multipart POST (use `form-data`'s `getHeaders()`, as the server itself does in `api/server/services/Files/VectorDB/crud.js:86-92`). Also: blob-typed downloads (`responseType:'blob'` → stream/arraybuffer in Node) and client-side image dimension calc (browser `Image`/canvas → `image-size` package, or omit — server derives dimensions too).
5. **SPA-only selection logic** (uses `localStorage`/React, must be reimplemented, all small): `getDefaultEndpoint`, `buildDefaultConvo`, `getConvoSwitchLogic`, `getDefaultModelSpec`, `getModelSpecPreset`, `mapEndpoints` (`client/src/utils/endpoints.ts`, `getDefaultEndpoint.ts`, `buildDefaultConvo.ts`). The pure per-endpoint schemas/parsers they call (`parseConvo`, `parseCompactConvo`, `tConversationSchema`) are in data-provider and reusable verbatim.

## 5. TUI layer (web survey, 2026-07-20)

**Decision: build on `@earendil-works/pi-tui`.** Pi moved from `badlogic/pi-mono` to [earendil-works/pi](https://github.com/earendil-works/pi) (~73k stars, MIT, very active; use the `@earendil-works` npm scope, not the stale `@mariozechner` one). pi-tui is genuinely standalone: pure TS, plain Node, two deps (`marked`, `get-east-asian-width`), zero coupling to pi's agent core.

Why it wins for a chat client:
- **Renders into normal terminal scrollback** (no alt-screen) with differential rendering (only changed lines repaint, CSI-2026 synchronized output) — completed chat history scrolls natively. This is the hardest problem and it's solved.
- Streaming `Markdown` component with syntax highlighting; multiline `Editor` with slash-command + file-path autocomplete; `SelectList` (conversation/model picker), loaders, overlays.
- Proven wiring blueprint: pi's `packages/coding-agent/src/modes/interactive/interactive-mode.ts` — subscribe to events → append message component on start → `updateContent()` per delta → tool components tracked by call id. Same mapping, fed by LibreChat SSE instead. ~40 crib-able chat components ship with pi's coding agent.
- Risk: single-org, API tracks pi's needs, fast-moving versions, thin docs → **pin the version**.

Alternatives evaluated:
- **OpenTUI** ([anomalyco/opentui](https://github.com/anomalyco/opentui), MIT, powers OpenCode): most powerful framework (Zig-native core, ScrollBox/Markdown/tree-sitter `Code`/Textarea/Diff, React+Solid reconcilers) but **Bun-first** — Node needs `--experimental-ffi` + per-platform native binaries. Wrong fit for a plain-npm Node CLI; reconsider if we ever ship a Bun-compiled binary.
- **OpenCode** ([anomalyco/opencode](https://github.com/anomalyco/opencode)): its TUI is entangled with its own SDK, but its architecture (TUI ↔ local HTTP server via REST + SSE `/event`) is exactly our shape — read as prior art, don't extract code.
- **Ink 7**: safe but laborious — long-chat scrollback is its documented weak spot (see qwen-code's virtual-viewport writeup); we'd rebuild the editor/autocomplete and the markdown layer (`marked-terminal`).
- blessed/neo-blessed dead; terminal-kit low-level only. **No existing LibreChat CLI client found — first of its kind.**

## 6. Proposed architecture and build order

New workspace `packages/cli` (TS, consumes `packages/data-provider`; nothing in `/api` changes). Four modules, built in this order:

1. **Auth** (~150 lines): login (incl. 2FA temp-token fork), token + cookie-jar persistence under `~/.librechat-cli/` (or XDG), 401→refresh→retry wrapper around the data-provider `request` helpers.
2. **SSE client** (~150 lines): fetch-based streaming POST, event-stream parser, typed dispatch using `runs.ts` enums.
3. **Session layer**: bootstrap calls, conversation list/history, payload assembly via `createPayload`, abort, stream-resume.
4. **TUI** on pi-tui: chat container + Editor + SelectList pickers; SSE-event → component mapping pi-style; slash commands (`/model`, `/agent`, `/new`, `/resume`).

**Milestone 0 (headless proof, before any TUI):** a script that logs in, lists convos, sends a message to an existing web-started conversation, and prints the streamed reply as plain text. This validates every friction point in §4 in one sitting and proves cross-client resume end-to-end.

## 7. Fork-sized backend follow-ups (not required for v1)

- **PATs for native routes**: extend the existing `sk-` key machinery (`agentApiKey.ts` + `packages/api/src/apiKeys/middleware.ts`) to authenticate `requireJwtAuth` routes. Kills the cookie-jar dance for the CLI *and* unlocks Shape B cleanly.
- **Shape B passthrough**: thin OpenAI-compatible `/v1/chat/completions` in `packages/api` proxying to configured providers under user auth — then stock Pi (custom OpenAI-compatible provider config) works against LibreChat with no fork of Pi at all.

## 8. Open questions (decide at plan-drafting time)

- Repo home: workspace in this monorepo (shares data-provider builds, turborepo) vs. separate repo (independent release cadence). Lean: monorepo workspace, matches desktop precedent.
- Multi-backend profiles (localhost + remote) in CLI config from day one, or single backend for v1?
- How much of the content-part model to render in v1 (reasoning blocks, tool-call progress, attachments/images — pi-tui has Kitty/iTerm2 image support) vs. text-only first. (§9.7 proposes a tiering.)
- Whether Milestone 0 lands as a committed `packages/cli` scaffold or a throwaway script.

## 9. Capability map (deep audit 2026-07-21)

Five parallel repo audits of the full feature surface, oriented around one question per feature: *what does the CLI have to do, and does anything break outside a browser?* Headline: **almost nothing breaks.** The entire surface is JSON-over-HTTP + the one SSE stream; the only genuinely browser-bound piece in all of LibreChat is the OAuth authorization redirect for MCP servers/actions, and that has a standard CLI answer (open browser, poll status).

### 9.1 Endpoint / model / config discovery

- **Bootstrap order**: `GET /api/config` → gate every feature on `interface.*` flags (`TStartupConfig`, `packages/data-provider/src/config.ts:1494-1585`; `TInterfaceConfig` `:1290-1454` — `modelSelect`, `presets`, `agents`, `temporaryChat`, `runCode`, `webSearch`, `fileSearch`, `prompts`, `memories`, `bookmarks`, `sharedLinks`). Then `GET /api/endpoints` + `GET /api/models`.
- **Endpoints**: an endpoint is offerable iff its `TEndpointsConfig` value is non-null; sort by `.order`; custom endpoints carry `type` naming their base schema (`types.ts:451-484`). `EModelEndpoint`: `azureOpenAI, openAI, google, anthropic, assistants, azureAssistants, agents, custom, bedrock` (`schemas.ts:18-28`).
- **Models**: `TModelsConfig = Record<endpoint, string[]>`; there is no default-model field — the default is the array's first entry (`parsers.ts:195-197`).
- **modelSpecs** (must support — locked-down instances): `startupConfig.modelSpecs = { enforce, prioritize, list, addedEndpoints }` (`models.ts:106-113`). Each spec embeds a full preset; payload = `{ ...spec.preset, spec: spec.name }`. If `enforce`, offer only the spec list — no raw endpoint/model picking. Specs can also carry ephemeral-tool toggles (`webSearch/executeCode/mcpServers/...`).
- **Per-endpoint payloads**: don't hand-roll — reuse `parseCompactConvo`/`parseConvo` + `compactEndpointSchemas` from data-provider verbatim in Node (`parsers.ts:170-200,322-378`). Key fields: openAI/custom (`model, temperature, top_p, max_tokens, reasoning_effort, ...`), anthropic (`thinking, thinkingBudget, promptCache, ...`), google, bedrock (`region`), agents (`agent_id`, model cleared), assistants (`assistant_id`).
- **user_provided keys**: endpoints with `TConfig.userProvide === true` need a stored key — `GET /api/keys?name=<endpoint>` (check `expiresAt`) → prompt → `PUT /api/keys {name, value, expiresAt}` (`api/server/routes/keys.js:7-40`). Keys are server-stored, so a key entered in the web UI works in the CLI and vice versa.
- **Assistants** (OpenAI Assistants API) are the one endpoint family NOT routed through `/api/agents/chat` — separate `/api/assistants/v1|v2/chat` routes (`createPayload.ts:36-40`). Legacy; skip for v1 unless a target instance needs it.
- **New-convo defaults** (replicate SPA order): default/soft-default modelSpec → CLI-persisted last-used setup → first available endpoint → `models[endpoint][0]` (`client/src/utils/getDefaultEndpoint.ts:54-63`, `buildDefaultConvo.ts:12-88`).
- **Temporary chat**: `isTemporary: true` in the payload, gated on `interface.temporaryChat`.

### 9.2 Files, uploads, RAG

- **Upload**: `POST /api/files` (documents/agent files) and `POST /api/files/images` (multer multipart) — `api/server/routes/files/files.js:632`, `images.js:17`. Form fields: `endpoint`, `file`, client-generated `file_id`, `conversationId?`, `message_file:'true'` for chat attachments, `tool_resource` (`execute_code|file_search|image_edit|context|ocr`), `agent_id?`, `width/height` (images only, optional). Response `TFileUpload` (`types/files.ts:167-169`). Reference for form shape: `client/src/hooks/Files/useFileHandling.ts:191-267`.
- **Attach to a message**: put the uploaded `TFile` partials in the `files` array on the user message — it rides the normal chat POST (`schemas.ts:909`, `createPayload.ts:42-55`). Routing by type is server-side: images → vision; `file_search` → RAG; `context` → OCR/text extraction; `execute_code` → sandbox upload.
- **RAG is zero-effort for the CLI**: embedding happens server-side at upload time (`uploadVectors` → `POST ${RAG_API_URL}/embed`, `api/server/services/Files/VectorDB/crud.js:67-120`), retrieval happens server-side during the turn. The CLI never talks to rag_api; it just uploads with `tool_resource=file_search`. Gate: `RAG_API_URL` set + agent `file_search` capability.
- **Downloads**: `GET /api/files/download/:userId/:file_id` (stream; `?direct=true` → 302 signed URL), `GET /api/files/download-url/...` (JSON `{url}`), `GET /api/files/code/download/:session_id/:fileId?kind=user&id=<userId>` (code-interpreter outputs — the query params are required), generated images served under `/images/` static paths (`api/server/index.js:307`).
- **Housekeeping**: `GET /api/files`, `GET /api/files/agent/:agent_id`, `GET /api/files/config` (live size/type limits), `DELETE /api/files` (body `{files: [{file_id, filepath}], agent_id?, tool_resource?}`).
- **`attachment` SSE event** (`TAttachment = TFile & TAttachmentMetadata`, `schemas.ts:887-904`): carries generated images and code-interpreter output files (have `file_id`+`filepath` → download via routes above), plus file-less payloads keyed by `type` — `web_search`/`file_search` citations, `memory` updates, `ui_resources`. Parse reference: `client/src/hooks/SSE/useAttachmentHandler.ts`.

### 9.3 Agents, tools, MCP, human-in-the-loop

- **Agents**: `GET /api/agents` (cursor-paginated marketplace; `category`, `search`, `promoted`), `GET /api/agents/categories`, `GET /api/agents/:id` (`api/server/routes/agents/v1.js:42-92`). Chat: `{endpoint:'agents', agent_id, ...}` to `POST /api/agents/chat/agents`. Capabilities allowlist comes from `endpointsConfig[agents].capabilities` (`AgentCapabilities` enum, `config.ts:562-582`) — treat as the gate for which toggles to render; the server enforces it anyway.
- **ephemeralAgent — the headline mechanism**: tools *without* a saved agent, sent per-turn in the chat payload on any non-assistants endpoint: `ephemeralAgent: { mcp: ['serverName'], web_search, execute_code, file_search, artifacts, memory, ... }` (`TEphemeralAgent`, `types.ts:104-120`; attached `createPayload.ts:52`). This is how the CLI offers `/search`, `/code`, MCP toggles with zero agent-builder UI.
- **MCP**: `GET /api/mcp/tools` (per-server tool lists + auth state), server CRUD under `/api/mcp/servers`, `GET /api/mcp/connection/status` (`api/server/routes/mcp.js`). Selection in chat = server *names* in `ephemeralAgent.mcp` (not tool keys). Per-user credential vars work headlessly (flags via `GET /api/mcp/:serverName/auth-values`, values via the keys/plugin-auth path). **MCP OAuth is the one browser-bound flow**: `oauth/initiate` is a 302 redirect with CSRF-cookie binding — CLI answer: `POST /:serverName/reinitialize` → get `oauthUrl` → open in system browser → poll `GET /api/mcp/oauth/status/:flowId`. Standard terminal-app pattern; cannot be done fully headless.
- **HITL / tool approval — fully CLI-doable, and the key interactive loop**: SSE event `on_pending_action` carries `PendingAction` (`types/agents.ts:398-437`) with either `tool_approval` (`action_requests[]` + `review_configs[].allowed_decisions`: `approve|reject|edit|respond`) or `ask_user_question` payloads. Respond via `POST /api/agents/chat/resume` with `{conversationId, endpoint, agent_id?/model?, actionId, decisions: [{tool_call_id, decision, editedArguments?, responseText?, scope?: 'once'|'session'|'always'}]}` or `{..., answer}` (`SSE/mutations.ts:96-134`, server `controllers/agents/resume.js`). Continuation streams over the **existing** SSE connection; on reconnect, `GET /api/agents/chat/status/:conversationId` returns any live `pendingAction`. Decisions must cover every paused `tool_call_id`.
- **Tool-call rendering**: `tool_call` content parts stream `name` + `args` chunks merged by `index`; `output`/`inputValidationError` on completion; `approval` field appears when paused (`types/agents.ts:69-113,165-168`). Non-SSE hydration for resumed convos: `GET /api/agents/tools/calls?conversationId=`. Available-tools list: `GET /api/agents/tools`. Tool auth check: `GET /api/agents/tools/:toolId/auth`.
- **Actions** (OpenAPI tools): config-time CRUD under `/api/agents/actions`; at chat time they render as ordinary tool calls. Their OAuth has the same browser caveat as MCP.
- **Steering**: `POST /api/agents/chat/steer` + `/steer/cancel` exist on this branch (`agents/index.js:441,456`) — mid-run user injection, all JSON.

### 9.4 Conversation management

- **Resuming = the last-sibling rule.** Messages arrive flat; `buildTree` (data-provider, Node-safe — `packages/data-provider/src/messages.ts:5-50`) builds the forest. There is **no server-side "active leaf" field**: the web client derives it by walking from the root taking the *last* (most recent) sibling at every level (`client/src/utils/messages.ts:29-58`). The CLI replicates that walk; the resulting leaf's `messageId` is the next `parentMessageId`. Trivial, but must-have — wrong threading corrupts the tree.
- **Regenerate / edit / continue** are flag variants of the same chat POST (`client/src/hooks/Chat/useChatFunctions.ts:386-638`): regenerate → `isRegenerate:true`, `parentMessageId = <user messageId>`, `overrideParentMessageId`; edit → `isEdited:true` + `editedContent` + `editedMessageId`; continue → `isContinued:true` + `isEdited:true`, reusing the assistant `messageId`.
- **Titles**: generated server-side after turn one; arrives as SSE event `title` (`{conversationId, title}`, `useSSE.ts:141-142`) with polling fallback `GET /api/convos/gen_title/:conversationId` (404-retry — `convos.js:87-113`).
- **Search**: on this branch, ClickHouse-backed (gate: `SEARCH` env + `CLICKHOUSE_URL`). Check `GET /api/search/enable`, then pass `?search=` to `GET /api/convos` or `GET /api/messages` — there is no standalone results endpoint.
- **Presets**: `GET/POST /api/presets`, `POST /api/presets/delete`; `TPreset` = conversation schema + `presetId`/`defaultPreset`/`order` — worth reading to pre-fill new-chat defaults.
- **Bookmarks/tags** (BOOKMARKS permission): `/api/tags` CRUD, tag a convo via `PUT /api/tags/convo/:conversationId {tags:[]}`, filter list via `GET /api/convos?tags=`.
- **Sharing**: `POST /api/share/:conversationId {targetMessageId}` → shareId; list/update/delete under `/api/share`; public fetch `GET /api/share/:shareId`. Create-and-print-URL is the useful 20%.
- **Fork/duplicate**: `POST /api/convos/fork {conversationId, messageId, option: directPath|includeBranches|targetLevel, splitAtTarget?}`; `POST /api/convos/duplicate` (simpler, whole-convo).
- **Delete/archive/pin/rename**: `DELETE /api/convos {arg:{conversationId}}`, `DELETE /api/convos/all`, `POST /api/convos/archive|pin|update` (all `{arg:{...}}`-wrapped bodies — note the inconsistency vs fork/duplicate raw bodies).
- **Import/export**: `POST /api/convos/import` (multipart JSON; auto-detects LibreChat/ChatGPT/Claude/ChatbotUI formats — `api/server/utils/import/importers.js:16-45`). **There is no export endpoint** — the SPA exports client-side; a CLI `/export` serializes fetched messages itself (LibreChat JSON round-trips through import).

### 9.5 Artifacts, code interpreter, images, memories, prompts, usage

- **Artifacts** arrive **inline in message text** as `:::artifact{identifier="..." type="..." title="..."}` + fenced code + `:::` (parse reference `client/src/hooks/Artifacts/useArtifacts.ts:99-136`). Types: `text/html`, `application/vnd.react`, `application/vnd.mermaid`, `text/plain`. Perfect fit for a CLI: extract fenced body → write to file named by identifier (± auto-open). Edit endpoint is a plain JSON POST: `POST /api/messages/artifact/:messageId {index, original, updated}` (`api/server/routes/messages.js:199-278`).
- **Code interpreter**: stdout/stderr rides the `tool_call` content part; generated files arrive as `attachment` events → download via `GET /api/files/code/download/:session_id/:fileId?kind=user&id=<userId>`. Key gating is via the standard user-keys flow.
- **Generated images** (DALL-E/Flux/etc.): saved server-side, emitted as `attachment` events carrying a `TFile` (not markdown, not a content part — `api/server/controllers/agents/callbacks.js:824-860`). CLI default: save to disk + print path; pi-tui's Kitty/iTerm2 inline image support is the upgrade path.
- **Memories**: plain CRUD (`GET/POST /api/memories`, `PATCH /api/memories/:key`, `PATCH /api/memories/preferences {memories: bool}` for opt-in/out); usage during a turn surfaces as an `attachment` event with `type: memory` — render as a "memory updated" notice.
- **Prompts library**: `GET /api/prompts/groups` etc.; insertion is **purely client-side text expansion** (the SPA injects `productionPrompt.prompt` into the composer, prompting for `{{variables}}` — `client/src/components/Chat/Input/PromptsCommand.tsx`), plus an optional `POST /groups/:groupId/use` counter. Maps 1:1 onto TUI slash-command autocomplete; one of the easiest high-value features.
- **Balance/usage**: `GET /api/balance` (204 when disabled; else `tokenCredits` + auto-refill fields). Live per-turn telemetry via SSE `on_token_usage` (`input/output/total_tokens`, cache details, `cost?` — `runs.ts:162-183`) and `on_context_usage` (full context-budget breakdown, `runs.ts:124-143`) — enough for a status-line token/cost meter and a context gauge, which would be a genuinely differentiating TUI feature.
- **Speech**: STT/TTS routes exist under `/api/files/speech/*`; skip for a text TUI.

### 9.6 Settings sync

Web-UI look/behavior settings are localStorage-only (jotai atoms, `client/src/store/settings.ts`) — a CLI keeps its own config file and shares nothing there. What **is** server-side and therefore shared with the web UI: user profile (`GET /api/user`), provider API keys (`/api/keys`, `/api/user/plugins`), tool/skill favorites (`/api/user/settings/favorites`, `/skills/active`), memory personalization, presets, tags, prompts.

### 9.7 Support tiers (proposed)

| Tier | Features | Cost driver |
|---|---|---|
| **v1 core** | Login/refresh, config/endpoints/models bootstrap, modelSpecs (incl. `enforce`), convo list/resume (last-sibling rule), send + full SSE render (text, reasoning, tool-call progress), abort, stream-resume, titles (SSE + poll), regenerate, agent picker, user-provided keys | The four §4 gaps + SSE renderer — everything else is plain JSON GETs |
| **v1 highly-recommended** | ephemeralAgent toggles (`/search`, `/code`, MCP server select), **HITL approval prompts** (without this, agents with approval-gated tools hang), `on_token_usage` status line, prompts-library slash commands, artifact extraction to files | Each is small; HITL is ~1 form + 1 POST |
| **v1.x** | File upload + attach (vision/RAG/OCR), attachment downloads (incl. generated images + code outputs), memories CRUD + notices, presets, search, bookmarks/tags, delete/archive/pin/rename, edit/continue, feedback | Multipart helper unlocks the whole file cluster |
| **Later** | Share links, fork/duplicate, import/export, MCP OAuth browser-bounce, inline terminal images (Kitty/iTerm2), context-budget gauge, steering, `ask_user_question` rendering, balance display | Nothing blocked, just lower value-per-line |
| **Skip** | Speech (STT/TTS), assistants endpoints (legacy), agent-builder CRUD, admin/roles UI, artifact *rendering* (React/HTML/mermaid need a browser — extraction-to-file is the CLI answer) | Browser-shaped or off-mission |

The overall conclusion strengthens Shape A: the server does so much (RAG embedding/retrieval, image persistence, title gen, tool execution, memory) that the thin client gets an enormous feature set almost free, and the incremental cost per feature after Milestone 0 is dominated by TUI rendering, not API integration.
