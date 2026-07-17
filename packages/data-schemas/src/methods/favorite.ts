import { and, asc, eq, sql } from 'drizzle-orm';

import type * as t from '~/types';

import { getDb, getInsertTenantId, newId } from '~/db';
import { FAVORITE_ITEM_TYPES } from '~/types';
import { favorites } from '~/db/schema';

export const MAX_TOOL_FAVORITES = 100;

/** Longest allowed `itemId` (Mongo `maxlength` validator moved to the DAL, p2-schema §1.9). */
const MAX_ITEM_ID_LENGTH = 256;

function capError(): Error {
  const error = new Error(`Maximum of ${MAX_TOOL_FAVORITES} favorites reached`);
  (error as Error & { code: string; limit: number }).code = 'MAX_FAVORITES_EXCEEDED';
  (error as Error & { code: string; limit: number }).limit = MAX_TOOL_FAVORITES;
  return error;
}

/** Validates the `itemType`/`itemId` (Mongo enum + maxlength validators, now DAL-side). */
function validateFavorite(itemType: t.FavoriteItemType, itemId: string): void {
  if (!FAVORITE_ITEM_TYPES.includes(itemType)) {
    throw new Error(`Invalid favorite itemType: ${itemType}`);
  }
  if (itemId.length > MAX_ITEM_ID_LENGTH) {
    throw new Error(`Favorite itemId exceeds ${MAX_ITEM_ID_LENGTH} characters`);
  }
}

export function createToolFavoriteMethods(_mongoose: typeof import('mongoose')): {
  getToolFavorites: (userId: string) => Promise<t.IToolFavoriteLean[]>;
  addToolFavorite: (params: t.ToolFavoriteParams) => Promise<t.AddToolFavoriteResult>;
  removeToolFavorite: (params: t.ToolFavoriteParams) => Promise<t.RemoveToolFavoriteResult>;
} {
  async function getToolFavorites(userId: string): Promise<t.IToolFavoriteLean[]> {
    const rows = await getDb()
      .select({ itemType: favorites.itemType, itemId: favorites.itemId })
      .from(favorites)
      .where(eq(favorites.userId, userId))
      .orderBy(asc(favorites.createdAt));
    return rows.map((row) => ({
      itemType: row.itemType as t.FavoriteItemType,
      itemId: row.itemId,
    }));
  }

  /**
   * Idempotent add. The unique `(user_id, item_type, item_id)` index is the concurrency backstop:
   * a racing insert is absorbed by `ON CONFLICT DO NOTHING` (replaces the Mongo dup-key-11000
   * catch, p2-schema §3). The cap check is read-then-write and may transiently overshoot by one or
   * two under concurrency — acceptable for a soft UX cap.
   */
  async function addToolFavorite({
    userId,
    itemType,
    itemId,
  }: t.ToolFavoriteParams): Promise<t.AddToolFavoriteResult> {
    validateFavorite(itemType, itemId);
    const uid = String(userId);
    const db = getDb();

    const [existing] = await db
      .select({ id: favorites.id })
      .from(favorites)
      .where(
        and(
          eq(favorites.userId, uid),
          eq(favorites.itemType, itemType),
          eq(favorites.itemId, itemId),
        ),
      )
      .limit(1);
    if (existing) {
      return { ok: true, added: false };
    }

    const [{ value: count }] = await db
      .select({ value: sql<number>`count(*)::int` })
      .from(favorites)
      .where(eq(favorites.userId, uid));
    if (count >= MAX_TOOL_FAVORITES) {
      throw capError();
    }

    await db
      .insert(favorites)
      .values({
        id: newId(),
        userId: uid,
        itemType,
        itemId,
        tenantId: getInsertTenantId(),
      })
      .onConflictDoNothing({
        target: [favorites.userId, favorites.itemType, favorites.itemId],
      });
    return { ok: true, added: true };
  }

  async function removeToolFavorite({
    userId,
    itemType,
    itemId,
  }: t.ToolFavoriteParams): Promise<t.RemoveToolFavoriteResult> {
    const removed = await getDb()
      .delete(favorites)
      .where(
        and(
          eq(favorites.userId, String(userId)),
          eq(favorites.itemType, itemType),
          eq(favorites.itemId, itemId),
        ),
      )
      .returning({ id: favorites.id });
    return { ok: true, removed: removed.length > 0 };
  }

  return {
    getToolFavorites,
    addToolFavorite,
    removeToolFavorite,
  };
}

export type ToolFavoriteMethods = ReturnType<typeof createToolFavoriteMethods>;
