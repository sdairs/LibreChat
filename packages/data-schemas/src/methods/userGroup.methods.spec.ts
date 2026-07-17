import mongoose from 'mongoose';

import type { TestDb } from '~/testing';

import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { getInsertTenantId, newId, setDbForTests } from '~/db';
import { createUserGroupMethods } from './userGroup';
import { groups } from '~/db/schema';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let t: TestDb;
let methods: ReturnType<typeof createUserGroupMethods>;

interface GroupSeed {
  name?: string;
  source?: 'local' | 'entra';
  description?: string;
  email?: string;
  avatar?: string;
  memberIds?: string[];
  idOnTheSource?: string;
}

/** Inserts a real `groups` row and returns it (`.id` is the uuid primary key). */
async function seedGroup(data: GroupSeed): Promise<typeof groups.$inferSelect> {
  const [row] = await t.db
    .insert(groups)
    .values({
      id: newId(),
      name: data.name ?? '',
      source: data.source ?? 'local',
      memberIds: data.memberIds ?? [],
      description: data.description,
      email: data.email,
      avatar: data.avatar,
      idOnTheSource: data.idOnTheSource,
      tenantId: getInsertTenantId(),
    })
    .returning();
  return row;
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

describe('UserGroup Methods - Detailed Tests', () => {
  describe('findGroupById', () => {
    test('should find group by uuid', async () => {
      const group = await seedGroup({ name: 'Test Group', source: 'local', memberIds: [] });

      const found = await methods.findGroupById(group.id);

      expect(found).toBeDefined();
      expect(found?._id.toString()).toBe(group.id);
      expect(found?.name).toBe('Test Group');
    });

    test('should find group by string ID', async () => {
      const group = await seedGroup({ name: 'Test Group', source: 'local', memberIds: [] });

      const found = await methods.findGroupById(group.id);

      expect(found).toBeDefined();
      expect(found?._id.toString()).toBe(group.id);
    });

    test('should apply projection correctly', async () => {
      const group = await seedGroup({
        name: 'Test Group',
        source: 'local',
        description: 'Test Description',
        memberIds: ['user1', 'user2'],
      });

      const found = await methods.findGroupById(group.id, { name: 1 });

      expect(found).toBeDefined();
      expect(found?.name).toBe('Test Group');
      expect(found?.description).toBeUndefined();
      expect(found?.memberIds).toBeUndefined();
    });

    test('should return null for non-existent group', async () => {
      const found = await methods.findGroupById(newId());

      expect(found).toBeNull();
    });
  });

  describe('findGroupByExternalId', () => {
    test('should find group by external ID and source', async () => {
      await seedGroup({
        name: 'Entra Group',
        source: 'entra',
        idOnTheSource: 'entra-123',
        memberIds: [],
      });

      const found = await methods.findGroupByExternalId('entra-123', 'entra');

      expect(found).toBeDefined();
      expect(found?.idOnTheSource).toBe('entra-123');
      expect(found?.source).toBe('entra');
    });

    test('should not find group with wrong source', async () => {
      await seedGroup({
        name: 'Entra Group',
        source: 'entra',
        idOnTheSource: 'entra-123',
        memberIds: [],
      });

      const found = await methods.findGroupByExternalId('entra-123', 'local');

      expect(found).toBeNull();
    });

    test('should handle multiple groups with same external ID but different sources', async () => {
      const id = 'shared-id';

      await seedGroup({ name: 'Entra Group', source: 'entra', idOnTheSource: id, memberIds: [] });
      await seedGroup({ name: 'Local Group', source: 'local', memberIds: [] });

      const entraGroup = await methods.findGroupByExternalId(id, 'entra');
      const localGroup = await methods.findGroupByExternalId(id, 'local');

      expect(entraGroup?.name).toBe('Entra Group');
      expect(localGroup).toBeNull();
    });
  });

  describe('findGroupsByNamePattern', () => {
    beforeEach(async () => {
      await seedGroup({ name: 'Engineering Team', source: 'local', memberIds: [] });
      await seedGroup({ name: 'Engineering Managers', source: 'local', memberIds: [] });
      await seedGroup({ name: 'Marketing Team', source: 'local', memberIds: [] });
      await seedGroup({
        name: 'Remote Engineering',
        source: 'entra',
        idOnTheSource: 'entra-remote-eng',
        memberIds: [],
      });
    });

    test('should find groups by name pattern', async () => {
      const results = await methods.findGroupsByNamePattern('Engineering');

      expect(results).toHaveLength(3);
      expect(results.every((g) => g.name.includes('Engineering'))).toBe(true);
    });

    test('should respect case insensitive search', async () => {
      const results = await methods.findGroupsByNamePattern('engineering');

      expect(results).toHaveLength(3);
    });

    test('should filter by source when provided', async () => {
      const results = await methods.findGroupsByNamePattern('Engineering', 'local');

      expect(results).toHaveLength(2);
      expect(results.every((g) => g.source === 'local')).toBe(true);
    });

    test('should respect limit parameter', async () => {
      const results = await methods.findGroupsByNamePattern('Engineering', null, 2);

      expect(results).toHaveLength(2);
    });

    test('should return empty array for no matches', async () => {
      const results = await methods.findGroupsByNamePattern('NonExistent');

      expect(results).toEqual([]);
    });
  });

  describe('findGroupsByMemberId', () => {
    let user1Id: string;

    beforeEach(async () => {
      user1Id = await seedUser(t.db, {
        name: 'User 1',
        email: 'user1@test.com',
        provider: 'local',
      });
    });

    test('should find groups by member id', async () => {
      await seedGroup({ name: 'Group 1', source: 'local', memberIds: [user1Id, 'other-user'] });
      await seedGroup({ name: 'Group 2', source: 'local', memberIds: [user1Id] });
      await seedGroup({ name: 'Group 3', source: 'local', memberIds: ['other-user'] });

      const results = await methods.findGroupsByMemberId(user1Id);

      expect(results).toHaveLength(2);
      expect(results.map((g) => g.name).sort()).toEqual(['Group 1', 'Group 2']);
    });

    test('should find groups by member string ID', async () => {
      await seedGroup({ name: 'Group 1', source: 'local', memberIds: [user1Id] });

      const results = await methods.findGroupsByMemberId(user1Id);

      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('Group 1');
    });

    test('should return empty array for user with no groups', async () => {
      const results = await methods.findGroupsByMemberId(user1Id);

      expect(results).toEqual([]);
    });
  });

  describe('createGroup', () => {
    test('should create a group with all fields', async () => {
      const groupData = {
        name: 'New Group',
        source: 'local' as const,
        description: 'A test group',
        email: 'group@test.com',
        avatar: 'avatar-url',
        memberIds: ['user1', 'user2'],
      };

      const group = await methods.createGroup(groupData);

      expect(group).toBeDefined();
      expect(group.name).toBe(groupData.name);
      expect(group.source).toBe(groupData.source);
      expect(group.description).toBe(groupData.description);
      expect(group.email).toBe(groupData.email);
      expect(group.avatar).toBe(groupData.avatar);
      expect(group.memberIds).toEqual(groupData.memberIds);
    });

    test('should create group with minimal data', async () => {
      const group = await methods.createGroup({ name: 'Minimal Group' });

      expect(group).toBeDefined();
      expect(group.name).toBe('Minimal Group');
      expect(group.source).toBe('local');
      expect(group.memberIds).toEqual([]);
    });
  });

  describe('upsertGroupByExternalId', () => {
    test('should create new group when not exists', async () => {
      const group = await methods.upsertGroupByExternalId('new-external-id', 'entra', {
        name: 'New External Group',
        description: 'Created by upsert',
      });

      expect(group).toBeDefined();
      expect(group?.idOnTheSource).toBe('new-external-id');
      expect(group?.source).toBe('entra');
      expect(group?.name).toBe('New External Group');
      expect(group?.description).toBe('Created by upsert');
    });

    test('should update existing group', async () => {
      await seedGroup({
        name: 'Original Name',
        source: 'entra',
        idOnTheSource: 'existing-id',
        description: 'Original description',
        memberIds: ['user1'],
      });

      const updated = await methods.upsertGroupByExternalId('existing-id', 'entra', {
        name: 'Updated Name',
        description: 'Updated description',
        memberIds: ['user1', 'user2'],
      });

      expect(updated).toBeDefined();
      expect(updated?.name).toBe('Updated Name');
      expect(updated?.description).toBe('Updated description');
      expect(updated?.memberIds).toEqual(['user1', 'user2']);
      expect(updated?.idOnTheSource).toBe('existing-id');
    });

    test('should not update group from different source', async () => {
      await seedGroup({ name: 'Entra Group', source: 'entra', idOnTheSource: 'shared-id' });

      const result = await methods.upsertGroupByExternalId('shared-id', 'local', {
        name: 'Azure Group',
      });

      expect(result?.name).toBe('Azure Group');
      expect(result?.source).toBe('local');

      const matched = await methods.findGroupsByExternalIds(['shared-id'], 'entra');
      const matchedLocal = await methods.findGroupsByExternalIds(['shared-id'], 'local');
      expect(matched).toHaveLength(1);
      expect(matchedLocal).toHaveLength(1);
    });
  });

  describe('addUserToGroup and removeUserFromGroup', () => {
    let userId: string;
    let userWithExternalId: string;
    let group: typeof groups.$inferSelect;

    beforeEach(async () => {
      userId = await seedUser(t.db, {
        name: 'Test User',
        email: 'user@test.com',
        provider: 'local',
      });
      userWithExternalId = await seedUser(t.db, {
        name: 'External User',
        email: 'external@test.com',
        provider: 'entra',
        idOnTheSource: 'external-123',
      });
      group = await seedGroup({ name: 'Test Group', source: 'local', memberIds: [] });
    });

    test('should add user to group using user ID', async () => {
      const result = await methods.addUserToGroup(userId, group.id);

      expect(result.user).toBeDefined();
      expect(result.group).toBeDefined();
      expect(result.group?.memberIds).toContain(userId);
    });

    test('should add user to group using idOnTheSource if available', async () => {
      const result = await methods.addUserToGroup(userWithExternalId, group.id);

      expect(result.group?.memberIds).toContain('external-123');
      expect(result.group?.memberIds).not.toContain(userWithExternalId);
    });

    test('should not duplicate user in group', async () => {
      await methods.addUserToGroup(userId, group.id);
      const result = await methods.addUserToGroup(userId, group.id);

      expect(result.group?.memberIds).toHaveLength(1);
      expect(result.group?.memberIds).toContain(userId);
    });

    test('should remove user from group', async () => {
      await methods.addUserToGroup(userId, group.id);

      const result = await methods.removeUserFromGroup(userId, group.id);

      expect(result.group?.memberIds).toHaveLength(0);
      expect(result.group?.memberIds).not.toContain(userId);
    });

    test('should handle removing user not in group', async () => {
      const result = await methods.removeUserFromGroup(userId, group.id);

      expect(result.group?.memberIds).toHaveLength(0);
    });
  });

  describe('getUserGroups', () => {
    let userId: string;

    beforeEach(async () => {
      userId = await seedUser(t.db, {
        name: 'Test User',
        email: 'user@test.com',
        provider: 'local',
      });
    });

    test('should get all groups for a user', async () => {
      await seedGroup({ name: 'Group 1', source: 'local', memberIds: [userId] });
      await seedGroup({ name: 'Group 2', source: 'local', memberIds: [userId, 'other-user'] });
      await seedGroup({ name: 'Group 3', source: 'local', memberIds: ['other-user'] });

      const results = await methods.getUserGroups(userId);

      expect(results).toHaveLength(2);
      expect(results.map((g) => g.name).sort()).toEqual(['Group 1', 'Group 2']);
    });

    test('should return empty array for user with no groups', async () => {
      const results = await methods.getUserGroups(userId);

      expect(results).toEqual([]);
    });

    test('should handle user with idOnTheSource', async () => {
      const externalUserId = await seedUser(t.db, {
        name: 'External User',
        email: 'external@test.com',
        provider: 'entra',
        idOnTheSource: 'external-456',
      });

      await seedGroup({
        name: 'External Group',
        source: 'entra',
        idOnTheSource: 'entra-external-group',
        memberIds: ['external-456'],
      });

      const results = await methods.getUserGroups(externalUserId);

      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('External Group');
    });
  });

  describe('syncUserEntraGroups', () => {
    let userId: string;

    beforeEach(async () => {
      userId = await seedUser(t.db, {
        name: 'Entra User',
        email: 'entra@test.com',
        provider: 'entra',
        idOnTheSource: 'entra-user-123',
      });
    });

    test('should create new groups and add user', async () => {
      const entraGroups = [
        { id: 'group-1', name: 'Entra Group 1' },
        { id: 'group-2', name: 'Entra Group 2' },
      ];

      const result = await methods.syncUserEntraGroups(userId, entraGroups);

      expect(result.user).toBeDefined();
      expect(result.addedGroups).toHaveLength(2);
      expect(result.removedGroups).toHaveLength(0);

      const g1 = await methods.findGroupByExternalId('group-1', 'entra');
      const g2 = await methods.findGroupByExternalId('group-2', 'entra');
      expect(g1?.memberIds).toContain('entra-user-123');
      expect(g2?.memberIds).toContain('entra-user-123');
    });

    test('should remove user from groups not in sync list', async () => {
      await seedGroup({
        name: 'Keep Group',
        source: 'entra',
        idOnTheSource: 'keep-group',
        memberIds: ['entra-user-123'],
      });
      await seedGroup({
        name: 'Remove Group',
        source: 'entra',
        idOnTheSource: 'remove-group',
        memberIds: ['entra-user-123'],
      });

      const result = await methods.syncUserEntraGroups(userId, [
        { id: 'keep-group', name: 'Keep Group' },
      ]);

      expect(result.addedGroups).toHaveLength(0);
      expect(result.removedGroups).toHaveLength(1);

      const keepGroup = await methods.findGroupByExternalId('keep-group', 'entra');
      const removeGroup = await methods.findGroupByExternalId('remove-group', 'entra');
      expect(keepGroup?.memberIds).toContain('entra-user-123');
      expect(removeGroup?.memberIds ?? []).not.toContain('entra-user-123');
    });

    test('should not affect local groups', async () => {
      await seedGroup({ name: 'Local Group', source: 'local', memberIds: ['entra-user-123'] });

      await methods.syncUserEntraGroups(userId, [{ id: 'entra-group', name: 'Entra Group' }]);

      const localGroups = await methods.listGroups({ source: 'local' });
      expect(localGroups[0]?.memberIds).toContain('entra-user-123');
    });

    test('should throw error for non-existent user', async () => {
      await expect(methods.syncUserEntraGroups(newId(), [])).rejects.toThrow('User not found');
    });
  });

  describe('listGroups', () => {
    beforeEach(async () => {
      await seedGroup({ name: 'Beta', source: 'local', memberIds: [], email: 'beta@test.com' });
      await seedGroup({
        name: 'Alpha',
        source: 'local',
        memberIds: [],
        description: 'first group',
      });
      await seedGroup({ name: 'Gamma', source: 'entra', idOnTheSource: 'ext-g', memberIds: [] });
    });

    test('returns groups sorted by name', async () => {
      const results = await methods.listGroups();

      expect(results).toHaveLength(3);
      expect(results[0].name).toBe('Alpha');
      expect(results[1].name).toBe('Beta');
      expect(results[2].name).toBe('Gamma');
    });

    test('filters by source', async () => {
      const results = await methods.listGroups({ source: 'entra' });

      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('Gamma');
    });

    test('filters by search (name)', async () => {
      const results = await methods.listGroups({ search: 'alpha' });

      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('Alpha');
    });

    test('filters by search (email)', async () => {
      const results = await methods.listGroups({ search: 'beta@test' });

      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('Beta');
    });

    test('filters by search (description)', async () => {
      const results = await methods.listGroups({ search: 'first group' });

      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('Alpha');
    });

    test('respects limit and offset', async () => {
      const results = await methods.listGroups({ limit: 1, offset: 1 });

      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('Beta');
    });

    test('returns empty for no matches', async () => {
      const results = await methods.listGroups({ search: 'nonexistent' });

      expect(results).toHaveLength(0);
    });
  });

  describe('countGroups', () => {
    beforeEach(async () => {
      await seedGroup({ name: 'A', source: 'local', memberIds: [] });
      await seedGroup({ name: 'B', source: 'local', memberIds: [] });
      await seedGroup({ name: 'C', source: 'entra', idOnTheSource: 'ext-c', memberIds: [] });
    });

    test('returns total count', async () => {
      const count = await methods.countGroups();

      expect(count).toBe(3);
    });

    test('respects source filter', async () => {
      const count = await methods.countGroups({ source: 'local' });

      expect(count).toBe(2);
    });

    test('respects search filter', async () => {
      const count = await methods.countGroups({ search: 'A' });

      expect(count).toBe(1);
    });
  });

  describe('deleteGroup', () => {
    test('returns deleted group', async () => {
      const group = await seedGroup({ name: 'ToDelete', source: 'local', memberIds: [] });

      const deleted = await methods.deleteGroup(group.id);

      expect(deleted).toBeDefined();
      expect(deleted?.name).toBe('ToDelete');
      const remaining = await methods.findGroupById(group.id);
      expect(remaining).toBeNull();
    });

    test('returns null for non-existent ID', async () => {
      const result = await methods.deleteGroup(newId());

      expect(result).toBeNull();
    });
  });

  describe('removeMemberById', () => {
    test('removes member from memberIds array', async () => {
      const group = await seedGroup({
        name: 'Test',
        source: 'local',
        memberIds: ['m1', 'm2', 'm3'],
      });

      const updated = await methods.removeMemberById(group.id, 'm2');

      expect(updated).toBeDefined();
      expect(updated?.memberIds).toEqual(['m1', 'm3']);
    });

    test('is idempotent when memberId not present', async () => {
      const group = await seedGroup({ name: 'Test', source: 'local', memberIds: ['m1'] });

      const updated = await methods.removeMemberById(group.id, 'nonexistent');

      expect(updated).toBeDefined();
      expect(updated?.memberIds).toEqual(['m1']);
    });

    test('returns null for non-existent group', async () => {
      const result = await methods.removeMemberById(newId(), 'any-id');

      expect(result).toBeNull();
    });
  });

  describe('sortPrincipalsByRelevance', () => {
    test('should sort principals by relevance score', async () => {
      const principals = [
        { id: '1', name: 'Test User', type: 'user' as const, source: 'local' as const },
        { id: '2', name: 'Admin Test', type: 'user' as const, source: 'local' as const },
        { id: '3', name: 'Test Group', type: 'group' as const, source: 'local' as const },
      ];

      const sorted = methods.sortPrincipalsByRelevance(principals);

      expect(sorted).toBeDefined();
      expect(sorted).toHaveLength(3);
    });
  });
});
