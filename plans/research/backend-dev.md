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

## rag_api (RUNNING as of 2026-07-22, M5)

file_search/RAG uploads now work. **pgvector resolution:** the clickhousectl
Postgres is the stock `postgres:17` image and has **no pgvector** — verified:

```sh
docker exec clickhousectl-pg-librechat-17 \
  psql -U librechat -d librechat \
  -c "SELECT name FROM pg_available_extensions WHERE name='vector';"   # -> 0 rows
```

So the spec's "create `rag_api` DB on the clickhousectl PG" path is impossible
(rag_api runs `CREATE EXTENSION vector` on boot and would fail). Resolution:
run a **dedicated pgvector Postgres for RAG only** on a separate port +
container, leaving the main `librechat` DB untouched. Both containers sit on a
private docker network (OrbStack-backed).

Exact bring-up (run once; containers persist/restart across reboots):

```sh
# 1. private network + dedicated pgvector Postgres (RAG only, port 5433 — does
#    NOT touch the librechat DB on 5432)
docker network create librecode-rag
docker run -d --name librecode-rag-pg --network librecode-rag \
  -e POSTGRES_DB=rag_api -e POSTGRES_USER=librechat -e POSTGRES_PASSWORD=librechat \
  -p 5433:5432 pgvector/pgvector:pg17

# 2. rag_api (lite) against that pgvector PG, sharing the backend's JWT_SECRET
#    (rag_api authenticates each request with a 5-min HS256 JWT) + embeddings key
docker run -d --name librecode-rag-api --network librecode-rag -p 8000:8000 \
  -e DB_HOST=librecode-rag-pg -e DB_PORT=5432 \
  -e POSTGRES_DB=rag_api -e POSTGRES_USER=librechat -e POSTGRES_PASSWORD=librechat \
  -e RAG_PORT=8000 \
  -e JWT_SECRET="$(grep '^JWT_SECRET=' .env | cut -d= -f2-)" \
  -e RAG_OPENAI_API_KEY="$(grep '^OPENAI_API_KEY=' .env | cut -d= -f2-)" \
  registry.librechat.ai/danny-avila/librechat-rag-api-dev-lite:latest

# 3. point the backend at it and restart
echo 'RAG_API_URL=http://localhost:8000' >> .env
kill $(lsof -tnP -iTCP:3080 -sTCP:LISTEN); nohup npm run backend > /tmp/librechat-backend.log 2>&1 & disown
```

Verify: `curl -s http://localhost:8000/health` -> `{"status":"UP"}`; the backend
boot log prints `RAG API is running and reachable at http://localhost:8000.`
(replaces the prior "not defined" warning). rag_api auto-creates its tables +
`vector` extension on the dedicated PG at boot ("Vector database indexes
ensured" in `docker logs librecode-rag-api`). End-to-end proof: `npm run verify
-w librecode` step 27 (`files.fileSearch`) uploads a doc with
`tool_resource=file_search` (`embedded=true`), then an agents-endpoint run
retrieves it (HITL-approved) and answers from its content.

Stop/restart: `docker stop librecode-rag-api librecode-rag-pg` /
`docker start librecode-rag-pg librecode-rag-api` (start PG first). The RAG
Postgres is disposable — it holds only embeddings, never LibreChat data.

## Gotchas

- **Backend caches `client/dist/index.html` at boot** — restart the backend after any client rebuild or hashed JS assets 404 (known from desktop track).
- `RAG_API_URL` is read from `process.env` at call time but the backend loads `.env` once at boot — restart after adding it. The rag_api containers are separate from the clickhousectl-managed services and are NOT started by the `clickhousectl local` commands.
- Build artifacts (`packages/*/dist`, `client/dist`) were already present and current; `npm run smart-reinstall` was NOT needed. Run it only if node_modules/dist go missing or deps change.
- `clickhousectl local server list` shows CH + PG entries together; instances are project-scoped to this cwd.
- `GET /api/search/enable` requires auth (returns `{"message":"No auth token"}` unauthenticated); search is CH-backed and on.
