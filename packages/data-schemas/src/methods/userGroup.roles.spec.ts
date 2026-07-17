import mongoose from 'mongoose';
import { eq } from 'drizzle-orm';
import { PrincipalType } from 'librechat-data-provider';

import type { TestDb } from '~/testing';

import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { getInsertTenantId, newId, setDbForTests } from '~/db';
import { createUserGroupMethods } from './userGroup';
import { groups, roles, users } from '~/db/schema';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let t: TestDb;
let methods: ReturnType<typeof createUserGroupMethods>;

/** Inserts a real `groups` row and returns it (`.id` is the uuid primary key). */
async function seedGroup(data: {
  name: string;
  source?: 'local' | 'entra';
  memberIds?: string[];
  idOnTheSource?: string;
  description?: string;
}): Promise<typeof groups.$inferSelect> {
  const [row] = await t.db
    .insert(groups)
    .values({
      id: newId(),
      name: data.name,
      source: data.source ?? 'local',
      memberIds: data.memberIds ?? [],
      idOnTheSource: data.idOnTheSource,
      description: data.description,
      tenantId: getInsertTenantId(),
    })
    .returning();
  return row;
}

/** Inserts a real `roles` row. */
async function seedRole(name: string, description?: string): Promise<void> {
  await t.db.insert(roles).values({
    id: newId(),
    name,
    description: description ?? '',
    tenantId: getInsertTenantId(),
  });
}

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
  methods = createUserGroupMethods(mongoose);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
});

