import {
  and,
  arrayOverlaps,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNull,
  lt,
  or,
  sql,
} from 'drizzle-orm';
import { RetentionMode } from 'librechat-data-provider';

import type { AnyPgColumn, PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { TConversation } from 'librechat-data-provider';
import type { AppConfig, BulkWriteSummary, DeleteResultSummary, IConversation } from '~/types';
import type { SearchSyncDoc } from '~/clickhouse';
import type { MessageMethods } from './message';

import {
  searchConversationsIndex,
  syncConversationToSearch,
  purgeConversationsFromSearch,
} from '~/clickhouse';
import {
  refreshChatProjectStatsForUser,
  updateChatProjectLastConversationForUser,
} from './chatProject';
import { getDb, getInsertTenantId, newId, stripNulls, toTimestamp } from '~/db';
import { createTempChatExpirationDate } from '~/utils/tempChatRetention';
import { createFallbackRetentionDate } from '~/utils/retention';
import { chatProjects, conversations } from '~/db/schema';
import { decrementTagCounts } from './conversationTag';
import logger from '~/config/winston';

/** Typed filter for deleting conversations. */
export interface ConversationDeleteFilter {
  conversationId?: string;
}

type ConversationRow = typeof conversations.$inferSelect;
type ConversationInsert = typeof conversations.$inferInsert;
/** INSERT payload that also permits a raw `SQL` value for the `settings` JSONB column. */
type ConversationInsertValue = Omit<ConversationInsert, 'settings'> & {
  settings?: TConversation | SQL | null;
};

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a mapped PG row (plain object with string ids) is
 * presented as the frozen client-contract type (a mongoose `Document` subtype at the type level).
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/** A UUID string — used to guard `uuid` columns against invalid-cast errors before querying. */
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

/**
 * Client-contract field → column-value setter. These are the promoted columns; every other key in
 * a save payload is written to the `settings` JSONB bag (p2-schema §2c, conventions §2.6). Each
 * setter carries its own cast so the partition stays type-safe without `any`.
 */
const COLUMN_SETTERS: Record<string, (cols: Partial<ConversationInsert>, value: unknown) => void> =
  {
    title: (c, v) => {
      c.title = v as string;
    },
    endpoint: (c, v) => {
      c.endpoint = v as string | null;
    },
    endpointType: (c, v) => {
      c.endpointType = v as string | null;
    },
    model: (c, v) => {
      c.model = v as string | null;
    },
    agent_id: (c, v) => {
      c.agentId = v as string | null;
    },
    assistant_id: (c, v) => {
      c.assistantId = v as string | null;
    },
    spec: (c, v) => {
      c.spec = v as string | null;
    },
    iconURL: (c, v) => {
      c.iconUrl = v as string | null;
    },
    isArchived: (c, v) => {
      c.isArchived = v as boolean;
    },
    isTemporary: (c, v) => {
      c.isTemporary = v as boolean;
    },
    pinned: (c, v) => {
      c.pinned = v as boolean | null;
    },
    tags: (c, v) => {
      c.tags = v as string[];
    },
    chatProjectId: (c, v) => {
      c.chatProjectId = v as string | null;
    },
    files: (c, v) => {
      c.files = v as string[] | null;
    },
    expiredAt: (c, v) => {
      /** Coerce ISO/epoch imports to `Date` (mongoose-cast parity); keep an explicit null. */
      c.expiredAt = toTimestamp(v as Date | string | number | null | undefined) ?? null;
    },
  };

/** Contract keys that map to promoted columns. Everything else in a payload goes to `settings`. */
const NORMALIZED = new Set(Object.keys(COLUMN_SETTERS));

/** Keys never persisted to a column or `settings` — identity, refs, timestamps, dropped fields. */
const IGNORED_KEYS = new Set([
  '_id',
  '__v',
  'id',
  'user',
  'conversationId',
  'newConversationId',
  'messages',
  'createdAt',
  'updatedAt',
  'tenantId',
]);

interface SplitSettings {
  columns: Partial<ConversationInsert>;
  settings: Record<string, unknown>;
}

/** Partitions a save payload into promoted column values and the `settings` JSONB remainder. */
function splitSettings(data: Record<string, unknown>): SplitSettings {
  const columns: Partial<ConversationInsert> = {};
  const settings: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (IGNORED_KEYS.has(key)) {
      continue;
    }
    const setter = COLUMN_SETTERS[key];
    if (setter) {
      setter(columns, value);
      continue;
    }
    settings[key] = value;
  }
  return { columns, settings };
}

/** Builds the `settings` merge expression for an UPDATE: existing bag, right-merged, minus unsets. */
function settingsMergeExpr(settings: Record<string, unknown>, unsetKeys: string[]): SQL {
  let expr: SQL = sql`coalesce(${conversations.settings}, '{}'::jsonb)`;
  if (Object.keys(settings).length > 0) {
    expr = sql`${expr} || ${JSON.stringify(settings)}::jsonb`;
  }
  for (const key of unsetKeys) {
    expr = sql`${expr} - ${key}`;
  }
  return expr;
}

