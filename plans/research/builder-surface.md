# M6 Builder Surface — agent CRUD, tool selection, actions, versions, account/usage

Verified against branch `librecode` HEAD `54fdc3232` (2026-07-22). All file:line citations are fresh reads.
Builds on `plans/research/contract.md` (auth, UA requirement) and `plans/research/tools-surface.md`
(chat-time tools, `/api/agents/tools`, `/api/mcp/tools` shapes — §4.3/§2.1 there; not repeated here).

**Applies to every route below**: mounted under `/api/agents` (`api/server/index.js:312`); the agents index
router applies `requireJwtAuth` + `checkBan` + `uaParser` before the v1 CRUD router
(`api/server/routes/agents/index.js:55-57,463`) — so the browser-like User-Agent requirement covers the
builder routes too, not just chat.

---

## 1. Agent CRUD (`api/server/routes/agents/v1.js`)

### 1.1 Route table + permission gating

Two role gates built with `generateCheckAccess` (`v1.js:13-22`):
- `checkAgentAccess` = `AGENTS: USE`
- `checkAgentCreate` = `AGENTS: USE + CREATE`

Per-resource ACL via `canAccessAgentResource` middleware (bit values: VIEW=1, EDIT=2, DELETE=4, SHARE=8 —
`packages/data-provider/src/accessPermissions.ts:59-65`). Role permissions derive from `librechat.yaml`
`interface.agents` (bool or `{use, create, share, public}` object → `AGENTS USE/CREATE/SHARE/SHARE_PUBLIC`,
`packages/api/src/app/permissions.ts:28-29,286-318`; CREATE defaults true). The CLI parity check is
`roles[user.role].permissions.AGENTS.{USE,CREATE}` from `GET /api/roles/:roleName`.

| Route | Role gate | ACL | Handler (`api/server/controllers/agents/v1.js`) |
|---|---|---|---|
| `POST /api/agents` | USE+CREATE | — | `createAgent` (`v1.js:49`; ctrl `:355-485`) |
| `GET /api/agents` | USE | list filtered by ACL | `getListAgents` (`v1.js:173`; ctrl `:998-1136`) |
| `GET /api/agents/categories` | none extra | — | `getAgentCategories` (`v1.js:42`; ctrl `:1338-1373`) |
| `GET /api/agents/:id` | USE | VIEW | `getAgent` safe subset (`v1.js:58-66`; ctrl `:498-575`) |
| `GET /api/agents/:id/expanded` | USE | **EDIT** | `getAgent(expanded)` full doc (`v1.js:75-83`) |
| `GET /api/agents/:id/versions` | USE | EDIT | `getAgentVersions` (`v1.js:92-100`; ctrl `:587-601`) |
| `PATCH /api/agents/:id` | USE+CREATE | EDIT | `updateAgent` (`v1.js:108-116`; ctrl `:612-792`) |
| `POST /api/agents/:id/duplicate` | USE+CREATE | EDIT | `duplicateAgent` (`v1.js:124-132`; ctrl `:802-965`) |
| `POST /api/agents/:id/revert` | USE+CREATE | EDIT | `revertAgentVersion` (`v1.js:157-165`; ctrl `:1259-1331`) |
| `DELETE /api/agents/:id` | USE+CREATE | DELETE | `deleteAgent` (`v1.js:140-148`; ctrl `:975-988`) |

Sub-routers: `/api/agents/actions` (§3) and `/api/agents/tools` (tools-surface §4.3) mounted at `v1.js:30,36`.

### 1.2 Create — body and response

Body validated by `agentCreateSchema` (zod, `packages/api/src/agents/validation.ts:1046-1050` extending
`agentBaseSchema` `:692-716`). Required: `provider: string`, `model: string|null`. Everything else optional:

