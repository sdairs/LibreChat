const { v7: uuidv7 } = require('uuid');
const { RoleBits, setDbForTests } = require('@librechat/data-schemas');
const { createTestDb, seedUser, truncateAllTables } = require('@librechat/data-schemas/testing');
const {
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  PrincipalModel,
} = require('librechat-data-provider');

// Mock GraphApiService to prevent config loading issues and outbound Graph API calls.
jest.mock('~/server/services/GraphApiService', () => ({
  entraIdPrincipalFeatureEnabled: jest.fn().mockReturnValue(false),
  getUserOwnedEntraGroups: jest.fn().mockResolvedValue([]),
  getUserEntraGroups: jest.fn().mockResolvedValue([]),
  getEntraGroupDetailsBatch: jest.fn().mockResolvedValue([]),
  getGroupMembers: jest.fn().mockResolvedValue([]),
  getGroupOwners: jest.fn().mockResolvedValue([]),
}));

// Keep every DAL method real (PG-backed); only `getUserPrincipals` is a jest fn the specs drive.
jest.mock('~/models', () => {
  const actual = jest.requireActual('~/models');
  return { ...actual, getUserPrincipals: jest.fn() };
});

const db = require('~/models');
const { getUserPrincipals } = db;
const {
  bulkUpdateResourcePermissions,
  syncUserEntraGroupMemberships,
  getEffectivePermissions,
  findAccessibleResources,
  getResourcePermissionsMap,
  getAvailableRoles,
  grantPermission,
  checkPermission,
  ensurePrincipalExists,
  ensureGroupPrincipalExists,
} = require('./PermissionService');

const newId = () => uuidv7();

let t;
/** A real (FK-satisfying) user for the `granted_by` reference on every grant. */
let grantedById;

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
  await db.seedDefaultRoles();
  grantedById = await seedUser(t.db);
  getUserPrincipals.mockReset();
});

/** PG port of `AclEntry.find({ resourceType, resourceId })`. */
const entriesFor = (resourceType, resourceId) => db.findEntriesByResource(resourceType, resourceId);

const findEntry = async (resourceType, resourceId, principalType, principalId) => {
  const entries = await entriesFor(resourceType, resourceId);
  return entries.find(
    (e) =>
      e.principalType === principalType &&
      (principalId == null || String(e.principalId) === String(principalId)),
  );
};

/** Asserts an entry carries the role identified by `accessRoleId` (PG port of `.populate('roleId')`). */
const expectEntryRole = async (entry, accessRoleId) => {
  const role = await db.findRoleByIdentifier(accessRoleId);
  expect(String(entry.roleId)).toBe(String(role._id));
};

