import mongoose from 'mongoose';
import { sql } from 'drizzle-orm';

import type { MCPOptions } from 'librechat-data-provider';
import type * as t from '~/types';
import type { TestDb } from '~/testing';

import { getDb, getInsertTenantId, newId, setDbForTests } from '~/db';
import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { tenantStorage } from '~/config/tenantContext';
import { createMCPServerMethods } from './mcpServer';
import { mcpServers } from '~/db/schema';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const TENANT = 'tenant-mcp-spec';

let testDb: TestDb;
const methods = createMCPServerMethods(mongoose);

const run = <T>(fn: () => Promise<T>): Promise<T> => tenantStorage.run({ tenantId: TENANT }, fn);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Inserts a server row directly with an explicit serverName (sets up collision scenarios). */
async function insertServer(server: {
  serverName: string;
  config: MCPOptions;
  author: string;
}): Promise<void> {
  await getDb().insert(mcpServers).values({
    id: newId(),
    serverName: server.serverName,
    config: server.config,
    author: server.author,
    tenantId: getInsertTenantId(),
  });
}

/** Returns all server rows whose serverName matches a POSIX regex. */
async function findServersMatching(pattern: string): Promise<Array<{ serverName: string }>> {
  return getDb()
    .select({ serverName: mcpServers.serverName })
    .from(mcpServers)
    .where(sql`${mcpServers.serverName} ~ ${pattern}`);
}

beforeAll(async () => {
  testDb = await createTestDb();
  setDbForTests(testDb.app);
});

afterAll(async () => {
  setDbForTests(undefined);
  await testDb.drop();
});

beforeEach(async () => {
  await truncateAllTables(testDb);
});

