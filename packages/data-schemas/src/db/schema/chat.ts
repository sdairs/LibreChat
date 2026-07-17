import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import type { TConversation, TPreset } from 'librechat-data-provider';

import { pk, tenantIdColumn, tenantPolicy, timestamps } from './base';
import { users } from './auth';

const tstz = (name: string) => timestamp(name, { withTimezone: true, precision: 3 });

/**
 * Chat projects grouping conversations. Cursor triples order by name, created_at, and
 * last_conversation_at (NULLS LAST). Client contract exposes `_id` (DAL-mapped from `id`).
 */
export const chatProjects = pgTable(
  'chat_projects',
  {
    id: pk(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    conversationCount: integer('conversation_count').notNull().default(0),
    lastConversationAt: tstz('last_conversation_at'),
    lastConversationId: uuid('last_conversation_id'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    index('chat_projects_user_id_name_id_idx').on(table.userId, table.name, table.id),
    index('chat_projects_user_id_created_at_id_idx').on(
      table.userId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    index('chat_projects_user_id_last_conversation_at_id_idx').on(
      table.userId,
      table.lastConversationAt.desc(),
      table.id.desc(),
    ),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * Conversations. Normalized columns are the filtered/sorted/projected fields; everything else
 * from the `conversationPreset` spread lives in `settings` JSONB, merged in the DAL so the
 * client contract is unchanged. TTL #3 swept on `expired_at` (+ CH tombstone). `chat_project_id`
 * FK SET NULL replaces `$unset` on project delete; `user_id` FK CASCADE. `conversation_id` has
 * no FK from messages (message upsert precedes convo upsert).
 */
export const conversations = pgTable(
  'conversations',
  {
    id: pk(),
    conversationId: uuid('conversation_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull().default('New Chat'),
    endpoint: text('endpoint'),
    endpointType: text('endpoint_type'),
    model: text('model'),
    agentId: text('agent_id'),
    assistantId: text('assistant_id'),
    spec: text('spec'),
    iconUrl: text('icon_url'),
    isArchived: boolean('is_archived').notNull().default(false),
    isTemporary: boolean('is_temporary').notNull().default(false),
    pinned: boolean('pinned'),
    tags: text('tags')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    chatProjectId: uuid('chat_project_id').references(() => chatProjects.id, {
      onDelete: 'set null',
    }),
    files: uuid('files').array(),
    expiredAt: tstz('expired_at'),
    settings: jsonb('settings').$type<TConversation>(),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('conversations_conversation_id_user_id_tenant_id_key').on(
      table.conversationId,
      table.userId,
      table.tenantId,
    ),
    index('conversations_user_project_updated_id_idx').on(
      table.userId,
      table.chatProjectId,
      table.updatedAt.desc(),
      table.id.desc(),
    ),
    index('conversations_user_project_created_id_idx').on(
      table.userId,
      table.chatProjectId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    index('conversations_user_id_is_temporary_expired_at_idx').on(
      table.userId,
      table.isTemporary,
      table.expiredAt,
    ),
    index('conversations_tags_idx').using('gin', table.tags),
    index('conversations_expired_at_idx')
      .on(table.expiredAt)
      .where(sql`expired_at IS NOT NULL`),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * Messages. `search_text` is the app-computed self-contained search projection (fed verbatim to
 * the CH dual-write). `conversation_id` has no FK (upsert precedes convo upsert). `user_id` FK
 * CASCADE. TTL #5 swept on `expired_at` (+ CH tombstone).
 */
export const messages = pgTable(
  'messages',
  {
    id: pk(),
    messageId: uuid('message_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    parentMessageId: uuid('parent_message_id'),
    model: text('model'),
    endpoint: text('endpoint'),
    sender: text('sender'),
    text: text('text'),
    summary: text('summary'),
    searchText: text('search_text'),
    tokenCount: integer('token_count'),
    summaryTokenCount: integer('summary_token_count'),
    isCreatedByUser: boolean('is_created_by_user').notNull().default(false),
    isTemporary: boolean('is_temporary').notNull().default(false),
    unfinished: boolean('unfinished').notNull().default(false),
    error: boolean('error').notNull().default(false),
    finishReason: text('finish_reason'),
    feedback: jsonb('feedback'),
    files: jsonb('files'),
    content: jsonb('content'),
    attachments: jsonb('attachments'),
    metadata: jsonb('metadata'),
    contextMeta: jsonb('context_meta'),
    threadId: text('thread_id'),
    iconUrl: text('icon_url'),
    manualSkills: text('manual_skills').array(),
    alwaysAppliedSkills: text('always_applied_skills').array(),
    quotes: text('quotes').array(),
    addedConvo: boolean('added_convo'),
    expiredAt: tstz('expired_at'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('messages_message_id_user_id_tenant_id_key').on(
      table.messageId,
      table.userId,
      table.tenantId,
    ),
    index('messages_conversation_id_user_id_created_at_idx').on(
      table.conversationId,
      table.userId,
      table.createdAt,
    ),
    index('messages_created_at_idx').on(table.createdAt),
    index('messages_user_id_updated_at_idx').on(table.userId, table.updatedAt),
    index('messages_expired_at_idx')
      .on(table.expiredAt)
      .where(sql`expired_at IS NOT NULL`),
    tenantPolicy(),
  ],
).enableRLS();

/** Per-user conversation tags. Upsert target `(tag, user_id, tenant_id)`. Client exposes `_id`. */
export const conversationTags = pgTable(
  'conversation_tags',
  {
    id: pk(),
    tag: text('tag').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    description: text('description'),
    count: integer('count').notNull().default(0),
    position: integer('position').notNull().default(0),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('conversation_tags_tag_user_id_tenant_id_key').on(
      table.tag,
      table.userId,
      table.tenantId,
    ),
    index('conversation_tags_user_id_position_idx').on(table.userId, table.position),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * Presets. `user_id` nullable (Mongo `user` default null) FK CASCADE. `settings` holds the same
 * `conversationPreset` bag as `conversations.settings`. Upsert target `(preset_id, tenant_id)`
 * with a `WHERE presets.user_id = excluded.user_id` guard in the DAL to prevent cross-user
 * overwrite (§3).
 */
export const presets = pgTable(
  'presets',
  {
    id: pk(),
    presetId: uuid('preset_id').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull().default('New Chat'),
    defaultPreset: boolean('default_preset'),
    order: integer('order'),
    settings: jsonb('settings').$type<TPreset>(),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('presets_preset_id_tenant_id_key').on(table.presetId, table.tenantId),
    index('presets_user_id_default_preset_idx').on(table.userId, table.defaultPreset),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * Shared conversation links. `share_id` is a nanoid (text, not uuid). `message_ids` refs internal
 * `messages.id` PKs (hydrated via `WHERE id = ANY($1)`). `user_id` nullable FK CASCADE. TTL #7
 * swept on `expired_at`.
 */
export const sharedLinks = pgTable(
  'shared_links',
  {
    id: pk(),
    conversationId: uuid('conversation_id').notNull(),
    title: text('title'),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    shareId: text('share_id'),
    targetMessageId: uuid('target_message_id'),
    messageIds: uuid('message_ids')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    snapshotFiles: boolean('snapshot_files'),
    fileSnapshots: jsonb('file_snapshots'),
    expiredAt: tstz('expired_at'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('shared_links_share_id_tenant_id_key')
      .on(table.shareId, table.tenantId)
      .where(sql`share_id IS NOT NULL`),
    index('shared_links_conversation_user_target_tenant_idx').on(
      table.conversationId,
      table.userId,
      table.targetMessageId,
      table.tenantId,
    ),
    index('shared_links_user_id_idx').on(table.userId),
    index('shared_links_updated_at_idx').on(table.updatedAt.desc()),
    index('shared_links_user_id_created_at_idx').on(table.userId, table.createdAt.desc()),
    index('shared_links_expired_at_idx')
      .on(table.expiredAt)
      .where(sql`expired_at IS NOT NULL`),
    tenantPolicy(),
  ],
).enableRLS();

/** Tool-call results keyed by message. `user_id` FK CASCADE. TTL #9 swept on `expired_at`. */
export const toolCalls = pgTable(
  'tool_calls',
  {
    id: pk(),
    conversationId: uuid('conversation_id').notNull(),
    messageId: uuid('message_id').notNull(),
    toolId: text('tool_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    result: jsonb('result'),
    attachments: jsonb('attachments'),
    blockIndex: integer('block_index'),
    partIndex: integer('part_index'),
    expiredAt: tstz('expired_at'),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    index('tool_calls_message_id_user_id_tenant_id_idx').on(
      table.messageId,
      table.userId,
      table.tenantId,
    ),
    index('tool_calls_conversation_id_user_id_tenant_id_idx').on(
      table.conversationId,
      table.userId,
      table.tenantId,
    ),
    index('tool_calls_expired_at_idx')
      .on(table.expiredAt)
      .where(sql`expired_at IS NOT NULL`),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * Agent/personal memories. `agent_id` NULL = shared personal pool. The quad unique uses
 * NULLS NOT DISTINCT (PG15+) so a nullable `agent_id` cannot create duplicate rows — the
 * `setMemory` upsert target. `user_id` FK CASCADE.
 */
export const memories = pgTable(
  'memories',
  {
    id: pk(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    value: text('value').notNull(),
    agentId: text('agent_id'),
    tokenCount: integer('token_count').notNull().default(0),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    unique('memories_user_id_agent_id_key_tenant_id_key')
      .on(table.userId, table.agentId, table.key, table.tenantId)
      .nullsNotDistinct(),
    tenantPolicy(),
  ],
).enableRLS();

/**
 * Tool favorites (Mongo `ToolFavorite`). The unique deliberately excludes `tenant_id` (preserved
 * Mongo design: user ids globally unique, idempotent toggle). `user_id` FK CASCADE.
 */
export const favorites = pgTable(
  'favorites',
  {
    id: pk(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    itemType: text('item_type').notNull(),
    itemId: text('item_id').notNull(),
    tenantId: tenantIdColumn(),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('favorites_user_id_item_type_item_id_key').on(
      table.userId,
      table.itemType,
      table.itemId,
    ),
    index('favorites_user_id_created_at_idx').on(table.userId, table.createdAt),
    tenantPolicy(),
  ],
).enableRLS();
