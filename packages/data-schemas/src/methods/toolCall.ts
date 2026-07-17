import { and, eq } from 'drizzle-orm';

import type { TAttachment } from 'librechat-data-provider';
import type { SQL } from 'drizzle-orm';
import type { DeleteResultSummary } from '~/types';

import { getDb, getInsertTenantId, newId, stripNulls } from '~/db';
import { toolCalls } from '~/db/schema';

/** Lean read/write contract for a tool call (`_id` string, `user` ref). */
export interface IToolCallData {
  _id?: string;
  conversationId?: string;
  messageId?: string;
  toolId?: string;
  user?: string;
  result?: unknown;
  attachments?: TAttachment[];
  blockIndex?: number;
  partIndex?: number;
  expiredAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
  tenantId?: string;
  [key: string]: unknown;
}

type ToolCallRow = typeof toolCalls.$inferSelect;
type ToolCallInsert = typeof toolCalls.$inferInsert;

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a mapped PG row (plain object with string ids) is
 * presented as the frozen client-contract type.
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/** Maps a `tool_calls` row to the lean read contract (`_id` string, `user` ref, nulls dropped). */
function toToolCallDoc(row: ToolCallRow): IToolCallData {
  return toLean<IToolCallData>(
    stripNulls({
      _id: row.id,
      conversationId: row.conversationId,
      messageId: row.messageId,
      toolId: row.toolId,
      user: row.userId,
      result: row.result,
      attachments: row.attachments,
      blockIndex: row.blockIndex,
      partIndex: row.partIndex,
      expiredAt: row.expiredAt,
      tenantId: row.tenantId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

/** Partitions a partial update into the tool-call columns it sets (skips absent fields). */
function mapUpdateColumns(data: Partial<IToolCallData>): Partial<ToolCallInsert> {
  const cols: Partial<ToolCallInsert> = {};
  if (data.conversationId !== undefined) {
    cols.conversationId = data.conversationId;
  }
  if (data.messageId !== undefined) {
    cols.messageId = data.messageId;
  }
  if (data.toolId !== undefined) {
    cols.toolId = data.toolId;
  }
  if (data.result !== undefined) {
    cols.result = data.result;
  }
  if (data.attachments !== undefined) {
    cols.attachments = data.attachments;
  }
  if (data.blockIndex !== undefined) {
    cols.blockIndex = data.blockIndex;
  }
  if (data.partIndex !== undefined) {
    cols.partIndex = data.partIndex;
  }
  if (data.expiredAt !== undefined) {
    cols.expiredAt = data.expiredAt;
  }
  return cols;
}

export function createToolCallMethods(_mongoose: typeof import('mongoose')): {
  createToolCall: (toolCallData: IToolCallData) => Promise<IToolCallData>;
  updateToolCall: (id: string, updateData: Partial<IToolCallData>) => Promise<IToolCallData | null>;
  deleteToolCalls: (userId: string, conversationId?: string) => Promise<DeleteResultSummary>;
  getToolCallById: (id: string) => Promise<IToolCallData | null>;
  getToolCallsByConvo: (conversationId: string, userId: string) => Promise<IToolCallData[]>;
  getToolCallsByMessage: (messageId: string, userId: string) => Promise<IToolCallData[]>;
} {
  /** Create a new tool call. */
  async function createToolCall(toolCallData: IToolCallData): Promise<IToolCallData> {
    try {
      const [row] = await getDb()
        .insert(toolCalls)
        .values({
          conversationId: toolCallData.conversationId as string,
          messageId: toolCallData.messageId as string,
          toolId: toolCallData.toolId as string,
          userId: String(toolCallData.user),
          result: toolCallData.result ?? null,
          attachments: toolCallData.attachments ?? null,
          blockIndex: toolCallData.blockIndex ?? null,
          partIndex: toolCallData.partIndex ?? null,
          expiredAt: toolCallData.expiredAt ?? null,
          tenantId: getInsertTenantId(),
          id: newId(),
        })
        .returning();
      return toToolCallDoc(row);
    } catch (error) {
      throw new Error(`Error creating tool call: ${(error as Error).message}`);
    }
  }

  /** Get a tool call by ID. */
  async function getToolCallById(id: string): Promise<IToolCallData | null> {
    try {
      const rows = await getDb().select().from(toolCalls).where(eq(toolCalls.id, id)).limit(1);
      return rows.length ? toToolCallDoc(rows[0]) : null;
    } catch (error) {
      throw new Error(`Error fetching tool call: ${(error as Error).message}`);
    }
  }

  /** Get tool calls by message ID and user. */
  async function getToolCallsByMessage(
    messageId: string,
    userId: string,
  ): Promise<IToolCallData[]> {
    try {
      const rows = await getDb()
        .select()
        .from(toolCalls)
        .where(and(eq(toolCalls.messageId, messageId), eq(toolCalls.userId, userId)));
      return rows.map(toToolCallDoc);
    } catch (error) {
      throw new Error(`Error fetching tool calls: ${(error as Error).message}`);
    }
  }

  /** Get tool calls by conversation ID and user. */
  async function getToolCallsByConvo(
    conversationId: string,
    userId: string,
  ): Promise<IToolCallData[]> {
    try {
      const rows = await getDb()
        .select()
        .from(toolCalls)
        .where(and(eq(toolCalls.conversationId, conversationId), eq(toolCalls.userId, userId)));
      return rows.map(toToolCallDoc);
    } catch (error) {
      throw new Error(`Error fetching tool calls: ${(error as Error).message}`);
    }
  }

  /** Update a tool call, returning the new record (or `null` when no row matched). */
  async function updateToolCall(
    id: string,
    updateData: Partial<IToolCallData>,
  ): Promise<IToolCallData | null> {
    try {
      const rows = await getDb()
        .update(toolCalls)
        .set({ ...mapUpdateColumns(updateData), updatedAt: new Date() })
        .where(eq(toolCalls.id, id))
        .returning();
      return rows.length ? toToolCallDoc(rows[0]) : null;
    } catch (error) {
      throw new Error(`Error updating tool call: ${(error as Error).message}`);
    }
  }

  /** Delete tool calls by user and optionally conversation. */
  async function deleteToolCalls(
    userId: string,
    conversationId?: string,
  ): Promise<DeleteResultSummary> {
    try {
      const conds: SQL[] = [eq(toolCalls.userId, userId)];
      if (conversationId) {
        conds.push(eq(toolCalls.conversationId, conversationId));
      }
      const result = await getDb()
        .delete(toolCalls)
        .where(and(...conds));
      return { acknowledged: true, deletedCount: result.rowCount ?? 0 };
    } catch (error) {
      throw new Error(`Error deleting tool call: ${(error as Error).message}`);
    }
  }

  return {
    createToolCall,
    updateToolCall,
    deleteToolCalls,
    getToolCallById,
    getToolCallsByConvo,
    getToolCallsByMessage,
  };
}

export type ToolCallMethods = ReturnType<typeof createToolCallMethods>;
