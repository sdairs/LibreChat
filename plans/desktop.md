# Plan: macOS Desktop App (Claude-Desktop-style shell)

Status: research complete, plan grounded (2026-07-17, reviewed and amended same day). Governing goals/principles: `plans/goals.md`. Independent of `plans/datastack.md` at the API-contract level; datastack ships first — see §6.

## 1. Objective / End State

A signed, auto-updating macOS app that renders the LibreChat UI and points at a **user-configurable backend** — `http://localhost:3080` (self-hosted) or a remote HTTPS deployment. Parity target: Claude Desktop / ChatGPT desktop UX (dock icon, shortcuts, notifications), not feature invention.

**The shell never manages the backend process.** Locally self-hosted means the user runs the stack (Docker etc.) themselves; the shell only points at it and shows the connection-failure screen when it's down. Launching/supervising the backend is explicitly out of scope.

## 2. Architecture decision: remote-URL shell (Tauri 2)

**The shell's webview loads the backend URL directly. The SPA stays server-served. No bundled frontend.**

Why this and not a bundled SPA (grounded in repo facts):

| Fact | Consequence |
|---|---|
| Refresh token is an `httpOnly`, `SameSite=Strict`, path-`/` cookie read from `req.cookies` (`api/server/services/AuthService.js:674-685`, `AuthController.js:258-260`) | By spec, never sent cross-site. A bundled SPA (origin `tauri://`/`app://`/`file://`) cannot silent-refresh without backend auth rework. |
| CORS is bare `app.use(cors())` → `ACAO:*`, no credentials (`api/server/index.js:220`) | Credentialed cross-origin requests impossible as configured. |
| All API/asset URLs are same-origin relative, derived from `<base href="/">` (`packages/data-provider/src/api-endpoints.ts:6-24`, `client/index.html:5`; axios has no `baseURL`) | Bundling requires threading a configurable absolute origin through axios, sse.js, image/file/artifact URL builders, markdown rendering, document-preview iframes' CSP (`packages/api/src/files/documents/html.ts:381-417`). |
| OAuth is backend-brokered full-page redirect, ends at `DOMAIN_CLIENT` with cookies set (`client/src/components/Auth/SocialButton.tsx:13`, `api/server/controllers/auth/oauth.js:80`) | Breaks entirely from a non-web origin. |
| SPA is served by Express with per-request `index.html` mutation + SPA fallback (`api/server/index.js:158-190,308`) | Bundling drops server-side base-href/lang handling. |
| Chat streaming is `sse.js` (XHR) with `Authorization: Bearer` headers, not native EventSource (`client/src/hooks/SSE/useSSE.ts:97-101`, `useResumableSSE.ts:762-770`) | Works fine in WKWebView against a first-party https origin. |
| Precedent: Claude Desktop is Electron rendering the web surface; ChatGPT macOS moved to Electron 2026-07. Only maintained community wrapper (leikoilja/LibreChat-UI, Electron) loads the remote URL. | Remote-URL shell is the proven category pattern. |

With the webview origin = backend origin: cookies are first-party (Strict is fine), CORS doesn't exist, SSE streams, OAuth redirect flow works as in a normal browser, and the UI self-updates from the server. **Backend changes required: none.**

**Tauri 2 over Electron**: ~5 MB vs ~100 MB, OS WKWebView, simpler updater; the shell is thin and rarely changes, so Electron's richer update/rendering control buys little. Electron escape hatches (cookie APIs, webRequest) matter only for the bundled-SPA path. If WebKit rendering quirks surface in testing, Electron is a drop-in strategy swap — the shell has almost no code. **Decision point; Tauri recommended.**