```jsonc
{
  "provider": "openAI",            // endpoint key — REQUIRED
  "model": "gpt-5",                // REQUIRED (nullable)
  "name": "…", "description": "…", "instructions": "…",   // all nullable strings
  "tools": ["execute_code", "web_search", "search_mcp_github", …],  // default []
  "model_parameters": { "temperature": 0.7, … },   // free record; sanitized server-side
  "conversation_starters": ["…"],
  "artifacts": "default" | "shadcnui" | "custom",  // string field, NOT a tool
  "tool_resources": { "context"|"execute_code"|"file_search"|"image_edit": { "file_ids": [], … } },
  "tool_options": { "<tool_id>": { "defer_loading"?, "allowed_callers"?: ["direct"|"code_execution"], "run_in_background"? } },
  "recursion_limit": 25, "end_after_tools": bool, "hide_sequential_outputs": bool,
  "stateful_code_sessions": bool,
  "skills": ["<skillId>"], "skills_enabled": bool,
  "memory_scope": "user" | "agent",
  "edges": [{ "from", "to", "edgeType": "handoff"|"direct", … }],   // multi-agent graph
  "subagents": { "enabled": bool, "allowSelf": bool, "agent_ids": [] },  // max MAX_SUBAGENTS ids
  "support_contact": { "name"?, "email"? },
  "category": "…",
  "avatar": { "filepath", "source" } | null
}
```

Server behavior (ctrl `v1.js:355-485`):
- Zod failure → `400 { error: 'Invalid request data', details: [...zod issues] }` (`:478-481`).
- `id` is generated server-side: `agent_<nanoid>` (`:425`); `author` = caller.
- `tools` are filtered through `filterAuthorizedTools` (`:207-289`) — see §2.3. **Unknown/unauthorized tools
  are silently dropped**, not rejected.
- `tool_resources` file ids not owned by the caller are silently pruned (`pruneToolResourceFileIdsForAgent`,
  `:301-345`).
- `edges` referencing agents you can't VIEW → `403 { error, agent_ids: [...] }` (`:377-385`); `subagents`
  (when the `subagents` capability is on AND `enabled === true`) → `400` for missing ids, `403` for
  unauthorized (`:401-423`).
- Success: `201` with the full created agent; owner ACL grants (`AGENT_OWNER` + `REMOTE_AGENT_OWNER`)
  are written after creation (`:447-465`).

Client reference: `createAgent` data-service (`packages/data-provider/src/data-service.ts:517-519`);
`AgentCreateParams`/`AgentUpdateParams`/`Agent` types at `packages/data-provider/src/types/assistants.ts:319-374,269-315`.

### 1.3 Read — GET /:id vs /:id/expanded

`GET /:id` (VIEW) returns a **reduced safe subset only**: `_id, id, name, description,
conversation_starters, avatar, author (only if you are the author), provider, model,
model_parameters (only `useResponsesApi`), isPublic, version (count), createdAt, updatedAt,
support_contact?, owner_contact?` (ctrl `:539-567`). No instructions, no tools, no tool_resources.

**The builder must use `GET /:id/expanded`** (EDIT ACL) — full document including `instructions`, `tools`,
`actions` (encoded refs, §3.2), `tool_resources`, `tool_options`, `edges`, `subagents`, `skills`, etc.,
plus `version` count but WITHOUT the `versions` array (lazily fetched, §4;
`getAgentWithVersionCount`, `packages/data-schemas/src/methods/agent.ts:747-763`).

### 1.4 Update — PATCH /:id semantics

Body = `agentUpdateSchema` (everything optional; `validation.ts:1383-1387`). Key semantics
(ctrl `:612-792`):
- `removeNullishValues` strips `null`/`undefined` fields from the update — **you cannot clear a field by
  sending `null`** (send `""` for strings, `[]` for arrays). Sole exception: `avatar: null` explicitly
  resets the avatar (`:617-629`).
- `model_parameters` re-sanitized (`:620-625`).
- MCP tools on update (`:701-752`): if the caller lacks `MCP_SERVERS USE`, MCP tools are stripped when
  editing your own agent, or preserved-as-existing when editing a shared agent; **newly added** MCP tools
  are authorized via `filterAuthorizedTools` and silently removed if the server isn't accessible.
