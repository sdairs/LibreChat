import mongoose from 'mongoose';
import { v7 as uuidv7 } from 'uuid';
import { sql } from 'drizzle-orm';
import { createMethods, setDbForTests, getInsertTenantId } from '@librechat/data-schemas';
import { PrincipalType, ResourceType, AccessRoleIds } from 'librechat-data-provider';
import { createTestDb, seedUser, truncateAllTables } from '@librechat/data-schemas/testing';
import type { IAclEntry } from '@librechat/data-schemas';
import {
  grantCreationPermissions,
  ensureLinkPermissions,
  updateSharedLinkPermissionsExpiration,
  deleteSharedLinkWithCleanup,
  deleteConvoSharedLinksWithCleanup,
  deleteAllSharedLinksWithCleanup,
} from './service';

// Mock only the logger; every other export (setDbForTests, createMethods, …) stays real so the
// injected test DB and the method code share one module instance (p2-conventions §7).
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

const newId = (): string => uuidv7();

// The published `./testing` subpath ships no `.d.ts` for the opaque DB handle brand that
// `setDbForTests` expects, so widen the injection at the one boundary (harness dist-types gap).
const injectTestDb = setDbForTests as (handle: unknown) => void;

let t: Awaited<ReturnType<typeof createTestDb>>;
let dbMethods: ReturnType<typeof createMethods>;
let userId: string;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  t = await createTestDb();
  injectTestDb(t.app);
  dbMethods = createMethods(mongoose);
});

afterAll(async () => {
  injectTestDb(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
  await dbMethods.seedDefaultRoles();
  userId = await seedUser(t.db);
});

interface LinkOverrides {
  conversationId?: string;
  expiredAt?: Date | null;
  user?: string | null;
}

async function createTestLink(
  overrides: LinkOverrides = {},
): Promise<{ _id: string; shareId: string; conversationId: string }> {
  const id = newId();
  const shareId = `share-${newId()}`;
  const conversationId = overrides.conversationId ?? newId();
  const user = overrides.user === undefined ? userId : overrides.user;
  const expiredAt = overrides.expiredAt ?? null;
  await t.db.execute(sql`
    INSERT INTO shared_links (id, share_id, conversation_id, user_id, message_ids, expired_at, tenant_id)
    VALUES (${id}, ${shareId}, ${conversationId}, ${user}, '{}'::uuid[], ${expiredAt}, ${getInsertTenantId()})
  `);
  return { _id: id, shareId, conversationId };
}

function aclEntriesFor(resourceId: string): Promise<IAclEntry[]> {
  return dbMethods.findEntriesByResource(ResourceType.SHARED_LINK, resourceId);
}

async function dropOwnerRole(): Promise<void> {
  await t.db.execute(
    sql`DELETE FROM access_roles WHERE access_role_id = ${AccessRoleIds.SHARED_LINK_OWNER}`,
  );
}

describe('grantCreationPermissions', () => {
  test('creates OWNER and PUBLIC VIEWER AclEntries', async () => {
    const link = await createTestLink();
    await grantCreationPermissions(link._id, userId, true);

    const entries = await aclEntriesFor(link._id);
    expect(entries).toHaveLength(2);

    const owner = entries.find((e) => e.principalType === PrincipalType.USER);
    expect(owner).toBeDefined();
    expect(owner!.principalId!.toString()).toBe(userId);

    const pub = entries.find((e) => e.principalType === PrincipalType.PUBLIC);
    expect(pub).toBeDefined();
  });

  test('creates only OWNER when grantPublic is false', async () => {
    const link = await createTestLink();
    await grantCreationPermissions(link._id, userId, false);

    const entries = await aclEntriesFor(link._id);
    expect(entries).toHaveLength(1);
    expect(entries[0].principalType).toBe(PrincipalType.USER);
  });

  test('propagates shared link expiration to created AclEntries', async () => {
    const expiredAt = new Date(Date.now() + 60 * 60 * 1000);
    const link = await createTestLink({ expiredAt });

    await grantCreationPermissions(link._id, userId, true, expiredAt);

    const entries = await aclEntriesFor(link._id);
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(entry.expiredAt?.toISOString()).toBe(expiredAt.toISOString());
    }
  });

  test('deletes SharedLink when OWNER grant fails', async () => {
    const link = await createTestLink();
    await dropOwnerRole();

    await expect(grantCreationPermissions(link._id, userId, true)).rejects.toThrow();

    const linkAfter = await dbMethods.getSharedLinkById(link._id);
    expect(linkAfter).toBeNull();
  });
});

