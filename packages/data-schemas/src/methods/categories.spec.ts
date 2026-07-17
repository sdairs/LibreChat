import mongoose from 'mongoose';

import type { TestDb } from '../testing';

import { createTestDb, truncateAllTables } from '../testing';
import { setDbForTests, getInsertTenantId } from '../db';
import { createCategoriesMethods } from './categories';
import { categories } from '../db/schema';

const { getCategories } = createCategoriesMethods(mongoose);

const DEFAULT_VALUES = [
  'idea',
  'travel',
  'teach_or_explain',
  'write',
  'shop',
  'code',
  'misc',
  'roleplay',
  'finance',
];

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
});

describe('getCategories', () => {
  it('seeds the default categories on a fresh database and returns them in order', async () => {
    const result = await getCategories();
    expect(result.map((c) => c.value)).toEqual(DEFAULT_VALUES);
    expect(result[0]).toEqual({ label: 'com_ui_idea', value: 'idea' });
  });

  it('is idempotent — repeated calls never duplicate the seeded rows', async () => {
    await getCategories();
    const second = await getCategories();
    expect(second).toHaveLength(DEFAULT_VALUES.length);

    const rows = await t.db.select().from(categories);
    expect(rows).toHaveLength(DEFAULT_VALUES.length);
  });

  it('backfills defaults when only a custom category is present, and includes the custom one', async () => {
    await t.db
      .insert(categories)
      .values({ label: 'Custom', value: 'custom', tenantId: getInsertTenantId() });

    const result = await getCategories();
    const values = result.map((c) => c.value);
    expect(values).toContain('custom');
    for (const value of DEFAULT_VALUES) {
      expect(values).toContain(value);
    }
    expect(result).toHaveLength(DEFAULT_VALUES.length + 1);
  });

  it('does not re-seed once the full default set is present', async () => {
    await getCategories();
    await getCategories();
    const rows = await t.db.select().from(categories);
    expect(rows).toHaveLength(DEFAULT_VALUES.length);
  });
});
