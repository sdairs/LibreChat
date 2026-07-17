import { and, eq, inArray } from 'drizzle-orm';

import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { FilterQuery } from 'mongoose';
import type { IAction } from '~/types';

import { getDb, getInsertTenantId, newId, stripNulls } from '~/db';
import { actions } from '~/db/schema';

const sensitiveFields = ['api_key', 'oauth_client_id', 'oauth_client_secret'] as const;

type ActionRow = typeof actions.$inferSelect;
type ActionMetadata = IAction['metadata'];

/** Mongo filter-field → column, for the equality/`$in` predicates callers use on actions. */
const ACTION_FILTER_COLUMNS: Record<string, AnyPgColumn> = {
  user: actions.userId,
  action_id: actions.actionId,
  agent_id: actions.agentId,
  assistant_id: actions.assistantId,
  type: actions.type,
};

/** Boundary cast mirroring mongoose `.lean<T>()`. */
function toLean(doc: object): IAction {
  return doc as IAction;
}

/** Maps an `actions` row to a lean, Mongo-parity document (`id`→`_id`, `user_id`→`user`). */
function toActionDoc(row: ActionRow): IAction {
  return toLean(
    stripNulls({
      _id: row.id,
      user: row.userId,
      action_id: row.actionId,
      type: row.type,
      settings: row.settings,
      agent_id: row.agentId,
      assistant_id: row.assistantId,
      metadata: row.metadata as ActionMetadata,
      tenantId: row.tenantId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

/** Builds a WHERE predicate from a Mongo-style filter (supports scalar equality and `$in`). */
function buildActionWhere(searchParams: FilterQuery<IAction>): SQL | undefined {
  const conds: SQL[] = [];
  for (const [key, value] of Object.entries(searchParams)) {
    const column = ACTION_FILTER_COLUMNS[key];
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
function assignActionColumn(
  values: Partial<typeof actions.$inferInsert>,
  key: string,
  value: unknown,
): void {
  switch (key) {
    case 'user':
      values.userId = String(value);
      break;
    case 'action_id':
      values.actionId = value as string;
      break;
    case 'type':
      values.type = value as string;
      break;
    case 'settings':
      values.settings = value;
      break;
    case 'agent_id':
      values.agentId = value as string;
      break;
    case 'assistant_id':
      values.assistantId = value as string;
      break;
    case 'metadata':
      values.metadata = value as ActionMetadata;
      break;
  }
}

/** Copies writable `IAction` fields onto a column payload. */
function toActionColumns(data: Partial<IAction>): Partial<typeof actions.$inferInsert> {
  const values: Partial<typeof actions.$inferInsert> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) {
      assignActionColumn(values, key, value);
    }
  }
  return values;
}

/** Extracts scalar-equality filter fields (skipping `$in`/operator objects) as a column payload. */
function searchEqualityColumns(
  searchParams: FilterQuery<IAction>,
): Partial<typeof actions.$inferInsert> {
  const values: Partial<typeof actions.$inferInsert> = {};
  for (const [key, value] of Object.entries(searchParams)) {
    if (value != null && typeof value === 'object') {
      continue;
    }
    assignActionColumn(values, key, value);
  }
  return values;
}

/** Removes sensitive metadata fields in place (parity with the Mongo default projection). */
function stripSensitive(doc: IAction): void {
  const metadata = doc.metadata;
  if (!metadata) {
    return;
  }
  for (const field of sensitiveFields) {
    if (metadata[field]) {
      delete metadata[field];
    }
  }
}

export function createActionMethods(_mongoose: typeof import('mongoose')): {
  getActions: (
    searchParams: FilterQuery<IAction>,
    includeSensitive?: boolean,
  ) => Promise<IAction[]>;
  updateAction: (
    searchParams: FilterQuery<IAction>,
    updateData: Partial<IAction>,
  ) => Promise<IAction | null>;
  deleteAction: (searchParams: FilterQuery<IAction>) => Promise<IAction | null>;
  deleteActions: (searchParams: FilterQuery<IAction>) => Promise<number>;
} {
  /**
   * Update an action with new data without overwriting existing properties, or create a new action
   * if none matches. Mongo upserted on the runtime filter; the PG unique key is
   * `(action_id, user_id, tenant_id)`, so a matching row is found and updated in place, else the
   * merged values are inserted with `ON CONFLICT` on that key to close the create race.
   */
  async function updateAction(
    searchParams: FilterQuery<IAction>,
    updateData: Partial<IAction>,
  ): Promise<IAction | null> {
    const db = getDb();
    const where = buildActionWhere(searchParams);
    const existing = where
      ? await db.select({ id: actions.id }).from(actions).where(where).limit(1)
      : [];

    if (existing.length > 0) {
      const rows = await db
        .update(actions)
        .set(toActionColumns(updateData))
        .where(eq(actions.id, existing[0].id))
        .returning();
      return rows.length > 0 ? toActionDoc(rows[0]) : null;
    }

    const set = toActionColumns(updateData);
    const insertValues = {
      id: newId(),
      ...searchEqualityColumns(searchParams),
      ...set,
      tenantId: getInsertTenantId(),
    } as typeof actions.$inferInsert;
    const rows = await db
      .insert(actions)
      .values(insertValues)
      .onConflictDoUpdate({
        target: [actions.actionId, actions.userId, actions.tenantId],
        set,
      })
      .returning();
    return rows.length > 0 ? toActionDoc(rows[0]) : null;
  }

  /**
   * Retrieves all actions that match the given search parameters.
   */
  async function getActions(
    searchParams: FilterQuery<IAction>,
    includeSensitive = false,
  ): Promise<IAction[]> {
    const where = buildActionWhere(searchParams);
    const rows = await getDb().select().from(actions).where(where);
    const docs = rows.map(toActionDoc);
    if (!includeSensitive) {
      for (const doc of docs) {
        stripSensitive(doc);
      }
    }
    return docs;
  }

  /**
   * Deletes a single action by params (Mongo `findOneAndDelete`).
   */
  async function deleteAction(searchParams: FilterQuery<IAction>): Promise<IAction | null> {
    const db = getDb();
    const where = buildActionWhere(searchParams);
    const found = where
      ? await db.select({ id: actions.id }).from(actions).where(where).limit(1)
      : [];
    if (found.length === 0) {
      return null;
    }
    const rows = await db.delete(actions).where(eq(actions.id, found[0].id)).returning();
    return rows.length > 0 ? toActionDoc(rows[0]) : null;
  }

  /**
   * Deletes all actions matching the given params. Returns the number of rows removed.
   */
  async function deleteActions(searchParams: FilterQuery<IAction>): Promise<number> {
    const rows = await getDb()
      .delete(actions)
      .where(buildActionWhere(searchParams))
      .returning({ id: actions.id });
    return rows.length;
  }

  return {
    getActions,
    updateAction,
    deleteAction,
    deleteActions,
  };
}

export type ActionMethods = ReturnType<typeof createActionMethods>;
