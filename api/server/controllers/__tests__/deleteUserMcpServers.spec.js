const { setDbForTests } = require('@librechat/data-schemas');
const { createTestDb, seedUser, truncateAllTables } = require('@librechat/data-schemas/testing');
const {
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  PermissionBits,
} = require('librechat-data-provider');

const mockGetMCPManager = jest.fn();
const mockInvalidateCachedTools = jest.fn();

jest.mock('~/config', () => ({
  getMCPManager: (...args) => mockGetMCPManager(...args),
  getFlowStateManager: jest.fn(),
  getMCPServersRegistry: jest.fn(),
}));

jest.mock('~/server/services/Config/getCachedTools', () => ({
  invalidateCachedTools: (...args) => mockInvalidateCachedTools(...args),
}));

jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn(),
  getMCPServerTools: jest.fn(),
}));

const permissionService = require('~/server/services/PermissionService');
const models = require('~/models');
const { seedDefaultRoles, createMCPServer, findMCPServerByObjectId, findEntriesByResources } =
  models;
const { deleteUserMcpServers } = require('~/server/controllers/UserController');

describe('deleteUserMcpServers', () => {
  let t;

  beforeAll(async () => {
    t = await createTestDb();
    setDbForTests(t.app);
  }, 20000);

  afterAll(async () => {
    setDbForTests(undefined);
    await t.drop();
  });

  beforeEach(async () => {
    await truncateAllTables(t);
    await seedDefaultRoles();
    jest.clearAllMocks();
  });

  /** Creates an MCP server authored by `userId` and grants that user OWNER unless `grant` is false. */
  const createServer = async ({ userId, title, grant = true, grantedBy }) => {
    const server = await createMCPServer({ config: { title }, author: userId });
    if (grant) {
      await permissionService.grantPermission({
        principalType: PrincipalType.USER,
        principalId: userId,
        resourceType: ResourceType.MCPSERVER,
        resourceId: server._id,
        accessRoleId: AccessRoleIds.MCPSERVER_OWNER,
        grantedBy: grantedBy ?? userId,
      });
    }
    return server;
  };

  test('should delete solely-owned MCP servers and their ACL entries', async () => {
    const userId = await seedUser(t.db);
    const server = await createServer({ userId, title: 'Test Server' });

    mockGetMCPManager.mockReturnValue({
      disconnectUserConnection: jest.fn().mockResolvedValue(undefined),
    });

    await deleteUserMcpServers(userId);

    expect(await findMCPServerByObjectId(server._id)).toBeNull();

    const aclEntries = await findEntriesByResources(ResourceType.MCPSERVER, [server._id]);
    expect(aclEntries).toHaveLength(0);
  });

  test('should disconnect MCP sessions and invalidate tool cache before deletion', async () => {
    const userId = await seedUser(t.db);
    const mockDisconnect = jest.fn().mockResolvedValue(undefined);

    const server = await createServer({ userId, title: 'Session Server' });

    mockGetMCPManager.mockReturnValue({ disconnectUserConnection: mockDisconnect });

    await deleteUserMcpServers(userId);

    expect(mockDisconnect).toHaveBeenCalledWith(userId, server.serverName);
    expect(mockInvalidateCachedTools).toHaveBeenCalledWith({
      userId,
      serverName: server.serverName,
    });
  });

  test('should preserve multi-owned MCP servers', async () => {
    const deletingUserId = await seedUser(t.db);
    const otherOwnerId = await seedUser(t.db);

    const soleServer = await createServer({ userId: deletingUserId, title: 'Sole Server' });

    const multiServer = await createServer({ userId: deletingUserId, title: 'Multi Server' });
    await permissionService.grantPermission({
      principalType: PrincipalType.USER,
      principalId: otherOwnerId,
      resourceType: ResourceType.MCPSERVER,
      resourceId: multiServer._id,
      accessRoleId: AccessRoleIds.MCPSERVER_OWNER,
      grantedBy: otherOwnerId,
    });

    mockGetMCPManager.mockReturnValue({
      disconnectUserConnection: jest.fn().mockResolvedValue(undefined),
    });

    await deleteUserMcpServers(deletingUserId);

    expect(await findMCPServerByObjectId(soleServer._id)).toBeNull();
    expect(await findMCPServerByObjectId(multiServer._id)).not.toBeNull();

    const soleAcl = await findEntriesByResources(ResourceType.MCPSERVER, [soleServer._id]);
    expect(soleAcl).toHaveLength(0);

    const multiEntries = await findEntriesByResources(ResourceType.MCPSERVER, [multiServer._id]);

    const multiAclOther = multiEntries.filter((e) => e.principalId === otherOwnerId);
    expect(multiAclOther).toHaveLength(1);
    expect(multiAclOther[0].permBits & PermissionBits.DELETE).toBeTruthy();

    const multiAclDeleting = multiEntries.filter((e) => e.principalId === deletingUserId);
    expect(multiAclDeleting).toHaveLength(1);
  });

  test('should be a no-op when user has no owned MCP servers', async () => {
    const userId = await seedUser(t.db);
    const otherUserId = await seedUser(t.db);
    const server = await createServer({ userId: otherUserId, title: 'Other Server' });

    await deleteUserMcpServers(userId);

    expect(await findMCPServerByObjectId(server._id)).not.toBeNull();
    expect(mockGetMCPManager).not.toHaveBeenCalled();
  });

  test('should swallow errors when a resource lookup fails', async () => {
    const userId = await seedUser(t.db);

    const spy = jest
      .spyOn(models, 'getSoleOwnedResourceIds')
      .mockRejectedValueOnce(new Error('lookup failed'));

    try {
      await expect(deleteUserMcpServers(userId)).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  test('should handle gracefully when MCPManager is not available', async () => {
    const userId = await seedUser(t.db);

    const server = await createServer({ userId, title: 'No Manager Server' });

    mockGetMCPManager.mockReturnValue(null);

    await deleteUserMcpServers(userId);

    expect(await findMCPServerByObjectId(server._id)).toBeNull();
  });

  test('should delete legacy MCP servers that have author but no ACL entries', async () => {
    const legacyUserId = await seedUser(t.db);

    const legacyServer = await createServer({
      userId: legacyUserId,
      title: 'Legacy Server',
      grant: false,
    });

    mockGetMCPManager.mockReturnValue({
      disconnectUserConnection: jest.fn().mockResolvedValue(undefined),
    });

    await deleteUserMcpServers(legacyUserId);

    expect(await findMCPServerByObjectId(legacyServer._id)).toBeNull();
  });

  test('should delete both ACL-owned and legacy servers in one call', async () => {
    const userId = await seedUser(t.db);

    const aclServer = await createServer({ userId, title: 'ACL Server' });
    const legacyServer = await createServer({ userId, title: 'Legacy Mixed', grant: false });

    mockGetMCPManager.mockReturnValue({
      disconnectUserConnection: jest.fn().mockResolvedValue(undefined),
    });

    await deleteUserMcpServers(userId);

    expect(await findMCPServerByObjectId(aclServer._id)).toBeNull();
    expect(await findMCPServerByObjectId(legacyServer._id)).toBeNull();
  });
});
