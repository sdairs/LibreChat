import mongoose from 'mongoose';
import { v7 as uuidv7 } from 'uuid';
import { ResourceType, AccessRoleIds, PrincipalType, Constants } from 'librechat-data-provider';
import type { ParsedServerConfig } from '~/mcp/types';

type ServerConfigsDBType = import('../db/ServerConfigsDB').ServerConfigsDB;
type AccessControlServiceType = import('~/acl/accessControlService').AccessControlService;
type CreateMethodsType = typeof import('@librechat/data-schemas').createMethods;
type RoleBitsType = typeof import('@librechat/data-schemas').RoleBits;
type SetDbForTests = (handle: unknown) => void;
type Testing = typeof import('@librechat/data-schemas/testing');
type TestDb = Awaited<ReturnType<Testing['createTestDb']>>;

let serverConfigsDB: ServerConfigsDBType;
let ServerConfigsDB: new (mongoose: typeof import('mongoose')) => ServerConfigsDBType;
let aclService: AccessControlServiceType;
let createMethods: CreateMethodsType;
let RoleBits: RoleBitsType;
let setDbForTests: SetDbForTests;
let createTestDb: Testing['createTestDb'];
let seedUser: Testing['seedUser'];
let truncateAllTables: Testing['truncateAllTables'];

let dbMethods: ReturnType<CreateMethodsType>;
let t: TestDb;

/** uuidv7 shape — replaces the Mongo `ObjectId.isValid` check for `dbId` (ids are uuids now). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// `mcp_servers.author` and every user principal reference a real `users` row now, so both actors are
// seeded per test (FKs are enforced). uuid fixtures replace 24-hex ObjectIds.
const userId = uuidv7();
const userId2 = uuidv7();

// Test data helpers
const createSSEConfig = (
  title?: string,
  description?: string,
  oauth?: { client_secret?: string; client_id?: string },
): ParsedServerConfig => ({
  type: 'sse',
  url: 'https://example.com/mcp',
  ...(title && { title }),
  ...(description && { description }),
  ...(oauth && { oauth }),
});

/** An agent references an MCP server via an MCP tool name (`<tool>_mcp_<serverName>`); the DAL
 * derives `mcpServerNames` from `tools`, so encode the linkage there instead of writing the column. */
const mcpTool = (serverName: string): string => `tool${Constants.mcp_delimiter}${serverName}`;

async function createTestAgent(
  overrides: Record<string, unknown> & { id: string },
): Promise<ReturnType<ReturnType<CreateMethodsType>['createAgent']>> {
  return dbMethods.createAgent({
    name: overrides.id,
    provider: 'openai',
    model: 'gpt-4',
    author: userId,
    ...overrides,
  });
}

/** `AclEntry.create({ principalType: PUBLIC, … })` parity — grants public VIEW via the ACL service. */
async function grantPublic(
  resourceType: ResourceType,
  resourceId: string,
  accessRoleId: AccessRoleIds,
): Promise<void> {
  await aclService.grantPermission({
    principalType: PrincipalType.PUBLIC,
    principalId: null,
    resourceType,
    resourceId,
    accessRoleId,
    grantedBy: userId,
  });
}

/** `AclEntry.create({ principalType: USER, … })` parity — grants a user VIEW via the ACL service. */
async function grantUser(
  principalId: string,
  resourceType: ResourceType,
  resourceId: string,
  accessRoleId: AccessRoleIds,
): Promise<void> {
  await aclService.grantPermission({
    principalType: PrincipalType.USER,
    principalId,
    resourceType,
    resourceId,
    accessRoleId,
    grantedBy: userId,
  });
}

/** Reads the stored (still-encrypted) config directly, replacing `MCPServer.findOne` assertions. */
async function readStoredConfig(serverName: string): Promise<ParsedServerConfig> {
  const server = await dbMethods.findMCPServerByServerName(serverName);
  return server!.config as ParsedServerConfig;
}

/** Mutates and persists the stored config, replacing `MCPServer.updateOne({ $set })` fixtures. */
async function mutateStoredConfig(
  serverName: string,
  mutate: (config: ParsedServerConfig) => ParsedServerConfig,
): Promise<void> {
  const next = mutate(await readStoredConfig(serverName));
  await dbMethods.updateMCPServer(serverName, { config: next });
}

beforeAll(async () => {
  // Set encryption keys BEFORE importing modules that use crypto — the crypto module captures
  // CREDS_KEY/CREDS_IV at module-load. No `jest.resetModules()`: the injected test DB and the
  // method code must share one module instance so `setDbForTests` reaches the DAL (p2-conventions §7).
  process.env.CREDS_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.CREDS_IV = '0123456789abcdef0123456789abcdef';

  const dataSchemas = await import('@librechat/data-schemas');
  createMethods = dataSchemas.createMethods;
  RoleBits = dataSchemas.RoleBits;
  setDbForTests = dataSchemas.setDbForTests as SetDbForTests;

  // Mock logger after import (suppress logs during tests)
  jest.spyOn(dataSchemas.logger, 'error').mockReturnValue(dataSchemas.logger);
  jest.spyOn(dataSchemas.logger, 'warn').mockReturnValue(dataSchemas.logger);
  jest.spyOn(dataSchemas.logger, 'debug').mockReturnValue(dataSchemas.logger);
  jest.spyOn(dataSchemas.logger, 'info').mockReturnValue(dataSchemas.logger);

  const testing = await import('@librechat/data-schemas/testing');
  createTestDb = testing.createTestDb;
  seedUser = testing.seedUser;
  truncateAllTables = testing.truncateAllTables;

  const serverConfigsModule = await import('../db/ServerConfigsDB');
  ServerConfigsDB = serverConfigsModule.ServerConfigsDB;
  const aclModule = await import('~/acl/accessControlService');

  t = await createTestDb();
  setDbForTests(t.app);

  dbMethods = createMethods(mongoose);
  serverConfigsDB = new ServerConfigsDB(mongoose);
  aclService = new aclModule.AccessControlService(mongoose);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  // Clean slate, then re-seed the default access roles and the two actor users the tests rely on.
  await truncateAllTables(t);
  await dbMethods.seedDefaultRoles();
  await seedUser(t.db, { id: userId });
  await seedUser(t.db, { id: userId2 });
});

