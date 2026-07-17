import mongoose from 'mongoose';
import { eq } from 'drizzle-orm';
import {
  AUTH_USER_DOC_BY_ID_PREFIX,
  SystemRoles,
  Permissions,
  roleDefaults,
  PermissionTypes,
  CacheKeys,
} from 'librechat-data-provider';

import type { TestDb } from '~/testing';

import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { getDb, getInsertTenantId, setDbForTests } from '~/db';
import { tenantStorage } from '~/config/tenantContext';
import { createRoleMethods } from './role';
import { roles, users } from '~/db/schema';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const mockCache = {
  get: jest.fn(),
  set: jest.fn(),
  delete: jest.fn(),
};

const mockGetCache = jest.fn().mockReturnValue(mockCache);

type PermBag = Record<string, Record<string, boolean>>;

let t: TestDb;
let methods: ReturnType<typeof createRoleMethods>;

/** Inserts a `roles` row directly (the PG port of `new Role({...}).save()`). */
async function insertRole(
  name: string,
  permissions: PermBag = {},
  description?: string,
): Promise<void> {
  await getDb()
    .insert(roles)
    .values({ name, permissions, description, tenantId: getInsertTenantId() });
}

/** Reads a role's raw permissions bag (used to assert off-type legacy fields like SHARED_GLOBAL). */
async function readPermissions(name: string): Promise<PermBag | undefined> {
  const [row] = await getDb().select().from(roles).where(eq(roles.name, name)).limit(1);
  return row?.permissions as PermBag | undefined;
}

/** Inserts a real `users` row with the given role (FKs are enforced). */
async function insertUser(overrides: {
  name?: string;
  email: string;
  role: string;
  username?: string;
  password?: string;
}): Promise<string> {
  return seedUser(getDb(), overrides);
}

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
  methods = createRoleMethods(mongoose, { getCache: mockGetCache });
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
  mockGetCache.mockClear();
  mockGetCache.mockReturnValue(mockCache);
  mockCache.get.mockReset();
  mockCache.set.mockReset();
  mockCache.delete.mockReset();
  delete process.env.AUTH_USER_CACHE_MODE;
});

describe('findRolesByNames', () => {
  it('queries storage without reading or writing the role cache', async () => {
    await insertRole('STANDARD-USER');
    await insertRole('BASIC-USER');

    await expect(
      methods.findRolesByNames(['STANDARD-USER', 'BASIC-USER'], 'name'),
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'STANDARD-USER' }),
        expect.objectContaining({ name: 'BASIC-USER' }),
      ]),
    );
    expect(mockGetCache).not.toHaveBeenCalled();
    expect(mockCache.get).not.toHaveBeenCalled();
    expect(mockCache.set).not.toHaveBeenCalled();
  });

  it('matches role names case-insensitively without using pagination', async () => {
    for (let index = 0; index < 75; index += 1) {
      await insertRole(`ROLE-${index}`);
    }
    await insertRole('STANDARD-USER');

    await expect(methods.findRolesByNames(['standard-user'], 'name')).resolves.toEqual([
      expect.objectContaining({ name: 'STANDARD-USER' }),
    ]);
  });

  it('uses the active tenant context for matching role names', async () => {
    await tenantStorage.run({ tenantId: 'tenant-a' }, () => insertRole('TENANT-ROLE'));
    await tenantStorage.run({ tenantId: 'tenant-b' }, () => insertRole('TENANT-ROLE'));

    const tenantARoles = await tenantStorage.run({ tenantId: 'tenant-a' }, () =>
      methods.findRolesByNames(['TENANT-ROLE'], 'name tenantId'),
    );
    const tenantBRoles = await tenantStorage.run({ tenantId: 'tenant-b' }, () =>
      methods.findRolesByNames(['TENANT-ROLE'], 'name tenantId'),
    );

    expect(tenantARoles).toEqual([
      expect.objectContaining({ name: 'TENANT-ROLE', tenantId: 'tenant-a' }),
    ]);
    expect(tenantBRoles).toEqual([
      expect.objectContaining({ name: 'TENANT-ROLE', tenantId: 'tenant-b' }),
    ]);
  });

  it('matches only base roles when no tenant context is active', async () => {
    await insertRole('SCOPED-ROLE');
    await tenantStorage.run({ tenantId: 'tenant-a' }, () => insertRole('TENANT-ONLY-ROLE'));

    const baseMatches = await methods.findRolesByNames(['SCOPED-ROLE', 'TENANT-ONLY-ROLE'], 'name');

    expect(baseMatches).toEqual([expect.objectContaining({ name: 'SCOPED-ROLE' })]);
    expect(baseMatches).toHaveLength(1);
  });

  it('matches base roles without a tenant context even under strict isolation', async () => {
    await insertRole('STRICT-BASE-ROLE');
    process.env.TENANT_ISOLATION_STRICT = 'true';

    try {
      await expect(methods.findRolesByNames(['STRICT-BASE-ROLE'], 'name')).resolves.toEqual([
        expect.objectContaining({ name: 'STRICT-BASE-ROLE' }),
      ]);
    } finally {
      delete process.env.TENANT_ISOLATION_STRICT;
    }
  });
});

