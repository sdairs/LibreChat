import { Keyv } from 'keyv';
import { Time, CacheKeys } from 'librechat-data-provider';
import { PgSessionStore } from './sessions';
import { violationFile } from './keyvFiles';

/**
 * Memoized in-memory Keyv instances keyed by namespace.
 * Each `new Keyv()` gets its own internal Map, so callers that write in one
 * call-site and read in another would see an empty store. Memoizing ensures a
 * single shared Map per namespace across the entire bundle.
 *
 * Only applies to the plain in-memory path (no custom fallbackStore).
 */
const inMemoryCacheMap = new Map<string, Keyv>();

/**
 * Creates an in-memory cache instance. Suitable for general caching needs.
 *
 * Instances are memoized by namespace so that every call-site shares the same
 * underlying `Map`. The first caller's TTL wins for a given namespace.
 *
 * @param namespace - The cache namespace.
 * @param ttl - Time to live for cache entries.
 * @param fallbackStore - Optional backing store (e.g. file-based for violations).
 * @returns Cache instance.
 */
export const standardCache = (namespace: string, ttl?: number, fallbackStore?: object): Keyv => {
  if (fallbackStore) {
    return new Keyv({ store: fallbackStore, namespace, ttl });
  }
  const existing = inMemoryCacheMap.get(namespace);
  if (existing) {
    return existing;
  }
  const cache = new Keyv({ namespace, ttl });
  inMemoryCacheMap.set(namespace, cache);
  return cache;
};

/** Convenience accessor for the TOKEN_CONFIG cache namespace. */
export const tokenConfigCache = (): Keyv =>
  standardCache(CacheKeys.TOKEN_CONFIG, Time.THIRTY_MINUTES);

/**
 * Creates a cache instance for storing violation data.
 * Uses a file-based fallback store.
 * @param namespace - The cache namespace for violations.
 * @param ttl - Time to live for cache entries.
 * @returns Cache instance for violations.
 */
export const violationCache = (namespace: string, ttl?: number): Keyv => {
  return standardCache(`violations:${namespace}`, ttl, violationFile);
};

/**
 * Creates a PostgreSQL-backed express-session store (OpenID/SAML sessions survive app restarts).
 * @param namespace - The session namespace (unused; all sessions share the `express_sessions` table
 *   and are keyed by their unique `sid`).
 * @param ttl - Fallback TTL (ms) for cookies without `expires`/`maxAge`.
 * @returns Session store instance.
 */
export const sessionCache = (namespace: string, ttl?: number): PgSessionStore => {
  return new PgSessionStore({ ttl });
};

/**
 * Rate limiter store accessor.
 * Single-process deployments use express-rate-limit's in-memory MemoryStore,
 * which is selected by returning `undefined`.
 * @param prefix - The key prefix for rate limiting.
 * @returns Always `undefined` (in-memory MemoryStore).
 */
export const limiterCache = (prefix: string): undefined => {
  if (!prefix) {
    throw new Error('prefix is required');
  }
  return undefined;
};
