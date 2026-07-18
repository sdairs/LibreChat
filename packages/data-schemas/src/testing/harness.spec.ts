import { and, eq } from 'drizzle-orm';

import type { TestDb } from './db';

import { getInsertTenantId } from '../db/tenant';
import { tenantStorage } from '../config/tenantContext';
import { createTestDb } from './db';
import { kv } from '../db/schema';

let testDb: TestDb;

beforeAll(async () => {
  testDb = await createTestDb();
});

afterAll(async () => {
  await testDb.drop();
});

describe('Postgres test harness', () => {
  it('inserts and selects a kv row via drizzle as librechat_app under a tenant context', async () => {
    const tenantId = 'tenant-smoke';

    await tenantStorage.run({ tenantId }, async () => {
      await testDb.db.insert(kv).values({
        namespace: 'harness',
        key: 'smoke',
        value: { ok: true },
        tenantId: getInsertTenantId(),
      });

      const rows = await testDb.db
        .select()
        .from(kv)
        .where(and(eq(kv.namespace, 'harness'), eq(kv.key, 'smoke')));

      expect(rows).toHaveLength(1);
      expect(rows[0].tenantId).toBe(tenantId);
      expect(rows[0].value).toEqual({ ok: true });
    });
  });
});
