import { and, eq, gte, isNull, lte, or } from 'drizzle-orm';

import type { IBanner, IUser } from '~/types';

import logger from '~/config/winston';
import { getDb, stripNulls } from '../db';
import { banners } from '../db/schema';

type BannerRow = typeof banners.$inferSelect;

/** Maps a `banners` row to the lean `IBanner` contract (`id` → `_id`, `null` columns dropped). */
function toBannerDoc(row: BannerRow): IBanner {
  const doc = {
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
  };
  return stripNulls(doc) as unknown as IBanner;
}

export function createBannerMethods(_mongoose: typeof import('mongoose')): {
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