describe('PermissionService', () => {
  const userId = newId();
  const groupId = newId();
  const resourceId = newId();
  const roleResourceId = newId();

  describe('grantPermission', () => {
    test('should grant permission to a user with a role', async () => {
      const entry = await grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.AGENT,
        resourceId,
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        grantedBy: grantedById,
      });

      expect(entry).toBeDefined();
      expect(entry.principalType).toBe(PrincipalType.USER);
      expect(entry.principalId.toString()).toBe(userId);
      expect(entry.principalModel).toBe(PrincipalModel.USER);
      expect(entry.resourceType).toBe(ResourceType.AGENT);
      expect(entry.resourceId.toString()).toBe(resourceId);

      const role = await db.findRoleByIdentifier(AccessRoleIds.AGENT_VIEWER);
      expect(entry.permBits).toBe(role.permBits);
      expect(entry.roleId.toString()).toBe(role._id.toString());
      expect(entry.grantedBy.toString()).toBe(grantedById);
      expect(entry.grantedAt).toBeInstanceOf(Date);
    });

    test('should grant permission to a group with a role', async () => {
      const entry = await grantPermission({
        principalType: PrincipalType.GROUP,
        principalId: groupId,
        resourceType: ResourceType.AGENT,
        resourceId,
        accessRoleId: AccessRoleIds.AGENT_EDITOR,
        grantedBy: grantedById,
      });

      expect(entry).toBeDefined();
      expect(entry.principalType).toBe(PrincipalType.GROUP);
      expect(entry.principalId.toString()).toBe(groupId);
      expect(entry.principalModel).toBe(PrincipalModel.GROUP);

      const role = await db.findRoleByIdentifier(AccessRoleIds.AGENT_EDITOR);
      expect(entry.permBits).toBe(role.permBits);
      expect(entry.roleId.toString()).toBe(role._id.toString());
    });

    test('should grant public permission with a role', async () => {
      const entry = await grantPermission({
        principalType: PrincipalType.PUBLIC,
        principalId: null,
        resourceType: ResourceType.AGENT,
        resourceId,
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        grantedBy: grantedById,
      });

      expect(entry).toBeDefined();
      expect(entry.principalType).toBe(PrincipalType.PUBLIC);
      expect(entry.principalId).toBeUndefined();
      expect(entry.principalModel).toBeUndefined();

      const role = await db.findRoleByIdentifier(AccessRoleIds.AGENT_VIEWER);
      expect(entry.permBits).toBe(role.permBits);
      expect(entry.roleId.toString()).toBe(role._id.toString());
    });

    test('should throw error for invalid principal type', async () => {
      await expect(
        grantPermission({
          principalType: 'invalid',
          principalId: userId,
          resourceType: ResourceType.AGENT,
          resourceId,
          accessRoleId: AccessRoleIds.AGENT_VIEWER,
          grantedBy: grantedById,
        }),
      ).rejects.toThrow('Invalid principal type: invalid');
    });

    test('should throw error for missing principalId with user type', async () => {
      await expect(
        grantPermission({
          principalType: PrincipalType.USER,
          principalId: null,
          resourceType: ResourceType.AGENT,
          resourceId,
          accessRoleId: AccessRoleIds.AGENT_VIEWER,
          grantedBy: grantedById,
        }),
      ).rejects.toThrow('Principal ID is required for user, group, and role principals');
    });

    test('should throw error for non-existent role', async () => {
      await expect(
        grantPermission({
          principalType: PrincipalType.USER,
          principalId: userId,
          resourceType: ResourceType.AGENT,
          resourceId,
          accessRoleId: 'non_existent_role',
          grantedBy: grantedById,
        }),
      ).rejects.toThrow('Role non_existent_role not found');
    });

    test('should throw error for role-resource type mismatch', async () => {
      await expect(
        grantPermission({
          principalType: PrincipalType.USER,
          principalId: userId,
          resourceType: ResourceType.AGENT,
          resourceId,
          accessRoleId: AccessRoleIds.PROMPTGROUP_VIEWER,
          grantedBy: grantedById,
        }),
      ).rejects.toThrow('Role promptGroup_viewer is for promptGroup resources, not agent');
    });

    test('should update existing permission when granting to same principal and resource', async () => {
      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.AGENT,
        resourceId,
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        grantedBy: grantedById,
      });

      const updated = await grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.AGENT,
        resourceId,
        accessRoleId: AccessRoleIds.AGENT_EDITOR,
        grantedBy: grantedById,
      });

      const editorRole = await db.findRoleByIdentifier(AccessRoleIds.AGENT_EDITOR);
      expect(updated.permBits).toBe(editorRole.permBits);
      expect(updated.roleId.toString()).toBe(editorRole._id.toString());

      const entries = (await entriesFor(ResourceType.AGENT, resourceId)).filter(
        (e) => e.principalType === PrincipalType.USER && String(e.principalId) === userId,
      );
      expect(entries).toHaveLength(1);
    });
  });

  describe('principal validation for ACL writes', () => {
    const { tenantStorage } = require('@librechat/data-schemas');

    test('rejects a local user id outside the current request context', async () => {
      const outsideUserId = newId();
      await tenantStorage.run({ tenantId: 'tenant-b' }, async () => {
        await seedUser(t.db, { id: outsideUserId, tenantId: 'tenant-b' });
      });

      await expect(
        tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
          ensurePrincipalExists({
            type: PrincipalType.USER,
            id: outsideUserId,
            name: 'Outside User',
            source: 'local',
          }),
        ),
      ).rejects.toThrow('User principal not found');
    });

    test('accepts a local user id in the current request context', async () => {
      const currentUserId = newId();
      await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
        await seedUser(t.db, { id: currentUserId, tenantId: 'tenant-a' });
      });

      const principalId = await tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
        ensurePrincipalExists({
          type: PrincipalType.USER,
          id: currentUserId,
          name: 'Current User',
          source: 'local',
        }),
      );

      expect(principalId).toBe(currentUserId);
    });

    test('rejects a local group id outside the current request context', async () => {
      const { tenantStorage } = require('@librechat/data-schemas');
      let outsideGroupId;
      await tenantStorage.run({ tenantId: 'tenant-b' }, async () => {
        const created = await db.createGroup({ name: 'ACL Principal Outside Group' });
        outsideGroupId = created._id.toString();
      });

      await expect(
        tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
          ensureGroupPrincipalExists({
            type: PrincipalType.GROUP,
            id: outsideGroupId,
            name: 'Outside Group',
            source: 'local',
          }),
        ),
      ).rejects.toThrow('Group principal not found');
    });
  });

  describe('checkPermission', () => {
    let otherResourceId;

    beforeEach(async () => {
      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.AGENT,
        resourceId,
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        grantedBy: grantedById,
      });

      otherResourceId = newId();
      await grantPermission({
        principalType: PrincipalType.GROUP,
        principalId: groupId,
        resourceType: ResourceType.AGENT,
        resourceId: otherResourceId,
        accessRoleId: AccessRoleIds.AGENT_EDITOR,
        grantedBy: grantedById,
      });
    });

    test('should check permission for user principal', async () => {
      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
      ]);

      const hasViewPermission = await checkPermission({
        userId,
        resourceType: ResourceType.AGENT,
        resourceId,
        requiredPermission: 1,
      });
      expect(hasViewPermission).toBe(true);

      const hasEditPermission = await checkPermission({
        userId,
        resourceType: ResourceType.AGENT,
        resourceId,
        requiredPermission: 3,
      });
      expect(hasEditPermission).toBe(false);
    });

    test('should check permission for user and group principals', async () => {
      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
        { principalType: PrincipalType.GROUP, principalId: groupId },
      ]);

      const hasViewOnOriginal = await checkPermission({
        userId,
        resourceType: ResourceType.AGENT,
        resourceId,
        requiredPermission: 1,
      });
      expect(hasViewOnOriginal).toBe(true);

      const hasViewOnOther = await checkPermission({
        userId,
        resourceType: ResourceType.AGENT,
        resourceId: otherResourceId,
        requiredPermission: 1,
      });
      expect(hasViewOnOther).toBe(true);
    });

    test('should check permission for public access', async () => {
      const publicResourceId = newId();
      await grantPermission({
        principalType: PrincipalType.PUBLIC,
        principalId: null,
        resourceType: ResourceType.AGENT,
        resourceId: publicResourceId,
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        grantedBy: grantedById,
      });

      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
        { principalType: PrincipalType.GROUP, principalId: groupId },
        { principalType: PrincipalType.PUBLIC },
      ]);

      const hasPublicAccess = await checkPermission({
        userId,
        resourceType: ResourceType.AGENT,
        resourceId: publicResourceId,
        requiredPermission: 1,
      });
      expect(hasPublicAccess).toBe(true);
    });

    test('should return false for invalid permission bits', async () => {
      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
      ]);

      await expect(
        checkPermission({
          userId,
          resourceType: ResourceType.AGENT,
          resourceId,
          requiredPermission: 'invalid',
        }),
      ).rejects.toThrow('requiredPermission must be a positive number');

      const nonExistentResource = await checkPermission({
        userId,
        resourceType: ResourceType.AGENT,
        resourceId: newId(),
        requiredPermission: 1,
      });
      expect(nonExistentResource).toBe(false);
    });

    test('should return false if user has no principals', async () => {
      getUserPrincipals.mockResolvedValue([]);

      const hasPermission = await checkPermission({
        userId,
        resourceType: ResourceType.AGENT,
        resourceId,
        requiredPermission: 1,
      });
      expect(hasPermission).toBe(false);
    });
  });

  describe('getEffectivePermissions', () => {
    let childResourceId;

    beforeEach(async () => {
      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.AGENT,
        resourceId,
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        grantedBy: grantedById,
      });

      await grantPermission({
        principalType: PrincipalType.GROUP,
        principalId: groupId,
        resourceType: ResourceType.AGENT,
        resourceId,
        accessRoleId: AccessRoleIds.AGENT_EDITOR,
        grantedBy: grantedById,
      });

      const publicResourceId = newId();
      await grantPermission({
        principalType: PrincipalType.PUBLIC,
        principalId: null,
        resourceType: ResourceType.AGENT,
        resourceId: publicResourceId,
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        grantedBy: grantedById,
      });

      const parentResourceId = newId();
      childResourceId = newId();
      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.PROMPTGROUP,
        resourceId: parentResourceId,
        accessRoleId: AccessRoleIds.PROMPTGROUP_VIEWER,
        grantedBy: grantedById,
      });

      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.AGENT,
        resourceId: childResourceId,
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        grantedBy: grantedById,
      });
    });

    test('should get effective permissions from multiple sources', async () => {
      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
        { principalType: PrincipalType.GROUP, principalId: groupId },
      ]);

      const effective = await getEffectivePermissions({
        userId,
        resourceType: ResourceType.AGENT,
        resourceId,
      });
      expect(effective).toBe(RoleBits.EDITOR);
    });

    test('should get effective permissions from a single-source entry', async () => {
      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
      ]);

      const effective = await getEffectivePermissions({
        userId,
        resourceType: ResourceType.AGENT,
        resourceId: childResourceId,
      });
      expect(effective).toBe(RoleBits.VIEWER);
    });

    test('should return 0 for non-existent permissions', async () => {
      getUserPrincipals.mockResolvedValue([{ principalType: 'user', principalId: userId }]);

      const effective = await getEffectivePermissions({
        userId,
        resourceType: ResourceType.AGENT,
        resourceId: newId(),
      });
      expect(effective).toBe(0);
    });

    test('should return 0 if user has no principals', async () => {
      getUserPrincipals.mockResolvedValue([]);

      const effective = await getEffectivePermissions({
        userId,
        resourceType: ResourceType.AGENT,
        resourceId,
      });
      expect(effective).toBe(0);
    });
  });

  describe('findAccessibleResources', () => {
    let resource1;
    let resource2;
    let resource3;

    beforeEach(async () => {
      resource1 = newId();
      resource2 = newId();
      resource3 = newId();

      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.AGENT,
        resourceId: resource1,
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        grantedBy: grantedById,
      });

      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.AGENT,
        resourceId: resource2,
        accessRoleId: AccessRoleIds.AGENT_EDITOR,
        grantedBy: grantedById,
      });

      await grantPermission({
        principalType: PrincipalType.GROUP,
        principalId: groupId,
        resourceType: ResourceType.AGENT,
        resourceId: resource3,
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        grantedBy: grantedById,
      });
    });

    test('should find resources user can view', async () => {
      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
      ]);

      const viewableResources = await findAccessibleResources({
        userId,
        resourceType: ResourceType.AGENT,
        requiredPermissions: 1,
      });
      expect(viewableResources).toHaveLength(2);
    });

    test('should find resources user can edit', async () => {
      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
      ]);

      const editableResources = await findAccessibleResources({
        userId,
        resourceType: ResourceType.AGENT,
        requiredPermissions: 3,
      });
      expect(editableResources).toHaveLength(1);
    });

    test('should find resources accessible via group membership', async () => {
      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
        { principalType: PrincipalType.GROUP, principalId: groupId },
      ]);

      const viewableResources = await findAccessibleResources({
        userId,
        resourceType: ResourceType.AGENT,
        requiredPermissions: 1,
      });
      expect(viewableResources).toHaveLength(3);
    });

    test('should return empty array for invalid permissions', async () => {
      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
      ]);

      await expect(
        findAccessibleResources({
          userId,
          resourceType: ResourceType.AGENT,
          requiredPermissions: 'invalid',
        }),
      ).rejects.toThrow('requiredPermissions must be a positive number');

      const nonExistentType = await findAccessibleResources({
        userId,
        resourceType: 'non_existent_type',
        requiredPermissions: 1,
      });
      expect(nonExistentType).toEqual([]);
    });

    test('should return empty array if user has no principals', async () => {
      getUserPrincipals.mockResolvedValue([]);

      const resources = await findAccessibleResources({
        userId,
        resourceType: ResourceType.AGENT,
        requiredPermissions: 1,
      });
      expect(resources).toEqual([]);
    });
  });

  describe('getAvailableRoles', () => {
    test('should get all roles for a resource type', async () => {
      const roles = await getAvailableRoles({ resourceType: ResourceType.AGENT });

      expect(roles).toHaveLength(3);
      expect(roles.map((r) => r.accessRoleId).sort()).toEqual(
        [AccessRoleIds.AGENT_EDITOR, AccessRoleIds.AGENT_OWNER, AccessRoleIds.AGENT_VIEWER].sort(),
      );
    });

    test('should throw error for non-existent resource type', async () => {
      await expect(getAvailableRoles({ resourceType: 'non_existent_type' })).rejects.toThrow(
        'Invalid resourceType: non_existent_type',
      );
    });
  });

  describe('bulkUpdateResourcePermissions', () => {
    const otherUserId = newId();

    beforeEach(async () => {
      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.AGENT,
        resourceId,
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        grantedBy: grantedById,
      });

      await grantPermission({
        principalType: PrincipalType.GROUP,
        principalId: groupId,
        resourceType: ResourceType.AGENT,
        resourceId,
        accessRoleId: AccessRoleIds.AGENT_EDITOR,
        grantedBy: grantedById,
      });

      await grantPermission({
        principalType: PrincipalType.PUBLIC,
        principalId: null,
        resourceType: ResourceType.AGENT,
        resourceId,
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        grantedBy: grantedById,
      });
    });

    test('should grant new permissions in bulk', async () => {
      const newResourceId = newId();
      const updatedPrincipals = [
        { type: PrincipalType.USER, id: userId, accessRoleId: AccessRoleIds.AGENT_VIEWER },
        { type: PrincipalType.USER, id: otherUserId, accessRoleId: AccessRoleIds.AGENT_EDITOR },
        { type: PrincipalType.GROUP, id: groupId, accessRoleId: AccessRoleIds.AGENT_OWNER },
      ];

      const results = await bulkUpdateResourcePermissions({
        resourceType: ResourceType.AGENT,
        resourceId: newResourceId,
        updatedPrincipals,
        grantedBy: grantedById,
      });

      expect(results.granted).toHaveLength(3);
      expect(results.updated).toHaveLength(0);
      expect(results.revoked).toHaveLength(0);
      expect(results.errors).toHaveLength(0);

      const aclEntries = await entriesFor(ResourceType.AGENT, newResourceId);
      expect(aclEntries).toHaveLength(3);
    });

    test('should update existing permissions in bulk', async () => {
      const updatedPrincipals = [
        { type: PrincipalType.USER, id: userId, accessRoleId: AccessRoleIds.AGENT_EDITOR },
        { type: PrincipalType.GROUP, id: groupId, accessRoleId: AccessRoleIds.AGENT_OWNER },
        { type: PrincipalType.PUBLIC, accessRoleId: AccessRoleIds.AGENT_VIEWER },
      ];

      const results = await bulkUpdateResourcePermissions({
        resourceType: ResourceType.AGENT,
        resourceId,
        updatedPrincipals,
        grantedBy: grantedById,
      });

      expect(results.granted).toHaveLength(3);
      expect(results.updated).toHaveLength(0);
      expect(results.revoked).toHaveLength(0);
      expect(results.errors).toHaveLength(0);

      const userEntry = await findEntry(ResourceType.AGENT, resourceId, PrincipalType.USER, userId);
      await expectEntryRole(userEntry, AccessRoleIds.AGENT_EDITOR);

      const groupEntry = await findEntry(
        ResourceType.AGENT,
        resourceId,
        PrincipalType.GROUP,
        groupId,
      );
      await expectEntryRole(groupEntry, AccessRoleIds.AGENT_OWNER);
    });

    test('should revoke specified permissions', async () => {
      const revokedPrincipals = [
        { type: PrincipalType.GROUP, id: groupId },
        { type: PrincipalType.PUBLIC },
      ];

      const results = await bulkUpdateResourcePermissions({
        resourceType: ResourceType.AGENT,
        resourceId,
        revokedPrincipals,
        grantedBy: grantedById,
      });

      expect(results.granted).toHaveLength(0);
      expect(results.updated).toHaveLength(0);
      expect(results.revoked).toHaveLength(2);
      expect(results.errors).toHaveLength(0);

      const remainingEntries = await entriesFor(ResourceType.AGENT, resourceId);
      expect(remainingEntries).toHaveLength(1);
      expect(remainingEntries[0].principalType).toBe(PrincipalType.USER);
      expect(remainingEntries[0].principalId.toString()).toBe(userId);
    });

    test('should handle mixed operations (grant, update, revoke)', async () => {
      const updatedPrincipals = [
        { type: PrincipalType.USER, id: userId, accessRoleId: AccessRoleIds.AGENT_OWNER },
        { type: PrincipalType.USER, id: otherUserId, accessRoleId: AccessRoleIds.AGENT_VIEWER },
      ];

      const revokedPrincipals = [
        { type: PrincipalType.GROUP, id: groupId },
        { type: PrincipalType.PUBLIC },
      ];

      const results = await bulkUpdateResourcePermissions({
        resourceType: ResourceType.AGENT,
        resourceId,
        updatedPrincipals,
        revokedPrincipals,
        grantedBy: grantedById,
      });

      expect(results.granted).toHaveLength(2);
      expect(results.updated).toHaveLength(0);
      expect(results.revoked).toHaveLength(2);
      expect(results.errors).toHaveLength(0);

      const finalEntries = await entriesFor(ResourceType.AGENT, resourceId);
      expect(finalEntries).toHaveLength(2);

      const userEntry = finalEntries.find((e) => String(e.principalId) === userId);
      await expectEntryRole(userEntry, AccessRoleIds.AGENT_OWNER);

      const otherUserEntry = finalEntries.find((e) => String(e.principalId) === otherUserId);
      await expectEntryRole(otherUserEntry, AccessRoleIds.AGENT_VIEWER);
    });

    test('should handle errors for invalid roles gracefully', async () => {
      const updatedPrincipals = [
        { type: PrincipalType.USER, id: userId, accessRoleId: AccessRoleIds.AGENT_VIEWER },
        { type: PrincipalType.USER, id: otherUserId, accessRoleId: 'non_existent_role' },
        { type: PrincipalType.GROUP, id: groupId, accessRoleId: AccessRoleIds.PROMPTGROUP_VIEWER },
      ];

      const results = await bulkUpdateResourcePermissions({
        resourceType: ResourceType.AGENT,
        resourceId,
        updatedPrincipals,
        grantedBy: grantedById,
      });

      expect(results.granted).toHaveLength(1);
      expect(results.updated).toHaveLength(0);
      expect(results.revoked).toHaveLength(0);
      expect(results.errors).toHaveLength(2);

      expect(results.errors[0].error).toContain('Role non_existent_role not found');
      expect(results.errors[1].error).toContain('Role promptGroup_viewer not found');
    });

    test('should handle empty arrays (no operations)', async () => {
      const results = await bulkUpdateResourcePermissions({
        resourceType: ResourceType.AGENT,
        resourceId,
        updatedPrincipals: [],
        revokedPrincipals: [],
        grantedBy: grantedById,
      });

      expect(results.granted).toHaveLength(0);
      expect(results.updated).toHaveLength(0);
      expect(results.revoked).toHaveLength(0);
      expect(results.errors).toHaveLength(0);

      const remainingEntries = await entriesFor(ResourceType.AGENT, resourceId);
      expect(remainingEntries).toHaveLength(3);
    });

    test('should throw error for invalid updatedPrincipals array', async () => {
      await expect(
        bulkUpdateResourcePermissions({
          resourceType: ResourceType.AGENT,
          resourceId,
          updatedPrincipals: 'not an array',
          grantedBy: grantedById,
        }),
      ).rejects.toThrow('updatedPrincipals must be an array');
    });

    test('should throw error for invalid resource ID', async () => {
      await expect(
        bulkUpdateResourcePermissions({
          resourceType: ResourceType.AGENT,
          resourceId: 'invalid-id',
          updatedPrincipals: [],
          grantedBy: grantedById,
        }),
      ).rejects.toThrow('Invalid resource ID: invalid-id');
    });

    test('should handle public permissions correctly', async () => {
      const updatedPrincipals = [
        { type: PrincipalType.PUBLIC, accessRoleId: AccessRoleIds.AGENT_EDITOR },
        { type: PrincipalType.USER, id: otherUserId, accessRoleId: AccessRoleIds.AGENT_VIEWER },
      ];

      const revokedPrincipals = [
        { type: PrincipalType.USER, id: userId },
        { type: PrincipalType.GROUP, id: groupId },
      ];

      const results = await bulkUpdateResourcePermissions({
        resourceType: ResourceType.AGENT,
        resourceId,
        updatedPrincipals,
        revokedPrincipals,
        grantedBy: grantedById,
      });

      expect(results.granted).toHaveLength(2);
      expect(results.updated).toHaveLength(0);
      expect(results.revoked).toHaveLength(2);
      expect(results.errors).toHaveLength(0);

      const publicEntry = await findEntry(
        ResourceType.AGENT,
        resourceId,
        PrincipalType.PUBLIC,
        null,
      );
      expect(publicEntry).toBeDefined();
      await expectEntryRole(publicEntry, AccessRoleIds.AGENT_EDITOR);
    });

    test('should grant permission to a role', async () => {
      const entry = await grantPermission({
        principalType: PrincipalType.ROLE,
        principalId: 'admin',
        resourceType: ResourceType.AGENT,
        resourceId: roleResourceId,
        accessRoleId: AccessRoleIds.AGENT_EDITOR,
        grantedBy: grantedById,
      });

      expect(entry).toBeDefined();
      expect(entry.principalType).toBe(PrincipalType.ROLE);
      expect(entry.principalId).toBe('admin');
      expect(entry.principalModel).toBe(PrincipalModel.ROLE);
      expect(entry.resourceType).toBe(ResourceType.AGENT);
      expect(entry.resourceId.toString()).toBe(roleResourceId);

      const role = await db.findRoleByIdentifier(AccessRoleIds.AGENT_EDITOR);
      expect(entry.permBits).toBe(role.permBits);
      expect(entry.roleId.toString()).toBe(role._id.toString());
    });

    test('should check permissions for user with role', async () => {
      await grantPermission({
        principalType: PrincipalType.ROLE,
        principalId: 'admin',
        resourceType: ResourceType.AGENT,
        resourceId: roleResourceId,
        accessRoleId: AccessRoleIds.AGENT_EDITOR,
        grantedBy: grantedById,
      });

      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
        { principalType: PrincipalType.ROLE, principalId: 'admin' },
        { principalType: PrincipalType.PUBLIC },
      ]);

      const hasPermission = await checkPermission({
        userId,
        resourceType: ResourceType.AGENT,
        resourceId: roleResourceId,
        requiredPermission: 1,
      });
      expect(hasPermission).toBe(true);

      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
        { principalType: PrincipalType.PUBLIC },
      ]);

      const hasNoPermission = await checkPermission({
        userId,
        resourceType: ResourceType.AGENT,
        resourceId: roleResourceId,
        requiredPermission: 1,
      });
      expect(hasNoPermission).toBe(false);
    });

    test('should optimize permission checks when role is provided', async () => {
      const testUserId = await seedUser(t.db, { role: 'EDITOR' });
      const testResourceId = newId();

      await grantPermission({
        principalType: PrincipalType.ROLE,
        principalId: 'EDITOR',
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        accessRoleId: AccessRoleIds.AGENT_EDITOR,
        grantedBy: grantedById,
      });

      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: testUserId },
        { principalType: PrincipalType.ROLE, principalId: 'EDITOR' },
        { principalType: PrincipalType.PUBLIC },
      ]);

      const hasPermissionWithRole = await checkPermission({
        userId: testUserId,
        role: 'EDITOR',
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        requiredPermission: 1,
      });
      expect(hasPermissionWithRole).toBe(true);
      expect(getUserPrincipals).toHaveBeenCalledWith({ userId: testUserId, role: 'EDITOR' });

      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: testUserId },
        { principalType: PrincipalType.ROLE, principalId: 'EDITOR' },
        { principalType: PrincipalType.PUBLIC },
      ]);

      const hasPermissionWithoutRole = await checkPermission({
        userId: testUserId,
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        requiredPermission: 1,
      });
      expect(hasPermissionWithoutRole).toBe(true);
      expect(getUserPrincipals).toHaveBeenCalledWith({ userId: testUserId, role: undefined });

      getUserPrincipals.mockClear();

      const effectiveWithRole = await getEffectivePermissions({
        userId: testUserId,
        role: 'EDITOR',
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
      });
      expect(effectiveWithRole).toBe(3);
      expect(getUserPrincipals).toHaveBeenCalledWith({ userId: testUserId, role: 'EDITOR' });

      getUserPrincipals.mockClear();

      const accessibleWithRole = await findAccessibleResources({
        userId: testUserId,
        role: 'EDITOR',
        resourceType: ResourceType.AGENT,
        requiredPermissions: 1,
      });
      expect(accessibleWithRole.map((id) => id.toString())).toContain(testResourceId);
      expect(getUserPrincipals).toHaveBeenCalledWith({ userId: testUserId, role: 'EDITOR' });
    });

    test('should handle role changes dynamically', async () => {
      const testUserId = newId();
      const testResourceId = newId();

      await grantPermission({
        principalType: PrincipalType.ROLE,
        principalId: 'ADMIN',
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        accessRoleId: AccessRoleIds.AGENT_OWNER,
        grantedBy: grantedById,
      });

      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: testUserId },
        { principalType: PrincipalType.ROLE, principalId: 'ADMIN' },
        { principalType: PrincipalType.PUBLIC },
      ]);

      const hasAdminAccess = await checkPermission({
        userId: testUserId,
        role: 'ADMIN',
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        requiredPermission: 7,
      });
      expect(hasAdminAccess).toBe(true);
      expect(getUserPrincipals).toHaveBeenCalledWith({ userId: testUserId, role: 'ADMIN' });

      getUserPrincipals.mockClear();
      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: testUserId },
        { principalType: PrincipalType.ROLE, principalId: 'USER' },
        { principalType: PrincipalType.PUBLIC },
      ]);

      const hasUserAccess = await checkPermission({
        userId: testUserId,
        role: 'USER',
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        requiredPermission: 1,
      });
      expect(hasUserAccess).toBe(false);
      expect(getUserPrincipals).toHaveBeenCalledWith({ userId: testUserId, role: 'USER' });

      getUserPrincipals.mockClear();
      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: testUserId },
        { principalType: PrincipalType.ROLE, principalId: 'EDITOR' },
        { principalType: PrincipalType.PUBLIC },
      ]);

      const hasEditorAccess = await checkPermission({
        userId: testUserId,
        role: 'EDITOR',
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        requiredPermission: 1,
      });
      expect(hasEditorAccess).toBe(false);
      expect(getUserPrincipals).toHaveBeenCalledWith({ userId: testUserId, role: 'EDITOR' });
    });

    test('should work with different resource types', async () => {
      const promptGroupResourceId = newId();
      const updatedPrincipals = [
        { type: PrincipalType.USER, id: userId, accessRoleId: AccessRoleIds.PROMPTGROUP_VIEWER },
        { type: PrincipalType.GROUP, id: groupId, accessRoleId: AccessRoleIds.PROMPTGROUP_EDITOR },
      ];

      const results = await bulkUpdateResourcePermissions({
        resourceType: ResourceType.PROMPTGROUP,
        resourceId: promptGroupResourceId,
        updatedPrincipals,
        grantedBy: grantedById,
      });

      expect(results.granted).toHaveLength(2);
      expect(results.updated).toHaveLength(0);
      expect(results.revoked).toHaveLength(0);
      expect(results.errors).toHaveLength(0);

      const promptGroupEntries = await entriesFor(ResourceType.PROMPTGROUP, promptGroupResourceId);
      expect(promptGroupEntries).toHaveLength(2);
      expect(promptGroupEntries.every((e) => e.resourceType === ResourceType.PROMPTGROUP)).toBe(
        true,
      );
    });
  });

  describe('ID handling edge cases', () => {
    const someUserId = newId();
    const someGroupId = newId();
    const testResourceId = newId();

    test('should store a user principalId as a string', async () => {
      const entry = await grantPermission({
        principalType: PrincipalType.USER,
        principalId: someUserId,
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        grantedBy: grantedById,
      });

      expect(entry).toBeDefined();
      expect(entry.principalType).toBe(PrincipalType.USER);
      expect(typeof entry.principalId).toBe('string');
      expect(entry.principalId).toBe(someUserId);
    });

    test('should store a group principalId as a string', async () => {
      const entry = await grantPermission({
        principalType: PrincipalType.GROUP,
        principalId: someGroupId,
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        accessRoleId: AccessRoleIds.AGENT_EDITOR,
        grantedBy: grantedById,
      });

      expect(entry).toBeDefined();
      expect(entry.principalType).toBe(PrincipalType.GROUP);
      expect(typeof entry.principalId).toBe('string');
      expect(entry.principalId).toBe(someGroupId);
    });

    test('should keep a role principalId as its string name', async () => {
      const entry = await grantPermission({
        principalType: PrincipalType.ROLE,
        principalId: 'moderator',
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        grantedBy: grantedById,
      });

      expect(entry).toBeDefined();
      expect(entry.principalType).toBe(PrincipalType.ROLE);
      expect(typeof entry.principalId).toBe('string');
      expect(entry.principalId).toBe('moderator');
      expect(entry.principalModel).toBe(PrincipalModel.ROLE);
    });

    test('should check permissions correctly after a user grant', async () => {
      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: someUserId,
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        accessRoleId: AccessRoleIds.AGENT_EDITOR,
        grantedBy: grantedById,
      });

      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: someUserId },
        { principalType: PrincipalType.PUBLIC },
      ]);

      const hasPermission = await checkPermission({
        userId: someUserId,
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        requiredPermission: 1,
      });
      expect(hasPermission).toBe(true);
      expect(getUserPrincipals).toHaveBeenCalledWith({ userId: someUserId, role: undefined });
    });

    test('should handle bulkUpdateResourcePermissions with string IDs', async () => {
      const updatedPrincipals = [
        { type: PrincipalType.USER, id: someUserId, accessRoleId: AccessRoleIds.AGENT_VIEWER },
        { type: PrincipalType.GROUP, id: someGroupId, accessRoleId: AccessRoleIds.AGENT_EDITOR },
        { type: PrincipalType.ROLE, id: 'admin', accessRoleId: AccessRoleIds.AGENT_OWNER },
      ];

      const results = await bulkUpdateResourcePermissions({
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        updatedPrincipals,
        grantedBy: grantedById,
      });

      expect(results.granted).toHaveLength(3);
      expect(results.errors).toHaveLength(0);

      const userEntry = await findEntry(
        ResourceType.AGENT,
        testResourceId,
        PrincipalType.USER,
        someUserId,
      );
      expect(typeof userEntry.principalId).toBe('string');
      expect(userEntry.principalId).toBe(someUserId);

      const groupEntry = await findEntry(
        ResourceType.AGENT,
        testResourceId,
        PrincipalType.GROUP,
        someGroupId,
      );
      expect(typeof groupEntry.principalId).toBe('string');
      expect(groupEntry.principalId).toBe(someGroupId);

      const roleEntry = await findEntry(
        ResourceType.AGENT,
        testResourceId,
        PrincipalType.ROLE,
        'admin',
      );
      expect(typeof roleEntry.principalId).toBe('string');
      expect(roleEntry.principalId).toBe('admin');
    });

    test('should revoke permissions with string IDs in bulkUpdateResourcePermissions', async () => {
      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: someUserId,
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        accessRoleId: AccessRoleIds.AGENT_OWNER,
        grantedBy: grantedById,
      });

      await grantPermission({
        principalType: PrincipalType.GROUP,
        principalId: someGroupId,
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        accessRoleId: AccessRoleIds.AGENT_EDITOR,
        grantedBy: grantedById,
      });

      const revokedPrincipals = [
        { type: PrincipalType.USER, id: someUserId },
        { type: PrincipalType.GROUP, id: someGroupId },
      ];

      const results = await bulkUpdateResourcePermissions({
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        revokedPrincipals,
        grantedBy: grantedById,
      });

      expect(results.revoked).toHaveLength(2);
      expect(results.errors).toHaveLength(0);

      const remainingEntries = await entriesFor(ResourceType.AGENT, testResourceId);
      expect(remainingEntries).toHaveLength(0);
    });

    test('should find accessible resources across multiple grants', async () => {
      const resource1 = newId();
      const resource2 = newId();
      const resource3 = newId();

      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: someUserId,
        resourceType: ResourceType.AGENT,
        resourceId: resource1,
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        grantedBy: grantedById,
      });

      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: someUserId,
        resourceType: ResourceType.AGENT,
        resourceId: resource2,
        accessRoleId: AccessRoleIds.AGENT_EDITOR,
        grantedBy: grantedById,
      });

      await grantPermission({
        principalType: PrincipalType.ROLE,
        principalId: 'admin',
        resourceType: ResourceType.AGENT,
        resourceId: resource3,
        accessRoleId: AccessRoleIds.AGENT_OWNER,
        grantedBy: grantedById,
      });

      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: someUserId },
        { principalType: PrincipalType.ROLE, principalId: 'admin' },
        { principalType: PrincipalType.PUBLIC },
      ]);

      const accessibleResources = await findAccessibleResources({
        userId: someUserId,
        role: 'admin',
        resourceType: ResourceType.AGENT,
        requiredPermissions: 1,
      });

      expect(accessibleResources).toHaveLength(3);
      const resourceIds = accessibleResources.map((id) => id.toString());
      expect(resourceIds).toContain(resource1);
      expect(resourceIds).toContain(resource2);
      expect(resourceIds).toContain(resource3);
    });

    test('should get effective permissions from user and group grants', async () => {
      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: someUserId,
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
        grantedBy: grantedById,
      });

      await grantPermission({
        principalType: PrincipalType.GROUP,
        principalId: someGroupId,
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
        accessRoleId: AccessRoleIds.AGENT_EDITOR,
        grantedBy: grantedById,
      });

      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: someUserId },
        { principalType: PrincipalType.GROUP, principalId: someGroupId },
        { principalType: PrincipalType.PUBLIC },
      ]);

      const effectivePermissions = await getEffectivePermissions({
        userId: someUserId,
        resourceType: ResourceType.AGENT,
        resourceId: testResourceId,
      });
      expect(effectivePermissions).toBe(3);
    });
  });

  describe('getResourcePermissionsMap - Batch Permission Queries', () => {
    test('should get permissions for multiple resources in single query', async () => {
      const resource1 = newId();
      const resource2 = newId();
      const resource3 = newId();

      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.MCPSERVER,
        resourceId: resource1,
        accessRoleId: AccessRoleIds.MCPSERVER_VIEWER,
        grantedBy: grantedById,
      });

      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.MCPSERVER,
        resourceId: resource2,
        accessRoleId: AccessRoleIds.MCPSERVER_EDITOR,
        grantedBy: grantedById,
      });

      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
        { principalType: PrincipalType.PUBLIC },
      ]);

      const permissionsMap = await getResourcePermissionsMap({
        userId,
        resourceType: ResourceType.MCPSERVER,
        resourceIds: [resource1, resource2, resource3],
      });

      expect(permissionsMap).toBeInstanceOf(Map);
      expect(permissionsMap.size).toBe(2);
      expect(permissionsMap.get(resource1)).toBe(1);
      expect(permissionsMap.get(resource2)).toBe(3);
      expect(permissionsMap.get(resource3)).toBeUndefined();
    });

    test('should combine permissions from multiple principals', async () => {
      const resource1 = newId();
      const resource2 = newId();

      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.MCPSERVER,
        resourceId: resource1,
        accessRoleId: AccessRoleIds.MCPSERVER_VIEWER,
        grantedBy: grantedById,
      });

      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.MCPSERVER,
        resourceId: resource2,
        accessRoleId: AccessRoleIds.MCPSERVER_VIEWER,
        grantedBy: grantedById,
      });

      await grantPermission({
        principalType: PrincipalType.GROUP,
        principalId: groupId,
        resourceType: ResourceType.MCPSERVER,
        resourceId: resource1,
        accessRoleId: AccessRoleIds.MCPSERVER_EDITOR,
        grantedBy: grantedById,
      });

      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
        { principalType: PrincipalType.GROUP, principalId: groupId },
        { principalType: PrincipalType.PUBLIC },
      ]);

      const permissionsMap = await getResourcePermissionsMap({
        userId,
        resourceType: ResourceType.MCPSERVER,
        resourceIds: [resource1, resource2],
      });

      expect(permissionsMap.size).toBe(2);
      expect(permissionsMap.get(resource1)).toBe(3);
      expect(permissionsMap.get(resource2)).toBe(1);
    });

    test('should handle empty resource list', async () => {
      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
      ]);

      const permissionsMap = await getResourcePermissionsMap({
        userId,
        resourceType: ResourceType.MCPSERVER,
        resourceIds: [],
      });

      expect(permissionsMap).toBeInstanceOf(Map);
      expect(permissionsMap.size).toBe(0);
    });

    test('should throw on invalid resource type', async () => {
      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
      ]);

      await expect(
        getResourcePermissionsMap({
          userId,
          resourceType: 'invalid_type',
          resourceIds: [newId()],
        }),
      ).rejects.toThrow('Invalid resourceType: invalid_type');
    });

    test('should include public permissions in batch query', async () => {
      const resource1 = newId();
      const resource2 = newId();

      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.MCPSERVER,
        resourceId: resource1,
        accessRoleId: AccessRoleIds.MCPSERVER_EDITOR,
        grantedBy: grantedById,
      });

      await grantPermission({
        principalType: PrincipalType.PUBLIC,
        principalId: null,
        resourceType: ResourceType.MCPSERVER,
        resourceId: resource2,
        accessRoleId: AccessRoleIds.MCPSERVER_VIEWER,
        grantedBy: grantedById,
      });

      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
        { principalType: PrincipalType.PUBLIC },
      ]);

      const permissionsMap = await getResourcePermissionsMap({
        userId,
        resourceType: ResourceType.MCPSERVER,
        resourceIds: [resource1, resource2],
      });

      expect(permissionsMap.size).toBe(2);
      expect(permissionsMap.get(resource1)).toBe(3);
      expect(permissionsMap.get(resource2)).toBe(1);
    });

    test('should handle large batch efficiently', async () => {
      const resources = Array.from({ length: 50 }, () => newId());

      for (let i = 0; i < 30; i++) {
        await grantPermission({
          principalType: PrincipalType.USER,
          principalId: userId,
          resourceType: ResourceType.MCPSERVER,
          resourceId: resources[i],
          accessRoleId: AccessRoleIds.MCPSERVER_VIEWER,
          grantedBy: grantedById,
        });
      }

      for (let i = 20; i < 40; i++) {
        await grantPermission({
          principalType: PrincipalType.GROUP,
          principalId: groupId,
          resourceType: ResourceType.MCPSERVER,
          resourceId: resources[i],
          accessRoleId: AccessRoleIds.MCPSERVER_EDITOR,
          grantedBy: grantedById,
        });
      }

      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
        { principalType: PrincipalType.GROUP, principalId: groupId },
      ]);

      const startTime = Date.now();
      const permissionsMap = await getResourcePermissionsMap({
        userId,
        resourceType: ResourceType.MCPSERVER,
        resourceIds: resources,
      });
      const duration = Date.now() - startTime;

      expect(duration).toBeLessThan(1000);
      expect(permissionsMap.size).toBe(40);

      for (let i = 0; i < 20; i++) {
        expect(permissionsMap.get(resources[i])).toBe(1);
      }
      for (let i = 20; i < 30; i++) {
        expect(permissionsMap.get(resources[i])).toBe(3);
      }
      for (let i = 30; i < 40; i++) {
        expect(permissionsMap.get(resources[i])).toBe(3);
      }
      for (let i = 40; i < 50; i++) {
        expect(permissionsMap.get(resources[i])).toBeUndefined();
      }
    });

    test('should work with role parameter optimization', async () => {
      const resource1 = newId();
      const resource2 = newId();

      await grantPermission({
        principalType: PrincipalType.ROLE,
        principalId: 'ADMIN',
        resourceType: ResourceType.MCPSERVER,
        resourceId: resource1,
        accessRoleId: AccessRoleIds.MCPSERVER_OWNER,
        grantedBy: grantedById,
      });

      await grantPermission({
        principalType: PrincipalType.ROLE,
        principalId: 'ADMIN',
        resourceType: ResourceType.MCPSERVER,
        resourceId: resource2,
        accessRoleId: AccessRoleIds.MCPSERVER_EDITOR,
        grantedBy: grantedById,
      });

      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
        { principalType: PrincipalType.ROLE, principalId: 'ADMIN' },
        { principalType: PrincipalType.PUBLIC },
      ]);

      const permissionsMap = await getResourcePermissionsMap({
        userId,
        role: 'ADMIN',
        resourceType: ResourceType.MCPSERVER,
        resourceIds: [resource1, resource2],
      });

      expect(permissionsMap.size).toBe(2);
      expect(permissionsMap.get(resource1)).toBe(15);
      expect(permissionsMap.get(resource2)).toBe(3);
      expect(getUserPrincipals).toHaveBeenCalledWith({ userId, role: 'ADMIN' });
    });

    test('should handle mixed ObjectId and string resource IDs', async () => {
      const resource1 = newId();
      const resource2 = newId();

      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.MCPSERVER,
        resourceId: resource1,
        accessRoleId: AccessRoleIds.MCPSERVER_VIEWER,
        grantedBy: grantedById,
      });

      await grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.MCPSERVER,
        resourceId: resource2,
        accessRoleId: AccessRoleIds.MCPSERVER_EDITOR,
        grantedBy: grantedById,
      });

      getUserPrincipals.mockResolvedValue([
        { principalType: PrincipalType.USER, principalId: userId },
      ]);

      const permissionsMap = await getResourcePermissionsMap({
        userId,
        resourceType: ResourceType.MCPSERVER,
        resourceIds: [resource1, resource2],
      });

      expect(permissionsMap.size).toBe(2);
      expect(permissionsMap.get(resource1)).toBe(1);
      expect(permissionsMap.get(resource2)).toBe(3);
    });
  });
});

