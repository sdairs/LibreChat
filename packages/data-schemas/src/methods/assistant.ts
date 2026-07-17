import { and, eq, inArray } from 'drizzle-orm';

import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { FilterQuery } from 'mongoose';
import type { IAssistant } from '~/types';

import { getDb, getInsertTenantId, newId, stripNulls } from '~/db';
import { assistants } from '~/db/schema';

type AssistantRow = typeof assistants.$inferSelect;
type AssistantSelect = string | Record<string, number> | null;

/** Mongo filter-field → column, for the equality/`$in` predicates callers use on assistants. */
const ASSISTANT_FILTER_COLUMNS: Record<string, AnyPgColumn> = {
  user: assistants.userId,
  assistant_id: assistants.assistantId,
};

/** Boundary cast mirroring mongoose `.lean<T>()`. */
function toLean(doc: object): IAssistant {
  return doc as IAssistant;
}

/** Maps an `assistants` row to a plain, Mongo-parity record (`id`→`_id`, `user_id`→`user`). */
function mapAssistantRow(row: AssistantRow): Record<string, unknown> {
  return stripNulls({
    _id: row.id,
    user: row.userId,
    assistant_id: row.assistantId,
    avatar: row.avatar,
    conversation_starters: row.conversationStarters,
    access_level: row.accessLevel,
    file_ids: row.fileIds,
    actions: row.actions,
    append_current_datetime: row.appendCurrentDatetime,
    tenantId: row.tenantId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

/** Maps an `assistants` row to the lean `IAssistant` read contract. */
function toAssistantDoc(row: AssistantRow): IAssistant {
  return toLean(mapAssistantRow(row));
}

/** Builds a WHERE predicate from a Mongo-style filter (supports scalar equality and `$in`). */
function buildAssistantWhere(searchParams: FilterQuery<IAssistant>): SQL | undefined {
  const conds: SQL[] = [];
  for (const [key, value] of Object.entries(searchParams)) {
    const column = ASSISTANT_FILTER_COLUMNS[key];
    if (!column) {
      continue;
    }
    if (value != null && typeof value === 'object' && '$in' in value) {
      const list = (value as { $in: unknown[] }).$in.map(String);
      conds.push(inArray(column, list));
      continue;
    }
    conds.push(eq(column, key === 'user' ? String(value) : (value as string)));
  }
  if (conds.length === 0) {
    return undefined;
  }
  return conds.length === 1 ? conds[0] : and(...conds);
}

/** Maps a single contract field onto its column in the payload. */
function assignAssistantColumn(
  values: Partial<typeof assistants.$inferInsert>,
  key: string,
  value: unknown,
): void {
  switch (key) {
    case 'user':
      values.userId = String(value);
      break;
    case 'assistant_id':
      values.assistantId = value as string;
      break;
    case 'avatar':
      values.avatar = value;
      break;
    case 'conversation_starters':
      values.conversationStarters = value as string[];
      break;
    case 'access_level':
      values.accessLevel = value as number;
      break;
    case 'file_ids':
      values.fileIds = value as string[];
      break;
    case 'actions':
      values.actions = value as string[];
      break;
    case 'append_current_datetime':
      values.appendCurrentDatetime = value as boolean;
      break;
  }
}

/** Copies writable `IAssistant` fields onto a column payload. */
function toAssistantColumns(data: Partial<IAssistant>): Partial<typeof assistants.$inferInsert> {
  const values: Partial<typeof assistants.$inferInsert> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) {
      assignAssistantColumn(values, key, value);
    }
  }
  return values;
}

/** Extracts scalar-equality filter fields (skipping `$in`/operator objects) as a column payload. */
function searchEqualityColumns(
  searchParams: FilterQuery<IAssistant>,
): Partial<typeof assistants.$inferInsert> {
  const values: Partial<typeof assistants.$inferInsert> = {};
  for (const [key, value] of Object.entries(searchParams)) {
    if (value != null && typeof value === 'object' && !Array.isArray(value)) {
      continue;
    }
    assignAssistantColumn(values, key, value);
  }
  return values;
}

/** Applies a Mongo projection (inclusion/exclusion) to an already-mapped record, in place. */
function applyProjection(record: Record<string, unknown>, select: AssistantSelect): void {
  if (!select) {
    return;
  }
  if (typeof select === 'string') {
    const tokens = select.split(/\s+/).filter(Boolean);
    const minus = tokens.filter((t) => t.startsWith('-')).map((t) => t.slice(1));
    const plain = tokens.filter((t) => !t.startsWith('-'));
    if (plain.length > 0) {
      const keep = new Set(['_id', ...plain]);
      for (const key of Object.keys(record)) {
        if (!keep.has(key)) {
          delete record[key];
        }
      }
      return;
    }
    for (const key of minus) {
      delete record[key];
    }
    return;
  }
  const entries = Object.entries(select);
  const includes = entries.filter(([, v]) => v === 1).map(([k]) => k);
  const excludes = entries.filter(([, v]) => v === 0).map(([k]) => k);
  if (includes.length > 0) {
    const keep = new Set(select._id === 0 ? includes : ['_id', ...includes]);
    for (const key of Object.keys(record)) {
      if (!keep.has(key)) {
        delete record[key];
      }
    }
    return;
  }
  for (const key of excludes) {
    delete record[key];
  }
}

export function createAssistantMethods(_mongoose: typeof import('mongoose')): {
  updateAssistantDoc: (
    searchParams: FilterQuery<IAssistant>,
    updateData: Partial<IAssistant>,
  ) => Promise<IAssistant | null>;
  deleteAssistant: (searchParams: FilterQuery<IAssistant>) => Promise<IAssistant | null>;
  deleteAssistants: (searchParams: FilterQuery<IAssistant>) => Promise<number>;
  getAssistants: (
    searchParams: FilterQuery<IAssistant>,
    select?: AssistantSelect,
  ) => Promise<IAssistant[]>;
  getAssistant: (searchParams: FilterQuery<IAssistant>) => Promise<IAssistant | null>;
} {
  /**
   * Update an assistant with new data without overwriting existing properties, or create one if
   * none matches. The PG unique key is `(assistant_id, user_id, tenant_id)`: a matching row is
   * updated in place, else the merged values are inserted with `ON CONFLICT` on that key.
   */
  async function updateAssistantDoc(
    searchParams: FilterQuery<IAssistant>,
    updateData: Partial<IAssistant>,
  ): Promise<IAssistant | null> {
    const db = getDb();
    const where = buildAssistantWhere(searchParams);
    const existing = where
      ? await db.select({ id: assistants.id }).from(assistants).where(where).limit(1)
      : [];

    if (existing.length > 0) {
      const rows = await db
        .update(assistants)
        .set(toAssistantColumns(updateData))
        .where(eq(assistants.id, existing[0].id))
        .returning();
      return rows.length > 0 ? toAssistantDoc(rows[0]) : null;
    }

    const set = toAssistantColumns(updateData);
    const insertValues = {
      id: newId(),
      ...searchEqualityColumns(searchParams),
      ...set,
      tenantId: getInsertTenantId(),
    } as typeof assistants.$inferInsert;
    const rows = await db
      .insert(assistants)
      .values(insertValues)
      .onConflictDoUpdate({
        target: [assistants.assistantId, assistants.userId, assistants.tenantId],
        set,
      })
      .returning();
    return rows.length > 0 ? toAssistantDoc(rows[0]) : null;
  }

  /**
   * Retrieves an assistant document based on the provided search params.
   */
  async function getAssistant(searchParams: FilterQuery<IAssistant>): Promise<IAssistant | null> {
    const rows = await getDb()
      .select()
      .from(assistants)
      .where(buildAssistantWhere(searchParams))
      .limit(1);
    return rows.length > 0 ? toAssistantDoc(rows[0]) : null;
  }

  /**
   * Retrieves all assistants that match the given search parameters, with an optional projection.
   */
  async function getAssistants(
    searchParams: FilterQuery<IAssistant>,
    select: AssistantSelect = null,
  ): Promise<IAssistant[]> {
    const rows = await getDb().select().from(assistants).where(buildAssistantWhere(searchParams));
    return rows.map((row) => {
      const record = mapAssistantRow(row);
      applyProjection(record, select);
      return toLean(record);
    });
  }

  /**
   * Deletes a single assistant based on the provided search params (Mongo `findOneAndDelete`).
   */
  async function deleteAssistant(
    searchParams: FilterQuery<IAssistant>,
  ): Promise<IAssistant | null> {
    const db = getDb();
    const where = buildAssistantWhere(searchParams);
    const found = where
      ? await db.select({ id: assistants.id }).from(assistants).where(where).limit(1)
      : [];
    if (found.length === 0) {
      return null;
    }
    const rows = await db.delete(assistants).where(eq(assistants.id, found[0].id)).returning();
    return rows.length > 0 ? toAssistantDoc(rows[0]) : null;
  }

  /**
   * Deletes all assistants matching the given search parameters. Returns the number of rows removed.
   */
  async function deleteAssistants(searchParams: FilterQuery<IAssistant>): Promise<number> {
    const rows = await getDb()
      .delete(assistants)
      .where(buildAssistantWhere(searchParams))
      .returning({ id: assistants.id });
    return rows.length;
  }

  return {
    updateAssistantDoc,
    deleteAssistant,
    deleteAssistants,
    getAssistants,
    getAssistant,
  };
}

export type AssistantMethods = ReturnType<typeof createAssistantMethods>;
