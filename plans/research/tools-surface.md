# M3 Tools Surface — ephemeralAgent, MCP, HITL, tool-call rendering, steering

Verified against branch `librecode` HEAD `5cf0d0734` (2026-07-22). All file:line citations are fresh reads of this tree.
Builds on `plans/research/contract.md`: two-phase POST→GET stream, `streamId === conversationId`, browser User-Agent
required on every `/api/agents/*` route (`api/server/routes/agents/index.js:57`), SSE frames are
`event: message` + `data: <json>` where tool/HITL/steer events are `{ event: '<name>', data: {...} }` inside the
`message` frame (`agents/index.js:103-116`).

---

## 1. ephemeralAgent

### 1.1 Wire shape

`TEphemeralAgent` — `packages/data-provider/src/types.ts:104-120`:

```ts
{
  mcp?: string[];            // MCP SERVER NAMES (not tool keys)
  web_search?: boolean;
  file_search?: boolean;
  execute_code?: boolean;
  artifacts?: string;        // ArtifactModes: 'default' | 'shadcnui' | 'custom' (packages/data-provider/src/artifacts.ts:2-4)
  skills?: boolean;          // per-conversation skills badge toggle
  memory?: boolean;
  ask_user_question?: boolean;   // equips the ask_user_question HITL tool
  run_in_background?: boolean;   // requires run_in_background capability (NOT in defaults)
}
```

It rides top-level on the chat payload (`TPayload.ephemeralAgent`, `types.ts:129`) and is attached by
`createPayload` for every non-assistants endpoint; assistants get `undefined`
(`packages/data-provider/src/createPayload.ts:24,52`). Send it on every turn — server state is per-request.

### 1.2 Server consumption path

1. `POST /api/agents/chat/:endpoint` → `buildEndpointOption` middleware (`api/server/routes/agents/chat.js:80`,
   `api/server/middleware/buildEndpointOption.js:28-156`) → agents `buildOptions`
   (`api/server/services/Endpoints/agents/build.js:9-36`).
2. For any endpoint that is NOT `agents`, `agent_id` is forced to `Constants.EPHEMERAL_AGENT_ID` (`'ephemeral'`,
   `packages/data-provider/src/config.ts:2736`; `build.js:14`).
3. `loadAgent` → `loadEphemeralAgent` (`packages/api/src/agents/load.ts:51-180`) reads `req.body.ephemeralAgent`
   directly (`load.ts:61`) and builds the synthetic agent's `tools`:
   - `execute_code === true` → `Tools.execute_code` (`load.ts:70-72`)
   - `file_search === true` → `Tools.file_search` (`:73-75`)
   - `web_search === true` → `Tools.web_search` (`:76-78`)
   - `memory === true` → `Tools.memory` (`:79-81`)
   - `ask_user_question === true` → the `ask_user_question` tool (`:85-87`)
   - `mcp: [serverName]` → the server's cached tool keys (`getMCPServerTools`), or a
     `sys__all__sys_mcp_<serverName>` placeholder (`Constants.mcp_all`/`mcp_delimiter`,
     `config.ts:2717,2721`) that expands at tool-load time — also the path taken for request-tier
     overlay servers requiring ephemeral user connections (`load.ts:89-110`)
   - `artifacts` → `result.artifacts` (`:162-164`); `run_in_background` → `tool_options`
     via `synthesizeBackgroundToolOptions` (`:154-160`)
   - `skills === true` is consumed later, at agent initialize time
     (`api/server/services/Endpoints/agents/initialize.js:158` — union of the user's ACL-accessible
     skill catalog when the `skills` capability is on).
   - modelSpec-level equivalents merge in (`modelSpec.webSearch/executeCode/fileSearch/memory/askUserQuestion/mcpServers`,
     `load.ts:64-87`).
4. **Persisted-agent runs ignore ephemeralAgent**: `endpoint === 'agents'` with a real `agent_id` loads the DB
   agent (`load.ts:187-208`); the tool set is the saved agent's. Toggles only act on ephemeral runs.

