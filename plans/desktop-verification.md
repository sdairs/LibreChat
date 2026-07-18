# D1 Verification & Restart State

Research phase of the D1 workflow, run 2026-07-18 against post-datastack HEAD `e6a6466a6` (branch `desktop`, stacked on `datastack`). Three research agents re-verified every citation in `plans/desktop.md` per its §6 requirement. **Verdict: no architecture blockers — the remote-URL-shell premise holds with zero backend changes for D1.** This file replaces re-running that research.

## 1. Auth/security invariants (all hold)

| Invariant | Status | Current location | Delta from plan |
|---|---|---|---|
| Refresh token httpOnly, SameSite=Strict, path `/` cookie | confirmed | `api/server/services/AuthService.js:674-685` (set), `api/server/controllers/AuthController.js:259` (read) | Read side now parses the raw Cookie header via `cookies.parse(req.headers.cookie)` (:156) instead of `req.cookies` — semantically identical for the webview. Additive `setCloudFrontAuthCookies` at :687. OpenID users have a parallel path at :161 preferring `req.session.openidTokens`. |
| Bare `app.use(cors())` — ACAO:\*, no credentials | moved | `api/server/index.js:237` (was :220) | Unchanged behavior; irrelevant (in a good way) since the webview is same-origin. |
| `shouldUseSecureCookie` localhost exemption | changed (still holds) | `packages/api/src/oauth/csrf.ts:19-48` (was :19-40) | Exemption intact at :41-47 (`localhost`, `127.0.0.1`, `::1`, `*.localhost`). **New:** `SESSION_COOKIE_SECURE` env override at :20-23 bypasses the heuristic — if a deployment sets it `true`, `http://localhost` cookies break. Note this in picker docs. |
| OAuth backend-brokered full-page redirect → DOMAIN_CLIENT | confirmed | `client/src/components/Auth/SocialButton.tsx:13`; `api/server/controllers/auth/oauth.js:80-82` | Works as a first-party browser session in the webview. |
| Admin exchange-code template (for D3) | moved | `api/server/controllers/auth/oauth.js:40-66`; generation `packages/api/src/auth/exchange.ts:105` (+ tests); consumer `api/server/routes/admin/auth.js:433` | Cache survived Redis removal: `CacheKeys.ADMIN_OAUTH_EXCHANGE` on Postgres-backed keyv (`api/cache/getLogStores.js:70-71`). For D3, reuse the code-issuance half; the exchange must happen via webview navigation, not a shell HTTP client. |

Git history confirms the migration never touched `csrf.ts` or the `AuthService.js` cookie logic.

## 2. Client/server contract invariants (all hold)

| Invariant | Status | Current location |
|---|---|---|
| Relative URLs from `<base href="/">`; axios has no baseURL | confirmed | `packages/data-provider/src/api-endpoints.ts:6-22` (`apiBaseUrl()` at :22); `client/index.html:5`. Chat URLs via `EndpointURLs` (`packages/data-provider/src/config.ts:2159-2163`) |
| sse.js XHR streaming with `Authorization: Bearer` | moved | `client/src/hooks/SSE/useSSE.ts:101-104`; `useResumableSSE.ts:762-769`. New `useAdaptiveSSE.ts` wrapper selects between them — same mechanism |
| Express-served SPA, per-request index.html mutation + fallback | moved | `api/server/index.js:188-219` (read/base-href/lang + new query-devtools injection); fallback `createSpaFallback(sendIndexHtml)` at :326 |
| Unauthenticated `/health` | confirmed | `api/server/index.js:221`. **Bonus:** `/livez` (:222) and `/readyz` (:223-228, 503 until ready) — picker could prefer `/readyz` |
| `serverDomain` in `/api/config` | confirmed | `api/server/routes/config.js:87` exactly |
| VitePWA + sw-heal.js | confirmed | `client/vite.config.ts:77-120`; dist artifacts present |
| No hardcoded backend origins in client | confirmed | Only external CDN/third-party URLs and `window.location.origin`-derived links — both fine per-server in a remote-URL webview |

## 3. Shortcut system map (for menus ↔ bridge)