- Response: `200` full updated agent with `version` = versions count (`:762`); `author` removed unless you
  own it (`:770-772`). Zod → `400 {error, details}`. A `409` branch exists (`:783-788`) but nothing on this
  PG branch throws it (legacy Mongo concurrency path).
- A no-op update (identical to last version) returns the existing agent without creating a version (§4.2).

SPA payload reference: `composeAgentUpdatePayload` + `onSubmit`
(`client/src/components/SidePanel/Agents/AgentPanel.tsx:62-127,422-480`) — it PATCHes the full form
(name/artifacts/description/instructions/model/provider/model_parameters/edges/subagents/
end_after_tools/hide_sequential_outputs/stateful_code_sessions/recursion_limit/category/support_contact/
tool_options/skills/skills_enabled/memory_scope) plus the composed `tools` array (§2.1). Notably the SPA
never sends `conversation_starters` or `tool_resources` on agent PATCH (starters UI is assistants-only;
tool_resources are maintained server-side by the file-upload flow — files-surface.md).

### 1.5 List — GET /api/agents

Query params (`AgentListParams`, `types/assistants.ts:376-383`): `requiredPermission` (number, default
VIEW=1 — **pass 2 to list only editable agents**, which is what the builder select does:
`client/src/data-provider/Agents/queries.ts:16`), `category`, `search` (regex-escaped, ≤100 chars),
`promoted` (`1`/`0`), `limit` (default 100), `cursor`. Response `AgentListResponse`
(`types/assistants.ts:385-392`): `{ object, data: Agent[], first_id, last_id, has_more, after? }`.
Category `promoted`/`all` pseudo-categories come from `GET /api/agents/categories`
(`ctrl :1338-1373` → `[{value, label, count?, description}]`).

### 1.6 Avatar (browser-optional, one line)

`POST /api/files/images/agents/:agent_id/avatar` — multipart `file` field
(`api/server/routes/files/index.js:52`, handler `ctrl v1.js:1149-1239`, EDIT ACL). Plain multipart; a CLI
*can* do it, but it's safe to skip for M6. `PATCH` with `avatar: null` resets.

---

## 2. Tool selection for a saved agent

### 2.1 What goes in `tools` — exact formats

`agent.tools` is a flat `string[]`. Four kinds of entries:

1. **System capability tools** (the "toggles"): `execute_code`, `file_search`, `web_search`, `memory`
   (`systemTools`, ctrl `v1.js:57-62`). The SPA renders them as capability checkboxes and pushes the
   enum values into `tools` on submit (`AgentPanel.tsx:426-437`). `ask_user_question` also lives directly
   in `tools` (presented as a builtin, `client/.../Tools/items/selectors.ts:45-47`).
   **`artifacts` is NOT a tool** — it's the agent's `artifacts: string` field (ArtifactModes).
   `context` is not a tool either — it's driven by `tool_resources.context` file attachments.
2. **Builtin/plugin tools**: the `pluginKey` from `GET /api/agents/tools` (TPlugin[], tools-surface §4.3).
3. **MCP tools** — `"<toolName>_mcp_<serverName>"` (`Constants.mcp_delimiter = '_mcp_'`,
   `packages/data-provider/src/config.ts:2717`). Take `pluginKey` verbatim from `GET /api/mcp/tools`
   (`servers[<name>].tools[].pluginKey`). Two special server-level tokens
   (`selectors.ts:58-78`, values `config.ts:2721,2730`):
   - `sys__server__sys_mcp_<serverName>` (`mcp_server`) — UI-only "server attached" pin, skipped at
     runtime; keeps a server selected with zero tools chosen.
   - `sys__all__sys_mcp_<serverName>` (`mcp_all`) — expanded by the backend to ALL of the server's tools
     at chat time; required for request-scoped servers (`{{LIBRECHAT_BODY_*}}` placeholders) whose tools
     can't be enumerated at build time.
   Legacy formats also count as "server attached" for removal purposes: bare `<serverName>` and
   `mcp_<serverName>` (`matchesMcpServer`, `selectors.ts:91-99`).