### 1.3 Capability gating (server authority) and what happens when you send a gated toggle

- Capabilities resolve from `endpointsConfig[agents].capabilities`; for ephemeral agent ids an empty set falls
  back to `appConfig.endpoints.agents.capabilities ?? defaultAgentCapabilities`
  (`api/server/services/ToolService.js:167-176`).
- `defaultAgentCapabilities` (`packages/data-provider/src/config.ts:682-699`): `deferred_tools, execute_code,
  file_search, web_search, artifacts, subagents, actions, context, skills, memory, ask_user_question, tools,
  chain, ocr`. Note `run_in_background` and `stateful_code_sessions` are NOT defaults.
- The gate is `loadToolDefinitionsWrapper`'s filter (`ToolService.js:556-596`): `file_search`/`execute_code`/
  `web_search`/`memory`/`ask_user_question` each require their capability; action tools require `actions`;
  MCP tools require the `tools` capability AND the user's `MCP_SERVERS USE` role permission
  (`canUseServers`, `:566-567`); anything else requires `tools`.
- **A gated toggle sent anyway is silently dropped** — the tool is simply not equipped and the turn runs
  without it. No error, no event. Don't rely on the server to tell you a toggle didn't take.
- `AgentCapabilities` enum: `config.ts:562-582`.

### 1.4 Client-parity gating (what the TUI should check before rendering a toggle)

- Capability allowlist: `endpointsConfig[agents].capabilities` (the SPA: `useAgentCapabilities`,
  `client/src/components/Chat/Input/ToolsDropdown.tsx:39-43`).
- Role permissions derived from `librechat.yaml` `interface.*` flags: `interface.runCode → RUN_CODE:USE`,
  `interface.webSearch → WEB_SEARCH:USE`, `interface.fileSearch → FILE_SEARCH:USE`,
  `interface.mcpServers.use → MCP_SERVERS:USE` (`packages/api/src/app/permissions.ts:32-45,326-380`). The client
  reads them from `roles[user.role].permissions[type][perm] === true`
  (`client/src/hooks/Roles/useHasAccess.ts:31-33`; roles come from the roles query, `GET /api/roles/:roleName`).
- Key/config readiness: `GET /api/agents/tools/web_search/auth` (see §4.4) before enabling `/search`;
  `execute_code` always reports authenticated.
- MCP toggles: gate on `MCP_SERVERS:USE` + the `/api/mcp/tools` server list.

---

## 2. MCP

All routes in `api/server/routes/mcp.js`. Everything below `requireJwtAuth`; `/tools`, `/servers*`,
`/:serverName/auth-values`, `/:serverName/reinitialize` additionally require the `MCP_SERVERS USE` role
permission (`mcp.js:80-98,665-668,845,920-928`).

### 2.1 GET /api/mcp/tools — discovery

Controller `getMCPTools` (`api/server/controllers/mcp.js:80-203`). Response:

```jsonc
{ "servers": {
    "<serverName>": {
      "name": "<serverName>",
      "icon": "<iconPath or ''>",
      "authenticated": true,          // FALSE merely means customUserVars are DEFINED — it does not check values
      "authConfig": [ { "authField": "API_KEY", "label": "…", "description": "…", "sensitive": true } ],
      "tools": [ { "name": "search", "pluginKey": "search_mcp_<serverName>", "description": "…" } ]
} } }
```

- Tool keys use the `_mcp_` delimiter (`toolName_mcp_serverName`). For chat you never send tool keys —
  `ephemeralAgent.mcp` carries the **server names**.
- For real per-variable set/unset flags use `GET /api/mcp/:serverName/auth-values` →
  `{ success, serverName, authValueFlags: { VAR_NAME: boolean } }` (`mcp.js:845-896`).

### 2.2 Connection status

- `GET /api/mcp/connection/status` → `{ success, connectionStatus: { [server]: { requiresOAuth: boolean,
  connectionState: 'connected'|'connecting'|'disconnected'|'error', error? } }, oauthTimeout }`
  (`mcp.js:747-791`; state derivation `api/server/services/MCP.js:1019-1056` — OAuth servers show `connecting`
  while a reconnection or PENDING flow is active, `error` on a failed flow).
