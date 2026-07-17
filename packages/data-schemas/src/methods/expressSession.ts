import { and, eq, gt, sql } from 'drizzle-orm';

import { runAsSystem } from '~/config/tenantContext';
import { getDb, getInsertTenantId } from '~/db';
import { expressSessions } from '~/db/schema';
import logger from '~/config/winston';

/** JSON primitive stored inside a serialized express-session payload. */
export type JsonPrimitive = string | number | boolean | null;

/** Any JSON value the session middleware may serialize into the `sess` column. */
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

/**
 * Default serialized session shape when a caller does not supply its own. The middleware owns the
 * concrete shape (cookie + arbitrary app keys); the DAL treats it as an opaque object and never
 * inspects it — the row's `expire` is computed by the store layer and passed in explicitly.
 */
export type ExpressSessionRecord = { [key: string]: JsonValue };

/**
 * The store is tenant-unaware (§2a express_sessions): sessions are minted pre-auth, before any
 * tenant context exists. Running every op as system keeps reads/writes independent of ambient
 * tenant state and sidesteps strict-isolation throws, while inserts still persist `tenant_id = ''`.
 */
function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return runAsSystem(fn);
}

/** Reads a live (non-expired) session payload by `sid`; expired rows are ignored (P4 sweeper purges). */
export async function getExpressSession<TSess extends object = ExpressSessionRecord>(
  sid: string,
): Promise<TSess | null> {
  try {
    return await asSystem(async () => {
      const [row] = await getDb()
        .select({ sess: expressSessions.sess })
        .from(expressSessions)
        .where(and(eq(expressSessions.sid, sid), gt(expressSessions.expire, new Date())))
        .limit(1);
      return row ? (row.sess as TSess) : null;
    });
  } catch (error) {
    logger.error('[getExpressSession] Error reading session:', error);
    throw error;
  }
}

/** Upserts a session payload and its absolute expiry by `sid`. */
export async function setExpressSession<TSess extends object>(
  sid: string,
  sess: TSess,
  expire: Date,
): Promise<void> {
  try {
    await asSystem(async () => {
      await getDb()
        .insert(expressSessions)
        .values({ sid, sess, expire, tenantId: getInsertTenantId() })
        .onConflictDoUpdate({
          target: expressSessions.sid,
          set: { sess, expire, updatedAt: new Date() },
        });
    });
  } catch (error) {
    logger.error('[setExpressSession] Error writing session:', error);
    throw error;
  }
}

/** Extends a session's expiry without rewriting its payload (express-session `touch`). */
export async function touchExpressSession(sid: string, expire: Date): Promise<void> {
  try {
    await asSystem(async () => {
      await getDb().update(expressSessions).set({ expire }).where(eq(expressSessions.sid, sid));
    });
  } catch (error) {
    logger.error('[touchExpressSession] Error touching session:', error);
    throw error;
  }
}

/** Deletes a single session by `sid`. */
export async function destroyExpressSession(sid: string): Promise<void> {
  try {
    await asSystem(async () => {
      await getDb().delete(expressSessions).where(eq(expressSessions.sid, sid));
    });
  } catch (error) {
    logger.error('[destroyExpressSession] Error destroying session:', error);
    throw error;
  }
}

/** Lists every live (non-expired) session with its `sid` (express-session `all`). */
export async function listExpressSessions<TSess extends object = ExpressSessionRecord>(): Promise<
  Array<{ sid: string; sess: TSess }>
> {
  try {
    return await asSystem(async () => {
      const rows = await getDb()
        .select({ sid: expressSessions.sid, sess: expressSessions.sess })
        .from(expressSessions)
        .where(gt(expressSessions.expire, new Date()));
      return rows.map((row) => ({ sid: row.sid, sess: row.sess as TSess }));
    });
  } catch (error) {
    logger.error('[listExpressSessions] Error listing sessions:', error);
    throw error;
  }
}

/** Deletes every session row (express-session `clear`). */
export async function clearExpressSessions(): Promise<void> {
  try {
    await asSystem(async () => {
      await getDb().delete(expressSessions);
    });
  } catch (error) {
    logger.error('[clearExpressSessions] Error clearing sessions:', error);
    throw error;
  }
}

/** Counts live (non-expired) sessions (express-session `length`). */
export async function countExpressSessions(): Promise<number> {
  try {
    return await asSystem(async () => {
      const [row] = await getDb()
        .select({ value: sql<number>`count(*)::int` })
        .from(expressSessions)
        .where(gt(expressSessions.expire, new Date()));
      return row?.value ?? 0;
    });
  } catch (error) {
    logger.error('[countExpressSessions] Error counting sessions:', error);
    throw error;
  }
}

/**
 * Factory retained for the frozen `createMethods` wiring (p2-conventions §1). The `mongoose` param
 * is unused (the store is fully PG-backed) and is dropped by the final P2 cleanup agent. The methods
 * are stateless module functions so the express-session store can also import them directly.
 */
export function createExpressSessionMethods(_mongoose: typeof import('mongoose')): {
  getExpressSession: typeof getExpressSession;
  setExpressSession: typeof setExpressSession;
  touchExpressSession: typeof touchExpressSession;
  destroyExpressSession: typeof destroyExpressSession;
  listExpressSessions: typeof listExpressSessions;
  clearExpressSessions: typeof clearExpressSessions;
  countExpressSessions: typeof countExpressSessions;
} {
  return {
    getExpressSession,
    setExpressSession,
    touchExpressSession,
    destroyExpressSession,
    listExpressSessions,
    clearExpressSessions,
    countExpressSessions,
  };
}

export type ExpressSessionMethods = ReturnType<typeof createExpressSessionMethods>;
