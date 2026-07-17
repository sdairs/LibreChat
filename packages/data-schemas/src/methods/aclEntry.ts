import { and, asc, eq, inArray, or, sql } from 'drizzle-orm';
import { PrincipalType, PrincipalModel, PermissionBits } from 'librechat-data-provider';

import type { SQL } from 'drizzle-orm';
import type { AnyBulkWriteOperation, ClientSession, DeleteResult, Types } from 'mongoose';
import type { AclEntry, BulkWriteSummary, IAclEntry } from '~/types';
import type { DbClient } from '~/db';

import { getDb, getInsertTenantId, inTransaction, newId, stripNulls } from '~/db';
import { accessRoles, aclEntries, groups, users } from '~/db/schema';
import { MAX_PERM_BITS } from '~/common/permissions';

/**
 * Empty frozen array shared by every rejection path. Returning a single
 * instance keeps the hot path allocation-free and freezes a known-safe value
 * so it can never mutate into a "match everything" list.
 */
const EMPTY_SUPERSETS: readonly number[] = Object.freeze([]);

const supersetCache = new Map<number, readonly number[]>();

/**
 * Enumerates every `permBits` value (in the range `[0, MAX_PERM_BITS]`) whose
 * set bits include all bits in `requiredBits`. Used with an `IN` filter to push
 * permission-mask matching down to the database without relying on bitwise
 * query operators.
 *
 * **Invariant:** stored `permBits` values must lie in `[0, MAX_PERM_BITS]`.
 * Values with higher-order bits set would never appear in the emitted list and
 * would silently produce false permission denials. The `PermissionBits` enum
 * bounds `MAX_PERM_BITS`; if it grows, this expands with it.
 *
 * **Cache safety:** callers sometimes forward user input directly (e.g.
 * `req.query.requiredPermission` is parsed and passed through without a range
 * check). To prevent the process-global cache from growing unboundedly from
 * attacker-supplied integers, any `requiredBits` outside `[0, MAX_PERM_BITS]`
 * or with bits set above the max returns a shared frozen empty array and is
 * NOT added to the cache. An empty `IN` list correctly matches zero rows,
 * which is the right behavior for a request asking for bits the system does
 * not recognize.
 *
 * For the current 4-bit `PermissionBits` enum the worst case is `required = 0`
 * which expands to 16 values; the best case (all bits required) expands to 1.
 * Results are memoized per `requiredBits` so the expansion runs at most once
 * per distinct mask over the process lifetime.
 */
export function permissionBitSupersets(requiredBits: number): readonly number[] {
  if (
    !Number.isInteger(requiredBits) ||
    requiredBits < 0 ||
    requiredBits > MAX_PERM_BITS ||
    (requiredBits & ~MAX_PERM_BITS) !== 0
  ) {
    return EMPTY_SUPERSETS;
  }
  const cached = supersetCache.get(requiredBits);
  if (cached !== undefined) {
    return cached;
  }
  const supersets: number[] = [];
  for (let v = 0; v <= MAX_PERM_BITS; v++) {
    if ((v & requiredBits) === requiredBits) {
      supersets.push(v);
    }
  }
  /**
   * Freeze the cached array so a future caller cannot mutate the shared cache
   * entry. All current callers only forward this to an `IN` filter, which does
   * not mutate — freezing is cheap and prevents silent corruption.
   */
  const frozen = Object.freeze(supersets);
  supersetCache.set(requiredBits, frozen);
  return frozen;
}

/** Public read-model of a `users` row, joined into resource-permission listings. */
export interface AclUserInfo {
  _id: string;
  name?: string;
  username?: string;
  email?: string;
  avatar?: string;
  idOnTheSource?: string;
  tenantId?: string;
}

/** Public read-model of a `groups` row, joined into resource-permission listings. */
export interface AclGroupInfo {
  _id: string;
  name?: string;
  email?: string;
  description?: string;
  avatar?: string;
  source?: string;
  idOnTheSource?: string;
  tenantId?: string;
}

/** One principal (with joined role name and user/group info) holding a grant on a resource. */
export interface AclResourcePrincipal {
  principalType: string;
  principalId: string | null;
  accessRoleId?: string;
  userInfo?: AclUserInfo;
  groupInfo?: AclGroupInfo;
}

/** A user principal that owns (holds the queried bit on) a resource, with its joined user info. */
export interface AclResourceOwner {
  principalId: string;
  userInfo?: AclUserInfo;
}

/** The first (oldest) owning user principal per resource. */
export interface AclFirstOwner {
  resourceId: string;
  principalId: string;
}

type AclEntryRow = typeof aclEntries.$inferSelect;

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a PG row (or id list) is mapped to the lean-doc
 * shape here and presented as the P0 client-contract type (a mongoose `Document`/`ObjectId` at the
 * type level; plain objects with string ids at runtime, which is exactly what the frozen surface
 * consumers read via `.toString()`/`.map(String)`).
 */
function toLean<T>(value: object): T {
  return value as T;
}