- `GET /api/mcp/connection/status/:serverName` → `{ success, serverName, connectionStatus: '<state>',
  requiresOAuth }` — NOTE the per-server route flattens `connectionStatus` to the state string
  (`mcp.js:797-839`), unlike the all-servers route where it's an object map.

### 2.3 Per-user credential variables (headless-safe)

1. Discover fields: `authConfig` from `/api/mcp/tools` (or `customUserVars` flags from `auth-values`).
2. Set values: `POST /api/user/plugins` (`api/server/routes/user.js:27`,
   `api/server/controllers/UserController.js:186-240`) with
   `{ "pluginKey": "mcp_<serverName>", "action": "install", "auth": { "VAR": "value" }, "isEntityTool": true }`
   (`mcp_` = `Constants.mcp_prefix`, `config.ts:2719`). `action: 'uninstall'` with `auth: {}` clears all vars
   for the server. Updating auth disconnects the user's MCP connection so the next use reconnects fresh
   (`UserController.js:281-295`).
3. Reinitialize (below) to connect with the new values.

### 2.4 Reinitialize → oauthUrl → poll (the browser bounce)

`POST /api/mcp/:serverName/reinitialize` (`mcp.js:665-741`) →

```jsonc
{ "success": bool, "message": "…", "serverName": "…",
  "oauthRequired": bool, "oauthUrl": "<PROVIDER authorization URL>" | null,
  "connectionDeferred": bool }   // true = server uses {{LIBRECHAT_BODY_*}} placeholders; connects at first chat use
```

- `oauthUrl` is the provider's authorization URL directly (captured from the SDK `oauthStart` callback,
  `api/server/services/Tools/mcp.js:158-166`) — open it in the system browser.
- Failure modes surfaced as `success:false` + message: server unreachable / missing required customUserVars
  (`Tools/mcp.js:69-127`).
- **Flow id is deterministic**: `flowId = "<userId>:<serverName>"` (tenant-prefixed
  `tenant:<tenantId>:<userId>:<serverName>` under multi-tenancy) —
  `packages/api/src/mcp/oauth/handler.ts:1119-1125`. You never need to parse it out of the oauthUrl.
- Poll `GET /api/mcp/oauth/status/:flowId` → `{ status: 'PENDING'|'COMPLETED'|'FAILED', completed, failed,
  error? }` (`mcp.js:586-617`). 404 = no flow. Cancel: `POST /api/mcp/oauth/cancel/:serverName`
  (`mcp.js:623-659`). Tokens (rarely needed): `GET /api/mcp/oauth/tokens/:flowId` (`mcp.js:526-556`).
- After `COMPLETED` the server itself reconnects and refreshes the tool cache (`mcp.js:441-497`); re-fetch
  `/api/mcp/tools` / connection status to update the UI.

**Cookie/CSRF reality for a CLI**: the reinitialize response sets a CSRF cookie (path `/api/mcp`) binding the
flow (`mcp.js:723-726`) — but that lands in the CLI's HTTP jar, not the system browser, so the browser hitting
`GET /api/mcp/:serverName/oauth/callback` has neither the CSRF cookie nor the OAuth session cookie. The
callback explicitly falls back to accepting **an active PENDING flow younger than `PENDING_STALE_MS`**
(`mcp.js:300-327`), which is `MCP_OAUTH_HANDLING_TIMEOUT` env, default **10 minutes**
(`packages/api/src/flow/manager.ts:14-16`). So the standard CLI pattern (open browser + poll status) works
with zero cookie handling, as long as the user finishes within the window. `POST /:serverName/oauth/bind`
(`mcp.js:563-580`) exists for browsers that need to set the CSRF cookie before opening a chat-time OAuth URL —
a CLI can ignore it. The `GET /:serverName/oauth/initiate?userId&flowId` 302 route (`mcp.js:104-220`) is the
SPA's link target for chat-time auth prompts; a CLI should prefer reinitialize→oauthUrl.

