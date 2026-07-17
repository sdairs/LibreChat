import { sql } from 'drizzle-orm';
import {
  bigint,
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

import type { AnyPgColumn } from 'drizzle-orm/pg-core';

import { pk, tenantIdColumn, tenantPolicy, timestamps } from './base';
import { users } from './auth';

const tstz = (name: string) => timestamp(name, { withTimezone: true, precision: 3 });

/**
 * Uploaded files. Storage-first delete ordering (§1.7): `user_id` FK CASCADE, but storage objects
 * are cleaned before the row is dropped. `file_id` is client-facing. TTL #11 swept on `expires_at`
 * (+1h upload TTL); `expired_at` is app-swept retention.
 */
export const files = pgTable(
  'files',
  {
    id: pk(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id'),
    messageId: uuid('message_id'),
    fileId: uuid('file_id').notNull(),
    tempFileId: text('temp_file_id'),
    bytes: bigint('bytes', { mode: 'number' }).notNull(),
    filename: text('filename').notNull(),
    filepath: text('filepath').notNull(),
    storageKey: text('storage_key'),
    storageRegion: text('storage_region'),
    object: text('object').notNull().default('file'),
    embedded: boolean('embedded'),
    type: text('type').notNull(),
    text: text('text'),
    textFormat: text('text_format'),
    status: text('status'),
    previewError: text('preview_error'),
    previewRevision: text('preview_revision'),
    context: text('context'),
    usage: integer('usage').notNull().default(0),
    source: text('source').notNull().default('local'),
    model: text('model'),
    width: integer('width'),
    height: integer('height'),
    metadata: jsonb('metadata'),
    expiresAt: tstz('expires_at'),
    expiredAt: tstz('expired_at'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('files_file_id_tenant_id_key').on(table.fileId, table.tenantId),
    index('files_user_id_idx').on(table.userId),
    index('files_conversation_id_idx').on(table.conversationId),
    index('files_message_id_idx').on(table.messageId),
    index('files_status_idx').on(table.status),
    uniqueIndex('files_filename_conversation_context_tenant_id_key')
      .on(table.filename, table.conversationId, table.context, table.tenantId)
      .where(sql`context = 'execute_code'`),
    index('files_expired_at_idx')
      .on(table.expiredAt)
      .where(sql`expired_at IS NOT NULL`),
    index('files_expires_at_idx')
      .on(table.expiresAt)
      .where(sql`expires_at IS NOT NULL`),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * Agents. `agent_id` is the client-facing `id` (prefixed nanoid; DAL maps column↔contract). `author`
 * FK users CASCADE. Cursor `(updated_at DESC, id ASC)`. `edges` is GIN-indexed with jsonb_path_ops
 * (query `edges @> '[{"to":"<id>"}]'`, replacing Mongo `{'edges.to':1}`); `mcp_server_names` is
 * GIN-indexed.
 */
export const agents = pgTable(
  'agents',
  {
    id: pk(),
    agentId: text('agent_id').notNull(),
    name: text('name'),
    description: text('description'),
    instructions: text('instructions'),
    avatar: jsonb('avatar'),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    modelParameters: jsonb('model_parameters'),
    artifacts: text('artifacts'),
    accessLevel: integer('access_level'),
    recursionLimit: integer('recursion_limit'),
    tools: text('tools').array(),
    skills: text('skills').array(),
    skillsEnabled: boolean('skills_enabled'),
    toolKwargs: jsonb('tool_kwargs'),
    actions: text('actions').array(),
    author: uuid('author')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    authorName: text('author_name'),
    hideSequentialOutputs: boolean('hide_sequential_outputs'),
    endAfterTools: boolean('end_after_tools'),
    statefulCodeSessions: boolean('stateful_code_sessions'),
    agentIds: text('agent_ids').array(),
    edges: jsonb('edges').notNull().default(sql`'[]'::jsonb`),
    conversationStarters: text('conversation_starters')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    toolResources: jsonb('tool_resources').notNull().default(sql`'{}'::jsonb`),
    versions: jsonb('versions').notNull().default(sql`'[]'::jsonb`),
    category: text('category').notNull().default('general'),
    supportContact: jsonb('support_contact'),
    isPromoted: boolean('is_promoted').notNull().default(false),
    mcpServerNames: text('mcp_server_names')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    toolOptions: jsonb('tool_options'),
    subagents: jsonb('subagents'),
    memoryScope: text('memory_scope'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('agents_agent_id_tenant_id_key').on(table.agentId, table.tenantId),
    index('agents_updated_at_id_idx').on(table.updatedAt.desc(), table.id),
    index('agents_category_idx').on(table.category),
    index('agents_is_promoted_idx')
      .on(table.isPromoted)
      .where(sql`is_promoted`),
    index('agents_mcp_server_names_idx').using('gin', table.mcpServerNames),
    index('agents_edges_idx').using('gin', table.edges.op('jsonb_path_ops')),
    tenantPolicy(),
  ],
).enableRLS();

/** Per-user agent API keys. `key_hash` is hidden. `user_id` FK CASCADE. TTL #2 swept on `expires_at`. */
export const agentApiKeys = pgTable(
  'agent_api_keys',
  {
    id: pk(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    keyHash: text('key_hash').notNull(),
    keyPrefix: text('key_prefix').notNull(),
    lastUsedAt: tstz('last_used_at'),
    expiresAt: tstz('expires_at'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    index('agent_api_keys_user_id_idx').on(table.userId),
    index('agent_api_keys_key_hash_idx').on(table.keyHash),
    index('agent_api_keys_key_prefix_idx').on(table.keyPrefix),
    index('agent_api_keys_user_id_name_tenant_id_idx').on(table.userId, table.name, table.tenantId),
    index('agent_api_keys_expires_at_idx')
      .on(table.expiresAt)
      .where(sql`expires_at IS NOT NULL`),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * Non-sensitive `agent_api_keys` columns for default reads. Opt-in reads name the hidden `key_hash`
 * column explicitly.
 */
export const publicAgentApiKeysColumns = {
  id: agentApiKeys.id,
  userId: agentApiKeys.userId,
  name: agentApiKeys.name,
  keyPrefix: agentApiKeys.keyPrefix,
  lastUsedAt: agentApiKeys.lastUsedAt,
  expiresAt: agentApiKeys.expiresAt,
  tenantId: agentApiKeys.tenantId,
  createdAt: agentApiKeys.createdAt,
  updatedAt: agentApiKeys.updatedAt,
} as const;

/** Agent marketplace categories. Seeded ON CONFLICT DO NOTHING on `(value, tenant_id)`. */
export const agentCategories = pgTable(
  'agent_categories',
  {
    id: pk(),
    value: text('value').notNull(),
    label: text('label').notNull(),
    description: text('description').notNull().default(''),
    order: integer('order').notNull().default(0),
    isActive: boolean('is_active').notNull().default(true),
    custom: boolean('custom').notNull().default(false),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('agent_categories_value_tenant_id_key').on(table.value, table.tenantId),
    index('agent_categories_is_active_order_idx').on(table.isActive, table.order),
    index('agent_categories_order_label_idx').on(table.order, table.label),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * MCP server configs. `author` is NULL FK users SET NULL — shared servers survive owner deletion
 * (relaxed from Mongo-required). Cursor `(updated_at DESC, id ASC)`.
 */
export const mcpServers = pgTable(
  'mcp_servers',
  {
    id: pk(),
    serverName: text('server_name').notNull(),
    config: jsonb('config').notNull(),
    author: uuid('author').references(() => users.id, { onDelete: 'set null' }),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('mcp_servers_server_name_tenant_id_key').on(table.serverName, table.tenantId),
    index('mcp_servers_updated_at_id_idx').on(table.updatedAt.desc(), table.id),
    index('mcp_servers_author_idx').on(table.author),
    tenantPolicy(),
  ],
).enableRLS();

/** Action prototypes (OpenAPI actions). `user_id` FK CASCADE. Upsert target `(action_id, user_id, tenant_id)`. */
export const actions = pgTable(
  'actions',
  {
    id: pk(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    actionId: text('action_id').notNull(),
    type: text('type').notNull().default('action_prototype'),
    settings: jsonb('settings'),
    agentId: text('agent_id'),
    assistantId: text('assistant_id'),
    metadata: jsonb('metadata').notNull(),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('actions_action_id_user_id_tenant_id_key').on(
      table.actionId,
      table.userId,
      table.tenantId,
    ),
    index('actions_user_id_idx').on(table.userId),
    tenantPolicy(),
  ],
).enableRLS();

/** OpenAI assistants metadata. `user_id` FK CASCADE. Upsert target `(assistant_id, user_id, tenant_id)`. */
export const assistants = pgTable(
  'assistants',
  {
    id: pk(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    assistantId: text('assistant_id').notNull(),
    avatar: jsonb('avatar'),
    conversationStarters: text('conversation_starters')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    accessLevel: integer('access_level'),
    fileIds: text('file_ids').array(),
    actions: text('actions').array(),
    appendCurrentDatetime: boolean('append_current_datetime').notNull().default(false),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('assistants_assistant_id_user_id_tenant_id_key').on(
      table.assistantId,
      table.userId,
      table.tenantId,
    ),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * Prompt versions. `group_id` FK prompt_groups CASCADE, `author` FK users CASCADE (circular FK with
 * prompt_groups.production_id resolved in one transaction). Client contract addresses `_id` (DAL-mapped).
 */
export const prompts = pgTable(
  'prompts',
  {
    id: pk(),
    groupId: uuid('group_id')
      .notNull()
      .references((): AnyPgColumn => promptGroups.id, { onDelete: 'cascade' }),
    author: uuid('author')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    prompt: text('prompt').notNull(),
    type: text('type').notNull(),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    index('prompts_group_id_created_at_idx').on(table.groupId, table.createdAt.desc()),
    index('prompts_author_idx').on(table.author),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * Prompt groups. `production_id` NULL FK prompts SET NULL (circular with prompts — group inserted
 * with NULL, set after the prompt insert in one transaction). `author` FK users CASCADE. Cursor
 * `(number_of_generations DESC, updated_at DESC, id ASC)`.
 */
export const promptGroups = pgTable(
  'prompt_groups',
  {
    id: pk(),
    name: text('name').notNull(),
    numberOfGenerations: integer('number_of_generations').notNull().default(0),
    oneliner: text('oneliner').notNull().default(''),
    category: text('category').notNull().default(''),
    productionId: uuid('production_id').references((): AnyPgColumn => prompts.id, {
      onDelete: 'set null',
    }),
    author: uuid('author')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    authorName: text('author_name').notNull(),
    command: text('command'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    index('prompt_groups_name_idx').on(table.name),
    index('prompt_groups_category_idx').on(table.category),
    index('prompt_groups_author_idx').on(table.author),
    index('prompt_groups_command_idx').on(table.command),
    index('prompt_groups_generations_updated_id_idx').on(
      table.numberOfGenerations.desc(),
      table.updatedAt.desc(),
      table.id,
    ),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * Skills. `author` FK users CASCADE. `allowed_tools` NULL ≠ '{}' distinction preserved (no default).
 * Cursor `(updated_at DESC, id ASC)`. Two expression indexes on `source_metadata->>'upstreamId'` /
 * `'sourceId'` are hand-written in the migration (drizzle-kit cannot express them).
 */
export const skills = pgTable(
  'skills',
  {
    id: pk(),
    name: text('name').notNull(),
    displayTitle: text('display_title'),
    description: text('description').notNull(),
    body: text('body').notNull().default(''),
    frontmatter: jsonb('frontmatter').notNull().default(sql`'{}'::jsonb`),
    disableModelInvocation: boolean('disable_model_invocation').notNull().default(false),
    userInvocable: boolean('user_invocable').notNull().default(true),
    allowedTools: text('allowed_tools').array(),
    category: text('category').notNull().default(''),
    author: uuid('author')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    authorName: text('author_name').notNull(),
    version: integer('version').notNull().default(1),
    source: text('source').notNull().default('inline'),
    sourceMetadata: jsonb('source_metadata'),
    fileCount: integer('file_count').notNull().default(0),
    alwaysApply: boolean('always_apply').notNull().default(false),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('skills_name_author_tenant_id_key').on(table.name, table.author, table.tenantId),
    index('skills_author_tenant_id_idx').on(table.author, table.tenantId),
    index('skills_category_updated_at_idx').on(table.category, table.updatedAt.desc()),
    index('skills_updated_at_id_idx').on(table.updatedAt.desc(), table.id),
    index('skills_always_apply_tenant_id_idx').on(table.alwaysApply, table.tenantId),
    tenantPolicy(),
  ],
).enableRLS();

/** Files attached to a skill. `skill_id` FK skills CASCADE, `author` FK users CASCADE. */
export const skillFiles = pgTable(
  'skill_files',
  {
    id: pk(),
    skillId: uuid('skill_id')
      .notNull()
      .references(() => skills.id, { onDelete: 'cascade' }),
    relativePath: text('relative_path').notNull(),
    fileId: uuid('file_id').notNull(),
    filename: text('filename').notNull(),
    filepath: text('filepath').notNull(),
    storageKey: text('storage_key'),
    storageRegion: text('storage_region'),
    source: text('source').notNull(),
    sourceMetadata: jsonb('source_metadata'),
    mimeType: text('mime_type').notNull(),
    bytes: bigint('bytes', { mode: 'number' }).notNull(),
    category: text('category').notNull().default('other'),
    isExecutable: boolean('is_executable').notNull().default(false),
    author: uuid('author')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    content: text('content'),
    isBinary: boolean('is_binary'),
    codeEnvRef: jsonb('code_env_ref'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('skill_files_skill_id_relative_path_key').on(table.skillId, table.relativePath),
    index('skill_files_skill_id_category_idx').on(table.skillId, table.category),
    index('skill_files_file_id_idx').on(table.fileId),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * Skill-sync provider credentials. `encrypted_token` and `token_hash` are hidden. `created_by` /
 * `updated_by` FK users SET NULL. Global scope (never tenant-scoped in queries); the uniform
 * `tenant_id` column is present but unused for isolation here.
 */
export const skillSyncCredentials = pgTable(
  'skill_sync_credentials',
  {
    id: pk(),
    provider: text('provider').notNull(),
    credentialKey: text('credential_key').notNull(),
    encryptedToken: text('encrypted_token').notNull(),
    tokenHash: text('token_hash').notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('skill_sync_credentials_provider_credential_key_key').on(
      table.provider,
      table.credentialKey,
    ),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * Non-sensitive `skill_sync_credentials` columns for default reads. Opt-in reads name the hidden
 * `encrypted_token` / `token_hash` columns explicitly.
 */
export const publicSkillSyncCredentialsColumns = {
  id: skillSyncCredentials.id,
  provider: skillSyncCredentials.provider,
  credentialKey: skillSyncCredentials.credentialKey,
  createdBy: skillSyncCredentials.createdBy,
  updatedBy: skillSyncCredentials.updatedBy,
  tenantId: skillSyncCredentials.tenantId,
  createdAt: skillSyncCredentials.createdAt,
  updatedAt: skillSyncCredentials.updatedAt,
} as const;

/** Skill-sync run status per source. Upsert target `(provider, source_id, tenant_id)`. */
export const skillSyncStatuses = pgTable(
  'skill_sync_statuses',
  {
    id: pk(),
    provider: text('provider').notNull(),
    sourceId: text('source_id').notNull(),
    status: text('status').notNull().default('idle'),
    credentialKey: text('credential_key'),
    owner: text('owner'),
    repo: text('repo'),
    ref: text('ref'),
    paths: text('paths').array(),
    startedAt: tstz('started_at'),
    finishedAt: tstz('finished_at'),
    lastSuccessAt: tstz('last_success_at'),
    lastFailureAt: tstz('last_failure_at'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    syncedSkillCount: integer('synced_skill_count').notNull().default(0),
    syncedFileCount: integer('synced_file_count').notNull().default(0),
    deletedSkillCount: integer('deleted_skill_count').notNull().default(0),
    deletedFileCount: integer('deleted_file_count').notNull().default(0),
    lockOwner: text('lock_owner'),
    lockExpiresAt: tstz('lock_expires_at'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('skill_sync_statuses_provider_source_id_tenant_id_key').on(
      table.provider,
      table.sourceId,
      table.tenantId,
    ),
    index('skill_sync_statuses_lock_expires_at_idx').on(table.lockExpiresAt),
    tenantPolicy(),
  ],
).enableRLS();
