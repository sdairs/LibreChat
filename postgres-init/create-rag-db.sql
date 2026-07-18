-- Runs once on first Postgres init (empty data volume). The app database `librechat`
-- is created by POSTGRES_DB; the app role and RLS policies are created by the LibreChat
-- boot migration. rag_api keeps its own tables in a separate database on the same
-- instance, so create it here (owned by the POSTGRES_USER superuser).
SELECT 'CREATE DATABASE rag_api'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'rag_api')\gexec
