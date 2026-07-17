import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';

import type { FlattenMaps, Types } from 'mongoose';
import type { SQL } from 'drizzle-orm';

import { getDb, getInsertTenantId, stripNulls } from '~/db';
import { conversations, conversationTags } from '~/db/schema';
import logger from '~/config/winston';

type ConversationTagRow = typeof conversationTags.$inferSelect;

/** Frozen lean read contract for a conversation tag (`_id` string at runtime, ObjectId at type). */
type LeanConversationTag = FlattenMaps<{
  [x: string]: unknown;
  user: string;
  tag: string;
  description?: string | undefined;
  position: number;
  count: number;
  createdAt?: Date | undefined;
}> & {
  _id: Types.ObjectId;
} & {
  __v: number;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuidString = (value: string): boolean => UUID_RE.test(value);

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a PG row mapped to the lean-doc shape is presented
 * as the frozen client-contract type (`_id` typed as `ObjectId`, a plain string at runtime).
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/** Maps a `conversation_tags` row to the lean read contract (`_id` string, `user` ref). */
function toConversationTagDoc(row: ConversationTagRow): LeanConversationTag {
  return toLean<LeanConversationTag>(
    stripNulls({
      _id: row.id,
      user: row.userId,
      tag: row.tag,
      description: row.description,
      count: row.count,
      position: row.position,
      tenantId: row.tenantId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

/**
 * Atomically decrements tag counts for a user. Each entry in `tags` counts as a single decrement,
 * so callers must dedupe tags per conversation before flattening to avoid double-decrementing a
 * conversation's duplicate tag entries. Counts are clamped at zero (`GREATEST(0, …)`) to tolerate
 * any pre-existing drift. Errors are swallowed (best-effort, mirrors the former bulk-write catch).
 *
 * Exported standalone and invoked from `conversation.ts` `deleteConvos` — the leading store handle
 * param is retained (unused) so that cross-domain call seam stays byte-identical.
 */
export async function decrementTagCounts(
  _mongoose: typeof import('mongoose'),
  user: string,
  tags: string[],
): Promise<void> {
  if (!tags.length) {
    return;
  }

  const decrementByTag = new Map<string, number>();
  for (const tag of tags) {
    if (!tag) {
      continue;
    }
    decrementByTag.set(tag, (decrementByTag.get(tag) ?? 0) + 1);
  }

  if (decrementByTag.size === 0) {
    return;
  }

  try {
    const db = getDb();
    for (const [tag, amount] of decrementByTag) {
      await db
        .update(conversationTags)
        .set({ count: sql`GREATEST(0, ${conversationTags.count} - ${amount})` })
        .where(and(eq(conversationTags.userId, user), eq(conversationTags.tag, tag)));
    }
  } catch (error) {
    logger.error('[decrementTagCounts] Error decrementing tag counts', error);
  }
}

export function createConversationTagMethods(_mongoose: typeof import('mongoose')): {
  getConversationTags: (user: string) => Promise<LeanConversationTag[]>;
  createConversationTag: (
    user: string,
    data: {
      tag: string;
      description?: string;
      addToConversation?: boolean;
      conversationId?: string;
    },
  ) => Promise<LeanConversationTag | null>;
  updateConversationTag: (
    user: string,
    oldTag: string,
    data: { tag?: string; description?: string; position?: number },
  ) => Promise<LeanConversationTag | null>;
  deleteConversationTag: (user: string, tag: string) => Promise<LeanConversationTag | null>;
  deleteConversationTags: (filter: Record<string, unknown>) => Promise<number>;
  bulkIncrementTagCounts: (user: string, tags: string[]) => Promise<void>;
  updateTagsForConversation: (
    user: string,
    conversationId: string,
    tags: string[],
  ) => Promise<string[]>;
} {
  /** Retrieves all conversation tags for a user, ordered by position ascending. */
  async function getConversationTags(user: string): Promise<LeanConversationTag[]> {
    try {
      const rows = await getDb()
        .select()
        .from(conversationTags)
        .where(eq(conversationTags.userId, user))
        .orderBy(asc(conversationTags.position));
      return rows.map(toConversationTagDoc);
    } catch (error) {
      logger.error('[getConversationTags] Error getting conversation tags', error);
      throw new Error('Error getting conversation tags');
    }
  }

  /**
   * Creates a new conversation tag. Existing tags short-circuit (returned as-is, without touching
   * the conversation). New tags take the next position and upsert on `(tag, user_id, tenant_id)`.
   */
  async function createConversationTag(
    user: string,
    data: {
      tag: string;
      description?: string;
      addToConversation?: boolean;
      conversationId?: string;
    },
  ): Promise<LeanConversationTag | null> {
    try {
      const db = getDb();
      const { tag, description, addToConversation, conversationId } = data;

      const [existing] = await db
        .select()
        .from(conversationTags)
        .where(and(eq(conversationTags.userId, user), eq(conversationTags.tag, tag)))
        .limit(1);
      if (existing) {
        return toConversationTagDoc(existing);
      }

      const [maxRow] = await db
        .select({ position: conversationTags.position })
        .from(conversationTags)
        .where(eq(conversationTags.userId, user))
        .orderBy(desc(conversationTags.position))
        .limit(1);
      const position = (maxRow?.position ?? 0) + 1;
      const count = addToConversation ? 1 : 0;

      const [row] = await db
        .insert(conversationTags)
        .values({
          tag,
          userId: user,
          count,
          position,
          description: description ?? null,
          tenantId: getInsertTenantId(),
        })
        .onConflictDoUpdate({
          target: [conversationTags.tag, conversationTags.userId, conversationTags.tenantId],
          set: { count, position, description: description ?? null },
        })
        .returning();

      if (addToConversation && conversationId && isUuidString(conversationId)) {
        await db
          .update(conversations)
          .set({
            tags: sql`CASE WHEN ${tag} = ANY(${conversations.tags}) THEN ${conversations.tags} ELSE array_append(${conversations.tags}, ${tag}) END`,
          })
          .where(
            and(eq(conversations.userId, user), eq(conversations.conversationId, conversationId)),
          );
      }

      return toConversationTagDoc(row);
    } catch (error) {
      logger.error('[createConversationTag] Error creating conversation tag', error);
      throw new Error('Error creating conversation tag');
    }
  }

  /** Shifts sibling positions when a tag moves, mirroring the Mongo range `$inc` shift. */
  async function adjustPositions(
    user: string,
    oldPosition: number,
    newPosition: number,
  ): Promise<void> {
    if (oldPosition === newPosition) {
      return;
    }

    const db = getDb();
    if (oldPosition < newPosition) {
      await db
        .update(conversationTags)
        .set({ position: sql`${conversationTags.position} - 1` })
        .where(
          and(
            eq(conversationTags.userId, user),
            gt(conversationTags.position, oldPosition),
            sql`${conversationTags.position} <= ${newPosition}`,
          ),
        );
      return;
    }

    await db
      .update(conversationTags)
      .set({ position: sql`${conversationTags.position} + 1` })
      .where(
        and(
          eq(conversationTags.userId, user),
          sql`${conversationTags.position} >= ${newPosition}`,
          sql`${conversationTags.position} < ${oldPosition}`,
        ),
      );
  }

  /** Updates an existing conversation tag (rename, description, and/or reposition). */
  async function updateConversationTag(
    user: string,
    oldTag: string,
    data: { tag?: string; description?: string; position?: number },
  ): Promise<LeanConversationTag | null> {
    try {
      const db = getDb();
      const { tag: newTag, description, position } = data;

      const [existing] = await db
        .select()
        .from(conversationTags)
        .where(and(eq(conversationTags.userId, user), eq(conversationTags.tag, oldTag)))
        .limit(1);
      if (!existing) {
        return null;
      }

      if (newTag && newTag !== oldTag) {
        const [conflict] = await db
          .select({ id: conversationTags.id })
          .from(conversationTags)
          .where(and(eq(conversationTags.userId, user), eq(conversationTags.tag, newTag)))
          .limit(1);
        if (conflict) {
          throw new Error('Tag already exists');
        }

        await db
          .update(conversations)
          .set({ tags: sql`array_replace(${conversations.tags}, ${oldTag}, ${newTag})` })
          .where(and(eq(conversations.userId, user), sql`${oldTag} = ANY(${conversations.tags})`));
      }

      const set: Partial<typeof conversationTags.$inferInsert> = {};
      if (newTag) {
        set.tag = newTag;
      }
      if (description !== undefined) {
        set.description = description;
      }
      if (position !== undefined) {
        await adjustPositions(user, existing.position, position);
        set.position = position;
      }

      if (Object.keys(set).length === 0) {
        return toConversationTagDoc(existing);
      }

      const [row] = await db
        .update(conversationTags)
        .set(set)
        .where(and(eq(conversationTags.userId, user), eq(conversationTags.tag, oldTag)))
        .returning();
      return row ? toConversationTagDoc(row) : null;
    } catch (error) {
      logger.error('[updateConversationTag] Error updating conversation tag', error);
      throw new Error('Error updating conversation tag');
    }
  }

  /** Deletes a tag, strips it from every conversation, and closes the position gap. */
  async function deleteConversationTag(
    user: string,
    tag: string,
  ): Promise<LeanConversationTag | null> {
    try {
      const db = getDb();
      const [deletedTag] = await db
        .delete(conversationTags)
        .where(and(eq(conversationTags.userId, user), eq(conversationTags.tag, tag)))
        .returning();
      if (!deletedTag) {
        return null;
      }

      await db
        .update(conversations)
        .set({ tags: sql`array_remove(${conversations.tags}, ${tag})` })
        .where(and(eq(conversations.userId, user), sql`${tag} = ANY(${conversations.tags})`));

      await db
        .update(conversationTags)
        .set({ position: sql`${conversationTags.position} - 1` })
        .where(
          and(
            eq(conversationTags.userId, user),
            gt(conversationTags.position, deletedTag.position),
          ),
        );

      return toConversationTagDoc(deletedTag);
    } catch (error) {
      logger.error('[deleteConversationTag] Error deleting conversation tag', error);
      throw new Error('Error deleting conversation tag');
    }
  }

  /**
   * Reconciles a conversation's tags: increments (upsert) newly-added tags, decrements removed
   * ones (existing rows only, no clamp — matching the former bulk-write), then writes the tag set.
   */
  async function updateTagsForConversation(
    user: string,
    conversationId: string,
    tags: string[],
  ): Promise<string[]> {
    try {
      const db = getDb();
      if (!isUuidString(conversationId)) {
        throw new Error('Conversation not found');
      }

      const [conversation] = await db
        .select({ tags: conversations.tags })
        .from(conversations)
        .where(
          and(eq(conversations.userId, user), eq(conversations.conversationId, conversationId)),
        )
        .limit(1);
      if (!conversation) {
        throw new Error('Conversation not found');
      }

      const oldTags = new Set<string>(conversation.tags ?? []);
      const newTags = new Set(tags);
      const addedTags = [...newTags].filter((tag) => !oldTags.has(tag));
      const removedTags = [...oldTags].filter((tag) => !newTags.has(tag));

      for (const tag of addedTags) {
        await db
          .insert(conversationTags)
          .values({ tag, userId: user, count: 1, tenantId: getInsertTenantId() })
          .onConflictDoUpdate({
            target: [conversationTags.tag, conversationTags.userId, conversationTags.tenantId],
            set: { count: sql`${conversationTags.count} + 1` },
          });
      }

      for (const tag of removedTags) {
        await db
          .update(conversationTags)
          .set({ count: sql`${conversationTags.count} - 1` })
          .where(and(eq(conversationTags.userId, user), eq(conversationTags.tag, tag)));
      }

      const [updated] = await db
        .update(conversations)
        .set({ tags: [...newTags] })
        .where(
          and(eq(conversations.userId, user), eq(conversations.conversationId, conversationId)),
        )
        .returning({ tags: conversations.tags });

      return updated.tags;
    } catch (error) {
      logger.error('[updateTagsForConversation] Error updating tags', error);
      throw new Error('Error updating tags for conversation');
    }
  }

  /** Increments tag counts for existing tags only (no upsert). Errors are swallowed. */
  async function bulkIncrementTagCounts(user: string, tags: string[]): Promise<void> {
    if (!tags || tags.length === 0) {
      return;
    }

    try {
      const uniqueTags = [...new Set(tags.filter(Boolean))];
      if (uniqueTags.length === 0) {
        return;
      }

      const result = await getDb()
        .update(conversationTags)
        .set({ count: sql`${conversationTags.count} + 1` })
        .where(and(eq(conversationTags.userId, user), inArray(conversationTags.tag, uniqueTags)));
      const modifiedCount = result.rowCount ?? 0;
      if (modifiedCount > 0) {
        logger.debug(`user: ${user} | Incremented tag counts - modified ${modifiedCount} tags`);
      }
    } catch (error) {
      logger.error('[bulkIncrementTagCounts] Error incrementing tag counts', error);
    }
  }

  /** Deletes all conversation tags matching the given filter (`user` / `tag`). */
  async function deleteConversationTags(filter: Record<string, unknown>): Promise<number> {
    try {
      const conditions: SQL[] = [];
      if (typeof filter.user === 'string') {
        conditions.push(eq(conversationTags.userId, filter.user));
      }
      if (typeof filter.tag === 'string') {
        conditions.push(eq(conversationTags.tag, filter.tag));
      }
      const result = await getDb()
        .delete(conversationTags)
        .where(conditions.length ? and(...conditions) : undefined);
      return result.rowCount ?? 0;
    } catch (error) {
      logger.error('[deleteConversationTags] Error deleting conversation tags', error);
      throw new Error('Error deleting conversation tags');
    }
  }

  return {
    getConversationTags,
    createConversationTag,
    updateConversationTag,
    deleteConversationTag,
    deleteConversationTags,
    bulkIncrementTagCounts,
    updateTagsForConversation,
  };
}

export type ConversationTagMethods = ReturnType<typeof createConversationTagMethods>;