describe('updateAccessPermissions', () => {
  it('should update permissions when changes are needed', async () => {
    await insertRole(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { CREATE: true, USE: true, SHARE: false },
    });

    await methods.updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { CREATE: true, USE: true, SHARE: true },
    });

    const updatedRole = await methods.getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).toEqual({
      CREATE: true,
      USE: true,
      SHARE: true,
    });
  });

  it('should not update permissions when no changes are needed', async () => {
    await insertRole(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { CREATE: true, USE: true, SHARE: false },
    });

    await methods.updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { CREATE: true, USE: true, SHARE: false },
    });

    const updatedRole = await methods.getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).toEqual({
      CREATE: true,
      USE: true,
      SHARE: false,
    });
  });

  it('should handle non-existent roles', async () => {
    await methods.updateAccessPermissions('NON_EXISTENT_ROLE', {
      [PermissionTypes.PROMPTS]: { CREATE: true },
    });
    const [row] = await getDb()
      .select()
      .from(roles)
      .where(eq(roles.name, 'NON_EXISTENT_ROLE'))
      .limit(1);
    expect(row).toBeUndefined();
  });

  it('should update only specified permissions', async () => {
    await insertRole(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { CREATE: true, USE: true, SHARE: false },
    });

    await methods.updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { SHARE: true },
    });

    const updatedRole = await methods.getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).toEqual({
      CREATE: true,
      USE: true,
      SHARE: true,
    });
  });

  it('should handle partial updates', async () => {
    await insertRole(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { CREATE: true, USE: true, SHARE: false },
    });

    await methods.updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { USE: false },
    });

    const updatedRole = await methods.getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).toEqual({
      CREATE: true,
      USE: false,
      SHARE: false,
    });
  });

  it('should update multiple permission types at once', async () => {
    await insertRole(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { CREATE: true, USE: true, SHARE: false },
      [PermissionTypes.BOOKMARKS]: { USE: true },
    });

    await methods.updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { USE: false, SHARE: true },
      [PermissionTypes.BOOKMARKS]: { USE: false },
    });

    const updatedRole = await methods.getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).toEqual({
      CREATE: true,
      USE: false,
      SHARE: true,
    });
    expect(updatedRole.permissions[PermissionTypes.BOOKMARKS]).toEqual({ USE: false });
  });

  it('should handle updates for a single permission type', async () => {
    await insertRole(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { CREATE: true, USE: true, SHARE: false },
    });

    await methods.updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { USE: false, SHARE: true },
    });

    const updatedRole = await methods.getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).toEqual({
      CREATE: true,
      USE: false,
      SHARE: true,
    });
  });

  it('should update MULTI_CONVO permissions', async () => {
    await insertRole(SystemRoles.USER, {
      [PermissionTypes.MULTI_CONVO]: { USE: false },
    });

    await methods.updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.MULTI_CONVO]: { USE: true },
    });

    const updatedRole = await methods.getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.MULTI_CONVO]).toEqual({ USE: true });
  });

  it('should update MULTI_CONVO permissions along with other permission types', async () => {
    await insertRole(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { CREATE: true, USE: true, SHARE: false },
      [PermissionTypes.MULTI_CONVO]: { USE: false },
    });

    await methods.updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { SHARE: true },
      [PermissionTypes.MULTI_CONVO]: { USE: true },
    });

    const updatedRole = await methods.getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).toEqual({
      CREATE: true,
      USE: true,
      SHARE: true,
    });
    expect(updatedRole.permissions[PermissionTypes.MULTI_CONVO]).toEqual({ USE: true });
  });

  it('should inherit SHARED_GLOBAL value into SHARE when SHARE is absent from both DB and update', async () => {
    // Simulates the startup backfill path: caller sends SHARE_PUBLIC but not SHARE;
    // migration should inherit SHARED_GLOBAL to preserve the deployment's sharing intent.
    await insertRole(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { USE: true, CREATE: true, SHARED_GLOBAL: true },
      [PermissionTypes.AGENTS]: { USE: true, CREATE: true, SHARED_GLOBAL: false },
    });

    await methods.updateAccessPermissions(SystemRoles.USER, {
      // No explicit SHARE — migration should inherit from SHARED_GLOBAL
      [PermissionTypes.PROMPTS]: { SHARE_PUBLIC: false },
      [PermissionTypes.AGENTS]: { SHARE_PUBLIC: false },
    });

    const updatedRole = await methods.getRoleByName(SystemRoles.USER);

    expect(updatedRole.permissions[PermissionTypes.PROMPTS]!.SHARE).toBe(true);
    expect(updatedRole.permissions[PermissionTypes.AGENTS]!.SHARE).toBe(false);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).not.toHaveProperty('SHARED_GLOBAL');
    expect(updatedRole.permissions[PermissionTypes.AGENTS]).not.toHaveProperty('SHARED_GLOBAL');
  });

  it('should respect explicit SHARE in update payload and not override it with SHARED_GLOBAL', async () => {
    await insertRole(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { USE: true, SHARED_GLOBAL: true },
    });

    await methods.updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { SHARE: false },
    });

    const updatedRole = await methods.getRoleByName(SystemRoles.USER);

    expect(updatedRole.permissions[PermissionTypes.PROMPTS]!.SHARE).toBe(false);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).not.toHaveProperty('SHARED_GLOBAL');
  });

  it('should migrate SHARED_GLOBAL to SHARE even when the permType is not in the update payload', async () => {
    await insertRole(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { USE: true, SHARED_GLOBAL: true },
      [PermissionTypes.MULTI_CONVO]: { USE: false },
    });

    await methods.updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.MULTI_CONVO]: { USE: true },
    });

    const updatedRole = await methods.getRoleByName(SystemRoles.USER);

    expect(updatedRole.permissions[PermissionTypes.PROMPTS]!.SHARE).toBe(true);
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).not.toHaveProperty('SHARED_GLOBAL');
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]!.USE).toBe(true);
    expect(updatedRole.permissions[PermissionTypes.MULTI_CONVO]!.USE).toBe(true);
  });

  it('should remove orphaned SHARED_GLOBAL when SHARE already exists and permType is not in update', async () => {
    await insertRole(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]: { USE: true, SHARE: true, SHARED_GLOBAL: true },
      [PermissionTypes.MULTI_CONVO]: { USE: false },
    });

    await methods.updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.MULTI_CONVO]: { USE: true },
    });

    const updatedRole = await methods.getRoleByName(SystemRoles.USER);

    expect(updatedRole.permissions[PermissionTypes.PROMPTS]).not.toHaveProperty('SHARED_GLOBAL');
    expect(updatedRole.permissions[PermissionTypes.PROMPTS]!.SHARE).toBe(true);
    expect(updatedRole.permissions[PermissionTypes.MULTI_CONVO]!.USE).toBe(true);
  });

  it('should not update MULTI_CONVO permissions when no changes are needed', async () => {
    await insertRole(SystemRoles.USER, {
      [PermissionTypes.MULTI_CONVO]: { USE: true },
    });

    await methods.updateAccessPermissions(SystemRoles.USER, {
      [PermissionTypes.MULTI_CONVO]: { USE: true },
    });

    const updatedRole = await methods.getRoleByName(SystemRoles.USER);
    expect(updatedRole.permissions[PermissionTypes.MULTI_CONVO]).toEqual({ USE: true });
  });
});