4. **Action tools** — `"<functionName>_action_<encodedDomain>"` (§3.2); never hand-written, managed by the
   actions routes.

### 2.2 Where the catalogs come from

- Builtins/plugins: `GET /api/agents/tools` → `TPlugin[]` (no MCP tools in it).
- MCP: `GET /api/mcp/tools` → per-server `tools[].pluginKey` (needs `MCP_SERVERS USE`).
- Skills: separate `agent.skills: string[]` + `skills_enabled: boolean` fields (NOT `tools`); skill ids
  from `GET /api/skills` (`api/server/routes/skills.js:309`, mounted `api/server/index.js:300`).
- Capability flags gating which toggles to render: `endpointsConfig[agents].capabilities`
  (`AgentCapabilities` enum, `config.ts:562-582`: … `execute_code, file_search, web_search, artifacts,
  actions, context, skills, memory, ask_user_question, tools, chain, ocr, subagents, deferred_tools,
  stateful_code_sessions, run_in_background, end_after_tools, hide_sequential_outputs, programmatic_tools`).

### 2.3 Server-side authorization of `tools` (create/update/duplicate/revert)

`filterAuthorizedTools` (ctrl `v1.js:207-289`): non-MCP entries must exist in the cached tool registry,
`systemTools`, or be action tools; MCP entries must split on `_mcp_` into exactly 2 segments AND the caller
must have `MCP_SERVERS USE` AND the server must be in the user's registry. Failures are **silent drops**
(warned in server logs only). If the MCP registry is unavailable, tools already persisted on the agent are
preserved (`:272-275`). Verify the round-tripped `tools` array in the response if the CLI needs to confirm
a selection took.

---

## 3. Actions from an OpenAPI spec (`api/server/routes/agents/actions.js`)

### 3.1 Routes

| Route | Gate | Purpose |
|---|---|---|
| `GET /api/agents/actions` | JWT | All actions across your EDIT-able agents → sanitized `Action[]` (`actions.js:49-74`) |
| `POST /api/agents/actions/:agent_id` | EDIT ACL + USE+CREATE | Create/update ONE action on an agent (`actions.js:85-246`) |
| `DELETE /api/agents/actions/:agent_id/:action_id` | EDIT ACL + USE+CREATE | Remove action (`actions.js:255-311`) |

Actions bind to exactly one agent — there is no standalone action resource; create requires an existing
`agent_id`.

### 3.2 POST body — what the SPA sends (`client/src/components/SidePanel/Agents/ActionsInput.tsx:129-203`)

```jsonc
{
  "action_id": "<existing id>",      // OMIT to create (server nanoid's one, actions.js:148)
  "functions": [                      // FunctionTool[] derived FROM THE SPEC client-side
    { "type": "function", "function": { "name": "<operationId>", "description": "…", "parameters": {…} } }
  ],
  "metadata": {
    "raw_spec": "<the FULL OpenAPI spec text (JSON or YAML)>",
    "domain": "https://api.example.com",   // protocol + hostname of the spec's first server URL
    // auth — one of:
    //   none:        { "auth": { "type": "none" } }  (sensitive fields removed)
    //   service_http:{ "api_key": "…", "auth": { "type": "service_http", "authorization_type": "bearer"|"basic"|"custom", "custom_auth_header"? } }
    //   oauth:       { "oauth_client_id": "…", "oauth_client_secret": "…",
    //                  "auth": { "type": "oauth", "authorization_url", "client_url", "scope", "token_exchange_method": "default_post"|"basic_auth_header" } }
    "privacy_policy_url"?: "…"
  }
}
```