/** Coerces an id (mongoose ObjectId or string) to its string form; passes `null`/`undefined` through. */
function idToString(value: string | Types.ObjectId | null | undefined): string | null {
  if (value == null) {
    return null;
  }
  return typeof value === 'string' ? value : String(value);
}

/** Maps an `acl_entries` row to the lean `IAclEntry` read contract (`_id` string, `null`s dropped). */
function toAclEntryDoc(row: AclEntryRow): IAclEntry {
  return toLean<IAclEntry>(
    stripNulls({
      _id: row.id,
      principalType: row.principalType,
      principalId: row.principalId,
      principalModel: row.principalModel,
      resourceType: row.resourceType,
      resourceId: row.resourceId,
      permBits: row.permBits,
      roleId: row.roleId,
      inheritedFrom: row.inheritedFrom,
      grantedBy: row.grantedBy,
      grantedAt: row.grantedAt,
      expiredAt: row.expiredAt,
      tenantId: row.tenantId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

/** Presents a list of uuid strings as the frozen `Types.ObjectId[]` surface (runtime strings). */
function toIds(ids: string[]): Types.ObjectId[] {
  return toLean<Types.ObjectId[]>(ids);
}

/** Builds the `permBits IN (...)` predicate for a required bit mask (empty ⇒ matches nothing). */
function permBitsIn(requiredBits: number): SQL {
  return inArray(aclEntries.permBits, [...permissionBitSupersets(requiredBits)]);
}

type PrincipalRef = { principalType: string; principalId?: string | Types.ObjectId };

/**
 * Builds the `$or`-of-principals predicate: PUBLIC matches on type alone; user/group/role match on
 * type + id. An empty list matches nothing (parity with a `$or: []` Mongo filter).
 */
function principalsCondition(principalsList: PrincipalRef[]): SQL {
  const clauses: SQL[] = [];
  for (const p of principalsList) {
    if (p.principalType === PrincipalType.PUBLIC) {
      clauses.push(eq(aclEntries.principalType, PrincipalType.PUBLIC));
    } else {
      clauses.push(
        and(
          eq(aclEntries.principalType, p.principalType),
          eq(aclEntries.principalId, idToString(p.principalId) ?? ''),
        )!,
      );
    }
  }
  if (clauses.length === 0) {
    return sql`false`;
  }
  return clauses.length === 1 ? clauses[0] : or(...clauses)!;
}

/** Field → column map for the `deleteAclEntries`/bulk filter translator. */
const ACL_FILTER_COLUMNS = {
  principalType: aclEntries.principalType,
  principalId: aclEntries.principalId,
  principalModel: aclEntries.principalModel,
  resourceType: aclEntries.resourceType,
  resourceId: aclEntries.resourceId,
  permBits: aclEntries.permBits,
  roleId: aclEntries.roleId,
  inheritedFrom: aclEntries.inheritedFrom,
  grantedBy: aclEntries.grantedBy,
  tenantId: aclEntries.tenantId,
} as const;

/** True for a mongoose-style `{ $in: [...] }` value. */
function isInFilter(value: object): value is { $in: unknown[] } {
  return Array.isArray((value as { $in?: unknown }).$in);
}

/** Translates one Mongo filter field into SQL (equality, `$in`, or `IS NULL`). */
function aclFieldCondition(field: string, value: unknown): SQL {
  const column = ACL_FILTER_COLUMNS[field as keyof typeof ACL_FILTER_COLUMNS];
  if (!column) {
    throw new Error(`Unsupported acl filter field: ${field}`);
  }
  if (value === null || value === undefined) {
    return sql`${column} IS NULL`;
  }
  if (typeof value === 'object' && !(value instanceof Date)) {
    if (isInFilter(value)) {
      return inArray(
        column,
        value.$in.map((v) => (typeof v === 'number' ? v : String(v))),
      );
    }
    /** A bare object here is an id-like scalar (e.g. a mongoose ObjectId). */
    return eq(column, String(value));
  }
  return eq(column, typeof value === 'number' ? value : String(value));
}

/** Translates a limited Mongo filter (equality/`$in`/`$or`) into a `WHERE` predicate. */
function aclFilterCondition(filter: Record<string, unknown>): SQL | undefined {
  const conds: SQL[] = [];
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$or' && Array.isArray(value)) {
      const sub = or(
        ...value
          .map((c) => aclFilterCondition(c as Record<string, unknown>))
          .filter((c): c is SQL => c != null),
      );
      if (sub) {
        conds.push(sub);
      }
      continue;
    }
    conds.push(aclFieldCondition(key, value));
  }
  if (conds.length === 0) {
    return undefined;
  }
  return conds.length === 1 ? conds[0] : and(...conds);
}

/** Copies known acl fields off a bulk-op source object into an insert/update column payload. */
function mapAclFields(src?: Partial<AclEntry>): Partial<typeof aclEntries.$inferInsert> {
  const out: Partial<typeof aclEntries.$inferInsert> = {};
  if (!src) {
    return out;
  }
  if (src.principalType !== undefined) {
    out.principalType = String(src.principalType);
  }
  if (src.principalId !== undefined) {
    out.principalId = idToString(src.principalId);
  }
  if (src.principalModel !== undefined) {
    out.principalModel = src.principalModel == null ? null : String(src.principalModel);
  }
  if (src.resourceType !== undefined) {
    out.resourceType = String(src.resourceType);
  }
  if (src.resourceId !== undefined) {
    out.resourceId = idToString(src.resourceId) ?? undefined;
  }
  if (src.permBits !== undefined) {
    out.permBits = Number(src.permBits);
  }
  if (src.roleId !== undefined) {
    out.roleId = idToString(src.roleId);
  }
  if (src.grantedBy !== undefined) {
    out.grantedBy = idToString(src.grantedBy);
  }
  if (src.inheritedFrom !== undefined) {
    out.inheritedFrom = idToString(src.inheritedFrom);
  }
  if (src.grantedAt !== undefined) {
    out.grantedAt = src.grantedAt;
  }
  if (src.expiredAt !== undefined) {
    out.expiredAt = src.expiredAt;
  }
  return out;
}

/** Guarded `principal_id::uuid` join key — casts only when the principal type matches (role names are not uuids). */
function principalJoin(principalType: string, target: typeof users.id | typeof groups.id): SQL {
  return sql`${target} = CASE WHEN ${aclEntries.principalType} = ${principalType} THEN ${aclEntries.principalId}::uuid END`;
}

/** Structural view of the Mongo bulk-write shapes the ACL callers actually emit. */
interface AclUpdateSpec {
  $set?: Partial<AclEntry>;
  $setOnInsert?: Partial<AclEntry>;
}

export function createAclEntryMethods(_mongoose: typeof import('mongoose')): {
  findEntriesByPrincipal: (
    principalType: string,
    principalId: string | Types.ObjectId,
    resourceType?: string,
  ) => Promise<IAclEntry[]>;
  findEntriesByResource: (
    resourceType: string,
    resourceId: string | Types.ObjectId,
  ) => Promise<IAclEntry[]>;
  findEntriesByResources: (
    resourceType: string,
    resourceIds: Array<string | Types.ObjectId>,
  ) => Promise<IAclEntry[]>;
  findEntriesByPrincipalsAndResource: (
    principalsList: PrincipalRef[],
    resourceType: string,
    resourceId: string | Types.ObjectId,
  ) => Promise<IAclEntry[]>;
  hasPermission: (
    principalsList: PrincipalRef[],
    resourceType: string,
    resourceId: string | Types.ObjectId,
    permissionBit: number,
  ) => Promise<boolean>;
  getEffectivePermissions: (
    principalsList: PrincipalRef[],
    resourceType: string,
    resourceId: string | Types.ObjectId,
  ) => Promise<number>;
  getEffectivePermissionsForResources: (
    principalsList: PrincipalRef[],
    resourceType: string,
    resourceIds: Array<string | Types.ObjectId>,
  ) => Promise<Map<string, number>>;
  grantPermission: (
    principalType: string,
    principalId: string | Types.ObjectId | null,
    resourceType: string,
    resourceId: string | Types.ObjectId,
    permBits: number,
    grantedBy?: string | Types.ObjectId,
    session?: ClientSession,
    roleId?: string | Types.ObjectId,
    expiredAt?: Date,
  ) => Promise<IAclEntry | null>;
  revokePermission: (
    principalType: string,
    principalId: string | Types.ObjectId | null,
    resourceType: string,
    resourceId: string | Types.ObjectId,
    session?: ClientSession,
  ) => Promise<DeleteResult>;
  modifyPermissionBits: (
    principalType: string,
    principalId: string | Types.ObjectId | null,
    resourceType: string,
    resourceId: string | Types.ObjectId,
    addBits?: number | null,
    removeBits?: number | null,
    session?: ClientSession,
  ) => Promise<IAclEntry | null>;
  findAccessibleResources: (
    principalsList: PrincipalRef[],
    resourceType: string,
    requiredPermBit: number,
  ) => Promise<Types.ObjectId[]>;
  deleteAclEntries: (
    filter: Record<string, unknown>,
    options?: { session?: ClientSession },
    db?: DbClient,
  ) => Promise<DeleteResult>;
  bulkWriteAclEntries: (
    ops: AnyBulkWriteOperation<AclEntry>[],
    options?: { session?: ClientSession },
    db?: DbClient,
  ) => Promise<BulkWriteSummary>;
  findPublicResourceIds: (
    resourceType: string,
    requiredPermissions: number,
  ) => Promise<Types.ObjectId[]>;
  getSoleOwnedResourceIds: (
    userObjectId: string | Types.ObjectId,
    resourceTypes: string | string[],
  ) => Promise<Types.ObjectId[]>;
  getResourcePermissionsPrincipals: (
    resourceType: string,
    resourceId: string | Types.ObjectId,
  ) => Promise<AclResourcePrincipal[]>;
  findResourceOwnersWithUser: (
    resourceType: string,
    resourceId: string | Types.ObjectId,
    requiredPermBit: number,
  ) => Promise<AclResourceOwner[]>;
  getFirstResourceOwners: (
    resourceType: string,
    resourceIds: Array<string | Types.ObjectId>,
    permBits: number,
  ) => Promise<AclFirstOwner[]>;
} {
  /**
   * Find ACL entries for a specific principal (user or group)
   * @param principalType - The type of principal ('user', 'group')
   * @param principalId - The ID of the principal
   * @param resourceType - Optional filter by resource type
   * @returns Array of ACL entries
   */
  async function findEntriesByPrincipal(
    principalType: string,
    principalId: string | Types.ObjectId,
    resourceType?: string,
  ): Promise<IAclEntry[]> {
    const conds: SQL[] = [
      eq(aclEntries.principalType, principalType),
      eq(aclEntries.principalId, idToString(principalId) ?? ''),
    ];
    if (resourceType) {
      conds.push(eq(aclEntries.resourceType, resourceType));
    }
    const rows = await getDb()
      .select()
      .from(aclEntries)
      .where(and(...conds));
    return rows.map(toAclEntryDoc);
  }

  /**
   * Find ACL entries for a specific resource
   * @param resourceType - The type of resource ('agent', 'project', 'file')
   * @param resourceId - The ID of the resource
   * @returns Array of ACL entries
   */
  async function findEntriesByResource(
    resourceType: string,
    resourceId: string | Types.ObjectId,
  ): Promise<IAclEntry[]> {
    const rows = await getDb()
      .select()
      .from(aclEntries)
      .where(
        and(
          eq(aclEntries.resourceType, resourceType),
          eq(aclEntries.resourceId, idToString(resourceId) ?? ''),
        ),
      );
    return rows.map(toAclEntryDoc);
  }

  /**
   * Find ACL entries for a set of resources of one type (batch of resource IDs).
   * @param resourceType - The type of resource
   * @param resourceIds - The resource IDs to look up
   * @returns Array of matching ACL entries
   */
  async function findEntriesByResources(
    resourceType: string,
    resourceIds: Array<string | Types.ObjectId>,
  ): Promise<IAclEntry[]> {
    if (resourceIds.length === 0) {
      return [];
    }
    const rows = await getDb()
      .select()
      .from(aclEntries)
      .where(
        and(
          eq(aclEntries.resourceType, resourceType),
          inArray(
            aclEntries.resourceId,
            resourceIds.map((id) => String(id)),
          ),
        ),
      );
    return rows.map(toAclEntryDoc);
  }

  /**
   * Find all ACL entries for a set of principals (including public)
   * @param principalsList - List of principals, each containing { principalType, principalId }
   * @param resourceType - The type of resource
   * @param resourceId - The ID of the resource
   * @returns Array of matching ACL entries
   */
  async function findEntriesByPrincipalsAndResource(
    principalsList: PrincipalRef[],
    resourceType: string,
    resourceId: string | Types.ObjectId,
  ): Promise<IAclEntry[]> {
    const rows = await getDb()
      .select()
      .from(aclEntries)
      .where(
        and(
          principalsCondition(principalsList),
          eq(aclEntries.resourceType, resourceType),
          eq(aclEntries.resourceId, idToString(resourceId) ?? ''),
        ),
      );
    return rows.map(toAclEntryDoc);
  }

  /**
   * Check if a set of principals has a specific permission on a resource.
   * See {@link permissionBitSupersets} for the bit filter.
   * @param principalsList - List of principals, each containing { principalType, principalId }
   * @param resourceType - The type of resource
   * @param resourceId - The ID of the resource
   * @param permissionBit - The permission bit to check (use PermissionBits enum)
   * @returns Whether any of the principals has the permission
   */
  async function hasPermission(
    principalsList: PrincipalRef[],
    resourceType: string,
    resourceId: string | Types.ObjectId,
    permissionBit: number,
  ): Promise<boolean> {
    const rows = await getDb()
      .select({ id: aclEntries.id })
      .from(aclEntries)
      .where(
        and(
          principalsCondition(principalsList),
          eq(aclEntries.resourceType, resourceType),
          eq(aclEntries.resourceId, idToString(resourceId) ?? ''),
          permBitsIn(permissionBit),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  /**
   * Get the combined effective permissions for a set of principals on a resource
   * @param principalsList - List of principals, each containing { principalType, principalId }
   * @param resourceType - The type of resource
   * @param resourceId - The ID of the resource
   * @returns {Promise<number>} Effective permission bitmask
   */
  async function getEffectivePermissions(
    principalsList: PrincipalRef[],
    resourceType: string,
    resourceId: string | Types.ObjectId,
  ): Promise<number> {
    const aclEntriesList = await findEntriesByPrincipalsAndResource(
      principalsList,
      resourceType,
      resourceId,
    );

    let effectiveBits = 0;
    for (const entry of aclEntriesList) {
      effectiveBits |= entry.permBits;
    }
    return effectiveBits;
  }

  /**
   * Get effective permissions for multiple resources in a single query (BATCH)
   * Returns a map of resourceId → effectivePermissionBits
   *
   * @param principalsList - List of principals (user + groups + public)
   * @param resourceType - The type of resource ('MCPSERVER', 'AGENT', etc.)
   * @param resourceIds - Array of resource IDs to check
   * @returns {Promise<Map<string, number>>} Map of resourceId → permission bits
   */
  async function getEffectivePermissionsForResources(
    principalsList: PrincipalRef[],
    resourceType: string,
    resourceIds: Array<string | Types.ObjectId>,
  ): Promise<Map<string, number>> {
    if (!Array.isArray(resourceIds) || resourceIds.length === 0) {
      return new Map();
    }

    const rows = await getDb()
      .select({ resourceId: aclEntries.resourceId, permBits: aclEntries.permBits })
      .from(aclEntries)
      .where(
        and(
          principalsCondition(principalsList),
          eq(aclEntries.resourceType, resourceType),
          inArray(
            aclEntries.resourceId,
            resourceIds.map((id) => String(id)),
          ),
        ),
      );

    const permissionsMap = new Map<string, number>();
    for (const row of rows) {
      const currentBits = permissionsMap.get(row.resourceId) || 0;
      permissionsMap.set(row.resourceId, currentBits | row.permBits);
    }
    return permissionsMap;
  }

  /**
   * Grant permission to a principal for a resource. Emulates Mongo's
   * `findOneAndUpdate(query, upsert:true, new:true)`: an `UPDATE … RETURNING` on the principal +
   * resource tuple, falling back to an `INSERT` when no row matched (no unique key on the tuple —
   * matches today's Mongo model, p2-schema §2b).
   * @param session - Ignored (retained for signature parity); the ACL grant/revoke transaction
   *   owner (PermissionService) threads its own executor — logged for the P2 cleanup.
   */
  async function grantPermission(
    principalType: string,
    principalId: string | Types.ObjectId | null,
    resourceType: string,
    resourceId: string | Types.ObjectId,
    permBits: number,
    grantedBy?: string | Types.ObjectId,
    session?: ClientSession,
    roleId?: string | Types.ObjectId,
    expiredAt?: Date,
  ): Promise<IAclEntry | null> {
    void session;
    const rid = idToString(resourceId) ?? '';
    const conds: SQL[] = [
      eq(aclEntries.principalType, principalType),
      eq(aclEntries.resourceType, resourceType),
      eq(aclEntries.resourceId, rid),
    ];

    let principalIdValue: string | null = null;
    let principalModel: string | null = null;
    if (principalType !== PrincipalType.PUBLIC) {
      principalIdValue = idToString(principalId);
      conds.push(eq(aclEntries.principalId, principalIdValue ?? ''));
      if (principalType === PrincipalType.USER) {
        principalModel = PrincipalModel.USER;
      } else if (principalType === PrincipalType.GROUP) {
        principalModel = PrincipalModel.GROUP;
      } else if (principalType === PrincipalType.ROLE) {
        principalModel = PrincipalModel.ROLE;
      }
      conds.push(eq(aclEntries.principalModel, principalModel ?? ''));
    }

    const grantedAt = new Date();
    const setValues: Partial<typeof aclEntries.$inferInsert> = { permBits, grantedAt };
    if (grantedBy) {
      setValues.grantedBy = idToString(grantedBy);
    }
    if (roleId) {
      setValues.roleId = idToString(roleId);
    }
    if (expiredAt) {
      setValues.expiredAt = expiredAt;
    }

    const db = getDb();
    const updated = await db
      .update(aclEntries)
      .set(setValues)
      .where(and(...conds))
      .returning();
    if (updated.length > 0) {
      return toAclEntryDoc(updated[0]);
    }

    const inserted = await db
      .insert(aclEntries)
      .values({
        id: newId(),
        principalType,
        principalId: principalIdValue,
        principalModel,
        resourceType,
        resourceId: rid,
        permBits,
        grantedAt,
        grantedBy: grantedBy ? idToString(grantedBy) : null,
        roleId: roleId ? idToString(roleId) : null,
        expiredAt: expiredAt ?? null,
        tenantId: getInsertTenantId(),
      })
      .returning();
    return inserted.length > 0 ? toAclEntryDoc(inserted[0]) : null;
  }

  /**
   * Revoke permissions from a principal for a resource
   * @param session - Ignored (signature parity); see {@link grantPermission}.
   */
  async function revokePermission(
    principalType: string,
    principalId: string | Types.ObjectId | null,
    resourceType: string,
    resourceId: string | Types.ObjectId,
    session?: ClientSession,
  ): Promise<DeleteResult> {
    void session;
    const conds: SQL[] = [
      eq(aclEntries.principalType, principalType),
      eq(aclEntries.resourceType, resourceType),
      eq(aclEntries.resourceId, idToString(resourceId) ?? ''),
    ];
    if (principalType !== PrincipalType.PUBLIC) {
      conds.push(eq(aclEntries.principalId, idToString(principalId) ?? ''));
    }
    const result = await getDb()
      .delete(aclEntries)
      .where(and(...conds));
    return { acknowledged: true, deletedCount: result.rowCount ?? 0 };
  }

  /**
   * Modify existing permission bits for a principal on a resource.
   * `addBits` → `permBits | addBits`; `removeBits` → `permBits & ~removeBits`, applied in order.
   * @param session - Ignored (signature parity); see {@link grantPermission}.
   */
  async function modifyPermissionBits(
    principalType: string,
    principalId: string | Types.ObjectId | null,
    resourceType: string,
    resourceId: string | Types.ObjectId,
    addBits?: number | null,
    removeBits?: number | null,
    session?: ClientSession,
  ): Promise<IAclEntry | null> {
    void session;
    const conds: SQL[] = [
      eq(aclEntries.principalType, principalType),
      eq(aclEntries.resourceType, resourceType),
      eq(aclEntries.resourceId, idToString(resourceId) ?? ''),
    ];
    if (principalType !== PrincipalType.PUBLIC) {
      conds.push(eq(aclEntries.principalId, idToString(principalId) ?? ''));
    }
    const where = and(...conds);

    if (!addBits && !removeBits) {
      const rows = await getDb().select().from(aclEntries).where(where).limit(1);
      return rows.length > 0 ? toAclEntryDoc(rows[0]) : null;
    }

    let permExpr: SQL = sql`${aclEntries.permBits}`;
    if (addBits) {
      permExpr = sql`${permExpr} | ${addBits}`;
    }
    if (removeBits) {
      permExpr = sql`(${permExpr}) & ${~removeBits}`;
    }

    const rows = await getDb()
      .update(aclEntries)
      .set({ permBits: permExpr })
      .where(where)
      .returning();
    return rows.length > 0 ? toAclEntryDoc(rows[0]) : null;
  }

  /**
   * Find all resources of a specific type that a set of principals has access to.
   * See {@link permissionBitSupersets} for the bit filter.
   * @returns Array of resource IDs
   */
  async function findAccessibleResources(
    principalsList: PrincipalRef[],
    resourceType: string,
    requiredPermBit: number,
  ): Promise<Types.ObjectId[]> {
    const rows = await getDb()
      .selectDistinct({ resourceId: aclEntries.resourceId })
      .from(aclEntries)
      .where(
        and(
          principalsCondition(principalsList),
          eq(aclEntries.resourceType, resourceType),
          permBitsIn(requiredPermBit),
        ),
      );
    return toIds(rows.map((r) => r.resourceId));
  }

  /**
   * Deletes ACL entries matching the given filter (equality/`$in`/`$or`).
   * @param options - Ignored `session` (signature parity); see {@link grantPermission}.
   * @param db - Optional executor; the ACL grant/revoke transaction owner (PermissionService)
   *   threads its `withTransaction` handle here so grants and revokes commit atomically.
   */
  async function deleteAclEntries(
    filter: Record<string, unknown>,
    options?: { session?: ClientSession },
    db: DbClient = getDb(),
  ): Promise<DeleteResult> {
    void options;
    const result = await db.delete(aclEntries).where(aclFilterCondition(filter));
    return { acknowledged: true, deletedCount: result.rowCount ?? 0 };
  }

  /**
   * Applies one Mongo bulk-write op (`insertOne` or upsert-style `updateOne`) against PG.
   * `updateOne` with `upsert` emulates Mongo: an `UPDATE` of the `$set` payload, then an `INSERT`
   * (from filter equalities + `$setOnInsert` + `$set`) when nothing matched.
   */
  async function applyBulkOp(
    db: DbClient,
    op: AnyBulkWriteOperation<AclEntry>,
    summary: BulkWriteSummary,
  ): Promise<void> {
    if ('insertOne' in op) {
      const doc = mapAclFields(op.insertOne.document as Partial<AclEntry>);
      await db.insert(aclEntries).values({
        id: newId(),
        tenantId: getInsertTenantId(),
        ...doc,
      } as typeof aclEntries.$inferInsert);
      summary.insertedCount += 1;
      return;
    }

    if (!('updateOne' in op)) {
      return;
    }

    const { filter, update, upsert } = op.updateOne;
    const spec = update as AclUpdateSpec;
    const where = aclFilterCondition(filter as Record<string, unknown>);
    const setCols = mapAclFields(spec.$set);

    let matched: Array<{ id: string }>;
    if (Object.keys(setCols).length > 0) {
      matched = await db
        .update(aclEntries)
        .set(setCols)
        .where(where)
        .returning({ id: aclEntries.id });
      summary.matchedCount += matched.length;
      summary.modifiedCount += matched.length;
    } else {
      matched = await db.select({ id: aclEntries.id }).from(aclEntries).where(where);
      summary.matchedCount += matched.length;
    }

    if (matched.length === 0 && upsert) {
      const insertDoc = {
        ...mapAclFields(filter as Partial<AclEntry>),
        ...mapAclFields(spec.$setOnInsert),
        ...setCols,
      };
      await db.insert(aclEntries).values({
        id: newId(),
        tenantId: getInsertTenantId(),
        ...insertDoc,
      } as typeof aclEntries.$inferInsert);
      summary.upsertedCount += 1;
    }
  }

  /**
   * Performs a batch of ACL writes. Replaces the Mongo `tenantSafeBulkWrite` path with a single
   * PG transaction applying each op as an upsert/insert (p2-schema §3).
   * @param options - Ignored `session` (signature parity); see {@link grantPermission}.
   * @param db - Optional executor; when the ACL grant/revoke transaction owner
   *   (PermissionService) passes its `withTransaction` handle, {@link inTransaction} reuses it so
   *   the whole bulk write joins the outer transaction instead of opening a nested one.
   */
  async function bulkWriteAclEntries(
    ops: AnyBulkWriteOperation<AclEntry>[],
    options?: { session?: ClientSession },
    db: DbClient = getDb(),
  ): Promise<BulkWriteSummary> {
    void options;
    const summary: BulkWriteSummary = {
      insertedCount: 0,
      matchedCount: 0,
      modifiedCount: 0,
      deletedCount: 0,
      upsertedCount: 0,
    };
    if (ops.length === 0) {
      return summary;
    }
    await inTransaction(db, async (tx) => {
      for (const op of ops) {
        await applyBulkOp(tx, op, summary);
      }
    });
    return summary;
  }

  /**
   * Finds all publicly accessible resource IDs for a given resource type.
   * See {@link permissionBitSupersets} for the bit filter.
   */
  async function findPublicResourceIds(
    resourceType: string,
    requiredPermissions: number,
  ): Promise<Types.ObjectId[]> {
    const rows = await getDb()
      .selectDistinct({ resourceId: aclEntries.resourceId })
      .from(aclEntries)
      .where(
        and(
          eq(aclEntries.principalType, PrincipalType.PUBLIC),
          eq(aclEntries.resourceType, resourceType),
          permBitsIn(requiredPermissions),
        ),
      );
    return toIds(rows.map((r) => r.resourceId));
  }

  /**
   * Returns resource IDs solely owned by the given user (no other principal holds DELETE on the
   * same resource). Two passes: the user's DELETE-holding resources, then those same resources
   * that another principal also holds DELETE on (p2-schema §3, aclEntry.ts:590 op-map).
   */
  async function getSoleOwnedResourceIds(
    userObjectId: string | Types.ObjectId,
    resourceTypes: string | string[],
  ): Promise<Types.ObjectId[]> {
    const types = Array.isArray(resourceTypes) ? resourceTypes : [resourceTypes];
    const userStr = String(userObjectId);
    const deleteSupersets = [...permissionBitSupersets(PermissionBits.DELETE)];

    const ownedRows = await getDb()
      .selectDistinct({ resourceId: aclEntries.resourceId })
      .from(aclEntries)
      .where(
        and(
          eq(aclEntries.principalType, PrincipalType.USER),
          eq(aclEntries.principalId, userStr),
          inArray(aclEntries.resourceType, types),
          inArray(aclEntries.permBits, deleteSupersets),
        ),
      );
    if (ownedRows.length === 0) {
      return toIds([]);
    }
    const ownedIds = ownedRows.map((r) => r.resourceId);

    const otherRows = await getDb()
      .selectDistinct({ resourceId: aclEntries.resourceId })
      .from(aclEntries)
      .where(
        and(
          inArray(aclEntries.resourceType, types),
          inArray(aclEntries.resourceId, ownedIds),
          inArray(aclEntries.permBits, deleteSupersets),
          sql`NOT (${aclEntries.principalType} = ${PrincipalType.USER} AND ${aclEntries.principalId} = ${userStr})`,
        ),
      );
    const multiOwner = new Set(otherRows.map((r) => r.resourceId));
    return toIds(ownedIds.filter((id) => !multiOwner.has(id)));
  }

  /**
   * Lists every principal holding a grant on a resource, joined to its access-role name and to the
   * user/group record (SQL port of the `getResourcePermissions` aggregation, PermissionsController).
   */
  async function getResourcePermissionsPrincipals(
    resourceType: string,
    resourceId: string | Types.ObjectId,
  ): Promise<AclResourcePrincipal[]> {
    const rows = await getDb()
      .select({
        principalType: aclEntries.principalType,
        principalId: aclEntries.principalId,
        accessRoleId: accessRoles.accessRoleId,
        userId: users.id,
        userName: users.name,
        userUsername: users.username,
        userEmail: users.email,
        userAvatar: users.avatar,
        userIdOnTheSource: users.idOnTheSource,
        userTenantId: users.tenantId,
        groupId: groups.id,
        groupName: groups.name,
        groupEmail: groups.email,
        groupDescription: groups.description,
        groupAvatar: groups.avatar,
        groupSource: groups.source,
        groupIdOnTheSource: groups.idOnTheSource,
        groupTenantId: groups.tenantId,
      })
      .from(aclEntries)
      .leftJoin(accessRoles, eq(aclEntries.roleId, accessRoles.id))
      .leftJoin(users, principalJoin(PrincipalType.USER, users.id))
      .leftJoin(groups, principalJoin(PrincipalType.GROUP, groups.id))
      .where(
        and(
          eq(aclEntries.resourceType, resourceType),
          eq(aclEntries.resourceId, idToString(resourceId) ?? ''),
        ),
      );

    return rows.map((r) => {
      const entry: AclResourcePrincipal = {
        principalType: r.principalType,
        principalId: r.principalId,
      };
      if (r.accessRoleId != null) {
        entry.accessRoleId = r.accessRoleId;
      }
      if (r.userId != null) {
        entry.userInfo = toLean<AclUserInfo>(
          stripNulls({
            _id: r.userId,
            name: r.userName,
            username: r.userUsername,
            email: r.userEmail,
            avatar: r.userAvatar,
            idOnTheSource: r.userIdOnTheSource,
            tenantId: r.userTenantId,
          }),
        );
      }
      if (r.groupId != null) {
        entry.groupInfo = toLean<AclGroupInfo>(
          stripNulls({
            _id: r.groupId,
            name: r.groupName,
            email: r.groupEmail,
            description: r.groupDescription,
            avatar: r.groupAvatar,
            source: r.groupSource,
            idOnTheSource: r.groupIdOnTheSource,
            tenantId: r.groupTenantId,
          }),
        );
      }
      return entry;
    });
  }

  /**
   * Returns the USER principals holding `requiredPermBit` on a resource, joined to their user info
   * (SQL port of the REMOTE_AGENT owner-enrichment aggregation, apiKeys/permissions.ts).
   */
  async function findResourceOwnersWithUser(
    resourceType: string,
    resourceId: string | Types.ObjectId,
    requiredPermBit: number,
  ): Promise<AclResourceOwner[]> {
    const rows = await getDb()
      .select({
        principalId: aclEntries.principalId,
        userId: users.id,
        name: users.name,
        username: users.username,
        email: users.email,
        avatar: users.avatar,
        idOnTheSource: users.idOnTheSource,
        tenantId: users.tenantId,
      })
      .from(aclEntries)
      .leftJoin(users, principalJoin(PrincipalType.USER, users.id))
      .where(
        and(
          eq(aclEntries.resourceType, resourceType),
          eq(aclEntries.resourceId, idToString(resourceId) ?? ''),
          eq(aclEntries.principalType, PrincipalType.USER),
          permBitsIn(requiredPermBit),
        ),
      );

    return rows.map((r) => {
      const owner: AclResourceOwner = { principalId: r.principalId ?? '' };
      if (r.userId != null) {
        owner.userInfo = toLean<AclUserInfo>(
          stripNulls({
            _id: r.userId,
            name: r.name,
            username: r.username,
            email: r.email,
            avatar: r.avatar,
            idOnTheSource: r.idOnTheSource,
            tenantId: r.tenantId,
          }),
        );
      }
      return owner;
    });
  }

  /**
   * Returns the first (oldest-granted) USER owner per resource for a batch of resources holding the
   * exact `permBits` mask (SQL port of the owner-contact aggregation, services/Agents/ownerContact).
   */
  async function getFirstResourceOwners(
    resourceType: string,
    resourceIds: Array<string | Types.ObjectId>,
    permBits: number,
  ): Promise<AclFirstOwner[]> {
    if (resourceIds.length === 0) {
      return [];
    }
    const rows = await getDb()
      .selectDistinctOn([aclEntries.resourceId], {
        resourceId: aclEntries.resourceId,
        principalId: aclEntries.principalId,
      })
      .from(aclEntries)
      .where(
        and(
          eq(aclEntries.resourceType, resourceType),
          inArray(
            aclEntries.resourceId,
            resourceIds.map((id) => String(id)),
          ),
          eq(aclEntries.principalType, PrincipalType.USER),
          eq(aclEntries.permBits, permBits),
        ),
      )
      .orderBy(
        aclEntries.resourceId,
        asc(aclEntries.grantedAt),
        asc(aclEntries.createdAt),
        asc(aclEntries.id),
      );
    return rows.map((r) => ({ resourceId: r.resourceId, principalId: r.principalId ?? '' }));
  }

  return {
    findEntriesByPrincipal,
    findEntriesByResource,
    findEntriesByResources,
    findEntriesByPrincipalsAndResource,
    hasPermission,
    getEffectivePermissions,
    getEffectivePermissionsForResources,
    grantPermission,
    revokePermission,
    modifyPermissionBits,
    findAccessibleResources,
    deleteAclEntries,
    bulkWriteAclEntries,
    findPublicResourceIds,
    getSoleOwnedResourceIds,
    getResourcePermissionsPrincipals,
    findResourceOwnersWithUser,
    getFirstResourceOwners,
  };
}

export type AclEntryMethods = ReturnType<typeof createAclEntryMethods>;
