import mongoose from 'mongoose';
import { eq, sql } from 'drizzle-orm';
import { PrincipalType, SystemRoles } from 'librechat-data-provider';

import type { TestDb } from '~/testing';

import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { getInsertTenantId, newId, setDbForTests } from '~/db';
import { tenantStorage } from '~/config/tenantContext';
import { createUserGroupMethods } from './userGroup';
import { groups, roles, users } from '~/db/schema';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let t: TestDb;
let methods: ReturnType<typeof createUserGroupMethods>;

type GroupRow = typeof groups.$inferSelect;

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
async function seedGroup(data: GroupSeed): Promise<GroupRow> {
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

/** Seeds a user and returns a `{ _id }` handle mirroring the mongoose doc shape the specs used. */
async function createTestUser(
  overrides: { name?: string; email?: string; role?: string; idOnTheSource?: string } = {},
): Promise<{ _id: string }> {
  const id = await seedUser(t.db, {
    name: 'Test User',
    provider: 'local',
    role: SystemRoles.USER,
    ...overrides,
  });
  return { _id: id };
}

/** All groups the given member key belongs to. */
async function groupsWithMember(memberId: string): Promise<GroupRow[]> {
  return t.db
    .select()
    .from(groups)
    .where(sql`${memberId} = ANY(${groups.memberIds})`);
}

/** Single group by name (or undefined). */
async function groupByName(name: string): Promise<GroupRow | undefined> {
  const [row] = await t.db.select().from(groups).where(eq(groups.name, name)).limit(1);
  return row;
}

/** Single group by external id (or undefined). */
async function groupByExternalId(idOnTheSource: string): Promise<GroupRow | undefined> {
  const [row] = await t.db
    .select()
    .from(groups)
    .where(eq(groups.idOnTheSource, idOnTheSource))
    .limit(1);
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

describe('userGroup methods', () => {
  describe('findGroupById', () => {
    it('returns the group when it exists', async () => {
      const group = await seedGroup({ name: 'Engineering', source: 'local' });
      const found = await methods.findGroupById(group.id);
      expect(found).toBeTruthy();
      expect(found!.name).toBe('Engineering');
    });

    it('returns null when group does not exist', async () => {
      const found = await methods.findGroupById(newId());
      expect(found).toBeNull();
    });

    it('respects projection parameter', async () => {
      const group = await seedGroup({
        name: 'Engineering',
        description: 'The eng team',
        source: 'local',
      });
      const found = await methods.findGroupById(group.id, { name: 1 });
      expect(found!.name).toBe('Engineering');
      expect(found!.description).toBeUndefined();
    });
  });

  describe('findGroupByExternalId', () => {
    it('finds a group by its external Entra ID', async () => {
      await seedGroup({ name: 'Entra Group', source: 'entra', idOnTheSource: 'entra-abc-123' });
      const found = await methods.findGroupByExternalId('entra-abc-123', 'entra');
      expect(found).toBeTruthy();
      expect(found!.name).toBe('Entra Group');
    });

    it('returns null when no match', async () => {
      const found = await methods.findGroupByExternalId('nonexistent', 'entra');
      expect(found).toBeNull();
    });
  });

  describe('findGroupsByNamePattern', () => {
    beforeEach(async () => {
      await seedGroup({ name: 'Engineering', source: 'local', description: 'Eng team' });
      await seedGroup({ name: 'Design', source: 'local', email: 'design@co.com' });
      await seedGroup({ name: 'Entra Eng', source: 'entra', idOnTheSource: 'ext-1' });
      await seedGroup({ name: 'Literal .* Group', source: 'local' });
    });

    it('finds groups by name pattern (case-insensitive)', async () => {
      const results = await methods.findGroupsByNamePattern('eng');
      expect(results.length).toBeGreaterThanOrEqual(2);
    });

    it('matches on email field', async () => {
      const results = await methods.findGroupsByNamePattern('design@');
      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('Design');
    });

    it('matches on description field', async () => {
      const results = await methods.findGroupsByNamePattern('Eng team');
      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('Engineering');
    });

    it('treats regex metacharacters as literal text', async () => {
      const results = await methods.findGroupsByNamePattern('.*');
      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('Literal .* Group');
    });

    it('filters by source when provided', async () => {
      const results = await methods.findGroupsByNamePattern('eng', 'entra');
      expect(results).toHaveLength(1);
      expect(results[0].source).toBe('entra');
    });

    it('respects limit parameter', async () => {
      for (let i = 0; i < 5; i++) {
        await seedGroup({ name: `Numbered Group ${i}`, source: 'local' });
      }
      const results = await methods.findGroupsByNamePattern('Numbered', null, 2);
      expect(results).toHaveLength(2);
    });
  });

  describe('findGroupsByMemberId', () => {
    it('returns groups the user is a member of via idOnTheSource', async () => {
      const user = await createTestUser({ idOnTheSource: 'user-ext-1' });
      await seedGroup({ name: 'Group A', source: 'local', memberIds: ['user-ext-1'] });
      await seedGroup({ name: 'Group B', source: 'local', memberIds: ['user-ext-1'] });
      await seedGroup({ name: 'Group C', source: 'local', memberIds: ['other-user'] });

      const found = await methods.findGroupsByMemberId(user._id);
      expect(found).toHaveLength(2);
      const names = found.map((g) => g.name).sort();
      expect(names).toEqual(['Group A', 'Group B']);
    });

    it('returns empty array when user does not exist', async () => {
      const found = await methods.findGroupsByMemberId(newId());
      expect(found).toEqual([]);
    });

    it('falls back to userId string when user has no idOnTheSource', async () => {
      const user = await createTestUser();
      await seedGroup({ name: 'Group X', source: 'local', memberIds: [user._id] });

      const found = await methods.findGroupsByMemberId(user._id);
      expect(found).toHaveLength(1);
    });
  });

  describe('createGroup', () => {
    it('creates a group and returns the document', async () => {
      const group = await methods.createGroup({ name: 'New Group', source: 'local' });
      expect(group).toBeTruthy();
      expect(group.name).toBe('New Group');
      expect(group._id).toBeDefined();
    });
  });

  describe('upsertGroupByExternalId', () => {
    it('creates a new group when none exists', async () => {
      const group = await methods.upsertGroupByExternalId('ext-new', 'entra', {
        name: 'New Entra Group',
      });
      expect(group).toBeTruthy();
      expect(group!.name).toBe('New Entra Group');
      expect(group!.idOnTheSource).toBe('ext-new');
    });

    it('updates existing group when found', async () => {
      await seedGroup({ name: 'Old Name', source: 'entra', idOnTheSource: 'ext-1' });
      const group = await methods.upsertGroupByExternalId('ext-1', 'entra', {
        name: 'Updated Name',
      });
      expect(group!.name).toBe('Updated Name');
      const matched = await methods.findGroupsByExternalIds(['ext-1'], 'entra');
      expect(matched).toHaveLength(1);
    });
  });

  describe('addUserToGroup', () => {
    it('adds user to group using idOnTheSource', async () => {
      const user = await createTestUser({ idOnTheSource: 'user-ext-1' });
      const group = await seedGroup({ name: 'Team', source: 'local' });

      const { group: updatedGroup } = await methods.addUserToGroup(user._id, group.id);
      expect(updatedGroup!.memberIds).toContain('user-ext-1');
    });

    it('falls back to userId string when user has no idOnTheSource', async () => {
      const user = await createTestUser();
      const group = await seedGroup({ name: 'Team', source: 'local' });

      const { group: updatedGroup } = await methods.addUserToGroup(user._id, group.id);
      expect(updatedGroup!.memberIds).toContain(user._id);
    });

    it('is idempotent — append-if-absent prevents duplicates', async () => {
      const user = await createTestUser({ idOnTheSource: 'user-ext-1' });
      const group = await seedGroup({ name: 'Team', source: 'local' });

      await methods.addUserToGroup(user._id, group.id);
      const { group: updatedGroup } = await methods.addUserToGroup(user._id, group.id);
      expect(updatedGroup!.memberIds!.filter((id) => id === 'user-ext-1')).toHaveLength(1);
    });

    it('throws when user does not exist', async () => {
      const group = await seedGroup({ name: 'Team', source: 'local' });
      await expect(methods.addUserToGroup(newId(), group.id)).rejects.toThrow(/User not found/);
    });
  });

  describe('removeUserFromGroup', () => {
    it('removes user from group', async () => {
      const user = await createTestUser({ idOnTheSource: 'user-ext-1' });
      const group = await seedGroup({ name: 'Team', source: 'local', memberIds: ['user-ext-1'] });

      const { group: updatedGroup } = await methods.removeUserFromGroup(user._id, group.id);
      expect(updatedGroup!.memberIds ?? []).not.toContain('user-ext-1');
    });

    it('throws when user does not exist', async () => {
      const group = await seedGroup({ name: 'Team', source: 'local' });
      await expect(methods.removeUserFromGroup(newId(), group.id)).rejects.toThrow(
        /User not found/,
      );
    });

    it('is safe when user is not a member', async () => {
      const user = await createTestUser({ idOnTheSource: 'user-ext-1' });
      const group = await seedGroup({ name: 'Team', source: 'local', memberIds: ['other-user'] });

      const { group: updatedGroup } = await methods.removeUserFromGroup(user._id, group.id);
      expect(updatedGroup!.memberIds).toEqual(['other-user']);
    });
  });

  describe('removeUserFromAllGroups', () => {
    it('removes user from every group they belong to', async () => {
      const userId = newId();
      await seedGroup({ name: 'Group A', source: 'local', memberIds: [userId, 'other'] });
      await seedGroup({ name: 'Group B', source: 'local', memberIds: [userId] });
      await seedGroup({ name: 'Group C', source: 'local', memberIds: ['other'] });

      await methods.removeUserFromAllGroups(userId);

      const remaining = await groupsWithMember(userId);
      expect(remaining).toHaveLength(0);

      const groupC = await groupByName('Group C');
      expect(groupC!.memberIds).toContain('other');
    });

    it('is a no-op when user is not in any groups', async () => {
      await seedGroup({ name: 'Group A', source: 'local', memberIds: ['other'] });
      await expect(methods.removeUserFromAllGroups(newId())).resolves.not.toThrow();
    });
  });

  describe('getUserGroups', () => {
    it('delegates to findGroupsByMemberId', async () => {
      const user = await createTestUser({ idOnTheSource: 'user-ext-1' });
      await seedGroup({ name: 'Team', source: 'local', memberIds: ['user-ext-1'] });

      const found = await methods.getUserGroups(user._id);
      expect(found).toHaveLength(1);
      expect(found[0].name).toBe('Team');
    });
  });

  describe('getUserPrincipals', () => {
    it('returns USER, ROLE, and PUBLIC principals', async () => {
      const user = await createTestUser({ role: SystemRoles.ADMIN });
      const principals = await methods.getUserPrincipals({
        userId: user._id,
        role: SystemRoles.ADMIN,
      });

      const types = principals.map((p) => p.principalType);
      expect(types).toContain(PrincipalType.USER);
      expect(types).toContain(PrincipalType.ROLE);
      expect(types).toContain(PrincipalType.PUBLIC);
    });

    it('includes group principals when user is a member', async () => {
      const user = await createTestUser({ idOnTheSource: 'user-ext-1' });
      const group = await seedGroup({ name: 'Team', source: 'local', memberIds: ['user-ext-1'] });

      const principals = await methods.getUserPrincipals({
        userId: user._id,
        role: SystemRoles.USER,
      });

      const groupPrincipal = principals.find((p) => p.principalType === PrincipalType.GROUP);
      expect(groupPrincipal).toBeTruthy();
      expect(groupPrincipal!.principalId!.toString()).toBe(group.id);
    });

    it('queries user role from DB when role param is undefined', async () => {
      const user = await createTestUser({ role: SystemRoles.ADMIN });
      const principals = await methods.getUserPrincipals({ userId: user._id });

      const rolePrincipal = principals.find((p) => p.principalType === PrincipalType.ROLE);
      expect(rolePrincipal).toBeTruthy();
      expect(rolePrincipal!.principalId).toBe(SystemRoles.ADMIN);
    });

    it('omits role principal when role is empty/whitespace', async () => {
      const user = await createTestUser({ role: '  ' });
      const principals = await methods.getUserPrincipals({ userId: user._id, role: '  ' });

      const rolePrincipal = principals.find((p) => p.principalType === PrincipalType.ROLE);
      expect(rolePrincipal).toBeUndefined();
    });

    it('exposes the user id string as the USER principal id', async () => {
      const user = await createTestUser();
      const principals = await methods.getUserPrincipals({
        userId: user._id,
        role: SystemRoles.USER,
      });

      const userPrincipal = principals.find((p) => p.principalType === PrincipalType.USER);
      expect(typeof userPrincipal!.principalId).toBe('string');
      expect(userPrincipal!.principalId).toBe(user._id);
    });

    it('omits role principal when role param is null', async () => {
      const user = await createTestUser({ role: SystemRoles.USER });
      const principals = await methods.getUserPrincipals({ userId: user._id, role: null });

      const rolePrincipal = principals.find((p) => p.principalType === PrincipalType.ROLE);
      expect(rolePrincipal).toBeUndefined();
    });

    it('uses a supplied idOnTheSource authoritatively over the stored value', async () => {
      const user = await createTestUser({ idOnTheSource: 'stored-ext-id' });
      const group = await seedGroup({
        name: 'Team',
        source: 'entra',
        idOnTheSource: 'grp-ext',
        memberIds: ['passed-ext-id'],
      });

      const principals = await methods.getUserPrincipals({
        userId: user._id,
        role: SystemRoles.USER,
        idOnTheSource: 'passed-ext-id',
      });

      const groupPrincipal = principals.find((p) => p.principalType === PrincipalType.GROUP);
      expect(groupPrincipal!.principalId!.toString()).toBe(group.id);
    });

    it('resolves groups without a user document when idOnTheSource is supplied', async () => {
      const missingUserId = newId();
      const group = await seedGroup({
        name: 'Orphan Team',
        source: 'entra',
        idOnTheSource: 'grp-orphan',
        memberIds: ['ext-orphan'],
      });

      const principals = await methods.getUserPrincipals({
        userId: missingUserId,
        role: SystemRoles.USER,
        idOnTheSource: 'ext-orphan',
      });

      const groupPrincipal = principals.find((p) => p.principalType === PrincipalType.GROUP);
      expect(groupPrincipal!.principalId!.toString()).toBe(group.id);
    });

    it('treats idOnTheSource null as a local user keyed by user id', async () => {
      const user = await createTestUser();
      const group = await seedGroup({ name: 'Local Team', source: 'local', memberIds: [user._id] });

      const principals = await methods.getUserPrincipals({
        userId: user._id,
        role: SystemRoles.USER,
        idOnTheSource: null,
      });

      const groupPrincipal = principals.find((p) => p.principalType === PrincipalType.GROUP);
      expect(groupPrincipal!.principalId!.toString()).toBe(group.id);
    });

    it('falls back to resolving role and idOnTheSource from the DB when both are omitted', async () => {
      const user = await createTestUser({ role: SystemRoles.ADMIN, idOnTheSource: 'ext-99' });
      const group = await seedGroup({
        name: 'Entra Team',
        source: 'entra',
        idOnTheSource: 'grp-99',
        memberIds: ['ext-99'],
      });

      const principals = await methods.getUserPrincipals({ userId: user._id });

      const rolePrincipal = principals.find((p) => p.principalType === PrincipalType.ROLE);
      expect(rolePrincipal!.principalId).toBe(SystemRoles.ADMIN);
      const groupPrincipal = principals.find((p) => p.principalType === PrincipalType.GROUP);
      expect(groupPrincipal!.principalId!.toString()).toBe(group.id);
    });

    it('returns only the group id from the projected group query', async () => {
      const user = await createTestUser({ idOnTheSource: 'ext-proj' });
      await seedGroup({
        name: 'Projected Team',
        source: 'entra',
        idOnTheSource: 'grp-proj',
        description: 'should not leak',
        memberIds: ['ext-proj'],
      });

      const principals = await methods.getUserPrincipals({
        userId: user._id,
        role: SystemRoles.USER,
        idOnTheSource: 'ext-proj',
      });

      const groupPrincipal = principals.find((p) => p.principalType === PrincipalType.GROUP);
      expect(groupPrincipal).toEqual({
        principalType: PrincipalType.GROUP,
        principalId: expect.anything(),
      });
      expect(Object.keys(groupPrincipal!)).toEqual(['principalType', 'principalId']);
    });
  });

  describe('getUserPrincipals caching', () => {
    function createFakeCache() {
      const store = new Map<string, unknown>();
      return {
        store,
        get: jest.fn(async (key: string) => store.get(key)),
        set: jest.fn(async (key: string, value: unknown) => {
          store.set(key, value);
        }),
        delete: jest.fn(async (key: string) => store.delete(key)),
        clear: jest.fn(async () => store.clear()),
      };
    }

    function createCachedMethods(cache: ReturnType<typeof createFakeCache>) {
      return createUserGroupMethods(mongoose, { getCache: jest.fn(() => cache) });
    }

    const groupPrincipalIds = (
      principals: Array<{
        principalType: PrincipalType;
        principalId?: string | mongoose.Types.ObjectId;
      }>,
    ) =>
      principals
        .filter((p) => p.principalType === PrincipalType.GROUP)
        .map((p) => p.principalId!.toString())
        .sort();

    it('serves repeat lookups from the cache without re-querying groups', async () => {
      const user = await createTestUser({ idOnTheSource: 'cache-ext-1' });
      const group = await seedGroup({
        name: 'Cached Team',
        source: 'entra',
        idOnTheSource: 'cache-grp-1',
        memberIds: ['cache-ext-1'],
      });
      const cache = createFakeCache();
      const cachedMethods = createCachedMethods(cache);
      const params = { userId: user._id, role: SystemRoles.USER, idOnTheSource: 'cache-ext-1' };

      const first = await cachedMethods.getUserPrincipals(params);
      const selectSpy = jest.spyOn(t.db, 'select');
      const second = await cachedMethods.getUserPrincipals(params);
      expect(selectSpy).not.toHaveBeenCalled();
      selectSpy.mockRestore();

      expect(first).toEqual(second);
      expect(groupPrincipalIds(second)).toEqual([group.id]);
      expect(cache.set).toHaveBeenCalledTimes(1);
      expect(cache.set).toHaveBeenCalledWith('cache-ext-1', [group.id]);
    });

    it('caches empty memberships and hydrates group ids as strings', async () => {
      const user = await createTestUser({ idOnTheSource: 'cache-ext-empty' });
      const cache = createFakeCache();
      const cachedMethods = createCachedMethods(cache);
      const params = { userId: user._id, role: SystemRoles.USER, idOnTheSource: 'cache-ext-empty' };

      await cachedMethods.getUserPrincipals(params);
      expect(cache.store.get('cache-ext-empty')).toEqual([]);

      const group = await seedGroup({
        name: 'Late Team',
        source: 'entra',
        idOnTheSource: 'cache-grp-late',
        memberIds: ['cache-ext-empty'],
      });
      /** Still served from the cached empty entry until invalidation or expiry */
      const cached = await cachedMethods.getUserPrincipals(params);
      expect(groupPrincipalIds(cached)).toEqual([]);

      cache.store.set('cache-ext-empty', [group.id]);
      const hydrated = await cachedMethods.getUserPrincipals(params);
      const groupPrincipal = hydrated.find((p) => p.principalType === PrincipalType.GROUP);
      expect(typeof groupPrincipal!.principalId).toBe('string');
      expect(groupPrincipal!.principalId).toBe(group.id);
    });

    it('never caches role resolution', async () => {
      const user = await createTestUser({ role: SystemRoles.USER });
      const cache = createFakeCache();
      const cachedMethods = createCachedMethods(cache);
      const params = { userId: user._id, idOnTheSource: null };

      const before = await cachedMethods.getUserPrincipals(params);
      expect(before).toContainEqual({
        principalType: PrincipalType.ROLE,
        principalId: SystemRoles.USER,
      });

      await t.db.update(users).set({ role: SystemRoles.ADMIN }).where(eq(users.id, user._id));
      const after = await cachedMethods.getUserPrincipals(params);
      expect(after).toContainEqual({
        principalType: PrincipalType.ROLE,
        principalId: SystemRoles.ADMIN,
      });
      expect(cache.set).toHaveBeenCalledTimes(1);
    });

    it('bypasses the cache for transaction-scoped reads', async () => {
      const user = await createTestUser({ idOnTheSource: 'cache-ext-session' });
      const cache = createFakeCache();
      const cachedMethods = createCachedMethods(cache);

      await t.app.withTransaction(async (tx) => {
        await cachedMethods.getUserPrincipals(
          { userId: user._id, role: SystemRoles.USER, idOnTheSource: null },
          tx,
        );
      });

      expect(cache.get).not.toHaveBeenCalled();
      expect(cache.set).not.toHaveBeenCalled();
    });

    it('reflects membership changes immediately via invalidation', async () => {
      const user = await createTestUser({ idOnTheSource: 'inv-ext-1' });
      const group = await seedGroup({
        name: 'Invalidation Team',
        source: 'entra',
        idOnTheSource: 'inv-grp-1',
        memberIds: [],
      });
      const cache = createFakeCache();
      const cachedMethods = createCachedMethods(cache);
      const params = { userId: user._id, role: SystemRoles.USER, idOnTheSource: 'inv-ext-1' };

      expect(groupPrincipalIds(await cachedMethods.getUserPrincipals(params))).toEqual([]);

      await cachedMethods.addUserToGroup(user._id, group.id);
      expect(groupPrincipalIds(await cachedMethods.getUserPrincipals(params))).toEqual([group.id]);

      await cachedMethods.removeUserFromGroup(user._id, group.id);
      expect(groupPrincipalIds(await cachedMethods.getUserPrincipals(params))).toEqual([]);
    });

    it('invalidates members when a group is created with members or deleted', async () => {
      const user = await createTestUser({ idOnTheSource: 'inv-ext-2' });
      const cache = createFakeCache();
      const cachedMethods = createCachedMethods(cache);
      const params = { userId: user._id, role: SystemRoles.USER, idOnTheSource: 'inv-ext-2' };

      expect(groupPrincipalIds(await cachedMethods.getUserPrincipals(params))).toEqual([]);

      const group = await cachedMethods.createGroup({
        name: 'Created Team',
        source: 'entra',
        idOnTheSource: 'inv-grp-2',
        memberIds: ['inv-ext-2'],
      });
      expect(groupPrincipalIds(await cachedMethods.getUserPrincipals(params))).toEqual([
        group._id.toString(),
      ]);

      await cachedMethods.deleteGroup(group._id.toString());
      expect(groupPrincipalIds(await cachedMethods.getUserPrincipals(params))).toEqual([]);
    });

    it('invalidates member keys extracted from bulk membership updates', async () => {
      const user = await createTestUser({ idOnTheSource: 'bulk-ext-1' });
      const group = await seedGroup({
        name: 'Bulk Team',
        source: 'entra',
        idOnTheSource: 'bulk-grp-1',
        memberIds: ['bulk-ext-1'],
      });
      const cache = createFakeCache();
      const cachedMethods = createCachedMethods(cache);
      const params = { userId: user._id, role: SystemRoles.USER, idOnTheSource: 'bulk-ext-1' };

      expect(groupPrincipalIds(await cachedMethods.getUserPrincipals(params))).toEqual([group.id]);

      await cachedMethods.bulkUpdateGroups(
        { _id: group.id },
        { $pullAll: { memberIds: ['bulk-ext-1'] } },
      );

      expect(cache.delete).toHaveBeenCalledWith('bulk-ext-1');
      expect(cache.clear).not.toHaveBeenCalled();
      expect(groupPrincipalIds(await cachedMethods.getUserPrincipals(params))).toEqual([]);
    });

    it('clears the cache when a bulk update replaces memberIds wholesale', async () => {
      const group = await seedGroup({
        name: 'Wholesale Team',
        source: 'entra',
        idOnTheSource: 'bulk-grp-2',
        memberIds: ['bulk-ext-old'],
      });
      const cache = createFakeCache();
      const cachedMethods = createCachedMethods(cache);

      await cachedMethods.bulkUpdateGroups(
        { _id: group.id },
        { $set: { memberIds: ['bulk-ext-new'] } },
      );

      expect(cache.clear).toHaveBeenCalledTimes(1);
    });

    it('invalidates previous and new members when memberIds are replaced by id', async () => {
      const user = await createTestUser({ idOnTheSource: 'upd-ext-old' });
      const group = await seedGroup({
        name: 'Update Team',
        source: 'entra',
        idOnTheSource: 'upd-grp-1',
        memberIds: ['upd-ext-old'],
      });
      const cache = createFakeCache();
      const cachedMethods = createCachedMethods(cache);
      const params = { userId: user._id, role: SystemRoles.USER, idOnTheSource: 'upd-ext-old' };

      expect(groupPrincipalIds(await cachedMethods.getUserPrincipals(params))).toEqual([group.id]);

      await cachedMethods.updateGroupById(group.id, { memberIds: ['upd-ext-new'] });

      expect(cache.delete).toHaveBeenCalledWith('upd-ext-old');
      expect(cache.delete).toHaveBeenCalledWith('upd-ext-new');
      expect(groupPrincipalIds(await cachedMethods.getUserPrincipals(params))).toEqual([]);
    });

    it('ignores cached entries with invalid shapes and rebuilds them', async () => {
      const user = await createTestUser({ idOnTheSource: 'shape-ext-1' });
      const group = await seedGroup({
        name: 'Shape Team',
        source: 'entra',
        idOnTheSource: 'shape-grp-1',
        memberIds: ['shape-ext-1'],
      });
      const cache = createFakeCache();
      cache.store.set('shape-ext-1', ['not-a-uuid']);
      const cachedMethods = createCachedMethods(cache);

      const principals = await cachedMethods.getUserPrincipals({
        userId: user._id,
        role: SystemRoles.USER,
        idOnTheSource: 'shape-ext-1',
      });

      expect(groupPrincipalIds(principals)).toEqual([group.id]);
      expect(cache.set).toHaveBeenCalledWith('shape-ext-1', [group.id]);
    });

    it('deduplicates concurrent cache builds for the same member key', async () => {
      const user = await createTestUser({ idOnTheSource: 'dedup-ext-1' });
      const cache = {
        get: jest.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return undefined;
        }),
        set: jest.fn(async () => undefined),
      };
      const cachedMethods = createUserGroupMethods(mongoose, { getCache: jest.fn(() => cache) });
      const params = { userId: user._id, role: SystemRoles.USER, idOnTheSource: 'dedup-ext-1' };

      const [first, second, third] = await Promise.all([
        cachedMethods.getUserPrincipals(params),
        cachedMethods.getUserPrincipals(params),
        cachedMethods.getUserPrincipals(params),
      ]);

      expect(first).toEqual(second);
      expect(second).toEqual(third);
      expect(cache.get).toHaveBeenCalledTimes(3);
      expect(cache.set).toHaveBeenCalledTimes(1);
    });

    it('shares one lock and DB build across concurrent same-process callers', async () => {
      const user = await createTestUser({ idOnTheSource: 'lock-ext-1' });
      const cache = {
        get: jest.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return undefined;
        }),
        set: jest.fn(async () => undefined),
        acquireLock: jest.fn(async () => 'lock-token'),
        releaseLock: jest.fn(async () => undefined),
        lockWaitMs: 5000,
      };
      const cachedMethods = createUserGroupMethods(mongoose, { getCache: jest.fn(() => cache) });
      const params = { userId: user._id, role: SystemRoles.USER, idOnTheSource: 'lock-ext-1' };

      const [first, second, third] = await Promise.all([
        cachedMethods.getUserPrincipals(params),
        cachedMethods.getUserPrincipals(params),
        cachedMethods.getUserPrincipals(params),
      ]);

      expect(first).toEqual(second);
      expect(second).toEqual(third);
      expect(cache.acquireLock).toHaveBeenCalledTimes(1);
      expect(cache.acquireLock).toHaveBeenCalledWith('USER_PRINCIPALS_LOCK:lock-ext-1');
      expect(cache.set).toHaveBeenCalledTimes(1);
      expect(cache.releaseLock).toHaveBeenCalledTimes(1);
    });

    it('waits for a locked build from another process instead of querying', async () => {
      const user = await createTestUser({ idOnTheSource: 'wait-ext-1' });
      const groupId = newId();
      const cache = {
        get: jest.fn().mockResolvedValueOnce(undefined).mockResolvedValue([groupId]),
        set: jest.fn(async () => undefined),
        acquireLock: jest.fn(async () => null),
        releaseLock: jest.fn(async () => undefined),
        lockWaitMs: 5000,
      };
      const cachedMethods = createUserGroupMethods(mongoose, { getCache: jest.fn(() => cache) });

      const principals = await cachedMethods.getUserPrincipals({
        userId: user._id,
        role: SystemRoles.USER,
        idOnTheSource: 'wait-ext-1',
      });

      expect(groupPrincipalIds(principals)).toEqual([groupId]);
      expect(cache.acquireLock).toHaveBeenCalledTimes(1);
      expect(cache.set).not.toHaveBeenCalled();
      expect(cache.releaseLock).not.toHaveBeenCalled();
    });

    it('builds immediately when lock acquisition fails', async () => {
      const user = await createTestUser({ idOnTheSource: 'fail-ext-1' });
      const cache = {
        get: jest.fn(async () => undefined),
        set: jest.fn(async () => undefined),
        acquireLock: jest.fn(async () => {
          throw new Error('redis unavailable');
        }),
        releaseLock: jest.fn(async () => undefined),
        lockWaitMs: 5000,
      };
      const cachedMethods = createUserGroupMethods(mongoose, { getCache: jest.fn(() => cache) });

      const principals = await cachedMethods.getUserPrincipals({
        userId: user._id,
        idOnTheSource: 'fail-ext-1',
      });

      expect(principals).toContainEqual({
        principalType: PrincipalType.ROLE,
        principalId: SystemRoles.USER,
      });
      expect(cache.set).toHaveBeenCalledTimes(1);
      expect(cache.releaseLock).not.toHaveBeenCalled();
    });

    it('skips the cache write when the entry is invalidated mid-build', async () => {
      const user = await createTestUser({ idOnTheSource: 'stale-ext-1' });
      const group = await seedGroup({
        name: 'Stale Team',
        source: 'entra',
        idOnTheSource: 'stale-grp-1',
        memberIds: [],
      });
      const cache = createFakeCache();
      let openLockGate: (() => void) | undefined;
      const lockGate = new Promise<void>((resolve) => {
        openLockGate = resolve;
      });
      const lockedCache = Object.assign(cache, {
        acquireLock: jest.fn(async () => {
          await lockGate;
          return 'lock-token';
        }),
        releaseLock: jest.fn(async () => undefined),
        lockWaitMs: 1000,
      });
      const cachedMethods = createUserGroupMethods(mongoose, {
        getCache: jest.fn(() => lockedCache),
      });
      const params = { userId: user._id, role: SystemRoles.USER, idOnTheSource: 'stale-ext-1' };

      const pendingRead = cachedMethods.getUserPrincipals(params);
      await new Promise((resolve) => setTimeout(resolve, 10));
      /** Mutation lands while the pending build is parked on the lock */
      await cachedMethods.addUserToGroup(user._id, group.id);
      openLockGate!();
      const principals = await pendingRead;

      expect(groupPrincipalIds(principals)).toEqual([group.id]);
      expect(cache.set).not.toHaveBeenCalled();
      expect(cache.store.has('stale-ext-1')).toBe(false);

      const fresh = await cachedMethods.getUserPrincipals(params);
      expect(groupPrincipalIds(fresh)).toEqual([group.id]);
      expect(cache.set).toHaveBeenCalledTimes(1);
    });

    it('starts a fresh build for reads after invalidation instead of joining a stale one', async () => {
      const user = await createTestUser({ idOnTheSource: 'rejoin-ext-1' });
      const group = await seedGroup({
        name: 'Rejoin Team',
        source: 'entra',
        idOnTheSource: 'rejoin-grp-1',
        memberIds: [],
      });
      const cache = createFakeCache();
      let openReleaseGate: (() => void) | undefined;
      const releaseGate = new Promise<void>((resolve) => {
        openReleaseGate = resolve;
      });
      const lockedCache = Object.assign(cache, {
        acquireLock: jest.fn(async () => 'lock-token'),
        releaseLock: jest
          .fn(async () => undefined)
          .mockImplementationOnce(async () => {
            await releaseGate;
          }),
        lockWaitMs: 1000,
      });
      const cachedMethods = createUserGroupMethods(mongoose, {
        getCache: jest.fn(() => lockedCache),
      });
      const params = { userId: user._id, role: SystemRoles.USER, idOnTheSource: 'rejoin-ext-1' };

      /** First read finishes its DB work but stays unsettled, parked on releaseLock */
      const parkedRead = cachedMethods.getUserPrincipals(params);
      await new Promise((resolve) => setTimeout(resolve, 25));
      await cachedMethods.addUserToGroup(user._id, group.id);

      /** A read issued after the mutation must not join the parked pre-mutation build */
      const freshRead = await cachedMethods.getUserPrincipals(params);
      expect(groupPrincipalIds(freshRead)).toEqual([group.id]);

      openReleaseGate!();
      expect(groupPrincipalIds(await parkedRead)).toEqual([]);
    });

    it('caches and invalidates under tenant-scoped keys within a tenant context', async () => {
      /** Seed under tenant-a so the group is RLS-visible when reads run in that tenant context. */
      const { user, group } = await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
        const seededUser = await createTestUser({ idOnTheSource: 'tenant-ext-1' });
        const seededGroup = await seedGroup({
          name: 'Tenant Team',
          source: 'entra',
          idOnTheSource: 'tenant-grp-1',
          memberIds: ['tenant-ext-1'],
        });
        return { user: seededUser, group: seededGroup };
      });
      const cache = createFakeCache();
      const cachedMethods = createCachedMethods(cache);
      const params = { userId: user._id, role: SystemRoles.USER, idOnTheSource: 'tenant-ext-1' };

      await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
        expect(groupPrincipalIds(await cachedMethods.getUserPrincipals(params))).toEqual([
          group.id,
        ]);
      });
      expect(cache.store.has('tenant-ext-1:tenant-a')).toBe(true);

      await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
        await cachedMethods.removeUserFromGroup(user._id, group.id);
      });
      expect(cache.store.has('tenant-ext-1:tenant-a')).toBe(false);
      expect(cache.delete).toHaveBeenCalledWith('tenant-ext-1:tenant-a');
      expect(cache.delete).toHaveBeenCalledWith('tenant-ext-1');
    });

    it('runs a delayed second invalidation to evict cross-process stale rewrites', async () => {
      const user = await createTestUser({ idOnTheSource: 'second-ext-1' });
      const group = await seedGroup({
        name: 'Second Pass Team',
        source: 'entra',
        idOnTheSource: 'second-grp-1',
        memberIds: [],
      });
      const cache = createFakeCache();
      const lockedCache = Object.assign(cache, {
        crossProcess: true,
        acquireLock: jest.fn(async () => 'lock-token'),
        releaseLock: jest.fn(async () => undefined),
        lockWaitMs: 0,
        staleEvictionDelayMs: 200,
      });
      const cachedMethods = createUserGroupMethods(mongoose, {
        getCache: jest.fn(() => lockedCache),
      });
      const params = { userId: user._id, role: SystemRoles.USER, idOnTheSource: 'second-ext-1' };

      await cachedMethods.addUserToGroup(user._id, group.id);
      expect(cache.delete).toHaveBeenCalledTimes(1);

      /** Another container re-caches pre-mutation memberships after the first delete */
      cache.store.set('second-ext-1', []);
      await new Promise((resolve) => setTimeout(resolve, 700));

      expect(cache.store.has('second-ext-1')).toBe(false);
      expect(groupPrincipalIds(await cachedMethods.getUserPrincipals(params))).toEqual([group.id]);
    });

    it('runs the delayed second invalidation on cross-process stores without build locks', async () => {
      const user = await createTestUser({ idOnTheSource: 'nolock-ext-1' });
      await seedGroup({
        name: 'No Lock Team',
        source: 'entra',
        idOnTheSource: 'nolock-grp-1',
        memberIds: ['nolock-ext-1'],
      });
      const cache = createFakeCache();
      const crossProcessCache = Object.assign(cache, {
        crossProcess: true,
        lockWaitMs: 0,
        staleEvictionDelayMs: 200,
      });
      const cachedMethods = createUserGroupMethods(mongoose, {
        getCache: jest.fn(() => crossProcessCache),
      });

      await cachedMethods.removeUserFromAllGroups(user._id);
      expect(cache.delete).toHaveBeenCalledTimes(1);

      cache.store.set(user._id, []);
      await new Promise((resolve) => setTimeout(resolve, 700));

      expect(cache.store.has(user._id)).toBe(false);
    });

    it('takes over the build when the lock frees without a cache fill', async () => {
      const user = await createTestUser({ idOnTheSource: 'takeover-ext-1' });
      const group = await seedGroup({
        name: 'Takeover Team',
        source: 'entra',
        idOnTheSource: 'takeover-grp-1',
        memberIds: ['takeover-ext-1'],
      });
      const cache = createFakeCache();
      const lockedCache = Object.assign(cache, {
        crossProcess: true,
        acquireLock: jest
          .fn(async (): Promise<string | null> => 'lock-token')
          .mockResolvedValueOnce(null),
        releaseLock: jest.fn(async () => undefined),
        lockWaitMs: 5000,
      });
      const cachedMethods = createUserGroupMethods(mongoose, {
        getCache: jest.fn(() => lockedCache),
      });

      const startedAt = Date.now();
      const principals = await cachedMethods.getUserPrincipals({
        userId: user._id,
        role: SystemRoles.USER,
        idOnTheSource: 'takeover-ext-1',
      });

      /** The poller re-attempts the lock instead of sleeping out the 5s wait budget */
      expect(Date.now() - startedAt).toBeLessThan(1500);
      expect(groupPrincipalIds(principals)).toEqual([group.id]);
      expect(lockedCache.acquireLock).toHaveBeenCalledTimes(2);
      expect(lockedCache.releaseLock).toHaveBeenCalledWith(
        'USER_PRINCIPALS_LOCK:takeover-ext-1',
        'lock-token',
      );
    });

    it('clears the cache for aggregation-pipeline bulk updates touching memberIds', async () => {
      await seedGroup({
        name: 'Pipeline Team',
        source: 'entra',
        idOnTheSource: 'pipe-grp-1',
        memberIds: ['pipe-ext-1'],
      });
      const cache = createFakeCache();
      const cachedMethods = createCachedMethods(cache);
      const pipelineUpdate = [{ $set: { memberIds: ['pipe-ext-2'] } }] as unknown as Record<
        string,
        unknown
      >;

      await cachedMethods.bulkUpdateGroups({ idOnTheSource: 'pipe-grp-1' }, pipelineUpdate);

      expect(cache.clear).toHaveBeenCalledTimes(1);
    });

    it('skips the namespace clear for no-op bulk membership replacements', async () => {
      await seedGroup({
        name: 'Noop Team',
        source: 'entra',
        idOnTheSource: 'noop-grp-1',
        memberIds: ['noop-ext-1'],
      });
      const cache = createFakeCache();
      const cachedMethods = createCachedMethods(cache);

      await cachedMethods.bulkUpdateGroups(
        { _id: newId() },
        { $set: { memberIds: ['noop-ext-2'] } },
      );

      expect(cache.clear).not.toHaveBeenCalled();
      expect(cache.delete).not.toHaveBeenCalled();
    });
  });

  describe('syncUserEntraGroups', () => {
    it('creates new groups and adds user as member', async () => {
      const user = await createTestUser({ idOnTheSource: 'user-ext-1' });

      const { addedGroups, removedGroups } = await methods.syncUserEntraGroups(user._id, [
        { id: 'entra-g1', name: 'Entra Group 1' },
        { id: 'entra-g2', name: 'Entra Group 2', description: 'desc', email: 'g2@co.com' },
      ]);

      expect(addedGroups).toHaveLength(2);
      expect(removedGroups).toHaveLength(0);

      const entraGroups = await methods.listGroups({ source: 'entra' });
      expect(entraGroups).toHaveLength(2);
      expect(entraGroups.every((g) => g.memberIds!.includes('user-ext-1'))).toBe(true);
    });

    it('adds user to existing group they are not a member of', async () => {
      const user = await createTestUser({ idOnTheSource: 'user-ext-1' });
      await seedGroup({
        name: 'Existing Entra Group',
        source: 'entra',
        idOnTheSource: 'entra-g1',
        memberIds: ['other-user'],
      });

      const { addedGroups } = await methods.syncUserEntraGroups(user._id, [
        { id: 'entra-g1', name: 'Existing Entra Group' },
      ]);

      expect(addedGroups).toHaveLength(1);
      const group = await groupByExternalId('entra-g1');
      expect(group!.memberIds).toContain('user-ext-1');
      expect(group!.memberIds).toContain('other-user');
    });

    it('skips groups the user is already a member of', async () => {
      const user = await createTestUser({ idOnTheSource: 'user-ext-1' });
      await seedGroup({
        name: 'Already Member',
        source: 'entra',
        idOnTheSource: 'entra-g1',
        memberIds: ['user-ext-1'],
      });

      const { addedGroups } = await methods.syncUserEntraGroups(user._id, [
        { id: 'entra-g1', name: 'Already Member' },
      ]);

      expect(addedGroups).toHaveLength(0);
    });

    it('removes user from stale entra groups', async () => {
      const user = await createTestUser({ idOnTheSource: 'user-ext-1' });
      await seedGroup({
        name: 'Stale Group',
        source: 'entra',
        idOnTheSource: 'entra-stale',
        memberIds: ['user-ext-1'],
      });

      const { removedGroups } = await methods.syncUserEntraGroups(user._id, []);

      expect(removedGroups).toHaveLength(1);
      expect(removedGroups[0].name).toBe('Stale Group');
      const group = await groupByExternalId('entra-stale');
      expect(group!.memberIds ?? []).not.toContain('user-ext-1');
    });

    it('handles add-and-remove in one sync call', async () => {
      const user = await createTestUser({ idOnTheSource: 'user-ext-1' });

      await seedGroup({
        name: 'Keep Group',
        source: 'entra',
        idOnTheSource: 'entra-keep',
        memberIds: ['user-ext-1'],
      });
      await seedGroup({
        name: 'Remove Group',
        source: 'entra',
        idOnTheSource: 'entra-remove',
        memberIds: ['user-ext-1'],
      });

      const { addedGroups, removedGroups } = await methods.syncUserEntraGroups(user._id, [
        { id: 'entra-keep', name: 'Keep Group' },
        { id: 'entra-new', name: 'New Group' },
      ]);

      expect(addedGroups).toHaveLength(1);
      expect(addedGroups[0].name).toBe('New Group');
      expect(removedGroups).toHaveLength(1);
      expect(removedGroups[0].name).toBe('Remove Group');
    });

    it('preserves local groups during entra sync', async () => {
      const user = await createTestUser({ idOnTheSource: 'user-ext-1' });
      await seedGroup({ name: 'Local Group', source: 'local', memberIds: ['user-ext-1'] });

      await methods.syncUserEntraGroups(user._id, []);

      const localGroup = await groupByName('Local Group');
      expect(localGroup!.memberIds).toContain('user-ext-1');
    });

    it('throws when user does not exist', async () => {
      await expect(
        methods.syncUserEntraGroups(newId(), [{ id: 'g1', name: 'Group' }]),
      ).rejects.toThrow(/User not found/);
    });

    it('returns the updated user document', async () => {
      const user = await createTestUser({ idOnTheSource: 'user-ext-1' });
      const { user: updatedUser } = await methods.syncUserEntraGroups(user._id, []);
      expect(updatedUser._id.toString()).toBe(user._id);
    });
  });

  describe('calculateRelevanceScore', () => {
    it('returns 100 for exact match', () => {
      const score = methods.calculateRelevanceScore(
        { type: PrincipalType.USER, name: 'alice', source: 'local' },
        'alice',
      );
      expect(score).toBe(100);
    });

    it('returns 80 for starts-with match', () => {
      const score = methods.calculateRelevanceScore(
        { type: PrincipalType.USER, name: 'alice-smith', source: 'local' },
        'alice',
      );
      expect(score).toBe(80);
    });

    it('returns 50 for contains match', () => {
      const score = methods.calculateRelevanceScore(
        { type: PrincipalType.USER, name: 'bob-alice-jones', source: 'local' },
        'alice',
      );
      expect(score).toBe(50);
    });

    it('returns 10 (default) when no substring or exact match', () => {
      const score = methods.calculateRelevanceScore(
        { type: PrincipalType.USER, name: 'bob', source: 'local' },
        'zzz',
      );
      expect(score).toBe(10);
    });

    it('checks email and username for USER type', () => {
      const score = methods.calculateRelevanceScore(
        {
          type: PrincipalType.USER,
          name: 'other',
          email: 'alice@test.com',
          username: 'alice',
          source: 'local',
        },
        'alice',
      );
      expect(score).toBe(100);
    });

    it('checks description for GROUP type', () => {
      const score = methods.calculateRelevanceScore(
        { type: PrincipalType.GROUP, name: 'other', description: 'alice team', source: 'local' },
        'alice',
      );
      expect(score).toBe(80);
    });

    it('picks the highest score across multiple fields', () => {
      const score = methods.calculateRelevanceScore(
        {
          type: PrincipalType.USER,
          name: 'contains-alice-here',
          email: 'alice@test.com',
          source: 'local',
        },
        'alice',
      );
      expect(score).toBe(80);
    });

    it('does not treat regex metacharacters as wildcards', () => {
      const score = methods.calculateRelevanceScore(
        { type: PrincipalType.USER, name: 'xYz', source: 'local' },
        'x.z',
      );
      expect(score).toBe(10);
    });
  });

  describe('sortPrincipalsByRelevance', () => {
    it('sorts by score descending', () => {
      const items = [
        { type: PrincipalType.USER, name: 'low', _searchScore: 10 },
        { type: PrincipalType.USER, name: 'high', _searchScore: 100 },
        { type: PrincipalType.USER, name: 'mid', _searchScore: 50 },
      ];

      const sorted = methods.sortPrincipalsByRelevance(items);
      expect(sorted.map((i) => i._searchScore)).toEqual([100, 50, 10]);
    });

    it('prioritizes USER over GROUP at equal scores', () => {
      const items = [
        { type: PrincipalType.GROUP, name: 'group', _searchScore: 80 },
        { type: PrincipalType.USER, name: 'user', _searchScore: 80 },
      ];

      const sorted = methods.sortPrincipalsByRelevance(items);
      expect(sorted[0].type).toBe(PrincipalType.USER);
    });

    it('sorts alphabetically by name at equal scores and types', () => {
      const items = [
        { type: PrincipalType.USER, name: 'charlie', _searchScore: 80 },
        { type: PrincipalType.USER, name: 'alice', _searchScore: 80 },
        { type: PrincipalType.USER, name: 'bob', _searchScore: 80 },
      ];

      const sorted = methods.sortPrincipalsByRelevance(items);
      expect(sorted.map((i) => i.name)).toEqual(['alice', 'bob', 'charlie']);
    });

    it('handles missing _searchScore (falls back to 0)', () => {
      const items = [
        { type: PrincipalType.USER, name: 'a' },
        { type: PrincipalType.USER, name: 'b', _searchScore: 50 },
      ];

      const sorted = methods.sortPrincipalsByRelevance(items);
      expect(sorted[0]._searchScore).toBe(50);
    });

    it('uses email as fallback name for sorting', () => {
      const items = [
        { type: PrincipalType.USER, email: 'z@test.com', _searchScore: 80 },
        { type: PrincipalType.USER, email: 'a@test.com', _searchScore: 80 },
      ];

      const sorted = methods.sortPrincipalsByRelevance(items);
      expect(sorted[0].email).toBe('a@test.com');
    });
  });

  describe('searchPrincipals', () => {
    beforeEach(async () => {
      await seedUser(t.db, {
        name: 'Alice Smith',
        email: 'alice@test.com',
        username: 'alice',
        provider: 'local',
      });
      await seedUser(t.db, {
        name: 'Bob Jones',
        email: 'bob@test.com',
        username: 'bob',
        provider: 'local',
      });
      await seedGroup({ name: 'Alpha Team', source: 'local' });
      await seedGroup({ name: 'Beta Team', source: 'local' });
      await t.db.insert(roles).values([
        { id: newId(), name: 'admin', tenantId: getInsertTenantId() },
        { id: newId(), name: 'moderator', tenantId: getInsertTenantId() },
      ]);
    });

    it('returns empty array for empty search pattern', async () => {
      const results = await methods.searchPrincipals('');
      expect(results).toEqual([]);
    });

    it('returns empty array for whitespace-only pattern', async () => {
      const results = await methods.searchPrincipals('   ');
      expect(results).toEqual([]);
    });

    it('treats regex metacharacters as literal search text', async () => {
      await seedUser(t.db, {
        name: 'Literal .* User',
        email: 'literal-star@test.com',
        username: 'literal-star',
        provider: 'local',
      });

      const results = await methods.searchPrincipals('.*', 10, [PrincipalType.USER]);

      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('Literal .* User');
    });

    it('handles invalid regex syntax as literal search text', async () => {
      await seedUser(t.db, {
        name: 'Regex [invalid User',
        email: 'regex-invalid@test.com',
        username: 'regex-invalid',
        provider: 'local',
      });

      const results = await methods.searchPrincipals('[invalid', 10, [PrincipalType.USER]);

      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('Regex [invalid User');
    });

    it('finds matching users', async () => {
      const results = await methods.searchPrincipals('alice');
      const userResults = results.filter((r) => r.type === PrincipalType.USER);
      expect(userResults.length).toBeGreaterThanOrEqual(1);
      expect(userResults[0].name).toBe('Alice Smith');
    });

    it('finds matching groups', async () => {
      const results = await methods.searchPrincipals('alpha');
      const groupResults = results.filter((r) => r.type === PrincipalType.GROUP);
      expect(groupResults.length).toBeGreaterThanOrEqual(1);
      expect(groupResults[0].name).toBe('Alpha Team');
    });

    it('finds matching roles', async () => {
      const results = await methods.searchPrincipals('admin');
      const roleResults = results.filter((r) => r.type === PrincipalType.ROLE);
      expect(roleResults.length).toBeGreaterThanOrEqual(1);
      expect(roleResults[0].name).toBe('admin');
    });

    it('filters by ROLE type only', async () => {
      const results = await methods.searchPrincipals('mod', 10, [PrincipalType.ROLE]);
      expect(results.every((r) => r.type === PrincipalType.ROLE)).toBe(true);
      expect(results.length).toBeGreaterThanOrEqual(1);
    });

    it('filters by USER type only', async () => {
      const results = await methods.searchPrincipals('a', 10, [PrincipalType.USER]);
      expect(results.every((r) => r.type === PrincipalType.USER)).toBe(true);
    });

    it('filters by GROUP type only', async () => {
      const results = await methods.searchPrincipals('team', 10, [PrincipalType.GROUP]);
      expect(results.every((r) => r.type === PrincipalType.GROUP)).toBe(true);
      expect(results.length).toBeGreaterThanOrEqual(1);
    });

    it('respects limitPerType', async () => {
      const results = await methods.searchPrincipals('a', 1);
      const userResults = results.filter((r) => r.type === PrincipalType.USER);
      expect(userResults.length).toBeLessThanOrEqual(1);
    });

    it('returns combined results across types without filter', async () => {
      const results = await methods.searchPrincipals('a');
      const types = new Set(results.map((r) => r.type));
      expect(types.size).toBeGreaterThanOrEqual(2);
    });

    it('finds users by username', async () => {
      const results = await methods.searchPrincipals('alice', 10, [PrincipalType.USER]);
      expect(results.length).toBeGreaterThanOrEqual(1);
    });

    it('transforms user results to TPrincipalSearchResult format', async () => {
      const results = await methods.searchPrincipals('alice', 10, [PrincipalType.USER]);
      expect(results[0]).toEqual(
        expect.objectContaining({
          type: PrincipalType.USER,
          name: 'Alice Smith',
          source: 'local',
        }),
      );
      expect(results[0].id).toBeDefined();
    });

    it('transforms group results to TPrincipalSearchResult format', async () => {
      const results = await methods.searchPrincipals('alpha', 10, [PrincipalType.GROUP]);
      expect(results[0]).toEqual(
        expect.objectContaining({
          type: PrincipalType.GROUP,
          name: 'Alpha Team',
          source: 'local',
        }),
      );
      expect(results[0].id).toBeDefined();
      expect(results[0].memberCount).toBeDefined();
    });
  });

  describe('findGroupByQuery', () => {
    it('finds a group by custom filter', async () => {
      await seedGroup({ name: 'Target', source: 'local', email: 'target@co.com' });
      const found = await methods.findGroupByQuery({ email: 'target@co.com' });
      expect(found).toBeTruthy();
      expect(found!.name).toBe('Target');
    });

    it('returns null when no match', async () => {
      const found = await methods.findGroupByQuery({ name: 'Nonexistent' });
      expect(found).toBeNull();
    });
  });

  describe('updateGroupById', () => {
    it('updates the group and returns the new document', async () => {
      const group = await seedGroup({ name: 'Old Name', source: 'local' });
      const updated = await methods.updateGroupById(group.id, { name: 'New Name' });
      expect(updated!.name).toBe('New Name');
    });

    it('returns null when group does not exist', async () => {
      const updated = await methods.updateGroupById(newId(), { name: 'X' });
      expect(updated).toBeNull();
    });
  });

  describe('bulkUpdateGroups', () => {
    it('updates all groups matching the filter', async () => {
      await seedGroup({ name: 'Group A', source: 'entra', idOnTheSource: 'ext-a' });
      await seedGroup({ name: 'Group B', source: 'entra', idOnTheSource: 'ext-b' });
      await seedGroup({ name: 'Group C', source: 'local' });

      const result = await methods.bulkUpdateGroups(
        { source: 'entra' },
        { $set: { description: 'synced' } },
      );

      expect(result.modifiedCount).toBe(2);
      const synced = await methods.listGroups({ search: 'synced' });
      expect(synced).toHaveLength(2);
    });

    it('returns zero when no groups match', async () => {
      const result = await methods.bulkUpdateGroups(
        { source: 'entra' },
        { $set: { description: 'x' } },
      );
      expect(result.modifiedCount).toBe(0);
    });
  });
});
