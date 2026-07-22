# librecode

LibreChat in the terminal. A thin TypeScript client of the LibreChat backend —
conversations, agents, MCP, RAG, and tool execution all stay server-side, so a
chat started in the web UI can be resumed from the terminal and vice versa.

Status: M1 (auth + profiles). The interactive chat TUI arrives in M2 — see
`plans/librecode.md`.

## Install / build

From the monorepo root:

```sh
npm run build:data-provider          # librecode consumes librechat-data-provider
npm run build -w librecode            # tsc -> dist/
```

Run the CLI during development with `tsx` (no build step):

```sh
npm run dev -w librecode -- <command>
# or, after building:
node packages/librecode/dist/cli.js <command>
```

## Auth quickstart

`librecode` never needs the web UI to authenticate. `auth login` bootstraps a
short-lived JWT from your password, immediately mints a **personal access
token** (`lcp_…`) named `librecode @ <hostname>`, stores the PAT in the active
profile, and discards the password and JWT. Every later request — including the
SSE chat stream — sends `Authorization: Bearer <PAT>`.

```sh
librecode auth login                       # interactive: base URL, email, password (+ 2FA if enabled)
librecode auth login --profile work --base-url https://chat.example.com
librecode auth status                       # active identity, verified live via GET /api/user
librecode auth logout                       # revoke the PAT server-side + forget it locally
librecode auth tokens                       # list personal access tokens
librecode auth tokens revoke <id>           # revoke a token by id
```

Non-interactive (scripts / CI): set `LIBRECODE_EMAIL`, `LIBRECODE_PASSWORD`,
optionally `LIBRECODE_BASE_URL` and `LIBRECODE_2FA_CODE`. When these are set,
`auth login` skips all prompts.

```sh
LIBRECODE_EMAIL=me@example.com LIBRECODE_PASSWORD=… librecode auth login
```

## Profiles

Multiple backends are supported from day one. Config lives at
`$XDG_CONFIG_HOME/librecode/config.json` (default `~/.config/librecode/`),
written with owner-only permissions (`0600` file, `0700` dir).

```sh
librecode profile add staging --base-url https://staging.example.com
librecode profile list                      # * marks the default
librecode profile use staging               # set the default profile
librecode profile remove staging
```

`--profile <name>` selects a profile for any command; otherwise the default
profile (or the only one) is used.

## Headless proof scripts

`smoke` and `proof` exercise the client against a live backend. They resolve a
session from the active profile's PAT, falling back to `LIBRECODE_EMAIL` /
`LIBRECODE_PASSWORD` when no profile is authenticated.

```sh
npm run smoke -w librecode          # auth + bootstrap + list conversations
npm run proof -w librecode          # full SSE contract: send, thread, reattach, abort
```
