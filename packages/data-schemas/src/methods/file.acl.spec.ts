import mongoose from 'mongoose';
import { ResourceType, PrincipalType, PermissionBits } from 'librechat-data-provider';

import type { TestDb } from '~/testing';
import type { FileMethods } from './file';

import { createAclEntryMethods } from './aclEntry';
import { createFileMethods } from './file';
import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { newId, setDbForTests } from '~/db';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let t: TestDb;
let fileMethods: FileMethods;
let aclMethods: ReturnType<typeof createAclEntryMethods>;

describe('File Access Control', () => {
  beforeAll(async () => {
    t = await createTestDb();
    setDbForTests(t.app);
    fileMethods = createFileMethods(mongoose);
    aclMethods = createAclEntryMethods(mongoose);
  });

  afterAll(async () => {
    setDbForTests(undefined);
    await t.drop();
  });

  beforeEach(async () => {
    await truncateAllTables(t);
  });

  describe('resource ACL entry operations', () => {
    /**
     * `acl_entries.resource_id` is a uuid with no FK (polymorphic), so these exercise the ACL grant
     * and permission-check semantics against a resource identified purely by uuid — the same path a
     * file-owning agent resource takes, without depending on the (separately ported) agent methods.
     */
    it('creates an ACL entry granting a user access to a resource', async () => {
      const userId = await seedUser(t.db);
      const authorId = await seedUser(t.db);
      const resourceId = newId();
      const fileIds = [newId(), newId(), newId(), newId()];

      for (const fileId of fileIds) {
        await fileMethods.createFile({
          user: authorId,
          file_id: fileId,
          filename: `file-${fileId}.txt`,
          filepath: `/uploads/${fileId}`,
          type: 'text/plain',
          bytes: 100,
        });
      }

      await aclMethods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW | PermissionBits.EDIT,
        authorId,
      );

      const entries = await aclMethods.findEntriesByResource(ResourceType.AGENT, resourceId);
      expect(entries).toHaveLength(1);
      expect(entries[0].principalId?.toString()).toBe(userId);
      expect(entries[0].principalType).toBe(PrincipalType.USER);

      const authorFiles = await fileMethods.getFiles({ user: authorId });
      expect(authorFiles).toHaveLength(fileIds.length);
    });

    it('grants full access to the resource owner via ACL', async () => {
      const authorId = await seedUser(t.db);
      const resourceId = newId();

      await aclMethods.grantPermission(
        PrincipalType.USER,
        authorId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE,
        authorId,
      );

      const hasView = await aclMethods.hasPermission(
        [{ principalType: PrincipalType.USER, principalId: authorId }],
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
      );
      const hasEdit = await aclMethods.hasPermission(
        [{ principalType: PrincipalType.USER, principalId: authorId }],
        ResourceType.AGENT,
        resourceId,
        PermissionBits.EDIT,
      );

      expect(hasView).toBe(true);
      expect(hasEdit).toBe(true);
    });

    it('denies access when no ACL entry exists', async () => {
      const userId = await seedUser(t.db);
      const resourceId = newId();

      const hasAccess = await aclMethods.hasPermission(
        [{ principalType: PrincipalType.USER, principalId: userId }],
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
      );

      expect(hasAccess).toBe(false);
    });

    it('denies EDIT when the user only has VIEW permission', async () => {
      const userId = await seedUser(t.db);
      const authorId = await seedUser(t.db);
      const resourceId = newId();

      await aclMethods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
        authorId,
      );

      const canView = await aclMethods.hasPermission(
        [{ principalType: PrincipalType.USER, principalId: userId }],
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
      );
      const canEdit = await aclMethods.hasPermission(
        [{ principalType: PrincipalType.USER, principalId: userId }],
        ResourceType.AGENT,
        resourceId,
        PermissionBits.EDIT,
      );

      expect(canView).toBe(true);
      expect(canEdit).toBe(false);
    });

    it('supports role-based permission grants', async () => {
      const userId = await seedUser(t.db, { role: 'ADMIN' });
      const authorId = await seedUser(t.db);
      const resourceId = newId();

      await aclMethods.grantPermission(
        PrincipalType.ROLE,
        'ADMIN',
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW | PermissionBits.EDIT,
        authorId,
      );

      const hasAccess = await aclMethods.hasPermission(
        [
          { principalType: PrincipalType.USER, principalId: userId },
          { principalType: PrincipalType.ROLE, principalId: 'ADMIN' },
        ],
        ResourceType.AGENT,
        resourceId,
        PermissionBits.VIEW,
      );

      expect(hasAccess).toBe(true);
    });
  });

  describe('getFiles with file queries', () => {
    it('should return files created by a set of file_ids', async () => {
      const userId = await seedUser(t.db);
      const otherUserId = await seedUser(t.db);
      const fileId1 = newId();
      const fileId2 = newId();

      await fileMethods.createFile({
        file_id: fileId1,
        user: userId,
        filename: 'file1.txt',
        filepath: '/uploads/file1.txt',
        type: 'text/plain',
        bytes: 100,
      });

      await fileMethods.createFile({
        file_id: fileId2,
        user: otherUserId,
        filename: 'file2.txt',
        filepath: '/uploads/file2.txt',
        type: 'text/plain',
        bytes: 200,
      });

      const found = await fileMethods.getFiles({ file_id: { $in: [fileId1, fileId2] } });
      expect(found).toHaveLength(2);
    });

    it('should return all files matching a user query', async () => {
      const userId = await seedUser(t.db);
      const fileId1 = newId();
      const fileId2 = newId();

      await fileMethods.createFile({
        file_id: fileId1,
        user: userId,
        filename: 'file1.txt',
        filepath: '/uploads/file1.txt',
        type: 'text/plain',
        bytes: 100,
      });

      await fileMethods.createFile({
        file_id: fileId2,
        user: userId,
        filename: 'file2.txt',
        filepath: '/uploads/file2.txt',
        type: 'text/plain',
        bytes: 100,
      });

      const found = await fileMethods.getFiles({ user: userId });
      expect(found).toHaveLength(2);
    });
  });
});
