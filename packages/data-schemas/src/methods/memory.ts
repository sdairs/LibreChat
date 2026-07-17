import { and, asc, eq, isNull } from 'drizzle-orm';

import type { Types } from 'mongoose';
import type * as t from '~/types';

import { getDb, getInsertTenantId, newId, stripNulls } from '~/db';
import { memories } from '~/db/schema';
import logger from '~/config/winston';

type MemoryRow = typeof memories.$inferSelect;

/** Formats a date in YYYY-MM-DD format */
const formatDate = (date: Date): string => {
  return date.toISOString().split('T')[0];
};

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a PG row is mapped to the lean-doc shape here and
 * presented as the P0 client-contract type (string ids at runtime, which is what consumers read).
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/** Maps a `memories` row to the lean `IMemoryEntryLean` read contract (`_id`/`userId` strings). */
function toMemoryDoc(row: MemoryRow): t.IMemoryEntryLean {
  return toLean<t.IMemoryEntryLean>(
    stripNulls({
      _id: row.id,
      userId: row.userId,
      key: row.key,
      value: row.value,
      agentId: row.agentId,
      tokenCount: row.tokenCount,
      updated_at: row.updatedAt,
    }),
  );
}

/**
 * Partition predicate. `agentId` null/omitted matches only the shared personal pool (`agent_id IS
 * NULL`); a value matches that agent's partition. Mirrors the Mongo `{ agentId: agentId ?? null }`
 * filter (pre-partition entries with an absent `agent_id` remain in the personal pool).
 */
const partitionCondition = (agentId?: string) =>
  agentId == null ? isNull(memories.agentId) : eq(memories.agentId, agentId);

