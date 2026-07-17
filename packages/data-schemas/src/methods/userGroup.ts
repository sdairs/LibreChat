import { Types } from 'mongoose';
import { PgTransaction } from 'drizzle-orm/pg-core';
import { and, eq, inArray, ne, notInArray, or, sql } from 'drizzle-orm';
import { CacheKeys, PrincipalType } from 'librechat-data-provider';

import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { UpdateWriteOpResult } from 'mongoose';
import type { TUser, TPrincipalSearchResult } from 'librechat-data-provider';
import type { DbClient, DbTransaction } from '~/db';
import type { CacheStore, IGroup, IUser } from '~/types';

import { getDb, getInsertTenantId, inTransaction, newId, stripNulls } from '~/db';
import { groups, roles, users } from '~/db/schema';
import { scopedCacheKey } from '~/config/tenantContext';

export interface UserGroupDeps {
  /** Returns the USER_PRINCIPALS cache store when principal caching is enabled. From getLogStores. */
  getCache?: (key: string) => CacheStore | undefined;
}

type PendingGroupLookup = { promise: Promise<string[]>; markStale: () => void };

/** Same-process dedup of concurrent cache builds, keyed by scoped member cache key. */
const pendingGroupLookups = new Map<string, PendingGroupLookup>();
const GROUP_LOCK_POLL_MS = 50;
/** Above this many member keys, invalidation clears the namespace instead of fanning out deletes. */
const INVALIDATION_CLEAR_THRESHOLD = 1000;
/** Fallback delay for the second invalidation pass when the store sets none. */
const DEFAULT_STALE_EVICTION_DELAY_MS = 3000;

/** uuidv7 string shape — cached group ids are the `groups.id` uuid primary keys. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isCachedGroupId = (value: unknown): value is string =>
  typeof value === 'string' && UUID_RE.test(value);

/** Full `groups` row shape. */
type GroupRow = typeof groups.$inferSelect;

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a PG row is mapped to a plain lean object here and
 * presented as the P0 client-contract `IGroup` (a mongoose `Document` subtype at the type level; a
 * plain object with a string `_id` at runtime, which is what the frozen surface consumers read).
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/**
 * Applies a Mongo-style `{ field: 0 | 1 }` projection to an already-mapped doc. Any `1` (other than
 * `_id`) selects inclusion mode (keep only those fields, plus `_id` unless `_id: 0`); otherwise the
 * `0`-valued fields are removed. Mongo always keeps `_id` in inclusion mode unless excluded.
 */
function applyGroupProjection(
  doc: Record<string, unknown>,
  projection: Record<string, 0 | 1>,
): void {
  const keys = Object.keys(projection);
  if (keys.length === 0) {
    return;
  }
  const including = keys.some((key) => projection[key] === 1 && key !== '_id');
  if (including) {
    const keep = new Set(keys.filter((key) => projection[key] === 1));
    if (projection._id !== 0) {
      keep.add('_id');
    }
    for (const key of Object.keys(doc)) {
      if (!keep.has(key)) {
        delete doc[key];
      }
    }
    return;
  }
  for (const key of keys) {
    if (projection[key] === 0) {
      delete doc[key];
    }
  }
}

