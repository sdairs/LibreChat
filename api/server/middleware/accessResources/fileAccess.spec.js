const { v7: uuidv7 } = require('uuid');
const { setDbForTests, runAsSystem, tenantStorage } = require('@librechat/data-schemas');
const { createTestDb, seedUser, truncateAllTables } = require('@librechat/data-schemas/testing');
const { ResourceType, PrincipalType } = require('librechat-data-provider');
const { fileAccess } = require('./fileAccess');
const { createAgent, createFile, grantPermission } = require('~/models');

const newId = () => uuidv7();

describe('fileAccess middleware', () => {
  let t;
  let req, res, next;
  let testUserId, otherUserId, thirdUserId;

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

    // Create test users (real FK-backed rows — files.user_id / agents.author are real FKs).
    testUserId = await seedUser(t.db, {
      email: 'test@example.com',
      name: 'Test User',
      username: 'testuser',
      role: 'test-role',
    });

    otherUserId = await seedUser(t.db, {
      email: 'other@example.com',
      name: 'Other User',
      username: 'otheruser',
      role: 'test-role',
    });

    thirdUserId = await seedUser(t.db, {
      email: 'third@example.com',
      name: 'Third User',
      username: 'thirduser',
      role: 'test-role',
    });

    // Setup request/response objects
    req = {
      user: { id: testUserId, role: 'test-role' },
      params: {},
    };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    next = jest.fn();

    jest.clearAllMocks();
  });

  describe('basic file access', () => {
    test('should allow access when user owns the file', async () => {
      // Create a file owned by testUser
      const fileId = newId();
      await createFile({
        user: testUserId,
        file_id: fileId,
        filepath: '/test/file.txt',
        filename: 'file.txt',
        type: 'text/plain',
        bytes: 100,
      });

      req.params.file_id = fileId;
      await fileAccess(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(req.fileAccess).toBeDefined();
      expect(req.fileAccess.file).toBeDefined();
      expect(res.status).not.toHaveBeenCalled();
    });

    test('should deny access when user does not own the file and no agent access', async () => {
      // Create a file owned by otherUser
      const fileId = newId();
      await createFile({
        user: otherUserId,
        file_id: fileId,
        filepath: '/test/file.txt',
        filename: 'file.txt',
        type: 'text/plain',
        bytes: 100,
      });

      req.params.file_id = fileId;
      await fileAccess(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Forbidden',
        message: 'Insufficient permissions to access this file',
      });
    });

    test('should deny access when tenant does not match even if user owns the file', async () => {
      // A tenant-scoped file is invisible to a different tenant under RLS. Read it under
      // `runAsSystem` (RLS inert) so the middleware's own tenant guard is the subject and still
      // denies the mismatched tenant (conventions §8).
      const fileId = newId();
      await tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
        createFile({
          user: testUserId,
          file_id: fileId,
          filepath: '/test/file.txt',
          filename: 'file.txt',
          type: 'text/plain',
          bytes: 100,
          tenantId: 'tenant-a',
        }),
      );

      req.user.tenantId = 'tenant-b';
      req.params.file_id = fileId;
      await runAsSystem(() => fileAccess(req, res, next));

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Forbidden',
        message: 'Insufficient permissions to access this file',
      });
    });

    test('should allow tenant-scoped users to access owned legacy files without tenantId', async () => {
      const fileId = newId();
      await createFile({
        user: testUserId,
        file_id: fileId,
        filepath: '/test/legacy.txt',
        filename: 'legacy.txt',
        type: 'text/plain',
        bytes: 100,
      });

      req.user.tenantId = 'tenant-b';
      req.params.file_id = fileId;
      await fileAccess(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(req.fileAccess.file.file_id).toBe(fileId);
      expect(res.status).not.toHaveBeenCalled();
    });

    test('should return 404 when file does not exist', async () => {
      req.params.file_id = newId();
      await fileAccess(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Not Found',
        message: 'File not found',
      });
    });

    test('should return 400 when file_id is missing', async () => {
      // Don't set file_id in params
      await fileAccess(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Bad Request',
        message: 'file_id is required',
      });
    });

    test('should return 401 when user is not authenticated', async () => {
      req.user = null;
      req.params.file_id = newId();

      await fileAccess(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Unauthorized',
        message: 'Authentication required',
      });
    });
  });

  describe('agent-based file access', () => {
    let sharedFileId;

    beforeEach(async () => {
      // Create a file owned by otherUser (not testUser)
      sharedFileId = newId();
      await createFile({
        user: otherUserId,
        file_id: sharedFileId,
        filepath: '/test/shared.txt',
        filename: 'shared.txt',
        type: 'text/plain',
        bytes: 100,
      });
    });

    test('should allow access when user authored an agent with an attached file from another owner', async () => {
      await createAgent({
        id: `agent_${Date.now()}`,
        name: 'Test Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: testUserId,
        tool_resources: {
          file_search: {
            file_ids: [sharedFileId],
          },
        },
      });

      req.params.file_id = sharedFileId;
      await fileAccess(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(req.fileAccess).toBeDefined();
    });

    test('should allow access when user has VIEW permission on agent with file', async () => {
      // Create agent owned by otherUser
      const agent = await createAgent({
        id: `agent_${Date.now()}`,
        name: 'Shared Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: otherUserId,
        tool_resources: {
          execute_code: {
            file_ids: [sharedFileId],
          },
        },
      });

      // Grant VIEW permission to testUser
      await grantPermission(
        PrincipalType.USER,
        testUserId,
        ResourceType.AGENT,
        agent._id,
        1, // VIEW permission
        otherUserId,
      );

      req.params.file_id = sharedFileId;
      await fileAccess(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(req.fileAccess).toBeDefined();
    });

    test('should deny cross-tenant access even when user has VIEW permission on agent with file', async () => {
      // Tenant-scoped file plus a cross-tenant VIEW grant. Under `runAsSystem` the file is visible,
      // so the middleware's tenant guard (not RLS) is what denies the mismatched tenant.
      const crossTenantFileId = newId();
      await tenantStorage.run({ tenantId: 'tenant-a' }, async () =>
        createFile({
          user: otherUserId,
          file_id: crossTenantFileId,
          filepath: '/test/cross-tenant.txt',
          filename: 'cross-tenant.txt',
          type: 'text/plain',
          bytes: 100,
          tenantId: 'tenant-a',
        }),
      );

      const agent = await createAgent({
        id: `agent_cross_tenant_${Date.now()}`,
        name: 'Cross Tenant Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: otherUserId,
        tool_resources: {
          execute_code: {
            file_ids: [crossTenantFileId],
          },
        },
      });

      await grantPermission(
        PrincipalType.USER,
        testUserId,
        ResourceType.AGENT,
        agent._id,
        1,
        otherUserId,
      );

      req.user.tenantId = 'tenant-b';
      req.params.file_id = crossTenantFileId;
      await runAsSystem(() => fileAccess(req, res, next));

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
    });

    test('should check file in ocr tool_resources', async () => {
      const agent = await createAgent({
        id: `agent_ocr_${Date.now()}`,
        name: 'OCR Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: otherUserId,
        tool_resources: {
          ocr: {
            file_ids: [sharedFileId],
          },
        },
      });

      await grantPermission(
        PrincipalType.USER,
        testUserId,
        ResourceType.AGENT,
        agent._id,
        1,
        otherUserId,
      );

      req.params.file_id = sharedFileId;
      await fileAccess(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(req.fileAccess).toBeDefined();
    });

    test('should check file in image_edit tool_resources', async () => {
      const agent = await createAgent({
        id: `agent_image_${Date.now()}`,
        name: 'Image Edit Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: otherUserId,
        tool_resources: {
          image_edit: {
            file_ids: [sharedFileId],
          },
        },
      });

      await grantPermission(
        PrincipalType.USER,
        testUserId,
        ResourceType.AGENT,
        agent._id,
        1,
        otherUserId,
      );

      req.params.file_id = sharedFileId;
      await fileAccess(req, res, next);

      expect(next).toHaveBeenCalled();
      expect(req.fileAccess).toBeDefined();
    });

    test('should deny access when user has no permission on agent with file', async () => {
      // Create agent owned by otherUser without granting permission to testUser
      const agent = await createAgent({
        id: `agent_${Date.now()}`,
        name: 'Private Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: otherUserId,
        tool_resources: {
          file_search: {
            file_ids: [sharedFileId],
          },
        },
      });

      // Create ACL entry for otherUser only (owner)
      await grantPermission(
        PrincipalType.USER,
        otherUserId,
        ResourceType.AGENT,
        agent._id,
        15, // All permissions
        otherUserId,
      );

      req.params.file_id = sharedFileId;
      await fileAccess(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
    });
  });

  describe('multiple agents with same file', () => {
    /**
     * This test suite verifies that when multiple agents have the same file,
     * all agents are checked for permissions, not just the first one found.
     * This ensures users can access files through any agent they have permission for.
     */

    test('should check ALL agents with file, not just first one', async () => {
      // Create a file owned by someone else
      const fileId = newId();
      await createFile({
        user: thirdUserId,
        file_id: fileId,
        filepath: '/test/multi.txt',
        filename: 'multi.txt',
        type: 'text/plain',
        bytes: 100,
      });

      // Create first agent (owned by otherUser, no access for testUser)
      const agent1 = await createAgent({
        id: 'agent_no_access',
        name: 'No Access Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: otherUserId,
        tool_resources: {
          file_search: {
            file_ids: [fileId],
          },
        },
      });

      // Create ACL for agent1 - only otherUser has access
      await grantPermission(
        PrincipalType.USER,
        otherUserId,
        ResourceType.AGENT,
        agent1._id,
        15,
        otherUserId,
      );

      // Create second agent (owned by the file owner, and testUser has VIEW access)
      const agent2 = await createAgent({
        id: 'agent_with_access',
        name: 'Accessible Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: thirdUserId,
        tool_resources: {
          file_search: {
            file_ids: [fileId],
          },
        },
      });

      // Grant testUser VIEW access to agent2
      await grantPermission(
        PrincipalType.USER,
        testUserId,
        ResourceType.AGENT,
        agent2._id,
        1, // VIEW permission
        thirdUserId,
      );

      req.params.file_id = fileId;
      await fileAccess(req, res, next);

      /**
       * Should succeed because testUser has access to an attached agent,
       * even though a non-owner agent without access is found first.
       */
      expect(next).toHaveBeenCalled();
      expect(req.fileAccess).toBeDefined();
      expect(res.status).not.toHaveBeenCalled();
    });

    test('should find file in any agent tool_resources type', async () => {
      // Create a file
      const fileId = newId();
      await createFile({
        user: otherUserId,
        file_id: fileId,
        filepath: '/test/tool.txt',
        filename: 'tool.txt',
        type: 'text/plain',
        bytes: 100,
      });

      // Agent 1: file in file_search (no access for testUser)
      await createAgent({
        id: 'agent_file_search',
        name: 'File Search Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: otherUserId,
        tool_resources: {
          file_search: {
            file_ids: [fileId],
          },
        },
      });

      // Agent 2: same file in execute_code (testUser has access)
      const agent2 = await createAgent({
        id: 'agent_execute_code',
        name: 'Execute Code Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: otherUserId,
        tool_resources: {
          execute_code: {
            file_ids: [fileId],
          },
        },
      });

      await grantPermission(
        PrincipalType.USER,
        testUserId,
        ResourceType.AGENT,
        agent2._id,
        1,
        otherUserId,
      );

      // Agent 3: same file in ocr on the requesting user's own agent
      await createAgent({
        id: 'agent_ocr',
        name: 'OCR Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: testUserId,
        tool_resources: {
          ocr: {
            file_ids: [fileId],
          },
        },
      });

      req.params.file_id = fileId;
      await fileAccess(req, res, next);

      /**
       * Should succeed through an attached agent,
       * even if other agents with the file are found first.
       */
      expect(next).toHaveBeenCalled();
      expect(req.fileAccess).toBeDefined();
    });
  });

  describe('edge cases', () => {
    test('should handle agent with empty tool_resources', async () => {
      const fileId = newId();
      await createFile({
        user: otherUserId,
        file_id: fileId,
        filepath: '/test/orphan.txt',
        filename: 'orphan.txt',
        type: 'text/plain',
        bytes: 100,
      });

      // Create agent with no files in tool_resources
      await createAgent({
        id: `agent_empty_${Date.now()}`,
        name: 'Empty Resources Agent',
        provider: 'openai',
        model: 'gpt-4',
        author: testUserId,
        tool_resources: {},
      });

      req.params.file_id = fileId;
      await fileAccess(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
    });

    /**
     * Two Mongo-era edge cases are unrepresentable under PG and are covered structurally instead:
     *   1. "agent with null tool_resources" — `agents.tool_resources` is `jsonb NOT NULL DEFAULT '{}'`
     *      (p2-schema §2d), so a null bag cannot exist; the empty-`{}` case above exercises the same
     *      no-matching-file deny path.
     *   2. "file with no owner" — `files.user_id` is `NOT NULL REFERENCES users(id)` (§1.7/§2d), so an
     *      ownerless file row cannot exist; the middleware's `if (!fileOwnerId)` guard in
     *      `checkAgentBasedFileAccess` is now dead-defensive with no reachable input to assert against.
     */
  });
});