- Registry: `client/src/hooks/useKeyboardShortcuts.ts` — `shortcutDefinitions` (:37-278), `export type ShortcutActionId = keyof typeof shortcutDefinitions` (:280), `useShortcutActions(): ShortcutAction[]` (:425-804) returning `{id, ...definition, run: () => boolean | void}` (run() returns false on no-op).
- **All 30 ShortcutActionIds:** `showShortcuts, newChat, focusChat, copyLastResponse, uploadFile, toggleSidebar, openModelSelector, focusSearch, openSettings, stopGenerating, regenerateResponse, editLastMessage, copyLastCode, scrollToTop, scrollToBottom, toggleTemporaryChat, archiveConversation, deleteConversation, submitMessage, bookmarkConversation, continueResponse, readAloudLastResponse, openAssistants, openAgents, openPrompts, openMemories, openParameters, openFiles, openBookmarks, openMCP` (last 8 are unbound-by-default panel openers).
- Keydown guards (anyModalOpen, isWithinOpenMenu, editing-context allowlist, shortcuts-dialog gate) live in the keydown handler (:963-993), not in `run()`.

## 4. Event contract (shipped in C5; shell side must match)

- Shell evals in the main webview: `window.dispatchEvent(new CustomEvent('desktop:action', { detail: { id: '<ShortcutActionId>' } }))` — ids only from the registry above, no shell-invented ids.
- Shell injects on every page via initialization script: `window.__LIBRECHAT_DESKTOP__ = { version: '<app version>' }`.

## 5. Workspace hygiene (already applied)

`desktop/` has no package.json → invisible to npm workspaces (explicit globs `api`, `client`, `packages/*`), turbo, and eslint-ci path filters. `.gitignore` now covers `desktop/src-tauri/target/` and `desktop/src-tauri/gen/`. If JS/TS ever lands under `desktop/`, add `desktop/**/*` to `eslint.config.mjs` ignores (root lint glob would sweep it). Beware global ignores `dist/`, `build/`, `data/`, `*.pem`, `*.db` swallowing desktop files. Commit `Cargo.lock`.

## 6. Implementation state (as of stopping the workflow 2026-07-18)

- **C5 client bridge: DONE** — commit `d11393827`. `client/src/hooks/useDesktopBridge.ts` (generic Map dispatch, skew-tolerant, reuses now-exported `anyModalOpen()` + shortcuts-dialog gate, typed `WindowEventMap` augmentation); `client/src/utils/desktop.ts` (`isDesktop()`, `getDesktopVersion()`, typed global); mounted in `routes/Root.tsx` beside `useKeyboardShortcuts()`. tsc + eslint clean. Parity caveat: mounts only inside Root (chat/search routes), same as keyboard shortcuts today.
- **C1 shell scaffold: PARTIAL** — WIP commit `a897244ad` (agent stopped mid-task). Has `config.rs`, `nav.rs`, `lib.rs`, `main.rs`, `tauri.conf.json`, capabilities, entitlements, Info.plist, generated icons, `desktop/frontend/index.html`. **Unverified:** cargo check status; completeness of download handler, mic permission handling, external-link policy. First step on restart: audit + complete + verify this scaffold, don't rescaffold.
- **C2 (picker), C3 (failure screen), C4 (menus), review, smoke test: NOT STARTED.**

## 7. Restarting the workflow

- Script persisted at `~/.claude/projects/-Users-al-ch-ai-LibreChat/7eb0450d-27d8-42ed-a48e-be48ecb63bc2/workflows/scripts/desktop-d1-wf_b5d3433f-77e.js` (run `wf_b5d3433f-77e`). Workflow resume-from-cache is **same-session only** — in a new session, edit the script instead:
  1. Delete the research phase and C5; source the digest/contract constants from this file.
  2. Rewrite C1's prompt: "audit and complete the WIP scaffold at `a897244ad`" (verify cargo check, downloads, mic, nav policy) rather than create-from-scratch.
  3. Keep C2 → C3 → C4 → review → smoke test as written (C2 depends on C1's `config.rs` API).
- Environment: backend must be running on `:3080` (with CH `:8123`, PG `:5432` via OrbStack) for the smoke test; rustc 1.93 + tauri-cli 2.11.4 installed.