describe('syncUserEntraGroupMemberships - $pullAll on Group.memberIds', () => {
  const {
    entraIdPrincipalFeatureEnabled,
    getUserEntraGroups,
    getEntraGroupDetailsBatch,
  } = require('~/server/services/GraphApiService');
  const { getTenantId } = require('@librechat/data-schemas');

  const userEntraId = 'entra-user-001';
  const user = {
    openidId: 'openid-sub-001',
    idOnTheSource: userEntraId,
    provider: 'openid',
  };

  const groupByExternalId = (externalId) => db.findGroupByExternalId(externalId, 'entra');

  beforeEach(() => {
    entraIdPrincipalFeatureEnabled.mockReturnValue(true);
  });

  afterEach(() => {
    entraIdPrincipalFeatureEnabled.mockReturnValue(false);
    getUserEntraGroups.mockResolvedValue([]);
    getEntraGroupDetailsBatch.mockResolvedValue([]);
  });

  it('should add user to matching Entra groups and remove from non-matching ones', async () => {
    await db.createGroup({ name: 'Group A', source: 'entra', idOnTheSource: 'entra-group-a' });
    await db.createGroup({
      name: 'Group B',
      source: 'entra',
      idOnTheSource: 'entra-group-b',
      memberIds: [userEntraId],
    });
    await db.createGroup({
      name: 'Group C',
      source: 'entra',
      idOnTheSource: 'entra-group-c',
      memberIds: [userEntraId],
    });

    getUserEntraGroups.mockResolvedValue(['entra-group-a', 'entra-group-c']);

    await syncUserEntraGroupMemberships(user, 'fake-access-token');

    expect((await groupByExternalId('entra-group-a')).memberIds).toContain(userEntraId);
    expect((await groupByExternalId('entra-group-b')).memberIds || []).not.toContain(userEntraId);
    expect((await groupByExternalId('entra-group-c')).memberIds).toContain(userEntraId);
  });

  it('establishes the user tenant context for the sync when tenantId is present', async () => {
    const observed = [];
    getUserEntraGroups.mockImplementation(async () => {
      observed.push(getTenantId());
      return [];
    });

    await syncUserEntraGroupMemberships({ ...user, tenantId: 'tenant-42' }, 'fake-token');
    await syncUserEntraGroupMemberships(user, 'fake-token');

    expect(observed).toEqual(['tenant-42', undefined]);
  });

  it('should not modify groups when API returns empty list (early return)', async () => {
    await db.createGroup({
      name: 'Group X',
      source: 'entra',
      idOnTheSource: 'entra-x',
      memberIds: [userEntraId, 'other-user'],
    });
    await db.createGroup({
      name: 'Group Y',
      source: 'entra',
      idOnTheSource: 'entra-y',
      memberIds: [userEntraId],
    });

    getUserEntraGroups.mockResolvedValue([]);

    await syncUserEntraGroupMemberships(user, 'fake-token');

    const x = await groupByExternalId('entra-x');
    const y = await groupByExternalId('entra-y');
    expect(x.memberIds).toContain(userEntraId);
    expect(x.memberIds).toContain('other-user');
    expect(y.memberIds).toContain(userEntraId);
  });

  it('should remove user from groups not in the API response via $pullAll', async () => {
    await db.createGroup({
      name: 'Keep',
      source: 'entra',
      idOnTheSource: 'entra-keep',
      memberIds: [userEntraId],
    });
    await db.createGroup({
      name: 'Remove',
      source: 'entra',
      idOnTheSource: 'entra-remove',
      memberIds: [userEntraId, 'other-user'],
    });

    getUserEntraGroups.mockResolvedValue(['entra-keep']);

    await syncUserEntraGroupMemberships(user, 'fake-token');

    const keep = await groupByExternalId('entra-keep');
    const remove = await groupByExternalId('entra-remove');
    expect(keep.memberIds).toContain(userEntraId);
    expect(remove.memberIds || []).not.toContain(userEntraId);
    expect(remove.memberIds).toContain('other-user');
  });

  it('should not modify local groups', async () => {
    await db.createGroup({ name: 'Local Group', source: 'local', memberIds: [userEntraId] });
    await db.createGroup({
      name: 'Entra Group',
      source: 'entra',
      idOnTheSource: 'entra-only',
      memberIds: [userEntraId],
    });

    getUserEntraGroups.mockResolvedValue([]);

    await syncUserEntraGroupMemberships(user, 'fake-token');

    const localGroup = await db.findGroupByQuery({ source: 'local' });
    expect(localGroup.memberIds).toContain(userEntraId);
  });

  it('should early-return when feature is disabled', async () => {
    entraIdPrincipalFeatureEnabled.mockReturnValue(false);

    await db.createGroup({
      name: 'Should Not Touch',
      source: 'entra',
      idOnTheSource: 'entra-safe',
      memberIds: [userEntraId],
    });

    getUserEntraGroups.mockResolvedValue([]);
    await syncUserEntraGroupMemberships(user, 'fake-token');

    const group = await groupByExternalId('entra-safe');
    expect(group.memberIds).toContain(userEntraId);
  });

  it('should handle mix of existing and missing groups correctly (regression test)', async () => {
    await db.createGroup({ name: 'Group A', source: 'entra', idOnTheSource: 'entra-group-a' });
    await db.createGroup({ name: 'Group B', source: 'entra', idOnTheSource: 'entra-group-b' });

    getUserEntraGroups.mockResolvedValue(['entra-group-a', 'entra-group-b', 'entra-group-c']);
    getEntraGroupDetailsBatch.mockResolvedValue([
      {
        id: 'entra-group-c',
        name: 'Group C',
        email: 'groupc@example.com',
        description: 'Group C Description',
      },
    ]);

    await syncUserEntraGroupMemberships(user, 'fake-token');

    const groupA = await groupByExternalId('entra-group-a');
    const groupB = await groupByExternalId('entra-group-b');
    const groupC = await groupByExternalId('entra-group-c');

    expect(groupA.memberIds).toContain(userEntraId);
    expect(groupB.memberIds).toContain(userEntraId);
    expect(groupC).toBeTruthy();
    expect(groupC.memberIds).toContain(userEntraId);
    expect(groupC.name).toBe('Group C');
  });
});