Chat-time OAuth (an MCP tool needs auth mid-turn) surfaces on the stream as a synthetic tool_call run step +
delta carrying `auth: <URL>` and `expires_at` (`ToolService.js` `createOAuthEmitter`, ~`:636-668`); handle the
URL the same way (open browser), the run continues once the flow completes.

### 2.5 Server CRUD (user-managed servers)

`GET /api/mcp/servers` (cursor pagination: `limit`, `after`, `search`), `POST /api/mcp/servers` (requires
`MCP_SERVERS CREATE`), `GET|PATCH|DELETE /api/mcp/servers/:serverName` with per-resource ACL
(`mcp.js:920-980`). Not needed for M3 toggles; listed for completeness.

---

## 3. HITL (tool approval + ask_user_question)

### 3.1 Enablement and policy

- Admin opt-in: `endpoints.agents.toolApproval.enabled: true` in librechat.yaml
  (`isHITLEnabled`, `packages/api/src/agents/hitl/policy.ts:78-80`). Policy schema
  `packages/data-provider/src/config.ts:775-841`: `mode: 'default'|'dontAsk'|'bypass'`, `allow`/`deny`/`ask`
  glob lists (`mcp:server:*` scoping), `reason`, `hooks`.
- `ask_user_question` is exempted from the approval prompt unless explicitly listed (`policy.ts:588-603`).
- Default `allowed_decisions` when the host doesn't override: `['approve','reject','edit']` — **`respond` is
  intentionally not default** (`policy.ts:13`). Always render from `review_configs`, never assume.
- Approval window: `endpoints.agents.checkpointer.ttl` seconds, default `86400` (24 h)
  (`packages/api/src/agents/checkpointer.ts:311,338-340`); drives `PendingAction.expiresAt`.

### 3.2 The pause: `on_pending_action`

Emitted by `handleRunInterrupt` (`api/server/controllers/agents/client.js:1376-1509`) after the job atomically
transitions `running → requires_action` (`packages/api/src/stream/ApprovalLifecycle.ts:36-49`). Wire frame
(inside a `message` SSE frame): `{ "event": "on_pending_action", "data": <PendingAction> }`
(`client.js:1497-1499`). The `data` is the **client-safe projection** — `requestFingerprint` and
`resumeContext` are stripped (`toClientPendingAction`, `policy.ts:565-577`).

`PendingAction` (`packages/data-provider/src/types/agents.ts:398-437`):

```ts
{
  actionId: string;            // echo back on /resume; 409 on mismatch
  streamId: string;            // === conversationId
  conversationId?: string;
  runId?: string;
  responseMessageId?: string;  // join key to the in-flight assistant message
  payload: ToolApprovalInterruptPayload | AskUserQuestionInterruptPayload;
  createdAt: number;
  expiresAt?: number;          // treat past-expiry as stale
  interruptId?: string; threadId?: string;   // server bookkeeping, ignore
}
```

`tool_approval` payload (`types/agents.ts:356-361,330-354`):

```ts
{ type: 'tool_approval',
  action_requests: [{ name, arguments: string|object /* sanitized */, tool_call_id, description? }],
  review_configs:  [{ action_name, tool_call_id, allowed_decisions: ('approve'|'reject'|'edit'|'respond')[] }] }
```

Join `review_configs` to `action_requests` by **`tool_call_id`** — never by position or name (a batch can call
the same tool twice; `types/agents.ts:341-349`).

`ask_user_question` payload (`types/agents.ts:363-384`):

```ts
{ type: 'ask_user_question',
  question: { question: string, description?, options?: [{label, value}], multiSelect?: boolean } }
```

`multiSelect` answers are the selected option **values joined with ", "** (`types/agents.ts:375-377`).

### 3.3 POST /api/agents/chat/resume