/** Maps a PG `groups` row to a lean, Mongo-parity `IGroup` (renames `id`→`_id`, drops `null`s). */
function toGroupDoc(row: Partial<GroupRow>, projection?: Record<string, 0 | 1>): IGroup {
  const doc: Record<string, unknown> = stripNulls({
    _id: row.id,
    name: row.name,
    description: row.description,
    email: row.email,
    avatar: row.avatar,
    memberIds: row.memberIds,
    source: row.source,
    idOnTheSource: row.idOnTheSource,
    tenantId: row.tenantId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
  if (projection) {
    applyGroupProjection(doc, projection);
  }
  return toLean<IGroup>(doc);
}

/** Copies writable `IGroup` fields onto a `groups` column payload (no `id`/`tenantId`). */
function toGroupColumnValues(data: Partial<IGroup>): Partial<typeof groups.$inferInsert> {
  const values: Partial<typeof groups.$inferInsert> = {};
  if (data.name !== undefined) {
    values.name = data.name;
  }
  if (data.description !== undefined) {
    values.description = data.description;
  }
  if (data.email !== undefined) {
    values.email = data.email;
  }
  if (data.avatar !== undefined) {
    values.avatar = data.avatar;
  }
  if (data.memberIds !== undefined) {
    values.memberIds = data.memberIds;
  }
  if (data.source !== undefined) {
    values.source = data.source;
  }
  if (data.idOnTheSource !== undefined) {
    values.idOnTheSource = data.idOnTheSource;
  }
  return values;
}

/** True when the executor is an open transaction (a caller threaded one in). */
function isTransaction(db: DbClient): db is DbTransaction {
  return db instanceof PgTransaction;
}

/** Escapes ILIKE wildcards so a search pattern matches literally (Mongo regex-metachar parity). */
function escapeLike(pattern: string): string {
  return pattern.replace(/[\\%_]/g, '\\$&');
}

/** Extracts member-id string values from a `$addToSet`/`$pull` operand (scalar or `{ $each }`). */
function extractMemberValues(operand: unknown): string[] {
  if (typeof operand === 'string') {
    return [operand];
  }
  if (operand instanceof Types.ObjectId) {
    return [operand.toString()];
  }
  if (Array.isArray(operand)) {
    return operand.map((value) => value.toString());
  }
  if (operand !== null && typeof operand === 'object') {
    const each = (operand as { $each?: unknown }).$each;
    if (Array.isArray(each)) {
      return each.map((value) => value.toString());
    }
  }
  return [];
}

/** Extracts member ids referenced by a group update; indeterminate when they cannot be enumerated. */
function collectMemberIdsFromGroupUpdate(update: Record<string, unknown>): {
  memberIds: string[];
  indeterminate: boolean;
} {
  if (Array.isArray(update)) {
    /** Aggregation-pipeline updates: affected members cannot be statically enumerated. */
    return { memberIds: [], indeterminate: true };
  }
  const memberIds: string[] = [];

  const collect = (value: unknown): boolean => {
    if (typeof value === 'string') {
      memberIds.push(value);
      return true;
    }
    if (value instanceof Types.ObjectId) {
      memberIds.push(value.toString());
      return true;
    }
    if (Array.isArray(value)) {
      return value.every(collect);
    }
    if (value !== null && typeof value === 'object') {
      const modifiers = value as { $each?: unknown; $in?: unknown };
      if (Array.isArray(modifiers.$each)) {
        return modifiers.$each.every(collect);
      }
      if (Array.isArray(modifiers.$in)) {
        return modifiers.$in.every(collect);
      }
    }
    return false;
  };

  let indeterminate = false;
  for (const [operator, operand] of Object.entries(update)) {
    const touchesMembers =
      operator === 'memberIds' ||
      (operand !== null &&
        typeof operand === 'object' &&
        'memberIds' in (operand as Record<string, unknown>));
    if (!touchesMembers) {
      continue;
    }
    if (operator === '$addToSet' || operator === '$push' || operator === '$pull') {
      indeterminate = !collect((operand as Record<string, unknown>).memberIds) || indeterminate;
    } else if (operator === '$pullAll') {
      const values = (operand as Record<string, unknown>).memberIds;
      indeterminate = !Array.isArray(values) || !values.every(collect) || indeterminate;
    } else {
      /** Wholesale replacement ($set, $unset, direct assignment): affected members are unknown. */
      indeterminate = true;
    }
  }

  return { memberIds, indeterminate };
}

/** Column set for the small set of scalar `groups` fields a filter/update may target. */
const GROUP_SCALAR_COLUMNS = {
  _id: groups.id,
  source: groups.source,
  idOnTheSource: groups.idOnTheSource,
  name: groups.name,
  email: groups.email,
  description: groups.description,
} as const;

/** Translates a Mongo scalar/`$in`/`$nin`/`$ne` comparison on a non-array column into SQL. */
function scalarComparison(
  column: (typeof GROUP_SCALAR_COLUMNS)[keyof typeof GROUP_SCALAR_COLUMNS],
  value: unknown,
): SQL {
  if (value instanceof RegExp) {
    return value.flags.includes('i')
      ? sql`${column} ~* ${value.source}`
      : sql`${column} ~ ${value.source}`;
  }
  if (value !== null && typeof value === 'object') {
    const operators = value as { $in?: unknown; $nin?: unknown; $ne?: unknown };
    if (Array.isArray(operators.$in)) {
      return inArray(column, operators.$in as string[]);
    }
    if (Array.isArray(operators.$nin)) {
      return notInArray(column, operators.$nin as string[]);
    }
    if (operators.$ne !== undefined) {
      return ne(column, operators.$ne as string);
    }
  }
  return eq(column, value as string);
}

/** Translates a Mongo comparison on the `member_ids` array column (membership / `$ne` non-membership). */
function memberIdsComparison(value: unknown): SQL {
  if (value !== null && typeof value === 'object' && !(value instanceof Types.ObjectId)) {
    const operators = value as { $ne?: unknown };
    if (operators.$ne !== undefined) {
      return sql`NOT (${operators.$ne as string} = ANY(${groups.memberIds}))`;
    }
  }
  const member = value instanceof Types.ObjectId ? value.toString() : (value as string);
  return sql`${member} = ANY(${groups.memberIds})`;
}

/** Builds a `WHERE` predicate from a Mongo-style group filter. */
function buildGroupFilter(filter: Record<string, unknown>): SQL | undefined {
  const conds: SQL[] = [];
  for (const [field, value] of Object.entries(filter)) {
    if (field === 'memberIds') {
      conds.push(memberIdsComparison(value));
      continue;
    }
    const column = GROUP_SCALAR_COLUMNS[field as keyof typeof GROUP_SCALAR_COLUMNS];
    if (!column) {
      throw new Error(`Unsupported group filter field: ${field}`);
    }
    conds.push(scalarComparison(column, value));
  }
  if (conds.length === 0) {
    return undefined;
  }
  return conds.length === 1 ? conds[0] : and(...conds);
}

/** Append-if-absent SQL for each value onto `member_ids` (`$addToSet` parity). */
function appendMemberIdsSql(values: string[]): SQL {
  let expr: SQL = sql`${groups.memberIds}`;
  for (const value of values) {
    expr = sql`CASE WHEN ${value} = ANY(${expr}) THEN ${expr} ELSE array_append(${expr}, ${value}) END`;
  }
  return expr;
}

/** Remove-all SQL for each value from `member_ids` (`$pull`/`$pullAll` parity). */
function removeMemberIdsSql(values: string[]): SQL {
  let expr: SQL = sql`${groups.memberIds}`;
  for (const value of values) {
    expr = sql`array_remove(${expr}, ${value})`;
  }
  return expr;
}

/** Merges a `$set`/pipeline-`$set` operand onto a column update payload. */
function applySetOperand(
  set: PgUpdateSetSource<typeof groups>,
  operand: Record<string, unknown>,
): void {
  for (const [field, value] of Object.entries(operand)) {
    if (field === 'memberIds') {
      set.memberIds = value as string[];
      continue;
    }
    const column = GROUP_SCALAR_COLUMNS[field as keyof typeof GROUP_SCALAR_COLUMNS];
    if (column && field !== '_id') {
      (set as Record<string, unknown>)[field] = value;
    }
  }
}

/** Translates a Mongo-style group update (object operators or an aggregation pipeline) into SQL. */
function buildGroupUpdate(update: Record<string, unknown>): PgUpdateSetSource<typeof groups> {
  const set: PgUpdateSetSource<typeof groups> = {};
  if (Array.isArray(update)) {
    for (const stage of update) {
      const stageSet = (stage as { $set?: Record<string, unknown> }).$set;
      if (stageSet) {
        applySetOperand(set, stageSet);
      }
    }
    return set;
  }
  for (const [operator, operand] of Object.entries(update)) {
    if (operator === '$set') {
      applySetOperand(set, operand as Record<string, unknown>);
    } else if (operator === '$addToSet') {
      set.memberIds = appendMemberIdsSql(
        extractMemberValues((operand as Record<string, unknown>).memberIds),
      );
    } else if (operator === '$push') {
      const values = extractMemberValues((operand as Record<string, unknown>).memberIds);
      set.memberIds = sql`array_cat(${groups.memberIds}, ${values})`;
    } else if (operator === '$pull') {
      set.memberIds = removeMemberIdsSql(
        extractMemberValues((operand as Record<string, unknown>).memberIds),
      );
    } else if (operator === '$pullAll') {
      set.memberIds = removeMemberIdsSql(
        extractMemberValues((operand as Record<string, unknown>).memberIds),
      );
    }
  }
  return set;
}

export function createUserGroupMethods(
  _mongoose: typeof import('mongoose'),
  deps: UserGroupDeps = {},
): {
  findGroupById: (
    groupId: string | Types.ObjectId,
    projection?: Record<string, 0 | 1>,
    db?: DbClient,
  ) => Promise<IGroup | null>;
  findGroupByExternalId: (
    idOnTheSource: string,
    source?: 'entra' | 'local',
    projection?: Record<string, 0 | 1>,
    db?: DbClient,
  ) => Promise<IGroup | null>;
  findGroupsByExternalIds: (
    idsOnTheSource: string[],
    source?: 'entra' | 'local',
    db?: DbClient,
  ) => Promise<IGroup[]>;
  findGroupsByNamePattern: (
    namePattern: string,
    source?: 'entra' | 'local' | null,
    limit?: number,
    db?: DbClient,
  ) => Promise<IGroup[]>;
  findGroupsByMemberId: (userId: string | Types.ObjectId, db?: DbClient) => Promise<IGroup[]>;
  createGroup: (groupData: Partial<IGroup>, db?: DbClient) => Promise<IGroup>;
  upsertGroupByExternalId: (
    idOnTheSource: string,
    source: 'entra' | 'local',
    updateData: Partial<IGroup>,
    db?: DbClient,
  ) => Promise<IGroup | null>;
  addUserToGroup: (
    userId: string | Types.ObjectId,
    groupId: string | Types.ObjectId,
    db?: DbClient,
  ) => Promise<{ user: IUser; group: IGroup | null }>;
  removeUserFromGroup: (
    userId: string | Types.ObjectId,
    groupId: string | Types.ObjectId,
    db?: DbClient,
  ) => Promise<{ user: IUser; group: IGroup | null }>;
  removeUserFromAllGroups: (userId: string | Types.ObjectId) => Promise<void>;
  findGroupByQuery: (filter: Record<string, unknown>, db?: DbClient) => Promise<IGroup | null>;
  updateGroupById: (
    groupId: string | Types.ObjectId,
    data: Record<string, unknown>,
    db?: DbClient,
  ) => Promise<IGroup | null>;
  bulkUpdateGroups: (
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: { db?: DbClient },
  ) => Promise<UpdateWriteOpResult>;
  getUserGroups: (userId: string | Types.ObjectId, db?: DbClient) => Promise<IGroup[]>;
  getUserPrincipals: (
    params: {
      userId: string | Types.ObjectId;
      role?: string | null;
      idOnTheSource?: string | null;
    },
    db?: DbClient,
  ) => Promise<Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>>;
  syncUserEntraGroups: (
    userId: string | Types.ObjectId,
    entraGroups: Array<{ id: string; name: string; description?: string; email?: string }>,
    db?: DbClient,
  ) => Promise<{
    user: IUser;
    addedGroups: IGroup[];
    removedGroups: IGroup[];
  }>;
  searchPrincipals: (
    searchPattern: string,
    limitPerType?: number,
    typeFilter?: Array<PrincipalType.USER | PrincipalType.GROUP | PrincipalType.ROLE> | null,
    db?: DbClient,
  ) => Promise<TPrincipalSearchResult[]>;
  calculateRelevanceScore: (item: TPrincipalSearchResult, searchPattern: string) => number;
  sortPrincipalsByRelevance: <
    T extends { _searchScore?: number; type: string; name?: string; email?: string },
  >(
    results: T[],
  ) => T[];
  listGroups: (
    filter?: {
      source?: 'local' | 'entra';
      search?: string;
      limit?: number;
      offset?: number;
    },
    db?: DbClient,
  ) => Promise<IGroup[]>;
  countGroups: (
    filter?: { source?: 'local' | 'entra'; search?: string },
    db?: DbClient,
  ) => Promise<number>;
  deleteGroup: (groupId: string | Types.ObjectId, db?: DbClient) => Promise<IGroup | null>;
  removeMemberById: (
    groupId: string | Types.ObjectId,
    memberId: string,
    db?: DbClient,
  ) => Promise<IGroup | null>;
} {
  const getPrincipalsCache = (): CacheStore | undefined =>
    deps.getCache?.(CacheKeys.USER_PRINCIPALS);

  /** Resolves the `groups.id` uuids a member key belongs to (`ANY(member_ids)` membership query). */
  async function queryGroupIds(memberId: string, db: DbClient = getDb()): Promise<string[]> {
    const rows = await db
      .select({ id: groups.id })
      .from(groups)
      .where(sql`${memberId} = ANY(${groups.memberIds})`);
    return rows.map((row) => row.id);
  }

  async function readCachedGroupIds(
    cache: CacheStore,
    cacheKey: string,
  ): Promise<string[] | undefined> {
    try {
      const cached = await cache.get(cacheKey);
      if (Array.isArray(cached) && cached.every(isCachedGroupId)) {
        return cached;
      }
    } catch {
      /** Cache failures must not block permission checks. */
    }
    return undefined;
  }

  /**
   * Resolves group ids for a member key (`idOnTheSource` for external users, else the
   * raw user id), cached per member. Concurrent same-process misses share one build;
   * Redis-backed stores also dedupe cross-process builds via a short-lived lock.
   * Transaction-scoped reads bypass the cache entirely.
   */
  async function getMemberGroupIds(memberId: string, db: DbClient = getDb()): Promise<string[]> {
    const cache = isTransaction(db) ? undefined : getPrincipalsCache();
    if (!cache) {
      return queryGroupIds(memberId, db);
    }

    const cacheKey = scopedCacheKey(memberId);
    const fastPath = await readCachedGroupIds(cache, cacheKey);
    if (fastPath) {
      return fastPath;
    }

    const pending = pendingGroupLookups.get(cacheKey);
    if (pending) {
      return pending.promise;
    }

    /** Invalidation flips this so an in-flight build skips its now-stale cache write. */
    let stale = false;
    /**
     * The `_LOCK` prefix keeps raw lock keys disjoint from Keyv data keys
     * (always `USER_PRINCIPALS:<key>`), even for member ids ending in `:lock`.
     */
    const lockKey = `${CacheKeys.USER_PRINCIPALS}_LOCK:${cacheKey}`;
    const lookup = (async (): Promise<string[]> => {
      let lockToken: string | null | undefined;
      try {
        if (cache.acquireLock) {
          let lockFailed = false;
          try {
            lockToken = await cache.acquireLock(lockKey);
          } catch {
            lockFailed = true;
          }
          if (!lockToken && !lockFailed) {
            const waitUntil = Date.now() + Math.max(cache.lockWaitMs ?? 0, 0);
            while (Date.now() < waitUntil) {
              await new Promise((resolve) => setTimeout(resolve, GROUP_LOCK_POLL_MS));
              const cached = await readCachedGroupIds(cache, cacheKey);
              if (cached) {
                return cached;
              }
              /**
               * Re-attempt the lock each tick: a holder whose write was invalidated away
               * (or that crashed) never fills the key, so take over the build as soon as
               * the lock frees instead of sleeping out the full wait budget.
               */
              try {
                lockToken = await cache.acquireLock(lockKey);
              } catch {
                break;
              }
              if (lockToken) {
                break;
              }
            }
          }
          if (lockToken) {
            /** Another process may have filled the key between the fast-path miss and the lock. */
            const cached = await readCachedGroupIds(cache, cacheKey);
            if (cached) {
              return cached;
            }
          }
        }

        const groupIds = await queryGroupIds(memberId);
        if (!stale) {
          try {
            await cache.set(cacheKey, groupIds);
          } catch {
            /** Cache failures must not block permission checks. */
          }
        }
        return groupIds;
      } finally {
        if (lockToken) {
          try {
            await cache.releaseLock?.(lockKey, lockToken);
          } catch {
            /** Lock cleanup failures expire via the lock TTL. */
          }
        }
      }
    })();

    /**
     * Registered synchronously (no await between the pending check and this set) so every
     * concurrent same-process caller attaches to this single flow instead of starting its own.
     */
    pendingGroupLookups.set(cacheKey, {
      promise: lookup,
      markStale: () => {
        stale = true;
      },
    });
    try {
      return await lookup;
    } finally {
      if (pendingGroupLookups.get(cacheKey)?.promise === lookup) {
        pendingGroupLookups.delete(cacheKey);
      }
    }
  }

  async function dropMemberKeys(cache: CacheStore, cacheKeys: Set<string>): Promise<void> {
    for (const cacheKey of cacheKeys) {
      const pending = pendingGroupLookups.get(cacheKey);
      if (pending) {
        pending.markStale();
        pendingGroupLookups.delete(cacheKey);
      }
    }
    try {
      await Promise.all([...cacheKeys].map((cacheKey) => cache.delete?.(cacheKey)));
    } catch {
      /** Cache failures must not block membership updates. */
    }
  }

  /**
   * Cross-process builds cannot see this process's stale flags, so a build in another
   * container that read pre-mutation state can re-cache it after the first delete.
   * A delayed second pass evicts such rewrites on stores shared across processes,
   * independent of build locking; the store supplies the delay budget.
   */
  function scheduleSecondInvalidation(cache: CacheStore, secondPass: () => Promise<void>): void {
    if (!cache.crossProcess) {
      return;
    }
    const graceMs = Math.max(cache.staleEvictionDelayMs ?? DEFAULT_STALE_EVICTION_DELAY_MS, 0);
    const timer = setTimeout(() => {
      secondPass().catch(() => undefined);
    }, graceMs);
    timer.unref?.();
  }

  /**
   * Drops cached group memberships for the given member keys (both base and
   * tenant-scoped variants) after a membership mutation. In-flight builds are
   * marked stale (skipping their cache write) and unregistered so later reads
   * start a fresh build instead of joining a pre-mutation one. Failures are
   * non-fatal; the cache TTL bounds any residual staleness (e.g. mutations
   * running under a different tenant context than the member's reads).
   */
  async function invalidateMemberGroupsCache(
    memberIds: Array<string | Types.ObjectId | undefined | null>,
  ): Promise<void> {
    const cache = getPrincipalsCache();
    if (!cache?.delete) {
      return;
    }
    const cacheKeys = new Set<string>();
    for (const memberId of memberIds) {
      if (!memberId) {
        continue;
      }
      const baseKey = memberId.toString();
      cacheKeys.add(baseKey);
      cacheKeys.add(scopedCacheKey(baseKey));
    }
    if (cacheKeys.size === 0) {
      return;
    }
    if (cacheKeys.size > INVALIDATION_CLEAR_THRESHOLD && cache.clear) {
      return clearMemberGroupsCache();
    }
    await dropMemberKeys(cache, cacheKeys);
    scheduleSecondInvalidation(cache, () => dropMemberKeys(cache, cacheKeys));
  }

  /** Clears the whole membership cache when affected members cannot be enumerated. */
  async function clearMemberGroupsCache(): Promise<void> {
    const cache = getPrincipalsCache();
    if (!cache?.clear) {
      return;
    }
    const clearAll = async (): Promise<void> => {
      for (const pending of pendingGroupLookups.values()) {
        pending.markStale();
      }
      pendingGroupLookups.clear();
      try {
        await cache.clear?.();
      } catch {
        /** Cache failures must not block membership updates. */
      }
    };
    await clearAll();
    scheduleSecondInvalidation(cache, clearAll);
  }

  /**
   * Find a group by its ID
   * @param groupId - The group ID
   * @param projection - Optional projection of fields to return
   * @param db - Optional executor for transactional reads
   */
  async function findGroupById(
    groupId: string | Types.ObjectId,
    projection: Record<string, 0 | 1> = {},
    db: DbClient = getDb(),
  ): Promise<IGroup | null> {
    const rows = await db.select().from(groups).where(eq(groups.id, groupId.toString())).limit(1);
    if (rows.length === 0) {
      return null;
    }
    return toGroupDoc(rows[0], projection);
  }

  /**
   * Find a group by its external ID (e.g., Entra ID)
   * @param idOnTheSource - The external ID
   * @param source - The source ('entra' or 'local')
   * @param projection - Optional projection of fields to return
   * @param db - Optional executor for transactional reads
   */
  async function findGroupByExternalId(
    idOnTheSource: string,
    source: 'entra' | 'local' = 'entra',
    projection: Record<string, 0 | 1> = {},
    db: DbClient = getDb(),
  ): Promise<IGroup | null> {
    const rows = await db
      .select()
      .from(groups)
      .where(and(eq(groups.idOnTheSource, idOnTheSource), eq(groups.source, source)))
      .limit(1);
    if (rows.length === 0) {
      return null;
    }
    return toGroupDoc(rows[0], projection);
  }

  /**
   * Find multiple groups by their external IDs (e.g., Entra IDs) in a single query
   * @param idsOnTheSource - Array of external IDs
   * @param source - The source ('entra' or 'local')
   * @param db - Optional executor for transactional reads
   * @returns Array of groups projected to `{ idOnTheSource }`
   */
  async function findGroupsByExternalIds(
    idsOnTheSource: string[],
    source: 'entra' | 'local' = 'entra',
    db: DbClient = getDb(),
  ): Promise<IGroup[]> {
    if (idsOnTheSource.length === 0) {
      return [];
    }
    const rows = await db
      .select({ idOnTheSource: groups.idOnTheSource })
      .from(groups)
      .where(and(inArray(groups.idOnTheSource, idsOnTheSource), eq(groups.source, source)));
    return rows.map((row) => toLean<IGroup>(stripNulls({ idOnTheSource: row.idOnTheSource })));
  }

  /**
   * Find groups by name pattern (case-insensitive partial match on name/email/description)
   * @param namePattern - The name pattern to search for
   * @param source - Optional source filter ('entra', 'local', or null for all)
   * @param limit - Maximum number of results to return
   * @param db - Optional executor for transactional reads
   */
  async function findGroupsByNamePattern(
    namePattern: string,
    source: 'entra' | 'local' | null = null,
    limit: number = 20,
    db: DbClient = getDb(),
  ): Promise<IGroup[]> {
    const like = `%${escapeLike(namePattern)}%`;
    const match = or(
      sql`${groups.name} ILIKE ${like}`,
      sql`${groups.email} ILIKE ${like}`,
      sql`${groups.description} ILIKE ${like}`,
    );
    const where = source ? and(match, eq(groups.source, source)) : match;
    const rows = await db.select().from(groups).where(where).limit(limit);
    return rows.map((row) => toGroupDoc(row));
  }

  /**
   * Find all groups a user is a member of by their ID or idOnTheSource
   * @param userId - The user ID
   * @param db - Optional executor for transactional reads
   */
  async function findGroupsByMemberId(
    userId: string | Types.ObjectId,
    db: DbClient = getDb(),
  ): Promise<IGroup[]> {
    const userRows = await db
      .select({ idOnTheSource: users.idOnTheSource })
      .from(users)
      .where(eq(users.id, userId.toString()))
      .limit(1);
    if (userRows.length === 0) {
      return [];
    }
    const userIdOnTheSource = userRows[0].idOnTheSource || userId.toString();
    const rows = await db
      .select()
      .from(groups)
      .where(sql`${userIdOnTheSource} = ANY(${groups.memberIds})`);
    return rows.map((row) => toGroupDoc(row));
  }

  /**
   * Create a new group
   * @param groupData - Group data including name, source, and optional idOnTheSource
   * @param db - Optional executor for transactional writes
   */
  async function createGroup(groupData: Partial<IGroup>, db: DbClient = getDb()): Promise<IGroup> {
    const [row] = await db
      .insert(groups)
      .values({
        id: newId(),
        name: groupData.name ?? '',
        source: groupData.source ?? 'local',
        ...toGroupColumnValues(groupData),
        tenantId: getInsertTenantId(),
      })
      .returning();
    await invalidateMemberGroupsCache(groupData.memberIds ?? []);
    return toGroupDoc(row);
  }

  /**
   * Update or create a group by external ID
   * @param idOnTheSource - The external ID
   * @param source - The source ('entra' or 'local')
   * @param updateData - Data to update or set if creating
   * @param db - Optional executor for transactional writes
   */
  async function upsertGroupByExternalId(
    idOnTheSource: string,
    source: 'entra' | 'local',
    updateData: Partial<IGroup>,
    db: DbClient = getDb(),
  ): Promise<IGroup | null> {
    const set = toGroupColumnValues(updateData);
    const insertValues = {
      id: newId(),
      name: updateData.name ?? '',
      idOnTheSource,
      source,
      ...set,
      tenantId: getInsertTenantId(),
    };
    const conflict = {
      target: [groups.idOnTheSource, groups.source, groups.tenantId],
      targetWhere: sql`id_on_the_source IS NOT NULL`,
      set,
    };

    if (updateData.memberIds === undefined) {
      const [row] = await db
        .insert(groups)
        .values(insertValues)
        .onConflictDoUpdate(conflict)
        .returning();
      return toGroupDoc(row);
    }

    /** Read the pre-image members so anyone added concurrently before the upsert is invalidated too. */
    const { row, previousMembers } = await inTransaction(db, async (tx) => {
      const [existing] = await tx
        .select({ memberIds: groups.memberIds })
        .from(groups)
        .where(and(eq(groups.idOnTheSource, idOnTheSource), eq(groups.source, source)))
        .limit(1);
      const [upserted] = await tx
        .insert(groups)
        .values(insertValues)
        .onConflictDoUpdate(conflict)
        .returning();
      return { row: upserted, previousMembers: existing?.memberIds ?? [] };
    });
    await invalidateMemberGroupsCache([...previousMembers, ...(updateData.memberIds ?? [])]);
    return toGroupDoc(row);
  }

  /** Loads a user's `idOnTheSource`, throwing when the user does not exist. */
  async function resolveMemberIdOnTheSource(
    userId: string | Types.ObjectId,
    db: DbClient,
  ): Promise<{ user: IUser; memberId: string }> {
    const rows = await db
      .select({ idOnTheSource: users.idOnTheSource })
      .from(users)
      .where(eq(users.id, userId.toString()))
      .limit(1);
    if (rows.length === 0) {
      throw new Error(`User not found: ${userId}`);
    }
    const idOnTheSource = rows[0].idOnTheSource;
    const memberId = idOnTheSource || userId.toString();
    const user = toLean<IUser>(stripNulls({ _id: userId.toString(), idOnTheSource }));
    return { user, memberId };
  }

  /**
   * Add a user to a group (append-if-absent on Group.memberIds — one-way relationship).
   * memberIds stores idOnTheSource values, not user ids.
   * @param userId - The user ID
   * @param groupId - The group ID to add
   * @param db - Optional executor for transactional writes
   */
  async function addUserToGroup(
    userId: string | Types.ObjectId,
    groupId: string | Types.ObjectId,
    db: DbClient = getDb(),
  ): Promise<{ user: IUser; group: IGroup | null }> {
    const { user, memberId } = await resolveMemberIdOnTheSource(userId, db);
    const [row] = await db
      .update(groups)
      .set({ memberIds: appendMemberIdsSql([memberId]) })
      .where(eq(groups.id, groupId.toString()))
      .returning();
    await invalidateMemberGroupsCache([memberId]);
    return { user, group: row ? toGroupDoc(row) : null };
  }

  /**
   * Remove a user from a group (removes idOnTheSource from Group.memberIds — one-way relationship).
   * @param userId - The user ID
   * @param groupId - The group ID to remove
   * @param db - Optional executor for transactional writes
   */
  async function removeUserFromGroup(
    userId: string | Types.ObjectId,
    groupId: string | Types.ObjectId,
    db: DbClient = getDb(),
  ): Promise<{ user: IUser; group: IGroup | null }> {
    const { user, memberId } = await resolveMemberIdOnTheSource(userId, db);
    const [row] = await db
      .update(groups)
      .set({ memberIds: sql`array_remove(${groups.memberIds}, ${memberId})` })
      .where(eq(groups.id, groupId.toString()))
      .returning();
    await invalidateMemberGroupsCache([memberId]);
    return { user, group: row ? toGroupDoc(row) : null };
  }

  /**
   * Get all groups a user is a member of
   * @param userId - The user ID
   * @param db - Optional executor for transactional reads
   */
  async function getUserGroups(
    userId: string | Types.ObjectId,
    db: DbClient = getDb(),
  ): Promise<IGroup[]> {
    return findGroupsByMemberId(userId, db);
  }

  /**
   * Get a list of all principal identifiers for a user (user ID + group IDs + public).
   * For use in permission checks. Group membership queries are tenant-scoped by RLS
   * (`SET LOCAL app.tenant_id`), so no explicit tenantId parameter is needed.
   *
   * Pass `role` and `idOnTheSource` from the already-loaded request user to skip the fallback
   * user lookup entirely. `idOnTheSource: null` means "known to be absent" (local user) and also
   * avoids the lookup; only `undefined` triggers it.
   *
   * Group memberships are cached per member key (USER_PRINCIPALS namespace) when a cache is
   * injected; membership mutations invalidate the affected keys. Role resolution is never cached.
   *
   * @param params.userId - The user ID
   * @param params.role - Optional user role (looked up when `undefined`)
   * @param params.idOnTheSource - Optional external member id (looked up when `undefined`)
   * @param db - Optional executor; passing a transaction bypasses the cache
   */
  async function getUserPrincipals(
    params: {
      userId: string | Types.ObjectId;
      role?: string | null;
      idOnTheSource?: string | null;
    },
    db: DbClient = getDb(),
  ): Promise<Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>> {
    const { userId, role, idOnTheSource } = params;
    /** ACL entries store the user's uuid string as `principal_id`. */
    const principals: Array<{
      principalType: PrincipalType;
      principalId?: string | Types.ObjectId;
    }> = [{ principalType: PrincipalType.USER, principalId: userId.toString() }];

    let userRole = role;
    let memberIdOnTheSource = idOnTheSource;

    /** Single fallback lookup, only for whichever identity fields the caller omitted. */
    if (userRole === undefined || memberIdOnTheSource === undefined) {
      const rows = await db
        .select({ role: users.role, idOnTheSource: users.idOnTheSource })
        .from(users)
        .where(eq(users.id, userId.toString()))
        .limit(1);
      const user = rows[0];
      if (userRole === undefined) {
        userRole = user?.role;
      }
      if (memberIdOnTheSource === undefined) {
        memberIdOnTheSource = user?.idOnTheSource ?? null;
      }
    }

    if (userRole && userRole.trim()) {
      principals.push({ principalType: PrincipalType.ROLE, principalId: userRole });
    }

    /** `memberIds` stores `idOnTheSource` for external users, else the raw user id. */
    const memberId = memberIdOnTheSource || userId.toString();
    const groupIds = await getMemberGroupIds(memberId, db);
    for (const groupId of groupIds) {
      principals.push({ principalType: PrincipalType.GROUP, principalId: groupId });
    }

    principals.push({ principalType: PrincipalType.PUBLIC });

    return principals;
  }

  /**
   * Sync a user's Entra ID group memberships
   * @param userId - The user ID
   * @param entraGroups - Array of Entra groups with id and name
   * @param db - Optional executor for transactional writes
   */
  async function syncUserEntraGroups(
    userId: string | Types.ObjectId,
    entraGroups: Array<{ id: string; name: string; description?: string; email?: string }>,
    db: DbClient = getDb(),
  ): Promise<{
    user: IUser;
    addedGroups: IGroup[];
    removedGroups: IGroup[];
  }> {
    const userRows = await db.select().from(users).where(eq(users.id, userId.toString())).limit(1);
    if (userRows.length === 0) {
      throw new Error(`User not found: ${userId}`);
    }
    const userRow = userRows[0];
    const userIdOnTheSource = userRow.idOnTheSource || userId.toString();

    const entraIdMap = new Map<string, boolean>();
    const addedGroups: IGroup[] = [];
    const removedGroups: IGroup[] = [];

    for (const entraGroup of entraGroups) {
      entraIdMap.set(entraGroup.id, true);

      let group = await findGroupByExternalId(entraGroup.id, 'entra', {}, db);

      if (!group) {
        group = await createGroup(
          {
            name: entraGroup.name,
            description: entraGroup.description,
            email: entraGroup.email,
            idOnTheSource: entraGroup.id,
            source: 'entra',
            memberIds: [userIdOnTheSource],
          },
          db,
        );

        addedGroups.push(group);
      } else if (!group.memberIds?.includes(userIdOnTheSource)) {
        const { group: updatedGroup } = await addUserToGroup(userId, group._id.toString(), db);
        if (updatedGroup) {
          addedGroups.push(updatedGroup);
        }
      }
    }

    const existingGroups = await db
      .select({ id: groups.id, idOnTheSource: groups.idOnTheSource })
      .from(groups)
      .where(and(eq(groups.source, 'entra'), sql`${userIdOnTheSource} = ANY(${groups.memberIds})`));

    for (const group of existingGroups) {
      if (group.idOnTheSource && !entraIdMap.has(group.idOnTheSource)) {
        const { group: removedGroup } = await removeUserFromGroup(userId, group.id, db);
        if (removedGroup) {
          removedGroups.push(removedGroup);
        }
      }
    }

    const updatedUser = toLean<IUser>(
      stripNulls({
        _id: userRow.id,
        name: userRow.name,
        email: userRow.email,
        username: userRow.username,
        role: userRow.role,
        provider: userRow.provider,
        idOnTheSource: userRow.idOnTheSource,
      }),
    );

    return {
      user: updatedUser,
      addedGroups,
      removedGroups,
    };
  }

  /**
   * Calculate relevance score for a search result
   * @param item - The search result item
   * @param searchPattern - The search pattern
   * @returns Relevance score (0-100)
   */
  function calculateRelevanceScore(item: TPrincipalSearchResult, searchPattern: string): number {
    const normalizedPattern = searchPattern.toLowerCase();

    /** Get searchable text based on type */
    const searchableFields =
      item.type === PrincipalType.USER
        ? [item.name, item.email, item.username].filter(Boolean)
        : [item.name, item.email, item.description].filter(Boolean);

    let maxScore = 0;

    for (const field of searchableFields) {
      if (!field) continue;
      const fieldLower = field.toLowerCase();
      let score = 0;

      /** Exact match gets highest score */
      if (fieldLower === normalizedPattern) {
        score = 100;
      } else if (fieldLower.startsWith(normalizedPattern)) {
        /** Starts with query gets high score */
        score = 80;
      } else if (fieldLower.includes(normalizedPattern)) {
        /** Contains query gets medium score */
        score = 50;
      } else {
        /** Default score for database match */
        score = 10;
      }

      maxScore = Math.max(maxScore, score);
    }

    return maxScore;
  }

  /**
   * Sort principals by relevance score and type priority
   * @param results - Array of results with _searchScore property
   * @returns Sorted array
   */
  function sortPrincipalsByRelevance<
    T extends { _searchScore?: number; type: string; name?: string; email?: string },
  >(results: T[]): T[] {
    return results.sort((a, b) => {
      if (b._searchScore !== a._searchScore) {
        return (b._searchScore || 0) - (a._searchScore || 0);
      }
      if (a.type !== b.type) {
        return a.type === PrincipalType.USER ? -1 : 1;
      }
      const aName = a.name || a.email || '';
      const bName = b.name || b.email || '';
      return aName.localeCompare(bName);
    });
  }

  /**
   * Transform user object to TPrincipalSearchResult format
   * @param user - User object from database
   * @returns Transformed user result
   */
  function transformUserToTPrincipalSearchResult(user: TUser): TPrincipalSearchResult {
    return {
      id: user.id,
      type: PrincipalType.USER,
      name: user.name || user.email,
      email: user.email,
      username: user.username,
      avatar: user.avatar,
      provider: user.provider,
      source: 'local',
      idOnTheSource: (user as TUser & { idOnTheSource?: string }).idOnTheSource || user.id,
    };
  }

  /**
   * Transform group object to TPrincipalSearchResult format
   * @param group - Group object from database
   * @returns Transformed group result
   */
  function transformGroupToTPrincipalSearchResult(group: IGroup): TPrincipalSearchResult {
    return {
      id: group._id?.toString(),
      type: PrincipalType.GROUP,
      name: group.name,
      email: group.email,
      avatar: group.avatar,
      description: group.description,
      source: group.source || 'local',
      memberCount: group.memberIds ? group.memberIds.length : 0,
      idOnTheSource: group.idOnTheSource || group._id?.toString(),
    };
  }

  /**
   * Search for principals (users and groups) by pattern matching on name/email
   * Returns combined results in TPrincipalSearchResult format without sorting
   * @param searchPattern - The pattern to search for
   * @param limitPerType - Maximum number of results to return
   * @param typeFilter - Optional array of types to filter by, or null for all types
   * @param db - Optional executor for transactional reads
   */
  async function searchPrincipals(
    searchPattern: string,
    limitPerType: number = 10,
    typeFilter: Array<PrincipalType.USER | PrincipalType.GROUP | PrincipalType.ROLE> | null = null,
    db: DbClient = getDb(),
  ): Promise<TPrincipalSearchResult[]> {
    if (!searchPattern || searchPattern.trim().length === 0) {
      return [];
    }

    const trimmedPattern = searchPattern.trim();
    const like = `%${escapeLike(trimmedPattern)}%`;
    const promises: Promise<TPrincipalSearchResult[]>[] = [];

    if (!typeFilter || typeFilter.includes(PrincipalType.USER)) {
      promises.push(
        db
          .select({
            id: users.id,
            name: users.name,
            email: users.email,
            username: users.username,
            avatar: users.avatar,
            provider: users.provider,
            idOnTheSource: users.idOnTheSource,
          })
          .from(users)
          .where(
            or(
              sql`${users.name} ILIKE ${like}`,
              sql`${users.email} ILIKE ${like}`,
              sql`${users.username} ILIKE ${like}`,
            ),
          )
          .limit(limitPerType)
          .then((rows) =>
            rows.map((row) =>
              transformUserToTPrincipalSearchResult({
                id: row.id,
                name: row.name ?? undefined,
                email: row.email,
                username: row.username ?? undefined,
                avatar: row.avatar ?? undefined,
                provider: row.provider,
                idOnTheSource: row.idOnTheSource ?? undefined,
              } as TUser & { idOnTheSource?: string }),
            ),
          ),
      );
    } else {
      promises.push(Promise.resolve([]));
    }

    if (!typeFilter || typeFilter.includes(PrincipalType.GROUP)) {
      promises.push(
        findGroupsByNamePattern(trimmedPattern, null, limitPerType, db).then((matched) =>
          matched.map(transformGroupToTPrincipalSearchResult),
        ),
      );
    } else {
      promises.push(Promise.resolve([]));
    }

    if (!typeFilter || typeFilter.includes(PrincipalType.ROLE)) {
      promises.push(
        db
          .select({ name: roles.name })
          .from(roles)
          .where(sql`${roles.name} ILIKE ${like}`)
          .limit(limitPerType)
          .then((rows) =>
            rows.map((row) => ({
              /** Role name as ID */
              id: row.name,
              type: PrincipalType.ROLE,
              name: row.name,
              source: 'local' as const,
              idOnTheSource: row.name,
            })),
          ),
      );
    }

    const results = await Promise.all(promises);
    return results.flat();
  }

  /**
   * Removes a user from all groups they belong to.
   * @param userId - The raw member id (or ObjectId) of the member to remove
   */
  async function removeUserFromAllGroups(userId: string | Types.ObjectId): Promise<void> {
    const member = userId.toString();
    await getDb()
      .update(groups)
      .set({ memberIds: sql`array_remove(${groups.memberIds}, ${member})` })
      .where(sql`${member} = ANY(${groups.memberIds})`);
    await invalidateMemberGroupsCache([member]);
  }

  /**
   * Finds a single group matching the given filter.
   * @param filter - Mongo-style filter query
   * @param db - Optional executor for transactional reads
   */
  async function findGroupByQuery(
    filter: Record<string, unknown>,
    db: DbClient = getDb(),
  ): Promise<IGroup | null> {
    const rows = await db.select().from(groups).where(buildGroupFilter(filter)).limit(1);
    if (rows.length === 0) {
      return null;
    }
    return toGroupDoc(rows[0]);
  }

  /**
   * Updates a group by its ID.
   * @param groupId - The group's uuid
   * @param data - Fields to set
   * @param db - Optional executor for transactional writes
   */
  async function updateGroupById(
    groupId: string | Types.ObjectId,
    data: Record<string, unknown>,
    db: DbClient = getDb(),
  ): Promise<IGroup | null> {
    const set = buildGroupUpdate({ $set: data });

    if (data.memberIds === undefined) {
      const [row] = await db
        .update(groups)
        .set(set)
        .where(eq(groups.id, groupId.toString()))
        .returning();
      return row ? toGroupDoc(row) : null;
    }

    /** Read the pre-image members so anyone added concurrently before the $set is invalidated too. */
    const { row, previousMembers } = await inTransaction(db, async (tx) => {
      const [existing] = await tx
        .select({ memberIds: groups.memberIds })
        .from(groups)
        .where(eq(groups.id, groupId.toString()))
        .limit(1);
      if (!existing) {
        return { row: undefined, previousMembers: [] as string[] };
      }
      const [updated] = await tx
        .update(groups)
        .set(set)
        .where(eq(groups.id, groupId.toString()))
        .returning();
      return { row: updated, previousMembers: existing.memberIds ?? [] };
    });

    const nextMemberIds = Array.isArray(data.memberIds) ? (data.memberIds as string[]) : [];
    await invalidateMemberGroupsCache([...previousMembers, ...nextMemberIds]);
    return row ? toGroupDoc(row) : null;
  }

  /**
   * Bulk-updates groups matching a filter.
   * @param filter - Mongo-style filter query
   * @param update - Update operations ($set/$addToSet/$pull/$pullAll or an aggregation pipeline)
   * @param options - Optional executor override ({ db })
   */
  async function bulkUpdateGroups(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: { db?: DbClient },
  ): Promise<UpdateWriteOpResult> {
    const db = options?.db ?? getDb();
    const set = buildGroupUpdate(update);
    const rows = await db
      .update(groups)
      .set(set)
      .where(buildGroupFilter(filter))
      .returning({ id: groups.id });
    const modifiedCount = rows.length;
    const result: UpdateWriteOpResult = {
      acknowledged: true,
      matchedCount: modifiedCount,
      modifiedCount,
      upsertedCount: 0,
      upsertedId: null,
    };
    if (modifiedCount === 0) {
      return result;
    }
    const { memberIds, indeterminate } = collectMemberIdsFromGroupUpdate(update);
    if (indeterminate) {
      await clearMemberGroupsCache();
    } else if (memberIds.length > 0) {
      await invalidateMemberGroupsCache(memberIds);
    }
    return result;
  }

  /** Builds a `WHERE` predicate for `listGroups`/`countGroups` (source + free-text search). */
  function buildGroupListWhere(filter: {
    source?: 'local' | 'entra';
    search?: string;
  }): SQL | undefined {
    const conds: SQL[] = [];
    if (filter.source) {
      conds.push(eq(groups.source, filter.source));
    }
    if (filter.search) {
      const like = `%${escapeLike(filter.search)}%`;
      const match = or(
        sql`${groups.name} ILIKE ${like}`,
        sql`${groups.email} ILIKE ${like}`,
        sql`${groups.description} ILIKE ${like}`,
      );
      if (match) {
        conds.push(match);
      }
    }
    if (conds.length === 0) {
      return undefined;
    }
    return conds.length === 1 ? conds[0] : and(...conds);
  }

  /**
   * List groups with optional source, search, and pagination filters. Sorted by name.
   * @param filter - Optional filter with source, search, limit, and offset fields
   * @param db - Optional executor for transactional reads
   */
  async function listGroups(
    filter: {
      source?: 'local' | 'entra';
      search?: string;
      limit?: number;
      offset?: number;
    } = {},
    db: DbClient = getDb(),
  ): Promise<IGroup[]> {
    const limit = filter.limit ?? 50;
    const offset = filter.offset ?? 0;
    const rows = await db
      .select()
      .from(groups)
      .where(buildGroupListWhere(filter))
      .orderBy(groups.name)
      .limit(limit)
      .offset(offset);
    return rows.map((row) => toGroupDoc(row));
  }

  /**
   * Count groups matching optional source and search filters.
   * @param filter - Optional filter with source and search fields
   * @param db - Optional executor for transactional reads
   */
  async function countGroups(
    filter: { source?: 'local' | 'entra'; search?: string } = {},
    db: DbClient = getDb(),
  ): Promise<number> {
    const rows = await db
      .select({ value: sql<number>`count(*)::int` })
      .from(groups)
      .where(buildGroupListWhere(filter));
    return rows[0]?.value ?? 0;
  }

  /**
   * Delete a group by its ID.
   * @param groupId - The group's uuid
   * @param db - Optional executor for transactional writes
   */
  async function deleteGroup(
    groupId: string | Types.ObjectId,
    db: DbClient = getDb(),
  ): Promise<IGroup | null> {
    const [row] = await db.delete(groups).where(eq(groups.id, groupId.toString())).returning();
    await invalidateMemberGroupsCache(row?.memberIds ?? []);
    return row ? toGroupDoc(row) : null;
  }

  /**
   * Remove a member from a group by raw memberId string (removes from memberIds).
   * Unlike removeUserFromGroup, this does not look up the user first.
   * @param groupId - The group's uuid
   * @param memberId - The raw memberId string to remove (user id or idOnTheSource)
   * @param db - Optional executor for transactional writes
   */
  async function removeMemberById(
    groupId: string | Types.ObjectId,
    memberId: string,
    db: DbClient = getDb(),
  ): Promise<IGroup | null> {
    const [row] = await db
      .update(groups)
      .set({ memberIds: sql`array_remove(${groups.memberIds}, ${memberId})` })
      .where(eq(groups.id, groupId.toString()))
      .returning();
    await invalidateMemberGroupsCache([memberId]);
    return row ? toGroupDoc(row) : null;
  }

  return {
    findGroupById,
    findGroupByExternalId,
    findGroupsByExternalIds,
    findGroupsByNamePattern,
    findGroupsByMemberId,
    createGroup,
    upsertGroupByExternalId,
    addUserToGroup,
    removeUserFromGroup,
    removeUserFromAllGroups,
    findGroupByQuery,
    updateGroupById,
    bulkUpdateGroups,
    getUserGroups,
    getUserPrincipals,
    syncUserEntraGroups,
    searchPrincipals,
    calculateRelevanceScore,
    sortPrincipalsByRelevance,
    listGroups,
    countGroups,
    deleteGroup,
    removeMemberById,
  };
}

export type UserGroupMethods = ReturnType<typeof createUserGroupMethods>;
