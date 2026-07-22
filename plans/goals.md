# Fork Goals & Principles

This is a personal hard fork of LibreChat. These goals govern all work; detailed plans live in `plans/datastack.md`, `plans/desktop.md`, and `plans/cli.md`.

## Goals

1. **Minimal data stack: Postgres + ClickHouse only.**
   MongoDB, Meilisearch, and Redis are removed. Postgres is the system of record (including pgvector for RAG); ClickHouse handles search, audit, and any future analytics (none exists in LibreChat today). In-process primitives cover single-instance operation; if multi-replica is ever needed, coordination is built on Postgres, never Redis.

2. **The frontend runs as a macOS desktop app** (Claude Desktop / ChatGPT style).
   The app points at a user-configurable backend: a locally spun-up backend for fully self-hosted use, or a remote deployment. The backend serves the UI; the shell is thin.

## Principles

- **Hard fork. No backwards compatibility, no data migration, no update path from stock LibreChat, out of the box.** Deployments start from empty, seeded databases.
- **Delete, don't shim.** Mongo/Meili-era code, defensive legacy handling, and upstream migration scripts are removed, not preserved behind flags.
- **No upstream merge path.** Divergence from danny-avila/LibreChat is accepted and expected.
- **Greenfield-optimal design.** Schemas, IDs (native `uuid`), and queries are designed for the new stack, never constrained by Mongo parity.
- **One stable contract: the client↔server API** (`packages/data-provider`). The frontend must never need to know the storage layer changed.
- **Same stack local and remote.** Local = Docker Postgres + ClickHouse; remote = ClickHouse Cloud (service + Managed Postgres). Identical code, different env — including one sync mechanism (app dual-write to ClickHouse), never environment-specific machinery.
- **Single app instance per deployment.** Every deployment is an isolated infra tenant (personal or company). Postgres may have an HA replica; the application never scales horizontally. Design freely assumes one process.