Route `api/server/routes/agents/chat.js:99` (shares the chat router's full middleware chain), controller
`api/server/controllers/agents/resume.js:425-770`.

Tool-approval body:

```jsonc
{ "conversationId": "<id>",              // required; === streamId
  "actionId": "<pendingAction.actionId>",// required
  "endpoint": "<paused endpoint>",       // echo it; web client defaults missing endpoint to 'agents'
  "agent_id": "<paused agent_id>",       // required when the paused job had one
  "model": "…", "spec": "…", "promptPrefix": "…", "ephemeralAgent": {…}, "isTemporary": bool,
  "decisions": [                          // ONE ENTRY PER paused tool_call_id — partial batch → 400
    { "tool_call_id": "…",
      "decision": "approve" | "reject" | "edit" | "respond",
      "editedArguments": { … },          // REQUIRED (object) for edit
      "responseText": "…",               // REQUIRED (non-empty) for respond — becomes the synthetic tool result
      "reason": "…",                     // optional audit note (carried on reject)
      "scope": "once" | "session" | "always"  // ACCEPTED BUT IGNORED — see DRIFT
    } ] }
```

Ask-user body: same envelope with `"answer": "<string>"` instead of `decisions`; non-empty, max 16 000 chars
(`resume.js:33,177-187`).

Semantics of the decisions (`packages/api/src/agents/hitl/resume.ts:33-50`): `approve` runs the tool as-is;
`edit` runs it with `editedArguments` replacing the input; `reject` skips execution (reason surfaced to the
model); `respond` skips execution and feeds `responseText` to the model as the tool's result. Unknown decision
strings fail closed to reject.

Validation ladder (exact statuses):
- 400 `conversationId is required` / missing `actionId` (`resume.js:430-431,485-487`)
- 404 no paused job (`:436`), 403 wrong user/tenant (`:438-443`)
- 403 `Cannot resume with a different agent` / `…different endpoint` / `…different agent configuration`
  (fingerprint) (`:451-461,498-501`)
- 409 `No live pending action` (not `requires_action`, or expired — expiry is driven immediately on submit,
  `:464-482`), 409 stale `actionId` (`:488-490`), 409 `already resolved or has expired` (double-submit loses the
  atomic claim, `:537-540`)
- 400 `Every paused tool call must be decided` + `undecided[]`; 403 `Decision not permitted` + `disallowed[]`
  (enforces `allowed_decisions` server-side); 400 `edit requires editedArguments and respond requires
  responseText` + `incomplete[]` (`resume.js:151-189`, helpers `hitl/resume.ts:65-122`)
- 429 `Too many concurrent requests` (resume re-acquires a concurrency slot, `:516-519`)

Success ACK: `200 { streamId, conversationId, status: 'resuming' }` (`resume.js:552`).

**Continuation streams over the SAME GET stream** — same `streamId === conversationId`, no new stream, no new
POST-phase (`resume.js:405-417,552`; client reference `client/src/data-provider/SSE/mutations.ts:90-140`).
Post-resume content indices are offset past the pre-pause content server-side
(`hitl/resume.ts:144-224`) — just keep applying step events. The turn may pause AGAIN (new
`on_pending_action`, job stays `requires_action`, `resume.js:675-681`); a completed resume ends with the normal
`final` frame (title included for first-turn pauses, `resume.js:307-331`).

**Resume-context replay (important simplification)**: before any other middleware, the server replays the
paused turn's graph-determining fields (`endpoint, endpointType, agent_id, spec, model, promptPrefix,
ephemeralAgent, addedConvo, timezone, manualSkills, modelLabel` + captured `model_parameters`) from
`pendingAction.resumeContext` ONTO `req.body`, overwriting/deleting client values
(`chat.js:44-74`, `applyResumeContext` `policy.ts:502-516`, keys `:218-250`). Because the agent/endpoint/
fingerprint guards then compare against the replayed values, a minimal body
`{conversationId, actionId, decisions|answer}` passes on current servers. Still echo the fields like the web
client does — jobs paused before this feature carry no `resumeContext`, and the fingerprint covers
`ephemeralAgent` (`computeAgentRequestFingerprint`, `policy.ts:518-529`).

### 3.4 Reconnect / rebuild

- `GET /api/agents/chat/status/:conversationId` (`api/server/routes/agents/index.js:192-263`): a job paused for
  review is `active: true` with `status: 'requires_action'` and a top-level **`pendingAction`** (client-safe)
  plus `resumeState.pendingAction` (`ResumeState`, `types/agents.ts:230-268`). Stale/expired pending actions
  read as inactive.
- `GET /api/agents/chat/stream/:id?resume=true`: the `sync` frame's `resumeState.pendingAction` carries the same
  record; a pause that lands in the snapshot→subscribe gap is injected as an `on_pending_action` pending event
  (`packages/api/src/stream/GenerationJobManager.ts:1170-1189`).
- Render: tag the tool_call content parts matching `action_requests[].tool_call_id` with approval controls —
  the `approval` field on `ToolCall` (`types/agents.ts:94-98`) is a **client-side projection** the SPA stamps
  from the pendingAction (`client/src/utils/approval.ts`, applied in
  `client/src/hooks/SSE/useResumableSSE.ts:690-728`); the server does not stream it on the live path.

### 3.5 Timeout / abort

- No decision within the TTL → `requires_action → aborted` with error
  `"Approval expired before a decision was made"` (`ApprovalLifecycle.ts:114-128`,
  `GenerationJobManager.ts:47`); attached SSE clients get an `error` event (`GenerationJobManager.ts:1885`).
  A submit against an expired action drives the expiry immediately and returns 409 (`resume.js:467-482`).
- `POST /api/agents/chat/abort` while paused finalizes the job, stamps the pending ask question's args onto
  the persisted/emitted content so the question still renders (`agents/index.js:321-351`), and prunes the HITL
  checkpoint (`:341-351`). Abort response may carry `pendingSteers` (§5).

---

## 4. Tool-call rendering data

### 4.1 Streaming shape (inside `message` frames)

- `{ event: 'on_run_step', data: RunStep }` — `stepDetails: { type: 'tool_calls', tool_calls: [...] }` opens
  tool-call content parts at `data.index` (`types/agents.ts:195-207,283-293`).
- `{ event: 'on_run_step_delta', data: RunStepDeltaEvent }` — `{ id, delta: { type: 'tool_calls',
  tool_calls: ToolCallChunk[] } }`; each chunk `{ name?, args?, id?, index? }` where `args` are JSON
  **substrings concatenated per `index`** (merge rule documented at `types/agents.ts:115-175`). Delta may also
  carry `auth` + `expires_at` (MCP/action OAuth prompt) (`types/agents.ts:294-305`).
- `{ event: 'on_run_step_completed', data: ToolEndEvent }` — `{ id, index, tool_call }` with the final
  `ToolCall` including `output` (`types/agents.ts:101-108`).
- Final `ToolCall` fields (`types/agents.ts:69-99`): `type:'tool_call', name, args (string|object), id?,
  output?, inputValidationError?: true` (input failed schema validation — render as rejected-before-run),
  `auth?/expires_at?` (OAuth gate), `approval?` (client-stamped; §3.4).
- Aggregated/saved messages carry the same shape as `content[]` parts of `type: 'tool_call'`
  (`ToolCallContent`, `types/agents.ts:110-113`); `resumeState.aggregatedContent` uses it too.

### 4.2 GET /api/agents/tools/calls?conversationId=

Route `api/server/routes/agents/tools.js:20` → `getToolCallsByConvo` (`api/server/controllers/tools.js:244-252`).
Returns `IToolCallData[]` (`packages/data-schemas/src/methods/toolCall.ts:11-26`):

```ts
{ _id, conversationId, messageId, toolId, user, result?: unknown,
  attachments?: TAttachment[], blockIndex?: number, partIndex?: number, createdAt, updatedAt }
```

Hydrates persisted tool RESULTS on reload (join to messages by `messageId` + `partIndex`/`blockIndex`).
Empty array is the common case — most in-chat tool output lives in the message `content` itself.

### 4.3 GET /api/agents/tools

`getAvailableTools` (`api/server/routes/agents/tools.js:13`,
`api/server/controllers/PluginController.js:46-104`) → `TPlugin[]` (name, pluginKey, description, icon,
authConfig, authenticated…) for builtin tools + toolkits. MCP tools are NOT here — they're on
`/api/mcp/tools` (deliberately decoupled, `routes/mcp.js:92-95`).

### 4.4 GET /api/agents/tools/:toolId/auth

`api/server/controllers/tools.js:37-91`:
- `web_search` → `{ authenticated: boolean, authTypes: [category, authType][] }` (per-category key check
  against `appConfig.webSearch`).
- `execute_code` → always `{ authenticated: true, message: 'system_defined' }` (sandbox auth is server-side).
- Any other toolId not in `directCallableTools` → 404. Do not use this route for arbitrary tools.
- (`POST /api/agents/tools/:toolId/call` exists for direct execution, rate-limited — `tools.js:37`.)

---

## 5. Steering

### 5.1 POST /api/agents/chat/steer

Route `api/server/routes/agents/index.js:441-448` (config + message rate limiters + PII filter + moderation),
controller thin-wraps `handleSteerRequest` (`api/server/controllers/agents/steer.js:78-90`,
`packages/api/src/agents/steering/request.ts:149-260`).

Body: `{ conversationId, text, files?: Partial<TFile>[] }` — `text` ≤ 16 000 chars (env `STEER_MAX_LENGTH`,
`request.ts:13-18`), ≤ 10 files (`:11`), file refs must resolve to the caller's own uploaded files
(`:107-129`).

Responses (serialize verbatim; degradation codes at `request.ts:139-148`):

| Status | Body | Meaning / CLI behavior |
|---|---|---|
| 202 | `{ status:'queued', steerId, position, conversationId }` | queued; render a pending chip |
| 400 | `{ code: 'INVALID_CONVERSATION' \| 'EMPTY_TEXT' \| 'TOO_MANY_FILES' \| 'INVALID_FILES' }` | fix input |
| 403 | `{ code: 'UNAUTHORIZED' \| 'FORBIDDEN' }` | not your job / agent access revoked |
| 404 | `{ code: 'NO_ACTIVE_RUN' }` | run ended — send as a normal message |
| 409 | `{ code: 'RUN_PAUSED' }` | job is `requires_action` (HITL) — queue client-side |
| 413 | `{ code: 'STEER_TOO_LONG', maxLength }` | truncate/split |
| 429 | `{ code: 'STEER_QUEUE_FULL' }` | too many undrained steers |
| 501 | `{ code: 'STEER_UNSUPPORTED' }` | SDK can't inject — queue client-side |

**Can you steer any active streamId?** Yes — `streamId === conversationId`; steering targets the live job for
that conversation regardless of which client started it, subject to job ownership (userId/tenant from job
metadata) and re-checked agent role/ACL gates (`steer.js:27-67`, `request.ts:178-206`). Only `running` jobs
accept steers; paused → 409.

### 5.2 POST /api/agents/chat/steer/cancel

`{ conversationId, steerId }` → `200 { removed: boolean }`; `removed:false` is not an error (race lost —
steer already injected or the run ended; defer to stream events). 400
`INVALID_CONVERSATION`/`INVALID_STEER_ID`; 403 wrong owner (`request.ts:272-299`,
`agents/index.js:456-461`).

### 5.3 on_steer_applied + recovery

- Injection happens at the next tool-batch boundary (SDK `PostToolBatch` hook drains the queue FIFO,
  `packages/api/src/agents/steering/runtime.ts:85-127`), each steer becoming its own user message in graph
  state.
- Live event (inside `message` frame): `{ event: 'on_steer_applied', data: TSteerAppliedEvent }` —
  `{ steerId, index, part: { type:'steer', steer: '<text>', steerId, createdAt, files? }, responseMessageId,
  conversationId }` (`TSteerAppliedEvent`, `packages/data-provider/src/types/runs.ts:89-103`; emitter
  `api/server/controllers/agents/client.js:275-300`). The `steer` part also lands in the assistant message's
  `content[]` at `index` (persisted; `ContentTypes.STEER = 'steer'`, `runs.ts:15`).
- Recovery of not-yet-injected steers (`TPendingSteer = { steerId, text, createdAt?, files? }`, `runs.ts:82-87`):
  - `final` frame: `pendingSteers?` (normal end and resume-finalize, `resume.js:352-392`).
  - abort response: `{ success, aborted, pendingSteers? }` (`agents/index.js:411-417`).
  - reattach: `resumeState.pendingSteers` (`types/agents.ts:262-267`) + gap re-check
    (`GenerationJobManager.ts:1191-1210`).
  - after the job is gone: `GET /api/agents/chat/status/:conversationId` → `unrecoveredSteers?` —
    claim-on-read, returned once (`agents/index.js:198-244`).
  Restore these as queued chips / re-send as normal messages.
- During a HITL pause, queued steers stay in the store and drain when the resumed run hits its first tool
  boundary (`client.js:1501-1507`).

---

## 6. DRIFT vs plans/cli.md §9.3 (2026-07-21 audit)

1. **`scope: 'once'|'session'|'always'` is wire-accepted but NOT implemented.** `toSdkDecision` ignores it
   (`hitl/resume.ts:33-50`); the type doc marks session/always persistence as "Slice B+"
   (`types/agents.ts:439-444`). cli.md presented it as part of the working resume body — don't build
   "always allow" UX expecting server persistence; emulate client-side if needed.
2. **Resume body can be minimal on current HEAD.** The server now replays `resumeContext` (endpoint, agent_id,
   model, spec, promptPrefix, ephemeralAgent, model_parameters, …) onto the request before all guards
   (`chat.js:44-74`) — cli.md predates this and said the client must faithfully re-send the config. Echoing the
   fields (web-client behavior) remains the safe default for pre-feature paused jobs.
3. **`allowed_decisions` default excludes `respond`** — `['approve','reject','edit']` (`policy.ts:13`). cli.md
   listed all four as the normal set.
4. **MCP OAuth is friendlier to CLIs than cli.md implied**: the callback accepts an active PENDING flow (< 10
   min, `MCP_OAUTH_HANDLING_TIMEOUT`) when neither CSRF nor session cookie is present (`mcp.js:300-327`), and
   `flowId` is deterministic `userId:serverName` (`handler.ts:1119-1125`). The browser bounce is still
   required; cookie juggling is not.
5. **`/api/mcp/tools` `authenticated` flag is config-derived, not value-checked** — false just means
   `customUserVars` exist (`controllers/mcp.js:160-171`); pair with `auth-values` for real state.
6. **`GET /api/agents/tools/:toolId/auth` only answers for `web_search` + directly-callable tools**
   (`execute_code`); other ids 404 (`tools.js:65-91`). cli.md's phrasing suggested a general tool-auth route.
7. **Steering**: cli.md only noted the routes exist. Full contract now specified (§5), including the
   `RUN_PAUSED`/`STEER_UNSUPPORTED` degradation codes, `on_steer_applied`, and the four pendingSteers recovery
   channels. Steer POSTs are PII-filtered/moderated and message-rate-limited like normal sends
   (`agents/index.js:424-448`).
8. **New `TEphemeralAgent` fields** since the audit: `skills`, `ask_user_question`, `run_in_background`
   (`types.ts:104-120`).
9. **Gated toggles fail silently** (tool dropped, no error) — cli.md said "the server enforces it anyway",
   which is true but the *silence* matters for UX: verify capability + role permission before offering a
   toggle, because the server won't tell you it ignored one.
10. **Per-server connection-status route flattens its shape** (`connectionStatus` = state string, not object;
    `mcp.js:826-831`) — differs from the all-servers route; cli.md didn't cover the per-server variant.
