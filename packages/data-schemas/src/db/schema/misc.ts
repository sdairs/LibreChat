import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { pk, tenantIdColumn, tenantPolicy, timestamps } from './base';
import { users } from './auth';

const tstz = (name: string) => timestamp(name, { withTimezone: true, precision: 3 });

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

/** Site banners/popups (P2(f)). `getBanner` filters on the display window. */
export const banners = pgTable(
  'banners',
  {
    id: pk(),
    bannerId: text('banner_id').notNull(),
    message: text('message').notNull(),
    displayFrom: tstz('display_from').notNull().defaultNow(),
    displayTo: tstz('display_to'),
    type: text('type').notNull().default('banner'),
    isPublic: boolean('is_public').notNull().default(false),
    persistable: boolean('persistable').notNull().default(false),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    index('banners_display_from_display_to_idx').on(table.displayFrom, table.displayTo),
    tenantPolicy(),
  ],
).enableRLS();

/** Prompt categories (P2(f); the previously unregistered schema). Seeded ON CONFLICT DO NOTHING. */
export const categories = pgTable(
  'categories',
  {
    id: pk(),
    label: text('label').notNull(),
    value: text('value').notNull(),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('categories_label_tenant_id_key').on(table.label, table.tenantId),
    uniqueIndex('categories_value_tenant_id_key').on(table.value, table.tenantId),
    tenantPolicy(),
  ],
).enableRLS();

/** Encrypted per-user plugin credentials (P2(f)). `value` is encrypted app-side. */
export const pluginAuths = pgTable(
  'plugin_auths',
  {
    id: pk(),
    authField: text('auth_field').notNull(),
    value: text('value').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    pluginKey: text('plugin_key'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    index('plugin_auths_user_id_auth_field_idx').on(table.userId, table.authField),
    index('plugin_auths_user_id_plugin_key_idx').on(table.userId, table.pluginKey),
    tenantPolicy(),
  ],
).enableRLS();
