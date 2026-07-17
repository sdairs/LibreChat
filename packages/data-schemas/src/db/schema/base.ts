import { sql } from 'drizzle-orm';
import { pgPolicy, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import type { HasRuntimeDefault, HasDefault, IsPrimaryKey, NotNull } from 'drizzle-orm';
import type {
  PgPolicy,
  PgUUIDBuilderInitial,
  PgTextBuilderInitial,
  PgTimestampBuilderInitial,
} from 'drizzle-orm/pg-core';

import { APP_ROLE } from '../config';
import { newId } from '../ids';

/** `timestamptz(3)` column builder shared across schema files (nullable/default applied by caller). */
export function tstz<TName extends string>(name: TName): PgTimestampBuilderInitial<TName> {
  return timestamp(name, { withTimezone: true, precision: 3 });
}

/** `id uuid PRIMARY KEY` with an app-side uuidv7 default. */
export function pk(): HasRuntimeDefault<
  HasDefault<IsPrimaryKey<NotNull<PgUUIDBuilderInitial<'id'>>>>
> {
  return uuid('id').primaryKey().$defaultFn(newId);
}

/** `tenant_id text NOT NULL DEFAULT ''` — present on every table for RLS. */
export function tenantIdColumn(): HasDefault<
  NotNull<PgTextBuilderInitial<'tenant_id', [string, ...string[]]>>
> {
  return text('tenant_id').notNull().default('');
}

/** p2-schema §1.1 alias for {@link tenantIdColumn}. */
export const tenant = tenantIdColumn;

/**
 * App-managed millisecond timestamps. `updated_at` uses `$onUpdate` (no DB trigger) so
 * explicit values from bulk/import paths always win, per p2-schema §1.4.
 */
export function timestamps(): {
  createdAt: HasDefault<NotNull<PgTimestampBuilderInitial<'created_at'>>>;
  updatedAt: HasDefault<HasDefault<NotNull<PgTimestampBuilderInitial<'updated_at'>>>>;
} {
  return {
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, precision: 3 })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  };
}

/**
 * The shared per-table RLS policy (place in a `pgTable` third-arg array alongside
 * `.enableRLS()`). System context (`app.tenant_id = '__SYSTEM__'`) sees all rows;
 * otherwise a row is visible only when its `tenant_id` equals the session GUC.
 * The `USING` clause is inherited as the `WITH CHECK` guard on INSERT/UPDATE.
 */
export function tenantPolicy(): PgPolicy {
  return pgPolicy('tenant_isolation', {
    as: 'permissive',
    for: 'all',
    to: APP_ROLE,
    using: sql`current_setting('app.tenant_id', true) = '__SYSTEM__' OR tenant_id = current_setting('app.tenant_id', true)`,
  });
}
