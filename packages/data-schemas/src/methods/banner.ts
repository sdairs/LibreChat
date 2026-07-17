import { and, eq, gte, isNull, lte, or } from 'drizzle-orm';

import type { IBanner, IUser } from '~/types';

import logger from '~/config/winston';
import { getDb, stripNulls } from '../db';
import { banners } from '../db/schema';

type BannerRow = typeof banners.$inferSelect;

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a PG row mapped to the lean-doc shape is presented
 * as the frozen `IBanner` contract (a mongoose `Document` subtype at the type level; a plain object
 * with a string `_id` at runtime, which is exactly what the frozen surface consumers read).
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/** Maps a `banners` row to the lean `IBanner` contract (`id` → `_id`, `null` columns dropped). */
function toBannerDoc(row: BannerRow): IBanner {
  return toLean<IBanner>(
    stripNulls({
      _id: row.id,
      bannerId: row.bannerId,
      message: row.message,
      displayFrom: row.displayFrom,
      displayTo: row.displayTo,
      type: row.type,
      isPublic: row.isPublic,
      persistable: row.persistable,
      tenantId: row.tenantId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

export function createBannerMethods(): {
  getBanner: (user?: IUser | null) => Promise<IBanner | null>;
} {
  /**
   * Retrieves the current active banner.
   */
  async function getBanner(user?: IUser | null): Promise<IBanner | null> {
    try {
      const now = new Date();
      const rows = await getDb()
        .select()
        .from(banners)
        .where(
          and(
            eq(banners.type, 'banner'),
            lte(banners.displayFrom, now),
            or(gte(banners.displayTo, now), isNull(banners.displayTo)),
          ),
        )
        .limit(1);

      const row = rows[0];
      if (!row) {
        return null;
      }

      const banner = toBannerDoc(row);
      if (banner.isPublic || user != null) {
        return banner;
      }

      return null;
    } catch (error) {
      logger.error('[getBanners] Error getting banners', error);
      throw new Error('Error getting banners');
    }
  }

  return { getBanner };
}

export type BannerMethods = ReturnType<typeof createBannerMethods>;
