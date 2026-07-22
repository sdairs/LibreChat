# Plan: LibreCode — LibreChat in the terminal

Status: **IMPLEMENTED 2026-07-22** on branch `librecode` (stacked on `desktop`). All milestones M0–M6 shipped and live-verified against a real Postgres+ClickHouse+rag_api backend (`npm run proof` + `npm run verify` green); adversarial review pass applied 22 confirmed fixes (PAT security hardening, TUI crash guards, client robustness). Per-milestone verified specs are in `plans/research/`. The research behind every claim here (API surface with file:line citations, framework survey, capability map) lives in `plans/cli.md` — this document records the decisions and the build. Governing goals/principles: `plans/goals.md`.

This is a hard-fork prototype. Backwards compatibility with upstream LibreChat is not a constraint; where the existing backend makes a CLI awkward (auth), we change the backend.

## 1. What we're building

**LibreCode**: a TypeScript TUI chat client for the LibreChat backend, run as `librecode` from the terminal. It is a thin client of the same backend the web and desktop UIs use — conversations, agents, MCP, RAG, tool execution all stay server-side, so anything started in the web UI can be resumed in the terminal and vice versa.

- New workspace **`packages/librecode`** in this monorepo, consuming `packages/data-provider`. Binary name `librecode`.
- TUI built on **`@earendil-works/pi-tui`** (pinned version): renders into normal terminal scrollback, streaming markdown, multiline editor with autocomplete, select lists.
- **Multiple backend profiles from day one**, matching the multi-backend profile support added to the UI in our fork.

## 2. Auth

### 2.1 The experience

A CLI user should never have to stand up the web UI to authenticate. The flow:

