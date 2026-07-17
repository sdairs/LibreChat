import { ErrorTypes } from 'librechat-data-provider';
import { and, eq } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';

import { getDb, getInsertTenantId, stripNulls } from '~/db';
import { encrypt, decrypt } from '~/crypto';
import { keys } from '~/db/schema';
import logger from '~/config/winston';

type KeyRow = typeof keys.$inferSelect;

/** Maps a `keys` row to its lean-doc read shape (`_id` string, `user_id` → `userId`). */
function toKeyDoc(row: KeyRow): Record<string, unknown> {
  return stripNulls({
    _id: row.id,
    userId: row.userId,
    name: row.name,
    value: row.value,
    expiresAt: row.expiresAt,
    tenantId: row.tenantId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

/**
 * Factory function that takes the (now unused) mongoose instance and returns the key methods,
 * ported to Postgres. The `mongoose` param is retained for the frozen `createMethods` wiring and
 * is dropped by the final P2 cleanup agent.
 */
export function createKeyMethods(_mongoose: typeof import('mongoose')): {
  getUserKey: (params: { userId: string; name: string }) => Promise<string>;
  updateUserKey: (params: {
    userId: string;
    name: string;
    value: string;
    expiresAt?: Date | null;
  }) => Promise<unknown>;
  deleteUserKey: (params: { userId: string; name?: string; all?: boolean }) => Promise<unknown>;
  getUserKeyValues: (params: { userId: string; name: string }) => Promise<Record<string, string>>;
  getUserKeyExpiry: (params: {
    userId: string;
    name: string;
  }) => Promise<{ expiresAt: Date | 'never' | null }>;
} {
  /**
   * Retrieves and decrypts the key value for a given user identified by userId and identifier name.
   * @throws Error (JSON `NO_USER_KEY`) if the key is not found.
   */
  async function getUserKey(params: { userId: string; name: string }): Promise<string> {
    const { userId, name } = params;
    const [row] = await getDb()
      .select({ value: keys.value })
      .from(keys)
      .where(and(eq(keys.userId, userId), eq(keys.name, name)))
      .limit(1);
    if (!row) {
      throw new Error(
        JSON.stringify({
          type: ErrorTypes.NO_USER_KEY,
        }),
      );
    }
    return await decrypt(row.value);
  }

  /**
   * Retrieves, decrypts, and parses the JSON key values for a given user.
   * @throws Error (JSON `INVALID_USER_KEY`) if the decrypted value is not valid JSON.
   */
  async function getUserKeyValues(params: {
    userId: string;
    name: string;
  }): Promise<Record<string, string>> {
    const { userId, name } = params;
    const userValues = await getUserKey({ userId, name });
    try {
      return JSON.parse(userValues) as Record<string, string>;
    } catch (e) {
      logger.error('[getUserKeyValues]', e);
      throw new Error(
        JSON.stringify({
          type: ErrorTypes.INVALID_USER_KEY,
        }),
      );
    }
  }

  /**
   * Retrieves the expiry information of a user's key. Returns `{ expiresAt: null }` when the key
   * does not exist, `'never'` when it exists without an expiry.
   */
  async function getUserKeyExpiry(params: {
    userId: string;
    name: string;
  }): Promise<{ expiresAt: Date | 'never' | null }> {
    const { userId, name } = params;
    const [row] = await getDb()
      .select({ expiresAt: keys.expiresAt })
      .from(keys)
      .where(and(eq(keys.userId, userId), eq(keys.name, name)))
      .limit(1);
    if (!row) {
      return { expiresAt: null };
    }
    return { expiresAt: row.expiresAt || 'never' };
  }

  /**
   * Upserts a user's key (unique on `(user_id, name, tenant_id)`), encrypting the value. A falsy
   * `expiresAt` clears the expiry (SET NULL), mirroring the Mongo `$unset`.
   */
  async function updateUserKey(params: {
    userId: string;
    name: string;
    value: string;
    expiresAt?: Date | null;
  }): Promise<unknown> {
    const { userId, name, value, expiresAt = null } = params;
    const encryptedValue = await encrypt(value);
    const expiration = expiresAt ? new Date(expiresAt) : null;

    const [row] = await getDb()
      .insert(keys)
      .values({
        userId,
        name,
        value: encryptedValue,
        expiresAt: expiration,
        tenantId: getInsertTenantId(),
      })
      .onConflictDoUpdate({
        target: [keys.userId, keys.name, keys.tenantId],
        set: {
          value: encryptedValue,
          expiresAt: expiration,
        },
      })
      .returning();

    return toKeyDoc(row);
  }

  /**
   * Deletes a single named key for a user, or all of a user's keys when `all` is set.
   */
  async function deleteUserKey(params: {
    userId: string;
    name?: string;
    all?: boolean;
  }): Promise<unknown> {
    const { userId, name, all = false } = params;
    if (all) {
      const deleted = await getDb()
        .delete(keys)
        .where(eq(keys.userId, userId))
        .returning({ id: keys.id });
      return { deletedCount: deleted.length };
    }

    const conditions: SQL[] = [eq(keys.userId, userId)];
    if (name !== undefined) {
      conditions.push(eq(keys.name, name));
    }

    const [row] = await getDb()
      .delete(keys)
      .where(and(...conditions))
      .returning();

    return row ? toKeyDoc(row) : null;
  }

  return {
    getUserKey,
    updateUserKey,
    deleteUserKey,
    getUserKeyValues,
    getUserKeyExpiry,
  };
}

export type KeyMethods = ReturnType<typeof createKeyMethods>;
