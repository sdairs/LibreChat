import { and, eq } from 'drizzle-orm';

import type { TestDb } from '../testing/db';

import { getInsertTenantId } from './tenant';
import { getDb, setDbForTests } from './client';
import { tenantStorage } from '../config/tenantContext';
import { createTestDb } from '../testing/db';
import { kv } from './schema';

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
  setDbForTests(testDb.app);
});

afterAll(async () => {
  setDbForTests(undefined);
  await testDb.drop();
});

/**
 * Guards the api-workspace test bridge (p2-schema §7): DAL methods bind `getDb()` per call, so an
 * injected handle must be the one they observe, and writes through it must land in the injected DB.
 */
describe('setDbForTests bridge', () => {
  it('makes getDb() return the injected handle', () => {
    expect(getDb()).toBe(testDb.app.db);
  });

  it('routes a kv insert through getDb() into the injected test database', async () => {
    await tenantStorage.run({ tenantId: 'tenant-bridge' }, async () => {
      await getDb()
        .insert(kv)
        .values({
          namespace: 'bridge',
          key: 'k',
          value: { injected: true },
          tenantId: getInsertTenantId(),
        });

      const rows = await getDb()
        .select()
        .from(kv)
        .where(and(eq(kv.namespace, 'bridge'), eq(kv.key, 'k')));

      expect(rows).toHaveLength(1);
      expect(rows[0].value).toEqual({ injected: true });
      expect(rows[0].tenantId).toBe('tenant-bridge');
    });
  });
});