describe('Role-based Permissions Integration', () => {
  describe('getUserPrincipals with roles', () => {
    test('should include role principal for user with role', async () => {
      const adminUserId = await seedUser(t.db, {
        name: 'Admin User',
        email: 'admin@test.com',
        provider: 'local',
        role: 'admin',
      });

      const principals = await methods.getUserPrincipals({ userId: adminUserId });

      expect(principals).toHaveLength(3);

      const userPrincipal = principals.find((p) => p.principalType === PrincipalType.USER);
      const rolePrincipal = principals.find((p) => p.principalType === PrincipalType.ROLE);
      const publicPrincipal = principals.find((p) => p.principalType === PrincipalType.PUBLIC);

      expect(userPrincipal).toBeDefined();
      expect(userPrincipal?.principalId?.toString()).toBe(adminUserId);

      expect(rolePrincipal).toBeDefined();
      expect(rolePrincipal?.principalType).toBe(PrincipalType.ROLE);
      expect(rolePrincipal?.principalId).toBe('admin');

      expect(publicPrincipal).toBeDefined();
      expect(publicPrincipal?.principalType).toBe(PrincipalType.PUBLIC);
      expect(publicPrincipal?.principalId).toBeUndefined();
    });

    test('should not include role principal for user without role', async () => {
      /** `role` is NOT NULL in PG; an empty string is the "no role" fixture. */
      const regularUserId = await seedUser(t.db, {
        name: 'Regular User',
        email: 'user@test.com',
        provider: 'local',
        role: '',
      });

      const principals = await methods.getUserPrincipals({ userId: regularUserId });

      expect(principals).toHaveLength(2);

      const rolePrincipal = principals.find((p) => p.principalType === PrincipalType.ROLE);
      expect(rolePrincipal).toBeUndefined();
    });

    test('should include all principal types for user with role and groups', async () => {
      const userId = await seedUser(t.db, {
        name: 'Complete User',
        email: 'complete@test.com',
        provider: 'local',
        role: 'moderator',
      });

      const group1 = await seedGroup({ name: 'Group 1', source: 'local', memberIds: [userId] });
      const group2 = await seedGroup({ name: 'Group 2', source: 'local', memberIds: [userId] });

      const principals = await methods.getUserPrincipals({ userId });

      expect(principals).toHaveLength(5);

      const principalTypes = principals.map((p) => p.principalType);
      expect(principalTypes).toContain(PrincipalType.USER);
      expect(principalTypes).toContain(PrincipalType.ROLE);
      expect(principalTypes).toContain(PrincipalType.GROUP);
      expect(principalTypes).toContain(PrincipalType.PUBLIC);

      const rolePrincipal = principals.find((p) => p.principalType === PrincipalType.ROLE);
      expect(rolePrincipal?.principalId).toBe('moderator');

      const groupPrincipals = principals.filter((p) => p.principalType === PrincipalType.GROUP);
      expect(groupPrincipals).toHaveLength(2);
      const groupIds = groupPrincipals.map((p) => p.principalId?.toString());
      expect(groupIds).toContain(group1.id);
      expect(groupIds).toContain(group2.id);
    });

    test('should handle different role values', async () => {
      const testCases = [
        { role: 'admin', expected: 'admin' },
        { role: 'moderator', expected: 'moderator' },
        { role: 'editor', expected: 'editor' },
        { role: 'viewer', expected: 'viewer' },
        { role: 'custom_role', expected: 'custom_role' },
      ];

      for (const testCase of testCases) {
        const userId = await seedUser(t.db, {
          name: `User with ${testCase.role}`,
          email: `${testCase.role}@test.com`,
          provider: 'local',
          role: testCase.role,
        });

        const principals = await methods.getUserPrincipals({ userId });
        const rolePrincipal = principals.find((p) => p.principalType === PrincipalType.ROLE);

        expect(rolePrincipal).toBeDefined();
        expect(rolePrincipal?.principalId).toBe(testCase.expected);
      }
    });
  });

  describe('searchPrincipals with role support', () => {
    beforeEach(async () => {
      await seedRole('admin', 'Administrator role');
      await seedRole('moderator', 'Moderator role');
      await seedRole('editor', 'Editor role');
      await seedRole('viewer', 'Viewer role');
      await seedRole('guest', 'Guest role');

      await seedUser(t.db, {
        name: 'Admin User',
        email: 'admin@test.com',
        username: 'adminuser',
        provider: 'local',
        role: 'admin',
      });
      await seedUser(t.db, {
        name: 'Moderator User',
        email: 'moderator@test.com',
        username: 'moduser',
        provider: 'local',
        role: 'moderator',
      });

      await seedGroup({ name: 'Admin Group', source: 'local', memberIds: [] });
      await seedGroup({ name: 'Moderator Group', source: 'local', memberIds: [] });
    });

    test('should search for roles when Role model exists', async () => {
      const results = await methods.searchPrincipals('admin');

      const roleResults = results.filter((r) => r.type === PrincipalType.ROLE);
      const userResults = results.filter((r) => r.type === PrincipalType.USER);
      const groupResults = results.filter((r) => r.type === PrincipalType.GROUP);

      expect(roleResults).toHaveLength(1);
      expect(roleResults[0].id).toBe('admin');
      expect(roleResults[0].name).toBe('admin');
      expect(roleResults[0].type).toBe(PrincipalType.ROLE);

      expect(userResults.some((u) => u.name === 'Admin User')).toBe(true);
      expect(groupResults.some((g) => g.name === 'Admin Group')).toBe(true);
    });

    test('should filter search results by role type', async () => {
      const results = await methods.searchPrincipals('mod', 10, [PrincipalType.ROLE]);

      expect(results.every((r) => r.type === PrincipalType.ROLE)).toBe(true);
      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('moderator');
    });

    test('should respect limit for role search', async () => {
      for (let i = 0; i < 10; i++) {
        await seedRole(`testrole${i}`);
      }

      const results = await methods.searchPrincipals('testrole', 5, [PrincipalType.ROLE]);

      expect(results).toHaveLength(5);
      expect(results.every((r) => r.type === PrincipalType.ROLE)).toBe(true);
    });

    test('should search across all principal types', async () => {
      const results = await methods.searchPrincipals('mod');

      const types = new Set(results.map((r) => r.type));
      expect(types.has(PrincipalType.ROLE)).toBe(true);
      expect(types.has(PrincipalType.USER)).toBe(true);
      expect(types.has(PrincipalType.GROUP)).toBe(true);

      expect(results.some((r) => r.type === PrincipalType.ROLE && r.name === 'moderator')).toBe(
        true,
      );
      expect(
        results.some((r) => r.type === PrincipalType.USER && r.name === 'Moderator User'),
      ).toBe(true);
      expect(
        results.some((r) => r.type === PrincipalType.GROUP && r.name === 'Moderator Group'),
      ).toBe(true);
    });

    test('should handle case-insensitive role search', async () => {
      const results = await methods.searchPrincipals('ADMIN', 10, [PrincipalType.ROLE]);

      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('admin');
    });

    test('should return empty array for no role matches', async () => {
      const results = await methods.searchPrincipals('nonexistentrole', 10, [PrincipalType.ROLE]);

      expect(results).toEqual([]);
    });
  });

  describe('Role principals in complex scenarios', () => {
    test('should handle user role changes', async () => {
      const userId = await seedUser(t.db, {
        name: 'Changing User',
        email: 'change@test.com',
        provider: 'local',
        role: 'viewer',
      });

      let principals = await methods.getUserPrincipals({ userId });
      let rolePrincipal = principals.find((p) => p.principalType === PrincipalType.ROLE);
      expect(rolePrincipal?.principalId).toBe('viewer');

      await t.db.update(users).set({ role: 'editor' }).where(eq(users.id, userId));

      principals = await methods.getUserPrincipals({ userId });
      rolePrincipal = principals.find((p) => p.principalType === PrincipalType.ROLE);
      expect(rolePrincipal?.principalId).toBe('editor');
    });

    test('should handle user role removal', async () => {
      const userId = await seedUser(t.db, {
        name: 'Demoted User',
        email: 'demoted@test.com',
        provider: 'local',
        role: 'admin',
      });

      let principals = await methods.getUserPrincipals({ userId });
      expect(principals).toHaveLength(3);

      /** `role` is NOT NULL in PG; empty string is the "role removed" fixture. */
      await t.db.update(users).set({ role: '' }).where(eq(users.id, userId));

      principals = await methods.getUserPrincipals({ userId });
      expect(principals).toHaveLength(2);
      const rolePrincipal = principals.find((p) => p.principalType === PrincipalType.ROLE);
      expect(rolePrincipal).toBeUndefined();
    });

    test('should handle empty or whitespace role values', async () => {
      const testCases = [
        { role: '', expected: false },
        { role: undefined, expected: true, expectedRole: 'USER' },
        { role: '   ', expected: false },
        { role: 'valid_role', expected: true, expectedRole: 'valid_role' },
      ];

      let index = 0;
      for (const testCase of testCases) {
        index += 1;
        const overrides: { name: string; email: string; provider: string; role?: string } = {
          name: `User ${index}`,
          email: `test${index}@test.com`,
          provider: 'local',
        };
        if (testCase.role !== undefined) {
          overrides.role = testCase.role;
        }

        const userId = await seedUser(t.db, overrides);

        const principals = await methods.getUserPrincipals({ userId });
        const rolePrincipal = principals.find((p) => p.principalType === PrincipalType.ROLE);

        if (testCase.expected) {
          expect(rolePrincipal).toBeDefined();
          expect(rolePrincipal?.principalId).toBe(testCase.expectedRole);
        } else {
          expect(rolePrincipal).toBeUndefined();
        }
      }
    });
  });
});
