/** Session GUC that carries the active tenant into RLS policies. */
export const TENANT_GUC = 'app.tenant_id';

/** GUC value that unlocks cross-tenant access in the RLS policy. Mirrors {@link SYSTEM_TENANT_ID}. */
export const SYSTEM_GUC = '__SYSTEM__';

/**
 * Database-level default for {@link TENANT_GUC}, applied via `ALTER DATABASE … SET`.
 * Fresh, reset, and post-transaction connections all land here, so a stale pooled
 * connection matches no `tenant_id` and reads zero rows (fail-closed).
 */
export const NONE_GUC = '__NONE__';

/** Non-superuser, non-owner role the application connects as; RLS is only enforced for it. */
export const APP_ROLE = 'librechat_app';

/** Application connection string (non-superuser {@link APP_ROLE}). */
export function getDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is not set');
  }
  return url;
}

/** Migration/DDL connection string (owner role); falls back to {@link getDatabaseUrl}. */
export function getMigrateDatabaseUrl(): string {
  return process.env.MIGRATE_DATABASE_URL ?? getDatabaseUrl();
}

/** When true, an operation with no resolvable tenant throws before touching Postgres. */
export function isTenantIsolationStrict(): boolean {
  return process.env.TENANT_ISOLATION_STRICT === 'true';
}
