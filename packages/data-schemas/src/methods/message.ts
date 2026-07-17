import { and, asc, desc, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import { parseTextParts, RetentionMode } from 'librechat-data-provider';

import type { SQL } from 'drizzle-orm';
import type { AnyPgColumn, PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { AppConfig, BulkWriteSummary, DeleteResultSummary, IMessage } from '~/types';
import type { SearchIndexOptions, SearchSyncDoc } from '~/clickhouse';

import {
  searchMessagesIndex,
  syncMessagesToSearch,
  removeMessagesFromSearch,
  purgeConversationsFromSearch,
} from '~/clickhouse';
import { createTempChatExpirationDate } from '~/utils/tempChatRetention';
import { createFallbackRetentionDate } from '~/utils/retention';
import { getDb, getInsertTenantId, newId, stripNulls, toTimestamp } from '~/db';
import { messages } from '~/db/schema';
import logger from '~/config/winston';

/** Simple UUID v4 regex to replace zod validation */
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type MessageRow = typeof messages.$inferSelect;
type MessageInsert = typeof messages.$inferInsert;

interface MessageQueryOptions {
  limit?: number;
  sort?: Record<string, 1 | -1> | false;
}

/** Typed filter for reading messages. */
export interface MessageQueryFilter {
  user?: string;
  conversationId?: string;
  messageId?: string;
  messageIds?: string[];
  parentMessageId?: string;
}

/** Typed filter for deleting messages. */
export interface MessageDeleteFilter {
  user?: string;
  conversationId?: string;
  conversationIds?: string[];
  messageId?: string;
  unfinished?: boolean;
  /** Matches messages whose `conversationId` is null, empty, or absent. Unrepresentable in PG. */
  nullOrEmptyConversationId?: boolean;
}

/** Sortable message columns for reads and cursor pagination. */
const SORT_COLUMNS: Record<string, AnyPgColumn> = {
  createdAt: messages.createdAt,
  updatedAt: messages.updatedAt,
  endpoint: messages.endpoint,
};

/** True when a sort field addresses a `Date` column (cursor values are ISO-encoded, ms precision). */
function isDateSortField(field: string): boolean {
  return field === 'createdAt' || field === 'updatedAt';
}

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a PG row is mapped to the lean-doc shape and
 * presented as the frozen `IMessage` contract (a mongoose `Document` subtype at the type level;
 * a plain object with string ids at runtime, which is what the frozen surface consumers read).
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/**
 * Maps a `messages` row to the lean `IMessage` read contract: `id`→`_id` (uuid string),
 * `user_id`→`user`, column↔contract renames (`finish_reason`, `thread_id`, `iconURL`), `Date`
 * objects preserved, `null`s dropped. `search_text` is internal (CH hedge) and never surfaced.
 */
function toMessageDoc(row: MessageRow): IMessage {
  return toLean<IMessage>(
    stripNulls({
      _id: row.id,
      messageId: row.messageId,
      conversationId: row.conversationId,
      user: row.userId,
      parentMessageId: row.parentMessageId,
      model: row.model,
      endpoint: row.endpoint,
      sender: row.sender,
      text: row.text,
      summary: row.summary,
      tokenCount: row.tokenCount,
      summaryTokenCount: row.summaryTokenCount,
      isCreatedByUser: row.isCreatedByUser,
      isTemporary: row.isTemporary,
      unfinished: row.unfinished,
      error: row.error,
      finish_reason: row.finishReason,
      feedback: row.feedback as IMessage['feedback'],
      files: row.files as IMessage['files'],
      content: row.content as IMessage['content'],
      attachments: row.attachments as IMessage['attachments'],
      metadata: row.metadata as IMessage['metadata'],
      contextMeta: row.contextMeta as IMessage['contextMeta'],
      thread_id: row.threadId,
      iconURL: row.iconUrl,
      manualSkills: row.manualSkills,
      alwaysAppliedSkills: row.alwaysAppliedSkills,
      quotes: row.quotes,
      addedConvo: row.addedConvo,
      expiredAt: row.expiredAt,
      tenantId: row.tenantId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

/**
 * Builds the store-agnostic search-sync doc from a persisted row. `text` is the `search_text`
 * column (already content-flattened at write), so `content` is omitted — the sync helper indexes
 * `text` verbatim without re-flattening.
 */
function toSearchDoc(row: MessageRow): SearchSyncDoc {
  return {
    messageId: row.messageId,
    conversationId: row.conversationId,
    user: row.userId,
    sender: row.sender ?? undefined,
    text: row.searchText ?? undefined,
    unfinished: row.unfinished,
    isTemporary: row.isTemporary,
    expiredAt: row.expiredAt,
    tenantId: row.tenantId,
    updatedAt: row.updatedAt,
  };
}

/**
 * Derives the self-contained `search_text` projection: flatten content parts (steered words
 * included) when `content` is an array, else the plain `text`. Returns `undefined` when neither
 * field is part of the write (leave column as-is).
 */
function deriveSearchText(params: Partial<IMessage>): string | null | undefined {
  const content: unknown = params.content;
  if (Array.isArray(content)) {
    return parseTextParts(content, false, { includeSteer: true });
  }
  if (params.text !== undefined) {
    return params.text ?? null;
  }
  return undefined;
}

/** Copies writable `IMessage` fields onto a column payload (retention/keys handled by callers). */
function toMessageColumns(params: Partial<IMessage>): Partial<MessageInsert> {
  const cols: Partial<MessageInsert> = {};
  if (params.parentMessageId !== undefined) {
    cols.parentMessageId = params.parentMessageId;
  }
  if (params.model !== undefined) {
    cols.model = params.model;
  }
  if (params.endpoint !== undefined) {
    cols.endpoint = params.endpoint;
  }
  if (params.sender !== undefined) {
    cols.sender = params.sender;
  }
  if (params.text !== undefined) {
    cols.text = params.text;
  }
  if (params.summary !== undefined) {
    cols.summary = params.summary;
  }
  if (params.tokenCount !== undefined) {
    cols.tokenCount = params.tokenCount;
  }
  if (params.summaryTokenCount !== undefined) {
    cols.summaryTokenCount = params.summaryTokenCount;
  }
  if (params.isCreatedByUser !== undefined) {
    cols.isCreatedByUser = params.isCreatedByUser;
  }
  if (params.unfinished !== undefined) {
    cols.unfinished = params.unfinished;
  }
  if (params.error !== undefined) {
    cols.error = params.error;
  }
  if (params.finish_reason !== undefined) {
    cols.finishReason = params.finish_reason;
  }
  if (params.feedback !== undefined) {
    cols.feedback = params.feedback;
  }
  if (params.files !== undefined) {
    cols.files = params.files;
  }
  if (params.content !== undefined) {
    cols.content = params.content;
  }
  if (params.attachments !== undefined) {
    cols.attachments = params.attachments;
  }
  if (params.metadata !== undefined) {
    cols.metadata = params.metadata;
  }
  if (params.contextMeta !== undefined) {
    cols.contextMeta = params.contextMeta;
  }
  if (params.thread_id !== undefined) {
    cols.threadId = params.thread_id;
  }
  if (params.iconURL !== undefined) {
    cols.iconUrl = params.iconURL;
  }
  if (params.manualSkills !== undefined) {
    cols.manualSkills = params.manualSkills;
  }
  if (params.alwaysAppliedSkills !== undefined) {
    cols.alwaysAppliedSkills = params.alwaysAppliedSkills;
  }
  if (params.quotes !== undefined) {
    cols.quotes = params.quotes;
  }
  if (params.addedConvo !== undefined) {
    cols.addedConvo = params.addedConvo;
  }
  const searchText = deriveSearchText(params);
  if (searchText !== undefined) {
    cols.searchText = searchText;
  }
  return cols;
}

interface ParsedProjection {
  includes: Set<string>;
  excludes: Set<string>;
}

/** Parses a Mongo field-selection string into include/exclude token sets (`__v` ignored). */
function parseSelect(select: string): ParsedProjection {
  const includes = new Set<string>();
  const excludes = new Set<string>();
  for (const token of select.split(/\s+/)) {
    if (!token || token === '__v' || token === '+__v' || token === '-__v') {
      continue;
    }
    if (token.startsWith('-')) {
      excludes.add(token.slice(1));
    } else {
      includes.add(token.startsWith('+') ? token.slice(1) : token);
    }
  }
  return { includes, excludes };
}

/**
 * Applies a Mongo field-selection spec to an already-mapped doc: inclusion keeps `_id` plus the
 * named fields (minus any explicit `-field`), exclusion drops the named fields. No-op without spec.
 */
function applySelect(doc: IMessage, select?: string): void {
  if (!select) {
    return;
  }
  const { includes, excludes } = parseSelect(select);
  if (includes.size > 0) {
    const keep = new Set<string>(['_id', ...includes]);
    for (const field of excludes) {
      keep.delete(field);
    }
    for (const key of Object.keys(doc)) {
      if (!keep.has(key)) {
        delete doc[key as keyof IMessage];
      }
    }
    return;
  }
  for (const field of excludes) {
    delete doc[field as keyof IMessage];
  }
}

/** Builds the `WHERE` conditions for a message read filter. */
function readConditions(filter: MessageQueryFilter): SQL[] {
  const conds: SQL[] = [];
  if (filter.user != null) {
    conds.push(eq(messages.userId, filter.user));
  }
  if (filter.conversationId != null) {
    conds.push(eq(messages.conversationId, filter.conversationId));
  }
  if (filter.parentMessageId != null) {
    conds.push(eq(messages.parentMessageId, filter.parentMessageId));
  }
  if (filter.messageIds != null) {
    conds.push(inArray(messages.messageId, filter.messageIds));
  } else if (filter.messageId != null) {
    conds.push(eq(messages.messageId, filter.messageId));
  }
  return conds;
}

/** Builds the `WHERE` conditions for a message delete filter. */
function deleteConditions(filter: MessageDeleteFilter): SQL[] {
  const conds: SQL[] = [];
  if (filter.user != null) {
    conds.push(eq(messages.userId, filter.user));
  }
  if (filter.conversationIds != null) {
    conds.push(inArray(messages.conversationId, filter.conversationIds));
  } else if (filter.conversationId != null) {
    conds.push(eq(messages.conversationId, filter.conversationId));
  }
  if (filter.messageId != null) {
    conds.push(eq(messages.messageId, filter.messageId));
  }
  if (filter.unfinished != null) {
    conds.push(eq(messages.unfinished, filter.unfinished));
  }
  if (filter.nullOrEmptyConversationId) {
    /** `conversation_id` is NOT NULL uuid — the null/empty branch matches nothing in PG. */
    conds.push(sql`false`);
  }
  return conds;
}

/** Maps a Mongo `{ field: 1 | -1 }` sort into drizzle `ORDER BY` terms (unknown fields skipped). */
function sortToOrderBy(sort: Record<string, 1 | -1>): SQL[] {
  const terms: SQL[] = [];
  for (const [field, direction] of Object.entries(sort)) {
    const column = SORT_COLUMNS[field];
    if (!column) {
      continue;
    }
    terms.push(direction === 1 ? asc(column) : desc(column));
  }
  return terms;
}

export interface MessageMethods {
  saveMessage(
    ctx: { userId: string; isTemporary?: boolean; interfaceConfig?: AppConfig['interfaceConfig'] },
    params: Partial<IMessage> & { newMessageId?: string },
    metadata?: { context?: string },
  ): Promise<IMessage | null | undefined>;
  bulkSaveMessages(
    messages: Array<Partial<IMessage>>,
    overrideTimestamp?: boolean,
  ): Promise<BulkWriteSummary>;
  recordMessage(params: {
    user: string;
    endpoint?: string;
    messageId: string;
    conversationId?: string;
    parentMessageId?: string;
    [key: string]: unknown;
  }): Promise<IMessage | null>;
  updateMessageText(userId: string, params: { messageId: string; text: string }): Promise<void>;
  updateMessage(
    userId: string,
    message: Partial<IMessage> & { newMessageId?: string },
    metadata?: { context?: string },
  ): Promise<Partial<IMessage>>;
  deleteMessagesSince(
    userId: string,
    params: { messageId: string; conversationId: string },
  ): Promise<DeleteResultSummary | undefined>;
  getMessages(
    filter: MessageQueryFilter,
    select?: string,
    options?: MessageQueryOptions,
  ): Promise<IMessage[]>;
  getMessage(params: { user: string; messageId: string }): Promise<IMessage | null>;
  getMessagesByCursor(
    filter: MessageQueryFilter,
    options?: {
      sortField?: string;
      sortOrder?: 1 | -1;
      limit?: number;
      cursor?: string | null;
    },
  ): Promise<{ messages: IMessage[]; nextCursor: string | null }>;
  searchMessages(
    query: string,
    searchOptions: SearchIndexOptions,
    hydrate?: boolean,
  ): Promise<unknown>;
  deleteMessages(filter: MessageDeleteFilter): Promise<DeleteResultSummary>;
}

export function createMessageMethods(): MessageMethods {
  /** Computes the retention deadline, falling back to a default date on failure. */
  function computeExpiration(
    interfaceConfig: AppConfig['interfaceConfig'] | undefined,
    context?: string,
  ): Date {
    try {
      return createTempChatExpirationDate(interfaceConfig);
    } catch (err) {
      logger.error('Error creating temporary chat expiration date:', err);
      logger.info(`---\`saveMessage\` context: ${context}`);
      return createFallbackRetentionDate();
    }
  }

  /**
   * Saves a message via `INSERT … ON CONFLICT (message_id, user_id, tenant_id) DO UPDATE`
   * (replaces the Mongo dup-key-11000 upsert-race fallback, p2-schema §3). Retention flags follow
   * the P0 semantics: `isTemporary`/`expiredAt` are only written when explicitly determined, so a
   * conflicting update preserves the stored values when they are omitted (NOT NULL defaults cover
   * the insert path — the legacy `$isDefault` follow-up write is deleted, §5).
   */
  async function saveMessage(
    {
      userId,
      isTemporary,
      interfaceConfig,
    }: {
      userId: string;
      isTemporary?: boolean;
      interfaceConfig?: AppConfig['interfaceConfig'];
    },
    params: Partial<IMessage> & { newMessageId?: string },
    metadata?: { context?: string },
  ): Promise<IMessage | null | undefined> {
    if (!userId) {
      throw new Error('User not authenticated');
    }

    const conversationId = params.conversationId;
    if (!conversationId || !UUID_REGEX.test(conversationId)) {
      logger.warn(
        `Invalid conversation ID: ${conversationId} (context: ${metadata?.context ?? 'n/a'})`,
      );
      return;
    }

    try {
      const messageId = params.newMessageId || params.messageId;
      if (params.tokenCount != null && isNaN(params.tokenCount)) {
        logger.warn(
          `Resetting invalid \`tokenCount\` for message \`${params.messageId}\`: ${params.tokenCount}`,
        );
        logger.info(`---\`saveMessage\` context: ${metadata?.context}`);
        params = { ...params, tokenCount: 0 };
      }

      const cols = toMessageColumns(params);

      let isTemp: boolean | undefined;
      let expired: Date | null | undefined;
      if (interfaceConfig?.retentionMode === RetentionMode.ALL) {
        if (typeof isTemporary === 'boolean') {
          isTemp = isTemporary;
        }
        expired = computeExpiration(interfaceConfig, metadata?.context);
      } else if (isTemporary === true) {
        isTemp = true;
        expired = computeExpiration(interfaceConfig, metadata?.context);
      } else if (isTemporary === false) {
        isTemp = false;
        expired = null;
      }

      const setValues: Partial<MessageInsert> = { ...cols };
      if (isTemp !== undefined) {
        setValues.isTemporary = isTemp;
      }
      if (expired !== undefined) {
        setValues.expiredAt = expired;
      }

      const [row] = await getDb()
        .insert(messages)
        .values({
          ...setValues,
          id: newId(),
          messageId: messageId as string,
          conversationId,
          userId,
          tenantId: getInsertTenantId(),
        })
        .onConflictDoUpdate({
          target: [messages.messageId, messages.userId, messages.tenantId],
          set: setValues,
        })
        .returning();

      const savedMessage = toMessageDoc(row);
      /** `expiredAt: null` is part of the read contract after an explicit un-temporary save. */
      if (expired === null) {
        savedMessage.expiredAt = null;
      }
      await syncMessagesToSearch([toSearchDoc(row)]);
      return savedMessage;
    } catch (err: unknown) {
      logger.error('Error saving message:', err);
      logger.info(`---\`saveMessage\` context: ${metadata?.context}`);
      throw err;
    }
  }

  /**
   * Saves multiple messages via a single multi-row `INSERT … ON CONFLICT DO UPDATE`. When
   * `overrideTimestamp` is set, explicit `created_at`/`updated_at` from the docs are used (import
   * pipeline); otherwise timestamps default and `updated_at` bumps on conflict.
   */
  async function bulkSaveMessages(
    docs: Array<Partial<IMessage>>,
    overrideTimestamp = false,
  ): Promise<BulkWriteSummary> {
    const empty: BulkWriteSummary = {
      insertedCount: 0,
      matchedCount: 0,
      modifiedCount: 0,
      deletedCount: 0,
      upsertedCount: 0,
    };
    if (!docs.length) {
      return empty;
    }
    try {
      const tenantId = getInsertTenantId();
      const values = docs.map((doc): MessageInsert => {
        const row: MessageInsert = {
          ...toMessageColumns(doc),
          id: newId(),
          messageId: doc.messageId as string,
          userId: doc.user as string,
          conversationId: doc.conversationId as string,
          tenantId,
        };
        if (doc.isTemporary !== undefined) {
          row.isTemporary = doc.isTemporary;
        }
        if (doc.expiredAt !== undefined) {
          /** `expiredAt: null` (un-temporary) is a real value; coerce strings, keep null as null. */
          row.expiredAt = toTimestamp(doc.expiredAt) ?? null;
        }
        if (overrideTimestamp) {
          const createdAt = toTimestamp(doc.createdAt);
          if (createdAt !== undefined) {
            row.createdAt = createdAt;
          }
          const updatedAt = toTimestamp(doc.updatedAt);
          if (updatedAt !== undefined) {
            row.updatedAt = updatedAt;
          }
        }
        return row;
      });

      const set: PgUpdateSetSource<typeof messages> = {};
      for (const column of BULK_UPSERT_COLUMNS) {
        set[column] = sql`excluded.${sql.identifier(messages[column].name)}`;
      }
      set.updatedAt = sql`excluded.updated_at`;

      const rows = await getDb()
        .insert(messages)
        .values(values)
        .onConflictDoUpdate({
          target: [messages.messageId, messages.userId, messages.tenantId],
          set,
        })
        .returning();
      await syncMessagesToSearch(rows.map(toSearchDoc));
      const affected = rows.length;
      return { ...empty, upsertedCount: affected, modifiedCount: affected };
    } catch (err) {
      logger.error('Error saving messages in bulk:', err);
      throw err;
    }
  }

  /**
   * Records a message (no UUID validation) via the same upsert as {@link saveMessage} without the
   * temporary-retention handling.
   */
  async function recordMessage({
    user,
    endpoint,
    messageId,
    conversationId,
    parentMessageId,
    ...rest
  }: {
    user: string;
    endpoint?: string;
    messageId: string;
    conversationId?: string;
    parentMessageId?: string;
    [key: string]: unknown;
  }): Promise<IMessage | null> {
    try {
      const params = { endpoint, parentMessageId, ...rest } as Partial<IMessage>;
      const cols = toMessageColumns(params);
      const [row] = await getDb()
        .insert(messages)
        .values({
          ...cols,
          id: newId(),
          messageId,
          userId: user,
          conversationId: conversationId as string,
          tenantId: getInsertTenantId(),
        })
        .onConflictDoUpdate({
          target: [messages.messageId, messages.userId, messages.tenantId],
          set: cols,
        })
        .returning();
      await syncMessagesToSearch([toSearchDoc(row)]);
      return toMessageDoc(row);
    } catch (err) {
      logger.error('Error recording message:', err);
      throw err;
    }
  }

  /**
   * Updates the text (and derived search text) of a message, then dual-writes the new body to
   * search. Closes the P2 gap where the mongoose-era `post('updateOne')` hook synced but the ported
   * bare UPDATE did not.
   */
  async function updateMessageText(
    userId: string,
    { messageId, text }: { messageId: string; text: string },
  ): Promise<void> {
    try {
      const [row] = await getDb()
        .update(messages)
        .set({ text, searchText: text })
        .where(and(eq(messages.messageId, messageId), eq(messages.userId, userId)))
        .returning();
      if (row) {
        await syncMessagesToSearch([toSearchDoc(row)]);
      }
    } catch (err) {
      logger.error('Error updating message text:', err);
      throw err;
    }
  }

  /**
   * Updates a message (owner-scoped) and returns sanitized fields. `expired_at`/`is_temporary`
   * are never touched here (retention is a save-time concern). A miss throws, matching the P0
   * `findOneAndUpdate(new:true)` not-authorized contract.
   */
  async function updateMessage(
    userId: string,
    message: Partial<IMessage> & { messageId: string; newMessageId?: string },
    metadata?: { context?: string },
  ): Promise<Partial<IMessage>> {
    try {
      const { messageId } = message;
      const cols = toMessageColumns(message);
      const [row] = await getDb()
        .update(messages)
        .set(cols)
        .where(and(eq(messages.messageId, messageId), eq(messages.userId, userId)))
        .returning();

      if (!row) {
        throw new Error('Message not found or user not authorized.');
      }

      await syncMessagesToSearch([toSearchDoc(row)]);

      return {
        messageId: row.messageId,
        conversationId: row.conversationId,
        parentMessageId: row.parentMessageId ?? undefined,
        sender: row.sender ?? undefined,
        text: row.text ?? undefined,
        isCreatedByUser: row.isCreatedByUser,
        tokenCount: row.tokenCount ?? undefined,
        feedback: (row.feedback as IMessage['feedback']) ?? undefined,
        endpoint: row.endpoint ?? undefined,
      };
    } catch (err) {
      logger.error('Error updating message:', err);
      if (metadata?.context) {
        logger.info(`---\`updateMessage\` context: ${metadata.context}`);
      }
      throw err;
    }
  }

  /**
   * Deletes a conversation's messages created after a given anchor message, scoped to the owner.
   * `DELETE … RETURNING message_id` feeds the search removal (may now run after the DB delete, §5).
   * Returns `undefined` when the anchor is not found for this user.
   */
  async function deleteMessagesSince(
    userId: string,
    { messageId, conversationId }: { messageId: string; conversationId: string },
  ): Promise<DeleteResultSummary | undefined> {
    try {
      const db = getDb();
      const [anchor] = await db
        .select({ createdAt: messages.createdAt })
        .from(messages)
        .where(and(eq(messages.messageId, messageId), eq(messages.userId, userId)))
        .limit(1);

      if (!anchor) {
        return undefined;
      }

      const deleted = await db
        .delete(messages)
        .where(
          and(
            eq(messages.conversationId, conversationId),
            eq(messages.userId, userId),
            gt(messages.createdAt, anchor.createdAt),
          ),
        )
        .returning({
          messageId: messages.messageId,
          conversationId: messages.conversationId,
          userId: messages.userId,
        });

      await removeMessagesFromSearch(deleted);
      return { acknowledged: true, deletedCount: deleted.length };
    } catch (err) {
      logger.error('Error deleting messages:', err);
      throw err;
    }
  }

  /** Retrieves messages matching a filter, with optional projection and sort/limit. */
  async function getMessages(
    filter: MessageQueryFilter,
    select?: string,
    options: MessageQueryOptions = {},
  ): Promise<IMessage[]> {
    try {
      const conds = readConditions(filter);
      let query = getDb()
        .select()
        .from(messages)
        .where(conds.length ? and(...conds) : undefined)
        .$dynamic();

      if (options.sort !== false) {
        const orderBy = sortToOrderBy(options.sort ?? { createdAt: 1 });
        if (orderBy.length > 0) {
          query = query.orderBy(...orderBy);
        }
      }
      if (options.limit != null && options.limit > 0) {
        query = query.limit(options.limit);
      }

      const rows = await query;
      return rows.map((row) => {
        const doc = toMessageDoc(row);
        applySelect(doc, select);
        return doc;
      });
    } catch (err) {
      logger.error('Error getting messages:', err);
      throw err;
    }
  }

  /** Retrieves a single owner-scoped message, or `null`. */
  async function getMessage({
    user,
    messageId,
  }: {
    user: string;
    messageId: string;
  }): Promise<IMessage | null> {
    try {
      const [row] = await getDb()
        .select()
        .from(messages)
        .where(and(eq(messages.userId, user), eq(messages.messageId, messageId)))
        .limit(1);
      return row ? toMessageDoc(row) : null;
    } catch (err) {
      logger.error('Error getting message:', err);
      throw err;
    }
  }

  /**
   * Deletes messages matching a filter and mirrors the removal into `messages_search` (§3.3 split):
   * a whole-conversation delete (only `conversationId(s)`, no `messageId`/`unfinished` narrowing)
   * purges `messages_search` by `conversation_id` (the sanctioned bulk lightweight DELETE); every
   * other filter tombstones the exact rows via their `RETURNING` keys (`messageId, conversationId,
   * userId`). Ownership rule: this method purges only `messages_search`, never `convos_search`.
   */
  async function deleteMessages(filter: MessageDeleteFilter): Promise<DeleteResultSummary> {
    try {
      const conversationIds =
        filter.conversationIds ?? (filter.conversationId != null ? [filter.conversationId] : []);
      const conversationScoped =
        conversationIds.length > 0 &&
        filter.messageId == null &&
        filter.unfinished == null &&
        !filter.nullOrEmptyConversationId;

      const conds = deleteConditions(filter);
      if (conversationScoped) {
        const deleted = await getDb()
          .delete(messages)
          .where(conds.length ? and(...conds) : undefined)
          .returning({ messageId: messages.messageId });
        await purgeConversationsFromSearch(conversationIds, { messagesOnly: true });
        return { acknowledged: true, deletedCount: deleted.length };
      }

      const deleted = await getDb()
        .delete(messages)
        .where(conds.length ? and(...conds) : undefined)
        .returning({
          messageId: messages.messageId,
          conversationId: messages.conversationId,
          userId: messages.userId,
        });
      await removeMessagesFromSearch(deleted);
      return { acknowledged: true, deletedCount: deleted.length };
    } catch (err) {
      logger.error('Error deleting messages:', err);
      throw err;
    }
  }

  /**
   * Retrieves paginated messages with a single-field keyset cursor (p2-schema §1.8). The cursor
   * carries full millisecond precision for `Date` sort fields (sanctioned behavior change, §8) —
   * ISO-encoded on the way out, parsed back to a `Date` for the comparison.
   */
  async function getMessagesByCursor(
    filter: MessageQueryFilter,
    options: {
      sortField?: string;
      sortOrder?: 1 | -1;
      limit?: number;
      cursor?: string | null;
    } = {},
  ): Promise<{ messages: IMessage[]; nextCursor: string | null }> {
    const { sortField = 'createdAt', sortOrder = -1, limit = 25, cursor } = options;
    const column = SORT_COLUMNS[sortField] ?? messages.createdAt;
    const dateSort = isDateSortField(sortField);

    const conds = readConditions(filter);
    if (cursor) {
      const value = dateSort ? new Date(cursor) : cursor;
      conds.push(sortOrder === 1 ? gt(column, value) : lt(column, value));
    }

    const rows = await getDb()
      .select()
      .from(messages)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(sortOrder === 1 ? asc(column) : desc(column))
      .limit(limit + 1);

    let nextCursor: string | null = null;
    if (rows.length > limit) {
      rows.pop();
      const last = rows[rows.length - 1];
      const cursorValue = dateSort
        ? (last[sortField as 'createdAt' | 'updatedAt'] as Date | null)
        : last.endpoint;
      nextCursor =
        dateSort && cursorValue instanceof Date
          ? cursorValue.toISOString()
          : String(cursorValue ?? '');
    }

    return { messages: rows.map(toMessageDoc), nextCursor };
  }

  /**
   * Full-text message search. Resolves matching `messageId`s from the search index (ids-only
   * semantics, §5) and rehydrates the rows from Postgres. `nextCursor` stays `null` (p2-schema
   * §1.8). The `hydrate` flag is retained for signature parity; the DAL always hydrates from PG.
   */
  async function searchMessages(
    query: string,
    searchOptions: SearchIndexOptions,
    _hydrate?: boolean,
  ): Promise<unknown> {
    const messageIds = await searchMessagesIndex(query, searchOptions);
    if (messageIds.length === 0) {
      return { hits: [], nextCursor: null };
    }
    const hits = await getMessages({ messageIds });
    return { hits, nextCursor: null };
  }

  return {
    saveMessage,
    bulkSaveMessages,
    recordMessage,
    updateMessageText,
    updateMessage,
    deleteMessagesSince,
    getMessages,
    getMessage,
    getMessagesByCursor,
    searchMessages,
    deleteMessages,
  };
}

/** Columns copied to `excluded.<col>` on a bulk upsert conflict (keys/tenant/timestamps excluded). */
const BULK_UPSERT_COLUMNS = [
  'conversationId',
  'parentMessageId',
  'model',
  'endpoint',
  'sender',
  'text',
  'summary',
  'searchText',
  'tokenCount',
  'summaryTokenCount',
  'isCreatedByUser',
  'isTemporary',
  'unfinished',
  'error',
  'finishReason',
  'feedback',
  'files',
  'content',
  'attachments',
  'metadata',
  'contextMeta',
  'threadId',
  'iconUrl',
  'manualSkills',
  'alwaysAppliedSkills',
  'quotes',
  'addedConvo',
  'expiredAt',
] as const satisfies ReadonlyArray<keyof typeof messages.$inferSelect>;