describe('initializeRoles', () => {
  it('should create default roles if they do not exist', async () => {
    await methods.initializeRoles();

    const adminRole = await methods.getRoleByName(SystemRoles.ADMIN);
    const userRole = await methods.getRoleByName(SystemRoles.USER);

    expect(adminRole).toBeTruthy();
    expect(userRole).toBeTruthy();

    Object.values(PermissionTypes).forEach((permType) => {
      expect(adminRole.permissions[permType]).toBeDefined();
      expect(userRole.permissions[permType]).toBeDefined();
    });

    expect(adminRole.permissions[PermissionTypes.PROMPTS]?.SHARE).toBe(true);
    expect(adminRole.permissions[PermissionTypes.BOOKMARKS]?.USE).toBe(true);
    expect(adminRole.permissions[PermissionTypes.AGENTS]?.CREATE).toBe(true);
  });

  it('should not modify existing permissions for existing roles', async () => {
    const customUserRole = {
      [PermissionTypes.PROMPTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.BOOKMARKS]: { [Permissions.USE]: false },
    };

    await insertRole(SystemRoles.USER, customUserRole);
    await methods.initializeRoles();

    const userRole = await methods.getRoleByName(SystemRoles.USER);
    expect(userRole.permissions[PermissionTypes.PROMPTS]).toEqual(
      customUserRole[PermissionTypes.PROMPTS],
    );
    expect(userRole.permissions[PermissionTypes.BOOKMARKS]).toEqual(
      customUserRole[PermissionTypes.BOOKMARKS],
    );
    expect(userRole.permissions[PermissionTypes.AGENTS]).toBeDefined();
  });

  it('should add new permission types to existing roles', async () => {
    await insertRole(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.PROMPTS],
      [PermissionTypes.BOOKMARKS]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.BOOKMARKS],
    } as PermBag);
    await methods.initializeRoles();

    const userRole = await methods.getRoleByName(SystemRoles.USER);
    expect(userRole.permissions[PermissionTypes.AGENTS]).toBeDefined();
    expect(userRole.permissions[PermissionTypes.AGENTS]?.CREATE).toBeDefined();
    expect(userRole.permissions[PermissionTypes.AGENTS]?.USE).toBeDefined();
    expect(userRole.permissions[PermissionTypes.AGENTS]?.SHARE).toBeDefined();
  });

  it('should handle multiple runs without duplicating or modifying data', async () => {
    await methods.initializeRoles();
    await methods.initializeRoles();

    const adminRoles = await getDb().select().from(roles).where(eq(roles.name, SystemRoles.ADMIN));
    const userRoles = await getDb().select().from(roles).where(eq(roles.name, SystemRoles.USER));

    expect(adminRoles).toHaveLength(1);
    expect(userRoles).toHaveLength(1);

    const adminPerms = adminRoles[0].permissions as PermBag;
    const userPerms = userRoles[0].permissions as PermBag;
    Object.values(PermissionTypes).forEach((permType) => {
      expect(adminPerms[permType]).toBeDefined();
      expect(userPerms[permType]).toBeDefined();
    });
  });

  it('should update roles with missing permission types from roleDefaults', async () => {
    const partialAdminRole = {
      [PermissionTypes.PROMPTS]: {
        [Permissions.USE]: false,
        [Permissions.CREATE]: false,
        [Permissions.SHARE]: false,
        [Permissions.SHARE_PUBLIC]: false,
      },
      [PermissionTypes.BOOKMARKS]:
        roleDefaults[SystemRoles.ADMIN].permissions[PermissionTypes.BOOKMARKS],
    };

    await insertRole(SystemRoles.ADMIN, partialAdminRole as PermBag);
    await methods.initializeRoles();

    const adminRole = await methods.getRoleByName(SystemRoles.ADMIN);
    expect(adminRole.permissions[PermissionTypes.PROMPTS]).toEqual(
      partialAdminRole[PermissionTypes.PROMPTS],
    );
    expect(adminRole.permissions[PermissionTypes.AGENTS]).toBeDefined();
    expect(adminRole.permissions[PermissionTypes.AGENTS]?.CREATE).toBeDefined();
    expect(adminRole.permissions[PermissionTypes.AGENTS]?.USE).toBeDefined();
    expect(adminRole.permissions[PermissionTypes.AGENTS]?.SHARE).toBeDefined();
  });

  it('should include MULTI_CONVO permissions when creating default roles', async () => {
    await methods.initializeRoles();

    const adminRole = await methods.getRoleByName(SystemRoles.ADMIN);
    const userRole = await methods.getRoleByName(SystemRoles.USER);

    expect(adminRole.permissions[PermissionTypes.MULTI_CONVO]).toBeDefined();
    expect(userRole.permissions[PermissionTypes.MULTI_CONVO]).toBeDefined();
    expect(adminRole.permissions[PermissionTypes.MULTI_CONVO]?.USE).toBe(
      roleDefaults[SystemRoles.ADMIN].permissions[PermissionTypes.MULTI_CONVO].USE,
    );
    expect(userRole.permissions[PermissionTypes.MULTI_CONVO]?.USE).toBe(
      roleDefaults[SystemRoles.USER].permissions[PermissionTypes.MULTI_CONVO].USE,
    );
  });

  it('should add MULTI_CONVO permissions to existing roles without them', async () => {
    await insertRole(SystemRoles.USER, {
      [PermissionTypes.PROMPTS]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.PROMPTS],
      [PermissionTypes.BOOKMARKS]:
        roleDefaults[SystemRoles.USER].permissions[PermissionTypes.BOOKMARKS],
    } as PermBag);
    await methods.initializeRoles();

    const userRole = await methods.getRoleByName(SystemRoles.USER);
    expect(userRole.permissions[PermissionTypes.MULTI_CONVO]).toBeDefined();
    expect(userRole.permissions[PermissionTypes.MULTI_CONVO]?.USE).toBeDefined();
  });
});