The `functions` array is produced client-side: `validateAndParseOpenAPISpec(rawSpec)` →
`openapiToFunction(spec)` → `functionSignatures.map((f) => f.toObjectTool())` (`ActionsInput.tsx:92-104`).
Both helpers are exported from `librechat-data-provider` (`packages/data-provider/src/actions.ts:455,749`)
— **the CLI can reuse them directly** (Node-safe). `domain` must be `${url.protocol}//${url.hostname}` of
the spec's server URL (`ActionsInput.tsx:148-154`). Types: `ActionMetadata`/`ActionAuth`
(`packages/data-provider/src/types/agents.ts:597-616`), `FunctionTool`
(`types/assistants.ts:45-54`), enums `AuthTypeEnum`/`AuthorizationTypeEnum`/`TokenExchangeMethodEnum`
(same file, near `:571-586`).

### 3.3 Server validation ladder (exact 400s)

1. Empty `functions` → `400 {message:'No functions provided'}` (`actions.js:98-100`).
2. `metadata.raw_spec` present → spec re-validated server-side; invalid → `400` with the parser message
   (`:106-112`).
3. SSRF guard: `metadata.domain` must match the spec's server URL domain → else
   `400 'Domain mismatch: …'` (`:117-127`).
4. `librechat.yaml` `actions.allowedDomains`/`allowedAddresses` gate → `400 'Domain not allowed'` (`:130-137`).
5. Changing domain/server-URL/auth settings on an existing action without re-sending credentials →
   `400` `ACTION_CREDENTIAL_REFRESH_MESSAGE` ("Action credentials must be re-entered when changing the
   domain, OpenAPI server URL, or authentication settings" — `packages/api/src/actions/update.ts:7-8`,
   check `actions.js:184-188`). Target changes also delete stored OAuth tokens (`:199-202`).
6. OAuth metadata URL validation failure → `400 {message}` (`:190-197`).
7. Updating an action that belongs to a different agent → `403` (`:164-168`); missing agent → `404`.

**Success response: `[updatedAgent, updatedAction]`** (a 2-tuple array, `actions.js:239`) with
`api_key`/`oauth_client_id`/`oauth_client_secret` stripped from the returned action metadata (`:232-237`).
The SPA takes `data[1]` as the saved action (`ActionsInput.tsx:116`).

### 3.4 How actions land on the agent document

The POST force-versions an agent update (`actions.js:204-212`) writing two parallel encodings
(`planAgentActionUpdate`, `packages/api/src/actions/update.ts:112-163`):
- `agent.actions[]`: `"<encodedDomain>_action_<action_id>"` (`actionDelimiter = '_action_'`,
  `types/assistants.ts:651`).
- `agent.tools[]`: one `"<functionName>_action_<encodedDomain>"` entry per operation
  (`mergeAgentActionTools`, `packages/api/src/actions/tools.ts:123-125`).

Domain encoding (`domainParser`, `api/server/services/ActionService.js:115-151`): protocol stripped; if the
hostname ≤ `ENCODED_DOMAIN_LENGTH` chars, dots become `---` (`actionDomainSeparator`,
`types/assistants.ts:652`); longer hostnames become a truncated base64 key backed by a server cache.

DELETE removes the action ref, all tools containing the stored domain or action id, force-versions the
agent, then deletes the Action doc → `200 {message:'Action deleted successfully'}` (`actions.js:262-304`).

Action OAuth for end users is browser-bound like MCP: the callback URL to register with the provider is
`<host>/api/actions/<action_id>/oauth/callback` (`client/.../Builder/ActionCallback.tsx:13`,
route `api/server/routes/actions.js:55`). At chat time it surfaces exactly like MCP OAuth
(tool_call delta with `auth` URL — tools-surface §2.4/§4.1).

---

## 4. Versions and revert

### 4.1 Reading history

