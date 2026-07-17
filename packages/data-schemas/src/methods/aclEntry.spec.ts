import mongoose from 'mongoose';
import { eq } from 'drizzle-orm';
import {
  ResourceType,
  PrincipalType,
  PrincipalModel,
  PermissionBits,
} from 'librechat-data-provider';

import type { TestDb } from '~/testing';

import { createAclEntryMethods, permissionBitSupersets } from './aclEntry';
import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { getInsertTenantId, newId, setDbForTests } from '~/db';
import { aclEntries } from '~/db/schema';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let t: TestDb;
let methods: ReturnType<typeof createAclEntryMethods>;
/** A real (FK-satisfying) user for the `granted_by` reference on every grant. */
let grantedById: string;

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
  methods = createAclEntryMethods(mongoose);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
  grantedById = await seedUser(t.db);
});

/** Inserts a raw ACL row (bypassing `grantPermission`) for defensive/edge fixtures. */
async function insertAcl(overrides: Partial<typeof aclEntries.$inferInsert>): Promise<void> {
  await t.db.insert(aclEntries).values({
    id: newId(),
    principalType: PrincipalType.USER,
    resourceType: ResourceType.AGENT,
    resourceId: newId(),
    permBits: PermissionBits.VIEW,
    grantedBy: grantedById,
    tenantId: getInsertTenantId(),
    ...overrides,
  });
}

/** Counts ACL rows held by a principal (PG port of `AclEntry.countDocuments({ principalId })`). */
async function countByPrincipal(principalId: string): Promise<number> {
  const rows = await t.db
    .select({ id: aclEntries.id })
    .from(aclEntries)
    .where(eq(aclEntries.principalId, principalId));
  return rows.length;
}

