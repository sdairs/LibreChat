import { Time, CacheKeys } from 'librechat-data-provider';
import type { Keyv } from 'keyv';
import { standardCache } from './cacheFactory';
import { math } from '~/utils';

const cacheTtl = math(process.env.USER_PRINCIPALS_CACHE_TTL_MS, Time.FIVE_MINUTES);

export type UserPrincipalsCache = Keyv & {
  crossProcess?: boolean;
  lockWaitMs?: number;
  staleEvictionDelayMs?: number;
  acquireLock?: (key: string) => Promise<string | null>;
  releaseLock?: (key: string, token: string) => Promise<void>;
};

let memoizedCache: UserPrincipalsCache | undefined;

/**
 * Cache for resolved group memberships used by ACL principal resolution
 * (`getUserPrincipals`). In-process only — single-instance deployments do not
 * need cross-container build locking or stale-rewrite eviction, so the lock
 * helpers are never attached.
 * Returns undefined when disabled via USER_PRINCIPALS_CACHE_TTL_MS=0.
 */
export function userPrincipalsCache(): UserPrincipalsCache | undefined {
  if (cacheTtl <= 0) {
    return undefined;
  }
  if (memoizedCache) {
    return memoizedCache;
  }
  memoizedCache = standardCache(CacheKeys.USER_PRINCIPALS, cacheTtl);
  return memoizedCache;
}
