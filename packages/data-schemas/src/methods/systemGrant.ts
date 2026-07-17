import { and, asc, count, eq, inArray, or, sql } from 'drizzle-orm';
import { PrincipalType, SystemRoles } from 'librechat-data-provider';

import type { SQL } from 'drizzle-orm';
import type { Types } from 'mongoose';
import type { SystemCapability } from '~/types/admin';
import type { ISystemGrant } from '~/types';
import type { DbClient } from '~/db';

import { SystemCapabilities, CapabilityImplications } from '~/admin/capabilities';
import { getDb, getInsertTenantId, stripNulls } from '~/db';
import { systemGrants } from '~/db/schema';
import logger from '~/config/winston';

/**
 * Precomputed reverse map: for each capability, which broader capabilities imply it.
 * Built once at module load so `hasCapabilityForPrincipals` avoids O(N×M) per call.
 */
type BaseSystemCapability = (typeof SystemCapabilities)[keyof typeof SystemCapabilities];
const reverseImplications: Partial<Record<BaseSystemCapability, BaseSystemCapability[]>> = {};
for (const [broad, implied] of Object.entries(CapabilityImplications)) {
  for (const cap of implied as BaseSystemCapability[]) {
    (reverseImplications[cap] ??= []).push(broad as BaseSystemCapability);
  }
}

const baseCapabilityValues = new Set<string>(Object.values(SystemCapabilities));

/**
 * For a section/assignment capability like `manage:configs:endpoints` or
 * `assign:configs:user`, returns all base capabilities that subsume it:
 * the direct parent (`manage:configs`) plus any that imply the parent
 * via `reverseImplications` (`manage:configs` has no reverse, but
 * `read:configs` is implied by `manage:configs`—so `read:configs:endpoints`
 * is satisfied by holding `manage:configs`).
 */
function getParentCapabilities(capability: string): string[] {
  const lastColon = capability.lastIndexOf(':');
  if (lastColon === -1) {
    return [];
  }
  const parent = capability.slice(0, lastColon);
  if (!baseCapabilityValues.has(parent)) {
    return [];
  }
  const parents = [parent];
  const implied = reverseImplications[parent as keyof typeof reverseImplications];
  if (implied) {
    parents.push(...implied);
  }
  return parents;
}

type SystemGrantRow = typeof systemGrants.$inferSelect;

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a PG row is mapped to the lean-doc shape here and
 * presented as the P0 client-contract type (a plain object with string ids at runtime).
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/**
 * Maps a `system_grants` row to the lean {@link ISystemGrant} read contract (`id`→`_id`, drops
 * `null`s). Platform-level grants keep `tenant_id = ''` (p2-schema §1.5 — replaces the Mongo
 * "field absent" scope).
 */