describe('AclEntry Model Tests', () => {
  const userId = newId();
  const groupId = newId();
  const resourceId = newId();

  describe('Permission Grant and Query', () => {
    test('should grant permission to a user', async () => {
      const entry = await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
        grantedById,
      );

      expect(entry).toBeDefined();
      expect(entry?.principalType).toBe(PrincipalType.USER);
      expect(entry?.principalId?.toString()).toBe(userId);
      expect(entry?.principalModel).toBe(PrincipalModel.USER);
      expect(entry?.resourceType).toBe(ResourceType.AGENT);
      expect(entry?.resourceId.toString()).toBe(resourceId);
      expect(entry?.permBits).toBe(PermissionBits.VIEW);
      expect(entry?.grantedBy?.toString()).toBe(grantedById);
      expect(entry?.grantedAt).toBeInstanceOf(Date);
    });

    test('should grant permission to a group', async () => {
      const entry = await methods.grantPermission(
        PrincipalType.GROUP,
        groupId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW | PermissionBits.EDIT,
        grantedById,
      );

      expect(entry).toBeDefined();
      expect(entry?.principalType).toBe(PrincipalType.GROUP);
      expect(entry?.principalId?.toString()).toBe(groupId);
      expect(entry?.principalModel).toBe(PrincipalModel.GROUP);
      expect(entry?.permBits).toBe(PermissionBits.VIEW | PermissionBits.EDIT);
    });

    test('should grant public permission (no principalId/principalModel)', async () => {
      const entry = await methods.grantPermission(
        PrincipalType.PUBLIC,
        null,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
        grantedById,
      );

      expect(entry).toBeDefined();
      expect(entry?.principalType).toBe(PrincipalType.PUBLIC);
      expect(entry?.principalId).toBeUndefined();
      expect(entry?.principalModel).toBeUndefined();
    });

    test('should grant permission to a role (string principalId preserved)', async () => {
      const entry = await methods.grantPermission(
        PrincipalType.ROLE,
        'admin',
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
        grantedById,
      );

      expect(entry?.principalType).toBe(PrincipalType.ROLE);
      expect(typeof entry?.principalId).toBe('string');
      expect(entry?.principalId).toBe('admin');
      expect(entry?.principalModel).toBe(PrincipalModel.ROLE);
    });

    test('should update the existing entry when granting again (no duplicate row)', async () => {
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
        grantedById,
      );
      const updated = await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE,
        grantedById,
      );

      expect(updated?.permBits).toBe(
        PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE,
      );
      const entries = await methods.findEntriesByPrincipal(PrincipalType.USER, userId);
      expect(entries).toHaveLength(1);
    });

    test('should find entries by principal', async () => {
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        'project',
        newId(),
        PermissionBits.EDIT,
        grantedById,
      );

      const entries = await methods.findEntriesByPrincipal(PrincipalType.USER, userId);
      expect(entries).toHaveLength(2);

      const agentEntries = await methods.findEntriesByPrincipal(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
      );
      expect(agentEntries).toHaveLength(1);
      expect(agentEntries[0].resourceType).toBe(ResourceType.AGENT);
    });

    test('should find entries by resource', async () => {
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.GROUP,
        groupId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.EDIT,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.PUBLIC,
        null,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
        grantedById,
      );

      const entries = await methods.findEntriesByResource(ResourceType.AGENT, resourceId);
      expect(entries).toHaveLength(3);
    });

    test('should find entries for a batch of resources', async () => {
      const resA = newId();
      const resB = newId();
      const resC = newId();
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.MCPSERVER,
        resA,
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.MCPSERVER,
        resB,
        PermissionBits.VIEW,
        grantedById,
      );

      const entries = await methods.findEntriesByResources(ResourceType.MCPSERVER, [
        resA,
        resB,
        resC,
      ]);
      expect(entries).toHaveLength(2);
      expect(entries.map((e) => e.resourceId.toString()).sort()).toEqual([resA, resB].sort());
    });
  });

  describe('Permission Checks', () => {
    beforeEach(async () => {
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.GROUP,
        groupId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.EDIT,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.PUBLIC,
        null,
        ResourceType.AGENT,
        newId(),
        PermissionBits.VIEW,
        grantedById,
      );
    });

    test('should find entries by principals and resource', async () => {
      const principalsList = [
        { principalType: PrincipalType.USER, principalId: userId },
        { principalType: PrincipalType.GROUP, principalId: groupId },
      ];

      const entries = await methods.findEntriesByPrincipalsAndResource(
        principalsList,
        ResourceType.AGENT,
        resourceId,
      );
      expect(entries).toHaveLength(2);
    });

    test('should check if user has permission', async () => {
      const principalsList = [{ principalType: PrincipalType.USER, principalId: userId }];

      expect(
        await methods.hasPermission(
          principalsList,
          ResourceType.AGENT,
          resourceId,
          PermissionBits.VIEW,
        ),
      ).toBe(true);
      expect(
        await methods.hasPermission(
          principalsList,
          ResourceType.AGENT,
          resourceId,
          PermissionBits.EDIT,
        ),
      ).toBe(false);
    });

    test('should check if group has permission', async () => {
      const principalsList = [{ principalType: PrincipalType.GROUP, principalId: groupId }];
      expect(
        await methods.hasPermission(
          principalsList,
          ResourceType.AGENT,
          resourceId,
          PermissionBits.EDIT,
        ),
      ).toBe(true);
    });

    test('should check permission for multiple principals (combined bits)', async () => {
      const principalsList = [
        { principalType: PrincipalType.USER, principalId: userId },
        { principalType: PrincipalType.GROUP, principalId: groupId },
      ];

      expect(
        await methods.hasPermission(
          principalsList,
          ResourceType.AGENT,
          resourceId,
          PermissionBits.VIEW,
        ),
      ).toBe(true);
      expect(
        await methods.hasPermission(
          principalsList,
          ResourceType.AGENT,
          resourceId,
          PermissionBits.EDIT,
        ),
      ).toBe(true);
      expect(
        await methods.hasPermission(
          principalsList,
          ResourceType.AGENT,
          resourceId,
          PermissionBits.DELETE,
        ),
      ).toBe(false);
    });

    test('should get effective permissions', async () => {
      const principalsList = [
        { principalType: PrincipalType.USER, principalId: userId },
        { principalType: PrincipalType.GROUP, principalId: groupId },
      ];

      const effective = await methods.getEffectivePermissions(
        principalsList,
        ResourceType.AGENT,
        resourceId,
      );
      expect(effective).toBe(PermissionBits.VIEW | PermissionBits.EDIT);
    });
  });

  describe('Permission Modification', () => {
    test('should revoke permission', async () => {
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
        grantedById,
      );
      expect(await methods.findEntriesByPrincipal(PrincipalType.USER, userId)).toHaveLength(1);

      const result = await methods.revokePermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
      );
      expect(result.deletedCount).toBe(1);
      expect(await methods.findEntriesByPrincipal(PrincipalType.USER, userId)).toHaveLength(0);
    });

    test('should modify permission bits - add permissions', async () => {
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
        grantedById,
      );

      const updated = await methods.modifyPermissionBits(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.EDIT,
        null,
      );
      expect(updated?.permBits).toBe(PermissionBits.VIEW | PermissionBits.EDIT);
    });

    test('should modify permission bits - remove permissions', async () => {
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW | PermissionBits.EDIT,
        grantedById,
      );

      const updated = await methods.modifyPermissionBits(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        null,
        PermissionBits.EDIT,
      );
      expect(updated?.permBits).toBe(PermissionBits.VIEW);
    });

    test('should modify permission bits - add and remove at once', async () => {
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
        grantedById,
      );

      const updated = await methods.modifyPermissionBits(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.EDIT,
        PermissionBits.VIEW,
      );
      expect(updated?.permBits).toBe(PermissionBits.EDIT);
    });

    test('modifyPermissionBits returns null when no entry matches', async () => {
      const updated = await methods.modifyPermissionBits(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        newId(),
        PermissionBits.EDIT,
        null,
      );
      expect(updated).toBeNull();
    });
  });

  describe('Resource Access Queries', () => {
    test('should find accessible resources', async () => {
      const resourceId1 = newId();
      const resourceId2 = newId();
      const resourceId3 = newId();

      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId1,
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId2,
        PermissionBits.VIEW | PermissionBits.EDIT,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.GROUP,
        groupId,
        ResourceType.AGENT,
        resourceId3,
        PermissionBits.VIEW,
        grantedById,
      );

      const userViewable = await methods.findAccessibleResources(
        [{ principalType: PrincipalType.USER, principalId: userId }],
        ResourceType.AGENT,
        PermissionBits.VIEW,
      );
      expect(userViewable).toHaveLength(2);
      expect(userViewable.map((r) => r.toString()).sort()).toEqual(
        [resourceId1, resourceId2].sort(),
      );

      const allViewable = await methods.findAccessibleResources(
        [
          { principalType: PrincipalType.USER, principalId: userId },
          { principalType: PrincipalType.GROUP, principalId: groupId },
        ],
        ResourceType.AGENT,
        PermissionBits.VIEW,
      );
      expect(allViewable).toHaveLength(3);

      const editable = await methods.findAccessibleResources(
        [{ principalType: PrincipalType.USER, principalId: userId }],
        ResourceType.AGENT,
        PermissionBits.EDIT,
      );
      expect(editable).toHaveLength(1);
      expect(editable[0].toString()).toBe(resourceId2);
    });

    test('should handle inherited permissions', async () => {
      const projectId = newId();
      const childResourceId = newId();

      await insertAcl({
        principalType: PrincipalType.USER,
        principalId: userId,
        principalModel: PrincipalModel.USER,
        resourceType: ResourceType.AGENT,
        resourceId: childResourceId,
        permBits: PermissionBits.VIEW,
        inheritedFrom: projectId,
      });

      const effective = await methods.getEffectivePermissions(
        [{ principalType: PrincipalType.USER, principalId: userId }],
        ResourceType.AGENT,
        childResourceId,
      );
      expect(effective).toBe(PermissionBits.VIEW);
    });
  });

  describe('Batch Permission Queries', () => {
    test('should get effective permissions for multiple resources in single query', async () => {
      const resource1 = newId();
      const resource2 = newId();
      const resource3 = newId();

      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.MCPSERVER,
        resource1,
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.MCPSERVER,
        resource2,
        PermissionBits.VIEW | PermissionBits.EDIT,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.GROUP,
        groupId,
        ResourceType.MCPSERVER,
        resource3,
        PermissionBits.DELETE,
        grantedById,
      );

      const permissionsMap = await methods.getEffectivePermissionsForResources(
        [{ principalType: PrincipalType.USER, principalId: userId }],
        ResourceType.MCPSERVER,
        [resource1, resource2, resource3],
      );

      expect(permissionsMap.size).toBe(2);
      expect(permissionsMap.get(resource1)).toBe(PermissionBits.VIEW);
      expect(permissionsMap.get(resource2)).toBe(PermissionBits.VIEW | PermissionBits.EDIT);
      expect(permissionsMap.get(resource3)).toBeUndefined();
    });

    test('should combine permissions from multiple principals in batch query', async () => {
      const resource1 = newId();
      const resource2 = newId();

      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.MCPSERVER,
        resource1,
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.MCPSERVER,
        resource2,
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.GROUP,
        groupId,
        ResourceType.MCPSERVER,
        resource1,
        PermissionBits.EDIT,
        grantedById,
      );

      const permissionsMap = await methods.getEffectivePermissionsForResources(
        [
          { principalType: PrincipalType.USER, principalId: userId },
          { principalType: PrincipalType.GROUP, principalId: groupId },
        ],
        ResourceType.MCPSERVER,
        [resource1, resource2],
      );

      expect(permissionsMap.size).toBe(2);
      expect(permissionsMap.get(resource1)).toBe(PermissionBits.VIEW | PermissionBits.EDIT);
      expect(permissionsMap.get(resource2)).toBe(PermissionBits.VIEW);
    });

    test('should handle empty resource list', async () => {
      const permissionsMap = await methods.getEffectivePermissionsForResources(
        [{ principalType: PrincipalType.USER, principalId: userId }],
        ResourceType.MCPSERVER,
        [],
      );
      expect(permissionsMap.size).toBe(0);
    });

    test('should handle resources with no permissions', async () => {
      const resource1 = newId();
      const resource2 = newId();

      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.MCPSERVER,
        resource1,
        PermissionBits.VIEW,
        grantedById,
      );

      const permissionsMap = await methods.getEffectivePermissionsForResources(
        [{ principalType: PrincipalType.USER, principalId: userId }],
        ResourceType.MCPSERVER,
        [resource1, resource2],
      );
      expect(permissionsMap.size).toBe(1);
      expect(permissionsMap.get(resource1)).toBe(PermissionBits.VIEW);
      expect(permissionsMap.get(resource2)).toBeUndefined();
    });

    test('should include public permissions in batch query', async () => {
      const resource1 = newId();
      const resource2 = newId();

      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.MCPSERVER,
        resource1,
        PermissionBits.VIEW | PermissionBits.EDIT,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.PUBLIC,
        null,
        ResourceType.MCPSERVER,
        resource2,
        PermissionBits.VIEW,
        grantedById,
      );

      const permissionsMap = await methods.getEffectivePermissionsForResources(
        [
          { principalType: PrincipalType.USER, principalId: userId },
          { principalType: PrincipalType.PUBLIC },
        ],
        ResourceType.MCPSERVER,
        [resource1, resource2],
      );

      expect(permissionsMap.size).toBe(2);
      expect(permissionsMap.get(resource1)).toBe(PermissionBits.VIEW | PermissionBits.EDIT);
      expect(permissionsMap.get(resource2)).toBe(PermissionBits.VIEW);
    });

    test('should handle large batch efficiently', async () => {
      const resources = Array.from({ length: 50 }, () => newId());

      for (let i = 0; i < 30; i++) {
        await methods.grantPermission(
          PrincipalType.USER,
          userId,
          ResourceType.MCPSERVER,
          resources[i],
          PermissionBits.VIEW,
          grantedById,
        );
      }
      for (let i = 20; i < 40; i++) {
        await methods.grantPermission(
          PrincipalType.GROUP,
          groupId,
          ResourceType.MCPSERVER,
          resources[i],
          PermissionBits.EDIT,
          grantedById,
        );
      }

      const permissionsMap = await methods.getEffectivePermissionsForResources(
        [
          { principalType: PrincipalType.USER, principalId: userId },
          { principalType: PrincipalType.GROUP, principalId: groupId },
        ],
        ResourceType.MCPSERVER,
        resources,
      );

      expect(permissionsMap.size).toBe(40);
      for (let i = 0; i < 20; i++) {
        expect(permissionsMap.get(resources[i])).toBe(PermissionBits.VIEW);
      }
      for (let i = 20; i < 30; i++) {
        expect(permissionsMap.get(resources[i])).toBe(PermissionBits.VIEW | PermissionBits.EDIT);
      }
      for (let i = 30; i < 40; i++) {
        expect(permissionsMap.get(resources[i])).toBe(PermissionBits.EDIT);
      }
      for (let i = 40; i < 50; i++) {
        expect(permissionsMap.get(resources[i])).toBeUndefined();
      }
    });
  });

  describe('deleteAclEntries', () => {
    test('should delete entries matching the filter', async () => {
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.MCPSERVER,
        resourceId,
        PermissionBits.EDIT,
        grantedById,
      );

      const result = await methods.deleteAclEntries({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.AGENT,
      });

      expect(result.deletedCount).toBe(1);
      expect(await countByPrincipal(userId)).toBe(1);
    });

    test('should delete all entries when filter matches multiple', async () => {
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        newId(),
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        newId(),
        PermissionBits.EDIT,
        grantedById,
      );

      const result = await methods.deleteAclEntries({
        principalType: PrincipalType.USER,
        principalId: userId,
      });
      expect(result.deletedCount).toBe(2);
    });

    test('should delete entries matching a resourceId $in filter', async () => {
      const resA = newId();
      const resB = newId();
      const resC = newId();
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.MCPSERVER,
        resA,
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.MCPSERVER,
        resB,
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.MCPSERVER,
        resC,
        PermissionBits.VIEW,
        grantedById,
      );

      const result = await methods.deleteAclEntries({
        resourceType: ResourceType.MCPSERVER,
        resourceId: { $in: [resA, resB] },
      });
      expect(result.deletedCount).toBe(2);
      expect(await countByPrincipal(userId)).toBe(1);
    });

    test('should delete entries matching a $or filter', async () => {
      const roleName = 'admin';
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.ROLE,
        roleName,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
        grantedById,
      );

      const result = await methods.deleteAclEntries({
        $or: [
          {
            principalType: PrincipalType.USER,
            principalId: userId,
            resourceType: ResourceType.AGENT,
            resourceId,
          },
          {
            principalType: PrincipalType.ROLE,
            principalId: roleName,
            resourceType: ResourceType.AGENT,
            resourceId,
          },
        ],
      });
      expect(result.deletedCount).toBe(2);
    });

    test('should return zero deletedCount when no match', async () => {
      const result = await methods.deleteAclEntries({ principalId: newId() });
      expect(result.deletedCount).toBe(0);
    });
  });

  describe('bulkWriteAclEntries', () => {
    test('should perform bulk inserts', async () => {
      const res1 = newId();
      const res2 = newId();

      const result = await methods.bulkWriteAclEntries([
        {
          insertOne: {
            document: {
              principalType: PrincipalType.USER,
              principalId: userId,
              principalModel: PrincipalModel.USER,
              resourceType: ResourceType.AGENT,
              resourceId: res1,
              permBits: PermissionBits.VIEW,
              grantedBy: grantedById,
              grantedAt: new Date(),
            },
          },
        },
        {
          insertOne: {
            document: {
              principalType: PrincipalType.USER,
              principalId: userId,
              principalModel: PrincipalModel.USER,
              resourceType: ResourceType.AGENT,
              resourceId: res2,
              permBits: PermissionBits.EDIT,
              grantedBy: grantedById,
              grantedAt: new Date(),
            },
          },
        },
      ]);

      expect(result.insertedCount).toBe(2);
      expect(await countByPrincipal(userId)).toBe(2);
    });

    test('should perform bulk updates ($set on match)', async () => {
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
        grantedById,
      );

      const result = await methods.bulkWriteAclEntries([
        {
          updateOne: {
            filter: {
              principalType: PrincipalType.USER,
              principalId: userId,
              resourceType: ResourceType.AGENT,
              resourceId,
            },
            update: { $set: { permBits: PermissionBits.VIEW | PermissionBits.EDIT } },
          },
        },
      ]);

      expect(result.matchedCount).toBe(1);
      expect(result.modifiedCount).toBe(1);
      const entries = await methods.findEntriesByPrincipal(PrincipalType.USER, userId);
      expect(entries[0]?.permBits).toBe(PermissionBits.VIEW | PermissionBits.EDIT);
    });

    test('should upsert (insert-if-absent) via updateOne with $setOnInsert', async () => {
      const res = newId();
      const result = await methods.bulkWriteAclEntries([
        {
          updateOne: {
            filter: {
              principalType: PrincipalType.USER,
              principalId: userId,
              resourceType: ResourceType.REMOTE_AGENT,
              resourceId: res,
            },
            update: {
              $setOnInsert: {
                principalType: PrincipalType.USER,
                principalId: userId,
                principalModel: PrincipalModel.USER,
                resourceType: ResourceType.REMOTE_AGENT,
                resourceId: res,
                permBits: PermissionBits.VIEW | PermissionBits.EDIT,
                grantedBy: grantedById,
                grantedAt: new Date(),
              },
            },
            upsert: true,
          },
        },
      ]);

      expect(result.upsertedCount).toBe(1);
      const entries = await methods.findEntriesByResource(ResourceType.REMOTE_AGENT, res);
      expect(entries).toHaveLength(1);
      expect(entries[0].permBits).toBe(PermissionBits.VIEW | PermissionBits.EDIT);

      /** A second upsert against the same tuple matches and does not duplicate. */
      const second = await methods.bulkWriteAclEntries([
        {
          updateOne: {
            filter: {
              principalType: PrincipalType.USER,
              principalId: userId,
              resourceType: ResourceType.REMOTE_AGENT,
              resourceId: res,
            },
            update: {
              $setOnInsert: {
                principalType: PrincipalType.USER,
                principalId: userId,
                resourceType: ResourceType.REMOTE_AGENT,
                resourceId: res,
                permBits: PermissionBits.VIEW,
                grantedBy: grantedById,
              },
            },
            upsert: true,
          },
        },
      ]);
      expect(second.matchedCount).toBe(1);
      expect(second.upsertedCount).toBe(0);
      expect(await methods.findEntriesByResource(ResourceType.REMOTE_AGENT, res)).toHaveLength(1);
    });
  });

  describe('findPublicResourceIds', () => {
    test('should find resources with public VIEW access', async () => {
      const publicRes1 = newId();
      const publicRes2 = newId();
      const privateRes = newId();

      await methods.grantPermission(
        PrincipalType.PUBLIC,
        null,
        ResourceType.AGENT,
        publicRes1,
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.PUBLIC,
        null,
        ResourceType.AGENT,
        publicRes2,
        PermissionBits.VIEW | PermissionBits.EDIT,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        privateRes,
        PermissionBits.VIEW,
        grantedById,
      );

      const publicIds = await methods.findPublicResourceIds(
        ResourceType.AGENT,
        PermissionBits.VIEW,
      );
      expect(publicIds).toHaveLength(2);
      expect(publicIds.map((id) => id.toString()).sort()).toEqual([publicRes1, publicRes2].sort());
    });

    test('should filter by required permission bits', async () => {
      const viewOnly = newId();
      const viewEdit = newId();

      await methods.grantPermission(
        PrincipalType.PUBLIC,
        null,
        ResourceType.AGENT,
        viewOnly,
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.PUBLIC,
        null,
        ResourceType.AGENT,
        viewEdit,
        PermissionBits.VIEW | PermissionBits.EDIT,
        grantedById,
      );

      const editableIds = await methods.findPublicResourceIds(
        ResourceType.AGENT,
        PermissionBits.EDIT,
      );
      expect(editableIds).toHaveLength(1);
      expect(editableIds[0].toString()).toBe(viewEdit);
    });

    test('should return empty array when no public resources exist', async () => {
      const ids = await methods.findPublicResourceIds(ResourceType.AGENT, PermissionBits.VIEW);
      expect(ids).toEqual([]);
    });

    test('should filter by resource type', async () => {
      const agentRes = newId();
      const mcpRes = newId();

      await methods.grantPermission(
        PrincipalType.PUBLIC,
        null,
        ResourceType.AGENT,
        agentRes,
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.PUBLIC,
        null,
        ResourceType.MCPSERVER,
        mcpRes,
        PermissionBits.VIEW,
        grantedById,
      );

      const agentIds = await methods.findPublicResourceIds(ResourceType.AGENT, PermissionBits.VIEW);
      expect(agentIds).toHaveLength(1);
      expect(agentIds[0].toString()).toBe(agentRes);
    });
  });

  describe('typed aggregation replacements', () => {
    test('getResourcePermissionsPrincipals joins user, group and role info', async () => {
      const ownerId = await seedUser(t.db, {
        name: 'Owner',
        username: 'owner',
        email: 'owner@x.io',
      });
      const res = newId();

      await methods.grantPermission(
        PrincipalType.USER,
        ownerId,
        ResourceType.AGENT,
        res,
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.ROLE,
        'admin',
        ResourceType.AGENT,
        res,
        PermissionBits.VIEW,
        grantedById,
      );
      await methods.grantPermission(
        PrincipalType.PUBLIC,
        null,
        ResourceType.AGENT,
        res,
        PermissionBits.VIEW,
        grantedById,
      );

      const principals = await methods.getResourcePermissionsPrincipals(ResourceType.AGENT, res);
      expect(principals).toHaveLength(3);

      const userEntry = principals.find((p) => p.principalType === PrincipalType.USER);
      expect(userEntry?.userInfo?._id).toBe(ownerId);
      expect(userEntry?.userInfo?.name).toBe('Owner');
      expect(userEntry?.userInfo?.email).toBe('owner@x.io');

      const roleEntry = principals.find((p) => p.principalType === PrincipalType.ROLE);
      expect(roleEntry?.principalId).toBe('admin');
      expect(roleEntry?.userInfo).toBeUndefined();

      const publicEntry = principals.find((p) => p.principalType === PrincipalType.PUBLIC);
      expect(publicEntry?.userInfo).toBeUndefined();
      expect(publicEntry?.groupInfo).toBeUndefined();
    });

    test('findResourceOwnersWithUser returns USER SHARE-holders with joined user info', async () => {
      const ownerId = await seedUser(t.db, { name: 'Sharer', email: 'sharer@x.io' });
      const viewerId = newId();
      const res = newId();

      await methods.grantPermission(
        PrincipalType.USER,
        ownerId,
        ResourceType.AGENT,
        res,
        PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE,
        grantedById,
      );
      /** VIEW-only user must be excluded (lacks SHARE). */
      await methods.grantPermission(
        PrincipalType.USER,
        viewerId,
        ResourceType.AGENT,
        res,
        PermissionBits.VIEW,
        grantedById,
      );

      const owners = await methods.findResourceOwnersWithUser(
        ResourceType.AGENT,
        res,
        PermissionBits.SHARE,
      );
      expect(owners).toHaveLength(1);
      expect(owners[0].principalId).toBe(ownerId);
      expect(owners[0].userInfo?.name).toBe('Sharer');
    });

    test('getFirstResourceOwners returns the oldest-granted owner per resource', async () => {
      const owner1 = await seedUser(t.db);
      const owner2 = await seedUser(t.db);
      const res = newId();
      const OWNER_BITS =
        PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE;

      /** owner1 granted first (older granted_at). */
      await insertAcl({
        principalType: PrincipalType.USER,
        principalId: owner1,
        principalModel: PrincipalModel.USER,
        resourceType: ResourceType.AGENT,
        resourceId: res,
        permBits: OWNER_BITS,
        grantedAt: new Date('2020-01-01T00:00:00.000Z'),
      });
      await insertAcl({
        principalType: PrincipalType.USER,
        principalId: owner2,
        principalModel: PrincipalModel.USER,
        resourceType: ResourceType.AGENT,
        resourceId: res,
        permBits: OWNER_BITS,
        grantedAt: new Date('2021-01-01T00:00:00.000Z'),
      });

      const owners = await methods.getFirstResourceOwners(ResourceType.AGENT, [res], OWNER_BITS);
      expect(owners).toHaveLength(1);
      expect(owners[0].resourceId).toBe(res);
      expect(owners[0].principalId).toBe(owner1);
    });

    test('getFirstResourceOwners returns empty for an empty resource list', async () => {
      const owners = await methods.getFirstResourceOwners(ResourceType.AGENT, [], 15);
      expect(owners).toEqual([]);
    });
  });

  /**
   * Application-layer bitwise filtering: every ACL read filters `permBits` via
   * `permissionBitSupersets`. These cases verify superset semantics — a query for bit B matches
   * entries whose `permBits` are a superset of B, and not subset/disjoint entries.
   */
  describe('Application-layer bitwise filtering', () => {
    describe('hasPermission', () => {
      test('returns true when entry has exact required bit', async () => {
        await methods.grantPermission(
          PrincipalType.USER,
          userId,
          ResourceType.AGENT,
          resourceId,
          PermissionBits.VIEW,
          grantedById,
        );
        expect(
          await methods.hasPermission(
            [{ principalType: PrincipalType.USER, principalId: userId }],
            ResourceType.AGENT,
            resourceId,
            PermissionBits.VIEW,
          ),
        ).toBe(true);
      });

      test('returns true when entry has superset of required bits', async () => {
        await methods.grantPermission(
          PrincipalType.USER,
          userId,
          ResourceType.AGENT,
          resourceId,
          PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE,
          grantedById,
        );
        expect(
          await methods.hasPermission(
            [{ principalType: PrincipalType.USER, principalId: userId }],
            ResourceType.AGENT,
            resourceId,
            PermissionBits.VIEW | PermissionBits.EDIT,
          ),
        ).toBe(true);
      });

      test('returns false when entry has only subset of required bits', async () => {
        await methods.grantPermission(
          PrincipalType.USER,
          userId,
          ResourceType.AGENT,
          resourceId,
          PermissionBits.VIEW,
          grantedById,
        );
        expect(
          await methods.hasPermission(
            [{ principalType: PrincipalType.USER, principalId: userId }],
            ResourceType.AGENT,
            resourceId,
            PermissionBits.VIEW | PermissionBits.EDIT,
          ),
        ).toBe(false);
      });

      test('returns false when no entries match', async () => {
        expect(
          await methods.hasPermission(
            [{ principalType: PrincipalType.USER, principalId: userId }],
            ResourceType.AGENT,
            resourceId,
            PermissionBits.VIEW,
          ),
        ).toBe(false);
      });
    });

    describe('findAccessibleResources', () => {
      test('returns deduplicated resource IDs across multiple matching entries', async () => {
        const shared = newId();
        await methods.grantPermission(
          PrincipalType.USER,
          userId,
          ResourceType.AGENT,
          shared,
          PermissionBits.VIEW,
          grantedById,
        );
        await methods.grantPermission(
          PrincipalType.GROUP,
          groupId,
          ResourceType.AGENT,
          shared,
          PermissionBits.VIEW | PermissionBits.EDIT,
          grantedById,
        );

        const result = await methods.findAccessibleResources(
          [
            { principalType: PrincipalType.USER, principalId: userId },
            { principalType: PrincipalType.GROUP, principalId: groupId },
          ],
          ResourceType.AGENT,
          PermissionBits.VIEW,
        );
        expect(result).toHaveLength(1);
        expect(result[0].toString()).toBe(shared);
      });

      test('excludes resources whose entries only hold subset bits', async () => {
        const viewOnly = newId();
        const viewEdit = newId();
        await methods.grantPermission(
          PrincipalType.USER,
          userId,
          ResourceType.AGENT,
          viewOnly,
          PermissionBits.VIEW,
          grantedById,
        );
        await methods.grantPermission(
          PrincipalType.USER,
          userId,
          ResourceType.AGENT,
          viewEdit,
          PermissionBits.VIEW | PermissionBits.EDIT,
          grantedById,
        );

        const result = await methods.findAccessibleResources(
          [{ principalType: PrincipalType.USER, principalId: userId }],
          ResourceType.AGENT,
          PermissionBits.EDIT,
        );
        expect(result).toHaveLength(1);
        expect(result[0].toString()).toBe(viewEdit);
      });
    });

    describe('findPublicResourceIds', () => {
      test('deduplicates when duplicate public entries exist for the same resource', async () => {
        const shared = newId();
        await insertAcl({
          principalType: PrincipalType.PUBLIC,
          principalId: null,
          principalModel: null,
          resourceType: ResourceType.AGENT,
          resourceId: shared,
          permBits: PermissionBits.VIEW,
        });
        await insertAcl({
          principalType: PrincipalType.PUBLIC,
          principalId: null,
          principalModel: null,
          resourceType: ResourceType.AGENT,
          resourceId: shared,
          permBits: PermissionBits.VIEW | PermissionBits.EDIT,
        });

        const result = await methods.findPublicResourceIds(ResourceType.AGENT, PermissionBits.VIEW);
        expect(result).toHaveLength(1);
        expect(result[0].toString()).toBe(shared);
      });
    });

    describe('getSoleOwnedResourceIds', () => {
      test('returns resources where the user is the only DELETE holder', async () => {
        const soleRes = newId();
        await methods.grantPermission(
          PrincipalType.USER,
          userId,
          ResourceType.AGENT,
          soleRes,
          PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE,
          grantedById,
        );

        const result = await methods.getSoleOwnedResourceIds(userId, ResourceType.AGENT);
        expect(result).toHaveLength(1);
        expect(result[0].toString()).toBe(soleRes);
      });

      test('excludes resources where another principal also holds DELETE', async () => {
        const sharedRes = newId();
        await methods.grantPermission(
          PrincipalType.USER,
          userId,
          ResourceType.AGENT,
          sharedRes,
          PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE,
          grantedById,
        );
        await methods.grantPermission(
          PrincipalType.GROUP,
          groupId,
          ResourceType.AGENT,
          sharedRes,
          PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE,
          grantedById,
        );

        const result = await methods.getSoleOwnedResourceIds(userId, ResourceType.AGENT);
        expect(result).toHaveLength(0);
      });

      test('ignores other principals that lack the DELETE bit', async () => {
        const soleRes = newId();
        await methods.grantPermission(
          PrincipalType.USER,
          userId,
          ResourceType.AGENT,
          soleRes,
          PermissionBits.VIEW | PermissionBits.DELETE,
          grantedById,
        );
        await methods.grantPermission(
          PrincipalType.GROUP,
          groupId,
          ResourceType.AGENT,
          soleRes,
          PermissionBits.VIEW,
          grantedById,
        );

        const result = await methods.getSoleOwnedResourceIds(userId, ResourceType.AGENT);
        expect(result).toHaveLength(1);
        expect(result[0].toString()).toBe(soleRes);
      });

      test('excludes resources where the user entry lacks DELETE', async () => {
        const noDelete = newId();
        await methods.grantPermission(
          PrincipalType.USER,
          userId,
          ResourceType.AGENT,
          noDelete,
          PermissionBits.VIEW | PermissionBits.EDIT,
          grantedById,
        );

        const result = await methods.getSoleOwnedResourceIds(userId, ResourceType.AGENT);
        expect(result).toHaveLength(0);
      });

      test('handles an array of resource types', async () => {
        const agentRes = newId();
        const mcpRes = newId();
        await methods.grantPermission(
          PrincipalType.USER,
          userId,
          ResourceType.AGENT,
          agentRes,
          PermissionBits.VIEW | PermissionBits.DELETE,
          grantedById,
        );
        await methods.grantPermission(
          PrincipalType.USER,
          userId,
          ResourceType.MCPSERVER,
          mcpRes,
          PermissionBits.VIEW | PermissionBits.DELETE,
          grantedById,
        );

        const result = await methods.getSoleOwnedResourceIds(userId, [
          ResourceType.AGENT,
          ResourceType.MCPSERVER,
        ]);
        expect(result).toHaveLength(2);
        expect(result.map((id) => id.toString()).sort()).toEqual([agentRes, mcpRes].sort());
      });

      test('returns empty array when no owned entries exist', async () => {
        const result = await methods.getSoleOwnedResourceIds(userId, ResourceType.AGENT);
        expect(result).toEqual([]);
      });
    });
  });

  /**
   * Focused unit tests for the `permissionBitSupersets` helper — the single point of correctness
   * for every ACL read path (`permBits IN permissionBitSupersets(X)`). Pure function, no DB.
   */
  describe('permissionBitSupersets', () => {
    test('requiredBits=0 matches every permBits value in [0, 15]', () => {
      const result = permissionBitSupersets(0);
      expect(result).toHaveLength(16);
      expect([...result].sort((a, b) => a - b)).toEqual([
        0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
      ]);
    });

    test('requiredBits=15 (all four bits) matches only [15]', () => {
      const result = permissionBitSupersets(
        PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE,
      );
      expect([...result].sort((a, b) => a - b)).toEqual([15]);
    });

    test('every returned value is a bitwise superset of requiredBits', () => {
      for (const required of [
        PermissionBits.VIEW,
        PermissionBits.EDIT,
        PermissionBits.DELETE,
        PermissionBits.SHARE,
        PermissionBits.VIEW | PermissionBits.EDIT,
        PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE,
      ]) {
        const result = permissionBitSupersets(required);
        for (const v of result) {
          expect((v & required) === required).toBe(true);
        }
      }
    });

    test('returns exactly the values satisfying superset semantics', () => {
      for (let required = 0; required <= 15; required++) {
        const expected: number[] = [];
        for (let v = 0; v <= 15; v++) {
          if ((v & required) === required) {
            expected.push(v);
          }
        }
        expect([...permissionBitSupersets(required)].sort((a, b) => a - b)).toEqual(expected);
      }
    });

    test('memoizes: repeat calls return the same frozen reference', () => {
      const first = permissionBitSupersets(PermissionBits.SHARE);
      const second = permissionBitSupersets(PermissionBits.SHARE);
      expect(second).toBe(first);
      expect(Object.isFrozen(first)).toBe(true);
    });

    test('frozen result throws on mutation attempts in strict mode', () => {
      const result = permissionBitSupersets(PermissionBits.VIEW);
      expect(() => {
        (result as number[]).push(99);
      }).toThrow(TypeError);
    });

    describe('rejection of out-of-range inputs (cache-growth safety)', () => {
      const MAX =
        PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE;
      const FIRST_TRUNCATED_32_BIT_VALUE = 2 ** 32;
      const SHARED_EMPTY = permissionBitSupersets(MAX + 1);

      test('returns a frozen empty array for requiredBits above MAX_PERM_BITS', () => {
        expect(permissionBitSupersets(MAX + 1)).toEqual([]);
        expect(Object.isFrozen(permissionBitSupersets(MAX + 1))).toBe(true);
      });

      test('returns the same shared empty instance for every rejected input', () => {
        expect(permissionBitSupersets(MAX + 1)).toBe(SHARED_EMPTY);
        expect(permissionBitSupersets(MAX + 100)).toBe(SHARED_EMPTY);
        expect(permissionBitSupersets(-1)).toBe(SHARED_EMPTY);
        expect(permissionBitSupersets(FIRST_TRUNCATED_32_BIT_VALUE)).toBe(SHARED_EMPTY);
        expect(permissionBitSupersets(FIRST_TRUNCATED_32_BIT_VALUE * 2)).toBe(SHARED_EMPTY);
        expect(permissionBitSupersets(Number.MAX_SAFE_INTEGER)).toBe(SHARED_EMPTY);
        expect(permissionBitSupersets(NaN)).toBe(SHARED_EMPTY);
        expect(permissionBitSupersets(1.5)).toBe(SHARED_EMPTY);
      });

      test('rejects large integers that truncate to in-range 32-bit values', () => {
        expect(FIRST_TRUNCATED_32_BIT_VALUE & ~MAX).toBe(0);
        expect(permissionBitSupersets(FIRST_TRUNCATED_32_BIT_VALUE)).toBe(SHARED_EMPTY);
        expect(permissionBitSupersets(FIRST_TRUNCATED_32_BIT_VALUE + PermissionBits.VIEW)).toBe(
          SHARED_EMPTY,
        );
      });

      test('rejects inputs with bits above MAX_PERM_BITS even if some in-range bits are set', () => {
        expect(permissionBitSupersets(MAX + PermissionBits.VIEW)).toBe(SHARED_EMPTY);
      });

      test('does NOT cache rejected inputs (reference identity)', () => {
        const ref = permissionBitSupersets(MAX + 1);
        for (let i = 0; i < 1000; i++) {
          expect(permissionBitSupersets(MAX + 1 + i)).toBe(ref);
        }
        for (let i = 0; i < 1000; i++) {
          expect(permissionBitSupersets(-(i + 1))).toBe(ref);
        }
      });

      test('does NOT call `supersetCache.set` for rejected inputs (Map-write probe)', () => {
        const setSpy = jest.spyOn(Map.prototype, 'set');
        try {
          const before = setSpy.mock.calls.length;
          for (let i = 0; i < 500; i++) {
            permissionBitSupersets(MAX + 1 + i);
            permissionBitSupersets(FIRST_TRUNCATED_32_BIT_VALUE + i);
            permissionBitSupersets(-(i + 1));
            permissionBitSupersets(i + 0.5);
          }
          const delta = setSpy.mock.calls.length - before;
          expect(delta).toBe(0);
        } finally {
          setSpy.mockRestore();
        }
      });

      test('in-range inputs are still cached normally (memoized reference)', () => {
        const first = permissionBitSupersets(PermissionBits.EDIT);
        const second = permissionBitSupersets(PermissionBits.EDIT);
        expect(second).toBe(first);
        expect(Object.isFrozen(first)).toBe(true);
        expect(first).not.toBe(SHARED_EMPTY);
      });
    });
  });
});
