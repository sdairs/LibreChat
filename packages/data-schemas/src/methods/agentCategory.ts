import { and, asc, eq, isNotNull, sql } from 'drizzle-orm';

import type { Types } from 'mongoose';
import type { BulkWriteSummary, IAgentCategory } from '~/types';

import { agentCategories, agents } from '~/db/schema';
import { getDb, getInsertTenantId, newId, stripNulls } from '~/db';

type AgentCategoryRow = typeof agentCategories.$inferSelect;

/** Boundary cast mirroring mongoose `.lean<T>()`. */
function toLean(doc: object): IAgentCategory {
  return doc as IAgentCategory;
}

/** Maps an `agent_categories` row to a lean, Mongo-parity document (`id`→`_id`). */
function toCategoryDoc(row: AgentCategoryRow): IAgentCategory {
  return toLean(
    stripNulls({
      _id: row.id,
      value: row.value,
      label: row.label,
      description: row.description,
      order: row.order,
      isActive: row.isActive,
      custom: row.custom,
      tenantId: row.tenantId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

export function createAgentCategoryMethods(_mongoose: typeof import('mongoose')): {
  getActiveCategories: () => Promise<IAgentCategory[]>;
  getCategoriesWithCounts: () => Promise<(IAgentCategory & { agentCount: number })[]>;
  getValidCategoryValues: () => Promise<string[]>;
  seedCategories: (
    categories: Array<{
      value: string;
      label?: string;
      description?: string;
      order?: number;
      custom?: boolean;
    }>,
  ) => Promise<BulkWriteSummary>;
  findCategoryByValue: (value: string) => Promise<IAgentCategory | null>;
  createCategory: (categoryData: Partial<IAgentCategory>) => Promise<IAgentCategory>;
  updateCategory: (
    value: string,
    updateData: Partial<IAgentCategory>,
  ) => Promise<IAgentCategory | null>;
  deleteCategory: (value: string) => Promise<boolean>;
  findCategoryById: (id: string | Types.ObjectId) => Promise<IAgentCategory | null>;
  getAllCategories: () => Promise<IAgentCategory[]>;
  ensureDefaultCategories: () => Promise<boolean>;
} {
  /**
   * Get all active categories sorted by order.
   */
  async function getActiveCategories(): Promise<IAgentCategory[]> {
    const rows = await getDb()
      .select()
      .from(agentCategories)
      .where(eq(agentCategories.isActive, true))
      .orderBy(asc(agentCategories.order), asc(agentCategories.label));
    return rows.map(toCategoryDoc);
  }

  /**
   * Get active categories, each annotated with the number of agents in that category.
   */
  async function getCategoriesWithCounts(): Promise<(IAgentCategory & { agentCount: number })[]> {
    const counts = await getDb()
      .select({ category: agents.category, count: sql<number>`count(*)::int` })
      .from(agents)
      .where(isNotNull(agents.category))
      .groupBy(agents.category);

    const countMap = new Map(counts.map((c) => [c.category, c.count]));
    const categories = await getActiveCategories();

    return categories.map((category) => ({
      ...category,
      agentCount: countMap.get(category.value) ?? 0,
    })) as (IAgentCategory & { agentCount: number })[];
  }

  /**
   * Get valid (active) category values. RLS scopes the read to the active tenant.
   */
  async function getValidCategoryValues(): Promise<string[]> {
    const rows = await getDb()
      .selectDistinct({ value: agentCategories.value })
      .from(agentCategories)
      .where(eq(agentCategories.isActive, true));
    return rows.map((row) => row.value);
  }

  /**
   * Seed initial categories, inserting only those that do not already exist
   * (`ON CONFLICT (value, tenant_id) DO NOTHING`, replacing the `$setOnInsert` bulk upsert).
   */
  async function seedCategories(
    categories: Array<{
      value: string;
      label?: string;
      description?: string;
      order?: number;
      custom?: boolean;
    }>,
  ): Promise<BulkWriteSummary> {
    if (categories.length === 0) {
      return {
        insertedCount: 0,
        matchedCount: 0,
        modifiedCount: 0,
        deletedCount: 0,
        upsertedCount: 0,
      };
    }

    const values = categories.map((category, index) => ({
      id: newId(),
      value: category.value,
      label: category.label || category.value,
      description: category.description || '',
      order: category.order || index,
      isActive: true,
      custom: category.custom || false,
      tenantId: getInsertTenantId(),
    }));

    const inserted = await getDb()
      .insert(agentCategories)
      .values(values)
      .onConflictDoNothing({ target: [agentCategories.value, agentCategories.tenantId] })
      .returning({ id: agentCategories.id });

    return {
      insertedCount: 0,
      matchedCount: categories.length - inserted.length,
      modifiedCount: 0,
      deletedCount: 0,
      upsertedCount: inserted.length,
    };
  }

  /**
   * Find a category by value.
   */
  async function findCategoryByValue(value: string): Promise<IAgentCategory | null> {
    const rows = await getDb()
      .select()
      .from(agentCategories)
      .where(eq(agentCategories.value, value))
      .limit(1);
    return rows.length > 0 ? toCategoryDoc(rows[0]) : null;
  }

  /**
   * Create a new category.
   */
  async function createCategory(categoryData: Partial<IAgentCategory>): Promise<IAgentCategory> {
    if (!categoryData.value || !categoryData.label) {
      throw new Error('[createCategory] value and label are required');
    }
    const rows = await getDb()
      .insert(agentCategories)
      .values({
        id: newId(),
        value: categoryData.value,
        label: categoryData.label,
        description: categoryData.description ?? '',
        order: categoryData.order ?? 0,
        isActive: categoryData.isActive ?? true,
        custom: categoryData.custom ?? false,
        tenantId: getInsertTenantId(),
      })
      .returning();
    return toCategoryDoc(rows[0]);
  }

  /**
   * Update a category by value.
   */
  async function updateCategory(
    value: string,
    updateData: Partial<IAgentCategory>,
  ): Promise<IAgentCategory | null> {
    const set: Partial<typeof agentCategories.$inferInsert> = {};
    if (updateData.label !== undefined) {
      set.label = updateData.label;
    }
    if (updateData.description !== undefined) {
      set.description = updateData.description;
    }
    if (updateData.order !== undefined) {
      set.order = updateData.order;
    }
    if (updateData.isActive !== undefined) {
      set.isActive = updateData.isActive;
    }
    if (updateData.custom !== undefined) {
      set.custom = updateData.custom;
    }
    const rows = await getDb()
      .update(agentCategories)
      .set(set)
      .where(eq(agentCategories.value, value))
      .returning();
    return rows.length > 0 ? toCategoryDoc(rows[0]) : null;
  }

  /**
   * Delete a category by value.
   */
  async function deleteCategory(value: string): Promise<boolean> {
    const rows = await getDb()
      .delete(agentCategories)
      .where(eq(agentCategories.value, value))
      .returning({ id: agentCategories.id });
    return rows.length > 0;
  }

  /**
   * Find a category by primary-key uuid.
   */
  async function findCategoryById(id: string | Types.ObjectId): Promise<IAgentCategory | null> {
    const rows = await getDb()
      .select()
      .from(agentCategories)
      .where(eq(agentCategories.id, String(id)))
      .limit(1);
    return rows.length > 0 ? toCategoryDoc(rows[0]) : null;
  }

  /**
   * Get all categories (active and inactive), sorted by order.
   */
  async function getAllCategories(): Promise<IAgentCategory[]> {
    const rows = await getDb()
      .select()
      .from(agentCategories)
      .orderBy(asc(agentCategories.order), asc(agentCategories.label));
    return rows.map(toCategoryDoc);
  }

  /**
   * Ensure default categories exist and refresh non-custom labels that lack localization keys.
   */
  async function ensureDefaultCategories(): Promise<boolean> {
    const defaultCategories = [
      {
        value: 'general',
        label: 'com_agents_category_general',
        description: 'com_agents_category_general_description',
        order: 0,
      },
      {
        value: 'hr',
        label: 'com_agents_category_hr',
        description: 'com_agents_category_hr_description',
        order: 1,
      },
      {
        value: 'rd',
        label: 'com_agents_category_rd',
        description: 'com_agents_category_rd_description',
        order: 2,
      },
      {
        value: 'finance',
        label: 'com_agents_category_finance',
        description: 'com_agents_category_finance_description',
        order: 3,
      },
      {
        value: 'it',
        label: 'com_agents_category_it',
        description: 'com_agents_category_it_description',
        order: 4,
      },
      {
        value: 'sales',
        label: 'com_agents_category_sales',
        description: 'com_agents_category_sales_description',
        order: 5,
      },
      {
        value: 'aftersales',
        label: 'com_agents_category_aftersales',
        description: 'com_agents_category_aftersales_description',
        order: 6,
      },
    ];

    const existingCategories = await getAllCategories();
    const existingCategoryMap = new Map(existingCategories.map((cat) => [cat.value, cat]));

    const updates: Array<{ value: string; label: string; description: string }> = [];
    let created = 0;

    for (const defaultCategory of defaultCategories) {
      const existingCategory = existingCategoryMap.get(defaultCategory.value);

      if (existingCategory) {
        const isNotCustom = !existingCategory.custom;
        const needsLocalization = !existingCategory.label.startsWith('com_');

        if (isNotCustom && needsLocalization) {
          updates.push({
            value: defaultCategory.value,
            label: defaultCategory.label,
            description: defaultCategory.description,
          });
        }
      } else {
        await createCategory({
          ...defaultCategory,
          isActive: true,
          custom: false,
        });
        created++;
      }
    }

    for (const update of updates) {
      await getDb()
        .update(agentCategories)
        .set({ label: update.label, description: update.description })
        .where(and(eq(agentCategories.value, update.value), eq(agentCategories.custom, false)));
    }

    return updates.length > 0 || created > 0;
  }

  return {
    getActiveCategories,
    getCategoriesWithCounts,
    getValidCategoryValues,
    seedCategories,
    findCategoryByValue,
    createCategory,
    updateCategory,
    deleteCategory,
    findCategoryById,
    getAllCategories,
    ensureDefaultCategories,
  };
}

export type AgentCategoryMethods = ReturnType<typeof createAgentCategoryMethods>;