1. First run (or `librecode auth login`): the CLI prompts for backend URL (or reuses the active profile's), email, and password, handling the 2FA temp-token challenge if the account has it enabled.
2. With the short-lived JWT from that login, the CLI immediately calls the token-mint endpoint (§2.2) to create a **personal access token** named for the device/profile (e.g. `librecode @ hostname`), then discards the JWT and password.
3. The PAT is stored in the profile (§3). Every subsequent request — including the SSE chat stream — sends `Authorization: Bearer <PAT>`. No cookies, no refresh loop, no re-login.
4. `librecode auth status` shows the active profile/identity; `librecode auth logout` revokes the PAT server-side and deletes it locally; `librecode auth tokens` lists and revokes the account's tokens, so token management is also possible without the web UI.

The password is used exactly once, interactively, as the bootstrap for minting the PAT. Everything after is PAT-authenticated.

### 2.2 Backend work (the fork-side change)

Add first-class personal access tokens that authenticate everything the web session can:

- **Mint/list/revoke endpoints** under `/api/auth/pat` (mint requires an authenticated session). Token value shown once at mint; stored hashed. Optional expiry, default non-expiring for the prototype; revocable at any time.
- **Middleware**: requests carrying a PAT bearer are authenticated on all `requireJwtAuth` routes as the token's user. Touchpoints: the auth middleware layer around `api/strategies/jwtStrategy.js`, with the implementation in `packages/api` (TypeScript) and token storage in `packages/data-schemas`, per workspace rules — `/api` gets thin wiring only.
- PATs are account-scoped with their own recognizable prefix, distinct from the existing agent-scoped `sk-` keys, which remain as they are.

This removes the cookie-jar/refresh gap identified in the research entirely: the CLI's HTTP layer is a base URL plus a bearer header.

## 3. Profiles and config

- Config under XDG paths (`~/.config/librecode/`): profiles as `{ name, baseURL, pat }` plus a default-profile pointer. Token material stored with owner-only file permissions.
- `--profile <name>` flag and `librecode profile add|list|use|remove`.
- Per-profile local state (last-used endpoint/model/agent/spec for new-conversation defaults) lives alongside — the CLI's analog of the web client's localStorage.

## 4. Client foundation

Reused from `packages/data-provider` (all plain-Node safe): endpoint URL builders, `createPayload`, the per-endpoint conversation schemas and `parseCompactConvo`/`parseConvo`, `buildTree`, the `runs.ts` SSE event enums, and all types.

Built in `packages/librecode`:

- **HTTP layer**: configured base URL + PAT bearer header around the data-provider request helpers.
- **SSE client**: two-phase per the verified contract (`plans/research/contract.md`) — `POST /api/agents/chat/:endpoint` returns `{ streamId, conversationId, status: 'started' }` immediately (`streamId === conversationId`), then a fetch-based `GET /api/agents/chat/stream/:streamId` delivers the stream; incremental `text/event-stream` parser, typed dispatch on the event taxonomy (`created` / `event` / `type` / `sync` / `final` / `title` / `attachment` / `error`), reattach via the same GET with `?resume=true`.
- **Multipart upload helper** (the data-provider one is browser-shaped) and stream-based file downloads.
- **Threading**: active-leaf resolution by the last-sibling walk over `buildTree` output; the resolved leaf's `messageId` is the next `parentMessageId`.
- **New-conversation defaults**, replicating the SPA's order: default/soft-default modelSpec → profile's last-used setup → first available endpoint → first model in its list.

## 5. TUI rendering scope

- **Chat view**: streamed markdown with syntax highlighting, native scrollback.
- **Reasoning blocks**: rendered live from `on_reasoning_delta`, visually distinct from answer text, collapsible.
- **Tool calls**: a card per call — name, arguments streamed as they arrive, output/error on completion; hydrated from `GET /api/agents/tools/calls` + resume state when reattaching to a conversation.
- **HITL**: `on_pending_action` renders an approval prompt (approve / reject / edit arguments / respond, with once/session/always scope) or an `ask_user_question` form; answers go to `POST /api/agents/chat/resume` and the continuation renders on the existing stream.
- **Status line**: active profile, endpoint/model or agent/spec, live token and cost accumulation from `on_token_usage`, and a **context budget gauge** from `on_context_usage`.
- **Editor**: multiline input, slash commands, pickers (SelectList) for conversations, endpoints/models, agents, specs, presets, MCP servers, prompts.
- **Attachments and generated images**: save to disk and print the path. Deliberately minimal — richer handling can come later.
- Artifacts in responses are detected (`:::artifact{...}` directives) and extracted to files, with an edit command backed by the artifact-edit endpoint.

## 6. v1 feature scope

Everything below ships in v1, worked through in the milestone order of §7. Endpoint specifics for each item are in `plans/cli.md` §3 and §9.

1. **Chat core** — send + full stream rendering, abort, resumable-stream reattach, regenerate, edit, continue, temporary chat, title updates (SSE `title` event with the gen_title polling fallback).
2. **Selection & policy** — endpoint/model/agent/spec pickers driven by `/api/config` + `/api/endpoints` + `/api/models`; honor `interface.*` flags and `modelSpecs.enforce`; presets (list/apply/save); user-provided key prompt + storage via `/api/keys` for `userProvide` endpoints.
3. **Tools** — `ephemeralAgent` toggles (web search, code execution, file search, MCP servers by name); MCP tool/server discovery, connection status, custom-var credentials; MCP/action OAuth via browser bounce (open system browser, poll flow status); HITL approvals; **steering** (`/steer` and cancel) mid-run.
4. **Conversation management** — list with cursor pagination, search, tag filtering; bookmarks/tags CRUD; archive, pin, rename, delete, bulk delete; **fork** (all options) and **duplicate**; **share links** (create, list, update, delete, print URL); **import** (LibreChat/ChatGPT/Claude/ChatbotUI JSON via the import endpoint) and **export** (serialize fetched messages to LibreChat JSON locally, round-trippable through import).
5. **Files** — upload and attach to messages (vision images, `file_search` for RAG, `context` for OCR/text extraction, `execute_code` sandbox files); file list/delete; downloads including code-interpreter outputs and generated images.
6. **Prompts library** — slash-command autocomplete over prompt groups, local `{{variable}}` prompting before insert, usage counter ping.
7. **Memories** — list/create/update/delete, personalization opt-in/out, in-stream "memory updated" notices from memory attachments.
8. **Agent builder** — create and edit agents from the terminal: name, description, instructions, provider/model, capability toggles, tool selection (including MCP tools), attach actions from an OpenAPI spec file path, version history and revert.
9. **Account & usage** — `GET /api/user` identity, balance display when enabled, per-turn token/cost accumulation (already on the status line).

Out of scope for v1 (agreed): speech (STT/TTS), legacy OpenAI Assistants endpoints, admin/user management, in-terminal artifact rendering (extraction to files is the behavior), inline terminal image protocols.

## 7. Build order

Each milestone ends with something runnable against a real backend (local and a remote profile).

- **M0 — headless proof.** A script (no TUI): password login, list conversations, resume a web-started conversation (last-sibling leaf), send a message, print the streamed reply, reattach to an in-flight stream. Validates the SSE contract, threading, and payload assembly end to end before anything else is built.
- **M1 — auth + profiles.** Backend PAT endpoints and middleware (§2.2); CLI `auth` and `profile` commands; HTTP layer switched to PAT bearer. From here on, nothing touches passwords or cookies.
- **M2 — chat TUI core.** pi-tui shell; scope items 1 and 2 plus the rendering in §5 (markdown, reasoning, tool-call cards, status line with token/cost and context gauge). Slash commands: `/new`, `/resume`, `/model`, `/agent`, `/preset`, `/retry`, `/edit`, `/continue`, `/stop`, `/temp`.
- **M3 — tools & interruption.** Scope item 3: ephemeral toggles, MCP discovery/auth, HITL approval flows, steering.
- **M4 — conversation management.** Scope item 4: management commands and pickers, share, fork/duplicate, import/export.
- **M5 — files, prompts, memories.** Scope items 5–7: upload/attach flows (`/attach <path>` with tool-resource choice), downloads, prompt autocomplete, memory commands and notices.
- **M6 — agent builder & account.** Scope items 8–9: `/agents` management surface with create/edit forms, actions-from-spec-file, versions/revert; balance and identity display.

## 8. Verification discipline

Same as the desktop track: every backend claim in this plan traces to `plans/cli.md` citations against branch `desktop` — re-verify file:line references at implementation time per milestone. Backend PAT work gets Jest coverage in its workspace (the embedded-postgres harness from `@librechat/data-schemas/testing` — the datastack migration replaced the old in-memory-MongoDB setup); the client gets tested primarily by running M0 and each milestone against a live backend with a second client (web UI) open to confirm cross-client behavior.