describe('initializeRoles - SHARE permission preservation', () => {
  it('preserves a fully-populated USER AGENTS block (SHARE stays true)', async () => {
    await insertRole(SystemRoles.USER, {
      [PermissionTypes.AGENTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: false,
      },
    });

    await methods.initializeRoles();

    const userRole = await methods.getRoleByName(SystemRoles.USER);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.SHARE).toBe(true);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.SHARE_PUBLIC).toBe(false);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.USE).toBe(true);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.CREATE).toBe(true);
  });

  it('fills missing fields without clobbering a present SHARE:true on USER AGENTS', async () => {
    await insertRole(SystemRoles.USER, {
      [PermissionTypes.AGENTS]: { [Permissions.SHARE]: true },
    });

    await methods.initializeRoles();

    const userRole = await methods.getRoleByName(SystemRoles.USER);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.SHARE).toBe(true);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.USE).toBe(true);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.CREATE).toBe(true);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.SHARE_PUBLIC).toBe(false);
  });

  it('leaves an all-true ADMIN AGENTS block unchanged', async () => {
    await insertRole(SystemRoles.ADMIN, {
      [PermissionTypes.AGENTS]: {
        [Permissions.USE]: true,
        [Permissions.CREATE]: true,
        [Permissions.SHARE]: true,
        [Permissions.SHARE_PUBLIC]: true,
      },
    });

    await methods.initializeRoles();

    const adminRole = await methods.getRoleByName(SystemRoles.ADMIN);
    expect(adminRole.permissions[PermissionTypes.AGENTS]).toEqual({
      USE: true,
      CREATE: true,
      SHARE: true,
      SHARE_PUBLIC: true,
    });
  });

  it('documents that hardening alone does not rescue a stripped (empty) block', async () => {
    // An empty block carries no SHARED_GLOBAL to migrate, so the per-field merge fills USER defaults (SHARE:false).
    await insertRole(SystemRoles.USER, { [PermissionTypes.AGENTS]: {} });

    await methods.initializeRoles();

    const userRole = await methods.getRoleByName(SystemRoles.USER);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.SHARE).toBe(false);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.USE).toBe(true);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.CREATE).toBe(true);
    expect(userRole.permissions[PermissionTypes.AGENTS]?.SHARE_PUBLIC).toBe(false);
  });

  it('migrates AGENTS.SHARED_GLOBAL:true to SHARE:true and removes SHARED_GLOBAL', async () => {
    await insertRole(SystemRoles.USER, { AGENTS: { SHARED_GLOBAL: true } });

    await methods.initializeRoles();

    const perms = await readPermissions(SystemRoles.USER);
    expect(perms?.AGENTS.SHARE).toBe(true);
    expect(perms?.AGENTS.SHARED_GLOBAL).toBeUndefined();
    expect(perms?.AGENTS.SHARE_PUBLIC).toBe(false);
  });

  it('migrates AGENTS.SHARED_GLOBAL:false to SHARE:false and removes SHARED_GLOBAL', async () => {
    await insertRole(SystemRoles.USER, { AGENTS: { SHARED_GLOBAL: false } });

    await methods.initializeRoles();

    const perms = await readPermissions(SystemRoles.USER);
    expect(perms?.AGENTS.SHARE).toBe(false);
    expect(perms?.AGENTS.SHARED_GLOBAL).toBeUndefined();
  });

  it('preserves an existing SHARE:false when SHARED_GLOBAL:true is also present', async () => {
    await insertRole(SystemRoles.USER, { AGENTS: { SHARE: false, SHARED_GLOBAL: true } });

    await methods.initializeRoles();

    const perms = await readPermissions(SystemRoles.USER);
    expect(perms?.AGENTS.SHARE).toBe(false);
    expect(perms?.AGENTS.SHARED_GLOBAL).toBeUndefined();
  });

  it('migrates PROMPTS.SHARED_GLOBAL:true to PROMPTS.SHARE:true', async () => {
    await insertRole(SystemRoles.USER, { PROMPTS: { SHARED_GLOBAL: true } });

    await methods.initializeRoles();

    const perms = await readPermissions(SystemRoles.USER);
    expect(perms?.PROMPTS.SHARE).toBe(true);
    expect(perms?.PROMPTS.SHARED_GLOBAL).toBeUndefined();
  });

  it('is a no-op on a clean DB with no legacy SHARED_GLOBAL', async () => {
    await methods.initializeRoles();

    const userPerms = await readPermissions(SystemRoles.USER);
    const adminPerms = await readPermissions(SystemRoles.ADMIN);
    expect('SHARED_GLOBAL' in (userPerms?.AGENTS ?? {})).toBe(false);
    expect('SHARED_GLOBAL' in (userPerms?.PROMPTS ?? {})).toBe(false);
    expect('SHARED_GLOBAL' in (adminPerms?.AGENTS ?? {})).toBe(false);
    expect('SHARED_GLOBAL' in (adminPerms?.PROMPTS ?? {})).toBe(false);
  });

  it('keeps the migrated SHARE:true across a second initializeRoles run', async () => {
    await insertRole(SystemRoles.USER, { AGENTS: { SHARED_GLOBAL: true } });

    await methods.initializeRoles();
    await methods.initializeRoles();

    const perms = await readPermissions(SystemRoles.USER);
    expect(perms?.AGENTS.SHARE).toBe(true);
    expect(perms?.AGENTS.SHARED_GLOBAL).toBeUndefined();
  });
});