`GET /api/agents/:id/versions` (EDIT ACL) → the raw `versions` array (`[]` if none, 404 if no agent;
ctrl `:587-601`, `data-schemas agent.ts:729-741`). Each entry is a **full snapshot of the agent state at
that point** (all contract fields except `_id, id, __v, author, versions, tenantId` — `VERSION_META`,
`agent.ts:154,217-225`) plus `updatedAt`, optional `updatedBy` (user id who made the change) and optional
`actionsHash`. Entries are appended chronologically — **index 0 is oldest; the LAST entry mirrors the
current state**. The SPA sorts descending by `updatedAt` for display but reverts by the ORIGINAL array
index (`VersionPanel.tsx:65-71,116-130`).

### 4.2 What creates a version

Every effective `updateAgent` (PATCH, action create/delete [forced], avatar upload, file attach/detach)
pushes a snapshot of the *new* state (`agent.ts:903-955`). A no-change update is detected via
field-by-field comparison against the last version (`isDuplicateVersion`, `agent.ts:251-…`) and skipped
(existing agent returned, no version). Action metadata changes force-version even when agent fields are
identical (`forceVersion: true`, `actions.js:204-212,292-296`).

### 4.3 Revert

`POST /api/agents/:id/revert` with body `{ "version_index": <number> }` (index into the RAW versions
array). Missing index → `400 {error:'version_index is required'}`; unknown agent → 404; bad index → 500
(`Version N not found` thrown, `agent.ts:1352-1354`). The snapshot is applied over the current document
(minus `_id/id/versions/author/updatedBy`; dangling skill ids re-pruned — `agent.ts:1336-1384`).
**Revert itself does NOT append a new version entry.** After applying, the controller re-runs tool
authorization and file-ownership pruning on the reverted state; only if something is pruned does a
follow-up `updateAgent` run (which does version) (`ctrl :1276-1314`). Response: the reverted agent
(author stripped unless owner).

Client reference: `revertAgentVersion` data-service (`data-service.ts:586-592`,
endpoint `api-endpoints.ts:304`).

---

## 5. Duplicate

`POST /api/agents/:id/duplicate` (EDIT ACL, USE+CREATE) — no body. Server clones the agent (new
`agent_<nanoid>` id, caller becomes author, name suffixed with a short timestamp `(M/D/YY, HH:mm)`,
`ctrl :816-853`), duplicates every action **without credentials** (`api_key`/oauth fields stripped —
recipient must re-enter, `:805,864-895`), keeps only `context` tool_resources (ocr→context converted,
file ids pruned to caller-owned), re-filters `tools`, grants owner ACLs.

Response: `201 { "agent": <Agent>, "actions": Action[] }` (`:956-959`) — note the envelope differs from
create's bare agent.

---

## 6. Account and usage

### 6.1 GET /api/user

`api/server/routes/user.js:24` → `getUserController`
(`api/server/controllers/UserController.js:30-81`). Response = exactly the `PUBLIC_USER_RESPONSE_FIELDS`
allowlist: `_id, id, name, username, email, emailVerified, avatar, provider, role, plugins,
twoFactorEnabled, termsAccepted, personalization, favorites, skillStates, createdAt, updatedAt, tenantId`
(fields absent on the user are omitted). S3 avatars are refreshed transparently. Note `favorites` and
`skillStates` ride here — a CLI gets favorites for free without the settings routes.

### 6.2 GET /api/balance

