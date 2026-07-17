import { and, asc, count, eq, inArray, sql } from 'drizzle-orm';
import {
  AUTH_USER_DOC_BY_ID_PREFIX,
  CacheKeys,
  SystemRoles,
  roleDefaults,
  permissionsSchema,
  removeNullishValues,
} from 'librechat-data-provider';

import type { CacheStore, IRole, IUser, RolePermissions } from '~/types';

import { scopedCacheKey, getTenantId, runAsSystem, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { getDb, getInsertTenantId, isUniqueViolation, stripNulls, withTransaction } from '~/db';
import { roles, users } from '~/db/schema';
import logger from '~/config/winston';

const systemRoleValues = new Set<string>(Object.values(SystemRoles));

/** A single permission block (e.g. `{ USE: true, SHARE: false }`); loose to carry legacy fields. */
type PermBlock = Record<string, boolean>;
/** Working shape for wholesale permission-bag manipulation (off-type legacy keys allowed). */
type MutablePermissions = Record<string, PermBlock>;

/** Case-insensitive check — the legacy roles route uppercases params. */
function isSystemRoleName(name: string): boolean {
  return systemRoleValues.has(name.toUpperCase());
}

function isAuthUserDocCacheEnabled(): boolean {
  return process.env.AUTH_USER_CACHE_MODE === 'on';
}

export class RoleConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoleConflictError';
  }
}

export interface RoleDeps {
  /** Returns a cache store for the given key. Injected from getLogStores. */
  getCache?: (key: string) => CacheStore | undefined;
}