function toSystemGrantDoc(row: SystemGrantRow): ISystemGrant {
  return toLean<ISystemGrant>(
    stripNulls({
      _id: row.id,
      principalType: row.principalType,
      principalId: row.principalId,
      capability: row.capability,
      grantedBy: row.grantedBy,
      grantedAt: row.grantedAt,
      expiresAt: row.expiresAt,
      tenantId: row.tenantId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

/** Resolves the `tenant_id` to persist/match: an explicit param wins, else the ambient context. */
function resolveTenant(tenantId?: string): string {
  return tenantId ?? getInsertTenantId();
}

/**
 * Read scope predicate (Mongo `tenantCondition` parity): an explicit tenant matches its own grants
 * **and** platform-level (`''`) grants; absent tenant matches platform-level only.
 */
function tenantScope(tenantId?: string): SQL {
  if (tenantId != null) {
    return or(eq(systemGrants.tenantId, tenantId), eq(systemGrants.tenantId, '')) as SQL;
  }
  return eq(systemGrants.tenantId, '');
}

/** Builds the `$or` principal predicate, filtering out PUBLIC and null-id principals. */
function principalsCondition(
  principals: Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>,
): SQL | undefined {
  const conds = principals
    .filter(
      (p): p is typeof p & { principalId: string | Types.ObjectId } =>
        p.principalType !== PrincipalType.PUBLIC && p.principalId != null,
    )
    .map(
      (p) =>
        and(
          eq(systemGrants.principalType, p.principalType),
          eq(systemGrants.principalId, String(p.principalId)),
        ) as SQL,
    );
  if (conds.length === 0) {
    return undefined;
  }
  return conds.length === 1 ? conds[0] : (or(...conds) as SQL);
}

/** Predicate matching a single capability or any of an implied/parent set. */
function capabilityCondition(capabilities: string[]): SQL {
  return capabilities.length === 1
    ? eq(systemGrants.capability, capabilities[0])
    : inArray(systemGrants.capability, capabilities);
}

const GRANTS_DEFAULT_LIMIT = 50;
const GRANTS_MAX_LIMIT = 200;

export function createSystemGrantMethods(_mongoose: typeof import('mongoose')): {
  grantCapability: (
    {
      principalType,
      principalId,
      capability,
      tenantId,
      grantedBy,
    }: {
      principalType: PrincipalType;
      principalId: string | Types.ObjectId;
      capability: SystemCapability;
      tenantId?: string;
      grantedBy?: string | Types.ObjectId;
    },
    db?: DbClient,
  ) => Promise<{ grant: ISystemGrant | null; created: boolean }>;
  seedSystemGrants: () => Promise<void>;
  revokeCapability: (
    {
      principalType,
      principalId,
      capability,
      tenantId,
    }: {
      principalType: PrincipalType;
      principalId: string | Types.ObjectId;
      capability: SystemCapability;
      tenantId?: string;
    },
    db?: DbClient,
  ) => Promise<{ deletedCount: number }>;
  hasCapabilityForPrincipals: ({
    principals,
    capability,
    tenantId,
  }: {
    principals: Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>;
    capability: SystemCapability;
    tenantId?: string;
  }) => Promise<boolean>;
  getHeldCapabilities: ({
    principals,
    capabilities,
    tenantId,
  }: {
    principals: Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>;
    capabilities: SystemCapability[];
    tenantId?: string;
  }) => Promise<Set<SystemCapability>>;
  listGrants: (options?: {
    tenantId?: string;
    principalTypes?: PrincipalType[];
    limit?: number;
    offset?: number;
  }) => Promise<ISystemGrant[]>;
  countGrants: (options?: {
    tenantId?: string;
    principalTypes?: PrincipalType[];
  }) => Promise<number>;
  getCapabilitiesForPrincipal: ({
    principalType,
    principalId,
    tenantId,
  }: {
    principalType: PrincipalType;
    principalId: string | Types.ObjectId;
    tenantId?: string;
  }) => Promise<ISystemGrant[]>;
  getCapabilitiesForPrincipals: ({
    principals,
    tenantId,
  }: {
    principals: Array<{ principalType: PrincipalType; principalId: string | Types.ObjectId }>;
    tenantId?: string;
  }) => Promise<ISystemGrant[]>;
  deleteGrantsForPrincipal: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    options?: { tenantId?: string; db?: DbClient },
  ) => Promise<ISystemGrant[]>;
} {
  /**
   * Check if any of the given principals holds a specific capability.
   * Follows the same principal-resolution pattern as AclEntry:
   * getUserPrincipals → `$or` query.
   */
  async function hasCapabilityForPrincipals({
    principals,
    capability,
    tenantId,
  }: {
    principals: Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>;
    capability: SystemCapability;
    tenantId?: string;
  }): Promise<boolean> {
    const principalsCond = principalsCondition(principals);
    if (!principalsCond) {
      return false;
    }

    const impliedBy = reverseImplications[capability as keyof typeof reverseImplications] ?? [];
    const parents = getParentCapabilities(capability);
    const allMatches = [capability, ...impliedBy, ...parents];

    const rows = await getDb()
      .select({ one: sql`1` })
      .from(systemGrants)
      .where(and(principalsCond, capabilityCondition(allMatches), tenantScope(tenantId)))
      .limit(1);
    return rows.length > 0;
  }

  /**
   * Returns the subset of `capabilities` that any of the given principals hold.
   * Single DB round-trip — replaces N parallel `hasCapabilityForPrincipals` calls.
   */
  async function getHeldCapabilities({
    principals,
    capabilities,
    tenantId,
  }: {
    principals: Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>;
    capabilities: SystemCapability[];
    tenantId?: string;
  }): Promise<Set<SystemCapability>> {
    const principalsCond = principalsCondition(principals);
    if (!principalsCond || !capabilities.length) {
      return new Set();
    }

    const allCaps = new Set<string>([
      ...capabilities,
      ...capabilities.flatMap(
        (cap) => reverseImplications[cap as keyof typeof reverseImplications] ?? [],
      ),
      ...capabilities.flatMap(getParentCapabilities),
    ]);

    const rows = await getDb()
      .select({ capability: systemGrants.capability })
      .from(systemGrants)
      .where(
        and(principalsCond, inArray(systemGrants.capability, [...allCaps]), tenantScope(tenantId)),
      );

    const held = new Set<string>(rows.map((r) => r.capability));
    const result = new Set<SystemCapability>();
    for (const cap of capabilities) {
      if (held.has(cap)) {
        result.add(cap);
        continue;
      }
      const implied = reverseImplications[cap as keyof typeof reverseImplications];
      if (implied?.some((imp) => held.has(imp))) {
        result.add(cap);
        continue;
      }
      if (getParentCapabilities(cap).some((p) => held.has(p))) {
        result.add(cap);
      }
    }

    return result;
  }

  /**
   * Grant a capability to a principal. Insert-only via `ON CONFLICT DO NOTHING` (p2-schema §3), so
   * re-asserting an existing grant is a true no-op: `created === false` reliably means "nothing
   * changed" and the caller can skip audit emission. `grantedAt`/`grantedBy` therefore record the
   * original grant, not the last re-assert. Race-safe without a dup-key catch.
   */
  async function grantCapability(
    {
      principalType,
      principalId,
      capability,
      tenantId,
      grantedBy,
    }: {
      principalType: PrincipalType;
      principalId: string | Types.ObjectId;
      capability: SystemCapability;
      tenantId?: string;
      grantedBy?: string | Types.ObjectId;
    },
    db: DbClient = getDb(),
  ): Promise<{ grant: ISystemGrant | null; created: boolean }> {
    const normalizedPrincipalId = String(principalId);
    const grantTenant = resolveTenant(tenantId);

    const [inserted] = await db
      .insert(systemGrants)
      .values({
        principalType,
        principalId: normalizedPrincipalId,
        capability,
        ...(grantedBy != null && { grantedBy: String(grantedBy) }),
        tenantId: grantTenant,
      })
      .onConflictDoNothing({
        target: [
          systemGrants.principalType,
          systemGrants.principalId,
          systemGrants.capability,
          systemGrants.tenantId,
        ],
      })
      .returning();

    if (inserted) {
      return { grant: toSystemGrantDoc(inserted), created: true };
    }

    const [existing] = await db
      .select()
      .from(systemGrants)
      .where(
        and(
          eq(systemGrants.principalType, principalType),
          eq(systemGrants.principalId, normalizedPrincipalId),
          eq(systemGrants.capability, capability),
          eq(systemGrants.tenantId, grantTenant),
        ),
      )
      .limit(1);

    return { grant: existing ? toSystemGrantDoc(existing) : null, created: false };
  }

  /**
   * Revoke a capability from a principal. Returns the deletion count so callers (e.g. audit
   * emission) can distinguish a real revoke from a no-op against a grant that didn't exist.
   */
  async function revokeCapability(
    {
      principalType,
      principalId,
      capability,
      tenantId,
    }: {
      principalType: PrincipalType;
      principalId: string | Types.ObjectId;
      capability: SystemCapability;
      tenantId?: string;
    },
    db: DbClient = getDb(),
  ): Promise<{ deletedCount: number }> {
    const result = await db
      .delete(systemGrants)
      .where(
        and(
          eq(systemGrants.principalType, principalType),
          eq(systemGrants.principalId, String(principalId)),
          eq(systemGrants.capability, capability),
          eq(systemGrants.tenantId, resolveTenant(tenantId)),
        ),
      );
    return { deletedCount: result.rowCount ?? 0 };
  }

  /**
   * List all capabilities held by a principal — used by the capabilities introspection endpoint.
   */
  async function getCapabilitiesForPrincipal({
    principalType,
    principalId,
    tenantId,
  }: {
    principalType: PrincipalType;
    principalId: string | Types.ObjectId;
    tenantId?: string;
  }): Promise<ISystemGrant[]> {
    const rows = await getDb()
      .select()
      .from(systemGrants)
      .where(
        and(
          eq(systemGrants.principalType, principalType),
          eq(systemGrants.principalId, String(principalId)),
          tenantScope(tenantId),
        ),
      );
    return rows.map(toSystemGrantDoc);
  }

  async function listGrants(options?: {
    tenantId?: string;
    principalTypes?: PrincipalType[];
    limit?: number;
    offset?: number;
  }): Promise<ISystemGrant[]> {
    const limit = Math.min(GRANTS_MAX_LIMIT, Math.max(1, options?.limit ?? GRANTS_DEFAULT_LIMIT));
    const offset = options?.offset ?? 0;
    const conds: SQL[] = [tenantScope(options?.tenantId)];
    if (options?.principalTypes?.length) {
      conds.push(inArray(systemGrants.principalType, options.principalTypes));
    }

    const rows = await getDb()
      .select()
      .from(systemGrants)
      .where(and(...conds))
      .orderBy(asc(systemGrants.principalType), asc(systemGrants.capability))
      .limit(limit)
      .offset(offset);
    return rows.map(toSystemGrantDoc);
  }

  async function countGrants(options?: {
    tenantId?: string;
    principalTypes?: PrincipalType[];
  }): Promise<number> {
    const conds: SQL[] = [tenantScope(options?.tenantId)];
    if (options?.principalTypes?.length) {
      conds.push(inArray(systemGrants.principalType, options.principalTypes));
    }
    const rows = await getDb()
      .select({ value: count() })
      .from(systemGrants)
      .where(and(...conds));
    return rows[0]?.value ?? 0;
  }

  async function getCapabilitiesForPrincipals({
    principals,
    tenantId,
  }: {
    principals: Array<{ principalType: PrincipalType; principalId: string | Types.ObjectId }>;
    tenantId?: string;
  }): Promise<ISystemGrant[]> {
    if (!principals.length) {
      return [];
    }
    const principalsCond = principalsCondition(principals);
    if (!principalsCond) {
      return [];
    }
    const rows = await getDb()
      .select()
      .from(systemGrants)
      .where(and(principalsCond, tenantScope(tenantId)));
    return rows.map(toSystemGrantDoc);
  }

  /**
   * Seed the ADMIN role with all system capabilities. Context-agnostic: the caller provides tenant
   * context (`runAsSystem()` for startup). Idempotent and concurrency-safe via a single multi-row
   * `INSERT … ON CONFLICT DO NOTHING`; wrapped so a seed failure never blocks startup.
   */
  async function seedSystemGrants(): Promise<void> {
    try {
      const grantedAt = new Date();
      const tenantId = getInsertTenantId();
      await getDb()
        .insert(systemGrants)
        .values(
          Object.values(SystemCapabilities).map((capability) => ({
            principalType: PrincipalType.ROLE,
            principalId: SystemRoles.ADMIN,
            capability,
            grantedAt,
            tenantId,
          })),
        )
        .onConflictDoNothing({
          target: [
            systemGrants.principalType,
            systemGrants.principalId,
            systemGrants.capability,
            systemGrants.tenantId,
          ],
        });
    } catch (err) {
      logger.error(
        '[seedSystemGrants] Failed to seed capabilities. ' +
          'Admin panel access requires these grants.',
        err,
      );
    }
  }

  /**
   * Delete system grants for a principal. Used for cascade cleanup when a principal (group, role)
   * is deleted. When `tenantId` is provided, only grants scoped to **exactly** that tenant are
   * removed (platform-level `''` grants survive). When omitted, ALL grants for the principal are
   * removed regardless of tenant scope. Returns the removed docs so callers can emit
   * `grant.removed` audit entries.
   */
  async function deleteGrantsForPrincipal(
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
    options?: { tenantId?: string; db?: DbClient },
  ): Promise<ISystemGrant[]> {
    const db = options?.db ?? getDb();
    const conds: SQL[] = [
      eq(systemGrants.principalType, principalType),
      eq(systemGrants.principalId, String(principalId)),
    ];
    if (options?.tenantId != null) {
      conds.push(eq(systemGrants.tenantId, options.tenantId));
    }
    const removed = await db
      .delete(systemGrants)
      .where(and(...conds))
      .returning();
    return removed.map(toSystemGrantDoc);
  }

  return {
    grantCapability,
    seedSystemGrants,
    revokeCapability,
    hasCapabilityForPrincipals,
    getHeldCapabilities,
    listGrants,
    countGrants,
    getCapabilitiesForPrincipal,
    getCapabilitiesForPrincipals,
    deleteGrantsForPrincipal,
  };
}

export type SystemGrantMethods = ReturnType<typeof createSystemGrantMethods>;
