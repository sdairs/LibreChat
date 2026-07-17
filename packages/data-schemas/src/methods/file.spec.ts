import mongoose from 'mongoose';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { EToolResources, FileContext } from 'librechat-data-provider';

import type { TestDb } from '~/testing';
import type { FileMethods } from './file';

import { createFileMethods } from './file';
import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { getInsertTenantId, newId, setDbForTests, TenantIsolationError } from '~/db';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { files } from '~/db/schema';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

let t: TestDb;
let fileMethods: FileMethods;
let userId: string;

/** Runs `fn` inside an explicit tenant context so its writes/reads are RLS-scoped to `tenantId`. */
function asTenant<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  return tenantStorage.run({ tenantId }, fn);
}

describe('File Methods', () => {
  beforeAll(async () => {
    t = await createTestDb();
    setDbForTests(t.app);
    fileMethods = createFileMethods(mongoose);
  });

  afterAll(async () => {
    setDbForTests(undefined);
    await t.drop();
  });

  beforeEach(async () => {
    await truncateAllTables(t);
    userId = await seedUser(t.db);
  });

  describe('createFile', () => {
    it('should create a new file with TTL', async () => {
      const fileId = newId();

      const file = await fileMethods.createFile({
        file_id: fileId,
        user: userId,
        filename: 'test.txt',
        filepath: '/uploads/test.txt',
        type: 'text/plain',
        bytes: 100,
      });

      expect(file).not.toBeNull();
      expect(file?.file_id).toBe(fileId);
      expect(file?.filename).toBe('test.txt');
      expect(file?.expiresAt).toBeDefined();
    });

    it('should create a file without TTL when disableTTL is true', async () => {
      const fileId = newId();

      const file = await fileMethods.createFile(
        {
          file_id: fileId,
          user: userId,
          filename: 'permanent.txt',
          filepath: '/uploads/permanent.txt',
          type: 'text/plain',
          bytes: 200,
        },
        true,
      );

      expect(file).not.toBeNull();
      expect(file?.file_id).toBe(fileId);
      expect(file?.expiresAt).toBeUndefined();
    });
  });

  describe('claimCodeFile', () => {
    it('claims code output files independently per tenant', async () => {
      const conversationId = newId();
      const fileA = newId();
      const fileB = newId();
      const fileANew = newId();

      const tenantA = await asTenant('tenant-a', () =>
        fileMethods.claimCodeFile({
          filename: 'report.csv',
          conversationId,
          file_id: fileA,
          user: userId,
        }),
      );
      const tenantB = await asTenant('tenant-b', () =>
        fileMethods.claimCodeFile({
          filename: 'report.csv',
          conversationId,
          file_id: fileB,
          user: userId,
        }),
      );
      const tenantAAgain = await asTenant('tenant-a', () =>
        fileMethods.claimCodeFile({
          filename: 'report.csv',
          conversationId,
          file_id: fileANew,
          user: userId,
        }),
      );

      expect(tenantA.file_id).toBe(fileA);
      expect(tenantA.tenantId).toBe('tenant-a');
      expect(tenantB.file_id).toBe(fileB);
      expect(tenantB.tenantId).toBe('tenant-b');
      expect(tenantAAgain.file_id).toBe(fileA);
    });

    it('keeps files claimed without a tenant context in the legacy (empty-tenant) namespace', async () => {
      const conversationId = newId();
      const legacyFile = newId();
      const tenantFile = newId();

      const legacy = await fileMethods.claimCodeFile({
        filename: 'legacy.csv',
        conversationId,
        file_id: legacyFile,
        user: userId,
      });
      const tenant = await asTenant('tenant-a', () =>
        fileMethods.claimCodeFile({
          filename: 'legacy.csv',
          conversationId,
          file_id: tenantFile,
          user: userId,
        }),
      );

      expect(legacy.file_id).toBe(legacyFile);
      expect(legacy.tenantId).toBe('');
      expect(tenant.file_id).toBe(tenantFile);
      expect(tenant.tenantId).toBe('tenant-a');
    });

    it('converges repeated claims within the same (empty-tenant) namespace', async () => {
      const conversationId = newId();
      const first = newId();
      const second = newId();

      const legacy = await fileMethods.claimCodeFile({
        filename: 'nullable-legacy.csv',
        conversationId,
        file_id: first,
        user: userId,
      });
      const legacyAgain = await fileMethods.claimCodeFile({
        filename: 'nullable-legacy.csv',
        conversationId,
        file_id: second,
        user: userId,
      });

      expect(legacy.file_id).toBe(first);
      expect(legacyAgain.file_id).toBe(first);
    });
  });

  describe('findFileById', () => {
    it('should find a file by file_id', async () => {
      const fileId = newId();

      await fileMethods.createFile({
        file_id: fileId,
        user: userId,
        filename: 'find-me.txt',
        filepath: '/uploads/find-me.txt',
        type: 'text/plain',
        bytes: 150,
      });

      const found = await fileMethods.findFileById(fileId);
      expect(found).not.toBeNull();
      expect(found?.file_id).toBe(fileId);
      expect(found?.filename).toBe('find-me.txt');
    });

    it('should return null for non-existent file', async () => {
      const found = await fileMethods.findFileById(newId());
      expect(found).toBeNull();
    });
  });

  describe('getFiles', () => {
    it('should retrieve multiple files matching filter', async () => {
      const fileIds = [newId(), newId(), newId()];

      for (const fileId of fileIds) {
        await fileMethods.createFile({
          file_id: fileId,
          user: userId,
          filename: `file-${fileId}.txt`,
          filepath: `/uploads/${fileId}.txt`,
          type: 'text/plain',
          bytes: 100,
        });
      }

      const found = await fileMethods.getFiles({ user: userId });
      expect(found).toHaveLength(3);
      expect(found!.map((f) => f.file_id)).toEqual(expect.arrayContaining(fileIds));
    });

    it('should exclude text field by default', async () => {
      const fileId = newId();

      await fileMethods.createFile({
        file_id: fileId,
        user: userId,
        filename: 'with-text.txt',
        filepath: '/uploads/with-text.txt',
        type: 'text/plain',
        bytes: 100,
        text: 'Some content here',
      });

      const found = await fileMethods.getFiles({ file_id: fileId });
      expect(found).toHaveLength(1);
      expect(found![0].text).toBeUndefined();
    });
  });

  describe('getExpiredFiles', () => {
    it('returns only files whose expiredAt date has passed', async () => {
      const now = new Date('2030-01-01T00:00:00.000Z');
      const expiredFileId = newId();
      const futureFileId = newId();
      const permanentFileId = newId();
      const missingExpiryFileId = newId();

      await fileMethods.createFile(
        {
          file_id: expiredFileId,
          user: userId,
          filename: 'expired.txt',
          filepath: '/uploads/expired.txt',
          type: 'text/plain',
          bytes: 100,
          expiredAt: new Date('2029-12-31T23:59:59.000Z'),
        },
        true,
      );
      await fileMethods.createFile(
        {
          file_id: futureFileId,
          user: userId,
          filename: 'future.txt',
          filepath: '/uploads/future.txt',
          type: 'text/plain',
          bytes: 100,
          expiredAt: new Date('2030-01-01T00:00:01.000Z'),
        },
        true,
      );
      await fileMethods.createFile(
        {
          file_id: permanentFileId,
          user: userId,
          filename: 'permanent.txt',
          filepath: '/uploads/permanent.txt',
          type: 'text/plain',
          bytes: 100,
          expiredAt: null,
        },
        true,
      );
      await fileMethods.createFile(
        {
          file_id: missingExpiryFileId,
          user: userId,
          filename: 'missing-expiry.txt',
          filepath: '/uploads/missing-expiry.txt',
          type: 'text/plain',
          bytes: 100,
        },
        true,
      );

      const found = await fileMethods.getExpiredFiles(100, now);

      expect(found.map((file) => file.file_id)).toEqual([expiredFileId]);
    });
  });

  describe('getToolFilesByIds', () => {
    it('should retrieve files for file_search tool (embedded files)', async () => {
      const embeddedFileId = newId();
      const regularFileId = newId();

      await fileMethods.createFile({
        file_id: embeddedFileId,
        user: userId,
        filename: 'embedded.txt',
        filepath: '/uploads/embedded.txt',
        type: 'text/plain',
        bytes: 100,
        embedded: true,
      });

      await fileMethods.createFile({
        file_id: regularFileId,
        user: userId,
        filename: 'regular.txt',
        filepath: '/uploads/regular.txt',
        type: 'text/plain',
        bytes: 100,
      });

      const toolSet = new Set([EToolResources.file_search]);
      const found = await fileMethods.getToolFilesByIds([embeddedFileId, regularFileId], toolSet);

      expect(found).toHaveLength(1);
      expect(found[0].file_id).toBe(embeddedFileId);
    });

    it('should retrieve files for context tool', async () => {
      const contextFileId = newId();

      await fileMethods.createFile({
        file_id: contextFileId,
        user: userId,
        filename: 'context.txt',
        filepath: '/uploads/context.txt',
        type: 'text/plain',
        bytes: 100,
        text: 'Context content',
        context: FileContext.agents,
      });

      const toolSet = new Set([EToolResources.context]);
      const found = await fileMethods.getToolFilesByIds([contextFileId], toolSet);

      expect(found).toHaveLength(1);
      expect(found[0].file_id).toBe(contextFileId);
    });

    it('should not retrieve execute_code files (handled by getCodeGeneratedFiles)', async () => {
      const codeFileId = newId();

      await fileMethods.createFile({
        file_id: codeFileId,
        user: userId,
        filename: 'code.py',
        filepath: '/uploads/code.py',
        type: 'text/x-python',
        bytes: 100,
        context: FileContext.execute_code,
        metadata: {
          codeEnvRef: {
            kind: 'user',
            id: userId,
            storage_session_id: 'session-x',
            file_id: codeFileId,
          },
        },
      });

      const toolSet = new Set([EToolResources.execute_code]);
      const found = await fileMethods.getToolFilesByIds([codeFileId], toolSet);

      expect(found).toHaveLength(0);
    });

    it('owner-scopes historical tool file lookups', async () => {
      const ownerId = await seedUser(t.db);
      const victimId = await seedUser(t.db);
      const ownerFileId = newId();
      const victimFileId = newId();

      await asTenant('tenant-a', () =>
        fileMethods.createFile({
          file_id: ownerFileId,
          user: ownerId,
          filename: 'owner-embedded.txt',
          filepath: '/uploads/owner-embedded.txt',
          type: 'text/plain',
          bytes: 100,
          embedded: true,
        }),
      );
      await asTenant('tenant-a', () =>
        fileMethods.createFile({
          file_id: victimFileId,
          user: victimId,
          filename: 'victim-embedded.txt',
          filepath: '/uploads/victim-embedded.txt',
          type: 'text/plain',
          bytes: 100,
          embedded: true,
        }),
      );

      const toolSet = new Set([EToolResources.file_search]);
      const found = await asTenant('tenant-a', () =>
        fileMethods.getToolFilesByIds([ownerFileId, victimFileId], toolSet, {
          userId: ownerId,
          tenantId: 'tenant-a',
        }),
      );

      expect(found).toHaveLength(1);
      expect(found[0].file_id).toBe(ownerFileId);
    });
  });

  describe('getCodeGeneratedFiles', () => {
    it('finds a code-output file referenced by the current thread', async () => {
      const conversationId = newId();
      const fileId = newId();

      await fileMethods.createFile({
        file_id: fileId,
        user: userId,
        conversationId,
        messageId: newId(),
        filename: 'output.csv',
        filepath: '/uploads/output.csv',
        type: 'text/csv',
        bytes: 100,
        context: FileContext.execute_code,
        metadata: {
          codeEnvRef: {
            kind: 'user',
            id: userId,
            storage_session_id: 'sess',
            file_id: fileId,
          },
        },
      });

      const found = await fileMethods.getCodeGeneratedFiles(conversationId, [fileId]);
      expect(found).toHaveLength(1);
      expect(found[0].file_id).toBe(fileId);
    });

    it('reaches a file whose creator messageId is on a sibling branch (regression)', async () => {
      const conversationId = newId();
      const fileId = newId();

      await fileMethods.createFile({
        file_id: fileId,
        user: userId,
        conversationId,
        /* The file's messageId points at a sibling branch not in the current thread; filtering by
         * threadFileIds (which includes this file_id) still reaches it. */
        messageId: newId(),
        filename: 'output.csv',
        filepath: '/uploads/output.csv',
        type: 'text/csv',
        bytes: 100,
        context: FileContext.execute_code,
        metadata: {
          codeEnvRef: {
            kind: 'user',
            id: userId,
            storage_session_id: 'sess',
            file_id: fileId,
          },
        },
      });

      const found = await fileMethods.getCodeGeneratedFiles(conversationId, [fileId]);
      expect(found).toHaveLength(1);
      expect(found[0].file_id).toBe(fileId);
    });

    it('returns empty when threadFileIds is missing or empty', async () => {
      const conversationId = newId();
      expect(await fileMethods.getCodeGeneratedFiles(conversationId)).toEqual([]);
      expect(await fileMethods.getCodeGeneratedFiles(conversationId, [])).toEqual([]);
    });

    it('does not cross conversation boundaries even with matching file_id', async () => {
      const otherConversationId = newId();
      const thisConversationId = newId();
      const fileId = newId();

      await fileMethods.createFile({
        file_id: fileId,
        user: userId,
        conversationId: otherConversationId,
        messageId: newId(),
        filename: 'output.csv',
        filepath: '/uploads/output.csv',
        type: 'text/csv',
        bytes: 100,
        context: FileContext.execute_code,
        metadata: {
          codeEnvRef: {
            kind: 'user',
            id: userId,
            storage_session_id: 'sess',
            file_id: fileId,
          },
        },
      });

      const found = await fileMethods.getCodeGeneratedFiles(thisConversationId, [fileId]);
      expect(found).toEqual([]);
    });

    it('excludes non-execute_code files even when file_id matches', async () => {
      const conversationId = newId();
      const fileId = newId();

      await fileMethods.createFile({
        file_id: fileId,
        user: userId,
        conversationId,
        messageId: newId(),
        filename: 'note.txt',
        filepath: '/uploads/note.txt',
        type: 'text/plain',
        bytes: 100,
        context: FileContext.message_attachment,
        metadata: {
          codeEnvRef: {
            kind: 'user',
            id: userId,
            storage_session_id: 'sess',
            file_id: fileId,
          },
        },
      });

      const found = await fileMethods.getCodeGeneratedFiles(conversationId, [fileId]);
      expect(found).toEqual([]);
    });

    it('owner-scopes code-generated file lookups', async () => {
      const ownerId = await seedUser(t.db);
      const victimId = await seedUser(t.db);
      const conversationId = newId();
      const ownerFileId = newId();
      const victimFileId = newId();

      for (const [fileId, ownerUserId, filename] of [
        [ownerFileId, ownerId, 'owner-output.csv'],
        [victimFileId, victimId, 'victim-output.csv'],
      ] as const) {
        await asTenant('tenant-a', () =>
          fileMethods.createFile({
            file_id: fileId,
            user: ownerUserId,
            conversationId,
            messageId: newId(),
            filename,
            filepath: `/uploads/${filename}`,
            type: 'text/csv',
            bytes: 100,
            context: FileContext.execute_code,
            metadata: {
              codeEnvRef: {
                kind: 'user',
                id: ownerUserId,
                storage_session_id: `sess-${fileId}`,
                file_id: fileId,
              },
            },
          }),
        );
      }

      const found = await asTenant('tenant-a', () =>
        fileMethods.getCodeGeneratedFiles(conversationId, [ownerFileId, victimFileId], {
          userId: ownerId,
          tenantId: 'tenant-a',
        }),
      );

      expect(found).toHaveLength(1);
      expect(found[0].file_id).toBe(ownerFileId);
    });
  });

  describe('getUserCodeFiles', () => {
    it('returns only authenticated owner code-env uploads', async () => {
      const ownerId = await seedUser(t.db);
      const victimId = await seedUser(t.db);
      const ownerFileId = newId();
      const victimFileId = newId();

      await asTenant('tenant-a', () =>
        fileMethods.createFile({
          file_id: ownerFileId,
          user: ownerId,
          conversationId: newId(),
          filename: 'owner.csv',
          filepath: '/uploads/owner.csv',
          source: 'local',
          type: 'text/csv',
          bytes: 100,
          context: FileContext.message_attachment,
          metadata: {
            codeEnvRef: {
              kind: 'user',
              id: ownerId,
              storage_session_id: 'owner-session',
              file_id: ownerFileId,
            },
          },
        }),
      );
      await asTenant('tenant-a', () =>
        fileMethods.createFile({
          file_id: victimFileId,
          user: victimId,
          conversationId: newId(),
          filename: 'victim.csv',
          filepath: '/uploads/victim.csv',
          source: 'local',
          type: 'text/csv',
          bytes: 100,
          context: FileContext.message_attachment,
          metadata: {
            codeEnvRef: {
              kind: 'user',
              id: victimId,
              storage_session_id: 'victim-session',
              file_id: victimFileId,
            },
          },
        }),
      );

      const found = await asTenant('tenant-a', () =>
        fileMethods.getUserCodeFiles([ownerFileId, victimFileId], {
          userId: ownerId,
          tenantId: 'tenant-a',
        }),
      );

      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({
        file_id: ownerFileId,
        filename: 'owner.csv',
        filepath: '/uploads/owner.csv',
        source: 'local',
        metadata: {
          codeEnvRef: {
            kind: 'user',
            id: ownerId,
            storage_session_id: 'owner-session',
            file_id: ownerFileId,
          },
        },
      });
    });

    it('excludes files outside the authenticated tenant scope', async () => {
      const ownerId = await seedUser(t.db);
      const fileId = newId();

      await asTenant('tenant-b', () =>
        fileMethods.createFile({
          file_id: fileId,
          user: ownerId,
          filename: 'tenant-b.csv',
          filepath: '/uploads/tenant-b.csv',
          source: 'local',
          type: 'text/csv',
          bytes: 100,
          context: FileContext.message_attachment,
          metadata: {
            codeEnvRef: {
              kind: 'user',
              id: ownerId,
              storage_session_id: 'tenant-b-session',
              file_id: fileId,
            },
          },
        }),
      );

      const found = await asTenant('tenant-a', () =>
        fileMethods.getUserCodeFiles([fileId], {
          userId: ownerId,
          tenantId: 'tenant-a',
        }),
      );

      expect(found).toEqual([]);
    });
  });

  describe('updateFile', () => {
    it('should update file data and remove TTL', async () => {
      const fileId = newId();

      await fileMethods.createFile({
        file_id: fileId,
        user: userId,
        filename: 'original.txt',
        filepath: '/uploads/original.txt',
        type: 'text/plain',
        bytes: 100,
      });

      const updated = await fileMethods.updateFile({
        file_id: fileId,
        filename: 'updated.txt',
        bytes: 200,
      });

      expect(updated).not.toBeNull();
      expect(updated?.filename).toBe('updated.txt');
      expect(updated?.bytes).toBe(200);
      expect(updated?.expiresAt).toBeUndefined();
    });

    describe('extraFilter (conditional update)', () => {
      it('commits when the extra filter matches the current document', async () => {
        const fileId = newId();
        await fileMethods.createFile({
          file_id: fileId,
          user: userId,
          filename: 'data.xlsx',
          filepath: '/uploads/data.xlsx',
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          bytes: 100,
          status: 'pending',
          previewRevision: 'rev-A',
        });

        const updated = await fileMethods.updateFile(
          { file_id: fileId, status: 'ready', text: '<table></table>' },
          { previewRevision: 'rev-A' },
        );

        expect(updated).not.toBeNull();
        expect(updated?.status).toBe('ready');
        expect(updated?.text).toBe('<table></table>');
      });

      it('returns null and skips the write when the extra filter does NOT match', async () => {
        const fileId = newId();
        await fileMethods.createFile({
          file_id: fileId,
          user: userId,
          filename: 'data.xlsx',
          filepath: '/uploads/data.xlsx',
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          bytes: 100,
          status: 'pending',
          previewRevision: 'rev-B',
        });

        const updated = await fileMethods.updateFile(
          { file_id: fileId, status: 'ready', text: '<stale/>' },
          { previewRevision: 'rev-A' },
        );

        expect(updated).toBeNull();

        const fresh = await fileMethods.findFileById(fileId);
        expect(fresh?.previewRevision).toBe('rev-B');
        expect(fresh?.status).toBe('pending');
        expect(fresh?.text).toBeUndefined();
      });

      it('falls back to single-key update when extraFilter is omitted (back-compat)', async () => {
        const fileId = newId();
        await fileMethods.createFile({
          file_id: fileId,
          user: userId,
          filename: 'plain.txt',
          filepath: '/uploads/plain.txt',
          type: 'text/plain',
          bytes: 50,
        });

        const updated = await fileMethods.updateFile({
          file_id: fileId,
          bytes: 99,
        });

        expect(updated).not.toBeNull();
        expect(updated?.bytes).toBe(99);
      });
    });
  });

  describe('updateFileUsage', () => {
    it('should increment usage count', async () => {
      const fileId = newId();

      await fileMethods.createFile({
        file_id: fileId,
        user: userId,
        filename: 'usage-test.txt',
        filepath: '/uploads/usage-test.txt',
        type: 'text/plain',
        bytes: 100,
        usage: 0,
      });

      const updated = await fileMethods.updateFileUsage({ file_id: fileId });
      expect(updated?.usage).toBe(1);

      const updated2 = await fileMethods.updateFileUsage({ file_id: fileId, inc: 5 });
      expect(updated2?.usage).toBe(6);
    });

    it('should skip usage and TTL mutation when the owner filter does not match', async () => {
      const fileId = newId();
      const otherUserId = newId();

      await fileMethods.createFile({
        file_id: fileId,
        temp_file_id: 'tmp-file',
        user: userId,
        filename: 'owned.txt',
        filepath: '/uploads/owned.txt',
        type: 'text/plain',
        bytes: 100,
        usage: 0,
      });

      const denied = await fileMethods.updateFileUsage({
        file_id: fileId,
        user: otherUserId,
      });
      const unchanged = await fileMethods.findFileById(fileId);

      expect(denied).toBeNull();
      expect(unchanged?.usage).toBe(0);
      expect(unchanged?.temp_file_id).toBe('tmp-file');
      expect(unchanged?.expiresAt).toBeDefined();

      const allowed = await fileMethods.updateFileUsage({
        file_id: fileId,
        user: userId,
      });

      expect(allowed?.usage).toBe(1);
      expect(allowed?.temp_file_id).toBeUndefined();
      expect(allowed?.expiresAt).toBeUndefined();
    });
  });

  describe('updateFilesUsage', () => {
    it('should update usage for multiple files', async () => {
      const fileIds = [newId(), newId()];

      for (const fileId of fileIds) {
        await fileMethods.createFile({
          file_id: fileId,
          user: userId,
          filename: `file-${fileId}.txt`,
          filepath: `/uploads/${fileId}.txt`,
          type: 'text/plain',
          bytes: 100,
          usage: 0,
        });
      }

      const toUpdate = fileIds.map((file_id) => ({ file_id }));
      const updated = await fileMethods.updateFilesUsage(toUpdate);

      expect(updated).toHaveLength(2);
      for (const file of updated) {
        expect(file.usage).toBe(1);
      }
    });

    it('should deduplicate files', async () => {
      const fileId = newId();

      await fileMethods.createFile({
        file_id: fileId,
        user: userId,
        filename: 'duplicate-test.txt',
        filepath: '/uploads/duplicate-test.txt',
        type: 'text/plain',
        bytes: 100,
        usage: 0,
      });

      const toUpdate = [{ file_id: fileId }, { file_id: fileId }, { file_id: fileId }];
      const updated = await fileMethods.updateFilesUsage(toUpdate);

      expect(updated).toHaveLength(1);
      expect(updated[0].usage).toBe(1);
    });

    it('should filter out null results when files do not exist', async () => {
      const existingFileId = newId();

      await fileMethods.createFile({
        file_id: existingFileId,
        user: userId,
        filename: 'existing.txt',
        filepath: '/uploads/existing.txt',
        type: 'text/plain',
        bytes: 100,
        usage: 0,
      });

      const toUpdate = [{ file_id: existingFileId }, { file_id: newId() }];
      const updated = await fileMethods.updateFilesUsage(toUpdate);

      expect(updated.length).toBeGreaterThan(0);
      expect(updated).not.toContain(null);
      expect(updated).not.toContain(undefined);
      const existingFile = updated.find((f) => f.file_id === existingFileId);
      expect(existingFile).toBeDefined();
      expect(existingFile?.usage).toBe(1);
    });

    it('should handle empty files array', async () => {
      const result = await fileMethods.updateFilesUsage([]);
      expect(result).toEqual([]);
    });

    it('should handle fileIds parameter', async () => {
      const fileIds = [newId(), newId()];

      for (const fileId of fileIds) {
        await fileMethods.createFile({
          file_id: fileId,
          user: userId,
          filename: `file-${fileId}.txt`,
          filepath: `/uploads/${fileId}.txt`,
          type: 'text/plain',
          bytes: 100,
          usage: 0,
        });
      }

      const toUpdate = [{ file_id: fileIds[0] }];
      const updated = await fileMethods.updateFilesUsage(toUpdate, [fileIds[1]]);

      expect(updated).toHaveLength(2);
      const file1 = updated.find((f) => f.file_id === fileIds[0]);
      const file2 = updated.find((f) => f.file_id === fileIds[1]);
      expect(file1).toBeDefined();
      expect(file2).toBeDefined();
      expect(file1?.usage).toBe(1);
      expect(file2?.usage).toBe(1);
    });

    it('should deduplicate between files and fileIds parameters', async () => {
      const fileId = newId();

      await fileMethods.createFile({
        file_id: fileId,
        user: userId,
        filename: 'test.txt',
        filepath: '/uploads/test.txt',
        type: 'text/plain',
        bytes: 100,
        usage: 0,
      });

      const toUpdate = [{ file_id: fileId }];
      const updated = await fileMethods.updateFilesUsage(toUpdate, [fileId]);

      expect(updated).toHaveLength(1);
      expect(updated[0].usage).toBe(1);
    });

    it('should only return and mutate files owned by the scoped user', async () => {
      const otherUserId = await seedUser(t.db);
      const ownerFileId = newId();
      const otherFileId = newId();

      await fileMethods.createFile({
        file_id: ownerFileId,
        user: userId,
        filename: 'owner.txt',
        filepath: '/uploads/owner.txt',
        type: 'text/plain',
        bytes: 100,
        usage: 0,
      });
      await fileMethods.createFile({
        file_id: otherFileId,
        temp_file_id: 'tmp-other',
        user: otherUserId,
        filename: 'other.txt',
        filepath: '/uploads/other.txt',
        type: 'text/plain',
        bytes: 100,
        usage: 0,
        text: 'private extracted text',
      });

      const updated = await fileMethods.updateFilesUsage(
        [{ file_id: ownerFileId }, { file_id: otherFileId }],
        undefined,
        { user: userId },
      );
      const otherFile = await fileMethods.findFileById(otherFileId);

      expect(updated).toHaveLength(1);
      expect(updated[0].file_id).toBe(ownerFileId);
      expect(updated[0].usage).toBe(1);
      expect(otherFile?.usage).toBe(0);
      expect(otherFile?.temp_file_id).toBe('tmp-other');
      expect(otherFile?.expiresAt).toBeDefined();
    });
  });

  describe('deleteFile', () => {
    it('should delete a file by file_id', async () => {
      const fileId = newId();

      await fileMethods.createFile({
        file_id: fileId,
        user: userId,
        filename: 'delete-me.txt',
        filepath: '/uploads/delete-me.txt',
        type: 'text/plain',
        bytes: 100,
      });

      const deleted = await fileMethods.deleteFile(fileId);
      expect(deleted).not.toBeNull();
      expect(deleted?.file_id).toBe(fileId);

      const found = await fileMethods.findFileById(fileId);
      expect(found).toBeNull();
    });
  });

  describe('deleteFiles', () => {
    it('should delete multiple files by file_ids', async () => {
      const fileIds = [newId(), newId(), newId()];

      for (const fileId of fileIds) {
        await fileMethods.createFile({
          file_id: fileId,
          user: userId,
          filename: `file-${fileId}.txt`,
          filepath: `/uploads/${fileId}.txt`,
          type: 'text/plain',
          bytes: 100,
        });
      }

      const result = await fileMethods.deleteFiles(fileIds);
      expect(result.deletedCount).toBe(3);

      const remaining = await fileMethods.getFiles({ file_id: { $in: fileIds } });
      expect(remaining).toHaveLength(0);
    });

    it('should delete all files for a user', async () => {
      const otherUserId = await seedUser(t.db);

      await fileMethods.createFile({
        file_id: newId(),
        user: userId,
        filename: 'user-file-1.txt',
        filepath: '/uploads/user-file-1.txt',
        type: 'text/plain',
        bytes: 100,
      });

      await fileMethods.createFile({
        file_id: newId(),
        user: userId,
        filename: 'user-file-2.txt',
        filepath: '/uploads/user-file-2.txt',
        type: 'text/plain',
        bytes: 100,
      });

      await fileMethods.createFile({
        file_id: newId(),
        user: otherUserId,
        filename: 'other-user-file.txt',
        filepath: '/uploads/other-user-file.txt',
        type: 'text/plain',
        bytes: 100,
      });

      const result = await fileMethods.deleteFiles([], userId);
      expect(result.deletedCount).toBe(2);

      const remaining = await fileMethods.getFiles({});
      expect(remaining).toHaveLength(1);
      expect(remaining![0].user?.toString()).toBe(otherUserId);
    });
  });

  describe('deleteFileByFilter', () => {
    it('deletes a single file matching the filter', async () => {
      const fileId = newId();
      await fileMethods.createFile({
        file_id: fileId,
        user: userId,
        filename: 'avatar.png',
        filepath: '/uploads/avatar.png',
        type: 'image/png',
        bytes: 100,
      });

      const deleted = await fileMethods.deleteFileByFilter({
        user: userId,
        filepath: '/uploads/avatar.png',
      });

      expect(deleted?.file_id).toBe(fileId);
      expect(await fileMethods.findFileById(fileId)).toBeNull();
    });

    it('returns null when nothing matches', async () => {
      const deleted = await fileMethods.deleteFileByFilter({
        user: userId,
        filepath: '/uploads/missing.png',
      });
      expect(deleted).toBeNull();
    });
  });

  describe('batchUpdateFiles', () => {
    it('should update multiple file paths', async () => {
      const fileIds = [newId(), newId()];

      for (const fileId of fileIds) {
        await fileMethods.createFile({
          file_id: fileId,
          user: userId,
          filename: `file-${fileId}.txt`,
          filepath: `/old-path/${fileId}.txt`,
          type: 'text/plain',
          bytes: 100,
        });
      }

      const updates = fileIds.map((file_id) => ({
        file_id,
        filepath: `/new-path/${file_id}.txt`,
      }));

      await fileMethods.batchUpdateFiles(updates);

      for (const fileId of fileIds) {
        const file = await fileMethods.findFileById(fileId);
        expect(file?.filepath).toBe(`/new-path/${fileId}.txt`);
      }
    });

    it('should persist storage metadata when provided', async () => {
      const fileId = newId();

      await fileMethods.createFile({
        file_id: fileId,
        user: userId,
        filename: 'region-file.txt',
        filepath: '/old-path/file.txt',
        type: 'text/plain',
        bytes: 100,
      });

      await fileMethods.batchUpdateFiles([
        {
          file_id: fileId,
          filepath: '/new-path/file.txt',
          storageKey: 'i/r/us-east-2/images/user123/file.txt',
          storageRegion: 'us-east-2',
        },
      ]);

      const file = await fileMethods.findFileById(fileId);
      expect(file?.filepath).toBe('/new-path/file.txt');
      expect(file?.storageKey).toBe('i/r/us-east-2/images/user123/file.txt');
      expect(file?.storageRegion).toBe('us-east-2');
    });

    it('should not overwrite existing storage metadata when omitted', async () => {
      const fileId = newId();

      await fileMethods.createFile({
        file_id: fileId,
        user: userId,
        filename: 'existing-metadata.txt',
        filepath: '/old-path/file.txt',
        storageKey: 'r/eu-central-1/uploads/user123/file.txt',
        storageRegion: 'eu-central-1',
        type: 'text/plain',
        bytes: 100,
      });

      await fileMethods.batchUpdateFiles([
        {
          file_id: fileId,
          filepath: '/new-path/file.txt',
        },
      ]);

      const file = await fileMethods.findFileById(fileId);
      expect(file?.filepath).toBe('/new-path/file.txt');
      expect(file?.storageKey).toBe('r/eu-central-1/uploads/user123/file.txt');
      expect(file?.storageRegion).toBe('eu-central-1');
    });

    it('should handle empty updates array gracefully', async () => {
      await expect(fileMethods.batchUpdateFiles([])).resolves.toBeUndefined();
    });
  });

  describe('sweepOrphanedPreviews', () => {
    /** Inserts a `files` row directly with a backdated `updated_at` (the sweep candidate key). */
    async function makeFile(opts: {
      ageMs: number;
      status?: 'pending' | 'ready' | 'failed';
    }): Promise<string> {
      const fileId = newId();
      const backdated = new Date(Date.now() - opts.ageMs);
      await t.db.insert(files).values({
        id: newId(),
        fileId,
        userId,
        filename: `${fileId}.xlsx`,
        filepath: `/uploads/${fileId}.xlsx`,
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        bytes: 1024,
        ...(opts.status ? { status: opts.status } : {}),
        updatedAt: backdated,
        tenantId: getInsertTenantId(),
      });
      return fileId;
    }

    it('marks stale pending records as failed with previewError:orphaned', async () => {
      const stale = await makeFile({ ageMs: 10 * 60 * 1000, status: 'pending' });
      const fresh = await makeFile({ ageMs: 30 * 1000, status: 'pending' });

      const count = await fileMethods.sweepOrphanedPreviews();
      expect(count).toBe(1);

      const staleAfter = await fileMethods.findFileById(stale);
      expect(staleAfter?.status).toBe('failed');
      expect(staleAfter?.previewError).toBe('orphaned');

      const freshAfter = await fileMethods.findFileById(fresh);
      expect(freshAfter?.status).toBe('pending');
    });

    it('does not touch records that are already ready or failed (idempotent)', async () => {
      const ready = await makeFile({ ageMs: 60 * 60 * 1000, status: 'ready' });
      const failed = await makeFile({ ageMs: 60 * 60 * 1000, status: 'failed' });

      const count = await fileMethods.sweepOrphanedPreviews();
      expect(count).toBe(0);

      const readyAfter = await fileMethods.findFileById(ready);
      const failedAfter = await fileMethods.findFileById(failed);
      expect(readyAfter?.status).toBe('ready');
      expect(failedAfter?.status).toBe('failed');
    });

    it('does not touch legacy records with no status field (back-compat)', async () => {
      const legacy = await makeFile({ ageMs: 60 * 60 * 1000 });
      const count = await fileMethods.sweepOrphanedPreviews();
      expect(count).toBe(0);
      const after = await fileMethods.findFileById(legacy);
      expect(after?.status).toBeUndefined();
    });

    it('respects a custom maxAgeMs cutoff', async () => {
      const old10s = await makeFile({ ageMs: 10 * 1000, status: 'pending' });
      const old1m = await makeFile({ ageMs: 60 * 1000, status: 'pending' });

      const count = await fileMethods.sweepOrphanedPreviews(30 * 1000);
      expect(count).toBe(1);

      const tenSecAfter = await fileMethods.findFileById(old10s);
      const oneMinAfter = await fileMethods.findFileById(old1m);
      expect(tenSecAfter?.status).toBe('pending');
      expect(oneMinAfter?.status).toBe('failed');
      expect(oneMinAfter?.previewError).toBe('orphaned');
    });

    it('returns 0 when there are no stale pending records', async () => {
      await makeFile({ ageMs: 30 * 1000, status: 'pending' });
      const count = await fileMethods.sweepOrphanedPreviews();
      expect(count).toBe(0);
    });

    describe('strict tenant isolation (boot-time recovery)', () => {
      afterEach(() => {
        delete process.env.TENANT_ISOLATION_STRICT;
      });

      it('throws under strict mode without a system context', async () => {
        await runAsSystem(() => makeFile({ ageMs: 10 * 60 * 1000, status: 'pending' }));
        process.env.TENANT_ISOLATION_STRICT = 'true';
        let caught: unknown;
        try {
          await fileMethods.sweepOrphanedPreviews();
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(DrizzleQueryError);
        expect((caught as DrizzleQueryError).cause).toBeInstanceOf(TenantIsolationError);
      });

      it('succeeds under strict mode when wrapped in runAsSystem', async () => {
        const stale = await runAsSystem(() =>
          makeFile({ ageMs: 10 * 60 * 1000, status: 'pending' }),
        );
        process.env.TENANT_ISOLATION_STRICT = 'true';
        const count = await runAsSystem(() => fileMethods.sweepOrphanedPreviews());
        expect(count).toBe(1);
        const after = await runAsSystem(() => fileMethods.findFileById(stale));
        expect(after?.status).toBe('failed');
        expect(after?.previewError).toBe('orphaned');
      });
    });
  });
});
