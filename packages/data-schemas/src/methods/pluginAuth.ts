import { and, eq, inArray } from 'drizzle-orm';

import type { DeleteResult } from 'mongoose';
import type {
  FindPluginAuthsByKeysParams,
  UpdatePluginAuthParams,
  DeletePluginAuthParams,
  FindPluginAuthParams,
  IPluginAuth,
} from '~/types';

import { getDb, getInsertTenantId, inTransaction, stripNulls } from '../db';
import { pluginAuths } from '../db/schema';

type PluginAuthRow = typeof pluginAuths.$inferSelect;

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a PG row mapped to the lean-doc shape is presented
 * as the frozen `IPluginAuth` contract (a mongoose `Document` subtype at the type level; a plain
 * object with a string `_id` at runtime, which is exactly what the frozen surface consumers read).
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/** Maps a `plugin_auths` row to the lean `IPluginAuth` contract (`id` → `_id`, nulls dropped). */
function toPluginAuthDoc(row: PluginAuthRow): IPluginAuth {
  return toLean<IPluginAuth>(
    stripNulls({
      _id: row.id,
      authField: row.authField,
      value: row.value,
      userId: row.userId,
      pluginKey: row.pluginKey,
      tenantId: row.tenantId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

// Factory function that returns the Postgres-backed plugin auth methods
export function createPluginAuthMethods(): {
  findOnePluginAuth: ({
    userId,
    authField,
    pluginKey,
  }: FindPluginAuthParams) => Promise<IPluginAuth | null>;
  findPluginAuthsByKeys: ({
    userId,
    pluginKeys,
  }: FindPluginAuthsByKeysParams) => Promise<IPluginAuth[]>;
  updatePluginAuth: ({
    userId,
    authField,
    pluginKey,
    value,
  }: UpdatePluginAuthParams) => Promise<IPluginAuth>;
  deletePluginAuth: ({
    userId,
    authField,
    pluginKey,
    all,
  }: DeletePluginAuthParams) => Promise<DeleteResult>;
  deleteAllUserPluginAuths: (userId: string) => Promise<DeleteResult>;
} {
  /**
   * Finds a single plugin auth entry by userId and authField (and optionally pluginKey)
   */
  async function findOnePluginAuth({
    userId,
    authField,
    pluginKey,
  }: FindPluginAuthParams): Promise<IPluginAuth | null> {
    try {
      const conditions = [eq(pluginAuths.userId, userId), eq(pluginAuths.authField, authField)];
      if (pluginKey) {
        conditions.push(eq(pluginAuths.pluginKey, pluginKey));
      }

      const rows = await getDb()
        .select()
        .from(pluginAuths)
        .where(and(...conditions))
        .limit(1);

      return rows[0] ? toPluginAuthDoc(rows[0]) : null;
    } catch (error) {
      throw new Error(
        `Failed to find plugin auth: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /**
   * Finds multiple plugin auth entries by userId and pluginKeys
   */
  async function findPluginAuthsByKeys({
    userId,
    pluginKeys,
  }: FindPluginAuthsByKeysParams): Promise<IPluginAuth[]> {
    try {
      if (!pluginKeys || pluginKeys.length === 0) {
        return [];
      }

      const rows = await getDb()
        .select()
        .from(pluginAuths)
        .where(and(eq(pluginAuths.userId, userId), inArray(pluginAuths.pluginKey, pluginKeys)));

      return rows.map(toPluginAuthDoc);
    } catch (error) {
      throw new Error(
        `Failed to find plugin auths: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /**
   * Updates or creates a plugin auth entry.
   *
   * Ported as an atomic two-step upsert (UPDATE-else-INSERT) rather than `ON CONFLICT`: the
   * `plugin_auths` table intentionally carries no unique constraint on `(user_id, plugin_key,
   * auth_field)` (p2-schema §6 Q2), so there is no conflict target. This preserves the exact
   * Mongo semantics — find-then-update keyed on `(userId, pluginKey, authField)`, insert when
   * absent — while `inTransaction` gives the read/write pair a single consistent snapshot.
   */
  async function updatePluginAuth({
    userId,
    authField,
    pluginKey,
    value,
  }: UpdatePluginAuthParams): Promise<IPluginAuth> {
    try {
      return await inTransaction(getDb(), async (tx) => {
        const updated = await tx
          .update(pluginAuths)
          .set({ value })
          .where(
            and(
              eq(pluginAuths.userId, userId),
              eq(pluginAuths.pluginKey, pluginKey),
              eq(pluginAuths.authField, authField),
            ),
          )
          .returning();

        if (updated.length > 0) {
          return toPluginAuthDoc(updated[0]);
        }

        const inserted = await tx
          .insert(pluginAuths)
          .values({ userId, authField, value, pluginKey, tenantId: getInsertTenantId() })
          .returning();

        return toPluginAuthDoc(inserted[0]);
      });
    } catch (error) {
      throw new Error(
        `Failed to update plugin auth: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /**
   * Deletes plugin auth entries based on provided parameters
   */
  async function deletePluginAuth({
    userId,
    authField,
    pluginKey,
    all = false,
  }: DeletePluginAuthParams): Promise<DeleteResult> {
    try {
      const db = getDb();
      if (all) {
        const conditions = [eq(pluginAuths.userId, userId)];
        if (pluginKey) {
          conditions.push(eq(pluginAuths.pluginKey, pluginKey));
        }
        const deleted = await db
          .delete(pluginAuths)
          .where(and(...conditions))
          .returning({ id: pluginAuths.id });
        return { acknowledged: true, deletedCount: deleted.length };
      }

      if (!authField) {
        throw new Error('authField is required when all is false');
      }

      const target = db
        .select({ id: pluginAuths.id })
        .from(pluginAuths)
        .where(and(eq(pluginAuths.userId, userId), eq(pluginAuths.authField, authField)))
        .limit(1);
      const deleted = await db
        .delete(pluginAuths)
        .where(inArray(pluginAuths.id, target))
        .returning({ id: pluginAuths.id });
      return { acknowledged: true, deletedCount: deleted.length };
    } catch (error) {
      throw new Error(
        `Failed to delete plugin auth: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  /**
   * Deletes all plugin auth entries for a user
   */
  async function deleteAllUserPluginAuths(userId: string): Promise<DeleteResult> {
    try {
      const deleted = await getDb()
        .delete(pluginAuths)
        .where(eq(pluginAuths.userId, userId))
        .returning({ id: pluginAuths.id });
      return { acknowledged: true, deletedCount: deleted.length };
    } catch (error) {
      throw new Error(
        `Failed to delete all user plugin auths: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  return {
    findOnePluginAuth,
    findPluginAuthsByKeys,
    updatePluginAuth,
    deletePluginAuth,
    deleteAllUserPluginAuths,
  };
}

export type PluginAuthMethods = ReturnType<typeof createPluginAuthMethods>;