describe('ensureLinkPermissions', () => {
  test('creates OWNER AclEntry for legacy link with no entries', async () => {
    const link = await createTestLink();

    expect(await aclEntriesFor(link._id)).toHaveLength(0);

    await ensureLinkPermissions(link._id, userId);

    const entries = await aclEntriesFor(link._id);
    expect(entries).toHaveLength(1);
    expect(entries[0].principalType).toBe(PrincipalType.USER);
  });

  test('is idempotent — does not duplicate on repeated calls', async () => {
    const link = await createTestLink();

    await ensureLinkPermissions(link._id, userId);
    await ensureLinkPermissions(link._id, userId);

    const entries = await aclEntriesFor(link._id);
    expect(entries).toHaveLength(1);
  });

  test('is a no-op when the shared link does not exist', async () => {
    const unknownId = newId();
    await ensureLinkPermissions(unknownId, userId);
    expect(await aclEntriesFor(unknownId)).toHaveLength(0);
  });

  test('does not delete the SharedLink on failure', async () => {
    const link = await createTestLink();
    await dropOwnerRole();

    await ensureLinkPermissions(link._id, userId);

    const linkAfter = await dbMethods.getSharedLinkById(link._id);
    expect(linkAfter).not.toBeNull();
  });
});

describe('updateSharedLinkPermissionsExpiration', () => {
  test('sets and clears expiration on shared-link AclEntries', async () => {
    const link = await createTestLink();
    await grantCreationPermissions(link._id, userId, true);

    const expiredAt = new Date(Date.now() + 60 * 60 * 1000);
    await updateSharedLinkPermissionsExpiration(link._id, expiredAt);

    const expiringEntries = await aclEntriesFor(link._id);
    expect(expiringEntries).toHaveLength(2);
    for (const entry of expiringEntries) {
      expect(entry.expiredAt?.toISOString()).toBe(expiredAt.toISOString());
    }

    await updateSharedLinkPermissionsExpiration(link._id, null);

    const retainedEntries = await aclEntriesFor(link._id);
    expect(retainedEntries).toHaveLength(2);
    for (const entry of retainedEntries) {
      expect(entry).not.toHaveProperty('expiredAt');
    }
  });
});

describe('deleteSharedLinkWithCleanup', () => {
  test('deletes link and triggers ACL cleanup', async () => {
    const link = await createTestLink();
    await grantCreationPermissions(link._id, userId, true);

    const result = await deleteSharedLinkWithCleanup(userId, link.shareId);

    expect(result).toMatchObject({ success: true, shareId: link.shareId });
    expect(result!._id).toBe(link._id);

    const linkAfter = await dbMethods.getSharedLinkById(link._id);
    expect(linkAfter).toBeNull();

    // ACL cleanup is async (fire-and-forget), wait briefly
    await sleep(100);
    const aclAfter = await aclEntriesFor(link._id);
    expect(aclAfter).toHaveLength(0);
  });

  test('returns null when link not found', async () => {
    const result = await deleteSharedLinkWithCleanup(userId, 'nonexistent');
    expect(result).toBeNull();
  });
});

describe('deleteConvoSharedLinksWithCleanup', () => {
  test('deletes all links for conversation and cleans up ACLs', async () => {
    const conversationId = newId();
    const link1 = await createTestLink({ conversationId });
    const link2 = await createTestLink({ conversationId });
    await grantCreationPermissions(link1._id, userId, true);
    await grantCreationPermissions(link2._id, userId, false);

    const result = await deleteConvoSharedLinksWithCleanup(userId, conversationId);

    expect(result.deletedCount).toBe(2);

    await sleep(100);
    const aclAfter = await dbMethods.findEntriesByResources(ResourceType.SHARED_LINK, [
      link1._id,
      link2._id,
    ]);
    expect(aclAfter).toHaveLength(0);
  });
});

describe('deleteAllSharedLinksWithCleanup', () => {
  test('deletes all user links and cleans up ACLs', async () => {
    const link1 = await createTestLink();
    const link2 = await createTestLink();
    await grantCreationPermissions(link1._id, userId, true);
    await grantCreationPermissions(link2._id, userId, true);

    const result = await deleteAllSharedLinksWithCleanup(userId);

    expect(result.deletedCount).toBe(2);

    await sleep(100);
    const aclAfter = await dbMethods.findEntriesByResources(ResourceType.SHARED_LINK, [
      link1._id,
      link2._id,
    ]);
    expect(aclAfter).toHaveLength(0);
  });
});
