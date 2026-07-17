import mongoose from 'mongoose';

import type { TestDb } from '~/testing';

import { tenantStorage } from '~/config/tenantContext';
import { createTestDb, truncateAllTables } from '~/testing';
import { getDb, getInsertTenantId, newId, setDbForTests } from '~/db';
import { createAgentCategoryMethods } from './agentCategory';
import { agentCategories } from '~/db/schema';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const TENANT_A = 'tenant-aaaaaaaaaaaaaaaaaaaa';
const TENANT_B = 'tenant-bbbbbbbbbbbbbbbbbbbb';

let t: TestDb;
let methods: ReturnType<typeof createAgentCategoryMethods>;

function runAs<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  return tenantStorage.run({ tenantId }, fn);
}

/** Inserts a category under the given tenant context so RLS stamps the row's `tenant_id`. */
async function seedCategory(tenantId: string, value: string): Promise<void> {
  await runAs(tenantId, async () => {
    await getDb()
      .insert(agentCategories)
      .values({ id: newId(), value, label: value, isActive: true, tenantId: getInsertTenantId() });
  });
}

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
  methods = createAgentCategoryMethods(mongoose);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
});

describe('getValidCategoryValues is scoped to the active tenant (RLS)', () => {
  it('returns only the current tenant category values', async () => {
    await seedCategory(TENANT_A, 'alpha');
    await seedCategory(TENANT_B, 'beta');

    const aValues = await runAs(TENANT_A, () => methods.getValidCategoryValues());
    expect(aValues).toEqual(['alpha']);

    const bValues = await runAs(TENANT_B, () => methods.getValidCategoryValues());
    expect(bValues).toEqual(['beta']);
  });
});