describe('MCPServer Methods', () => {
  const createSSEConfig = (title?: string, description?: string): MCPOptions => ({
    type: 'sse',
    url: 'https://example.com/mcp',
    ...(title && { title }),
    ...(description && { description }),
  });

  /** Two real author users; re-seeded each test since truncate wipes users. */
  let authorId: string;
  let authorId2: string;

  beforeEach(async () => {
    await run(async () => {
      authorId = await seedUser(getDb());
      authorId2 = await seedUser(getDb());
    });
  });

  describe('createMCPServer', () => {
    test('should create server with title and generate slug from title', async () => {
      await run(async () => {
        const config = createSSEConfig('My Test Server', 'A test server');
        const server = await methods.createMCPServer({ config, author: authorId });

        expect(server).toBeDefined();
        expect(server.serverName).toBe('my-test-server');
        expect(server.config.title).toBe('My Test Server');
        expect(server.config.description).toBe('A test server');
        expect(server.author.toString()).toBe(authorId.toString());
        expect(server.createdAt).toBeInstanceOf(Date);
        expect(server.updatedAt).toBeInstanceOf(Date);
      });
    });

    test('should create server without title and use nanoid', async () => {
      await run(async () => {
        const config: MCPOptions = { type: 'sse', url: 'https://example.com/mcp' };
        const server = await methods.createMCPServer({ config, author: authorId });

        expect(server).toBeDefined();
        expect(server.serverName).toMatch(/^mcp-[a-zA-Z0-9_-]{16}$/);
        expect(server.config.title).toBeUndefined();
      });
    });

    test('should handle title with special characters', async () => {
      await run(async () => {
        const config = createSSEConfig('My @#$% Server!!! 123');
        const server = await methods.createMCPServer({ config, author: authorId });
        expect(server.serverName).toBe('my-server-123');
      });
    });

    test('should handle title with only spaces and special chars', async () => {
      await run(async () => {
        const config = createSSEConfig('   @#$%   ');
        const server = await methods.createMCPServer({ config, author: authorId });
        expect(server.serverName).toBe('mcp-server');
      });
    });

    test('should handle title with multiple spaces', async () => {
      await run(async () => {
        const config = createSSEConfig('My    Multiple   Spaces   Server');
        const server = await methods.createMCPServer({ config, author: authorId });
        expect(server.serverName).toBe('my-multiple-spaces-server');
      });
    });

    test('should handle string author ID', async () => {
      await run(async () => {
        const config = createSSEConfig('String Author Test');
        const server = await methods.createMCPServer({ config, author: authorId.toString() });
        expect(server).toBeDefined();
        expect(server.author.toString()).toBe(authorId.toString());
      });
    });

    test('should create server with stdio config', async () => {
      await run(async () => {
        const config: MCPOptions = {
          type: 'stdio',
          command: 'node',
          args: ['server.js'],
          title: 'Stdio Server',
        };
        const server = await methods.createMCPServer({ config, author: authorId });
        expect(server.serverName).toBe('stdio-server');
        expect(server.config.type).toBe('stdio');
      });
    });
  });

  describe('findNextAvailableServerName', () => {
    test('should return base name when no duplicates exist', async () => {
      await run(async () => {
        await insertServer({
          serverName: 'other-server',
          config: createSSEConfig('Other Server'),
          author: authorId,
        });

        const config = createSSEConfig('Test Server');
        const server = await methods.createMCPServer({ config, author: authorId });
        expect(server.serverName).toBe('test-server');
      });
    });

    test('should append -2 when base name exists', async () => {
      await run(async () => {
        await methods.createMCPServer({ config: createSSEConfig('Test Server'), author: authorId });
        const server = await methods.createMCPServer({
          config: createSSEConfig('Test Server'),
          author: authorId,
        });
        expect(server.serverName).toBe('test-server-2');
      });
    });

    test('should append suffix when base name is reserved', async () => {
      await run(async () => {
        const server = await methods.createMCPServer({
          config: createSSEConfig('Test Server'),
          author: authorId,
          reservedServerNames: ['test-server'],
        });
        expect(server.serverName).toBe('test-server-2');
      });
    });

    test('should skip both DB and reserved names when finding next suffix', async () => {
      await run(async () => {
        await insertServer({
          serverName: 'test-server',
          config: createSSEConfig('Test Server'),
          author: authorId,
        });
        await insertServer({
          serverName: 'test-server-2',
          config: createSSEConfig('Test Server'),
          author: authorId,
        });

        const server = await methods.createMCPServer({
          config: createSSEConfig('Test Server'),
          author: authorId,
          reservedServerNames: ['test-server-3'],
        });
        expect(server.serverName).toBe('test-server-4');
      });
    });

    test('should find next available number in sequence', async () => {
      await run(async () => {
        await insertServer({
          serverName: 'test-server',
          config: createSSEConfig('Test Server'),
          author: authorId,
        });
        await insertServer({
          serverName: 'test-server-2',
          config: createSSEConfig('Test Server'),
          author: authorId,
        });
        await insertServer({
          serverName: 'test-server-3',
          config: createSSEConfig('Test Server'),
          author: authorId,
        });

        const server = await methods.createMCPServer({
          config: createSSEConfig('Test Server'),
          author: authorId,
        });
        expect(server.serverName).toBe('test-server-4');
      });
    });

    test('should handle gaps in sequence', async () => {
      await run(async () => {
        await insertServer({
          serverName: 'test-server',
          config: createSSEConfig('Test Server'),
          author: authorId,
        });
        await insertServer({
          serverName: 'test-server-2',
          config: createSSEConfig('Test Server'),
          author: authorId,
        });
        await insertServer({
          serverName: 'test-server-5',
          config: createSSEConfig('Test Server'),
          author: authorId,
        });

        const server = await methods.createMCPServer({
          config: createSSEConfig('Test Server'),
          author: authorId,
        });
        expect(server.serverName).toBe('test-server-6');
      });
    });

    test('should not match partial names', async () => {
      await run(async () => {
        await insertServer({
          serverName: 'test-server-extra',
          config: createSSEConfig('Test Server Extra'),
          author: authorId,
        });

        const server = await methods.createMCPServer({
          config: createSSEConfig('Test Server'),
          author: authorId,
        });
        expect(server.serverName).toBe('test-server');
      });
    });

    test('should handle special regex characters in base name', async () => {
      await run(async () => {
        await insertServer({
          serverName: 'test-server',
          config: createSSEConfig('Test Server'),
          author: authorId,
        });

        const server = await methods.createMCPServer({
          config: createSSEConfig('Test Server'),
          author: authorId2,
        });
        expect(server.serverName).toBe('test-server-2');
      });
    });
  });

  describe('findMCPServerByServerName', () => {
    test('should find server by serverName', async () => {
      await run(async () => {
        const created = await methods.createMCPServer({
          config: createSSEConfig('Find By Name Test'),
          author: authorId,
        });

        const found = await methods.findMCPServerByServerName(created.serverName);
        expect(found).toBeDefined();
        expect(found?.serverName).toBe('find-by-name-test');
        expect(found?.config.title).toBe('Find By Name Test');
      });
    });

    test('should return null when server not found', async () => {
      await run(async () => {
        const found = await methods.findMCPServerByServerName('non-existent-server');
        expect(found).toBeNull();
      });
    });

    test('should return lean document', async () => {
      await run(async () => {
        await methods.createMCPServer({ config: createSSEConfig('Lean Test'), author: authorId });
        const found = await methods.findMCPServerByServerName('lean-test');
        expect(found).toBeDefined();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect(typeof (found as any).save).toBe('undefined');
      });
    });
  });

  describe('findMCPServerByObjectId', () => {
    test('should find server by primary-key uuid', async () => {
      await run(async () => {
        const created = await methods.createMCPServer({
          config: createSSEConfig('Object Id Test'),
          author: authorId,
        });

        const found = await methods.findMCPServerByObjectId(created._id);
        expect(found).toBeDefined();
        expect(found?.serverName).toBe('object-id-test');
        expect(found?._id.toString()).toBe(created._id.toString());
      });
    });

    test('should find server by string id', async () => {
      await run(async () => {
        const created = await methods.createMCPServer({
          config: createSSEConfig('String Object Id Test'),
          author: authorId,
        });

        const found = await methods.findMCPServerByObjectId(created._id.toString());
        expect(found).toBeDefined();
        expect(found?.serverName).toBe('string-object-id-test');
      });
    });

    test('should return null when id not found', async () => {
      await run(async () => {
        const found = await methods.findMCPServerByObjectId(newId());
        expect(found).toBeNull();
      });
    });

    test('should throw for invalid id string', async () => {
      await run(async () => {
        await expect(methods.findMCPServerByObjectId('invalid-id')).rejects.toThrow();
      });
    });
  });

  describe('findMCPServersByAuthor', () => {
    test('should find all servers by author', async () => {
      await run(async () => {
        await methods.createMCPServer({
          config: createSSEConfig('Author Server 1'),
          author: authorId,
        });
        await methods.createMCPServer({
          config: createSSEConfig('Author Server 2'),
          author: authorId,
        });
        await methods.createMCPServer({
          config: createSSEConfig('Other Author Server'),
          author: authorId2,
        });

        const servers = await methods.findMCPServersByAuthor(authorId);
        expect(servers).toHaveLength(2);
        expect(servers.every((s) => s.author.toString() === authorId.toString())).toBe(true);
      });
    });

    test('should return empty array when author has no servers', async () => {
      await run(async () => {
        const servers = await methods.findMCPServersByAuthor(newId());
        expect(servers).toEqual([]);
      });
    });

    test('should sort by updatedAt descending', async () => {
      await run(async () => {
        const server1 = await methods.createMCPServer({
          config: createSSEConfig('First Created'),
          author: authorId,
        });

        await sleep(10);
        await methods.updateMCPServer(server1.serverName, {
          config: createSSEConfig('First Created', 'Updated'),
        });

        await sleep(10);
        await methods.createMCPServer({
          config: createSSEConfig('Second Created'),
          author: authorId,
        });

        const servers = await methods.findMCPServersByAuthor(authorId);
        expect(servers).toHaveLength(2);
        expect(servers[0].serverName).toBe('second-created');
      });
    });

    test('should handle string author ID', async () => {
      await run(async () => {
        await methods.createMCPServer({
          config: createSSEConfig('String Author Server'),
          author: authorId,
        });

        const servers = await methods.findMCPServersByAuthor(authorId.toString());
        expect(servers).toHaveLength(1);
      });
    });
  });

  describe('getListMCPServersByIds', () => {
    let server1: t.MCPServerDocument;
    let server2: t.MCPServerDocument;
    let server3: t.MCPServerDocument;

    const seedThree = async (): Promise<void> => {
      server1 = await methods.createMCPServer({
        config: createSSEConfig('Server One'),
        author: authorId,
      });
      server2 = await methods.createMCPServer({
        config: createSSEConfig('Server Two'),
        author: authorId,
      });
      server3 = await methods.createMCPServer({
        config: createSSEConfig('Server Three'),
        author: authorId,
      });
    };

    test('should return servers matching provided IDs', async () => {
      await run(async () => {
        await seedThree();
        const result = await methods.getListMCPServersByIds({ ids: [server1._id, server2._id] });
        expect(result.data).toHaveLength(2);
        expect(result.has_more).toBe(false);
        expect(result.after).toBeNull();
      });
    });

    test('should return empty data for empty IDs array', async () => {
      await run(async () => {
        const result = await methods.getListMCPServersByIds({ ids: [] });
        expect(result.data).toEqual([]);
        expect(result.has_more).toBe(false);
        expect(result.after).toBeNull();
      });
    });

    test('should handle pagination with limit', async () => {
      await run(async () => {
        await seedThree();
        const result = await methods.getListMCPServersByIds({
          ids: [server1._id, server2._id, server3._id],
          limit: 2,
        });
        expect(result.data).toHaveLength(2);
        expect(result.has_more).toBe(true);
        expect(result.after).not.toBeNull();
      });
    });

    test('should paginate using cursor', async () => {
      await run(async () => {
        await seedThree();
        const firstPage = await methods.getListMCPServersByIds({
          ids: [server1._id, server2._id, server3._id],
          limit: 2,
        });
        expect(firstPage.has_more).toBe(true);
        expect(firstPage.after).not.toBeNull();

        const secondPage = await methods.getListMCPServersByIds({
          ids: [server1._id, server2._id, server3._id],
          limit: 2,
          after: firstPage.after,
        });
        expect(secondPage.data).toHaveLength(1);
        expect(secondPage.has_more).toBe(false);
        expect(secondPage.after).toBeNull();

        const firstPageIds = firstPage.data.map((s) => s._id.toString());
        const secondPageIds = secondPage.data.map((s) => s._id.toString());
        const intersection = firstPageIds.filter((id) => secondPageIds.includes(id));
        expect(intersection).toHaveLength(0);
      });
    });

    test('should handle invalid cursor gracefully', async () => {
      await run(async () => {
        await seedThree();
        const result = await methods.getListMCPServersByIds({
          ids: [server1._id, server2._id],
          after: 'invalid-cursor',
        });
        expect(result.data).toHaveLength(2);
      });
    });

    test('should return all when limit is null', async () => {
      await run(async () => {
        await seedThree();
        const result = await methods.getListMCPServersByIds({
          ids: [server1._id, server2._id, server3._id],
          limit: null,
        });
        expect(result.data).toHaveLength(3);
        expect(result.has_more).toBe(false);
        expect(result.after).toBeNull();
      });
    });

    test('should apply additional filters via otherParams', async () => {
      await run(async () => {
        await seedThree();
        const serverWithDesc = await methods.createMCPServer({
          config: createSSEConfig('Filtered Server', 'Has description'),
          author: authorId,
        });

        const result = await methods.getListMCPServersByIds({
          ids: [server1._id, server2._id, serverWithDesc._id],
          otherParams: { 'config.description': 'Has description' },
        });
        expect(result.data).toHaveLength(1);
        expect(result.data[0].serverName).toBe('filtered-server');
      });
    });

    test('should normalize limit to valid range', async () => {
      await run(async () => {
        await seedThree();
        const resultLow = await methods.getListMCPServersByIds({
          ids: [server1._id, server2._id, server3._id],
          limit: 0,
        });
        expect(resultLow.data.length).toBeGreaterThanOrEqual(1);

        const resultHigh = await methods.getListMCPServersByIds({
          ids: [server1._id, server2._id, server3._id],
          limit: 200,
        });
        expect(resultHigh.data).toHaveLength(3);
      });
    });

    test('should sort by updatedAt descending, id ascending', async () => {
      await run(async () => {
        await seedThree();
        const result = await methods.getListMCPServersByIds({
          ids: [server1._id, server2._id, server3._id],
        });
        expect(result.data).toHaveLength(3);
        for (let i = 0; i < result.data.length - 1; i++) {
          const current = new Date(result.data[i].updatedAt!).getTime();
          const next = new Date(result.data[i + 1].updatedAt!).getTime();
          expect(current).toBeGreaterThanOrEqual(next);
        }
      });
    });
  });

  describe('updateMCPServer', () => {
    test('should update server config', async () => {
      await run(async () => {
        const created = await methods.createMCPServer({
          config: createSSEConfig('Update Test', 'Original description'),
          author: authorId,
        });

        const updated = await methods.updateMCPServer(created.serverName, {
          config: createSSEConfig('Update Test', 'Updated description'),
        });
        expect(updated).toBeDefined();
        expect(updated?.config.description).toBe('Updated description');
        expect(updated?.serverName).toBe('update-test');
      });
    });

    test('should return null when server not found', async () => {
      await run(async () => {
        const updated = await methods.updateMCPServer('non-existent', {
          config: createSSEConfig('Test'),
        });
        expect(updated).toBeNull();
      });
    });

    test('should return updated document (new: true)', async () => {
      await run(async () => {
        const created = await methods.createMCPServer({
          config: createSSEConfig('Return Test'),
          author: authorId,
        });

        const updated = await methods.updateMCPServer(created.serverName, {
          config: createSSEConfig('Return Test', 'New description'),
        });
        expect(updated?.config.description).toBe('New description');
      });
    });

    test('should update timestamps', async () => {
      await run(async () => {
        const created = await methods.createMCPServer({
          config: createSSEConfig('Timestamp Test'),
          author: authorId,
        });
        const originalUpdatedAt = created.updatedAt;

        await sleep(10);

        const updated = await methods.updateMCPServer(created.serverName, {
          config: createSSEConfig('Timestamp Test', 'Updated'),
        });
        expect(updated?.updatedAt).toBeDefined();
        expect(new Date(updated!.updatedAt!).getTime()).toBeGreaterThan(
          new Date(originalUpdatedAt!).getTime(),
        );
      });
    });

    test('should handle partial config updates', async () => {
      await run(async () => {
        const created = await methods.createMCPServer({
          config: {
            type: 'sse',
            url: 'https://example.com/mcp',
            title: 'Partial Update Test',
            description: 'Original',
          },
          author: authorId,
        });

        const updated = await methods.updateMCPServer(created.serverName, {
          config: {
            type: 'sse',
            url: 'https://example.com/mcp',
            title: 'Partial Update Test',
            description: 'New description',
            iconPath: '/icons/new-icon.png',
          },
        });
        expect(updated?.config.description).toBe('New description');
        expect(updated?.config.iconPath).toBe('/icons/new-icon.png');
      });
    });
  });

  describe('deleteMCPServer', () => {
    test('should delete existing server', async () => {
      await run(async () => {
        const created = await methods.createMCPServer({
          config: createSSEConfig('Delete Test'),
          author: authorId,
        });

        const deleted = await methods.deleteMCPServer(created.serverName);
        expect(deleted).toBeDefined();
        expect(deleted?.serverName).toBe('delete-test');

        const found = await methods.findMCPServerByServerName('delete-test');
        expect(found).toBeNull();
      });
    });

    test('should return null when server does not exist', async () => {
      await run(async () => {
        const deleted = await methods.deleteMCPServer('non-existent-server');
        expect(deleted).toBeNull();
      });
    });

    test('should return the deleted document', async () => {
      await run(async () => {
        const created = await methods.createMCPServer({
          config: createSSEConfig('Delete Return Test', 'Will be deleted'),
          author: authorId,
        });

        const deleted = await methods.deleteMCPServer(created.serverName);
        expect(deleted?.config.description).toBe('Will be deleted');
      });
    });
  });

  describe('deleteMCPServersByIds', () => {
    test('should delete servers by their ids and return the count', async () => {
      await run(async () => {
        const a = await methods.createMCPServer({
          config: createSSEConfig('Bulk Delete A'),
          author: authorId,
        });
        const b = await methods.createMCPServer({
          config: createSSEConfig('Bulk Delete B'),
          author: authorId,
        });
        const c = await methods.createMCPServer({
          config: createSSEConfig('Bulk Delete C'),
          author: authorId,
        });

        const removed = await methods.deleteMCPServersByIds([a._id, b._id]);
        expect(removed).toBe(2);

        expect(await methods.findMCPServerByServerName('bulk-delete-a')).toBeNull();
        expect(await methods.findMCPServerByServerName('bulk-delete-b')).toBeNull();
        expect(await methods.findMCPServerByServerName(c.serverName)).not.toBeNull();
      });
    });

    test('should return 0 for an empty id list', async () => {
      await run(async () => {
        expect(await methods.deleteMCPServersByIds([])).toBe(0);
      });
    });
  });

  describe('getListMCPServersByNames', () => {
    test('should return empty data for empty names array', async () => {
      await run(async () => {
        const result = await methods.getListMCPServersByNames({ names: [] });
        expect(result.data).toEqual([]);
      });
    });

    test('should find servers by serverName strings', async () => {
      await run(async () => {
        await methods.createMCPServer({
          config: createSSEConfig('Name Query One'),
          author: authorId,
        });
        await methods.createMCPServer({
          config: createSSEConfig('Name Query Two'),
          author: authorId,
        });
        await methods.createMCPServer({
          config: createSSEConfig('Name Query Three'),
          author: authorId,
        });

        const result = await methods.getListMCPServersByNames({
          names: ['name-query-one', 'name-query-two'],
        });
        expect(result.data).toHaveLength(2);
        const serverNames = result.data.map((s) => s.serverName);
        expect(serverNames).toContain('name-query-one');
        expect(serverNames).toContain('name-query-two');
        expect(serverNames).not.toContain('name-query-three');
      });
    });

    test('should handle non-existent names gracefully', async () => {
      await run(async () => {
        await methods.createMCPServer({
          config: createSSEConfig('Existing Server'),
          author: authorId,
        });

        const result = await methods.getListMCPServersByNames({
          names: ['existing-server', 'non-existent-1', 'non-existent-2'],
        });
        expect(result.data).toHaveLength(1);
        expect(result.data[0].serverName).toBe('existing-server');
      });
    });

    test('should return all matching servers for multiple names', async () => {
      await run(async () => {
        const s1 = await methods.createMCPServer({
          config: createSSEConfig('Multi Name 1'),
          author: authorId,
        });
        const s2 = await methods.createMCPServer({
          config: createSSEConfig('Multi Name 2'),
          author: authorId,
        });
        const s3 = await methods.createMCPServer({
          config: createSSEConfig('Multi Name 3'),
          author: authorId,
        });

        const result = await methods.getListMCPServersByNames({
          names: [s1.serverName, s2.serverName, s3.serverName],
        });
        expect(result.data).toHaveLength(3);
      });
    });

    test('should handle duplicate names in input', async () => {
      await run(async () => {
        await methods.createMCPServer({
          config: createSSEConfig('Duplicate Test'),
          author: authorId,
        });

        const result = await methods.getListMCPServersByNames({
          names: ['duplicate-test', 'duplicate-test', 'duplicate-test'],
        });
        expect(result.data).toHaveLength(1);
      });
    });
  });

  describe('Edge Cases', () => {
    test('should handle concurrent creation with retry logic for race conditions', async () => {
      await run(async () => {
        const promises = Array.from({ length: 5 }, () =>
          methods.createMCPServer({ config: createSSEConfig('Concurrent Test'), author: authorId }),
        );

        const results = await Promise.allSettled(promises);
        const successes = results.filter(
          (r): r is PromiseFulfilledResult<t.MCPServerDocument> => r.status === 'fulfilled',
        );
        const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

        expect(successes.length).toBe(5);
        expect(failures.length).toBe(0);

        const serverNames = successes.map((s) => s.value.serverName);
        const uniqueNames = new Set(serverNames);
        expect(uniqueNames.size).toBe(5);

        const dbServers = await findServersMatching('^concurrent-test');
        expect(dbServers.length).toBe(5);
      });
    });

    test('should handle sequential creation with same title - no race condition', async () => {
      await run(async () => {
        const results: t.MCPServerDocument[] = [];
        for (let i = 0; i < 5; i++) {
          const server = await methods.createMCPServer({
            config: createSSEConfig('Sequential Test'),
            author: authorId,
          });
          results.push(server);
        }

        const serverNames = results.map((r) => r.serverName);
        const uniqueNames = new Set(serverNames);
        expect(uniqueNames.size).toBe(5);
        expect(serverNames).toContain('sequential-test');
        expect(serverNames).toContain('sequential-test-2');
        expect(serverNames).toContain('sequential-test-3');
        expect(serverNames).toContain('sequential-test-4');
        expect(serverNames).toContain('sequential-test-5');
      });
    });

    test('should handle very long titles', async () => {
      await run(async () => {
        const longTitle = 'A'.repeat(200) + ' Server';
        const config = createSSEConfig(longTitle);
        const server = await methods.createMCPServer({ config, author: authorId });
        expect(server).toBeDefined();
        expect(server.serverName).toBe('a'.repeat(200) + '-server');
      });
    });

    test('should handle unicode in title', async () => {
      await run(async () => {
        const config = createSSEConfig('Serveur Français 日本語');
        const server = await methods.createMCPServer({ config, author: authorId });
        expect(server.serverName).toBe('serveur-franais');
      });
    });

    test('should handle empty string title', async () => {
      await run(async () => {
        const config: MCPOptions = { type: 'sse', url: 'https://example.com/mcp', title: '' };
        const server = await methods.createMCPServer({ config, author: authorId });
        expect(server.serverName).toMatch(/^mcp-[a-zA-Z0-9_-]{16}$/);
      });
    });

    test('should handle whitespace-only title', async () => {
      await run(async () => {
        const config = createSSEConfig('   ');
        const server = await methods.createMCPServer({ config, author: authorId });
        expect(server.serverName).toBe('mcp-server');
      });
    });
  });
});
