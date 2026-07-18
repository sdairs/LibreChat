import { and, eq, gt, isNull, or } from 'drizzle-orm';

import { runAsSystem } from '~/config/tenantContext';
import { getDb, getInsertTenantId } from '~/db';
import { kv } from '~/db/schema';
import logger from '~/config/winston';

import type { JsonValue } from './expressSession';

/** Any JSON value a keyv store may persist into the `kv.value` column (keyv serializes to a string). */
export type KvValue = JsonValue;

/**
 * The kv store is tenant-unaware (§2f kv): it backs process-wide caches (BAN lists, encoded
 * domains) minted outside any request tenant context. Running every op as system keeps reads/writes
 * independent of ambient tenant state and sidesteps strict-isolation throws, while inserts still
 * persist `tenant_id = ''`. Namespace isolation is enforced by the `namespace` column, not tenancy.
 */
function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return runAsSystem(fn);
}

/** Reads a live (non-expired) value by `(namespace, key)`; expired rows are ignored (P4 sweeper purges). */
export async function getKv<TValue extends KvValue = KvValue>(
  namespace: string,
  key: string,
): Promise<TValue | null> {
  try {
    return await asSystem(async () => {
      const [row] = await getDb()
        .select({ value: kv.value })
        .from(kv)
        .where(
          and(
            eq(kv.namespace, namespace),
            eq(kv.key, key),
            or(isNull(kv.expiresAt), gt(kv.expiresAt, new Date())),
          ),
        )
        .limit(1);
      return row ? (row.value as TValue) : null;
    });
  } catch (error) {
    logger.error('[getKv] Error reading value:', error);
    throw error;
  }
}

/** Upserts a value and its absolute expiry by `(namespace, key)`. `null` expiry means no TTL. */
export async function setKv(
  namespace: string,
  key: string,
  value: KvValue,
  expiresAt: Date | null,
): Promise<void> {
  try {
    await asSystem(async () => {
      await getDb()
        .insert(kv)
        .values({ namespace, key, value, expiresAt, tenantId: getInsertTenantId() })
        .onConflictDoUpdate({
          target: [kv.namespace, kv.key],
          set: { value, expiresAt, updatedAt: new Date() },
        });
    });
  } catch (error) {
    logger.error('[setKv] Error writing value:', error);
    throw error;
  }
}

/** Deletes a single entry by `(namespace, key)`; returns whether a row was removed. */
export async function deleteKv(namespace: string, key: string): Promise<boolean> {
  try {
    return await asSystem(async () => {
      const deleted = await getDb()
        .delete(kv)
        .where(and(eq(kv.namespace, namespace), eq(kv.key, key)))
        .returning({ key: kv.key });
      return deleted.length > 0;
    });
  } catch (error) {
    logger.error('[deleteKv] Error deleting value:', error);
    throw error;
  }
}

/** Deletes every entry in a namespace (keyv `clear`). */
export async function clearKv(namespace: string): Promise<void> {
  try {
    await asSystem(async () => {
      await getDb().delete(kv).where(eq(kv.namespace, namespace));
    });
  } catch (error) {
    logger.error('[clearKv] Error clearing namespace:', error);
    throw error;
  }
}

/**
 * Factory retained for the `createMethods` wiring, mirroring {@link createExpressSessionMethods}.
 * The methods are stateless module functions so the keyv store adapter can also import them directly.
 */
export function createKvMethods(): {
  getKv: typeof getKv;
  setKv: typeof setKv;
  deleteKv: typeof deleteKv;
  clearKv: typeof clearKv;
} {
  return { getKv, setKv, deleteKv, clearKv };
}

export type KvMethods = ReturnType<typeof createKvMethods>;