describe('createRoleByName', () => {
  it('creates a custom role and caches it', async () => {
    const role = await methods.createRoleByName({ name: 'editor', description: 'Can edit' });

    expect(role.name).toBe('editor');
    expect(role.description).toBe('Can edit');
    expect(mockCache.set).toHaveBeenCalledWith(
      'editor',
      expect.objectContaining({ name: 'editor' }),
    );

    const [persisted] = await getDb().select().from(roles).where(eq(roles.name, 'editor')).limit(1);
    expect(persisted).toBeTruthy();
  });

  it('trims whitespace from role name', async () => {
    const role = await methods.createRoleByName({ name: '  editor  ' });

    expect(role.name).toBe('editor');
  });

  it('throws when name is empty', async () => {
    await expect(methods.createRoleByName({ name: '' })).rejects.toThrow('Role name is required');
  });

  it('throws when name is whitespace-only', async () => {
    await expect(methods.createRoleByName({ name: '   ' })).rejects.toThrow(
      'Role name is required',
    );
  });

  it('throws when name is undefined', async () => {
    await expect(methods.createRoleByName({})).rejects.toThrow('Role name is required');
  });

  it('throws for reserved system role names', async () => {
    await expect(methods.createRoleByName({ name: SystemRoles.ADMIN })).rejects.toThrow(
      /reserved system name/,
    );
    await expect(methods.createRoleByName({ name: SystemRoles.USER })).rejects.toThrow(
      /reserved system name/,
    );
  });

  it('throws RoleConflictError when a role with the same name already exists', async () => {
    await methods.createRoleByName({ name: 'editor' });

    await expect(methods.createRoleByName({ name: 'editor' })).rejects.toThrow(/already exists/);
  });
});