// Factory function that takes mongoose instance and returns the methods
export function createMemoryMethods(_mongoose: typeof import('mongoose')): {
  setMemory: ({
    userId,
    key,
    value,
    tokenCount,
    agentId,
  }: t.SetMemoryParams) => Promise<t.MemoryResult>;
  createMemory: ({
    userId,
    key,
    value,
    tokenCount,
    agentId,
  }: t.SetMemoryParams) => Promise<t.MemoryResult>;
  deleteMemory: ({ userId, key, agentId }: t.DeleteMemoryParams) => Promise<t.MemoryResult>;
  getAllUserMemories: (userId: string | Types.ObjectId) => Promise<t.IMemoryEntryLean[]>;
  getUserMemories: ({ userId, agentId }: t.GetUserMemoriesParams) => Promise<t.IMemoryEntryLean[]>;
  getFormattedMemories: ({
    userId,
    agentId,
  }: t.GetFormattedMemoriesParams) => Promise<t.FormattedMemoriesResult>;
  deleteAllUserMemories: (userId: string | Types.ObjectId) => Promise<number>;
} {
  /**
   * Creates a new memory entry for a user.
   * Throws an error if a memory with the same key already exists in the partition.
   */
  async function createMemory({
    userId,
    key,
    value,
    tokenCount = 0,
    agentId,
  }: t.SetMemoryParams): Promise<t.MemoryResult> {
    try {
      if (key?.toLowerCase() === 'nothing') {
        return { ok: false };
      }

      const uid = String(userId);
      const db = getDb();
      const [existing] = await db
        .select({ id: memories.id })
        .from(memories)
        .where(and(eq(memories.userId, uid), eq(memories.key, key), partitionCondition(agentId)))
        .limit(1);
      if (existing) {
        throw new Error('Memory with this key already exists');
      }

      await db.insert(memories).values({
        id: newId(),
        userId: uid,
        key,
        value,
        tokenCount,
        agentId: agentId ?? null,
        tenantId: getInsertTenantId(),
      });

      return { ok: true };
    } catch (error) {
      throw new Error(
        `Failed to create memory: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /**
   * Sets or updates a memory entry for a user via `INSERT … ON CONFLICT … DO UPDATE` on the
   * `(user_id, agent_id, key, tenant_id)` NULLS-NOT-DISTINCT unique (a nullable `agent_id` cannot
   * create a duplicate row — the Mongo upsert filter provided this dedup previously).
   */
  async function setMemory({
    userId,
    key,
    value,
    tokenCount = 0,
    agentId,
  }: t.SetMemoryParams): Promise<t.MemoryResult> {
    try {
      if (key?.toLowerCase() === 'nothing') {
        return { ok: false };
      }

      await getDb()
        .insert(memories)
        .values({
          id: newId(),
          userId: String(userId),
          key,
          value,
          tokenCount,
          agentId: agentId ?? null,
          tenantId: getInsertTenantId(),
        })
        .onConflictDoUpdate({
          target: [memories.userId, memories.agentId, memories.key, memories.tenantId],
          set: { value, tokenCount, updatedAt: new Date() },
        });

      return { ok: true };
    } catch (error) {
      throw new Error(
        `Failed to set memory: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /**
   * Deletes a specific memory entry for a user within a partition.
   */
  async function deleteMemory({
    userId,
    key,
    agentId,
  }: t.DeleteMemoryParams): Promise<t.MemoryResult> {
    try {
      const deleted = await getDb()
        .delete(memories)
        .where(
          and(
            eq(memories.userId, String(userId)),
            eq(memories.key, key),
            partitionCondition(agentId),
          ),
        )
        .returning({ id: memories.id });
      return { ok: deleted.length > 0 };
    } catch (error) {
      throw new Error(
        `Failed to delete memory: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /**
   * Gets all memory entries for a user across every partition
   */
  async function getAllUserMemories(
    userId: string | Types.ObjectId,
  ): Promise<t.IMemoryEntryLean[]> {
    try {
      const rows = await getDb()
        .select()
        .from(memories)
        .where(eq(memories.userId, String(userId)))
        .orderBy(asc(memories.createdAt));
      return rows.map(toMemoryDoc);
    } catch (error) {
      throw new Error(
        `Failed to get all memories: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /**
   * Gets a user's memory entries for a single partition
   * (the shared personal pool when `agentId` is omitted)
   */
  async function getUserMemories({
    userId,
    agentId,
  }: t.GetUserMemoriesParams): Promise<t.IMemoryEntryLean[]> {
    try {
      const rows = await getDb()
        .select()
        .from(memories)
        .where(and(eq(memories.userId, String(userId)), partitionCondition(agentId)))
        .orderBy(asc(memories.createdAt));
      return rows.map(toMemoryDoc);
    } catch (error) {
      throw new Error(
        `Failed to get memories: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /**
   * Gets and formats a partition's memories for a user in two different formats
   */
  async function getFormattedMemories({
    userId,
    agentId,
  }: t.GetFormattedMemoriesParams): Promise<t.FormattedMemoriesResult> {
    try {
      const memoryList = await getUserMemories({ userId, agentId });

      if (!memoryList || memoryList.length === 0) {
        return { withKeys: '', withoutKeys: '', totalTokens: 0 };
      }

      const sortedMemories = memoryList.sort(
        (a, b) => new Date(a.updated_at!).getTime() - new Date(b.updated_at!).getTime(),
      );

      const totalTokens = sortedMemories.reduce((sum, memory) => {
        return sum + (memory.tokenCount || 0);
      }, 0);

      const withKeys = sortedMemories
        .map((memory, index) => {
          const date = formatDate(new Date(memory.updated_at!));
          const tokenInfo = memory.tokenCount ? ` [${memory.tokenCount} tokens]` : '';
          return `${index + 1}. [${date}]. ["key": "${memory.key}"]${tokenInfo}. ["value": "${memory.value}"]`;
        })
        .join('\n\n');

      const withoutKeys = sortedMemories
        .map((memory, index) => {
          const date = formatDate(new Date(memory.updated_at!));
          return `${index + 1}. [${date}]. ${memory.value}`;
        })
        .join('\n\n');

      return { withKeys, withoutKeys, totalTokens };
    } catch (error) {
      logger.error('Failed to get formatted memories:', error);
      return { withKeys: '', withoutKeys: '', totalTokens: 0 };
    }
  }

  /**
   * Deletes all memory entries for a user
   */
  async function deleteAllUserMemories(userId: string | Types.ObjectId): Promise<number> {
    try {
      const deleted = await getDb()
        .delete(memories)
        .where(eq(memories.userId, String(userId)))
        .returning({ id: memories.id });
      return deleted.length;
    } catch (error) {
      throw new Error(
        `Failed to delete all user memories: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  return {
    setMemory,
    createMemory,
    deleteMemory,
    getAllUserMemories,
    getUserMemories,
    getFormattedMemories,
    deleteAllUserMemories,
  };
}

export type MemoryMethods = ReturnType<typeof createMemoryMethods>;
