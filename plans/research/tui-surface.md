# M2 TUI Surface — verified against branch `librecode` HEAD (12f6ea959, 2026-07-22)

Companion to `plans/research/contract.md` (M0 chat/SSE core, still accurate at this HEAD). This document covers everything the M2 chat-TUI agent needs *beyond* that contract: selection policy, per-endpoint settings, regenerate/edit/continue, presets, user keys, the agents picker, titles, usage telemetry, and temporary chat. Every claim read from source at this HEAD; citations are `file:line`. Divergences from `plans/cli.md` (§9.1/§9.4–9.5, drafted 2026-07-21) are collected in **§10 DRIFT**.

---

## 1. Selection policy

### 1.1 `interface.*` flags relevant to M2

Schema `interfaceSchema` — `packages/data-provider/src/config.ts:1290-1454` (type `TInterfaceConfig` `:1456`; arrives on `TStartupConfig.interface`, `config.ts:1497`). Flags the TUI must honor, with server defaults (`:1393-1454`):

| Flag | Line | Default | M2 use |
|---|---|---|---|
| `modelSelect` | `:1301` | `true` | Gate the endpoint/model picker. Also feeds spec-default logic (§1.3). |
| `parameters` | `:1302` | `true` | Gate the `/settings` parameter editor. |
| `presets` | `:1306` | `true` | Gate `/preset`. |
| `agents` | `:1318-1328` | `{use:true, create:true, share:false, public:false}` | `boolean` **or** object — gate `/agent` on `use`. |
| `temporaryChat` | `:1329` | `true` | Gate `/temp`. |
| `temporaryChatRetention` | `:1330` | unset (1–8760 h) | Display only; server computes expiry (§9). |
| `retentionMode` | `:1332` | `'temporary'` | `'all'` = every convo gets an `expiredAt` (§9). |
| `runCode` / `webSearch` / `fileSearch` / `memories` / `bookmarks` / `prompts` | `:1334-1335, :1356, :1305, :1304, :1307` | true | M3+ toggles; listed for completeness. |
| `contextUsage` | `:1336` | `true` | Gate the context gauge. |
| `contextCost` | `:1337` | `false` | Gate cost display; when **off the server never sends `cost`** on `on_token_usage` (§8). |
| `currency` | `:1338-1343` | unset | `{code, rate}` for converting USD cost display. |
| `marketplace` | `:1351-1355` | `{use:false}` | Marketplace browsing UI only; the plain agents picker works regardless. |

`GET /api/config` (authed) returns `interface: appConfig.interfaceConfig` plus `modelSpecs` and `titleGenerationTiming: 'immediate'|'final'` — `api/server/routes/config.js:254-266`; `TStartupConfig` fields `config.ts:1494-1538` (`modelSpecs` `:1529`, `titleGenerationTiming` `:1538`).

### 1.2 modelSpecs semantics

Config schema `specsConfigSchema` — `packages/data-provider/src/models.ts:106-111`:

```ts
{ enforce: boolean (default false), prioritize: boolean (default true),
  list: TModelSpec[] (default []), addedEndpoints?: (string|EModelEndpoint)[] }
```

`TModelSpec` — `models.ts:13-68`: `name`, `label`, `preset: TModelSpecPreset`, `order?`, `default?` (`:18`), `softDefault?` (`:19`), `description?`, grouping/icon fields, `showInMenu?` (`:47`), plus **ephemeral-tool toggles**: `webSearch?`, `fileSearch?`, `executeCode?`, `memory?`, `askUserQuestion?`, `runInBackground?`, `artifacts?: string|boolean`, `mcpServers?: string[]`, `skills?`, `subagents?` (`:52-67`).

What the client actually receives on `/api/config` is filtered+sanitized (`config.js:266`):
- `excludeHiddenModelSpecs` drops `showInMenu: false` specs (still usable server-side by name) — `packages/api/src/modelSpecs/index.ts:195-206`.
- `sanitizeModelSpecs` strips `skills`, `subagents.agent_ids`, and the **private preset fields** `promptPrefix, instructions, additional_instructions, system, context, examples` — `index.ts:208-250`, list at `:13-27`. The TUI never sees these; the **server re-applies them from config at request time** (§1.5), so the TUI must not try to reconstruct them.

`TModelSpecPreset` = `tPresetSchema` minus system/DB fields (`conversationId, presetId, title, defaultPreset, order, spec, …`) — `packages/data-provider/src/schemas.ts:1174-1193`.

Semantics:
- **`enforce: true`** → offer *only* the spec list; the server hard-rejects chat POSTs without a valid, endpoint-matching `spec` (§1.5).
- **`prioritize: true`** (default) → specs are the preferred/default selection but raw endpoint/model picking stays allowed.
- **`addedEndpoints`** → when specs are prioritized/enforced, these endpoints are *also* shown in the selector alongside the spec list (used by `hasEphemeralModelOptions`, §1.3).

### 1.3 How the SPA picks the default model spec (reimplement in Node)

`getDefaultModelSpec(startupConfig, endpointsConfig)` — `client/src/utils/endpoints.ts:359-410`. Returns `{default?} | {last?} | {softDefault?} | undefined`:

1. No `modelSpecs.list` → `undefined`.
2. A spec with `default: true` → `{ default: thatSpec }` (hard admin default, always wins).
3. Read last setup: `localStorage[LAST_CONVO_SETUP_0]` parsed as `Pick<TConversation,'endpoint'|'model'|'spec'|'agent_id'|'assistant_id'>` (`:140-161`). *TUI analog: the profile's persisted last-used setup.*
4. `lastSpec` = list entry matching `lastSetup.spec`. If found and it is **not** the softDefault spec → `{ last: lastSpec }`.
5. If a `softDefault: true` spec exists:
   - `lastSpec === softDefault` → `{ softDefault }` (re-armed).
   - else if `hasModelSelection(lastSetup)` (`:163-175` — any non-empty `spec|agent_id|assistant_id|model|endpoint`) **and** `hasEphemeralModelOptions(...)` (`:182-213` — `modelSelect` on, `addedEndpoints` empty-or-contains-a-non-agents/assistants endpoint, and at least one such endpoint non-null in `endpointsConfig`) → `undefined` (the user's own selection wins).
   - else → `{ softDefault }`.
6. `prioritize === true` **or** `interface.modelSelect !== true` → `{ default: list[0] }` (legacy first-spec fallback).
7. Otherwise `undefined`.

Then in `useNewConvo.newConversation` — `client/src/hooks/useNewConvo.ts:325-337`:

```ts
defaultModelSpec = result?.default ?? result?.last ?? result?.softDefault;
shouldApplyModelSpec =
  result?.softDefault != null
    ? !hasModelSelection(_template)
    : modelSpecs?.prioritize === true
      || (interface?.modelSelect ?? true) !== true
      || (result?.last != null && templateHasNoKeysExceptChatProjectId);
if (!preset && startupConfig && shouldApplyModelSpec && defaultModelSpec)
  preset = getModelSpecPreset(defaultModelSpec);
```

### 1.4 Spec → payload

`getModelSpecPreset(spec)` — `endpoints.ts:412-421`:

```ts
{ ...modelSpec.preset, spec: modelSpec.name, iconURL: getModelSpecIconURL(modelSpec) }
```

That preset flows through the new-convo builder (§1.6), so the resulting conversation carries `spec` + all preset fields (`endpoint`, `model`, params). At send time `parseCompactConvo` keeps `spec` (every compact schema picks it, §2) → the flat chat POST body carries `spec: '<name>'` plus the preset-derived fields.

**Ephemeral tools from the spec**: `applyModelSpecEphemeralAgent` — `endpoints.ts:286-345` — builds the per-conversation `TEphemeralAgent` from the spec toggles:

```ts
{ mcp: spec.mcpServers ?? [], web_search: !!spec.webSearch, file_search: !!spec.fileSearch,
  execute_code: !!spec.executeCode, memory: !!spec.memory,
  artifacts: spec.artifacts === true ? 'default' : spec.artifacts || '' }
```

and that object is submitted as `ephemeralAgent` on the chat payload (`createPayload.ts:52`). The TUI should mirror this when a spec is active (`TEphemeralAgent` shape: `packages/data-provider/src/types.ts:104-120`).

### 1.5 Server-side spec resolution (why the TUI can stay thin)

`buildEndpointOption` middleware (on every chat POST) — `api/server/middleware/buildEndpointOption.js:28-157`:
- Runs `parseCompactConvo(endpoint, endpointType, req.body)` itself (`:43-49`) — unknown body fields are stripped server-side.
- **`enforce` path** (`:59-100`): missing `spec` → error `'No model spec selected'`; unknown name → `'Invalid model spec'`; spec's preset endpoint ≠ request endpoint → `'Model spec mismatch'` (`isModelSpecEndpointMatch`). Then `applyModelSpecPreset(..., includePresetDefaults: true)` overwrites the parsed body from the server-side (unsanitized) spec preset — private fields included.
- **Non-enforce with `spec` present** (`:101-121`): same validation + preset application (without `includePresetDefaults`).
- Result becomes `req.body.endpointOption` via the per-endpoint builder (`:132-140`). For agents routes the builder is `agents.buildOptions` (§6.3).

So under `enforce`, the minimal correct TUI payload is *"the spec's preset fields + `spec: name`"*, and even a payload carrying only `{ spec, endpoint, model }` works — the server re-applies the preset. Errors come back as the standard error shape from `handleError`.

### 1.6 New-conversation default order (full algorithm, Node reimplementation)

From `useNewConvo` (`useNewConvo.ts:284-397` → `switchToConversation` `:80-282`) + helpers. Given `startupConfig`, `endpointsConfig`, `modelsConfig` and the profile's persisted `lastConversationSetup` / `lastSelectedModel` (localStorage analogs):

1. **Spec pass** (§1.3/§1.4). If a spec preset applies, it becomes `activePreset`.
2. **Default preset pass**: if the user has a saved preset with `defaultPreset: true` and no spec preset applied, it is used as `activePreset` and `disableParams` is set (`useNewConvo.ts:99-116`; see §4).
3. **Endpoint** — `getDefaultEndpoint({ convoSetup: activePreset ?? conversation, endpointsConfig })`, `client/src/utils/getDefaultEndpoint.ts:54-63`:
   1. `convoSetup.endpoint` if that key is non-null in `endpointsConfig`;
   2. else `lastConversationSetup.endpoint` if non-null in config (`:28-47`);
   3. else the first endpoint from `mapEndpoints(endpointsConfig)` — non-null entries sorted ascending by `.order` (`client/src/utils/endpoints.ts:85-90`).
   4. SPA-only extra: if that resolves to `agents` but the user lacks the AGENTS/USE permission (and it isn't an existing agent convo), fall to the first non-agents non-null endpoint (`useNewConvo.ts:123-156`).
4. **Model + params** — `buildDefaultConvo` (`client/src/utils/buildDefaultConvo.ts:12-88`):
   - `model = lastConversationSetup.model ?? lastSelectedModel[endpoint] ?? ''`;
   - `possibleModels = model ∈ models[endpoint] ? [model, ...models[endpoint]] : models[endpoint]`;
   - `convo = parseConvo({ endpoint, endpointType, conversation: activePreset, possibleValues: { models: possibleModels }, defaultParamsEndpoint })` — the endpoint schema fills/validates params and sets `convo.model` to the first defined entry of `possibleModels` (`parsers.ts:170-200`);
   - `endpointType` from `endpointsConfig[endpoint].type` (custom endpoints); `defaultParamsEndpoint` from `endpointsConfig[endpoint].customParams.defaultParamsEndpoint` (`getDefaultParamsEndpoint`, `config.ts:2929-2937`);
   - agents fixups: keep `agent_id` from the preset when the stored one is empty/ephemeral (`:71-80`); **clear `model` when a non-ephemeral `agent_id` is set on the agents endpoint** (`clearModelForNonEphemeralAgent`, `endpoints.ts:21-35`) — agents use their configured model.

Net priority, as the plan stated: **hard default spec → last/soft-default spec → last-used setup (profile state) → first available endpoint → last-used model for it → `models[endpoint][0]`**.

---

## 2. Per-endpoint payload settings (`/settings` surface)

`parseCompactConvo` — `packages/data-provider/src/parsers.ts:335-378`; schema table `compactEndpointSchemas` `:322-333` (full-parse variant `endpointSchemas` `:40-51`, used by `buildDefaultConvo`). All schemas are pure zod picks off `tConversationSchema` with `removeNullishValues` transforms and `.catch(() => ({}))` — **plain-Node safe** (parsers.ts imports only zod/schemas/bedrock/azure helpers; no DOM). A parse failure yields `{}`, not a throw (only an unknown endpoint throws, `:348-364`). `iconURL` is stripped from input before parsing (`:366-370`).

Mapping (`:322-333`): `openAI`/`azureOpenAI`/`custom` → `openAISchema`; `openrouter` → `openRouterSchema`; `google` → `compactGoogleSchema`; `anthropic` → `anthropicSchema`; `bedrock` → `bedrockInputSchema`; `agents` → `compactAgentsSchema`; assistants → `compactAssistantSchema`. A custom endpoint whose `customParams.defaultParamsEndpoint` names another schema uses that override (`getFallbackEndpointSchema`, `:56-69`).

Fields to expose per endpoint (the compact/base schema picks):

- **openAI / azureOpenAI / custom** (`openAIBaseSchema`, `schemas.ts:1410-1438`): `model`, `modelLabel`, `promptPrefix`, `temperature`, `top_p`, `presence_penalty`, `frequency_penalty`, `resendFiles`, `imageDetail`, `stop[]`, `maxContextTokens`, `max_tokens`, `reasoning_effort`, `reasoning_summary`, `reasoning_mode`, `reasoning_context`, `verbosity`, `useResponsesApi`, `web_search`, `disableStreaming`, `fileTokenLimit`, `artifacts`, `spec`, `greeting` (+deprecated `chatGptLabel`). OpenRouter adds `promptCache`, `promptCacheTtl` (`:1444-1447`).
- **anthropic** (`anthropicBaseSchema`, `schemas.ts:1469-1498`): `model`, `modelLabel`, `promptPrefix`, `temperature`, `maxOutputTokens`, `topP`, `topK`, `resendFiles`, `promptCache`, `promptCacheTtl`, `thinking`, `thinkingBudget`, `effort`, `thinkingDisplay`, `artifacts`, `spec`, `maxContextTokens`, `web_search`, `fileTokenLimit`, `stop[]`, `stream`.
- **google** (`googleBaseSchema`, `schemas.ts:1230-1255`; compact variant drops values equal to defaults `:1449-1467`): `model`, `modelLabel`, `promptPrefix`, `examples`, `temperature`, `maxOutputTokens`, `topP`, `topK`, `thinking`, `thinkingBudget`, `thinkingLevel`, `web_search`, `url_context`, `fileTokenLimit`, `artifacts`, `spec`, `maxContextTokens`.
- **bedrock** (`bedrockInputSchema`, `packages/data-provider/src/bedrock.ts:293-351`): `modelLabel`, `promptPrefix`, `resendFiles`, `maxOutputTokens`, `maxContextTokens`, `artifacts`, `region`, `system`, `model`, `maxTokens`, `temperature`, `topP`, `stop[]`, `thinking`, `thinkingBudget`, `effort`, `thinkingDisplay`, `reasoning_effort`, `promptCache`, `promptCacheTtl`, `topK`, `spec`.
- **agents** (`compactAgentsBaseSchema`, `schemas.ts:1512-1525`): `spec`, `agent_id`, `instructions`, `additional_instructions`, `greeting`, `chatProjectId` — **no model/params**: `model` is deliberately commented out of the compact pick (`:1515`); a saved agent's model/params come from the agent itself. (The *full* `agentsSchema` `:1356-1408` with temperature etc. exists only for parsing stored conversations.) Ephemeral-agent chats (`agent_id: 'ephemeral'`, `Constants.EPHEMERAL_AGENT_ID`, `config.ts:2736`) run on the *provider* endpoints and use those schemas, so model params apply there.

The chat POST body is **flat**: `payload = { ...userMessage, ...endpointOption(=parsed convo + endpoint/key/etc.), ...flags }` (`createPayload.ts:42-55`); the server ignores any client `endpointOption` and rebuilds its own from the flat body (§1.5).

---

## 3. Regenerate / edit / continue (flag variants of the chat POST)

Builder: `ask()` in `client/src/hooks/Chat/useChatFunctions.ts:261-649`; POST assembly `createPayload` (`packages/data-provider/src/createPayload.ts:14-58`) + `removeNullishValues`, sent by `startGeneration` (`client/src/hooks/SSE/useResumableSSE.ts:1510-1600`, `request.post(url, payload)` `:1530`).

**The resubmit shape does NOT differ under the streamId flow.** All four variants go through the exact same `POST /api/agents/chat/:endpoint` returning `{streamId, conversationId, status:'started'}`; the flags ride the flat body. The POST retries transient network errors (3×, exp backoff ≤8 s) and `503 {code:'SERVER_NOT_READY'}` honoring `Retry-After` (`useResumableSSE.ts:1524-1576`).

Body fields involved (all top-level after the `createPayload` spread; nullish stripped):

| Field | Source |
|---|---|
| `text` | the user message text (for regenerate: the *original* user message's text) |
| `parentMessageId` | user message's parent |
| `overrideParentMessageId` | set on `userMessage` in the submission: `isRegenerate ? <userMessage.messageId> : null` (`useChatFunctions.ts:625`) |
| `responseMessageId` | from `userMessage.responseMessageId`: `editedMessageId ?? (isRegenerate ? '<targetResponseId>_' : null)` (`:521-530`; `getPreliminaryRegenerateResponseMessageId` `:98-106` appends `_`) |
| `isRegenerate` / `isContinued` / `editedContent` | submission flags; `createPayload` sends `isContinued: !!(isEdited && isContinued)` (`createPayload.ts:51`) — **`isEdited` itself is never sent**; the server derives it |
| `files` | on regenerate/resubmit, the original user message's `files` are re-sent (`:491-505`) |
| `manualSkills` / `quotes` | carried forward on regenerate from the original user message (`:337-364`, `:674-677`) |

### 3.1 Regenerate

Trigger: `regenerate({messageId,...})` — `useChatFunctions.ts:651-685`. **Which message to regenerate from**: if the clicked message `isCreatedByUser`, its own `messageId` is the regen parent; otherwise the clicked assistant message's `parentMessageId` is (and the clicked message becomes `targetResponseMessageId`). The parent user message is looked up and re-`ask`ed with `{ isRegenerate: true }`.

Wire result: `text` = original user text, `parentMessageId` = user msg's parent, `overrideParentMessageId` = user msg's id, `responseMessageId` = `'<targetAssistantId>_'`, `isRegenerate: true`, `isContinued: false`, no `editedContent`. Target response selection: `getRegenerateTargetResponseMessage` (`:108-141`) — explicit target → latestMessage if it's an assistant child of that user msg → last assistant child in array order.

Server interpretation (`api/server/controllers/agents/request.js:191-201` destructure; `messageOptions` `:520-542` with `isEdited: !!editedContent` `:531` → `BaseClient.setMessageOptions`, `api/app/clients/BaseClient.js:324-368`): `userMessageId = overrideParentMessageId` (`:338-339`) so the user message keeps its id (its row is upserted, same id — no duplicate); `head = parentMessageId`; `responseMessageId` ends with `_` + `isRegenerate` → replaced with a fresh UUID (`:351-353`), so **each regenerate creates a new sibling assistant message** under the same user message. Response's `parentMessageId = userMessage.messageId` (`:601`).

### 3.2 Edit

Two client flows:
- **Edit user message ("Save & Submit")** — `EditMessage.tsx:54-75`: a *fresh* `ask({ text: editedText, parentMessageId, conversationId })` with `overrideFiles`/`overrideManualSkills`/`overrideQuotes` carried from the original. No special flags — it creates a **new sibling user message** (new uuid) under the same parent. This is how the TUI's `/edit` (edit-my-message) should work.
- **Edit assistant content part** — `EditTextPart.tsx:62-94`: `ask({ ...parentUserMessage }, { editedContent: { index, type: 'text'|'think', text|think: newText }, editedMessageId: <assistantMessageId>, isRegenerate: true, isEdited: true })`.

Wire result (assistant edit): `responseMessageId` = `editedMessageId` (the real assistant uuid, no `_`), `isRegenerate: true`, `editedContent: {index, type, text|think}` (`TEditedContent`, `types.ts:144-154`), `isContinued: false`.

Server: `isEdited = !!editedContent` → `head = responseMessageId` (the edited assistant message), `loadHistory` walks up **from and including** that message (`BaseClient.js:341-342`, walk `:1069-1137`); `isEdited && !isContinued` → new `responseMessageId` uuid and the loaded assistant message is **re-keyed in memory to the new id** (`:345-349`), the edited content part is spliced in (`:578-591`), the user message is *not* re-saved (`:623`), and the model continues from the edited content — producing a new assistant sibling with the edited part. Response `parentMessageId = head`'s parent chain via `:601` (`isEdited → head`).

### 3.3 Continue

Trigger: `continueGeneration` — `client/src/hooks/Chat/useChatHelpers.ts:139-159`: finds the latest assistant message's parent user message and calls `ask({ ...parentMessage }, { isContinued: true, isRegenerate: true, isEdited: true })`.

Wire result: `isContinued: true` (survives `createPayload.ts:51` because `isEdited` is set in the submission), `isRegenerate: true`, **no `editedContent`**, `responseMessageId = '<latestAssistantId>_'` (underscore appended by the same preliminary-id path as regenerate).

Server: `isEdited: !!editedContent` is **false** (no editedContent!) — so despite the client's `isEdited: true` submission flag, the server treats continue as `{isRegenerate, isContinued}` with `head = parentMessageId` and a fresh response uuid (underscore re-key, `BaseClient.js:351-353`). ⚠️ **RISK — see §10.4**: this differs from cli.md's description ("reuse the assistant messageId") and from the historical upstream flow (where `isEdited` rode the request); whether the continued response actually extends the previous partial content must be **verified live in M2** before wiring `/continue`. The recommendation: implement `/retry` (regenerate) and `/edit` first; treat `/continue` as needing a live probe (send one, inspect whether the new response message continues or restarts).

Threading note (all three): the server still rejects unpersisted `parentMessageId`s (`request.js:205-214`) and preliminary-`_` parents; the client refuses to append to a pending assistant message (`hasPendingAssistantParent`, `useChatFunctions.ts:74-80, 317-323`).

---

## 4. Presets

Routes — `api/server/routes/presets.js` (router-wide `requireJwtAuth` `:8`):
- `GET /api/presets` → `TPreset[]` (`:10-13`).
- `POST /api/presets` body = a `TPreset` (server fills `presetId = crypto.randomUUID()` if absent) → `201` saved preset (`:15-27`).
- `POST /api/presets/delete` body `{ presetId }` (or `{}` = delete all) → `201` delete-count (`:29-46`).

Data-service: `getPresets`/`createPreset`/`updatePreset` (same POST `/api/presets`)/`deletePreset` — `packages/data-provider/src/data-service.ts:128-141`.

`TPreset` shape — `tPresetSchema`, `packages/data-provider/src/schemas.ts:1040-1057`: the full `tConversationSchema` (all §2 fields) minus `conversationId/chatProjectId/createdAt/updatedAt/title` re-merged with `{ conversationId?: string|null, presetId?: string|null, title?: string|null, defaultPreset?: boolean, order?: number, endpoint: string|null }`.

**Applying a preset to a new convo** (SPA reference, `client/src/hooks/Conversations/usePresets.ts:165-228`):
1. `newPreset.spec = null; newPreset.iconURL ??= null; newPreset.modelLabel ??= null` (`:198-200`) — a preset always clears any active model-spec.
2. `getConvoSwitchLogic` (`client/src/utils/endpoints.ts:216-271`) decides modular in-place switching for the web UI; **for the TUI**, the only path that matters is: `newConversation({ preset: newPreset })` (`:227`) → §1.6 with `activePreset = preset` — i.e. endpoint from `preset.endpoint`, then `buildDefaultConvo` parses `preset` through the endpoint schema, model falls back through `preset.model → models[endpoint][0]`.
3. `defaultPreset: true` presets are auto-applied to every new convo of the matching endpoint and set `disableParams` (`useNewConvo.ts:99-116, 217-219`) — a display hint only (`conversation.disableParams`), nothing extra on the wire.
4. Saving current settings as a preset = `POST /api/presets` with the current conversation's §2 fields + optional `title`.

Gate on `interface.presets`.

---

## 5. User-provided keys

Routes — `api/server/routes/keys.js` (all `requireJwtAuth`):
- `GET /api/keys?name=<endpoint>` → `{ expiresAt: Date | 'never' | null }` — `null` = **no key stored**, `'never'` = stored without expiry, ISO date = stored with expiry (`keys.js:34-38`; impl `packages/data-schemas/src/methods/key.ts:90-104`; client type `TCheckUserKeyResponse`, `types.ts:609-611`).
- `PUT /api/keys` body `{ name, value, expiresAt }` → `201` empty (`keys.js:7-14`). `expiresAt: ''` (falsy) = never expires; the SPA sends `new Date(ms).toISOString()` or `''` (`client/src/hooks/Input/useUserKey.ts:39-49`). The value is encrypted at rest (`key.ts:106-114`).
- `DELETE /api/keys/:name` → `204`; `DELETE /api/keys?all=true` → `204` (`keys.js:16-32`).

Data-service: `userKeyQuery(name)` / `updateUserKey` — `data-service.ts:105-111, 172-173`; URLs `api-endpoints.ts:97-105`.

**Which endpoints need a key**: `TConfig.userProvide === true` on `GET /api/endpoints` (`types.ts:463`; also `userProvideURL` for custom base-URL entry `:464`, bedrock's `userProvideAccessKeyId/SecretAccessKey/SessionToken` `:465-467`). **Azure quirk**: keys for azure-configured endpoints are stored under the name `azureOpenAI` regardless of endpoint display name (`useUserKey.ts:10-16`).

**Expiry rides the chat payload**: the client puts the key's *expiry string* (never the secret) on `endpointOption.key` — `getExpiry()` returns `expiresAt || 'never'` — for all non-agents endpoints; for `agents` it sends a synthetic `key = now + 1h` ISO string (`useChatFunctions.ts:456-462`). Server-side, initialize checks `expiresAt = req.body.key` when present (`packages/api/src/endpoints/custom/initialize.ts:205-213`; `checkUserKeyExpiry` throws `{type:'expired_user_key'}` when past, `packages/api/src/utils/key.ts:129-140`) and loads the real secret from the DB (`getUserKeyValues`); missing key → error `{type:'no_user_key'}` (`initialize.ts:215-230`), surfaced on the stream as an `error` event.

TUI flow: on selecting a `userProvide` endpoint → `GET /api/keys?name=…`; `expiresAt === null` or past-date → prompt → `PUT /api/keys`; send `key: <expiresAt||'never'>` on every chat POST for that endpoint. Keys are server-stored → shared with the web UI.

---

## 6. Agents picker

### 6.1 List

`GET /api/agents` — route `api/server/routes/agents/v1.js:173` (router-wide `requireJwtAuth` `:24` + AGENTS/USE permission check). Handler `getListAgentsHandler` — `api/server/controllers/agents/v1.js:998-1130`.

Query params (`:1001-1010`): `category?`, `search?` (name/description regex, case-insensitive), `limit` (default **100**), `cursor?`, `promoted?` (`'1'`/`'0'`), `requiredPermission?` (permission-bit number, default `1` = VIEW; the SPA's builder list uses EDIT). Client param type `AgentListParams` — `packages/data-provider/src/types/assistants.ts:376-383`.

Response `AgentListResponse` — `assistants.ts:385-392`: `{ object, data: Agent[], first_id, last_id, has_more, after? }`. Paginate by passing `after` back as `cursor` (SPA: `getNextPageParam: lastPage?.after`, `client/src/data-provider/Agents/queries.ts:199-208`).

Minimal picker fields off `Agent` (`assistants.ts:269-315`): `id`, `name`, `description`, `avatar` (`AgentAvatar | null`), `category?`, `isPublic?`, `authorName?`, plus `provider`/`model` for the status line. `GET /api/agents/:id` returns the full (safe) agent (`v1.js:58-66`); `GET /api/agents/categories` for category tabs (`v1.js:42`).

### 6.2 Gates

Endpoint offerable iff `endpointsConfig.agents` non-null; `interface.agents.use` (or boolean) gates the picker; `interface.marketplace.use` only changes the web UI's browsing surface — irrelevant to a TUI SelectList.

### 6.3 Sending with `agent_id` under the two-phase flow

Nothing structurally special: `POST /api/agents/chat/agents` with flat body `{ text, conversationId, parentMessageId, endpoint: 'agents', agent_id: '<id>', spec?, instructions?, … }` → `{streamId, conversationId, status:'started'}` → stream GET, exactly per contract.md §4. Notes:
- Send **no `model`** for a saved agent (compact schema drops it anyway, §2; the SPA clears it, `endpoints.ts:21-35`).
- `key` is the synthetic `now+1h` ISO string (§5).
- Server: `agents.buildOptions` splits the parsed body into `{spec, iconURL, agent_id, chatProjectId}` + `model_parameters` and kicks off the agent load (`api/server/services/Endpoints/agents/build.js:9-36`); on non-agents endpoints the same builder runs with `agent_id = 'ephemeral'` (`:14`).
- The job persists `agent_id` (and `isTemporary`) in stream metadata so a HITL resume must occur on the same agent (`request.js:261-274`).
- `GET /api/agents/chat/status/:conversationId` / resume flows are agent-agnostic (contract.md §4.5).

---

## 7. Titles

- **SSE event** (primary): `{ event: 'title', data: { conversationId, title } }` emitted mid-stream — `request.js:440-463` (`emitTitleEvent` → `GenerationJobManager.emitChunk` `:452-458`). Fires only for turn 1 of a new, non-temporary conversation (`titleEligible = addTitle && parentMessageId === NO_PARENT && isNewConvo && !isTemporary`, `:438-439`). Default timing is `'immediate'` (parallel with the response, `:220`); the admin can set `'final'` — exposed as `startupConfig.titleGenerationTiming` (`config.js:262-265`, type `config.ts:1538`). A `title` also arrives on the `final` frame and, on reattach, as `resumeState.titleEvent` (client applies it at `useResumableSSE.ts:1078-1079`; live handler `:894`).
- **Polling fallback**: `GET /api/convos/gen_title/:conversationId` — `api/server/routes/convos.js:87-113`. The server itself blocks with backoff (500 ms→8 s, ~15.5 s total) waiting for the cached title, then `200 {title}` (cache entry consumed — **one successful read only**) or `404 {message}`. The SPA's fallback policy (`client/src/data-provider/SSE/queries.ts:141-155`): retry only on 404, max 3 retries, 5 s apart; if it still 404s while the job was active, grant one more full retry cycle after completion (`:178-200`).
- TUI recipe: render from the SSE `title` event; only if the stream ends without one (and the convo was new + non-temporary) fall back to a single `gen_title` call with up to 3×5 s retries on 404.

---

## 8. Token/context telemetry (status line + context gauge)

Both arrive as `message` frames `{ event, data }` on the stream (contract.md §4.3). Enums `UsageEvents` — `packages/data-provider/src/types/runs.ts:56-59`.

### 8.1 `on_token_usage` — `TTokenUsageEvent` (`runs.ts:162-183`)

```ts
{ input_tokens?, output_tokens?, total_tokens?: number,
  input_token_details?: { cache_creation?, cache_read?: number },
  model?, provider?: string,
  usage_type?: 'summarization'|'subagent'|'sequential',  // absent = primary call
  runId?: string, seq?: number,
  cost?: number }  // USD; present ONLY when interface.contextCost is enabled
```

Emitted once per completed model call from `ModelEndHandler` via `emitTokenUsage` — `api/server/controllers/agents/callbacks.js:364-394` (cost computed server-side with per-agent pricing `:366-381`; **client must sum `cost`, never derive it**). Subagent child-run usage is streamed with `usage_type:'subagent'` (`api/server/controllers/agents/client.js:1251-1305`).

Status-line recipe: accumulate `input/output` (and `cost` when present) across events; fold `usage_type` buckets into session totals but **not** into the context gauge. Helper `promptTokensFromUsage` (`runs.ts:195-205`) converts an event into the exact prompt size the model saw (provider-aware cache handling) — use it to reconcile the gauge. Per-response rollup shape persisted on `responseMessage.metadata.usage` is `TResponseUsage` (`runs.ts:152-159`).

### 8.2 `on_context_usage` — `TContextUsageEvent` (`runs.ts:124-143`)

Dispatched **before each model call** (post-pruning snapshot):

```ts
{ runId?, agentId?: string,
  breakdown: TTokenBudgetBreakdown,   // runs.ts:106-121
  contextBudget?: number,             // maxContextTokens minus output reserve
  effectiveInstructionTokens?, prePruneContextTokens?,
  remainingContextTokens?: number, calibrationRatio?: number }
```

`TTokenBudgetBreakdown` (`runs.ts:106-121`): `maxContextTokens, instructionTokens, systemMessageTokens, dynamicInstructionTokens, toolSchemaTokens, summaryTokens, toolCount, messageCount, messageTokens, availableForMessages` (+ optional `toolTokenCounts`, `deferredToolNames`).

Gauge recipe: render `remainingContextTokens / contextBudget` (fallback `breakdown.maxContextTokens`); when the matching `on_token_usage` for the same call arrives, correct the estimate with `reconcileContextUsage(snapshot, promptTokensFromUsage(usage))` (`runs.ts:217-234`) — this fixes calibration overshoot from provider-injected content. On reattach, `resumeState.contextUsage` carries the last snapshot (contract.md §4.3). Gate the gauge on `interface.contextUsage`, cost on `interface.contextCost` (§1.1).

The handler pair server-side: `GraphEvents.ON_CONTEXT_USAGE` handler registered at `callbacks.js:606-620`; `GenerationJobManager` tracks the latest of each for resume (`packages/api/src/stream/GenerationJobManager.ts:1376, 1440`).

---

## 9. Temporary chat

- **Wire**: `isTemporary: boolean` top-level on the chat POST (`createPayload.ts:47`; SPA sources it from a Recoil atom, `useChatFunctions.ts:212, 633`). Gate on `interface.temporaryChat` (default true).
- **Server effects**:
  - Messages/conversations are saved with `isTemporary: true` and `expiredAt = now + retention` — `packages/data-schemas/src/methods/message.ts:450-471` (`saveMessage`), `conversation.ts:441` (`saveConvo`). Retention hours: `interface.temporaryChatRetention` → `TEMP_CHAT_RETENTION_HOURS` env → default **720 h (30 days)**, clamped 1–8760 (`packages/data-schemas/src/utils/tempChatRetention.ts:7-77`).
  - `retentionMode: 'all'` (`config.ts:1285-1288, :1332`) stamps `expiredAt` on **every** save regardless of the flag — display-only concern for the TUI.
  - **Temporary conversations never appear in `GET /api/convos`**: the PG visibility predicate is `isTemporary = false AND (expiredAt IS NULL OR expiredAt > now())` — `packages/data-schemas/src/methods/conversation.ts:226-231`. So `/temp` sessions are resumable only within the live process (keep the conversationId in memory); by-id fetch still works until expiry.
  - **No title generation** for temporary chats (`request.js:439`) — don't wait for a `title` event or poll `gen_title`.
  - The flag is persisted on job metadata so a HITL resume keeps the turn non-persisted (`request.js:269-271`).
- Conversation rows carry `isTemporary` and `expiredAt` (schema `tConversationSchema`, `schemas.ts:1029-1031`) — the TUI can badge a resumed-by-id temp convo.

---

## 10. DRIFT vs `plans/cli.md` (and one risk)

1. **[interface flags grew]** cli.md §9.1's flag list is a subset. New/changed since: `agents`/`prompts`/`skills`/`sharedLinks`/`mcpServers` are now `boolean | {use,create,share,public}` objects (`config.ts:1307-1331`), plus new `contextUsage` (default **true**), `contextCost` (default **false**), `currency`, `marketplace.use` (default false), `retentionMode`, `defaultPinnedTools`, `remoteAgents` (`:1332-1391`). M2 must gate the gauge/cost on the two context flags.
2. **[modelSpecs richer than "default/soft-default"]** cli.md §9.1 cites `models.ts:106-113` (now `:106-111`) and describes payload `{...spec.preset, spec: spec.name}` — still right — but the default-resolution algorithm now has the full priority chain of §1.3 (hard default → last-used spec → soft default with yield-to-selection → first-spec fallback), `showInMenu` server-side filtering, and **sanitization**: clients never receive `promptPrefix/instructions/additional_instructions/system/context/examples` on spec presets; the server re-injects them per request (`buildEndpointOption.js:59-130`). `enforce` is now validated server-side with distinct errors (`No model spec selected` / `Invalid model spec` / `Model spec mismatch`) — the TUI cannot bypass it and doesn't need private fields to comply.
3. **[edit flags]** cli.md §9.4 says edit → "`isEdited:true` + `editedContent` + `editedMessageId`". Currently: `isEdited` is a client-submission flag that **never rides the wire** (createPayload sends only `isContinued: !!(isEdited && isContinued)`, `createPayload.ts:51`); the server derives `isEdited = !!editedContent` (`request.js:531`). `editedMessageId` also isn't sent by that name — it becomes body `responseMessageId`. And the `editedText` option is **dead code**: `EditMessage.tsx:86` still passes it but `ask()` no longer reads it (`useChatFunctions.ts:270-282`); only the content-part `editedContent` path is live. TUI: implement edit-user-message as a plain new sibling send, edit-assistant-part via `editedContent`.
4. **[RISK — continue semantics changed]** cli.md §9.4: continue → "`isContinued:true` + `isEdited:true`, reusing the assistant `messageId`". Current client sends `responseMessageId = '<assistantId>_'` (underscore appended, `useChatFunctions.ts:98-106, 521-530`) and no `editedContent`; the server therefore takes the non-edited path and re-keys any `_`-suffixed id to a fresh UUID on `isRegenerate` (`BaseClient.js:351-353`) — so continue **does not reuse the assistant messageId**, and because `head` stays `parentMessageId` the turn replays like a regenerate. Whether prior partial output is actually extended could not be verified statically (and live testing was out of scope for this pass). **M2 must live-probe `/continue` before shipping it**; `/retry` and `/edit` are safe.
5. **[regenerate targeting is richer]** cli.md described regenerate as `parentMessageId = <user messageId>` + `overrideParentMessageId`. Precise current shape (§3.1): `parentMessageId` = the *user message's parent*, `overrideParentMessageId` = the user message's id, plus `responseMessageId = '<targetResponseId>_'` for non-tail regeneration targeting (`targetResponseMessageId`, new since the plan), and files/manualSkills/quotes are re-sent from the original user message.
6. **[presets]** cli.md §9.4 accurate; additions: `POST /api/presets` returns `201` + saved preset, delete returns a count, `defaultPreset`/`disableParams` behavior (§4.3), and a selected preset always nulls `spec`.
7. **[keys]** cli.md §9.1 said "check `expiresAt`" — the tri-state is `null` (no key) / `'never'` / ISO date (§5), and the chat payload's `key` field is the *expiry string*, `'never'` included, with the agents endpoint sending a synthetic `now+1h`. Missing/expired keys surface as stream `error` events with JSON `{type: 'no_user_key'|'expired_user_key'}`.
8. **[agents list]** cli.md §9.3 cited `v1.js:42-92` for list+categories; the list route is now `v1.js:173` with handler at `controllers/agents/v1.js:998`; params gained `requiredPermission` and `promoted` is `'1'|'0'`; default `limit` is 100; pagination token is `after` → `cursor`.
9. **[titles]** cli.md's "404-retry" fallback still works but the server now blocks up to ~15.5 s itself and the cache entry is consumed on first success (§7); temporary chats generate no title at all.
10. **[temporary chat]** New vs cli.md: temp convos are excluded from `GET /api/convos` outright (not just after expiry), retention default is 30 days (config/env-tunable), and `retentionMode:'all'` exists.
11. **[line shifts, same behavior]** `getDefaultEndpoint.ts:54-63` ✓ (cli.md cite correct); `buildDefaultConvo.ts:12-88` ✓; `getConvoSwitchLogic` now `client/src/utils/endpoints.ts:216-271`; `getDefaultModelSpec` `:359-410`; `getModelSpecPreset` `:412-421`; `parseCompactConvo` `parsers.ts:335-378` (cli.md said 322-378 — close); `TEphemeralAgent` `types.ts:104-120` ✓; `EndpointURLs` `config.ts:2159-2163` ✓.