describe('deleteRoleByName', () => {
  it('deletes a custom role and reassigns users to USER', async () => {
    await methods.createRoleByName({ name: 'editor' });
    await insertUser({ name: 'Alice', email: 'alice@test.com', role: 'editor', username: 'alice' });
    await insertUser({ name: 'Bob', email: 'bob@test.com', role: 'editor', username: 'bob' });
    await insertUser({
      name: 'Carol',
      email: 'carol@test.com',
      role: SystemRoles.USER,
      username: 'carol',
    });

    const deleted = await methods.deleteRoleByName('editor');

    expect(deleted).toBeTruthy();
    expect(deleted!.name).toBe('editor');

    const rows = await getDb().select({ role: users.role, email: users.email }).from(users);
    const byEmail = Object.fromEntries(rows.map((r) => [r.email, r.role]));
    expect(byEmail['alice@test.com']).toBe(SystemRoles.USER);
    expect(byEmail['bob@test.com']).toBe(SystemRoles.USER);
    expect(byEmail['carol@test.com']).toBe(SystemRoles.USER);
  });

  it('returns null when role does not exist', async () => {
    const result = await methods.deleteRoleByName('nonexistent');
    expect(result).toBeNull();
  });

  it('throws for system roles', async () => {
    await expect(methods.deleteRoleByName(SystemRoles.ADMIN)).rejects.toThrow(
      /Cannot delete system role/,
    );
    await expect(methods.deleteRoleByName(SystemRoles.USER)).rejects.toThrow(
      /Cannot delete system role/,
    );
  });

  it('sets cache entry to null after deletion', async () => {
    await methods.createRoleByName({ name: 'editor' });
    mockCache.set.mockClear();

    await methods.deleteRoleByName('editor');

    expect(mockCache.set).toHaveBeenCalledWith('editor', null);
  });

  it('returns null and invalidates cache when role does not exist', async () => {
    mockCache.set.mockClear();

    const result = await methods.deleteRoleByName('nonexistent');

    expect(result).toBeNull();
    expect(mockCache.set).toHaveBeenCalledWith('nonexistent', null);
  });

  it('invalidates cached auth user documents for reassigned users', async () => {
    process.env.AUTH_USER_CACHE_MODE = 'on';
    await methods.createRoleByName({ name: 'editor' });
    const aliceId = await insertUser({
      name: 'Alice',
      email: 'alice@test.com',
      role: 'editor',
      username: 'alice',
    });
    const bobId = await insertUser({
      name: 'Bob',
      email: 'bob@test.com',
      role: 'editor',
      username: 'bob',
    });
    mockCache.get.mockImplementation((key: string) => {
      if (key === `${AUTH_USER_DOC_BY_ID_PREFIX}:${aliceId}`) {
        return Promise.resolve(['auth-cache-alice']);
      }
      if (key === `${AUTH_USER_DOC_BY_ID_PREFIX}:${bobId}`) {
        return Promise.resolve(['auth-cache-bob']);
      }
      return Promise.resolve(undefined);
    });

    await methods.deleteRoleByName('editor');

    expect(mockGetCache).toHaveBeenCalledWith(CacheKeys.AUTH_USER_DOC);
    expect(mockCache.delete).toHaveBeenCalledWith('auth-cache-alice');
    expect(mockCache.delete).toHaveBeenCalledWith(`${AUTH_USER_DOC_BY_ID_PREFIX}:${aliceId}`);
    expect(mockCache.delete).toHaveBeenCalledWith('auth-cache-bob');
    expect(mockCache.delete).toHaveBeenCalledWith(`${AUTH_USER_DOC_BY_ID_PREFIX}:${bobId}`);
  });
});

describe('updateRoleByName - cache on rename', () => {
  it('invalidates old key and populates new key on rename', async () => {
    await methods.createRoleByName({ name: 'editor', description: 'Can edit' });
    mockCache.set.mockClear();

    const updated = await methods.updateRoleByName('editor', { name: 'senior-editor' });

    expect(updated.name).toBe('senior-editor');
    expect(mockCache.set).toHaveBeenCalledWith('editor', null);
    expect(mockCache.set).toHaveBeenCalledWith(
      'senior-editor',
      expect.objectContaining({ name: 'senior-editor' }),
    );
  });

  it('writes same key when name unchanged', async () => {
    await methods.createRoleByName({ name: 'editor' });
    mockCache.set.mockClear();

    await methods.updateRoleByName('editor', { description: 'Updated desc' });

    expect(mockCache.set).toHaveBeenCalledWith(
      'editor',
      expect.objectContaining({ name: 'editor', description: 'Updated desc' }),
    );
    expect(mockCache.set).toHaveBeenCalledTimes(1);
  });
});

