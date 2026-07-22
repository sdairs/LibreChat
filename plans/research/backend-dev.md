# Backend dev environment (branch `librecode`)

Status: RUNNING as of 2026-07-22. This branch stacks on `desktop` → datastack migration: **Postgres 17 is the system of record, ClickHouse 26.7 serves search + audit. There is no MongoDB, no Meilisearch, no Redis on this branch** (verified: `docker-compose.yml` services are `api, admin-panel, postgres, clickhouse, rag_api` only; `.env.example` has `DATABASE_URL`/`CLICKHOUSE_URL`, no `MONGO_URI`).

## Services

| Service | Required? | How it runs locally | Port |
|---|---|---|---|
| Postgres 17 | **required** | `clickhousectl local postgres` (Docker/OrbStack container `a8c784a5…`, instance name `librechat`, data at `.clickhouse/servers/librechat-pg17/data/`) | 5432 |
| ClickHouse 26.7.1.575 | **required** (SEARCH=true; also audit log) | `clickhousectl local server` (native process, data at `.clickhouse/servers/librechat/data/`) | 8123 (HTTP), 9000 (TCP) |
| rag_api | optional (file_search/RAG uploads only) | **not started** — backend logs a warning and runs fine | 8000 |
| admin-panel | optional | not started | 3000 |

No Redis, no MeiliSearch — fully excised on this branch; in-memory implementations are the only ones.

## Start commands (from repo root `/Users/al/ch/ai/LibreChat`)

```sh
# Postgres (resumes existing instance + data; user/pass/db = librechat/librechat/librechat)
clickhousectl local postgres start --name librechat -v 17 --port 5432

# ClickHouse
clickhousectl local server start --name librechat

# Backend (detached; survives shell exit)
nohup npm run backend > /tmp/librechat-backend.log 2>&1 & disown
```

Stop: `kill $(lsof -tnP -iTCP:3080 -sTCP:LISTEN)`; `clickhousectl local server stop librechat`; `clickhousectl local postgres stop librechat`.

## Verification

```sh
curl -s http://localhost:8123/ping                        # -> Ok.
curl -s -o /dev/null -w '%{http_code}' http://localhost:3080/api/config   # -> 200

# Login (expect {"token":"eyJ...","user":{...}})
curl -s -X POST http://localhost:3080/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"cli-test@librechat.local","password":"Password123!"}'

# Authenticated route check
TOKEN=$(curl -s -X POST http://localhost:3080/api/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"cli-test@librechat.local","password":"Password123!"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')
curl -s -H "Authorization: Bearer $TOKEN" http://localhost:3080/api/endpoints   # -> 200
```

All of the above passed 2026-07-22. JWT lifetime is 15 min (`exp - iat = 900s`), matching plans/cli.md §3.1.

## Test user

- Email: `cli-test@librechat.local`
- Password: `Password123!`
- Username: `cli-test`, name "CLI Test", email-verified, provider `local`
- User id: `019f897d-b5c0-735e-b114-fd0a8ce5a030` (uuidv7)
- Created via: `npm run create-user -- cli-test@librechat.local "CLI Test" cli-test 'Password123!' --email-verified=true`
- Pre-existing users in the DB (unknown passwords, left alone): `test@test.com`, `test@test.test`

## .env (already present at repo root, do not regenerate)

Keys that matter (`/Users/al/ch/ai/LibreChat/.env`, 15 lines total):

```
HOST=localhost
PORT=3080
DATABASE_URL=postgres://librechat_app:librechat_app@127.0.0.1:5432/librechat   # app role, RLS-scoped
MIGRATE_DATABASE_URL=postgres://librechat:librechat@127.0.0.1:5432/librechat   # superuser, boot migrations
DOMAIN_CLIENT=http://localhost:3080
DOMAIN_SERVER=http://localhost:3080
CREDS_KEY / CREDS_IV / JWT_SECRET / JWT_REFRESH_SECRET   # set (dev defaults; server warns, works)
SEARCH=true
CLICKHOUSE_URL=http://localhost:8123
ALLOW_REGISTRATION=true
OPENAI_API_KEY=sk-proj-…   # real key present — openAI endpoint is live for E2E chat tests
```

ClickHouse auth is default user, no password, database `librechat` (defaults; no CLICKHOUSE_USER/PASSWORD/DATABASE needed). `librechat.yaml` at repo root configures STT (whisper) only.

## Migrations / bootstrap

**Automatic.** The backend runs Drizzle migrations at boot via `MIGRATE_DATABASE_URL` (log line: `[migrateDatabase] Migrations applied`) — this creates the `librechat_app` role, schema, and RLS policies on an empty DB. ClickHouse tables (`messages_search`, `convos_search`, `audit_log` in db `librechat`) are likewise created by the app; both stores already exist here from prior dev sessions and were reused. No manual migration step was needed or run.

rag_api (skipped) would need a `rag_api` database on the same PG (`postgres-init/create-rag-db.sql` does this in docker-compose).

## Logs

- Backend: `/tmp/librechat-backend.log` (fresh start 2026-07-22 12:01; a stale backend from 2026-07-19 was killed first)
- ClickHouse: under `.clickhouse/servers/librechat/`
- Postgres: `docker logs <container>` (container name via `docker ps`, label `clickhousectl.name=librechat`)

## Gotchas

- **Backend caches `client/dist/index.html` at boot** — restart the backend after any client rebuild or hashed JS assets 404 (known from desktop track).
- Build artifacts (`packages/*/dist`, `client/dist`) were already present and current; `npm run smart-reinstall` was NOT needed. Run it only if node_modules/dist go missing or deps change.
- `clickhousectl local server list` shows CH + PG entries together; instances are project-scoped to this cwd.
- `GET /api/search/enable` requires auth (returns `{"message":"No auth token"}` unauthenticated); search is CH-backed and on.