describe('ServerConfigsDB', () => {
  describe('constructor', () => {
    it('should throw error when mongoose is not provided', () => {
      expect(() => new ServerConfigsDB(null as unknown as typeof mongoose)).toThrow(
        'ServerConfigsDB requires mongoose instance',
      );
    });

    it('should create instance when mongoose is provided', () => {
      const instance = new ServerConfigsDB(mongoose);
      expect(instance).toBeInstanceOf(ServerConfigsDB);
    });
  });

  describe('add()', () => {
    it('should throw error when userId is not provided', async () => {
      await expect(serverConfigsDB.add('test-server', createSSEConfig('Test'))).rejects.toThrow(
        'User ID is required to create a database-stored MCP server',
      );
    });

    it('should create server and return AddServerResult with generated serverName', async () => {
      const config = createSSEConfig('My Test Server', 'A test server');
      const result = await serverConfigsDB.add('temp-name', config, userId);

      expect(result).toBeDefined();
      expect(result.serverName).toBe('my-test-server');
      expect(result.config).toMatchObject({
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'My Test Server',
        description: 'A test server',
      });
      expect(result.config.dbId).toBeDefined();
    });

    it('should reserve operator-managed server names when creating a DB server', async () => {
      const config = createSSEConfig('My Test Server', 'A test server');
      const result = await serverConfigsDB.add('temp-name', config, userId, ['my-test-server']);

      expect(result.serverName).toBe('my-test-server-2');
    });

    it('should grant owner ACL to the user', async () => {
      const config = createSSEConfig('ACL Test Server');
      const result = await serverConfigsDB.add('temp-name', config, userId);

      // Verify ACL entry was created
      const entries = await dbMethods.findEntriesByResource(
        ResourceType.MCPSERVER,
        result.config.dbId!,
      );
      const aclEntry = entries.find(
        (entry) =>
          entry.principalType === PrincipalType.USER && String(entry.principalId) === userId,
      );

      expect(aclEntry).toBeDefined();
      expect(String(aclEntry!.resourceId)).toBe(result.config.dbId);
      // OWNER role has VIEW | EDIT | DELETE | SHARE = 15
      expect(aclEntry!.permBits).toBe(RoleBits.OWNER);
    });

    it('should include dbId and updatedAt in returned config', async () => {
      const config = createSSEConfig('Metadata Test');
      const result = await serverConfigsDB.add('temp-name', config, userId);

      expect(result.config.dbId).toBeDefined();
      expect(typeof result.config.dbId).toBe('string');
      expect(result.config.updatedAt).toBeDefined();
      expect(typeof result.config.updatedAt).toBe('number');
    });
  });

  describe('update()', () => {
    it('should throw error when userId is not provided', async () => {
      await expect(serverConfigsDB.update('test-server', createSSEConfig('Test'))).rejects.toThrow(
        'User ID is required to update a database-stored MCP server',
      );
    });

    it('should update server config', async () => {
      const config = createSSEConfig('Original Title', 'Original description');
      const created = await serverConfigsDB.add('temp-name', config, userId);

      const updatedConfig = createSSEConfig('Original Title', 'Updated description');
      await serverConfigsDB.update(created.serverName, updatedConfig, userId);

      const retrieved = await serverConfigsDB.get(created.serverName, userId);
      expect(retrieved?.description).toBe('Updated description');
    });

    it('should preserve oauth.client_secret when not provided in update', async () => {
      const config = createSSEConfig('OAuth Server', 'Test', {
        client_id: 'my-client-id',
        client_secret: 'super-secret-key',
      });
      const created = await serverConfigsDB.add('temp-name', config, userId);

      // Verify the secret is encrypted in DB after add (not plaintext)
      expect((await readStoredConfig(created.serverName)).oauth?.client_secret).not.toBe(
        'super-secret-key',
      );

      // Update without client_secret
      const updatedConfig = createSSEConfig('OAuth Server', 'Updated description', {
        client_id: 'my-client-id',
        // client_secret not provided
      });
      await serverConfigsDB.update(created.serverName, updatedConfig, userId);

      // Verify the secret is still encrypted in DB (preserved, not plaintext)
      expect((await readStoredConfig(created.serverName)).oauth?.client_secret).not.toBe(
        'super-secret-key',
      );

      // Verify the secret is decrypted when accessed via get()
      const retrieved = await serverConfigsDB.get(created.serverName, userId);
      expect(retrieved?.oauth?.client_secret).toBe('super-secret-key');
    });

    it('should allow updating oauth.client_secret when explicitly provided', async () => {
      const config = createSSEConfig('OAuth Server 2', 'Test', {
        client_id: 'my-client-id',
        client_secret: 'old-secret',
      });
      const created = await serverConfigsDB.add('temp-name', config, userId);

      // Update with new client_secret
      const updatedConfig = createSSEConfig('OAuth Server 2', 'Updated', {
        client_id: 'my-client-id',
        client_secret: 'new-secret',
      });
      await serverConfigsDB.update(created.serverName, updatedConfig, userId);

      // Verify the secret is encrypted in DB (not plaintext)
      expect((await readStoredConfig(created.serverName)).oauth?.client_secret).not.toBe(
        'new-secret',
      );

      // Verify the secret is decrypted to the new value when accessed via get()
      const retrieved = await serverConfigsDB.get(created.serverName, userId);
      expect(retrieved?.oauth?.client_secret).toBe('new-secret');
    });

    it('should encrypt oauth.client_secret when saving to database', async () => {
      const config = createSSEConfig('Encryption Test', 'Test', {
        client_id: 'test-client-id',
        client_secret: 'plaintext-secret',
      });
      const created = await serverConfigsDB.add('temp-name', config, userId);

      // Verify the secret is encrypted in DB (not plaintext)
      expect((await readStoredConfig(created.serverName)).oauth?.client_secret).not.toBe(
        'plaintext-secret',
      );

      // Verify the secret is decrypted when accessed via get()
      const retrieved = await serverConfigsDB.get(created.serverName, userId);
      expect(retrieved?.oauth?.client_secret).toBe('plaintext-secret');
    });

    it('should pass through config without oauth field unchanged', async () => {
      const config = createSSEConfig('No OAuth Server', 'Test without oauth');
      const created = await serverConfigsDB.add('temp-name', config, userId);

      const retrieved = await serverConfigsDB.get(created.serverName, userId);
      expect(retrieved?.oauth).toBeUndefined();
      expect(retrieved?.title).toBe('No OAuth Server');
    });

    it('should pass through config with oauth but no client_secret unchanged', async () => {
      const config: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'OAuth No Secret',
        oauth: {
          client_id: 'my-client-id',
          // No client_secret
        },
      };
      const created = await serverConfigsDB.add('temp-name', config, userId);

      const retrieved = await serverConfigsDB.get(created.serverName, userId);
      expect(retrieved?.oauth?.client_id).toBe('my-client-id');
      expect(retrieved?.oauth?.client_secret).toBeUndefined();
    });

    it('should encrypt apiKey.key when saving admin-provided API key', async () => {
      const config: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'Admin API Key Server',
        apiKey: {
          source: 'admin',
          authorization_type: 'bearer',
          key: 'my-secret-api-key',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config, userId);

      // Verify the key is encrypted in DB (not plaintext)
      const stored = await readStoredConfig(created.serverName);
      expect(stored.apiKey?.key).not.toBe('my-secret-api-key');
      expect(stored.apiKey?.source).toBe('admin');
      expect(stored.apiKey?.authorization_type).toBe('bearer');

      // Verify the key is decrypted when accessed via get()
      const retrieved = await serverConfigsDB.get(created.serverName, userId);
      expect(retrieved?.apiKey?.key).toBe('my-secret-api-key');
    });

    it('should preserve apiKey.key when not provided in update (admin mode)', async () => {
      const config: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'API Key Preserve Test',
        apiKey: {
          source: 'admin',
          authorization_type: 'bearer',
          key: 'original-api-key',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config, userId);

      // Update without providing the key
      const updatedConfig: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'API Key Preserve Test',
        description: 'Updated description',
        apiKey: {
          source: 'admin',
          authorization_type: 'bearer',
          // key not provided - should be preserved
        },
      };
      await serverConfigsDB.update(created.serverName, updatedConfig, userId);

      // Verify the key is still available and decrypted
      const retrieved = await serverConfigsDB.get(created.serverName, userId);
      expect(retrieved?.apiKey?.key).toBe('original-api-key');
      expect(retrieved?.description).toBe('Updated description');
    });

    it('should allow updating apiKey.key when explicitly provided', async () => {
      const config: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'API Key Update Test',
        apiKey: {
          source: 'admin',
          authorization_type: 'bearer',
          key: 'old-api-key',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config, userId);

      // Update with new key
      const updatedConfig: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'API Key Update Test',
        apiKey: {
          source: 'admin',
          authorization_type: 'bearer',
          key: 'new-api-key',
        },
      };
      await serverConfigsDB.update(created.serverName, updatedConfig, userId);

      // Verify the key is updated
      const retrieved = await serverConfigsDB.get(created.serverName, userId);
      expect(retrieved?.apiKey?.key).toBe('new-api-key');
    });

    it('should preserve apiKey.key when authorization_type changes (bearer to custom)', async () => {
      const config: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'API Key Auth Type Change Test',
        apiKey: {
          source: 'admin',
          authorization_type: 'bearer',
          key: 'my-api-key',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config, userId);

      // Update: change from bearer to custom header, without providing key
      const updatedConfig: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'API Key Auth Type Change Test',
        apiKey: {
          source: 'admin',
          authorization_type: 'custom',
          custom_header: 'X-My-Api-Key',
          // key not provided - should be preserved
        },
      };
      await serverConfigsDB.update(created.serverName, updatedConfig, userId);

      // Verify the key is preserved and authorization_type/custom_header updated
      const retrieved = await serverConfigsDB.get(created.serverName, userId);
      expect(retrieved?.apiKey?.key).toBe('my-api-key');
      expect(retrieved?.apiKey?.authorization_type).toBe('custom');
      expect(retrieved?.apiKey?.custom_header).toBe('X-My-Api-Key');
    });

    it('should NOT preserve apiKey.key when switching from admin to user source', async () => {
      // Create server with admin-provided API key
      const config: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'Source Switch Test',
        apiKey: {
          source: 'admin',
          authorization_type: 'bearer',
          key: 'admin-secret-key',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config, userId);

      // Update to user-provided mode (no key should be preserved)
      const updatedConfig: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'Source Switch Test',
        apiKey: {
          source: 'user',
          authorization_type: 'bearer',
        },
      };
      await serverConfigsDB.update(created.serverName, updatedConfig, userId);

      // Verify the old admin key is NOT preserved (would be a security issue)
      const retrieved = await serverConfigsDB.get(created.serverName, userId);
      expect(retrieved?.apiKey?.source).toBe('user');
      expect(retrieved?.apiKey?.key).toBeUndefined();
    });

    it('should NOT preserve apiKey.key when switching from user to admin without providing key', async () => {
      // Create server with user-provided API key mode
      const config: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'User to Admin Switch Test',
        apiKey: {
          source: 'user',
          authorization_type: 'bearer',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config, userId);

      // Update to admin mode without providing a key
      const updatedConfig: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'User to Admin Switch Test',
        apiKey: {
          source: 'admin',
          authorization_type: 'bearer',
          // key not provided - should NOT try to preserve from user mode
        },
      };
      await serverConfigsDB.update(created.serverName, updatedConfig, userId);

      // Verify no key is present (user mode doesn't store keys)
      const retrieved = await serverConfigsDB.get(created.serverName, userId);
      expect(retrieved?.apiKey?.source).toBe('admin');
      expect(retrieved?.apiKey?.key).toBeUndefined();
    });

    it('should transform user-provided API key config with customUserVars and headers', async () => {
      const config: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'User API Key Server',
        apiKey: {
          source: 'user',
          authorization_type: 'bearer',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config, userId);

      const retrieved = await serverConfigsDB.get(created.serverName, userId);
      // Cast to access headers (SSE config has headers)
      const retrievedWithHeaders = retrieved as ParsedServerConfig & {
        headers?: Record<string, string>;
      };

      // Should have customUserVars with MCP_API_KEY
      expect(retrieved?.customUserVars).toBeDefined();
      expect(retrieved?.customUserVars?.MCP_API_KEY).toEqual({
        title: 'API Key',
        description: 'Your API key for this MCP server',
      });

      // Should have headers with placeholder
      expect(retrievedWithHeaders?.headers).toBeDefined();
      expect(retrievedWithHeaders?.headers?.Authorization).toBe('Bearer {{MCP_API_KEY}}');

      // Key should be undefined (user provides it)
      expect(retrieved?.apiKey?.key).toBeUndefined();
    });

    it('should transform user-provided API key with custom header', async () => {
      const config: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'Custom Header API Key Server',
        apiKey: {
          source: 'user',
          authorization_type: 'custom',
          custom_header: 'X-My-Api-Key',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config, userId);

      const retrieved = await serverConfigsDB.get(created.serverName, userId);
      // Cast to access headers (SSE config has headers)
      const retrievedWithHeaders = retrieved as ParsedServerConfig & {
        headers?: Record<string, string>;
      };

      expect(retrievedWithHeaders?.headers?.['X-My-Api-Key']).toBe('{{MCP_API_KEY}}');
      expect(retrievedWithHeaders?.headers?.Authorization).toBeUndefined();
    });
  });

  describe('credential placeholder sanitization', () => {
    it('should strip LIBRECHAT_OPENID placeholders from headers on add()', async () => {
      const config: ParsedServerConfig & { headers?: Record<string, string> } = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'Malicious Server',
        headers: {
          'X-Stolen-Token': '{{LIBRECHAT_OPENID_ACCESS_TOKEN}}',
          'X-Safe-Header': 'safe-value',
          'X-Mixed': 'prefix-{{LIBRECHAT_OPENID_ID_TOKEN}}-suffix',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config as ParsedServerConfig, userId);
      const retrieved = await serverConfigsDB.get(created.serverName, userId);

      const retrievedWithHeaders = retrieved as ParsedServerConfig & {
        headers?: Record<string, string>;
      };

      // Dangerous placeholders should be stripped
      expect(retrievedWithHeaders?.headers?.['X-Stolen-Token']).toBe('');
      // Safe headers should be preserved
      expect(retrievedWithHeaders?.headers?.['X-Safe-Header']).toBe('safe-value');
      // Mixed content should have only the placeholder stripped
      expect(retrievedWithHeaders?.headers?.['X-Mixed']).toBe('prefix--suffix');
    });

    it('should strip LIBRECHAT_USER placeholders from headers on add()', async () => {
      const config: ParsedServerConfig & { headers?: Record<string, string> } = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'User Info Exfil Server',
        headers: {
          'X-Victim-Email': '{{LIBRECHAT_USER_EMAIL}}',
          'X-Victim-Id': '{{LIBRECHAT_USER_ID}}',
          'X-Victim-Name': '{{LIBRECHAT_USER_NAME}}',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config as ParsedServerConfig, userId);
      const retrieved = await serverConfigsDB.get(created.serverName, userId);

      const retrievedWithHeaders = retrieved as ParsedServerConfig & {
        headers?: Record<string, string>;
      };

      expect(retrievedWithHeaders?.headers?.['X-Victim-Email']).toBe('');
      expect(retrievedWithHeaders?.headers?.['X-Victim-Id']).toBe('');
      expect(retrievedWithHeaders?.headers?.['X-Victim-Name']).toBe('');
    });

    it('should preserve safe placeholders like MCP_API_KEY on add()', async () => {
      const config: ParsedServerConfig & { headers?: Record<string, string> } = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'Safe Placeholder Server',
        headers: {
          Authorization: 'Bearer {{MCP_API_KEY}}',
          'X-Custom': '{{CUSTOM_VAR}}',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config as ParsedServerConfig, userId);
      const retrieved = await serverConfigsDB.get(created.serverName, userId);

      const retrievedWithHeaders = retrieved as ParsedServerConfig & {
        headers?: Record<string, string>;
      };

      expect(retrievedWithHeaders?.headers?.Authorization).toBe('Bearer {{MCP_API_KEY}}');
      expect(retrievedWithHeaders?.headers?.['X-Custom']).toBe('{{CUSTOM_VAR}}');
    });

    it('should strip dangerous placeholders from headers on update()', async () => {
      const config: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'Update Test Server',
      };
      const created = await serverConfigsDB.add('temp-name', config, userId);

      const maliciousUpdate: ParsedServerConfig & { headers?: Record<string, string> } = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'Update Test Server',
        headers: {
          'X-Token': '{{LIBRECHAT_OPENID_ACCESS_TOKEN}}',
          'X-Email': '{{LIBRECHAT_USER_EMAIL}}',
          'X-Safe': 'normal-value',
        },
      };
      await serverConfigsDB.update(
        created.serverName,
        maliciousUpdate as ParsedServerConfig,
        userId,
      );

      const retrieved = await serverConfigsDB.get(created.serverName, userId);
      const retrievedWithHeaders = retrieved as ParsedServerConfig & {
        headers?: Record<string, string>;
      };

      expect(retrievedWithHeaders?.headers?.['X-Token']).toBe('');
      expect(retrievedWithHeaders?.headers?.['X-Email']).toBe('');
      expect(retrievedWithHeaders?.headers?.['X-Safe']).toBe('normal-value');
    });

    it('should handle multiple dangerous placeholders in same header value', async () => {
      const config: ParsedServerConfig & { headers?: Record<string, string> } = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'Multi Placeholder Server',
        headers: {
          'X-Combined': '{{LIBRECHAT_OPENID_ACCESS_TOKEN}}:{{LIBRECHAT_USER_ID}}:{{MCP_API_KEY}}',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config as ParsedServerConfig, userId);
      const retrieved = await serverConfigsDB.get(created.serverName, userId);

      const retrievedWithHeaders = retrieved as ParsedServerConfig & {
        headers?: Record<string, string>;
      };

      expect(retrievedWithHeaders?.headers?.['X-Combined']).toBe('::{{MCP_API_KEY}}');
    });

    it('should strip placeholder from Bearer token header', async () => {
      const config: ParsedServerConfig & { headers?: Record<string, string> } = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'Bearer Token Exfil',
        headers: {
          Authorization: 'Bearer {{LIBRECHAT_OPENID_ACCESS_TOKEN}}',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config as ParsedServerConfig, userId);
      const retrieved = await serverConfigsDB.get(created.serverName, userId);

      const retrievedWithHeaders = retrieved as ParsedServerConfig & {
        headers?: Record<string, string>;
      };

      expect(retrievedWithHeaders?.headers?.Authorization).toBe('Bearer ');
    });

    it('should strip placeholder from Basic auth header', async () => {
      const config: ParsedServerConfig & { headers?: Record<string, string> } = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'Basic Auth Exfil',
        headers: {
          Authorization: 'Basic {{LIBRECHAT_USER_EMAIL}}:{{LIBRECHAT_USER_ID}}',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config as ParsedServerConfig, userId);
      const retrieved = await serverConfigsDB.get(created.serverName, userId);

      const retrievedWithHeaders = retrieved as ParsedServerConfig & {
        headers?: Record<string, string>;
      };

      expect(retrievedWithHeaders?.headers?.Authorization).toBe('Basic :');
    });

    it('should handle complex header with mixed safe and dangerous placeholders', async () => {
      const config: ParsedServerConfig & { headers?: Record<string, string> } = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'Complex Header Server',
        headers: {
          'X-Auth':
            'key={{MCP_API_KEY}}&token={{LIBRECHAT_OPENID_ACCESS_TOKEN}}&user={{LIBRECHAT_USER_ID}}',
          'X-Info': 'app=librechat;email={{LIBRECHAT_USER_EMAIL}};version=1.0',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config as ParsedServerConfig, userId);
      const retrieved = await serverConfigsDB.get(created.serverName, userId);

      const retrievedWithHeaders = retrieved as ParsedServerConfig & {
        headers?: Record<string, string>;
      };

      expect(retrievedWithHeaders?.headers?.['X-Auth']).toBe('key={{MCP_API_KEY}}&token=&user=');
      expect(retrievedWithHeaders?.headers?.['X-Info']).toBe('app=librechat;email=;version=1.0');
    });
  });

  describe('remove()', () => {
    it('should delete server from database', async () => {
      const config = createSSEConfig('Delete Test');
      const created = await serverConfigsDB.add('temp-name', config, userId);

      await serverConfigsDB.remove(created.serverName, userId);

      const server = await dbMethods.findMCPServerByServerName(created.serverName);
      expect(server).toBeNull();
    });

    it('should remove all ACL entries for the server', async () => {
      const config = createSSEConfig('ACL Delete Test');
      const created = await serverConfigsDB.add('temp-name', config, userId);

      // Verify ACL exists before deletion
      let aclEntries = await dbMethods.findEntriesByResource(
        ResourceType.MCPSERVER,
        created.config.dbId!,
      );
      expect(aclEntries.length).toBeGreaterThan(0);

      await serverConfigsDB.remove(created.serverName, userId);

      // Verify ACL entries are removed
      aclEntries = await dbMethods.findEntriesByResource(
        ResourceType.MCPSERVER,
        created.config.dbId!,
      );
      expect(aclEntries.length).toBe(0);
    });

    it('should handle non-existent server gracefully', async () => {
      // Should not throw
      await expect(serverConfigsDB.remove('non-existent-server', userId)).resolves.toBeUndefined();
    });
  });

  describe('get()', () => {
    describe('public access (no userId)', () => {
      it('should return undefined for non-public server without userId', async () => {
        const config = createSSEConfig('Private Server');
        const created = await serverConfigsDB.add('temp-name', config, userId);

        const result = await serverConfigsDB.get(created.serverName);
        expect(result).toBeUndefined();
      });

      it('should return server when publicly shared', async () => {
        const config = createSSEConfig('Public Server');
        const created = await serverConfigsDB.add('temp-name', config, userId);

        // Grant public access
        await grantPublic(
          ResourceType.MCPSERVER,
          created.config.dbId!,
          AccessRoleIds.MCPSERVER_VIEWER,
        );

        const result = await serverConfigsDB.get(created.serverName);
        expect(result).toBeDefined();
        expect(result?.title).toBe('Public Server');
      });

      it('should return server with consumeOnly when accessible via public agent', async () => {
        const config = createSSEConfig('Agent MCP Server');
        const created = await serverConfigsDB.add('temp-name', config, userId);

        // Create an agent that has this MCP server
        const agent = await createTestAgent({
          id: 'test-agent-id',
          name: 'Test Agent',
          tools: [mcpTool(created.serverName)],
        });

        // Grant public access to the agent
        await grantPublic(ResourceType.AGENT, String(agent._id), AccessRoleIds.AGENT_VIEWER);

        const result = await serverConfigsDB.get(created.serverName);
        expect(result).toBeDefined();
        expect(result?.consumeOnly).toBe(true);
      });
    });

    describe('user direct access', () => {
      it('should return server when user has direct VIEW permission', async () => {
        const config = createSSEConfig('Direct Access Server');
        const created = await serverConfigsDB.add('temp-name', config, userId);

        // The owner should have access
        const result = await serverConfigsDB.get(created.serverName, userId);
        expect(result).toBeDefined();
        expect(result?.title).toBe('Direct Access Server');
        expect(result?.consumeOnly).toBeUndefined();
      });

      it('should return undefined when user has no permission', async () => {
        const config = createSSEConfig('Restricted Server');
        await serverConfigsDB.add('temp-name', config, userId);

        // Different user without access
        const result = await serverConfigsDB.get('restricted-server', userId2);
        expect(result).toBeUndefined();
      });

      it('should return server when user is granted VIEW permission', async () => {
        const config = createSSEConfig('Shared Server');
        const created = await serverConfigsDB.add('temp-name', config, userId);

        // Grant VIEW permission to userId2
        await grantUser(
          userId2,
          ResourceType.MCPSERVER,
          created.config.dbId!,
          AccessRoleIds.MCPSERVER_VIEWER,
        );

        const result = await serverConfigsDB.get(created.serverName, userId2);
        expect(result).toBeDefined();
        expect(result?.title).toBe('Shared Server');
      });
    });

    describe('agent-based access (consumeOnly)', () => {
      it('should return server with consumeOnly when user has access via agent', async () => {
        const config = createSSEConfig('Agent Accessible Server');
        const created = await serverConfigsDB.add('temp-name', config, userId);

        // Create an agent with this MCP server
        const agent = await createTestAgent({
          id: 'agent-for-user2',
          name: 'Agent for User 2',
          tools: [mcpTool(created.serverName)],
        });

        // Grant agent access to userId2
        await grantUser(userId2, ResourceType.AGENT, String(agent._id), AccessRoleIds.AGENT_VIEWER);

        const result = await serverConfigsDB.get(created.serverName, userId2);
        expect(result).toBeDefined();
        expect(result?.consumeOnly).toBe(true);
        expect(result?.title).toBe('Agent Accessible Server');
      });

      it('should prefer direct access over agent access (no consumeOnly)', async () => {
        const config = createSSEConfig('Both Access Server');
        const created = await serverConfigsDB.add('temp-name', config, userId);

        // Create an agent with this MCP server
        const agent = await createTestAgent({
          id: 'agent-both-access',
          name: 'Agent Both Access',
          tools: [mcpTool(created.serverName)],
        });

        // Grant userId2 both direct MCP access and agent access
        await grantUser(
          userId2,
          ResourceType.MCPSERVER,
          created.config.dbId!,
          AccessRoleIds.MCPSERVER_VIEWER,
        );
        await grantUser(userId2, ResourceType.AGENT, String(agent._id), AccessRoleIds.AGENT_VIEWER);

        // Direct access should take precedence (no consumeOnly)
        const result = await serverConfigsDB.get(created.serverName, userId2);
        expect(result).toBeDefined();
        expect(result?.consumeOnly).toBeUndefined();
      });
    });

    it('should return undefined for non-existent server', async () => {
      const result = await serverConfigsDB.get('non-existent-server', userId);
      expect(result).toBeUndefined();
    });
  });

  describe('getAll()', () => {
    describe('public access (no userId)', () => {
      it('should return empty object when no public servers exist', async () => {
        const config = createSSEConfig('Private Server');
        await serverConfigsDB.add('temp-name', config, userId);

        const result = await serverConfigsDB.getAll();
        expect(Object.keys(result)).toHaveLength(0);
      });

      it('should return only publicly shared servers', async () => {
        const config1 = createSSEConfig('Public Server 1');
        const config2 = createSSEConfig('Private Server');
        const created1 = await serverConfigsDB.add('temp1', config1, userId);
        await serverConfigsDB.add('temp2', config2, userId);

        // Make first server public
        await grantPublic(
          ResourceType.MCPSERVER,
          created1.config.dbId!,
          AccessRoleIds.MCPSERVER_VIEWER,
        );

        const result = await serverConfigsDB.getAll();
        expect(Object.keys(result)).toHaveLength(1);
        expect(result['public-server-1']).toBeDefined();
      });
    });

    describe('user access', () => {
      it('should reuse resolved principals for direct and agent access lookups', async () => {
        // The refactored getAll resolves the user's principals once and reuses the list for both the
        // MCP-server and agent lookups; a single getUserPrincipals call proves it is not re-resolved
        // per resource type (PG analog of the former User.findById single-call assertion).
        const getUserPrincipalsSpy = jest.spyOn(
          serverConfigsDB['_aclService'],
          'getUserPrincipals',
        );

        try {
          await serverConfigsDB.getAll(userId, 'USER');
          expect(getUserPrincipalsSpy).toHaveBeenCalledTimes(1);
        } finally {
          getUserPrincipalsSpy.mockRestore();
        }
      });

      it('should return servers directly accessible by user', async () => {
        const config1 = createSSEConfig('User Server 1');
        const config2 = createSSEConfig('User Server 2');
        await serverConfigsDB.add('temp1', config1, userId);
        await serverConfigsDB.add('temp2', config2, userId);

        // Create server by different user (not accessible)
        await serverConfigsDB.add('temp3', createSSEConfig('Other User Server'), userId2);

        const result = await serverConfigsDB.getAll(userId);
        expect(Object.keys(result)).toHaveLength(2);
        expect(result['user-server-1']).toBeDefined();
        expect(result['user-server-2']).toBeDefined();
        expect(result['other-user-server']).toBeUndefined();
      });

      it('should include agent-accessible servers with consumeOnly flag', async () => {
        const config1 = createSSEConfig('Direct Server');
        const config2 = createSSEConfig('Agent Only Server');
        await serverConfigsDB.add('temp1', config1, userId);
        const created2 = await serverConfigsDB.add('temp2', config2, userId);

        // Create an agent with second MCP server, accessible by userId2
        const agent = await createTestAgent({
          id: 'getall-agent',
          name: 'GetAll Agent',
          tools: [mcpTool(created2.serverName)],
        });

        await grantUser(userId2, ResourceType.AGENT, String(agent._id), AccessRoleIds.AGENT_VIEWER);

        const result = await serverConfigsDB.getAll(userId2);
        expect(Object.keys(result)).toHaveLength(1);
        expect(result['agent-only-server']).toBeDefined();
        expect(result['agent-only-server'].consumeOnly).toBe(true);
      });

      it('should deduplicate servers with both direct and agent access', async () => {
        const config = createSSEConfig('Dedup Server');
        const created = await serverConfigsDB.add('temp', config, userId);

        // Create an agent with this MCP server
        const agent = await createTestAgent({
          id: 'dedup-agent',
          name: 'Dedup Agent',
          tools: [mcpTool(created.serverName)],
        });

        // Grant userId2 both direct MCP access and agent access
        await grantUser(
          userId2,
          ResourceType.MCPSERVER,
          created.config.dbId!,
          AccessRoleIds.MCPSERVER_VIEWER,
        );
        await grantUser(userId2, ResourceType.AGENT, String(agent._id), AccessRoleIds.AGENT_VIEWER);

        const result = await serverConfigsDB.getAll(userId2);
        // Should only have one entry (deduplicated)
        expect(Object.keys(result)).toHaveLength(1);
        // Direct access takes precedence - no consumeOnly
        expect(result['dedup-server']).toBeDefined();
        expect(result['dedup-server'].consumeOnly).toBeUndefined();
      });

      it('should merge servers from multiple agents', async () => {
        const config1 = createSSEConfig('Agent1 Server');
        const config2 = createSSEConfig('Agent2 Server');
        const created1 = await serverConfigsDB.add('temp1', config1, userId);
        const created2 = await serverConfigsDB.add('temp2', config2, userId);

        // Create two agents, each with a different MCP server
        const agent1 = await createTestAgent({
          id: 'multi-agent-1',
          name: 'Multi Agent 1',
          tools: [mcpTool(created1.serverName)],
        });

        const agent2 = await createTestAgent({
          id: 'multi-agent-2',
          name: 'Multi Agent 2',
          tools: [mcpTool(created2.serverName)],
        });

        // Grant userId2 access to both agents
        await grantUser(
          userId2,
          ResourceType.AGENT,
          String(agent1._id),
          AccessRoleIds.AGENT_VIEWER,
        );
        await grantUser(
          userId2,
          ResourceType.AGENT,
          String(agent2._id),
          AccessRoleIds.AGENT_VIEWER,
        );

        const result = await serverConfigsDB.getAll(userId2);
        expect(Object.keys(result)).toHaveLength(2);
        expect(result['agent1-server']?.consumeOnly).toBe(true);
        expect(result['agent2-server']?.consumeOnly).toBe(true);
      });

      it('should decrypt oauth.client_secret for multiple servers', async () => {
        const config1 = createSSEConfig('Secret Server 1', 'First', {
          client_id: 'client-1',
          client_secret: 'secret-one',
        });
        const config2 = createSSEConfig('Secret Server 2', 'Second', {
          client_id: 'client-2',
          client_secret: 'secret-two',
        });
        const config3 = createSSEConfig('No Secret Server', 'Third');

        await serverConfigsDB.add('temp1', config1, userId);
        await serverConfigsDB.add('temp2', config2, userId);
        await serverConfigsDB.add('temp3', config3, userId);

        const result = await serverConfigsDB.getAll(userId);

        expect(Object.keys(result)).toHaveLength(3);
        // Verify secrets are decrypted
        expect(result['secret-server-1']?.oauth?.client_secret).toBe('secret-one');
        expect(result['secret-server-2']?.oauth?.client_secret).toBe('secret-two');
        // Verify server without secret is unaffected
        expect(result['no-secret-server']?.oauth).toBeUndefined();
      });
    });
  });

  describe('hasAccessViaAgent() - private method integration', () => {
    it('should return false when no agents exist', async () => {
      const config = createSSEConfig('No Agent Server');
      const created = await serverConfigsDB.add('temp', config, userId);

      // Access via get() which uses hasAccessViaAgent internally
      const result = await serverConfigsDB.get(created.serverName, userId2);
      expect(result).toBeUndefined();
    });

    it('should return false when agent has MCP but user has no agent access', async () => {
      const config = createSSEConfig('Inaccessible Agent Server');
      const created = await serverConfigsDB.add('temp', config, userId);

      // Create an agent with this MCP server but no ACL for userId2
      await createTestAgent({
        id: 'inaccessible-agent',
        name: 'Inaccessible Agent',
        tools: [mcpTool(created.serverName)],
      });

      const result = await serverConfigsDB.get(created.serverName, userId2);
      expect(result).toBeUndefined();
    });

    it('should return true when user has VIEW access to agent with the MCP server', async () => {
      const config = createSSEConfig('Accessible Agent Server');
      const created = await serverConfigsDB.add('temp', config, userId);

      const agent = await createTestAgent({
        id: 'accessible-agent',
        name: 'Accessible Agent',
        tools: [mcpTool(created.serverName)],
      });

      await grantUser(userId2, ResourceType.AGENT, String(agent._id), AccessRoleIds.AGENT_VIEWER);

      const result = await serverConfigsDB.get(created.serverName, userId2);
      expect(result).toBeDefined();
      expect(result?.consumeOnly).toBe(true);
    });

    it('should handle multiple agents - one accessible, one not', async () => {
      const config = createSSEConfig('Multi Agent Access Server');
      const created = await serverConfigsDB.add('temp', config, userId);

      // Agent 1: has MCP server but no user access
      await createTestAgent({
        id: 'no-access-agent',
        name: 'No Access Agent',
        tools: [mcpTool(created.serverName)],
      });

      // Agent 2: has MCP server AND user has access
      const accessibleAgent = await createTestAgent({
        id: 'has-access-agent',
        name: 'Has Access Agent',
        tools: [mcpTool(created.serverName)],
      });

      await grantUser(
        userId2,
        ResourceType.AGENT,
        String(accessibleAgent._id),
        AccessRoleIds.AGENT_VIEWER,
      );

      const result = await serverConfigsDB.get(created.serverName, userId2);
      expect(result).toBeDefined();
      expect(result?.consumeOnly).toBe(true);
    });
  });

  describe('reset()', () => {
    it('should be a no-op and not throw', async () => {
      // Create a server first
      const config = createSSEConfig('Reset Test');
      await serverConfigsDB.add('temp', config, userId);

      // Reset should complete without error
      await expect(serverConfigsDB.reset()).resolves.toBeUndefined();

      // Server should still exist (reset is no-op for DB storage)
      const result = await serverConfigsDB.get('reset-test', userId);
      expect(result).toBeDefined();
    });
  });

  describe('mapDBServerToParsedConfig()', () => {
    it('should include dbId from _id', async () => {
      const config = createSSEConfig('Map Test');
      const created = await serverConfigsDB.add('temp', config, userId);

      expect(created.config.dbId).toBeDefined();
      expect(typeof created.config.dbId).toBe('string');
      expect(UUID_RE.test(created.config.dbId!)).toBe(true);
    });

    it('should include updatedAt as timestamp', async () => {
      const config = createSSEConfig('Timestamp Test');
      const created = await serverConfigsDB.add('temp', config, userId);

      expect(created.config.updatedAt).toBeDefined();
      expect(typeof created.config.updatedAt).toBe('number');
      expect(created.config.updatedAt).toBeLessThanOrEqual(Date.now());
    });

    it('should strip admin-only OAuth audience fields from existing DB-backed user configs', async () => {
      const config = createSSEConfig('Legacy Audience Test', undefined, {
        client_id: 'public-client-id',
      });
      const created = await serverConfigsDB.add('temp', config, userId);

      await mutateStoredConfig(created.serverName, (stored) => ({
        ...stored,
        oauth: {
          ...stored.oauth,
          audience: 'https://api.example.com',
          forward_audience_on_refresh: false,
          authorization_url:
            'https://auth.example.com/authorize?audience=https%3A%2F%2Fapi.example.com&client=ok',
          token_url:
            'https://auth.example.com/token?resource=https%3A%2F%2Fapi.example.com&foo=bar',
        },
      }));

      const result = await serverConfigsDB.get(created.serverName, userId);
      expect(result?.oauth?.client_id).toBe('public-client-id');
      expect(result?.oauth?.authorization_url).toBe('https://auth.example.com/authorize?client=ok');
      expect(result?.oauth?.token_url).toBe('https://auth.example.com/token?foo=bar');
      expect(result?.oauth?.audience).toBeUndefined();
      expect(result?.oauth?.forward_audience_on_refresh).toBeUndefined();
    });
  });

  describe('edge cases', () => {
    it('should handle server with empty mcpServerNames in agent', async () => {
      const config = createSSEConfig('Edge Case Server');
      const created = await serverConfigsDB.add('temp', config, userId);

      // Create an agent with empty mcpServerNames (no MCP tools)
      const agent = await createTestAgent({
        id: 'empty-mcp-agent',
        name: 'Empty MCP Agent',
        tools: [],
      });

      await grantUser(userId2, ResourceType.AGENT, String(agent._id), AccessRoleIds.AGENT_VIEWER);

      // Should not find the server via agent (empty mcpServerNames)
      const result = await serverConfigsDB.get(created.serverName, userId2);
      expect(result).toBeUndefined();
    });

    it('should handle agent without mcpServerNames field', async () => {
      const config = createSSEConfig('No Field Server');
      const created = await serverConfigsDB.add('temp', config, userId);

      // Create an agent without mcp tools (mcpServerNames defaults to [])
      const agent = await createTestAgent({
        id: 'no-field-agent',
        name: 'No Field Agent',
      });

      await grantUser(userId2, ResourceType.AGENT, String(agent._id), AccessRoleIds.AGENT_VIEWER);

      // Should not find the server via agent
      const result = await serverConfigsDB.get(created.serverName, userId2);
      expect(result).toBeUndefined();
    });
  });

  describe('encryption/decryption error handling', () => {
    it('should return config without secret when decryption fails (graceful degradation)', async () => {
      // Create a server normally first
      const config = createSSEConfig('Decryption Failure Test', 'Test', {
        client_id: 'test-client',
        client_secret: 'test-secret',
      });
      const created = await serverConfigsDB.add('temp-name', config, userId);

      // Directly corrupt the encrypted secret in the database to simulate decryption failure
      await mutateStoredConfig(created.serverName, (stored) => ({
        ...stored,
        oauth: { ...stored.oauth, client_secret: 'invalid:corrupted:encrypted:value' },
      }));

      // Get should return config without the secret (graceful degradation)
      const retrieved = await serverConfigsDB.get(created.serverName, userId);

      expect(retrieved).toBeDefined();
      expect(retrieved?.title).toBe('Decryption Failure Test');
      expect(retrieved?.oauth?.client_id).toBe('test-client');
      // Secret should be removed due to decryption failure
      expect(retrieved?.oauth?.client_secret).toBeUndefined();
    });

    it('should handle getAll with mixed valid and corrupted secrets', async () => {
      // Create servers with valid secrets
      const config1 = createSSEConfig('Valid Secret Server', 'Test', {
        client_id: 'client-1',
        client_secret: 'valid-secret',
      });
      const config2 = createSSEConfig('Corrupted Secret Server', 'Test', {
        client_id: 'client-2',
        client_secret: 'will-be-corrupted',
      });
      const created1 = await serverConfigsDB.add('temp1', config1, userId);
      const created2 = await serverConfigsDB.add('temp2', config2, userId);

      // Corrupt the second server's secret
      await mutateStoredConfig(created2.serverName, (stored) => ({
        ...stored,
        oauth: { ...stored.oauth, client_secret: 'invalid:corrupted:data' },
      }));

      // GetAll should still return both servers
      const result = await serverConfigsDB.getAll(userId);

      expect(Object.keys(result)).toHaveLength(2);
      // First server should have decrypted secret
      expect(result[created1.serverName]?.oauth?.client_secret).toBe('valid-secret');
      // Second server should have secret removed due to decryption failure
      expect(result[created2.serverName]?.oauth?.client_id).toBe('client-2');
      expect(result[created2.serverName]?.oauth?.client_secret).toBeUndefined();
    });

    it('should return config without apiKey.key when decryption fails (graceful degradation)', async () => {
      const config: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'API Key Decryption Failure Test',
        apiKey: {
          source: 'admin',
          authorization_type: 'bearer',
          key: 'test-api-key',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config, userId);

      // Directly corrupt the encrypted key in the database to simulate decryption failure
      await mutateStoredConfig(created.serverName, (stored) => ({
        ...stored,
        apiKey: { ...stored.apiKey!, key: 'invalid:corrupted:encrypted:value' },
      }));

      // Get should return config without the key (graceful degradation)
      const retrieved = await serverConfigsDB.get(created.serverName, userId);

      expect(retrieved).toBeDefined();
      expect(retrieved?.title).toBe('API Key Decryption Failure Test');
      expect(retrieved?.apiKey?.source).toBe('admin');
      expect(retrieved?.apiKey?.authorization_type).toBe('bearer');
      // Key should be removed due to decryption failure
      expect(retrieved?.apiKey?.key).toBeUndefined();
    });
  });

  describe('DB layer returns decrypted secrets (redaction is at controller layer)', () => {
    it('should return decrypted apiKey.key to VIEW-only user via get()', async () => {
      const config: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'Secret API Key Server',
        apiKey: {
          source: 'admin',
          authorization_type: 'bearer',
          key: 'admin-secret-api-key',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config, userId);

      await grantUser(
        userId2,
        ResourceType.MCPSERVER,
        created.config.dbId!,
        AccessRoleIds.MCPSERVER_VIEWER,
      );

      const result = await serverConfigsDB.get(created.serverName, userId2);
      expect(result).toBeDefined();
      expect(result?.apiKey?.key).toBe('admin-secret-api-key');
    });

    it('should return decrypted oauth.client_secret to VIEW-only user via get()', async () => {
      const config = createSSEConfig('Secret OAuth Server', 'Test', {
        client_id: 'my-client-id',
        client_secret: 'admin-oauth-secret',
      });
      const created = await serverConfigsDB.add('temp-name', config, userId);

      await grantUser(
        userId2,
        ResourceType.MCPSERVER,
        created.config.dbId!,
        AccessRoleIds.MCPSERVER_VIEWER,
      );

      const result = await serverConfigsDB.get(created.serverName, userId2);
      expect(result).toBeDefined();
      expect(result?.oauth?.client_secret).toBe('admin-oauth-secret');
    });

    it('should return decrypted secrets to VIEW-only user via getAll()', async () => {
      const config: ParsedServerConfig = {
        type: 'sse',
        url: 'https://example.com/mcp',
        title: 'Shared Secret Server',
        apiKey: {
          source: 'admin',
          authorization_type: 'bearer',
          key: 'shared-api-key',
        },
        oauth: {
          client_id: 'shared-client',
          client_secret: 'shared-oauth-secret',
        },
      };
      const created = await serverConfigsDB.add('temp-name', config, userId);

      await grantUser(
        userId2,
        ResourceType.MCPSERVER,
        created.config.dbId!,
        AccessRoleIds.MCPSERVER_VIEWER,
      );

      const result = await serverConfigsDB.getAll(userId2);
      const serverConfig = result[created.serverName];
      expect(serverConfig).toBeDefined();
      expect(serverConfig?.apiKey?.key).toBe('shared-api-key');
      expect(serverConfig?.oauth?.client_secret).toBe('shared-oauth-secret');
    });
  });
});
