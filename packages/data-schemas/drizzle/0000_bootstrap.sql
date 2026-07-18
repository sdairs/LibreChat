-- Bootstrap: application role, fail-closed tenant GUC default, and DML grants.
-- Runs as the database owner/superuser (librechat in dev, postgres in the test harness).
-- Idempotent so it is safe on a pre-existing dev database and a fresh test template alike.

-- Non-superuser, non-owner role the application connects as. RLS is only enforced for it.
-- Local-dev password is fixed ('librechat_app'); override in real deployments by
-- pre-creating the role or running ALTER ROLE librechat_app PASSWORD '…' out of band.
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'librechat_app') THEN
		CREATE ROLE librechat_app LOGIN PASSWORD 'librechat_app';
	END IF;
END $$;--> statement-breakpoint
-- Fail-closed default for the tenant GUC: fresh connections, RESET, DISCARD ALL, and
-- post-transaction resets all land on '__NONE__', which matches no tenant_id (rows use
-- '' or a real tenant), so a stale pooled connection reads zero rows. ALTER DATABASE
-- takes a literal name, so format()+current_database() targets whichever DB we migrate.
-- NOTE (test harness): CREATE DATABASE ... TEMPLATE does NOT copy per-database settings,
-- so each cloned test DB must re-run `ALTER DATABASE <clone> SET app.tenant_id = '__NONE__'`.
DO $$
BEGIN
	EXECUTE format('ALTER DATABASE %I SET app.tenant_id = %L', current_database(), '__NONE__');
END $$;--> statement-breakpoint
-- CONNECT is granted to PUBLIC by default; make it explicit for the migrated DB. (Not copied
-- to TEMPLATE clones either, but clones still inherit the PUBLIC CONNECT default.)
DO $$
BEGIN
	EXECUTE format('GRANT CONNECT ON DATABASE %I TO librechat_app', current_database());
END $$;--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO librechat_app;--> statement-breakpoint
-- Future tables created by the migration role in this DB are DML-accessible to librechat_app.
-- These default privileges (and the resulting per-table ACLs) live inside the DB, so they
-- ARE copied to TEMPLATE clones.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO librechat_app;