Known Tauri constraints that do NOT bite this design (they bite bundled-SPA designs): `tauri://localhost` cookie issues (GH #2604, #11330), tauri-plugin-http losing SSE cookies (#11518), no streamed custom-protocol responses. We avoid all of them by never using a custom origin.

**Zero-code interim available today**: Safari 17+ "Add to Dock" on the backend URL (own dock icon, separate cookie jar, notifications). Worth using while the shell is built.

## 3. Work packages

| # | Package | Scope | Size |
|---|---|---|---|
| **D1** | Shell scaffold | New `desktop/` dir (Tauri 2, Rust stub + config). Main window loads configured server URL (`frontendDist`/window `url` = remote URL). Server picker: native small window/menu → persists list of named servers in app config (plain file; no secrets — sessions live in the webview cookie store); switching swaps window URL. **Remote server URLs must be `https://`; picker rejects plain-http remotes** (secure cookies break them anyway). `http://localhost:*` exempt (cookie `secure` already off for localhost via `shouldUseSecureCookie`, `packages/api/src/oauth/csrf.ts:19-40`). External links (`target=_blank`, non-server origins) → open in system browser. Connection-failure screen with retry + server switch (webview has no offline shell). **File downloads**: wire Tauri's download handler to a native save dialog (WKWebView silently no-ops downloads otherwise — chat exports, file-API downloads). **Mic**: handle `getUserMedia` permission prompts in the shell (speech-to-text uses it); smoke-test early. App icon; native menu bar with standard roles (Edit/Window/Quit via default menu — Edit roles are required for clipboard shortcuts to work at all). App-specific menu items (New Chat ⌘N, Settings ⌘,, Toggle Sidebar, …) dispatch `desktop:action` events carrying `ShortcutActionId`s into the SPA's existing shortcut registry (`client/src/hooks/useKeyboardShortcuts.ts`); client adds a small desktop-bridge listener wired to `useShortcutActions()`. All non-menu shortcuts already work in the webview unmodified. (We own both sides of the webview — no injected-JS DOM poking à la LibreChat-UI wrapper; the bridge contract is action IDs, additive and skew-tolerant, and is the rail D4 later runs on.) | M |
| **D2** | Distribution | Developer ID signing + notarization (prereq: user's Apple Developer account — **user-provided**); `NSMicrophoneUsageDescription` + audio-input entitlement in the signed build (speech-to-text); Tauri updater plugin (minisign key + static JSON manifest on GitHub Releases; note updater signature is separate from Apple codesign); GitHub Actions build workflow (universal or aarch64 dmg + `.app.tar.gz` + `.sig`). Unsigned local `.app` build documented for personal use without the Apple account. | M |
| **D3** | OAuth hardening *(only if social login is used)* | Google (and some IdPs) block embedded-webview UAs. Robust flow: "Continue with Google" opens **system browser** → backend completes OAuth → backend desktop-redirect page bounces to `librechat://auth?code=…` deep link → **shell resolves the deep link by navigating the webview to the backend exchange endpoint** (`/api/auth/desktop-exchange?code=…`), which sets the session cookies in the webview's cookie store and redirects into the app. (The shell's own HTTP client must NOT do the exchange — cookies would land in the wrong store; returning bare tokens is a dead end given the cookie-based refresh flow.) The deep-link payload must identify **which configured server** issued the code (multi-server picker). Backend gets one small addition modeled on the **existing admin-panel exchange-code path** (`api/server/controllers/auth/oauth.js:38-63`): a desktop redirect target that issues a one-time code, plus the exchange endpoint. Tauri deep-link plugin (scheme baked into Info.plist; only registers from `/Applications`). Skip entirely if email/password or LDAP only. | M |
| **D4** | Niceties (optional) | Native notifications (Tauri notification plugin exposed to the remote origin via `remoteUrls`-scoped capabilities — LOW CONFIDENCE on permission ergonomics for remote content; fallback: Web Notifications inside WKWebView); dock badge for pending runs; launch-at-login; per-server window title. | S–M |
| **D5** | Bundled-SPA mode *(deferred; only if offline shell / UI-version pinning ever needed)* | The full checklist: configurable absolute API origin through `apiBaseUrl()`/axios/sse.js/image+file+artifact URL builders; CORS allowlist + credentials on backend; refresh via token exchange or `SameSite=None` cookies; persistent secure token storage (keyring — Stronghold is deprecated); OAuth per D3 mandatory; disable `vite-plugin-pwa` service worker for the desktop build; replicate index.html server mutations; document-preview iframe CSP (`connect-src 'self'`) fixes; Sandpack/CDN egress allowances. | XL — avoid |

## 4. Backend changes

- **D1: none required.** Recommended hygiene: ensure `DOMAIN_SERVER`/`DOMAIN_CLIENT` are set correctly per deployment (surfaced to client as `serverDomain` in `/api/config`, `api/server/routes/config.js:87`); `/health` exists for the picker's connectivity check.
- **D3 only**: desktop redirect target + one-time-code exchange endpoint (template exists at `oauth.js:38-63`).

## 5. Risks / low-confidence

1. **WKWebView rendering/perf quirks** vs Chromium for this specific SPA (Sandpack artifact iframes, KaTeX, virtualized lists) — smoke-test early in D1; Electron is the fallback with the same architecture.
2. **Google OAuth inside the webview** — assume blocked by UA; D3 is the fix. Which other providers block webviews in 2026: unverified (LOW CONFIDENCE).
3. **Notification permissions for remote content in Tauri** (D4) — needs a spike; Web Notifications in WKWebView may need `WKUIDelegate`-equivalent handling.
4. **Service worker (`vite-plugin-pwa`) inside the shell webview** — registers against the https backend origin and should just work; stale-cache edge cases handled by the existing `sw-heal.js`. Verify on server switch (two origins' SWs coexisting).
5. **Deep-link scheme registration** only works when the app runs from `/Applications` — dev-mode OAuth testing needs the loopback (`tauri-plugin-oauth`) variant instead.

## 6. Ordering vs datastack

`plans/datastack.md` ships **first**. This plan is independent at the API-contract level (goals.md: the client↔server API is the one stable contract), but the auth/cookie facts cited here (`httpOnly`/`SameSite=Strict` refresh cookie, bare CORS, OAuth redirect flow, `shouldUseSecureCookie` localhost exemption) are **invariants the datastack rework must preserve** — they live in `/api` code the rework will churn through. Re-verify the cited file:line references after datastack lands before starting D1.