describe('listUsersByRole', () => {
  it('returns users matching the role', async () => {
    await insertUser({ name: 'Alice', email: 'alice@test.com', role: 'editor', username: 'alice' });
    await insertUser({ name: 'Bob', email: 'bob@test.com', role: 'editor', username: 'bob' });
    await insertUser({
      name: 'Carol',
      email: 'carol@test.com',
      role: SystemRoles.USER,
      username: 'carol',
    });

    const list = await methods.listUsersByRole('editor');

    expect(list).toHaveLength(2);
    const names = list.map((u) => u.name).sort();
    expect(names).toEqual(['Alice', 'Bob']);
  });

  it('returns empty array when no users have the role', async () => {
    const list = await methods.listUsersByRole('nonexistent');
    expect(list).toEqual([]);
  });

  it('respects limit and offset for pagination', async () => {
    for (const letter of ['a', 'b', 'c', 'd', 'e']) {
      await insertUser({
        name: letter,
        email: `${letter}@test.com`,
        role: 'editor',
        username: letter,
      });
    }

    const page1 = await methods.listUsersByRole('editor', { limit: 2, offset: 0 });
    const page2 = await methods.listUsersByRole('editor', { limit: 2, offset: 2 });
    const page3 = await methods.listUsersByRole('editor', { limit: 2, offset: 4 });

    expect(page1).toHaveLength(2);
    expect(page2).toHaveLength(2);
    expect(page3).toHaveLength(1);

    const allIds = [...page1, ...page2, ...page3].map((u) => u._id!.toString());
    expect(new Set(allIds).size).toBe(5);
  });

  it('selects only expected fields', async () => {
    await insertUser({
      name: 'Alice',
      email: 'alice@test.com',
      role: 'editor',
      username: 'alice',
      password: 'secret123',
    });

    const list = await methods.listUsersByRole('editor');

    expect(list).toHaveLength(1);
    expect(list[0].name).toBe('Alice');
    expect(list[0].email).toBe('alice@test.com');
    expect(list[0]._id).toBeDefined();
    expect('password' in list[0]).toBe(false);
    expect('username' in list[0]).toBe(false);
  });
});

describe('updateUsersByRole', () => {
  it('migrates all users from one role to another', async () => {
    await insertUser({ name: 'Alice', email: 'alice@test.com', role: 'editor', username: 'alice' });
    await insertUser({ name: 'Bob', email: 'bob@test.com', role: 'editor', username: 'bob' });
    await insertUser({
      name: 'Carol',
      email: 'carol@test.com',
      role: SystemRoles.USER,
      username: 'carol',
    });

    await methods.updateUsersByRole('editor', 'senior-editor');

    const rows = await getDb().select({ role: users.role, email: users.email }).from(users);
    const byEmail = Object.fromEntries(rows.map((r) => [r.email, r.role]));
    expect(byEmail['alice@test.com']).toBe('senior-editor');
    expect(byEmail['bob@test.com']).toBe('senior-editor');
    expect(byEmail['carol@test.com']).toBe(SystemRoles.USER);
  });

  it('is a no-op when no users have the source role', async () => {
    await insertUser({
      name: 'Alice',
      email: 'alice@test.com',
      role: SystemRoles.USER,
      username: 'alice',
    });

    await methods.updateUsersByRole('nonexistent', 'new-role');

    const [row] = await getDb()
      .select({ role: users.role })
      .from(users)
      .where(eq(users.email, 'alice@test.com'))
      .limit(1);
    expect(row.role).toBe(SystemRoles.USER);
  });

  it('invalidates cached auth user documents for migrated users', async () => {
    process.env.AUTH_USER_CACHE_MODE = 'on';
    const aliceId = await insertUser({
      name: 'Alice',
      email: 'alice@test.com',
      role: 'editor',
      username: 'alice',
    });
    const bobId = await insertUser({
      name: 'Bob',
      email: 'bob@test.com',
      role: 'editor',
      username: 'bob',
    });
    mockCache.get.mockImplementation((key: string) => {
      if (key === `${AUTH_USER_DOC_BY_ID_PREFIX}:${aliceId}`) {
        return Promise.resolve(['auth-cache-alice']);
      }
      if (key === `${AUTH_USER_DOC_BY_ID_PREFIX}:${bobId}`) {
        return Promise.resolve(['auth-cache-bob']);
      }
      return Promise.resolve(undefined);
    });

    await methods.updateUsersByRole('editor', 'senior-editor');

    expect(mockGetCache).toHaveBeenCalledWith(CacheKeys.AUTH_USER_DOC);
    expect(mockCache.delete).toHaveBeenCalledWith('auth-cache-alice');
    expect(mockCache.delete).toHaveBeenCalledWith(`${AUTH_USER_DOC_BY_ID_PREFIX}:${aliceId}`);
    expect(mockCache.delete).toHaveBeenCalledWith('auth-cache-bob');
    expect(mockCache.delete).toHaveBeenCalledWith(`${AUTH_USER_DOC_BY_ID_PREFIX}:${bobId}`);
  });
});

