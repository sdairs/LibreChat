import { asc } from 'drizzle-orm';

import type { DbClient } from '../db';

import logger from '~/config/winston';
import { categories } from '../db/schema';
import { getDb, getInsertTenantId } from '../db';

const options = [
  { label: 'com_ui_idea', value: 'idea' },
  { label: 'com_ui_travel', value: 'travel' },
  { label: 'com_ui_teach_or_explain', value: 'teach_or_explain' },
  { label: 'com_ui_write', value: 'write' },
  { label: 'com_ui_shop', value: 'shop' },
  { label: 'com_ui_code', value: 'code' },
  { label: 'com_ui_misc', value: 'misc' },
  { label: 'com_ui_roleplay', value: 'roleplay' },
  { label: 'com_ui_finance', value: 'finance' },
] as const;

export type CategoryOption = { label: string; value: string };

export function createCategoriesMethods(_mongoose: typeof import('mongoose')): {
  getCategories: () => Promise<CategoryOption[]>;
} {
  /**
   * Idempotently seeds the default prompt categories for the active tenant. Ported from the
   * former static `options` array, which is now the seed set for the registered `categories`
   * table (p2-schema §2f). `ON CONFLICT DO NOTHING` on either unique key makes repeat calls safe.
   * Kept as an internal helper — the public `ensureDefaultCategories` name belongs to
   * `agentCategory` in the merged method surface.
   */
  async function ensureDefaultCategories(db: DbClient): Promise<void> {
    await db
      .insert(categories)
      .values(
        options.map((option) => ({
          label: option.label,
          value: option.value,
          tenantId: getInsertTenantId(),
        })),
      )
      .onConflictDoNothing();
  }

  /**
   * Retrieves the prompt categories, seeding the defaults on first read so a fresh database
   * still returns the canonical set (parity with the former static list).
   */
  async function getCategories(): Promise<CategoryOption[]> {
    try {
      const db = getDb();
      const read = (): Promise<CategoryOption[]> =>
        db
          .select({ label: categories.label, value: categories.value })
          .from(categories)
          .orderBy(asc(categories.id));

      const rows = await read();
      if (rows.length >= options.length) {
        return rows;
      }

      await ensureDefaultCategories(db);
      return await read();
    } catch (error) {
      logger.error('Error getting categories', error);
      return [];
    }
  }

  return { getCategories };
}

export type CategoriesMethods = ReturnType<typeof createCategoriesMethods>;
