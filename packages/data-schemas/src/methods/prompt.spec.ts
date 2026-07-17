import mongoose from 'mongoose';
import { ResourceType, PrincipalType, PermissionBits } from 'librechat-data-provider';

import type { TestDb } from '~/testing';

import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { getInsertTenantId, newId, setDbForTests } from '~/db';
import { promptGroups, prompts } from '~/db/schema';
import { createMethods } from './index';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
  silent: true,
}));

const OWNER_BITS =
  PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE;
const EDITOR_BITS = PermissionBits.VIEW | PermissionBits.EDIT;
const VIEWER_BITS = PermissionBits.VIEW;

let t: TestDb;
let methods: ReturnType<typeof createMethods>;
let userIds: Record<'owner' | 'editor' | 'viewer' | 'admin' | 'noAccess', string>;

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
  methods = createMethods(mongoose);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
  userIds = {
    owner: await seedUser(t.db, { name: 'Prompt Owner', email: 'owner@example.com' }),
    editor: await seedUser(t.db, { name: 'Prompt Editor', email: 'editor@example.com' }),
    viewer: await seedUser(t.db, { name: 'Prompt Viewer', email: 'viewer@example.com' }),
    admin: await seedUser(t.db, { name: 'Admin User', email: 'admin@example.com', role: 'ADMIN' }),
    noAccess: await seedUser(t.db, { name: 'No Access', email: 'noaccess@example.com' }),
  };
});

/** Inserts a `prompt_groups` row (no production prompt) and returns its uuid id. */
async function createPromptGroupRow(
  author: string,
  overrides: Partial<typeof promptGroups.$inferInsert> = {},
): Promise<string> {
  const [row] = await t.db
    .insert(promptGroups)
    .values({
      id: newId(),
      name: 'Test Group',
      category: '',
      authorName: 'Author',
      productionId: null,
      ...overrides,
      author,
      tenantId: getInsertTenantId(),
    })
    .returning({ id: promptGroups.id });
  return row.id;
}

/** Grants an ACL role (by raw permission bits) to a principal on a promptGroup resource. */
async function grant(
  principalType: PrincipalType,
  principalId: string | null,
  resourceId: string,
  permBits: number,
): Promise<void> {
  await methods.grantPermission(
    principalType,
    principalId,
    ResourceType.PROMPTGROUP,
    resourceId,
    permBits,
    userIds.owner,
  );
}

/** Resolves whether a user has the required permission on a promptGroup (via user principals). */
async function checkPermission({
  userId,
  resourceId,
  requiredPermission,
  includePublic = false,
}: {
  userId: string;
  resourceId: string;
  requiredPermission: number;
  includePublic?: boolean;
}): Promise<boolean> {
  const principals = await methods.getUserPrincipals({ userId });
  const filtered = includePublic
    ? principals
    : principals.filter((p) => p.principalType !== PrincipalType.PUBLIC);
  return methods.hasPermission(filtered, ResourceType.PROMPTGROUP, resourceId, requiredPermission);
}