`api/server/routes/balance.js:15` → `api/server/controllers/Balance.js`:
- Balance feature disabled in config → **`204` no body** (the CLI's "balance off" signal).
- Enabled but no record → `404 {error:'Balance not found'}`.
- Else `200` `IBalance` minus `_id` (`packages/data-schemas/src/types/balance.ts:3-14`):
  `{ user, tokenCredits, autoRefillEnabled, refillIntervalValue, refillIntervalUnit, lastRefill,
  refillAmount, tenantId? }` — **when `autoRefillEnabled` is false the four refill fields are deleted**
  from the response, so expect just `{user, tokenCredits, autoRefillEnabled:false}`.

Per-turn usage telemetry (`on_token_usage`/`on_context_usage` SSE) is covered in tools/contract docs.

### 6.3 Other CLI-relevant account routes

- Favorites (agents/convo pinning): `GET|POST /api/user/settings/favorites`; tool favorites
  `GET /api/user/settings/favorites/tools`, `PUT|DELETE /api/user/settings/favorites/tools/:itemType/:itemId`
  (`api/server/routes/settings.js:22-30`, mounted at `/settings` under user — `user.js:23`).
- Skill activation states: `GET|POST /api/user/settings/skills/active` (`settings.js:31-32`).
- Skills catalog CRUD: `/api/skills` (`api/server/routes/skills.js:309-359`; list/create/patch/delete +
  content route) — needed only if the builder exposes the `skills` allowlist picker.
- Terms: `GET /api/user/terms`, `POST /api/user/terms/accept` (`user.js:25-26`).

---

## 7. DRIFT vs plans/cli.md (§9.3/§9.5/§9.6, audited 2026-07-21)

1. **cli.md's agent-route cite (`v1.js:42-92`) is stale and incomplete.** The builder surface now spans
   `v1.js:42-173` and includes `GET /:id/expanded`, `GET /:id/versions`, `POST /:id/duplicate`,
   `POST /:id/revert` — none mentioned in cli.md.
2. **`GET /api/agents/:id` is NOT enough for the builder.** It returns a reduced safe subset (no
   instructions/tools/tool_resources; `model_parameters` collapsed to `useResponsesApi` only —
   ctrl `:539-567`). Editing requires `GET /:id/expanded` (EDIT ACL). cli.md listed only the plain GET.
3. **Actions detail was a hand-wave** ("config-time CRUD under /api/agents/actions"). Reality: per-agent
   `POST /api/agents/actions/:agent_id` with `{functions, metadata, action_id?}`; the client must derive
   `functions` from the spec itself (reusable via data-provider's `validateAndParseOpenAPISpec` +
   `openapiToFunction`); `metadata.domain` must match the spec server URL (SSRF check); response is a
   `[agent, action]` tuple; changing domain/auth without re-entering credentials is a 400.
4. **Silent tool filtering extends to the builder.** Unknown/unauthorized `tools` entries on
   create/PATCH/duplicate/revert are dropped without error (ctrl `:207-289`) — same "no feedback" caveat
   as tools-surface drift #9. Diff the response's `tools` against what was sent.
5. **You can't null-out fields via PATCH** — `removeNullishValues` strips nulls (except `avatar: null`).
   Clearing means sending `""`/`[]`.
6. **`capabilities` is not a persisted agent field.** Capability toggles materialize as `tools` entries
   (`execute_code`, `file_search`, `web_search`, `memory`, `ask_user_question`) plus the `artifacts`
   string field; `context` is implied by `tool_resources.context`. (The Version panel's
   `version.capabilities` check is legacy dead weight — `isActiveVersion.ts:38-49`.)
7. **Version/revert mechanics not in cli.md at all**: versions are full snapshots appended per effective
   update (dedup'd); `version_index` indexes the raw chronological array; revert does not itself create a
   version; last entry ≈ current state.
8. **Balance (§9.5) confirmed** — `204` when disabled, `tokenCredits` + refill fields — with one addition:
   refill fields are stripped from the response when `autoRefillEnabled` is false.
9. **§9.6 confirmed** (favorites at `/api/user/settings/favorites`, skills at
   `/api/user/settings/skills/active`), plus: `GET /api/user` already embeds `favorites` and `skillStates`,
   so a read-only CLI needs zero extra calls.
10. **UA requirement covers builder routes** — `uaParser` sits on the whole `/api/agents` router
    (`agents/index.js:57`), not just chat; keep sending the browser-like User-Agent on CRUD too.
11. **PATCH 409 never fires on this branch** — the controller handles `statusCode === 409`
    (ctrl `:783-788`) but the PG data layer has no thrower; treat as dead code, don't build conflict UX
    around it.
