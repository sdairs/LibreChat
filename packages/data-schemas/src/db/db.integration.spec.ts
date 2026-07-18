import { and, eq, sql } from 'drizzle-orm';
import { DrizzleQueryError } from 'drizzle-orm/errors';

import type { TestDb } from '../testing/db';

import { getInsertTenantId, TenantIsolationError } from './tenant';
import { runAsSystem, tenantStorage } from '../config/tenantContext';
import { createTestDb } from '../testing/db';
import { kv } from './schema';

let testDb: TestDb;

/** Awaits a promise expected to reject and returns the thrown value for assertion. */
async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject, but it resolved');
}

beforeAll(async () => {
  testDb = await createTestDb();
});

afterAll(async () => {
  await testDb.drop();
});

/**
 * Proof matrix for the tenant-isolation stack (RLS policy + lazy-GUC pool wrapper). Every case
 * connects as the non-owner `librechat_app` role so RLS is actually enforced, and asserts a
 * distinct property of the mechanism decided in `plans/p1-decisions.md` §1.
 */
describe('Postgres RLS + tenant wrapper proof matrix', () => {
  it('round-trips a kv row through the wrapped drizzle handle under a tenant context', async () => {
    const namespace = 'ns-roundtrip';
    const tenantId = 'tenant-roundtrip';

    await tenantStorage.run({ tenantId }, async () => {
      await testDb.db.insert(kv).values({
        namespace,
        key: 'k',
        value: { ok: true },
        tenantId: getInsertTenantId(),
      });

      const rows = await testDb.db
        .select()
        .from(kv)
        .where(and(eq(kv.namespace, namespace), eq(kv.key, 'k')));

      expect(rows).toHaveLength(1);
      expect(rows[0].tenantId).toBe(tenantId);
      expect(rows[0].value).toEqual({ ok: true });
    });
  });

  it('fails closed: a raw app-role connection with no GUC set sees zero rows', async () => {
    const namespace = 'ns-failclosed';

    await tenantStorage.run({ tenantId: 'tenant-failclosed' }, async () => {
      await testDb.db.insert(kv).values({
        namespace,
        key: 'k',
        value: { secret: true },
        tenantId: getInsertTenantId(),
      });
    });

    const raw = await testDb.rawPool.query<{ namespace: string }>(
      'SELECT namespace FROM kv WHERE namespace = $1',
      [namespace],
    );

    expect(raw.rows).toHaveLength(0);
  });

  it('scopes by tenant: a different tenant context sees zero rows', async () => {
    const namespace = 'ns-wrongtenant';

    await tenantStorage.run({ tenantId: 'tenant-owner' }, async () => {
      await testDb.db.insert(kv).values({
        namespace,
        key: 'k',
        value: { owner: true },
        tenantId: getInsertTenantId(),
      });
    });

    await tenantStorage.run({ tenantId: 'tenant-other' }, async () => {
      const rows = await testDb.db.select().from(kv).where(eq(kv.namespace, namespace));
      expect(rows).toHaveLength(0);
    });
  });

  it("sees the '' default-tenant rows when no tenant context is set", async () => {
    const namespace = 'ns-default';

    await testDb.db.insert(kv).values({
      namespace,
      key: 'k',
      value: { def: true },
      tenantId: getInsertTenantId(),
    });

    const rows = await testDb.db.select().from(kv).where(eq(kv.namespace, namespace));

    expect(rows).toHaveLength(1);
    expect(rows[0].tenantId).toBe('');
  });

  it('rejects a cross-tenant INSERT via the WITH CHECK clause', async () => {
    const namespace = 'ns-withcheck';

    await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
      const error = await captureRejection(
        testDb.db.insert(kv).values({
          namespace,
          key: 'k',
          value: { smuggled: true },
          tenantId: 'tenant-b',
        }),
      );
      expect(error).toBeInstanceOf(DrizzleQueryError);
      expect((error as DrizzleQueryError).cause?.message).toMatch(/row-level security/i);
    });
  });

  it('sees every tenant through the wrapper under runAsSystem', async () => {
    const namespace = 'ns-system';

    await tenantStorage.run({ tenantId: 'tenant-sys-a' }, async () => {
      await testDb.db.insert(kv).values({
        namespace,
        key: 'a',
        value: { t: 'a' },
        tenantId: getInsertTenantId(),
      });
    });

    await tenantStorage.run({ tenantId: 'tenant-sys-b' }, async () => {
      await testDb.db.insert(kv).values({
        namespace,
        key: 'b',
        value: { t: 'b' },
        tenantId: getInsertTenantId(),
      });
    });

    await runAsSystem(async () => {
      const rows = await testDb.db.select().from(kv).where(eq(kv.namespace, namespace));
      const tenants = rows.map((row) => row.tenantId).sort();
      expect(tenants).toEqual(['tenant-sys-a', 'tenant-sys-b']);
    });
  });

  it('lazily sets the GUC: once per tenant, again only on switch', async () => {
    const local = await createTestDb();
    try {
      const namespace = 'ns-lazy';
      const before = local.app.setConfigCount();

      await tenantStorage.run({ tenantId: 'tenant-lazy-x' }, async () => {
        await local.db.select().from(kv).where(eq(kv.namespace, namespace));
        await local.db.select().from(kv).where(eq(kv.namespace, namespace));
      });

      expect(local.app.setConfigCount()).toBe(before + 1);

      await tenantStorage.run({ tenantId: 'tenant-lazy-y' }, async () => {
        await local.db.select().from(kv).where(eq(kv.namespace, namespace));
      });

      expect(local.app.setConfigCount()).toBe(before + 2);
    } finally {
      await local.drop();
    }
  });

  it('throws TenantIsolationError before any query in strict mode with no tenant', async () => {
    process.env.TENANT_ISOLATION_STRICT = 'true';
    const before = testDb.app.setConfigCount();
    try {
      const error = await captureRejection(testDb.db.select().from(kv));
      expect(error).toBeInstanceOf(DrizzleQueryError);
      expect((error as DrizzleQueryError).cause).toBeInstanceOf(TenantIsolationError);
      expect(testDb.app.setConfigCount()).toBe(before);
    } finally {
      delete process.env.TENANT_ISOLATION_STRICT;
    }
  });

  it('asserts the tenant via SET LOCAL inside withTransaction and reverts after commit', async () => {
    const local = await createTestDb();
    try {
      const namespace = 'ns-txn';

      await tenantStorage.run({ tenantId: 'tenant-txn-b' }, async () => {
        await local.db.insert(kv).values({
          namespace,
          key: 'b',
          value: { who: 'b' },
          tenantId: getInsertTenantId(),
        });
      });

      await tenantStorage.run({ tenantId: 'tenant-txn-a' }, async () => {
        await local.app.withTransaction(async (tx) => {
          const setting = await tx.execute<{ t: string }>(
            sql`SELECT current_setting('app.tenant_id', true) AS t`,
          );
          expect(setting.rows[0].t).toBe('tenant-txn-a');

          await tx.insert(kv).values({
            namespace,
            key: 'a',
            value: { who: 'a' },
            tenantId: getInsertTenantId(),
          });

          const inside = await tx.select().from(kv).where(eq(kv.namespace, namespace));
          expect(inside).toHaveLength(1);
          expect(inside[0].tenantId).toBe('tenant-txn-a');
        });
      });

      await tenantStorage.run({ tenantId: 'tenant-txn-b' }, async () => {
        const rows = await local.db.select().from(kv).where(eq(kv.namespace, namespace));
        expect(rows).toHaveLength(1);
        expect(rows[0].tenantId).toBe('tenant-txn-b');
      });
    } finally {
      await local.drop();
    }
  });
});