/**
 * Maps a `conversations` row to a lean, Mongo-parity document: `settings` merged under the
 * promoted columns (normalized columns win), `id`→`_id`, `user_id`→`user`, `null`s dropped.
 */
function mapConvoRow(row: ConversationRow): Record<string, unknown> {
  const settings = (row.settings ?? {}) as Record<string, unknown>;
  return stripNulls({
    ...settings,
    _id: row.id,
    conversationId: row.conversationId,
    user: row.userId,
    title: row.title,
    endpoint: row.endpoint,
    endpointType: row.endpointType,
    model: row.model,
    agent_id: row.agentId,
    assistant_id: row.assistantId,
    spec: row.spec,
    iconURL: row.iconUrl,
    isArchived: row.isArchived,
    isTemporary: row.isTemporary,
    pinned: row.pinned,
    tags: row.tags,
    chatProjectId: row.chatProjectId,
    files: row.files,
    expiredAt: row.expiredAt,
    tenantId: row.tenantId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

/** Maps a `conversations` row to the lean `IConversation` read contract. */
function toConversationDoc(row: ConversationRow): IConversation {
  return toLean<IConversation>(mapConvoRow(row));
}

/** Builds the store-agnostic search-sync doc from a persisted conversation row. */
function toConversationSearchDoc(row: ConversationRow): SearchSyncDoc {
  return {
    conversationId: row.conversationId,
    user: row.userId,
    title: row.title,
    tags: row.tags ?? undefined,
    isTemporary: row.isTemporary,
    expiredAt: row.expiredAt,
    tenantId: row.tenantId,
    updatedAt: row.updatedAt,
  };
}

/** PG retention-visibility predicate: non-temporary and not past its expiry. */
function visibleConversationCondition(): SQL {
  return and(
    eq(conversations.isTemporary, false),
    or(isNull(conversations.expiredAt), gt(conversations.expiredAt, new Date())),
  ) as SQL;
}

export interface ConversationMethods {
  getConvoFiles(conversationId: string): Promise<string[]>;
  searchConversation(conversationId: string): Promise<IConversation | null>;
  deleteNullOrEmptyConversations(): Promise<{
    conversations: DeleteResultSummary;
    messages: DeleteResultSummary;
  }>;
  saveConvo(
    ctx: { userId: string; isTemporary?: boolean; interfaceConfig?: AppConfig['interfaceConfig'] },
    data: { conversationId: string; newConversationId?: string; [key: string]: unknown },
    metadata?: {
      context?: string;
      unsetFields?: Record<string, number>;
      noUpsert?: boolean;
      createdAtOnInsert?: Date;
    },
  ): Promise<IConversation | { message: string } | null>;
  bulkSaveConvos(conversations: Array<Record<string, unknown>>): Promise<BulkWriteSummary>;
  getConvosByCursor(
    user: string,
    options?: {
      cursor?: string | null;
      limit?: number;
      isArchived?: boolean;
      tags?: string[];
      search?: string;
      sortBy?: string;
      sortDirection?: string;
      projectId?: string;
    },
  ): Promise<{ conversations: IConversation[]; nextCursor: string | null }>;
  getConvosQueried(
    user: string,
    convoIds: Array<{ conversationId: string }> | null,
    cursor?: string | null,
    limit?: number,
  ): Promise<{
    conversations: IConversation[];
    nextCursor: string | null;
    convoMap: Record<string, unknown>;
  }>;
  getConvo(user: string, conversationId: string): Promise<IConversation | null>;
  getConvoRetention(
    user: string,
    conversationId: string,
  ): Promise<Pick<IConversation, 'expiredAt'> | null>;
  getConvoTitle(user: string, conversationId: string): Promise<string | null>;
  deleteConvos(
    user: string,
    filter?: ConversationDeleteFilter,
  ): Promise<DeleteResultSummary & { messages: DeleteResultSummary; conversationIds: string[] }>;
}

export function createConversationMethods(
  messageMethods?: Pick<MessageMethods, 'getMessages' | 'deleteMessages'>,
): ConversationMethods {
  function getDeleteMessages(): MessageMethods['deleteMessages'] {
    if (!messageMethods) {
      throw new Error('Message methods not injected into conversation methods');
    }
    return messageMethods.deleteMessages;
  }

  /** True when a conversation with `conversationId` exists for `user` under a valid uuid project. */
  async function isOwnedProject(userId: string, projectId: string): Promise<boolean> {
    if (!isUuid(projectId)) {
      return false;
    }
    const rows = await getDb()
      .select({ id: chatProjects.id })
      .from(chatProjects)
      .where(and(eq(chatProjects.id, projectId), eq(chatProjects.userId, userId)))
      .limit(1);
    return rows.length > 0;
  }

  /** Reads the current `chatProjectId` of a stored conversation (or `null`). */
  async function readExistingChatProjectId(
    userId: string,
    conversationId: string,
  ): Promise<string | null> {
    const rows = await getDb()
      .select({ chatProjectId: conversations.chatProjectId })
      .from(conversations)
      .where(
        and(eq(conversations.userId, userId), eq(conversations.conversationId, conversationId)),
      )
      .limit(1);
    return rows[0]?.chatProjectId ?? null;
  }

  async function searchConversation(conversationId: string): Promise<IConversation | null> {
    try {
      const rows = await getDb()
        .select({
          id: conversations.id,
          conversationId: conversations.conversationId,
          userId: conversations.userId,
        })
        .from(conversations)
        .where(eq(conversations.conversationId, conversationId))
        .limit(1);
      if (rows.length === 0) {
        return null;
      }
      return toLean<IConversation>({
        _id: rows[0].id,
        conversationId: rows[0].conversationId,
        user: rows[0].userId,
      });
    } catch (error) {
      logger.error('[searchConversation] Error searching conversation', error);
      throw new Error('Error searching conversation');
    }
  }

  async function getConvo(user: string, conversationId: string): Promise<IConversation | null> {
    try {
      const rows = await getDb()
        .select()
        .from(conversations)
        .where(
          and(eq(conversations.userId, user), eq(conversations.conversationId, conversationId)),
        )
        .limit(1);
      return rows.length ? toConversationDoc(rows[0]) : null;
    } catch (error) {
      logger.error('[getConvo] Error getting single conversation', error);
      throw new Error('Error getting single conversation');
    }
  }

  async function getConvoRetention(
    user: string,
    conversationId: string,
  ): Promise<Pick<IConversation, 'expiredAt'> | null> {
    try {
      const rows = await getDb()
        .select({ expiredAt: conversations.expiredAt })
        .from(conversations)
        .where(
          and(eq(conversations.userId, user), eq(conversations.conversationId, conversationId)),
        )
        .limit(1);
      if (rows.length === 0) {
        return null;
      }
      return { expiredAt: rows[0].expiredAt ?? undefined } as Pick<IConversation, 'expiredAt'>;
    } catch (error) {
      logger.error('[getConvoRetention] Error getting conversation retention fields', error);
      throw new Error('Error getting conversation retention fields');
    }
  }

  /**
   * `conversation_id` is `NOT NULL` in Postgres, so the null/empty-id cleanup is unrepresentable
   * (p2-schema §3): the conversation delete is a no-op; only the orphaned-message sweep runs.
   */
  async function deleteNullOrEmptyConversations(): Promise<{
    conversations: DeleteResultSummary;
    messages: DeleteResultSummary;
  }> {
    try {
      const deleteMessages = getDeleteMessages();
      const messageDeleteResult = await deleteMessages({ nullOrEmptyConversationId: true });
      logger.info(
        `[deleteNullOrEmptyConversations] Deleted 0 conversations and ${messageDeleteResult.deletedCount} messages`,
      );
      return {
        conversations: { acknowledged: true, deletedCount: 0 },
        messages: messageDeleteResult,
      };
    } catch (error) {
      logger.error('[deleteNullOrEmptyConversations] Error deleting conversations', error);
      throw new Error('Error deleting conversations with null or empty conversationId');
    }
  }

  async function getConvoFiles(conversationId: string): Promise<string[]> {
    try {
      const rows = await getDb()
        .select({ files: conversations.files })
        .from(conversations)
        .where(eq(conversations.conversationId, conversationId))
        .limit(1);
      return rows[0]?.files ?? [];
    } catch (error) {
      logger.error('[getConvoFiles] Error getting conversation files', error);
      throw new Error('Error getting conversation files');
    }
  }

  /**
   * Applies the retention (temporary/expiry) rules to the column set, mirroring the P0 logic. Returns
   * whether this call explicitly wrote `expiredAt = NULL` (used to preserve the `expiredAt: null`
   * read contract that a bare `NULL` column can no longer distinguish from "never set").
   */
  function applyRetention(
    columns: Partial<ConversationInsert>,
    ctx: {
      isTemporary?: boolean;
      interfaceConfig?: AppConfig['interfaceConfig'];
      context?: string;
    },
  ): { wroteExpiredAtNull: boolean } {
    const { isTemporary, interfaceConfig, context } = ctx;
    const setExpiry = (): void => {
      try {
        columns.expiredAt = createTempChatExpirationDate(interfaceConfig);
      } catch (err) {
        logger.error('Error creating temporary chat expiration date:', err);
        logger.info(`---\`saveConvo\` context: ${context}`);
        columns.expiredAt = createFallbackRetentionDate();
      }
    };

    if (interfaceConfig?.retentionMode === RetentionMode.ALL) {
      if (typeof isTemporary === 'boolean') {
        columns.isTemporary = isTemporary;
      }
      setExpiry();
      return { wroteExpiredAtNull: false };
    }
    if (isTemporary === true) {
      columns.isTemporary = true;
      setExpiry();
      return { wroteExpiredAtNull: false };
    }
    if (isTemporary === false) {
      columns.isTemporary = false;
      columns.expiredAt = null;
      return { wroteExpiredAtNull: true };
    }
    return { wroteExpiredAtNull: false };
  }

  async function saveConvo(
    {
      userId,
      isTemporary,
      interfaceConfig,
    }: {
      userId: string;
      isTemporary?: boolean;
      interfaceConfig?: AppConfig['interfaceConfig'];
    },
    {
      conversationId,
      newConversationId,
      ...convo
    }: {
      conversationId: string;
      newConversationId?: string;
      [key: string]: unknown;
    },
    metadata?: {
      context?: string;
      unsetFields?: Record<string, number>;
      noUpsert?: boolean;
      createdAtOnInsert?: Date;
    },
  ): Promise<IConversation | { message: string } | null> {
    try {
      if (metadata?.context) {
        logger.debug(`[saveConvo] ${metadata.context}`);
      }

      const { columns, settings } = splitSettings(convo);
      const { wroteExpiredAtNull } = applyRetention(columns, {
        isTemporary,
        interfaceConfig,
        context: metadata?.context,
      });

      const unsetContractKeys = new Set<string>(Object.keys(metadata?.unsetFields ?? {}));

      if (Object.prototype.hasOwnProperty.call(columns, 'chatProjectId') && columns.chatProjectId) {
        const owned = await isOwnedProject(userId, columns.chatProjectId);
        if (!owned) {
          delete columns.chatProjectId;
          unsetContractKeys.add('chatProjectId');
        }
      }

      const mayChangeProjectMembership =
        Object.prototype.hasOwnProperty.call(columns, 'chatProjectId') ||
        unsetContractKeys.has('chatProjectId');
      let previousChatProjectId: string | null = null;
      if (mayChangeProjectMembership) {
        previousChatProjectId = await readExistingChatProjectId(userId, conversationId);
      }

      const settingsUnsetKeys: string[] = [];
      const updateColumns: Partial<ConversationInsert> = { ...columns };
      for (const key of unsetContractKeys) {
        if (NORMALIZED.has(key)) {
          COLUMN_SETTERS[key](updateColumns, null);
        } else if (!IGNORED_KEYS.has(key)) {
          settingsUnsetKeys.push(key);
        }
      }

      const createdAtOnInsert =
        metadata?.createdAtOnInsert instanceof Date &&
        !Number.isNaN(metadata.createdAtOnInsert.getTime())
          ? metadata.createdAtOnInsert
          : undefined;

      const settingsHasKeys = Object.keys(settings).length > 0;
      const touchesSettings = settingsHasKeys || settingsUnsetKeys.length > 0;

      const updateSet: PgUpdateSetSource<typeof conversations> = {
        ...updateColumns,
        updatedAt: new Date(),
      };
      if (touchesSettings) {
        updateSet.settings = settingsMergeExpr(settings, settingsUnsetKeys);
      }

      const renaming = newConversationId != null && newConversationId !== conversationId;
      const persistedConversationId = newConversationId || conversationId;

      let row: ConversationRow | undefined;
      let updatedExisting = false;

      if (renaming || metadata?.noUpsert === true) {
        const renameSet: PgUpdateSetSource<typeof conversations> = { ...updateSet };
        if (renaming) {
          renameSet.conversationId = persistedConversationId;
        }
        const updated = await getDb()
          .update(conversations)
          .set(renameSet)
          .where(
            and(eq(conversations.userId, userId), eq(conversations.conversationId, conversationId)),
          )
          .returning();
        row = updated[0];
        updatedExisting = updated.length > 0;
      }

      if (!row && metadata?.noUpsert === true) {
        logger.debug('[saveConvo] Conversation not found, skipping update');
        return null;
      }

      if (!row && renaming) {
        const inserted = await getDb()
          .insert(conversations)
          .values(
            buildInsertValues({
              conversationId: persistedConversationId,
              userId,
              columns,
              settingsHasKeys,
              settings,
              createdAtOnInsert,
            }),
          )
          .returning();
        row = inserted[0];
        updatedExisting = false;
      }

      if (!row) {
        const inserted = await getDb()
          .insert(conversations)
          .values(
            buildInsertValues({
              conversationId: persistedConversationId,
              userId,
              columns,
              settingsHasKeys,
              settings,
              createdAtOnInsert,
            }),
          )
          .onConflictDoUpdate({
            target: [conversations.conversationId, conversations.userId, conversations.tenantId],
            set: updateSet,
          })
          .returning({
            ...getTableColumns(conversations),
            wasUpdated: sql<boolean>`xmax::text::bigint <> 0`,
          });
        const [returnedRow] = inserted;
        row = returnedRow;
        updatedExisting = returnedRow?.wasUpdated ?? false;
      }

      if (!row) {
        logger.debug('[saveConvo] Conversation not found, skipping update');
        return null;
      }

      await syncConversationToSearch(toConversationSearchDoc(row));

      const doc = mapConvoRow(row);
      /**
       * A bare `NULL` `expired_at` cannot distinguish "explicitly non-temporary" (read contract:
       * `expiredAt: null`) from "never set" (`expiredAt` absent). Re-add the literal only when this
       * save set it null, or when updating an existing non-temporary conversation.
       */
      if (
        row.expiredAt == null &&
        row.isTemporary === false &&
        (wroteExpiredAtNull || updatedExisting)
      ) {
        doc.expiredAt = null;
      }
      const savedConvo = toLean<IConversation>(doc);

      await refreshProjectStatsAfterSave(userId, row, {
        previousChatProjectId,
        mayChangeProjectMembership,
        updatedExisting,
        wroteIsTemporary: columns.isTemporary !== undefined,
        wroteIsArchived: columns.isArchived !== undefined,
        wroteExpiredAt:
          Object.prototype.hasOwnProperty.call(convo, 'expiredAt') || wroteExpiredAtNull,
        unsetIsArchived: unsetContractKeys.has('isArchived'),
        unsetIsTemporary: unsetContractKeys.has('isTemporary'),
        unsetExpiredAt: unsetContractKeys.has('expiredAt'),
      });

      return savedConvo;
    } catch (error) {
      logger.error('[saveConvo] Error saving conversation', error);
      if (metadata?.context) {
        logger.info(`[saveConvo] ${metadata.context}`);
      }
      return { message: 'Error saving conversation' };
    }
  }

  /** Recomputes/increments chat-project stats after a save, mirroring the P0 branching. */
  async function refreshProjectStatsAfterSave(
    userId: string,
    row: ConversationRow,
    flags: {
      previousChatProjectId: string | null;
      mayChangeProjectMembership: boolean;
      updatedExisting: boolean;
      wroteIsTemporary: boolean;
      wroteIsArchived: boolean;
      wroteExpiredAt: boolean;
      unsetIsArchived: boolean;
      unsetIsTemporary: boolean;
      unsetExpiredAt: boolean;
    },
  ): Promise<void> {
    const newChatProjectId = row.chatProjectId ?? null;
    const projectMembershipChanged = flags.previousChatProjectId !== newChatProjectId;

    if (projectMembershipChanged && flags.previousChatProjectId) {
      await refreshChatProjectStatsForUser(userId, flags.previousChatProjectId);
    }

    if (!row.chatProjectId) {
      return;
    }

    const isRetentionVisibilityUpdate =
      flags.wroteIsTemporary ||
      flags.wroteExpiredAt ||
      flags.unsetIsTemporary ||
      flags.unsetExpiredAt;
    const isConversationHidden =
      row.isArchived === true ||
      row.isTemporary === true ||
      (row.expiredAt != null && new Date(row.expiredAt).getTime() <= Date.now());
    const shouldRefreshProjectStats =
      projectMembershipChanged ||
      flags.wroteIsArchived ||
      flags.unsetIsArchived ||
      isRetentionVisibilityUpdate ||
      isConversationHidden;

    if (shouldRefreshProjectStats) {
      await refreshChatProjectStatsForUser(userId, row.chatProjectId);
      return;
    }
    await updateChatProjectLastConversationForUser(
      userId,
      row.chatProjectId,
      { conversationId: row.conversationId, createdAt: row.createdAt, updatedAt: row.updatedAt },
      !flags.updatedExisting,
    );
  }

  async function bulkSaveConvos(
    convosToSave: Array<Record<string, unknown>>,
  ): Promise<BulkWriteSummary> {
    try {
      const candidatePairs = new Map<string, { user: string; projectId: string }>();
      for (const convo of convosToSave) {
        if (
          typeof convo.user === 'string' &&
          typeof convo.chatProjectId === 'string' &&
          isUuid(convo.chatProjectId)
        ) {
          candidatePairs.set(`${convo.user}:${convo.chatProjectId}`, {
            user: convo.user,
            projectId: convo.chatProjectId,
          });
        }
      }

      const ownedProjects = new Set<string>();
      await Promise.all(
        [...candidatePairs.values()].map(async ({ user, projectId }) => {
          if (await isOwnedProject(user, projectId)) {
            ownedProjects.add(`${user}:${projectId}`);
          }
        }),
      );

      const conversationPairs = convosToSave
        .filter((c) => typeof c.user === 'string' && typeof c.conversationId === 'string')
        .map((c) => ({ user: c.user as string, conversationId: c.conversationId as string }));
      const previousProjectByConversation = new Map<string, string>();
      if (conversationPairs.length > 0) {
        const existing = await getDb()
          .select({
            userId: conversations.userId,
            conversationId: conversations.conversationId,
            chatProjectId: conversations.chatProjectId,
          })
          .from(conversations)
          .where(
            or(
              ...conversationPairs.map((p) =>
                and(
                  eq(conversations.userId, p.user),
                  eq(conversations.conversationId, p.conversationId),
                ),
              ),
            ),
          );
        for (const doc of existing) {
          if (doc.chatProjectId) {
            previousProjectByConversation.set(
              `${doc.userId}:${doc.conversationId}`,
              doc.chatProjectId,
            );
          }
        }
      }

      const affectedProjectStats = new Map<string, { user: string; projectId: string }>();
      let matchedCount = 0;
      let insertedCount = 0;

      for (const convo of convosToSave) {
        const user = typeof convo.user === 'string' ? convo.user : undefined;
        const conversationId =
          typeof convo.conversationId === 'string' ? convo.conversationId : undefined;
        if (!user || !conversationId || !isUuid(conversationId)) {
          continue;
        }

        const sanitized = { ...convo };
        if (typeof sanitized.chatProjectId === 'string') {
          if (ownedProjects.has(`${user}:${sanitized.chatProjectId}`)) {
            affectedProjectStats.set(`${user}:${sanitized.chatProjectId}`, {
              user,
              projectId: sanitized.chatProjectId,
            });
          } else {
            sanitized.chatProjectId = null;
          }
        }

        const newProjectId =
          typeof sanitized.chatProjectId === 'string' ? sanitized.chatProjectId : null;
        const previousProjectId = previousProjectByConversation.get(`${user}:${conversationId}`);
        if (previousProjectId && previousProjectId !== newProjectId) {
          affectedProjectStats.set(`${user}:${previousProjectId}`, {
            user,
            projectId: previousProjectId,
          });
        }

        const wasInserted = await upsertBulkConvo(user, conversationId, sanitized);
        if (wasInserted) {
          insertedCount += 1;
        } else {
          matchedCount += 1;
        }
      }

      await Promise.all(
        [...affectedProjectStats.values()].map(({ user, projectId }) =>
          refreshChatProjectStatsForUser(user, projectId),
        ),
      );

      return {
        insertedCount,
        matchedCount,
        modifiedCount: matchedCount,
        deletedCount: 0,
        upsertedCount: insertedCount,
      };
    } catch (error) {
      logger.error('[bulkSaveConvos] Error saving conversations in bulk', error);
      throw new Error('Failed to save conversations in bulk.');
    }
  }

  /** Upserts one bulk conversation row, preserving caller timestamps; resolves to `true` on insert. */
  async function upsertBulkConvo(
    userId: string,
    conversationId: string,
    convo: Record<string, unknown>,
  ): Promise<boolean> {
    const { columns, settings } = splitSettings(convo);
    const settingsHasKeys = Object.keys(settings).length > 0;
    const createdAt = toTimestamp(convo.createdAt as Date | string | number | null | undefined);
    const updatedAt = toTimestamp(convo.updatedAt as Date | string | number | null | undefined);

    const insertValues = buildInsertValues({
      conversationId,
      userId,
      columns,
      settingsHasKeys,
      settings,
      createdAtOnInsert: createdAt,
    });
    if (updatedAt) {
      insertValues.updatedAt = updatedAt;
    }

    const updateSet: PgUpdateSetSource<typeof conversations> = { ...columns };
    if (settingsHasKeys) {
      updateSet.settings = settingsMergeExpr(settings, []);
    }
    /** Bulk import preserves caller timestamps (no `$onUpdate` bump). */
    updateSet.updatedAt = updatedAt ?? new Date();

    const rows = await getDb()
      .insert(conversations)
      .values(insertValues)
      .onConflictDoUpdate({
        target: [conversations.conversationId, conversations.userId, conversations.tenantId],
        set: updateSet,
      })
      .returning({
        ...getTableColumns(conversations),
        wasUpdated: sql<boolean>`xmax::text::bigint <> 0`,
      });
    const [row] = rows;
    if (row) {
      await syncConversationToSearch(toConversationSearchDoc(row));
    }
    return row?.wasUpdated === false;
  }

  async function getConvosByCursor(
    user: string,
    {
      cursor,
      limit = 25,
      isArchived = false,
      tags,
      search,
      sortBy = 'updatedAt',
      sortDirection = 'desc',
      projectId,
    }: {
      cursor?: string | null;
      limit?: number;
      isArchived?: boolean;
      tags?: string[];
      search?: string;
      sortBy?: string;
      sortDirection?: string;
      projectId?: string;
    } = {},
  ): Promise<{ conversations: IConversation[]; nextCursor: string | null }> {
    const validSortFields = new Set(['title', 'createdAt', 'updatedAt']);
    if (!validSortFields.has(sortBy)) {
      throw new Error(
        `Invalid sortBy field: ${sortBy}. Must be one of title, createdAt, updatedAt`,
      );
    }
    const finalSortDirection = sortDirection === 'asc' ? 'asc' : 'desc';

    const conds: SQL[] = [eq(conversations.userId, user)];
    conds.push(eq(conversations.isArchived, isArchived === true));

    if (Array.isArray(tags) && tags.length > 0) {
      conds.push(arrayOverlaps(conversations.tags, tags));
    }

    if (projectId === 'unassigned') {
      conds.push(isNull(conversations.chatProjectId));
    } else if (projectId) {
      conds.push(eq(conversations.chatProjectId, projectId));
    }

    conds.push(visibleConversationCondition());

    if (search) {
      let matchingIds: string[];
      try {
        matchingIds = await searchConversationsIndex(search, { user });
      } catch (error) {
        logger.error('[getConvosByCursor] Error during search', error);
        throw new Error('Error during search');
      }
      if (!matchingIds.length) {
        return { conversations: [], nextCursor: null };
      }
      conds.push(inArray(conversations.conversationId, matchingIds));
    }

    const sortColumnByField: Record<string, AnyPgColumn> = {
      title: conversations.title,
      createdAt: conversations.createdAt,
      updatedAt: conversations.updatedAt,
    };
    const sortColumn: AnyPgColumn = sortColumnByField[sortBy];
    const cmp = finalSortDirection === 'asc' ? gt : lt;

    if (cursor) {
      const keyset = decodeCursor(cursor, sortBy);
      if (keyset) {
        conds.push(
          or(
            cmp(sortColumn, keyset.primary),
            and(eq(sortColumn, keyset.primary), cmp(conversations.updatedAt, keyset.secondary)),
            and(
              eq(sortColumn, keyset.primary),
              eq(conversations.updatedAt, keyset.secondary),
              gt(conversations.id, keyset.id),
            ),
          ) as SQL,
        );
      }
    }

    const dirFn = finalSortDirection === 'asc' ? asc : desc;
    const orderBy: SQL[] = [dirFn(sortColumn)];
    if (sortBy !== 'updatedAt') {
      orderBy.push(dirFn(conversations.updatedAt));
    }
    orderBy.push(asc(conversations.id));

    try {
      const rows = await getDb()
        .select({
          id: conversations.id,
          conversationId: conversations.conversationId,
          endpoint: conversations.endpoint,
          title: conversations.title,
          createdAt: conversations.createdAt,
          updatedAt: conversations.updatedAt,
          userId: conversations.userId,
          model: conversations.model,
          agentId: conversations.agentId,
          assistantId: conversations.assistantId,
          spec: conversations.spec,
          iconUrl: conversations.iconUrl,
          chatProjectId: conversations.chatProjectId,
          pinned: conversations.pinned,
        })
        .from(conversations)
        .where(and(...conds))
        .orderBy(...orderBy)
        .limit(limit + 1);

      let nextCursor: string | null = null;
      if (rows.length > limit) {
        rows.pop();
        const last = rows[rows.length - 1];
        let primary: string;
        if (sortBy === 'title') {
          primary = last.title;
        } else if (sortBy === 'createdAt') {
          primary = new Date(last.createdAt ?? 0).toISOString();
        } else {
          primary = new Date(last.updatedAt ?? 0).toISOString();
        }
        nextCursor = Buffer.from(
          JSON.stringify({
            primary,
            secondary: new Date(last.updatedAt ?? 0).toISOString(),
            id: last.id,
          }),
        ).toString('base64');
      }

      const docs = rows.map((row) =>
        toLean<IConversation>(
          stripNulls({
            _id: row.id,
            conversationId: row.conversationId,
            endpoint: row.endpoint,
            title: row.title,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            user: row.userId,
            model: row.model,
            agent_id: row.agentId,
            assistant_id: row.assistantId,
            spec: row.spec,
            iconURL: row.iconUrl,
            chatProjectId: row.chatProjectId,
            pinned: row.pinned,
          }),
        ),
      );

      return { conversations: docs, nextCursor };
    } catch (error) {
      logger.error('[getConvosByCursor] Error getting conversations', error);
      throw new Error('Error getting conversations');
    }
  }

  async function getConvosQueried(
    user: string,
    convoIds: Array<{ conversationId: string }> | null,
    cursor: string | null = null,
    limit = 25,
  ): Promise<{
    conversations: IConversation[];
    nextCursor: string | null;
    convoMap: Record<string, unknown>;
  }> {
    try {
      if (!convoIds?.length) {
        return { conversations: [], nextCursor: null, convoMap: {} };
      }
      const conversationIds = convoIds.map((convo) => convo.conversationId);

      const rows = await getDb()
        .select()
        .from(conversations)
        .where(
          and(
            eq(conversations.userId, user),
            inArray(conversations.conversationId, conversationIds),
            visibleConversationCondition(),
          ),
        )
        .orderBy(desc(conversations.updatedAt));

      let filtered = rows;
      if (cursor && cursor !== 'start') {
        const cursorDate = new Date(cursor);
        filtered = rows.filter((row) => new Date(row.updatedAt ?? 0) < cursorDate);
      }

      const limited = filtered.slice(0, limit + 1);
      let nextCursor: string | null = null;
      if (limited.length > limit) {
        limited.pop();
        nextCursor = new Date(limited[limited.length - 1].updatedAt ?? 0).toISOString();
      }

      const convoMap: Record<string, unknown> = {};
      const docs = limited.map((row) => {
        const doc = toConversationDoc(row);
        convoMap[row.conversationId] = doc;
        return doc;
      });

      return { conversations: docs, nextCursor, convoMap };
    } catch (error) {
      logger.error('[getConvosQueried] Error getting conversations', error);
      throw new Error('Error fetching conversations');
    }
  }

  async function getConvoTitle(user: string, conversationId: string): Promise<string | null> {
    try {
      const convo = await getConvo(user, conversationId);
      if (convo && !convo.title) {
        return null;
      }
      return convo?.title || 'New Chat';
    } catch (error) {
      logger.error('[getConvoTitle] Error getting conversation title', error);
      throw new Error('Error getting conversation title');
    }
  }

  async function deleteConvos(
    user: string,
    filter: ConversationDeleteFilter = {},
  ): Promise<DeleteResultSummary & { messages: DeleteResultSummary; conversationIds: string[] }> {
    try {
      const deleteMessages = getDeleteMessages();
      const conds: SQL[] = [eq(conversations.userId, user)];
      if (filter.conversationId != null) {
        conds.push(eq(conversations.conversationId, filter.conversationId));
      }

      const deleted = await getDb()
        .delete(conversations)
        .where(and(...conds))
        .returning({
          conversationId: conversations.conversationId,
          chatProjectId: conversations.chatProjectId,
          tags: conversations.tags,
        });

      const conversationIds = deleted.map((d) => d.conversationId);
      if (!conversationIds.length) {
        throw new Error('Conversation not found or already deleted.');
      }

      const projectIds = new Set(
        deleted.map((d) => d.chatProjectId).filter((id): id is string => Boolean(id)),
      );

      /** One decrement per (conversation, distinct tag). */
      const tagDecrements: string[] = [];
      for (const d of deleted) {
        if (!d.tags?.length) {
          continue;
        }
        for (const tag of new Set(d.tags)) {
          tagDecrements.push(tag);
        }
      }

      /**
       * Ownership rule (§3.3): purge only `convos_search` here; the paired `deleteMessages` call
       * below purges `messages_search` — never both tables from one method (prevents double
       * lightweight DELETEs on the same conversation ids).
       */
      await purgeConversationsFromSearch(conversationIds);
      await decrementTagCounts(user, tagDecrements);

      let deleteMessagesResult: DeleteResultSummary = { acknowledged: false, deletedCount: 0 };
      try {
        deleteMessagesResult = await deleteMessages({ conversationIds, user });
      } catch (error) {
        logger.error('[deleteConvos] Conversations deleted but message cleanup failed', error);
      }

      if (projectIds.size > 0) {
        try {
          await Promise.all(
            [...projectIds].map((projectId) => refreshChatProjectStatsForUser(user, projectId)),
          );
        } catch (error) {
          logger.error('[deleteConvos] Conversations deleted but stats refresh failed', error);
        }
      }

      return {
        acknowledged: true,
        deletedCount: conversationIds.length,
        messages: deleteMessagesResult,
        conversationIds,
      };
    } catch (error) {
      logger.error('[deleteConvos] Error deleting conversations and messages', error);
      throw error;
    }
  }

  return {
    getConvoFiles,
    searchConversation,
    deleteNullOrEmptyConversations,
    saveConvo,
    bulkSaveConvos,
    getConvosByCursor,
    getConvosQueried,
    getConvo,
    getConvoRetention,
    getConvoTitle,
    deleteConvos,
  };
}

/** Assembles the INSERT `.values()` payload shared by the upsert and rename-insert paths. */
function buildInsertValues(params: {
  conversationId: string;
  userId: string;
  columns: Partial<ConversationInsert>;
  settingsHasKeys: boolean;
  settings: Record<string, unknown>;
  createdAtOnInsert?: Date;
}): ConversationInsertValue {
  const { conversationId, userId, columns, settingsHasKeys, settings, createdAtOnInsert } = params;
  const values: ConversationInsertValue = {
    ...columns,
    id: newId(),
    conversationId,
    userId,
    tenantId: getInsertTenantId(),
  };
  if (settingsHasKeys) {
    values.settings = sql`${JSON.stringify(settings)}::jsonb`;
  }
  if (createdAtOnInsert) {
    values.createdAt = createdAtOnInsert;
    values.updatedAt = new Date();
  }
  return values;
}

/** Decodes a base64-JSON cursor into typed keyset bounds (title string or `Date` primary). */
function decodeCursor(
  cursor: string,
  sortBy: string,
): { primary: string | Date; secondary: Date; id: string } | null {
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64').toString()) as {
      primary: string;
      secondary: string;
      id: string;
    };
    if (!decoded.id) {
      return null;
    }
    const primary: string | Date = sortBy === 'title' ? decoded.primary : new Date(decoded.primary);
    return { primary, secondary: new Date(decoded.secondary), id: decoded.id };
  } catch {
    logger.warn('[getConvosByCursor] Invalid cursor format, starting from beginning');
    return null;
  }
}