type RoleRow = typeof roles.$inferSelect;

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a PG row is mapped to the lean-doc shape and
 * presented as the P0 client-contract type (a mongoose `Document` subtype at the type level; a
 * plain object with a string `_id` at runtime, which is exactly what the frozen surface reads).
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/** Maps a `roles` row to the lean `IRole` read contract (`_id` string, `permissions` JSONB). */
function toRoleDoc(row: RoleRow): IRole {
  return toLean<IRole>(
    stripNulls({
      _id: row.id,
      name: row.name,
      description: row.description,
      permissions: (row.permissions ?? {}) as RolePermissions,
      tenantId: row.tenantId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

/** Maps the `updateRoleByName` payload to the columns it may set (never `tenant_id`). */
function mapRoleUpdateColumns(updates: Partial<IRole>): Partial<typeof roles.$inferInsert> {
  const cols: Partial<typeof roles.$inferInsert> = {};
  if (updates.name !== undefined) {
    cols.name = updates.name;
  }
  if (updates.description !== undefined) {
    cols.description = updates.description;
  }
  if (updates.permissions !== undefined) {
    cols.permissions = updates.permissions;
  }
  return cols;
}

/**
 * Builds the permissions bag `initializeRoles` persists for an existing role: migrates the legacy
 * `SHARED_GLOBAL` flag to `SHARE` (PROMPTS/AGENTS) and back-fills any permission type/field missing
 * from `roleDefaults`, preserving every value already present. Pure — no DB access.
 */
function buildInitializedPermissions(
  existing: MutablePermissions,
  defaultPerms: RolePermissions,
): MutablePermissions {
  const merged: MutablePermissions = { ...existing };

  for (const permType of ['PROMPTS', 'AGENTS'] as const) {
    const block = merged[permType];
    if (block && 'SHARED_GLOBAL' in block) {
      const copy: PermBlock = { ...block };
      if (!('SHARE' in copy)) {
        copy.SHARE = copy.SHARED_GLOBAL;
      }
      delete copy.SHARED_GLOBAL;
      merged[permType] = copy;
    }
  }

  const defaults = defaultPerms as MutablePermissions;
  for (const permType of Object.keys(defaults)) {
    const defaultBlock = defaults[permType];
    const existingBlock = merged[permType];
    if (existingBlock == null) {
      merged[permType] = defaultBlock;
      continue;
    }
    const mergedBlock: PermBlock = { ...existingBlock };
    for (const field of Object.keys(defaultBlock)) {
      if (mergedBlock[field] == null) {
        mergedBlock[field] = defaultBlock[field];
      }
    }
    merged[permType] = mergedBlock;
  }

  return merged;
}

export function createRoleMethods(
  _mongoose: typeof import('mongoose'),
  deps: RoleDeps = {},
): {
  listRoles: (options?: {
    limit?: number;
    offset?: number;
  }) => Promise<Pick<IRole, '_id' | 'name' | 'description'>[]>;
  countRoles: () => Promise<number>;
  initializeRoles: () => Promise<void>;
  getRoleByName: (roleName: string, fieldsToSelect?: string | string[] | null) => Promise<IRole>;
  findRolesByNames: (
    roleNames: string[],
    fieldsToSelect?: string | string[] | null,
  ) => Promise<IRole[]>;
  updateRoleByName: (roleName: string, updates: Partial<IRole>) => Promise<IRole>;
  updateAccessPermissions: (
    roleName: string,
    permissionsUpdate: Record<string, Record<string, boolean>>,
    roleData?: IRole,
  ) => Promise<void>;
  migrateRoleSchema: (roleName?: string) => Promise<number>;
  createRoleByName: (roleData: Partial<IRole>) => Promise<IRole>;
  deleteRoleByName: (roleName: string) => Promise<IRole | null>;
  updateUsersByRole: (oldRole: string, newRole: string) => Promise<void>;
  findUserIdsByRole: (roleName: string) => Promise<string[]>;
  updateUsersRoleByIds: (userIds: string[], newRole: string) => Promise<void>;
  listUsersByRole: (
    roleName: string,
    options?: { limit?: number; offset?: number },
  ) => Promise<IUser[]>;
  countUsersByRole: (roleName: string) => Promise<number>;
} {
  /** Inserts a system role from its defaults, tolerating a concurrent insert (ON CONFLICT). */
  async function createSystemRole(roleName: string): Promise<IRole> {
    const defaults = roleDefaults[roleName as keyof typeof roleDefaults];
    const [row] = await getDb()
      .insert(roles)
      .values({
        name: defaults.name,
        permissions: defaults.permissions,
        tenantId: getInsertTenantId(),
      })
      .onConflictDoNothing({ target: [roles.name, roles.tenantId] })
      .returning();
    if (row) {
      return toRoleDoc(row);
    }
    const [existing] = await getDb().select().from(roles).where(eq(roles.name, roleName)).limit(1);
    return toRoleDoc(existing);
  }

  /**
   * Initialize default roles in the system.
   * Creates the default roles (ADMIN, USER) if they don't exist in the database.
   * Updates existing roles with new permission types if they're missing.
   */
  async function initializeRoles(): Promise<void> {
    for (const roleName of [SystemRoles.ADMIN, SystemRoles.USER]) {
      const [existing] = await getDb()
        .select()
        .from(roles)
        .where(eq(roles.name, roleName))
        .limit(1);
      const defaultPerms = roleDefaults[roleName].permissions;

      const description = existing?.description ?? '';
      const permissions = existing
        ? buildInitializedPermissions(
            (existing.permissions ?? {}) as MutablePermissions,
            defaultPerms,
          )
        : (defaultPerms as MutablePermissions);

      await getDb()
        .insert(roles)
        .values({ name: roleName, description, permissions, tenantId: getInsertTenantId() })
        .onConflictDoUpdate({
          target: [roles.name, roles.tenantId],
          set: { description, permissions },
        });
    }
  }

  /**
   * List all roles in the system. Returns only name and description (projected).
   */
  async function listRoles(options?: {
    limit?: number;
    offset?: number;
  }): Promise<Pick<IRole, '_id' | 'name' | 'description'>[]> {
    const limit = options?.limit ?? 50;
    const offset = options?.offset ?? 0;
    const rows = await getDb()
      .select({ id: roles.id, name: roles.name, description: roles.description })
      .from(roles)
      .orderBy(asc(roles.name))
      .limit(limit)
      .offset(offset);
    return rows.map((row) =>
      toLean<Pick<IRole, '_id' | 'name' | 'description'>>({
        _id: row.id,
        name: row.name,
        description: row.description,
      }),
    );
  }

  async function countRoles(): Promise<number> {
    const [row] = await getDb().select({ value: count() }).from(roles);
    return row.value;
  }

  /**
   * Retrieve a role by name. If the role doesn't exist and the name is a system defined role,
   * create it from its defaults and return it.
   */
  async function getRoleByName(
    roleName: string,
    _fieldsToSelect: string | string[] | null = null,
  ): Promise<IRole> {
    const cache = deps.getCache?.(CacheKeys.ROLES);
    try {
      if (cache) {
        const cachedRole = await cache.get(scopedCacheKey(roleName));
        if (cachedRole) {
          return cachedRole as IRole;
        }
      }
      const [row] = await getDb().select().from(roles).where(eq(roles.name, roleName)).limit(1);

      if (!row && systemRoleValues.has(roleName)) {
        const newRole = await createSystemRole(roleName);
        if (cache) {
          await cache.set(scopedCacheKey(roleName), newRole);
        }
        return newRole;
      }
      const doc: IRole | null = row ? toRoleDoc(row) : null;
      if (cache) {
        await cache.set(scopedCacheKey(roleName), doc);
      }
      return doc as IRole;
    } catch (error) {
      throw new Error(`Failed to retrieve or create role: ${(error as Error).message}`);
    }
  }

  /**
   * Find roles by name without using or populating the shared role-name cache.
   * Use this for tenant-scoped authorization lookups where the active tenant context must control
   * the query.
   *
   * When a non-system tenant context is active, RLS scopes the query to that tenant. When no tenant
   * context is active (base/global users), the lookup runs under an explicit system context — so
   * strict-mode isolation does not reject the context-less query — while an explicit base-role
   * filter (`tenant_id = ''`) ensures a base user cannot match a role that only exists within a
   * tenant.
   */
  async function findRolesByNames(
    roleNames: string[],
    _fieldsToSelect: string | string[] | null = null,
  ): Promise<IRole[]> {
    try {
      const uniqueRoleNames = [
        ...new Set(roleNames.map((roleName) => roleName.trim()).filter(Boolean)),
      ];
      if (uniqueRoleNames.length === 0) {
        return [] as IRole[];
      }

      const loweredNames = uniqueRoleNames.map((roleName) => roleName.toLowerCase());
      const nameCondition = inArray(sql`lower(${roles.name})`, loweredNames);

      const tenantId = getTenantId();
      if (tenantId && tenantId !== SYSTEM_TENANT_ID) {
        const rows = await getDb().select().from(roles).where(nameCondition);
        return rows.map(toRoleDoc);
      }

      return await runAsSystem(async () => {
        const rows = await getDb()
          .select()
          .from(roles)
          .where(and(nameCondition, eq(roles.tenantId, '')));
        return rows.map(toRoleDoc);
      });
    } catch (error) {
      throw new Error(`Failed to retrieve roles: ${(error as Error).message}`);
    }
  }

  /**
   * Update role values by name. Returns null when no role matches; a rename that collides with an
   * existing role surfaces as a {@link RoleConflictError}.
   */
  async function updateRoleByName(roleName: string, updates: Partial<IRole>): Promise<IRole> {
    const cache = deps.getCache?.(CacheKeys.ROLES);
    try {
      const setCols = mapRoleUpdateColumns(updates);
      let row: RoleRow | undefined;
      if (Object.keys(setCols).length === 0) {
        [row] = await getDb().select().from(roles).where(eq(roles.name, roleName)).limit(1);
      } else {
        [row] = await getDb()
          .update(roles)
          .set(setCols)
          .where(eq(roles.name, roleName))
          .returning();
      }
      const doc: IRole | null = row ? toRoleDoc(row) : null;
      if (cache) {
        if (updates.name && updates.name !== roleName) {
          await Promise.all([
            cache.set(scopedCacheKey(roleName), null),
            cache.set(scopedCacheKey(updates.name), doc),
          ]);
        } else {
          await cache.set(scopedCacheKey(roleName), doc);
        }
      }
      return doc as IRole;
    } catch (error) {
      if (isUniqueViolation(error)) {
        const targetName = updates.name ?? roleName;
        throw new RoleConflictError(`Role "${targetName}" already exists`);
      }
      const updateError = new Error(
        `Failed to update role: ${(error as Error).message}`,
      ) as Error & {
        cause?: unknown;
      };
      updateError.cause = error;
      throw updateError;
    }
  }

  /**
   * Updates access permissions for a specific role and multiple permission types.
   */
  async function updateAccessPermissions(
    roleName: string,
    permissionsUpdate: Record<string, Record<string, boolean>>,
    roleData?: IRole,
  ): Promise<void> {
    const updates: Record<string, Record<string, boolean>> = {};
    for (const [permissionType, permissions] of Object.entries(permissionsUpdate)) {
      if (
        permissionsSchema.shape &&
        permissionsSchema.shape[permissionType as keyof typeof permissionsSchema.shape]
      ) {
        updates[permissionType] = removeNullishValues(permissions) as Record<string, boolean>;
      }
    }
    if (!Object.keys(updates).length) {
      return;
    }

    try {
      const role = roleData ?? (await getRoleByName(roleName));
      if (!role) {
        return;
      }

      const currentPermissions =
        ((role as unknown as Record<string, unknown>).permissions as Record<
          string,
          Record<string, boolean>
        >) || {};
      const updatedPermissions: Record<string, Record<string, boolean>> = { ...currentPermissions };
      let hasChanges = false;

      // Migrate legacy SHARED_GLOBAL → SHARE for PROMPTS and AGENTS.
      // SHARED_GLOBAL was removed in favour of SHARE in PR #11283. If the DB still has
      // SHARED_GLOBAL but not SHARE, inherit the value so sharing intent is preserved.
      const legacySharedGlobalTypes = ['PROMPTS', 'AGENTS'];
      for (const legacyPermType of legacySharedGlobalTypes) {
        const existingTypePerms = currentPermissions[legacyPermType];
        if (
          existingTypePerms &&
          'SHARED_GLOBAL' in existingTypePerms &&
          !('SHARE' in existingTypePerms) &&
          updates[legacyPermType] &&
          // Don't override an explicit SHARE value the caller already provided
          !('SHARE' in updates[legacyPermType])
        ) {
          const inheritedValue = existingTypePerms['SHARED_GLOBAL'];
          updates[legacyPermType]['SHARE'] = inheritedValue;
          logger.info(
            `Migrating '${roleName}' role ${legacyPermType}.SHARED_GLOBAL=${inheritedValue} → SHARE`,
          );
        }
      }

      for (const [permissionType, permissions] of Object.entries(updates)) {
        const currentTypePermissions = currentPermissions[permissionType] || {};
        updatedPermissions[permissionType] = { ...currentTypePermissions };

        for (const [permission, value] of Object.entries(permissions)) {
          if (currentTypePermissions[permission] !== value) {
            updatedPermissions[permissionType][permission] = value;
            hasChanges = true;
            logger.info(
              `Updating '${roleName}' role permission '${permissionType}' '${permission}' from ${currentTypePermissions[permission]} to: ${value}`,
            );
          }
        }
      }

      // Clean up orphaned SHARED_GLOBAL fields left in DB after the schema rename.
      // Since we write the full permissions object, deleting from updatedPermissions
      // is sufficient to remove the field.
      for (const legacyPermType of legacySharedGlobalTypes) {
        const existingTypePerms = currentPermissions[legacyPermType];
        if (existingTypePerms && 'SHARED_GLOBAL' in existingTypePerms) {
          if (!updates[legacyPermType]) {
            // permType wasn't in the update payload so the migration block above didn't run.
            // Create a writable copy and handle the SHARED_GLOBAL → SHARE inheritance here
            // to avoid removing SHARED_GLOBAL without writing SHARE (data loss).
            updatedPermissions[legacyPermType] = { ...existingTypePerms };
            if (!('SHARE' in existingTypePerms)) {
              updatedPermissions[legacyPermType]['SHARE'] = existingTypePerms['SHARED_GLOBAL'];
              logger.info(
                `Migrating '${roleName}' role ${legacyPermType}.SHARED_GLOBAL=${existingTypePerms['SHARED_GLOBAL']} → SHARE`,
              );
            }
          }
          delete updatedPermissions[legacyPermType]['SHARED_GLOBAL'];
          hasChanges = true;
          logger.info(
            `Removed legacy SHARED_GLOBAL field from '${roleName}' role ${legacyPermType} permissions`,
          );
        }
      }

      if (hasChanges) {
        await updateRoleByName(roleName, { permissions: updatedPermissions } as Partial<IRole>);
        logger.info(`Updated '${roleName}' role permissions`);
      } else {
        logger.info(`No changes needed for '${roleName}' role permissions`);
      }
    } catch (error) {
      logger.error(`Failed to update ${roleName} role permissions:`, error);
    }
  }

  /**
   * The pre-PG mongoose layout stored each permission type as a top-level document field; the PG
   * `roles` table keeps the whole permission bag in one JSONB column, so that layout cannot occur
   * and no row requires migration. Retained for API-surface parity.
   */
  async function migrateRoleSchema(roleName?: string): Promise<number> {
    const [row] = roleName
      ? await getDb().select({ value: count() }).from(roles).where(eq(roles.name, roleName))
      : await getDb().select({ value: count() }).from(roles);
    logger.info(`Migrating ${row.value} roles to new schema structure`);
    logger.info('Migration complete: 0 roles migrated');
    return 0;
  }

  /** Rejects names that match system roles. */
  async function createRoleByName(roleData: Partial<IRole>): Promise<IRole> {
    const { name } = roleData;
    if (!name || typeof name !== 'string' || !name.trim()) {
      throw new Error('Role name is required');
    }
    const trimmed = name.trim();
    if (isSystemRoleName(trimmed)) {
      throw new RoleConflictError(`Cannot create role with reserved system name: ${name}`);
    }
    const [row] = await getDb()
      .insert(roles)
      .values({
        name: trimmed,
        description: roleData.description,
        permissions: roleData.permissions,
        tenantId: getInsertTenantId(),
      })
      .onConflictDoNothing({ target: [roles.name, roles.tenantId] })
      .returning();
    if (!row) {
      throw new RoleConflictError(`Role "${trimmed}" already exists`);
    }
    const doc = toRoleDoc(row);
    try {
      const cache = deps.getCache?.(CacheKeys.ROLES);
      if (cache) {
        await cache.set(scopedCacheKey(doc.name), doc);
      }
    } catch (cacheError) {
      logger.error(`[createRoleByName] cache set failed for "${doc.name}":`, cacheError);
    }
    return doc;
  }

  /**
   * Guards against deleting system roles. Reassigns affected users back to USER.
   *
   * No existence pre-check is performed: for a nonexistent role the user reassignment is a harmless
   * no-op and the delete returns null. The two writes run in one transaction, so a partial failure
   * leaves neither applied; a retry is still safe.
   */
  async function deleteRoleByName(roleName: string): Promise<IRole | null> {
    if (isSystemRoleName(roleName)) {
      throw new Error(`Cannot delete system role: ${roleName}`);
    }
    const affectedUserIds = await findUserIdsByRole(roleName);
    const deleted = await withTransaction(async (tx) => {
      await tx.update(users).set({ role: SystemRoles.USER }).where(eq(users.role, roleName));
      const [row] = await tx.delete(roles).where(eq(roles.name, roleName)).returning();
      return row ? toRoleDoc(row) : null;
    });
    await invalidateAuthUserDocCache(affectedUserIds);
    try {
      const cache = deps.getCache?.(CacheKeys.ROLES);
      if (cache) {
        // Setting null evicts the stale document. getRoleByName treats falsy cached values as a
        // miss and falls through to the DB, so this does not provide negative caching.
        await cache.set(scopedCacheKey(roleName), null);
      }
    } catch (cacheError) {
      logger.error(`[deleteRoleByName] cache invalidation failed for "${roleName}":`, cacheError);
    }
    return deleted;
  }

  async function updateUsersByRole(oldRole: string, newRole: string): Promise<void> {
    const affectedUserIds = await findUserIdsByRole(oldRole);
    await getDb().update(users).set({ role: newRole }).where(eq(users.role, oldRole));
    await invalidateAuthUserDocCache(affectedUserIds);
  }

  async function findUserIdsByRole(roleName: string): Promise<string[]> {
    const rows = await getDb().select({ id: users.id }).from(users).where(eq(users.role, roleName));
    return rows.map((row) => row.id);
  }

  async function updateUsersRoleByIds(userIds: string[], newRole: string): Promise<void> {
    if (userIds.length === 0) {
      return;
    }
    await getDb().update(users).set({ role: newRole }).where(inArray(users.id, userIds));
    await invalidateAuthUserDocCache(userIds);
  }

  async function invalidateAuthUserDocCache(userIds: string[]): Promise<void> {
    if (!isAuthUserDocCacheEnabled() || userIds.length === 0) {
      return;
    }
    const cache = deps.getCache?.(CacheKeys.AUTH_USER_DOC);
    if (!cache?.get || !cache?.delete) {
      return;
    }
    try {
      const uniqueUserIds = [...new Set(userIds.map((userId) => userId.toString()))];
      await Promise.all(
        uniqueUserIds.map(async (userId) => {
          const indexKey = `${AUTH_USER_DOC_BY_ID_PREFIX}:${userId}`;
          const cachedKeys = await cache.get(indexKey);
          if (Array.isArray(cachedKeys)) {
            await Promise.all(
              cachedKeys.map((key) => (typeof key === 'string' ? cache.delete?.(key) : undefined)),
            );
          }
          await cache.delete?.(indexKey);
        }),
      );
    } catch (cacheError) {
      logger.error('[roleMethods] auth user doc cache invalidation failed:', cacheError);
    }
  }

  async function listUsersByRole(
    roleName: string,
    options?: { limit?: number; offset?: number },
  ): Promise<IUser[]> {
    const limit = options?.limit ?? 50;
    const offset = options?.offset ?? 0;
    const rows = await getDb()
      .select({ id: users.id, name: users.name, email: users.email, avatar: users.avatar })
      .from(users)
      .where(eq(users.role, roleName))
      .orderBy(asc(users.id))
      .limit(limit)
      .offset(offset);
    return rows.map((row) =>
      toLean<IUser>(
        stripNulls({ _id: row.id, name: row.name, email: row.email, avatar: row.avatar }),
      ),
    );
  }

  async function countUsersByRole(roleName: string): Promise<number> {
    const [row] = await getDb()
      .select({ value: count() })
      .from(users)
      .where(eq(users.role, roleName));
    return row.value;
  }

  return {
    listRoles,
    countRoles,
    initializeRoles,
    getRoleByName,
    findRolesByNames,
    updateRoleByName,
    updateAccessPermissions,
    migrateRoleSchema,
    createRoleByName,
    deleteRoleByName,
    updateUsersByRole,
    findUserIdsByRole,
    updateUsersRoleByIds,
    listUsersByRole,
    countUsersByRole,
  };
}

export type RoleMethods = ReturnType<typeof createRoleMethods>;