describe('Prompt ACL Permissions', () => {
  describe('Creating Prompts with Permissions', () => {
    it('should grant owner permissions when creating a prompt', async () => {
      const groupId = await createPromptGroupRow(userIds.owner);

      await methods.savePrompt({
        prompt: { prompt: 'Test prompt content', name: 'Test Prompt', type: 'text', groupId },
        author: userIds.owner,
      });

      await grant(PrincipalType.USER, userIds.owner, groupId, OWNER_BITS);

      const entries = await methods.findEntriesByResource(ResourceType.PROMPTGROUP, groupId);
      const ownerEntry = entries.find(
        (e) =>
          e.principalType === PrincipalType.USER && e.principalId?.toString() === userIds.owner,
      );

      expect(ownerEntry).toBeTruthy();
      expect(ownerEntry!.permBits).toBe(OWNER_BITS);
    });
  });

  describe('Accessing Prompts', () => {
    let promptGroupId: string;

    beforeEach(async () => {
      promptGroupId = await createPromptGroupRow(userIds.owner);
      await methods.savePrompt({
        prompt: { prompt: 'Test prompt for access control', type: 'text', groupId: promptGroupId },
        author: userIds.owner,
      });
      await grant(PrincipalType.USER, userIds.owner, promptGroupId, OWNER_BITS);
    });

    it('owner should have full access to their prompt', async () => {
      expect(
        await checkPermission({
          userId: userIds.owner,
          resourceId: promptGroupId,
          requiredPermission: PermissionBits.VIEW,
        }),
      ).toBe(true);
      expect(
        await checkPermission({
          userId: userIds.owner,
          resourceId: promptGroupId,
          requiredPermission: PermissionBits.EDIT,
        }),
      ).toBe(true);
    });

    it('user with viewer role should only have view access', async () => {
      await grant(PrincipalType.USER, userIds.viewer, promptGroupId, VIEWER_BITS);

      expect(
        await checkPermission({
          userId: userIds.viewer,
          resourceId: promptGroupId,
          requiredPermission: PermissionBits.VIEW,
        }),
      ).toBe(true);
      expect(
        await checkPermission({
          userId: userIds.viewer,
          resourceId: promptGroupId,
          requiredPermission: PermissionBits.EDIT,
        }),
      ).toBe(false);
    });

    it('user without permissions should have no access', async () => {
      expect(
        await checkPermission({
          userId: userIds.noAccess,
          resourceId: promptGroupId,
          requiredPermission: PermissionBits.VIEW,
        }),
      ).toBe(false);
    });

    it('admin should have no access without an explicit grant (bypass is middleware-only)', async () => {
      expect(
        await checkPermission({
          userId: userIds.admin,
          resourceId: promptGroupId,
          requiredPermission: PermissionBits.VIEW,
        }),
      ).toBe(false);
    });
  });

  describe('Group-based Access', () => {
    it('group members should inherit group permissions', async () => {
      const editorsGroup = await methods.createGroup({ name: 'Prompt Editors' });
      await methods.addUserToGroup(userIds.editor, editorsGroup._id.toString());

      const promptGroupId = await createPromptGroupRow(userIds.owner);
      await methods.savePrompt({
        prompt: { prompt: 'Group test prompt', type: 'text', groupId: promptGroupId },
        author: userIds.owner,
      });

      await grant(PrincipalType.GROUP, editorsGroup._id.toString(), promptGroupId, EDITOR_BITS);

      expect(
        await checkPermission({
          userId: userIds.editor,
          resourceId: promptGroupId,
          requiredPermission: PermissionBits.EDIT,
        }),
      ).toBe(true);

      expect(
        await checkPermission({
          userId: userIds.viewer,
          resourceId: promptGroupId,
          requiredPermission: PermissionBits.EDIT,
        }),
      ).toBe(false);
    });
  });

  describe('Public Access', () => {
    let publicGroupId: string;
    let privateGroupId: string;

    beforeEach(async () => {
      publicGroupId = await createPromptGroupRow(userIds.owner, { name: 'Public Group' });
      privateGroupId = await createPromptGroupRow(userIds.owner, { name: 'Private Group' });

      await methods.savePrompt({
        prompt: { prompt: 'Public prompt', type: 'text', groupId: publicGroupId },
        author: userIds.owner,
      });
      await methods.savePrompt({
        prompt: { prompt: 'Private prompt', type: 'text', groupId: privateGroupId },
        author: userIds.owner,
      });

      await grant(PrincipalType.PUBLIC, null, publicGroupId, VIEWER_BITS);
      await grant(PrincipalType.USER, userIds.owner, privateGroupId, OWNER_BITS);
    });

    it('public prompt should be accessible to any user', async () => {
      expect(
        await checkPermission({
          userId: userIds.noAccess,
          resourceId: publicGroupId,
          requiredPermission: PermissionBits.VIEW,
          includePublic: true,
        }),
      ).toBe(true);
    });

    it('private prompt should not be accessible to unauthorized users', async () => {
      expect(
        await checkPermission({
          userId: userIds.noAccess,
          resourceId: privateGroupId,
          requiredPermission: PermissionBits.VIEW,
          includePublic: true,
        }),
      ).toBe(false);
    });
  });

  describe('Prompt Deletion', () => {
    it('should remove ACL entries when the last prompt in a group is deleted', async () => {
      const promptGroupId = await createPromptGroupRow(userIds.owner);
      const result = await methods.savePrompt({
        prompt: { prompt: 'To be deleted', type: 'text', groupId: promptGroupId },
        author: userIds.owner,
      });
      const saved = result as { prompt?: { _id: string } };
      if (!saved.prompt) {
        throw new Error('Failed to save prompt');
      }

      await grant(PrincipalType.USER, userIds.owner, promptGroupId, OWNER_BITS);

      const beforeDelete = await methods.findEntriesByResource(
        ResourceType.PROMPTGROUP,
        promptGroupId,
      );
      expect(beforeDelete).toHaveLength(1);

      await methods.deletePrompt({ promptId: saved.prompt._id, groupId: promptGroupId });

      const afterDelete = await methods.findEntriesByResource(
        ResourceType.PROMPTGROUP,
        promptGroupId,
      );
      expect(afterDelete).toHaveLength(0);
    });
  });

  describe('Backwards Compatibility', () => {
    it('should handle prompts without ACL entries gracefully', async () => {
      const groupId = await createPromptGroupRow(userIds.owner);
      const [legacyPrompt] = await t.db
        .insert(prompts)
        .values({
          id: newId(),
          groupId,
          author: userIds.owner,
          prompt: 'Legacy prompt without ACL',
          type: 'text',
          tenantId: getInsertTenantId(),
        })
        .returning({ id: prompts.id });

      const prompt = (await methods.getPrompt({ _id: legacyPrompt.id })) as { _id: string } | null;
      expect(prompt).toBeTruthy();
      expect(String(prompt!._id)).toBe(legacyPrompt.id);
    });
  });
});
