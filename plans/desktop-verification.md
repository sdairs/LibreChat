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

## 6. Implementation state — D1 COMPLETE (2026-07-19)

All D1 slices landed on `desktop`; review pass found no bugs (cargo check, cargo test 15/15, clippy, client tsc/eslint all clean):

- **C5 client bridge** — `d11393827`. `client/src/hooks/useDesktopBridge.ts` (generic Map dispatch, skew-tolerant, reuses now-exported `anyModalOpen()` + shortcuts-dialog gate); `client/src/utils/desktop.ts` (`isDesktop()`, `getDesktopVersion()`); mounted in `routes/Root.tsx`. Parity caveat: mounts only inside Root (chat/search routes), same as keyboard shortcuts today.
- **C1 shell scaffold** — `a897244ad` (WIP) completed by `289458ee6`. Remote-URL shell (`WebviewUrl::External`, no bundled SPA), config module with named-servers JSON + URL policy (https-only remotes, exact-host localhost exemption), nav policy (external origins → system browser), downloads → native save dialog, mic/Info.plist keys, icons.
- **C2 server picker** — `3a35c7ca7`. Shell-owned local-origin `picker.html` window: add/remove/edit servers, `/readyz` reachability ping, connect swaps main window URL, `open_picker` command exported.
- **C3 connection-failure screen** — `92cacc90c`. Main window boots a bundled shell page running a `/readyz` pre-check ("Connecting…" → forward on success); failure shows which server failed + Retry + Switch server; covers startup and mid-session failures.
- **C4 native menus** — `bd021d582`. `menu.rs`: standard App/File/Edit/View/Window roles; New Chat ⌘N, Settings ⌘,, Toggle Sidebar, Switch Server… dispatching `desktop:action` ids into the webview.

**Smoke test (2026-07-19, screenshots verified):** debug build launched against live backend; shell window rendered the real login page; File menu correct; no panics; shell quit cleanly.

**Human manual test (2026-07-19): 9/12 pass** (signup, menu dispatch + modal guard, session persistence across relaunch, SSE streaming, picker validation, failure screen, clipboard, KaTeX/code/virtualized scrolling). Three failures fixed same day:

- **Download deadlock** (`f36e9d216`): `blocking_save_file()` inside the synchronous `DownloadEvent::Requested` callback deadlocked the main thread. Now: auto-save to `~/Downloads` (collision-deduped, prefers WKWebView's suggested filename), reveal in Finder on completion via `run_on_main_thread` — no dialog on the delegate path.
- **Plain-click external links dead in chat** (`7185c1582`): chat markdown anchors are `target="_blank"`; WebKit's popup policy never invokes the UI delegate for unmodified clicks (wry sets `javaScriptCanOpenWindowsAutomatically` only on Android), so no Rust handler ever ran — cmd+click bypasses the policy, hence the split. No pure-Rust fix exists; an injected capture-phase click listener converts plain external clicks into top-frame navigations, which flow through `route_navigation` → system browser. Modified clicks keep their native path; exactly one open either way.
- **Mic silently denied** (`4ac9bcbd0`): `tauri build --no-bundle` (release) neither embeds `Info.plist` (embed_plist is dev-only) nor produces an `.app` — no usage string → TCC denies without prompting. wry 0.55 unconditionally grants at the WKWebView layer and defers to TCC, so the fix is bundle+plist only. Removed unjustified camera key/entitlement (LibreChat's only `getUserMedia` call is `audio: true, video: false`). **Mic testing requires the bundled `.app`** (`cargo tauri build --debug --bundles app` → `desktop/src-tauri/target/debug/bundle/macos/LibreChat.app`; ad-hoc signing suffices for TCC).

Parked as won't-fix-now: ⌘A selects the whole webview outside inputs (standard browser behavior). Artifacts untested — needs `librechat.yaml` backend config, unrelated to the shell.

**Operational gotcha:** the backend caches `index.html` once at boot (`api/server/index.js:189`) — after any client rebuild the running server serves a stale index whose hashed JS 404s. **Restart the backend after every client rebuild.**

## 6.1 Mic follow-up — the button never used the (already-working) capture path (2026-07-19)

The `4ac9bcbd0` bundle+plist fix made the **native capture path** work — a programmatic `getUserMedia({audio:true})` from inside the shell webview (origin `http://localhost:3080`) raises the real macOS Microphone prompt (the exact `NSMicrophoneUsageDescription` string), screenshot-confirmed. So bundle + `Info.plist` + wry's WKWebView grant + TCC are all correct. The mic **button** still did nothing useful, and this turned out to be a **client STT-engine-selection issue, not a shell/signing/TCC bug** — `desktop/src-tauri` is correct and was not touched.

Why the button showed a red slashed mic that never transcribed:

- `engineSTT` defaults to `'browser'` (`client/src/store/settings.ts:65`), so `useSpeechToText` → `useSpeechToTextBrowser` uses `react-speech-recognition` (`window.webkitSpeechRecognition`).
- WKWebView **exposes** a `webkitSpeechRecognition` constructor (`typeof === "function"`), so `react-speech-recognition` reported `browserSupportsSpeechRecognition = true` and `startListening()` flipped `listening` → true → `AudioRecorder.renderIcon()` shows `<MicOff className="stroke-red-500"/>` (the red slash) instantly.
- But WebKit's Web Speech API in an **embedded** WKWebView routes to the Speech Recognition service, **not** `getUserMedia`/Microphone — so it never touches the capture pipeline: no TCC prompt, no Microphone entry, no transcript. Exactly the human symptom.
- The `'external'` engine (`useSpeechToTextExternal` → `getUserMedia({audio:true,video:false})` + `MediaRecorder` + POST to the backend STT endpoint) uses the proven-working capture path, but requires a configured STT provider, and there is no `librechat.yaml` (only `librechat.example.yaml`).

**Code fix applied (client only):** `client/src/hooks/Input/useSpeechToTextBrowser.ts` now gates `browserSupportsSpeechRecognition` behind `!isDesktop()` (`client/src/utils/desktop.ts`). In the shell the browser engine is treated as unsupported, so `toggleListening()` shows the existing `com_ui_speech_not_supported` / `com_ui_speech_not_supported_use_external` toast instead of the misleading red-slash listening state. tsc + eslint clean on the touched file. **No `desktop/src-tauri` change → the bundled `.app` is unchanged; it does not need rebuilding.** The remote-URL shell serves the SPA from the backend, so retest = rebuild the client + restart the backend (per the §6 stale-index gotcha), not a `.app` rebuild.

**What the human must configure to actually dictate in the shell** (the `engineSTT` default and provider config are deliberately left as config, not code):

1. **Switch the STT engine to External** — Settings → Speech → Speech-to-Text → set engine to `External` (the stored `engineSTT` atom; default stays `'browser'`).
2. **Give the backend an STT provider** — create `librechat.yaml` at repo root with an `speech.stt` stanza (none exists today). OpenAI Whisper example:

   ```yaml
   speech:
     stt:
       openai:
         apiKey: '${STT_API_KEY}'
         model: 'whisper-1'
   ```

   Set `STT_API_KEY` in the backend env. Without this the external path's POST to the STT endpoint returns "no provider configured".

**Retest steps:**
1. Rebuild the client (`npm run frontend` or a dev build) and **restart the backend** (stale-index gotcha).
2. Add `librechat.yaml` (stanza above) + `STT_API_KEY`; restart the backend so it picks up the config.
3. Launch the bundled debug `.app` (`desktop/src-tauri/target/debug/bundle/macos/LibreChat.app`), log in.
4. Settings → Speech → set STT engine to External.
5. Click the mic. **Expected:** one-time native macOS Microphone prompt → Allow → mic goes live and dictation posts to the backend STT and returns text (no red-slash-that-does-nothing).
6. If you leave the engine on Browser in the shell, the mic button now shows a "speech not supported / use external" toast instead of the misleading red slash — that is the intended new behavior.

## 7. What's next

- Verify the untested-behind-auth items above (register a user, exercise New Chat/downloads/mic/external links from the shell).
- **D2** (signing/notarization/updater/CI) — needs the user's Apple Developer account; unsigned local build already works.
- **D3** (system-browser OAuth) — only if social login gets enabled; template refs in §1.
- **D4** niceties — notifications, dock badge, launch-at-login, per-server window title.
- Environment for any of this: backend on `:3080` with CH `:8123` + PG `:5432` (`clickhousectl local server start --name librechat` / `clickhousectl local postgres start --name librechat`), then `npm run backend`.
