import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { pk, tenantIdColumn, tenantPolicy, timestamps } from './base';
import { users } from './auth';

const tstz = (name: string) => timestamp(name, { withTimezone: true, precision: 3 });

/** Permission roles (USER/ADMIN etc). `permissions` is read/written wholesale as JSONB. */
export const roles = pgTable(
  'roles',
  {
    id: pk(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    permissions: jsonb('permissions').notNull().default(sql`'{}'::jsonb`),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [uniqueIndex('roles_name_tenant_id_key').on(table.name, table.tenantId), tenantPolicy()],
).enableRLS();

/** Named ACL permission-bit bundles per resource type (e.g. `agent_viewer`). Seeded ON CONFLICT DO NOTHING. */
export const accessRoles = pgTable(
  'access_roles',
  {
    id: pk(),
    accessRoleId: text('access_role_id').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    resourceType: text('resource_type').notNull().default('agent'),
    permBits: integer('perm_bits').notNull(),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('access_roles_access_role_id_tenant_id_key').on(table.accessRoleId, table.tenantId),
    index('access_roles_resource_type_perm_bits_idx').on(table.resourceType, table.permBits.desc()),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * The transactional ACL core. `principal_id`/`resource_id`/`inherited_from` are polymorphic with
 * no FK; only `role_id` (access_roles) and `granted_by` (users) are real FKs, both SET NULL.
 * TTL #1 swept on `expired_at`.
 */
export const aclEntries = pgTable(
  'acl_entries',
  {
    id: pk(),
    principalType: text('principal_type').notNull(),
    principalId: text('principal_id'),
    principalModel: text('principal_model'),
    resourceType: text('resource_type').notNull(),
    resourceId: uuid('resource_id').notNull(),
    permBits: integer('perm_bits').notNull().default(1),
    roleId: uuid('role_id').references(() => accessRoles.id, { onDelete: 'set null' }),
    inheritedFrom: uuid('inherited_from'),
    grantedBy: uuid('granted_by').references(() => users.id, { onDelete: 'set null' }),
    grantedAt: tstz('granted_at').notNull().defaultNow(),
    expiredAt: tstz('expired_at'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    index('acl_entries_principal_resource_idx').on(
      table.principalId,
      table.principalType,
      table.resourceType,
      table.resourceId,
      table.tenantId,
    ),
    index('acl_entries_resource_principal_idx').on(
      table.resourceId,
      table.principalType,
      table.principalId,
      table.tenantId,
    ),
    index('acl_entries_principal_perm_idx').on(
      table.principalId,
      table.permBits,
      table.resourceType,
      table.tenantId,
    ),
    index('acl_entries_type_perm_resource_idx').on(
      table.principalType,
      table.resourceType,
      table.permBits,
      table.resourceId,
    ),
    index('acl_entries_expired_at_idx')
      .on(table.expiredAt)
      .where(sql`expired_at IS NOT NULL`),
    index('acl_entries_inherited_from_idx')
      .on(table.inheritedFrom)
      .where(sql`inherited_from IS NOT NULL`),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * Platform/tenant capability grants. `principal_id` polymorphic (no FK); `granted_by` FK users SET NULL.
 * Platform-level grants use `tenant_id = ''` (replaces Mongo `$exists:false`). `expires_at` reserved, not swept.
 */
export const systemGrants = pgTable(
  'system_grants',
  {
    id: pk(),
    principalType: text('principal_type').notNull(),
    principalId: text('principal_id').notNull(),
    capability: text('capability').notNull(),
    grantedBy: uuid('granted_by').references(() => users.id, { onDelete: 'set null' }),
    grantedAt: tstz('granted_at').notNull().defaultNow(),
    expiresAt: tstz('expires_at'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('system_grants_principal_capability_tenant_id_key').on(
      table.principalType,
      table.principalId,
      table.capability,
      table.tenantId,
    ),
    index('system_grants_capability_tenant_id_idx').on(table.capability, table.tenantId),
    index('system_grants_principal_type_capability_tenant_id_idx').on(
      table.principalType,
      table.capability,
      table.tenantId,
    ),
    tenantPolicy(),
  ],
).enableRLS();

/** User groups (local or Entra). `member_ids` holds external `idOnTheSource` strings (no FK), GIN-indexed. */
export const groups = pgTable(
  'groups',
  {
    id: pk(),
    name: text('name').notNull(),
    description: text('description'),
    email: text('email'),
    avatar: text('avatar'),
    memberIds: text('member_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    source: text('source').notNull().default('local'),
    idOnTheSource: text('id_on_the_source'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    index('groups_name_idx').on(table.name),
    index('groups_email_idx').on(table.email),
    uniqueIndex('groups_id_on_the_source_source_tenant_id_key')
      .on(table.idOnTheSource, table.source, table.tenantId)
      .where(sql`id_on_the_source IS NOT NULL`),
    index('groups_member_ids_idx').using('gin', table.memberIds),
    tenantPolicy(),
  ],
).enableRLS();

/** Layered config overrides per principal. `overrides` merged wholesale; `tombstones` removes keys. */
export const configs = pgTable(
  'configs',
  {
    id: pk(),
    principalType: text('principal_type').notNull(),
    principalId: text('principal_id').notNull(),
    principalModel: text('principal_model').notNull(),
    priority: integer('priority').notNull(),
    overrides: jsonb('overrides').notNull().default(sql`'{}'::jsonb`),
    tombstones: text('tombstones')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    isActive: boolean('is_active').notNull().default(true),
    configVersion: integer('config_version').notNull().default(0),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('configs_principal_type_principal_id_tenant_id_key').on(
      table.principalType,
      table.principalId,
      table.tenantId,
    ),
    index('configs_principal_type_principal_id_is_active_tenant_id_idx').on(
      table.principalType,
      table.principalId,
      table.isActive,
      table.tenantId,
    ),
    index('configs_priority_is_active_tenant_id_idx').on(
      table.priority,
      table.isActive,
      table.tenantId,
    ),
    tenantPolicy(),
  ],
).enableRLS();
