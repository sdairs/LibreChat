import { sql } from 'drizzle-orm';
import { index, jsonb, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

import { tenantIdColumn, tenantPolicy, timestamps } from './base';

/**
 * Generic key/value store (keyv backend, P3). Composite PK `(namespace, key)`, no uuid id.
 * Proves the P1 stack end-to-end: tenant column, shared policy, RLS, partial sweeper index.
 */
export const kv = pgTable(
  'kv',
  {
    namespace: text('namespace').notNull(),
    key: text('key').notNull(),
    value: jsonb('value').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, precision: 3 }),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    primaryKey({ columns: [table.namespace, table.key] }),
    index('kv_expires_at_idx')
      .on(table.expiresAt)
      .where(sql`expires_at IS NOT NULL`),
    tenantPolicy(),
  ],
).enableRLS();