describe('updateUsersRoleByIds', () => {
  it('invalidates cached auth user documents for explicitly reassigned users', async () => {
    process.env.AUTH_USER_CACHE_MODE = 'on';
    const aliceId = await insertUser({
      name: 'Alice',
      email: 'alice@test.com',
      role: 'editor',
      username: 'alice',
    });
    const bobId = await insertUser({
      name: 'Bob',
      email: 'bob@test.com',
      role: 'viewer',
      username: 'bob',
    });
    mockCache.get.mockImplementation((key: string) => {
      if (key === `${AUTH_USER_DOC_BY_ID_PREFIX}:${aliceId}`) {
        return Promise.resolve(['auth-cache-alice']);
      }
      if (key === `${AUTH_USER_DOC_BY_ID_PREFIX}:${bobId}`) {
        return Promise.resolve(['auth-cache-bob']);
      }
      return Promise.resolve(undefined);
    });

    await methods.updateUsersRoleByIds([aliceId, bobId], 'admin-lite');

    const rows = await getDb().select({ role: users.role }).from(users);
    expect(rows.map((r) => r.role).sort()).toEqual(['admin-lite', 'admin-lite']);
    expect(mockGetCache).toHaveBeenCalledWith(CacheKeys.AUTH_USER_DOC);
    expect(mockCache.delete).toHaveBeenCalledWith('auth-cache-alice');
    expect(mockCache.delete).toHaveBeenCalledWith(`${AUTH_USER_DOC_BY_ID_PREFIX}:${aliceId}`);
    expect(mockCache.delete).toHaveBeenCalledWith('auth-cache-bob');
    expect(mockCache.delete).toHaveBeenCalledWith(`${AUTH_USER_DOC_BY_ID_PREFIX}:${bobId}`);
  });
});

describe('countUsersByRole', () => {
  it('returns the count of users with the given role', async () => {
    await insertUser({ name: 'Alice', email: 'alice@test.com', role: 'editor', username: 'alice' });
    await insertUser({ name: 'Bob', email: 'bob@test.com', role: 'editor', username: 'bob' });
    await insertUser({
      name: 'Carol',
      email: 'carol@test.com',
      role: SystemRoles.USER,
      username: 'carol',
    });

    expect(await methods.countUsersByRole('editor')).toBe(2);
    expect(await methods.countUsersByRole(SystemRoles.USER)).toBe(1);
  });

  it('returns 0 when no users have the role', async () => {
    expect(await methods.countUsersByRole('nonexistent')).toBe(0);
  });
});

describe('listRoles', () => {
  it('returns roles sorted alphabetically by name', async () => {
    await insertRole('zebra');
    await insertRole('alpha');
    await insertRole('middle');

    const list = await methods.listRoles();

    expect(list.map((r) => r.name)).toEqual(['alpha', 'middle', 'zebra']);
  });

  it('respects limit and offset for pagination', async () => {
    for (const name of ['a-role', 'b-role', 'c-role', 'd-role', 'e-role']) {
      await insertRole(name);
    }

    const page1 = await methods.listRoles({ limit: 2, offset: 0 });
    const page2 = await methods.listRoles({ limit: 2, offset: 2 });
    const page3 = await methods.listRoles({ limit: 2, offset: 4 });

    expect(page1).toHaveLength(2);
    expect(page1.map((r) => r.name)).toEqual(['a-role', 'b-role']);
    expect(page2).toHaveLength(2);
    expect(page2.map((r) => r.name)).toEqual(['c-role', 'd-role']);
    expect(page3).toHaveLength(1);
    expect(page3.map((r) => r.name)).toEqual(['e-role']);
  });

  it('defaults to limit 50 and offset 0', async () => {
    await insertRole('only-role');

    const list = await methods.listRoles();

    expect(list).toHaveLength(1);
    expect(list[0].name).toBe('only-role');
  });

  it('returns only name and description fields', async () => {
    await insertRole('editor', { PROMPTS: { USE: true } }, 'Can edit');

    const list = await methods.listRoles();

    expect(list).toHaveLength(1);
    expect(list[0].name).toBe('editor');
    expect(list[0].description).toBe('Can edit');
    expect(list[0]._id).toBeDefined();
    expect('permissions' in list[0]).toBe(false);
  });

  it('returns empty array when no roles exist', async () => {
    const list = await methods.listRoles();
    expect(list).toEqual([]);
  });

  it('reads back the empty-string default description when none was provided', async () => {
    // `description` is NOT NULL DEFAULT '' in Postgres, so an unspecified description is '' (never absent).
    await insertRole('legacy');

    const list = await methods.listRoles();

    expect(list).toHaveLength(1);
    expect(list[0].name).toBe('legacy');
    expect(list[0].description).toBe('');
  });
});

describe('countRoles', () => {
  it('returns the total number of roles', async () => {
    await insertRole('a');
    await insertRole('b');
    await insertRole('c');

    expect(await methods.countRoles()).toBe(3);
  });

  it('returns 0 when no roles exist', async () => {
    expect(await methods.countRoles()).toBe(0);
  });
});
