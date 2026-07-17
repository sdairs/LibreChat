import mongoose from 'mongoose';
import { and, eq } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import {
  ResourceType,
  PrincipalType,
  PrincipalModel,
  PermissionBits,
  EToolResources,
  Constants,
  actionDelimiter,
} from 'librechat-data-provider';

import type { TestDb } from '~/testing';
import type { IAgent } from '..';
import type { AgentMethods } from './agent';

import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { getInsertTenantId, newId, setDbForTests } from '~/db';
import { createAclEntryMethods } from './aclEntry';
import { createAgentMethods } from './agent';
import { filterExistingSkillIds } from './skill';
import { aclEntries, users } from '~/db/schema';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

/** `skill` is ported by a concurrent agent; the agent DAL only calls `filterExistingSkillIds`, so we
 *  stub it against a test-controlled catalog and assert the pruning behaviour that consumes it. */
jest.mock('./skill', () => ({
  filterExistingSkillIds: jest.fn(),
}));

const filterSkillsMock = filterExistingSkillIds as jest.Mock;
/** Ids treated as existing skills by the `filterExistingSkillIds` stub. */
const existingSkillIds = new Set<string>();

/** Version snapshot stored in `IAgent.versions[]`; adds the runtime-only version/updatedBy fields. */
type VersionEntry = Omit<IAgent, 'versions'> & {
  __v?: number;
  versions?: unknown;
  version?: number;
  updatedBy?: string;
};

let t: TestDb;
let methods: AgentMethods;

let createAgent: AgentMethods['createAgent'];
let getAgent: AgentMethods['getAgent'];
let getAgents: AgentMethods['getAgents'];
let getAgentVersions: AgentMethods['getAgentVersions'];
let getAgentWithVersionCount: AgentMethods['getAgentWithVersionCount'];
let updateAgent: AgentMethods['updateAgent'];
let deleteAgent: AgentMethods['deleteAgent'];
let deleteUserAgents: AgentMethods['deleteUserAgents'];
let revertAgentVersion: AgentMethods['revertAgentVersion'];
let addAgentResourceFile: AgentMethods['addAgentResourceFile'];
let removeAgentResourceFiles: AgentMethods['removeAgentResourceFiles'];
let removeAgentResourceFilesFromAllAgents: AgentMethods['removeAgentResourceFilesFromAllAgents'];
let removeAgentFromUserFavorites: AgentMethods['removeAgentFromUserFavorites'];
let getListAgentsByAccess: AgentMethods['getListAgentsByAccess'];
let countPromotedAgents: AgentMethods['countPromotedAgents'];
let hasAgentWithMCPServerName: AgentMethods['hasAgentWithMCPServerName'];
let getMCPServerNamesByAgentIds: AgentMethods['getMCPServerNamesByAgentIds'];
let generateActionMetadataHash: AgentMethods['generateActionMetadataHash'];

const getActions = jest.fn().mockResolvedValue([]);

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);

  const removeAllPermissions = async ({
    resourceType,
    resourceId,
  }: {
    resourceType: string;
    resourceId: unknown;
  }): Promise<void> => {
    await t.db
      .delete(aclEntries)
      .where(
        and(
          eq(aclEntries.resourceType, resourceType),
          eq(aclEntries.resourceId, String(resourceId)),
        ),
      );
  };

  const { getSoleOwnedResourceIds } = createAclEntryMethods(mongoose);

  methods = createAgentMethods(mongoose, {
    removeAllPermissions,
    getActions,
    getSoleOwnedResourceIds,
  });
  ({
    createAgent,
    getAgent,
    getAgents,
    getAgentVersions,
    getAgentWithVersionCount,
    updateAgent,
    deleteAgent,
    deleteUserAgents,
    revertAgentVersion,
    addAgentResourceFile,
    removeAgentResourceFiles,
    removeAgentResourceFilesFromAllAgents,
    removeAgentFromUserFavorites,
    getListAgentsByAccess,
    countPromotedAgents,
    hasAgentWithMCPServerName,
    getMCPServerNamesByAgentIds,
    generateActionMetadataHash,
  } = methods);
}, 60000);

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
  existingSkillIds.clear();
  filterSkillsMock.mockImplementation(async (_m: unknown, ids: string[]) =>
    ids.filter((id) => existingSkillIds.has(id)),
  );
  getActions.mockResolvedValue([]);
});

/** Seeds a real `users` row (agents.author FK) and returns its uuid. */
async function seedAuthor(overrides: Partial<typeof users.$inferInsert> = {}): Promise<string> {
  return seedUser(t.db, overrides);
}

/** Registers a uuid as an existing skill for the `filterExistingSkillIds` stub. */
function seedSkill(): string {
  const id = newId();
  existingSkillIds.add(id);
  return id;
}

/** Inserts an ACL grant row directly (bypassing the DAL) for delete/sole-owner fixtures. */
async function insertAcl(overrides: {
  principalId: string;
  resourceId: string;
  permBits: number;
  resourceType?: string;
  grantedBy?: string;
}): Promise<void> {
  await t.db.insert(aclEntries).values({
    id: newId(),
    principalType: PrincipalType.USER,
    principalModel: PrincipalModel.USER,
    principalId: overrides.principalId,
    resourceType: overrides.resourceType ?? ResourceType.AGENT,
    resourceId: overrides.resourceId,
    permBits: overrides.permBits,
    grantedBy: overrides.grantedBy,
    tenantId: getInsertTenantId(),
  });
}

/** Reads a user's `favorites` jsonb array. */
async function getFavorites(userId: string): Promise<Array<Record<string, unknown>>> {
  const rows = await t.db
    .select({ favorites: users.favorites })
    .from(users)
    .where(eq(users.id, userId));
  return (rows[0]?.favorites ?? []) as Array<Record<string, unknown>>;
}

/** Counts ACL entries for a resource (optionally by principal). */
async function countAcl(resourceId: string, principalId?: string): Promise<number> {
  const conds = [
    eq(aclEntries.resourceType, ResourceType.AGENT),
    eq(aclEntries.resourceId, resourceId),
  ];
  if (principalId) {
    conds.push(eq(aclEntries.principalId, principalId));
  }
  const rows = await t.db
    .select({ id: aclEntries.id })
    .from(aclEntries)
    .where(and(...conds));
  return rows.length;
}

async function createBasicAgent(overrides: Record<string, unknown> = {}): Promise<IAgent> {
  const author = (overrides.author as string) ?? (await seedAuthor());
  return createAgent({
    id: `agent_${uuidv4()}`,
    name: 'Test Agent',
    provider: 'test',
    model: 'test-model',
    ...overrides,
    author,
  });
}

function createFileOperations(
  agentId: string,
  fileIds: string[],
  operation = 'add',
): Promise<IAgent>[] {
  return fileIds.map((fileId) =>
    operation === 'add'
      ? addAgentResourceFile({
          agent_id: agentId,
          tool_resource: EToolResources.execute_code,
          file_id: fileId,
        })
      : removeAgentResourceFiles({
          agent_id: agentId,
          files: [{ tool_resource: EToolResources.execute_code, file_id: fileId }],
        }),
  );
}

function generateVersionTestCases() {
  return [
    {
      name: 'simple field update',
      initial: { name: 'Test Agent', description: 'Initial description' },
      update: { name: 'Updated Name' },
      duplicate: { name: 'Updated Name' },
    },
    {
      name: 'object field update',
      initial: { model_parameters: { temperature: 0.7 } },
      update: { model_parameters: { temperature: 0.8 } },
      duplicate: { model_parameters: { temperature: 0.8 } },
    },
    {
      name: 'array field update',
      initial: { tools: ['tool1', 'tool2'] },
      update: { tools: ['tool2', 'tool3'] },
      duplicate: { tools: ['tool2', 'tool3'] },
    },
  ];
}

describe('Agent Methods', () => {
  describe('Agent Resource File Operations', () => {
    test('should add tool_resource to tools if missing', async () => {
      const agent = await createBasicAgent();
      const updatedAgent = await addAgentResourceFile({
        agent_id: agent.id,
        tool_resource: 'file_search',
        file_id: uuidv4(),
      });

      expect(updatedAgent!.tools).toContain('file_search');
      expect(Array.isArray(updatedAgent!.tools)).toBe(true);
      expect(updatedAgent!.tools?.filter((tool) => tool === 'file_search').length ?? 0).toBe(1);
    });

    test('should not duplicate tool_resource in tools if already present', async () => {
      const agent = await createBasicAgent();
      await addAgentResourceFile({
        agent_id: agent.id,
        tool_resource: 'file_search',
        file_id: uuidv4(),
      });
      const updatedAgent = await addAgentResourceFile({
        agent_id: agent.id,
        tool_resource: 'file_search',
        file_id: uuidv4(),
      });

      expect(updatedAgent!.tools?.filter((tool) => tool === 'file_search').length ?? 0).toBe(1);
    });

    test('should handle concurrent file additions', async () => {
      const agent = await createBasicAgent();
      const fileIds = Array.from({ length: 10 }, () => uuidv4());

      await Promise.all(createFileOperations(agent.id, fileIds, 'add'));

      const updated = await getAgent({ id: agent.id });
      const stored = updated?.tool_resources?.[EToolResources.execute_code]?.file_ids;
      expect(stored).toBeDefined();
      expect(stored).toHaveLength(10);
      expect(new Set(stored).size).toBe(10);
    });

    test('should handle concurrent additions and removals', async () => {
      const agent = await createBasicAgent();
      const initialFileIds = Array.from({ length: 5 }, () => uuidv4());
      await Promise.all(createFileOperations(agent.id, initialFileIds, 'add'));

      const newFileIds = Array.from({ length: 5 }, () => uuidv4());
      await Promise.all([
        ...newFileIds.map((fileId) =>
          addAgentResourceFile({
            agent_id: agent.id,
            tool_resource: EToolResources.execute_code,
            file_id: fileId,
          }),
        ),
        ...initialFileIds.map((fileId) =>
          removeAgentResourceFiles({
            agent_id: agent.id,
            files: [{ tool_resource: EToolResources.execute_code, file_id: fileId }],
          }),
        ),
      ]);

      const updated = await getAgent({ id: agent.id });
      expect(updated?.tool_resources?.[EToolResources.execute_code]?.file_ids).toHaveLength(5);
    });

    test('should initialize array when adding to non-existent tool resource', async () => {
      const agent = await createBasicAgent();
      const fileId = uuidv4();

      const updated = await addAgentResourceFile({
        agent_id: agent.id,
        tool_resource: EToolResources.context,
        file_id: fileId,
      });

      expect(updated?.tool_resources?.[EToolResources.context]?.file_ids).toEqual([fileId]);
    });

    test('should handle multiple tool resources concurrently', async () => {
      const agent = await createBasicAgent();
      const toolResources = [
        EToolResources.file_search,
        EToolResources.execute_code,
        EToolResources.image_edit,
      ] as const;
      const operations: Promise<IAgent>[] = [];
      toolResources.forEach((tool) => {
        Array.from({ length: 5 }, () => uuidv4()).forEach((fileId) => {
          operations.push(
            addAgentResourceFile({ agent_id: agent.id, tool_resource: tool, file_id: fileId }),
          );
        });
      });

      await Promise.all(operations);

      const updated = await getAgent({ id: agent.id });
      toolResources.forEach((tool) => {
        expect(updated!.tool_resources![tool]!.file_ids).toHaveLength(5);
      });
    });

    test.each([
      { name: 'duplicate additions', operation: 'add', expectedLength: 1, expectedContains: true },
      {
        name: 'duplicate removals',
        operation: 'remove',
        expectedLength: 0,
        expectedContains: false,
        setupFile: true,
      },
    ])(
      'should handle concurrent $name',
      async ({ operation, expectedLength, expectedContains, setupFile }) => {
        const agent = await createBasicAgent();
        const fileId = uuidv4();
        if (setupFile) {
          await addAgentResourceFile({
            agent_id: agent.id,
            tool_resource: EToolResources.execute_code,
            file_id: fileId,
          });
        }

        await Promise.all(
          Array.from({ length: 5 }).map(() =>
            operation === 'add'
              ? addAgentResourceFile({
                  agent_id: agent.id,
                  tool_resource: EToolResources.execute_code,
                  file_id: fileId,
                })
              : removeAgentResourceFiles({
                  agent_id: agent.id,
                  files: [{ tool_resource: EToolResources.execute_code, file_id: fileId }],
                }),
          ),
        );

        const updated = await getAgent({ id: agent.id });
        const fileIds = updated?.tool_resources?.[EToolResources.execute_code]?.file_ids ?? [];
        expect(fileIds).toHaveLength(expectedLength);
        if (expectedContains) {
          expect(fileIds[0]).toBe(fileId);
        } else {
          expect(fileIds).not.toContain(fileId);
        }
      },
    );

    test('should handle concurrent removals of different files', async () => {
      const agent = await createBasicAgent();
      const fileIds = Array.from({ length: 10 }, () => uuidv4());
      await Promise.all(
        fileIds.map((fileId) =>
          addAgentResourceFile({
            agent_id: agent.id,
            tool_resource: EToolResources.execute_code,
            file_id: fileId,
          }),
        ),
      );

      await Promise.all(
        fileIds.map((fileId) =>
          removeAgentResourceFiles({
            agent_id: agent.id,
            files: [{ tool_resource: EToolResources.execute_code, file_id: fileId }],
          }),
        ),
      );

      const updated = await getAgent({ id: agent.id });
      expect(updated?.tool_resources?.[EToolResources.execute_code]?.file_ids ?? []).toHaveLength(
        0,
      );
    });

    describe('Edge Cases', () => {
      test('addAgentResourceFile resolves with empty file_id', async () => {
        const agent = await createBasicAgent();
        await expect(
          addAgentResourceFile({ agent_id: agent.id, tool_resource: 'file_search', file_id: '' }),
        ).resolves.toBeDefined();
      });

      test('addAgentResourceFile rejects for a non-existent agent', async () => {
        await expect(
          addAgentResourceFile({
            agent_id: `agent_${uuidv4()}`,
            tool_resource: 'file_search',
            file_id: 'file123',
          }),
        ).rejects.toThrow('Agent not found for adding resource file');
      });

      test('removeAgentResourceFiles resolves with an empty files array', async () => {
        const agent = await createBasicAgent();
        const result = await removeAgentResourceFiles({ agent_id: agent.id, files: [] });
        expect(result.id).toBe(agent.id);
      });

      test('removeAgentResourceFiles resolves for a non-existent tool_resource', async () => {
        const agent = await createBasicAgent();
        const result = await removeAgentResourceFiles({
          agent_id: agent.id,
          files: [{ tool_resource: 'non_existent_tool', file_id: 'file123' }],
        });
        expect(result.id).toBe(agent.id);
      });

      test('removeAgentResourceFiles rejects for a non-existent agent', async () => {
        await expect(
          removeAgentResourceFiles({
            agent_id: `agent_${uuidv4()}`,
            files: [{ tool_resource: 'file_search', file_id: 'file123' }],
          }),
        ).rejects.toThrow('Agent not found for removing resource files');
      });

      test('removeAgentResourceFiles rejects when the agent is deleted before the call', async () => {
        const agent = await createBasicAgent({
          tool_resources: { file_search: { file_ids: ['file1', 'file2'] } },
        });
        await deleteAgent({ id: agent.id });

        await expect(
          removeAgentResourceFiles({
            agent_id: agent.id,
            files: [{ tool_resource: 'file_search', file_id: 'file1' }],
          }),
        ).rejects.toThrow('Agent not found for removing resource files');
      });
    });
  });

  describe('Agent CRUD Operations', () => {
    test('should create and get an agent', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();

      const newAgent = await createAgent({
        id: agentId,
        name: 'Test Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        description: 'Test description',
      });

      expect(newAgent.id).toBe(agentId);
      expect(newAgent.name).toBe('Test Agent');

      const retrieved = await getAgent({ id: agentId });
      expect(retrieved!.id).toBe(agentId);
      expect(retrieved!.name).toBe('Test Agent');
      expect(retrieved!.description).toBe('Test description');
    });

    test('should derive mcpServerNames only from MCP tools on create', async () => {
      const authorId = await seedAuthor();
      const actionTool = `sync${Constants.mcp_delimiter}state${actionDelimiter}api---example---com`;
      const mcpTool = `search${Constants.mcp_delimiter}authorizedServer`;

      const newAgent = await createAgent({
        id: `agent_${uuidv4()}`,
        name: 'MCP Names Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        tools: [actionTool, mcpTool],
      });

      expect(newAgent.mcpServerNames).toEqual(['authorizedServer']);
    });

    test('should derive mcpServerNames only from MCP tools on update', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      const actionTool = `sync${Constants.mcp_delimiter}state${actionDelimiter}api---example---com`;
      const mcpTool = `search${Constants.mcp_delimiter}authorizedServer`;

      await createAgent({
        id: agentId,
        name: 'MCP Names Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        tools: [],
      });

      const updated = await updateAgent({ id: agentId }, { tools: [actionTool, mcpTool] });
      expect(updated!.mcpServerNames).toEqual(['authorizedServer']);
    });

    test('should prune nonexistent skill ids from the allowlist on create', async () => {
      const authorId = await seedAuthor();
      const realSkill = seedSkill();
      const danglingId = newId();

      const newAgent = await createAgent({
        id: `agent_${uuidv4()}`,
        name: 'Skill Prune Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        skills: [realSkill, danglingId],
        skills_enabled: true,
      });

      expect(newAgent.skills).toEqual([realSkill]);
    });

    test('should prune nonexistent skill ids from the allowlist on update', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      const realSkill = seedSkill();
      const danglingId = newId();

      await createAgent({
        id: agentId,
        name: 'Skill Prune Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
      });

      const updated = await updateAgent(
        { id: agentId },
        { skills: [danglingId, realSkill], skills_enabled: true },
      );

      expect(updated!.skills).toEqual([realSkill]);
      expect(updated!.skills_enabled).toBe(true);
    });

    test('should fail closed when pruning empties the allowlist on update', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      const danglingId = newId();

      await createAgent({
        id: agentId,
        name: 'Skill Heal Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
      });

      const updated = await updateAgent(
        { id: agentId },
        { skills: [danglingId], skills_enabled: true },
      );

      expect(updated!.skills).toEqual([]);
      expect(updated!.skills_enabled).toBe(false);
    });

    test('should keep full-catalog semantics for an explicit empty allowlist on update', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();

      await createAgent({
        id: agentId,
        name: 'Explicit Empty Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
      });

      const updated = await updateAgent({ id: agentId }, { skills: [], skills_enabled: true });
      expect(updated!.skills).toEqual([]);
      expect(updated!.skills_enabled).toBe(true);
    });

    test('should delete an agent', async () => {
      const agent = await createBasicAgent({ name: 'Agent To Delete' });
      expect(await getAgent({ id: agent.id })).not.toBeNull();
      await deleteAgent({ id: agent.id });
      expect(await getAgent({ id: agent.id })).toBeNull();
    });

    test('should remove ACL entries when deleting an agent', async () => {
      const authorId = await seedAuthor();
      const agent = await createBasicAgent({ name: 'Agent With Permissions', author: authorId });
      await insertAcl({
        principalId: authorId,
        resourceId: agent._id.toString(),
        permBits: 15,
        grantedBy: authorId,
      });

      expect(await countAcl(agent._id.toString())).toBe(1);
      await deleteAgent({ id: agent.id });
      expect(await getAgent({ id: agent.id })).toBeNull();
      expect(await countAcl(agent._id.toString())).toBe(0);
    });

    test('should remove handoff edges referencing deleted agent from other agents', async () => {
      const authorId = await seedAuthor();
      const targetAgentId = `agent_${uuidv4()}`;
      const sourceAgentId = `agent_${uuidv4()}`;

      await createAgent({
        id: targetAgentId,
        name: 'Target Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
      });
      await createAgent({
        id: sourceAgentId,
        name: 'Source Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        edges: [{ from: sourceAgentId, to: targetAgentId, edgeType: 'handoff' }],
      });

      const sourceBefore = await getAgent({ id: sourceAgentId });
      expect(sourceBefore!.edges).toHaveLength(1);
      expect(sourceBefore!.edges![0].to).toBe(targetAgentId);

      await deleteAgent({ id: targetAgentId });

      const sourceAfter = await getAgent({ id: sourceAgentId });
      expect(sourceAfter!.edges).toHaveLength(0);
    });

    test('should remove agent from user favorites when agent is deleted', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Agent To Delete',
        provider: 'test',
        model: 'test-model',
        author: authorId,
      });
      const userId = await seedAuthor({
        favorites: [{ agentId }, { model: 'gpt-4', endpoint: 'openAI' }],
      });

      await deleteAgent({ id: agentId });

      const favorites = await getFavorites(userId);
      expect(favorites).toHaveLength(1);
      expect(favorites.some((f) => f.agentId === agentId)).toBe(false);
      expect(favorites.some((f) => f.model === 'gpt-4')).toBe(true);
    });

    test('should remove agent from multiple users favorites when agent is deleted', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Agent To Delete',
        provider: 'test',
        model: 'test-model',
        author: authorId,
      });
      const user1 = await seedAuthor({ favorites: [{ agentId }] });
      const user2 = await seedAuthor({
        favorites: [{ agentId }, { agentId: `agent_${uuidv4()}` }],
      });

      await deleteAgent({ id: agentId });

      expect(await getFavorites(user1)).toHaveLength(0);
      const user2Fav = await getFavorites(user2);
      expect(user2Fav).toHaveLength(1);
      expect(user2Fav.some((f) => f.agentId === agentId)).toBe(false);
    });

    test('should preserve other agents in database when one agent is deleted', async () => {
      const authorId = await seedAuthor();
      const del = await createBasicAgent({ name: 'Agent To Delete', author: authorId });
      const keep1 = await createBasicAgent({ name: 'Agent To Keep 1', author: authorId });
      const keep2 = await createBasicAgent({ name: 'Agent To Keep 2', author: authorId });

      await deleteAgent({ id: del.id });

      expect(await getAgent({ id: del.id })).toBeNull();
      expect((await getAgent({ id: keep1.id }))!.name).toBe('Agent To Keep 1');
      expect((await getAgent({ id: keep2.id }))!.name).toBe('Agent To Keep 2');
    });

    test('should preserve other agents in user favorites when one agent is deleted', async () => {
      const authorId = await seedAuthor();
      const del = await createBasicAgent({ author: authorId });
      const keep1 = await createBasicAgent({ author: authorId });
      const keep2 = await createBasicAgent({ author: authorId });
      const userId = await seedAuthor({
        favorites: [{ agentId: del.id }, { agentId: keep1.id }, { agentId: keep2.id }],
      });

      await deleteAgent({ id: del.id });

      const favorites = await getFavorites(userId);
      expect(favorites).toHaveLength(2);
      expect(favorites.some((f) => f.agentId === del.id)).toBe(false);
      expect(favorites.some((f) => f.agentId === keep1.id)).toBe(true);
      expect(favorites.some((f) => f.agentId === keep2.id)).toBe(true);
    });

    test('should not affect users who do not have deleted agent in favorites', async () => {
      const authorId = await seedAuthor();
      const del = await createBasicAgent({ author: authorId });
      const other = await createBasicAgent({ author: authorId });
      const withAgent = await seedAuthor({
        favorites: [{ agentId: del.id }, { model: 'gpt-4', endpoint: 'openAI' }],
      });
      const withoutAgent = await seedAuthor({
        favorites: [{ agentId: other.id }, { model: 'claude-3', endpoint: 'anthropic' }],
      });

      await deleteAgent({ id: del.id });

      const withAgentFav = await getFavorites(withAgent);
      expect(withAgentFav).toHaveLength(1);
      expect(withAgentFav.some((f) => f.agentId === del.id)).toBe(false);
      expect(withAgentFav.some((f) => f.model === 'gpt-4')).toBe(true);

      const withoutAgentFav = await getFavorites(withoutAgent);
      expect(withoutAgentFav).toHaveLength(2);
    });

    test('should remove all user agents from favorites when deleteUserAgents is called', async () => {
      const authorId = await seedAuthor();
      const otherAuthorId = await seedAuthor();
      const agent1 = await createBasicAgent({ name: 'Author Agent 1', author: authorId });
      const agent2 = await createBasicAgent({ name: 'Author Agent 2', author: authorId });
      const otherAgent = await createBasicAgent({
        name: 'Other Author Agent',
        author: otherAuthorId,
      });

      const ownerBits =
        PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE;
      await insertAcl({
        principalId: authorId,
        resourceId: agent1._id.toString(),
        permBits: ownerBits,
      });
      await insertAcl({
        principalId: authorId,
        resourceId: agent2._id.toString(),
        permBits: ownerBits,
      });

      const userId = await seedAuthor({
        favorites: [
          { agentId: agent1.id },
          { agentId: agent2.id },
          { agentId: otherAgent.id },
          { model: 'gpt-4', endpoint: 'openAI' },
        ],
      });

      await deleteUserAgents(authorId);

      expect(await getAgent({ id: agent1.id })).toBeNull();
      expect(await getAgent({ id: agent2.id })).toBeNull();
      expect(await getAgent({ id: otherAgent.id })).not.toBeNull();

      const favorites = await getFavorites(userId);
      expect(favorites).toHaveLength(2);
      expect(favorites.some((f) => f.agentId === agent1.id)).toBe(false);
      expect(favorites.some((f) => f.agentId === agent2.id)).toBe(false);
      expect(favorites.some((f) => f.agentId === otherAgent.id)).toBe(true);
      expect(favorites.some((f) => f.model === 'gpt-4')).toBe(true);
    });

    test('should handle deleteUserAgents when agents are in multiple users favorites', async () => {
      const authorId = await seedAuthor();
      const agent1 = await createBasicAgent({ author: authorId });
      const agent2 = await createBasicAgent({ author: authorId });
      const unrelatedId = `agent_${uuidv4()}`;

      const ownerBits =
        PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE;
      await insertAcl({
        principalId: authorId,
        resourceId: agent1._id.toString(),
        permBits: ownerBits,
      });
      await insertAcl({
        principalId: authorId,
        resourceId: agent2._id.toString(),
        permBits: ownerBits,
      });

      const user1 = await seedAuthor({
        favorites: [{ agentId: agent1.id }, { agentId: agent2.id }],
      });
      const user2 = await seedAuthor({
        favorites: [{ agentId: agent1.id }, { model: 'claude-3', endpoint: 'anthropic' }],
      });
      const user3 = await seedAuthor({
        favorites: [{ agentId: unrelatedId }, { model: 'gpt-4', endpoint: 'openAI' }],
      });

      await deleteUserAgents(authorId);

      expect(await getFavorites(user1)).toHaveLength(0);
      const user2Fav = await getFavorites(user2);
      expect(user2Fav).toHaveLength(1);
      expect(user2Fav.some((f) => f.model === 'claude-3')).toBe(true);
      expect(await getFavorites(user3)).toHaveLength(2);
    });

    test('should handle deleteUserAgents when user has no agents', async () => {
      const authorWithNoAgents = await seedAuthor();
      const otherAuthorId = await seedAuthor();
      const existing = await createBasicAgent({ name: 'Existing Agent', author: otherAuthorId });
      const ownerBits =
        PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE;
      await insertAcl({
        principalId: otherAuthorId,
        resourceId: existing._id.toString(),
        permBits: ownerBits,
      });

      await deleteUserAgents(authorWithNoAgents);

      expect(await getAgent({ id: existing.id })).not.toBeNull();
    });

    test('should handle deleteUserAgents when agents are not in any favorites', async () => {
      const authorId = await seedAuthor();
      const agent1 = await createBasicAgent({ author: authorId });
      const agent2 = await createBasicAgent({ author: authorId });
      const ownerBits =
        PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE;
      await insertAcl({
        principalId: authorId,
        resourceId: agent1._id.toString(),
        permBits: ownerBits,
      });
      await insertAcl({
        principalId: authorId,
        resourceId: agent2._id.toString(),
        permBits: ownerBits,
      });

      await deleteUserAgents(authorId);

      expect(await getAgent({ id: agent1.id })).toBeNull();
      expect(await getAgent({ id: agent2.id })).toBeNull();
    });

    test('should preserve multi-owned agents when deleteUserAgents is called', async () => {
      const deletingUserId = await seedAuthor();
      const otherOwnerId = await seedAuthor();
      const soleAgent = await createBasicAgent({
        name: 'Sole Owned Agent',
        author: deletingUserId,
      });
      const multiAgent = await createBasicAgent({
        name: 'Multi Owned Agent',
        author: deletingUserId,
      });

      const bits = PermissionBits.DELETE | PermissionBits.VIEW | PermissionBits.EDIT;
      await insertAcl({
        principalId: deletingUserId,
        resourceId: soleAgent._id.toString(),
        permBits: bits,
      });
      await insertAcl({
        principalId: deletingUserId,
        resourceId: multiAgent._id.toString(),
        permBits: bits,
      });
      await insertAcl({
        principalId: otherOwnerId,
        resourceId: multiAgent._id.toString(),
        permBits: bits,
      });

      await deleteUserAgents(deletingUserId);

      expect(await getAgent({ id: soleAgent.id })).toBeNull();
      expect(await getAgent({ id: multiAgent.id })).not.toBeNull();
      expect(await countAcl(soleAgent._id.toString())).toBe(0);
      expect(await countAcl(multiAgent._id.toString(), otherOwnerId)).toBe(1);
      expect(await countAcl(multiAgent._id.toString(), deletingUserId)).toBe(1);
    });

    test('should delete legacy agents that have author but no ACL entries', async () => {
      const legacyUserId = await seedAuthor();
      const legacyAgent = await createBasicAgent({
        name: 'Legacy Agent (no ACL)',
        author: legacyUserId,
      });

      await deleteUserAgents(legacyUserId);

      expect(await getAgent({ id: legacyAgent.id })).toBeNull();
    });

    describe('Edge Cases', () => {
      test('getAgent with undefined search parameters returns null', async () => {
        expect(await getAgent(undefined as unknown as Parameters<typeof getAgent>[0])).toBeNull();
      });

      test('deleteAgent with non-existent agent returns null', async () => {
        expect(await deleteAgent({ id: 'non-existent' })).toBeNull();
      });
    });
  });

  describe('Agent Version History', () => {
    test('should create an agent with a single entry in versions array', async () => {
      const agent = await createBasicAgent();
      expect(Array.isArray(agent.versions)).toBe(true);
      expect(agent.versions).toHaveLength(1);
      expect(agent.versions![0].name).toBe('Test Agent');
      expect(agent.versions![0].provider).toBe('test');
      expect(agent.versions![0].model).toBe('test-model');
    });

    test('getAgentVersions returns only the versions array', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'First Name',
        provider: 'test',
        model: 'test-model',
        author: authorId,
      });
      await updateAgent({ id: agentId }, { name: 'Second Name' });

      const versions = await getAgentVersions({ id: agentId });
      expect(versions).toHaveLength(2);
      expect(versions![0].name).toBe('First Name');
      expect(versions![1].name).toBe('Second Name');
    });

    test('getAgentVersions returns null for a non-existent agent', async () => {
      expect(await getAgentVersions({ id: `agent_${uuidv4()}` })).toBeNull();
    });

    test('getAgentWithVersionCount returns the count without the versions array', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'First Name',
        provider: 'test',
        model: 'test-model',
        author: authorId,
      });
      await updateAgent({ id: agentId }, { name: 'Second Name' });
      await updateAgent({ id: agentId }, { name: 'Third Name' });

      const agent = await getAgentWithVersionCount({ id: agentId });
      expect(agent!.name).toBe('Third Name');
      expect(agent!.version).toBe(3);
      expect(agent!.versions).toBeUndefined();
    });

    test('getAgentWithVersionCount returns null for a non-existent agent', async () => {
      expect(await getAgentWithVersionCount({ id: `agent_${uuidv4()}` })).toBeNull();
    });

    test('should accumulate version history across multiple updates', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'First Name',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        description: 'First description',
      });

      await updateAgent(
        { id: agentId },
        { name: 'Second Name', description: 'Second description' },
      );
      await updateAgent({ id: agentId }, { name: 'Third Name', model: 'new-model' });
      const finalAgent = await updateAgent({ id: agentId }, { description: 'Final description' });

      expect(finalAgent!.versions).toHaveLength(4);
      expect(finalAgent!.versions![0].name).toBe('First Name');
      expect(finalAgent!.versions![0].description).toBe('First description');
      expect(finalAgent!.versions![0].model).toBe('test-model');
      expect(finalAgent!.versions![1].name).toBe('Second Name');
      expect(finalAgent!.versions![1].model).toBe('test-model');
      expect(finalAgent!.versions![2].name).toBe('Third Name');
      expect(finalAgent!.versions![2].description).toBe('Second description');
      expect(finalAgent!.versions![2].model).toBe('new-model');
      expect(finalAgent!.versions![3].name).toBe('Third Name');
      expect(finalAgent!.versions![3].description).toBe('Final description');
      expect(finalAgent!.name).toBe('Third Name');
      expect(finalAgent!.description).toBe('Final description');
      expect(finalAgent!.model).toBe('new-model');
    });

    test('should not include metadata fields in version history', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Test Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
      });

      const updated = await updateAgent({ id: agentId }, { description: 'New description' });
      expect(updated!.versions).toHaveLength(2);
      expect(updated!.versions![0]._id).toBeUndefined();
      expect((updated!.versions![0] as VersionEntry).__v).toBeUndefined();
      expect(updated!.versions![0].name).toBe('Test Agent');
      expect(updated!.versions![0].author).toBeUndefined();
      expect(updated!.versions![1]._id).toBeUndefined();
    });

    test('should not recursively include previous versions', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Test Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
      });
      await updateAgent({ id: agentId }, { name: 'Updated Name 1' });
      await updateAgent({ id: agentId }, { name: 'Updated Name 2' });
      const finalAgent = await updateAgent({ id: agentId }, { name: 'Updated Name 3' });

      expect(finalAgent!.versions).toHaveLength(4);
      finalAgent!.versions!.forEach((version) => {
        expect((version as VersionEntry).versions).toBeUndefined();
      });
    });

    test('should handle MongoDB operators and field updates correctly', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Operator Test',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        tools: ['tool1'],
      });

      await updateAgent(
        { id: agentId },
        { description: 'Updated description', $push: { tools: 'tool2' } },
      );
      const firstUpdate = await getAgent({ id: agentId });
      expect(firstUpdate!.description).toBe('Updated description');
      expect(firstUpdate!.tools).toContain('tool1');
      expect(firstUpdate!.tools).toContain('tool2');
      expect(firstUpdate!.versions).toHaveLength(2);

      await updateAgent({ id: agentId }, { tools: ['tool2', 'tool3'] });
      const secondUpdate = await getAgent({ id: agentId });
      expect(secondUpdate!.tools).toHaveLength(2);
      expect(secondUpdate!.tools).toContain('tool2');
      expect(secondUpdate!.tools).toContain('tool3');
      expect(secondUpdate!.tools).not.toContain('tool1');
      expect(secondUpdate!.versions).toHaveLength(3);

      await updateAgent({ id: agentId }, { $push: { tools: 'tool3' } });
      const thirdUpdate = await getAgent({ id: agentId });
      expect(thirdUpdate!.tools!.filter((tool) => tool === 'tool3').length).toBe(2);
      expect(thirdUpdate!.versions).toHaveLength(4);
    });

    test('should handle parameter objects correctly', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Parameters Test',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        model_parameters: { temperature: 0.7 },
      });

      const updated = await updateAgent(
        { id: agentId },
        { model_parameters: { temperature: 0.8 } },
      );
      expect(updated!.versions).toHaveLength(2);
      expect(updated!.model_parameters?.temperature).toBe(0.8);

      await updateAgent(
        { id: agentId },
        { model_parameters: { temperature: 0.8, max_tokens: 1000 } },
      );
      const complexAgent = await getAgent({ id: agentId });
      expect(complexAgent!.versions).toHaveLength(3);
      expect(complexAgent!.model_parameters?.max_tokens).toBe(1000);

      await updateAgent({ id: agentId }, { model_parameters: {} });
      const emptyParamsAgent = await getAgent({ id: agentId });
      expect(emptyParamsAgent!.versions).toHaveLength(4);
      expect(emptyParamsAgent!.model_parameters).toEqual({});
    });

    test('should not create new version for duplicate updates', async () => {
      const authorId = await seedAuthor();
      for (const testCase of generateVersionTestCases()) {
        const testAgentId = `agent_${uuidv4()}`;
        await createAgent({
          id: testAgentId,
          provider: 'test',
          model: 'test-model',
          author: authorId,
          ...testCase.initial,
        });

        const updated = await updateAgent({ id: testAgentId }, testCase.update);
        expect(updated!.versions).toHaveLength(2);

        const duplicateUpdate = await updateAgent({ id: testAgentId }, testCase.duplicate);
        expect(duplicateUpdate!.versions).toHaveLength(2);

        const agent = await getAgent({ id: testAgentId });
        expect(agent!.versions).toHaveLength(2);
      }
    });

    test('should track updatedBy when a different user updates an agent', async () => {
      const agentId = `agent_${uuidv4()}`;
      const originalAuthor = await seedAuthor();
      const updatingUser = newId();
      await createAgent({
        id: agentId,
        name: 'Original Agent',
        provider: 'test',
        model: 'test-model',
        author: originalAuthor,
        description: 'Original description',
      });

      const updated = await updateAgent(
        { id: agentId },
        { name: 'Updated Agent', description: 'Updated description' },
        { updatingUserId: updatingUser },
      );

      expect(updated!.versions).toHaveLength(2);
      expect((updated!.versions![1] as VersionEntry)?.updatedBy?.toString()).toBe(updatingUser);
      expect(updated!.author.toString()).toBe(originalAuthor);
    });

    test('should include updatedBy even when the original author updates the agent', async () => {
      const agentId = `agent_${uuidv4()}`;
      const originalAuthor = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Original Agent',
        provider: 'test',
        model: 'test-model',
        author: originalAuthor,
      });

      const updated = await updateAgent(
        { id: agentId },
        { name: 'Updated Agent' },
        { updatingUserId: originalAuthor },
      );

      expect((updated!.versions![1] as VersionEntry)?.updatedBy?.toString()).toBe(originalAuthor);
      expect(updated!.author.toString()).toBe(originalAuthor);
    });

    test('should track multiple different users updating the same agent', async () => {
      const agentId = `agent_${uuidv4()}`;
      const originalAuthor = await seedAuthor();
      const user1 = newId();
      const user2 = newId();
      const user3 = newId();
      await createAgent({
        id: agentId,
        name: 'Original Agent',
        provider: 'test',
        model: 'test-model',
        author: originalAuthor,
        description: 'Original description',
      });

      await updateAgent({ id: agentId }, { name: 'Updated by User 1' }, { updatingUserId: user1 });
      await updateAgent(
        { id: agentId },
        { description: 'By author' },
        { updatingUserId: originalAuthor },
      );
      await updateAgent(
        { id: agentId },
        { name: 'Updated by User 2', model: 'new-model' },
        { updatingUserId: user2 },
      );
      const finalAgent = await updateAgent(
        { id: agentId },
        { description: 'Final' },
        { updatingUserId: user3 },
      );

      expect(finalAgent!.versions).toHaveLength(5);
      const versions = finalAgent!.versions! as VersionEntry[];
      expect(versions[0]?.updatedBy).toBeUndefined();
      expect(versions[1]?.updatedBy?.toString()).toBe(user1);
      expect(versions[2]?.updatedBy?.toString()).toBe(originalAuthor);
      expect(versions[3]?.updatedBy?.toString()).toBe(user2);
      expect(versions[4]?.updatedBy?.toString()).toBe(user3);
      expect(finalAgent!.author.toString()).toBe(originalAuthor);
    });

    test('should preserve original author during agent restoration', async () => {
      const agentId = `agent_${uuidv4()}`;
      const originalAuthor = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Original Agent',
        provider: 'test',
        model: 'test-model',
        author: originalAuthor,
        description: 'Original description',
      });
      await updateAgent(
        { id: agentId },
        { name: 'Updated Agent', description: 'Updated description' },
        { updatingUserId: newId() },
      );

      const reverted = await revertAgentVersion({ id: agentId }, 0);
      expect(reverted.author.toString()).toBe(originalAuthor);
      expect(reverted.name).toBe('Original Agent');
      expect(reverted.description).toBe('Original description');
    });

    test('should prune deleted skill ids when reverting to an older version', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      const skillId = seedSkill();
      await createAgent({
        id: agentId,
        name: 'Revert Skill Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        skills: [skillId],
        skills_enabled: true,
      });

      await updateAgent({ id: agentId }, { skills: [], name: 'No Skills Anymore' });
      existingSkillIds.delete(skillId);

      const reverted = await revertAgentVersion({ id: agentId }, 0);
      expect(reverted.name).toBe('Revert Skill Agent');
      expect(reverted.skills).toEqual([]);
      expect(reverted.skills_enabled).toBe(false);
    });

    test('should detect action metadata changes and force version update', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Agent with Actions',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        actions: ['test.com_action_testActionId123'],
        tools: ['listEvents_action_test.com', 'createEvent_action_test.com'],
      });

      const firstUpdate = await updateAgent(
        { id: agentId },
        { tools: ['listEvents_action_test.com', 'createEvent_action_test.com'] },
        { updatingUserId: authorId, forceVersion: true },
      );
      expect(firstUpdate!.versions).toHaveLength(2);

      const secondUpdate = await updateAgent(
        { id: agentId },
        { tools: ['listEvents_action_test.com', 'createEvent_action_test.com'] },
        { updatingUserId: authorId, forceVersion: true },
      );
      expect(secondUpdate!.versions).toHaveLength(3);

      const duplicateUpdate = await updateAgent(
        { id: agentId },
        { tools: ['listEvents_action_test.com', 'createEvent_action_test.com'] },
        { updatingUserId: authorId, forceVersion: false },
      );
      expect(duplicateUpdate!.versions).toHaveLength(3);
    });

    test('should handle isDuplicateVersion with arrays containing null/undefined values', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Test Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        tools: ['tool1', 'tool2'],
      });

      const updated = await updateAgent({ id: agentId }, { tools: ['tool1', 'tool2'] });
      expect(updated!.versions).toHaveLength(2);
      expect(updated!.tools).toEqual(['tool1', 'tool2']);
    });

    test('should handle isDuplicateVersion with empty objects in tool_kwargs', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Test Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        tool_kwargs: [
          { tool: 'tool1', config: { setting: 'value' } },
          {},
          { tool: 'tool2', config: {} },
        ],
      });

      const updated = await updateAgent(
        { id: agentId },
        {
          tool_kwargs: [
            { tool: 'tool2', config: {} },
            { tool: 'tool1', config: { setting: 'value' } },
            {},
          ],
        },
      );
      expect(updated!.versions).toHaveLength(2);
    });

    test('should handle isDuplicateVersion with deeply nested objects', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      const deepObject = {
        level1: {
          level2: { level3: { level4: { value: 'deep', array: [1, 2, { nested: true }] } } },
        },
      };
      await createAgent({
        id: agentId,
        name: 'Test Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        model_parameters: deepObject,
      });

      await updateAgent({ id: agentId }, { description: 'Updated' });
      await updateAgent({ id: agentId }, { model_parameters: deepObject, description: undefined });

      const agent = await getAgent({ id: agentId });
      expect(agent!.versions).toHaveLength(3);
    });

    test('should detect changes in support_contact fields', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Agent with Support Contact',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        support_contact: { name: 'Initial Support', email: 'initial@support.com' },
      });

      const firstUpdate = await updateAgent(
        { id: agentId },
        { support_contact: { name: 'Updated Support', email: 'initial@support.com' } },
      );
      expect(firstUpdate!.versions).toHaveLength(2);
      expect(firstUpdate!.support_contact?.name).toBe('Updated Support');

      const secondUpdate = await updateAgent(
        { id: agentId },
        { support_contact: { name: 'Updated Support', email: 'updated@support.com' } },
      );
      expect(secondUpdate!.versions).toHaveLength(3);

      const duplicateUpdate = await updateAgent(
        { id: agentId },
        { support_contact: { name: 'Updated Support', email: 'updated@support.com' } },
      );
      expect(duplicateUpdate?.versions).toHaveLength(3);
      expect((duplicateUpdate as IAgent & { version?: number })?.version).toBe(3);
      expect(duplicateUpdate?.support_contact?.email).toBe('updated@support.com');
    });

    test('should handle support_contact from empty to populated', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      const agent = await createAgent({
        id: agentId,
        name: 'Agent without Support',
        provider: 'test',
        model: 'test-model',
        author: authorId,
      });
      expect(agent.support_contact).toBeUndefined();

      const updated = await updateAgent(
        { id: agentId },
        { support_contact: { name: 'New Support Team', email: 'support@example.com' } },
      );
      expect(updated?.versions).toHaveLength(2);
      expect(updated?.support_contact?.name).toBe('New Support Team');
    });

    test('should handle support_contact edge cases in isDuplicateVersion', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Edge Case Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        support_contact: { name: 'Support', email: 'support@test.com' },
      });

      const emptyUpdate = await updateAgent({ id: agentId }, { support_contact: {} });
      expect(emptyUpdate?.versions).toHaveLength(2);
      expect(emptyUpdate?.support_contact).toEqual({});

      const repopulated = await updateAgent(
        { id: agentId },
        { support_contact: { name: 'Support', email: 'support@test.com' } },
      );
      expect(repopulated?.versions).toHaveLength(3);

      const finalAgent = await getAgent({ id: agentId });
      expect(finalAgent!.versions![0]?.support_contact).toEqual({
        name: 'Support',
        email: 'support@test.com',
      });
      expect(finalAgent!.versions![1]?.support_contact).toEqual({});
      expect(finalAgent!.versions![2]?.support_contact).toEqual({
        name: 'Support',
        email: 'support@test.com',
      });
    });

    test('should preserve support_contact in version history', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Version History Test',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        support_contact: { name: 'Initial Contact', email: 'initial@test.com' },
      });

      await updateAgent(
        { id: agentId },
        { support_contact: { name: 'Second Contact', email: 'second@test.com' } },
      );
      await updateAgent(
        { id: agentId },
        { support_contact: { name: 'Third Contact', email: 'third@test.com' } },
      );

      const finalAgent = await getAgent({ id: agentId });
      expect(finalAgent!.versions).toHaveLength(3);
      expect(finalAgent!.versions![0]?.support_contact).toEqual({
        name: 'Initial Contact',
        email: 'initial@test.com',
      });
      expect(finalAgent!.versions![2]?.support_contact).toEqual({
        name: 'Third Contact',
        email: 'third@test.com',
      });
      expect(finalAgent!.support_contact).toEqual({
        name: 'Third Contact',
        email: 'third@test.com',
      });
    });

    test('should handle partial support_contact updates', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Partial Update Test',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        support_contact: { name: 'Original Name', email: 'original@email.com' },
      });

      const updated = await updateAgent(
        { id: agentId },
        { support_contact: { name: 'New Name', email: '' } },
      );
      expect(updated?.versions).toHaveLength(2);
      expect(updated?.support_contact?.name).toBe('New Name');
      expect(updated?.support_contact?.email).toBe('');

      const duplicateUpdate = await updateAgent(
        { id: agentId },
        { support_contact: { name: 'New Name', email: '' } },
      );
      expect(duplicateUpdate?.versions).toHaveLength(2);
      expect((duplicateUpdate as IAgent & { version?: number })?.version).toBe(2);
    });

    describe('Edge Cases', () => {
      test('should handle extremely large version history', async () => {
        const agentId = `agent_${uuidv4()}`;
        const authorId = await seedAuthor();
        await createAgent({
          id: agentId,
          name: 'Version Test',
          provider: 'test',
          model: 'test-model',
          author: authorId,
        });
        for (let i = 0; i < 20; i++) {
          await updateAgent({ id: agentId }, { description: `Version ${i}` });
        }
        const agent = await getAgent({ id: agentId });
        expect(agent!.versions).toHaveLength(21);
        expect(agent!.description).toBe('Version 19');
      });

      test('should handle revertAgentVersion with invalid version index', async () => {
        const agentId = `agent_${uuidv4()}`;
        const authorId = await seedAuthor();
        await createAgent({
          id: agentId,
          name: 'Test Agent',
          provider: 'test',
          model: 'test-model',
          author: authorId,
        });
        await expect(revertAgentVersion({ id: agentId }, 5)).rejects.toThrow('Version 5 not found');
      });

      test('should handle revertAgentVersion with non-existent agent', async () => {
        await expect(revertAgentVersion({ id: `agent_${uuidv4()}` }, 0)).rejects.toThrow(
          'Agent not found',
        );
      });

      test('should handle updateAgent with empty update object', async () => {
        const agentId = `agent_${uuidv4()}`;
        const authorId = await seedAuthor();
        await createAgent({
          id: agentId,
          name: 'Test Agent',
          provider: 'test',
          model: 'test-model',
          author: authorId,
        });
        const updated = await updateAgent({ id: agentId }, {});
        expect(updated!.name).toBe('Test Agent');
        expect(updated!.versions).toHaveLength(1);
      });
    });
  });

  describe('Action Metadata and Hash Generation', () => {
    test('should generate consistent hash for same action metadata', async () => {
      const actionIds = ['test.com_action_123', 'example.com_action_456'];
      const actions = [
        {
          action_id: '123',
          metadata: { version: '1.0', endpoints: ['GET /api/test'], schema: { type: 'object' } },
        },
        {
          action_id: '456',
          metadata: {
            version: '2.0',
            endpoints: ['POST /api/example'],
            schema: { type: 'string' },
          },
        },
      ];
      const hash1 = await generateActionMetadataHash(actionIds, actions);
      const hash2 = await generateActionMetadataHash(actionIds, actions);
      expect(hash1).toBe(hash2);
      expect(hash1.length).toBe(64);
    });

    test('should generate different hashes for different action metadata', async () => {
      const actionIds = ['test.com_action_123'];
      const hash1 = await generateActionMetadataHash(actionIds, [
        { action_id: '123', metadata: { version: '1.0' } },
      ]);
      const hash2 = await generateActionMetadataHash(actionIds, [
        { action_id: '123', metadata: { version: '2.0' } },
      ]);
      expect(hash1).not.toBe(hash2);
    });

    test('should handle empty action arrays', async () => {
      expect(await generateActionMetadataHash([], [])).toBe('');
    });

    test('should handle null or undefined action arrays', async () => {
      expect(await generateActionMetadataHash(null, [])).toBe('');
      expect(await generateActionMetadataHash(undefined, [])).toBe('');
    });

    test('should handle missing action metadata gracefully', async () => {
      const hash = await generateActionMetadataHash(
        ['test.com_action_123', 'missing.com_action_999'],
        [{ action_id: '123', metadata: { version: '1.0' } }],
      );
      expect(hash.length).toBe(64);
    });

    test('should sort action IDs for consistent hashing', async () => {
      const actions = [
        { action_id: '1', metadata: { version: '1.0' } },
        { action_id: '2', metadata: { version: '2.0' } },
      ];
      const hash1 = await generateActionMetadataHash(['b.com_action_2', 'a.com_action_1'], actions);
      const hash2 = await generateActionMetadataHash(['a.com_action_1', 'b.com_action_2'], actions);
      expect(hash1).toBe(hash2);
    });

    test('should handle null metadata', async () => {
      const hash = await generateActionMetadataHash(
        ['test.com_action_1'],
        [{ action_id: '1', metadata: null }],
      );
      expect(typeof hash).toBe('string');
    });

    test('should handle special characters', async () => {
      const hash = await generateActionMetadataHash(
        ['test.com_action_1'],
        [
          {
            action_id: '1',
            metadata: {
              unicode: '🚀🎉👍',
              symbols: '!@#$%^&*()',
              quotes: 'single\'s and "doubles"',
            },
          },
        ],
      );
      expect(hash.length).toBe(64);
    });
  });

  describe('Agent Edge Cases and Error Handling', () => {
    test('should handle agent creation with minimal required fields', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      const agent = await createAgent({
        id: agentId,
        provider: 'test',
        model: 'test-model',
        author: authorId,
      });
      expect(agent.id).toBe(agentId);
      expect(agent.versions).toHaveLength(1);
      expect(agent.versions![0]?.provider).toBe('test');
    });

    test('should handle agent creation with all optional fields', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      const agent = await createAgent({
        id: agentId,
        name: 'Complex Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        description: 'Complex description',
        instructions: 'Complex instructions',
        tools: ['tool1', 'tool2'],
        actions: ['action1', 'action2'],
        model_parameters: { temperature: 0.8, max_tokens: 1000 },
        avatar: 'https://example.com/avatar.png',
        tool_resources: { file_search: { file_ids: ['file1', 'file2'] } },
      });

      expect(agent.name).toBe('Complex Agent');
      expect(agent.tools).toEqual(['tool1', 'tool2']);
      expect(agent.actions).toEqual(['action1', 'action2']);
      expect(agent.model_parameters?.temperature).toBe(0.8);
      expect(agent.avatar).toBe('https://example.com/avatar.png');
      expect(agent.tool_resources?.file_search?.file_ids).toEqual(['file1', 'file2']);
    });

    test('should handle concurrent updates to different agents', async () => {
      const authorId = await seedAuthor();
      const agent1 = await createBasicAgent({ name: 'Agent 1', author: authorId });
      const agent2 = await createBasicAgent({ name: 'Agent 2', author: authorId });

      const [updated1, updated2] = await Promise.all([
        updateAgent({ id: agent1.id }, { description: 'Updated Agent 1' }),
        updateAgent({ id: agent2.id }, { description: 'Updated Agent 2' }),
      ]);

      expect(updated1?.description).toBe('Updated Agent 1');
      expect(updated2?.description).toBe('Updated Agent 2');
      expect(updated1?.versions).toHaveLength(2);
      expect(updated2?.versions).toHaveLength(2);
    });

    test('should handle agent deletion with non-existent ID', async () => {
      expect(await deleteAgent({ id: `agent_${uuidv4()}` })).toBeNull();
    });

    test('should handle updateAgent with $push and a direct field update', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Test Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        tools: ['tool1'],
      });

      const updated = await updateAgent(
        { id: agentId },
        { name: 'Updated Name', $push: { tools: 'tool2' } },
      );
      expect(updated!.name).toBe('Updated Name');
      expect(updated!.tools).toContain('tool1');
      expect(updated!.tools).toContain('tool2');
      expect(updated!.versions).toHaveLength(2);
    });

    test('should handle updateAgent with $addToSet and a direct field update', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Test Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        model_parameters: { temperature: 0.5 },
        tools: ['tool1'],
      });

      await updateAgent({ id: agentId }, { $push: { tools: 'tool2' } });
      const updated = await updateAgent(
        { id: agentId },
        {
          name: 'Updated Agent',
          model_parameters: { temperature: 0.8, max_tokens: 500 },
          $addToSet: { tools: 'tool3' },
        },
      );

      expect(updated!.name).toBe('Updated Agent');
      expect(updated!.model_parameters?.max_tokens).toBe(500);
      expect(updated!.tools).toContain('tool1');
      expect(updated!.tools).toContain('tool2');
      expect(updated!.tools).toContain('tool3');
      expect(updated!.versions).toHaveLength(3);
    });

    describe('removeAgentResourceFilesFromAllAgents', () => {
      test('should strip deleted file_ids from every agent that references them', async () => {
        const sharedFileId = `file_${uuidv4()}`;
        const keeperFileId = `file_${uuidv4()}`;
        const agentA = await createBasicAgent();
        const agentB = await createBasicAgent();
        const untouchedAgent = await createBasicAgent();

        await addAgentResourceFile({
          agent_id: agentA.id,
          tool_resource: EToolResources.file_search,
          file_id: sharedFileId,
        });
        await addAgentResourceFile({
          agent_id: agentA.id,
          tool_resource: EToolResources.file_search,
          file_id: keeperFileId,
        });
        await addAgentResourceFile({
          agent_id: agentB.id,
          tool_resource: EToolResources.execute_code,
          file_id: sharedFileId,
        });
        await addAgentResourceFile({
          agent_id: untouchedAgent.id,
          tool_resource: EToolResources.context,
          file_id: keeperFileId,
        });

        const result = await removeAgentResourceFilesFromAllAgents({ file_ids: [sharedFileId] });
        expect(result.matchedCount).toBe(2);
        expect(result.modifiedCount).toBe(2);

        const updatedA = await getAgent({ id: agentA.id });
        const updatedB = await getAgent({ id: agentB.id });
        const updatedUntouched = await getAgent({ id: untouchedAgent.id });

        expect(updatedA!.tool_resources!.file_search!.file_ids).not.toContain(sharedFileId);
        expect(updatedA!.tool_resources!.file_search!.file_ids).toContain(keeperFileId);
        expect(updatedB!.tool_resources!.execute_code!.file_ids).not.toContain(sharedFileId);
        expect(updatedUntouched!.tool_resources!.context!.file_ids).toEqual([keeperFileId]);
      });

      test('should remove file_ids across multiple tool_resource types on the same agent', async () => {
        const fileId = `file_${uuidv4()}`;
        const agent = await createBasicAgent();
        await addAgentResourceFile({
          agent_id: agent.id,
          tool_resource: EToolResources.file_search,
          file_id: fileId,
        });
        await addAgentResourceFile({
          agent_id: agent.id,
          tool_resource: EToolResources.ocr,
          file_id: fileId,
        });

        await removeAgentResourceFilesFromAllAgents({ file_ids: [fileId] });

        const updated = await getAgent({ id: agent.id });
        expect(updated!.tool_resources!.file_search!.file_ids).not.toContain(fileId);
        expect(updated!.tool_resources!.ocr!.file_ids).not.toContain(fileId);
      });

      test('should no-op and not throw when file_ids is empty', async () => {
        expect(await removeAgentResourceFilesFromAllAgents({ file_ids: [] })).toEqual({
          matchedCount: 0,
          modifiedCount: 0,
        });
      });

      test('should no-op when no agent references the given file_ids', async () => {
        const agent = await createBasicAgent();
        await addAgentResourceFile({
          agent_id: agent.id,
          tool_resource: EToolResources.file_search,
          file_id: `different_${uuidv4()}`,
        });

        const result = await removeAgentResourceFilesFromAllAgents({
          file_ids: [`file_${uuidv4()}`],
        });
        expect(result.matchedCount).toBe(0);
        expect(result.modifiedCount).toBe(0);
      });
    });

    test('should handle action-related updates with getActions error', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      getActions.mockRejectedValueOnce(new Error('getActions failed'));
      await createAgent({
        id: agentId,
        name: 'Agent with Actions',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        actions: ['test.com_action_invalid_id'],
      });

      const updated = await updateAgent({ id: agentId }, { description: 'Updated description' });
      expect(updated!.description).toBe('Updated description');
      expect(updated!.versions).toHaveLength(2);
    });

    test('should handle updateAgent when agent does not exist', async () => {
      expect(await updateAgent({ id: `agent_${uuidv4()}` }, { name: 'New Name' })).toBeNull();
    });
  });

  describe('Agent IDs Field in Version Detection', () => {
    test('should create new version when agent_ids field changes', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      const agent = await createAgent({
        id: agentId,
        name: 'Test Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        agent_ids: ['agent1', 'agent2'],
      });
      expect(agent.versions).toHaveLength(1);

      const updated = await updateAgent(
        { id: agentId },
        { agent_ids: ['agent1', 'agent2', 'agent3'] },
      );
      expect(updated?.versions).toHaveLength(2);
      expect(updated?.agent_ids).toEqual(['agent1', 'agent2', 'agent3']);
    });

    test('should detect duplicate version if agent_ids is updated to same value', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Test Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        agent_ids: ['agent1', 'agent2'],
      });

      const updated = await updateAgent(
        { id: agentId },
        { agent_ids: ['agent1', 'agent2', 'agent3'] },
      );
      expect(updated!.versions).toHaveLength(2);

      const duplicateUpdate = await updateAgent(
        { id: agentId },
        { agent_ids: ['agent1', 'agent2', 'agent3'] },
      );
      expect(duplicateUpdate?.versions).toHaveLength(2);
    });

    test('should handle agent_ids field alongside other fields', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Test Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        description: 'Initial description',
        agent_ids: ['agent1'],
      });

      const updated = await updateAgent(
        { id: agentId },
        { agent_ids: ['agent1', 'agent2'], description: 'Updated description' },
      );
      expect(updated?.versions).toHaveLength(2);
      expect(updated?.agent_ids).toEqual(['agent1', 'agent2']);
      expect(updated?.description).toBe('Updated description');

      const updated2 = await updateAgent({ id: agentId }, { description: 'Another description' });
      expect(updated2?.versions).toHaveLength(3);
      expect(updated2?.agent_ids).toEqual(['agent1', 'agent2']);
    });

    test('should preserve agent_ids in version history', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Test Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        agent_ids: ['agent1'],
      });
      await updateAgent({ id: agentId }, { agent_ids: ['agent1', 'agent2'] });
      await updateAgent({ id: agentId }, { agent_ids: ['agent3'] });

      const finalAgent = await getAgent({ id: agentId });
      expect(finalAgent!.versions).toHaveLength(3);
      expect(finalAgent!.versions![0]?.agent_ids).toEqual(['agent1']);
      expect(finalAgent!.versions![1]?.agent_ids).toEqual(['agent1', 'agent2']);
      expect(finalAgent!.versions![2]?.agent_ids).toEqual(['agent3']);
      expect(finalAgent!.agent_ids).toEqual(['agent3']);
    });

    test('should handle empty agent_ids arrays', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      await createAgent({
        id: agentId,
        name: 'Test Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
        agent_ids: ['agent1', 'agent2'],
      });

      const updated = await updateAgent({ id: agentId }, { agent_ids: [] });
      expect(updated?.versions).toHaveLength(2);
      expect(updated?.agent_ids).toEqual([]);

      const duplicateUpdate = await updateAgent({ id: agentId }, { agent_ids: [] });
      expect(duplicateUpdate?.versions).toHaveLength(2);
      expect(duplicateUpdate?.agent_ids).toEqual([]);
    });

    test('should default agent_ids to an empty array when absent', async () => {
      const agentId = `agent_${uuidv4()}`;
      const authorId = await seedAuthor();
      const agent = await createAgent({
        id: agentId,
        name: 'Test Agent',
        provider: 'test',
        model: 'test-model',
        author: authorId,
      });
      expect(agent.agent_ids).toEqual([]);

      const updated = await updateAgent({ id: agentId }, { agent_ids: ['agent1'] });
      expect(updated?.versions).toHaveLength(2);
      expect(updated?.agent_ids).toEqual(['agent1']);
    });
  });
});

describe('Support Contact and jsonb storage', () => {
  it('should not create subdocument with ObjectId for support_contact', async () => {
    const authorId = await seedAuthor();
    const agent = await createBasicAgent({
      id: 'agent_test_support',
      name: 'Test Agent',
      provider: 'openai',
      model: 'gpt-4',
      author: authorId,
      support_contact: { name: 'Support Team', email: 'support@example.com' },
    });

    expect(agent.support_contact?.name).toBe('Support Team');
    expect((agent.support_contact as Record<string, unknown>)?._id).toBeUndefined();

    const dbAgent = await getAgent({ id: 'agent_test_support' });
    expect(dbAgent?.support_contact?.email).toBe('support@example.com');
    expect((dbAgent?.support_contact as Record<string, unknown>)?._id).toBeUndefined();
  });

  it('should handle empty support_contact correctly', async () => {
    const agent = await createBasicAgent({ support_contact: {} });
    expect(agent.support_contact).toEqual({});
  });

  it('should handle missing support_contact correctly', async () => {
    const agent = await createBasicAgent();
    expect(agent.support_contact).toBeUndefined();
  });
});

describe('getAgents and MCP helpers', () => {
  it('getAgents finds agents whose tool_resources reference a file id', async () => {
    const authorId = await seedAuthor();
    const fileId = `file_${uuidv4()}`;
    const matching = await createBasicAgent({ author: authorId });
    await addAgentResourceFile({
      agent_id: matching.id,
      tool_resource: EToolResources.execute_code,
      file_id: fileId,
    });
    await createBasicAgent({ author: authorId });

    const found = await getAgents({
      $or: [
        { 'tool_resources.execute_code.file_ids': fileId },
        { 'tool_resources.file_search.file_ids': fileId },
      ],
    });
    expect(found).toHaveLength(1);
    expect(found[0].id).toBe(matching.id);
  });

  it('getAgents filters by id $in and _id $in together', async () => {
    const authorId = await seedAuthor();
    const a1 = await createBasicAgent({ author: authorId });
    const a2 = await createBasicAgent({ author: authorId });

    const found = await getAgents({
      id: { $in: [a1.id, a2.id] },
      _id: { $in: [a1._id.toString()] },
    });
    expect(found).toHaveLength(1);
    expect(found[0].id).toBe(a1.id);
  });

  it('countPromotedAgents counts promoted agents', async () => {
    const authorId = await seedAuthor();
    await createBasicAgent({ author: authorId, is_promoted: true });
    await createBasicAgent({ author: authorId, is_promoted: true });
    await createBasicAgent({ author: authorId });
    expect(await countPromotedAgents()).toBe(2);
  });

  it('hasAgentWithMCPServerName / getMCPServerNamesByAgentIds resolve by internal id', async () => {
    const authorId = await seedAuthor();
    const mcpTool = `search${Constants.mcp_delimiter}authorizedServer`;
    const agent = await createBasicAgent({ author: authorId, tools: [mcpTool] });

    expect(
      await hasAgentWithMCPServerName({
        agentIds: [agent._id] as unknown as mongoose.Types.ObjectId[],
        serverName: 'authorizedServer',
      }),
    ).toBe(true);
    expect(
      await getMCPServerNamesByAgentIds([agent._id] as unknown as mongoose.Types.ObjectId[]),
    ).toEqual(['authorizedServer']);
  });

  it('removeAgentFromUserFavorites removes only from the given users', async () => {
    const authorId = await seedAuthor();
    const agent = await createBasicAgent({ author: authorId });
    const user1 = await seedAuthor({ favorites: [{ agentId: agent.id }] });
    const user2 = await seedAuthor({ favorites: [{ agentId: agent.id }] });

    await removeAgentFromUserFavorites(agent._id.toString(), [user1]);

    expect(await getFavorites(user1)).toHaveLength(0);
    expect(await getFavorites(user2)).toHaveLength(1);
  });
});

describe('getListAgentsByAccess - Security Tests', () => {
  let userA: string;
  let userB: string;
  let agentA1: IAgent;
  let agentA2: IAgent;
  let agentA3: IAgent;

  beforeEach(async () => {
    userA = await seedAuthor();
    userB = await seedAuthor();
    agentA1 = await createAgent({
      id: `agent_${uuidv4().slice(0, 12)}`,
      name: 'Agent A1',
      description: 'User A agent 1',
      provider: 'openai',
      model: 'gpt-4',
      author: userA,
    });
    agentA2 = await createAgent({
      id: `agent_${uuidv4().slice(0, 12)}`,
      name: 'Agent A2',
      description: 'User A agent 2',
      provider: 'openai',
      model: 'gpt-4',
      author: userA,
    });
    agentA3 = await createAgent({
      id: `agent_${uuidv4().slice(0, 12)}`,
      name: 'Agent A3',
      description: 'User A agent 3',
      provider: 'openai',
      model: 'gpt-4',
      author: userA,
    });
  });

  const asIds = (docs: IAgent[]): mongoose.Types.ObjectId[] =>
    docs.map((d) => d._id) as unknown as mongoose.Types.ObjectId[];

  test('returns empty list for empty accessibleIds', async () => {
    const result = await getListAgentsByAccess({ accessibleIds: [], otherParams: {} });
    expect(result.data).toHaveLength(0);
    expect(result.has_more).toBe(false);
    expect(result.first_id).toBeNull();
    expect(result.last_id).toBeNull();
  });

  test('does not return other users agents when accessibleIds is empty', async () => {
    const result = await getListAgentsByAccess({
      accessibleIds: [],
      otherParams: { author: userB },
    });
    expect(result.data).toHaveLength(0);
  });

  test('only returns agents in accessibleIds list', async () => {
    const result = await getListAgentsByAccess({
      accessibleIds: asIds([agentA1]),
      otherParams: {},
    });
    expect(result.data).toHaveLength(1);
    expect(result.data[0].id).toBe(agentA1.id);
    expect(result.data[0].name).toBe('Agent A1');
  });

  test('omits skill configuration from the default list projection', async () => {
    const skillIds = [seedSkill(), seedSkill()];
    const scoped = await createAgent({
      id: `agent_${uuidv4().slice(0, 12)}`,
      name: 'Scoped Agent',
      provider: 'openai',
      model: 'gpt-4',
      author: userA,
      skills: skillIds,
      skills_enabled: true,
    });
    const result = await getListAgentsByAccess({ accessibleIds: asIds([scoped]), otherParams: {} });
    expect(result.data).toHaveLength(1);
    expect(result.data[0].skills).toBeUndefined();
    expect(result.data[0].skills_enabled).toBeUndefined();
  });

  test('includes skill configuration only when explicitly requested', async () => {
    const skillIds = [seedSkill(), seedSkill()];
    const scoped = await createAgent({
      id: `agent_${uuidv4().slice(0, 12)}`,
      name: 'Scoped Agent',
      provider: 'openai',
      model: 'gpt-4',
      author: userA,
      skills: skillIds,
      skills_enabled: true,
    });
    const result = await getListAgentsByAccess({
      accessibleIds: asIds([scoped]),
      otherParams: {},
      includeSkillConfig: true,
    });
    expect(result.data).toHaveLength(1);
    expect(result.data[0].skills).toEqual(skillIds);
    expect(result.data[0].skills_enabled).toBe(true);
  });

  test('includes conversation_starters in the default list projection', async () => {
    const starters = ['Summarize this page', 'What can you do?'];
    const scoped = await createAgent({
      id: `agent_${uuidv4().slice(0, 12)}`,
      name: 'Starters',
      provider: 'openai',
      model: 'gpt-4',
      author: userA,
      conversation_starters: starters,
    });
    const result = await getListAgentsByAccess({ accessibleIds: asIds([scoped]), otherParams: {} });
    expect(result.data[0].conversation_starters).toEqual(starters);
  });

  test('returns multiple accessible agents when provided', async () => {
    const result = await getListAgentsByAccess({
      accessibleIds: asIds([agentA1, agentA3]),
      otherParams: {},
    });
    const ids = result.data.map((a) => a.id);
    expect(result.data).toHaveLength(2);
    expect(ids).toContain(agentA1.id);
    expect(ids).toContain(agentA3.id);
    expect(ids).not.toContain(agentA2.id);
  });

  test('respects other query parameters while enforcing accessibleIds', async () => {
    const result = await getListAgentsByAccess({
      accessibleIds: asIds([agentA1, agentA2, agentA3]),
      otherParams: { name: 'Agent A2' },
    });
    expect(result.data).toHaveLength(1);
    expect(result.data[0].id).toBe(agentA2.id);
  });

  test('handles pagination correctly with accessibleIds filter', async () => {
    const moreAgents: IAgent[] = [];
    for (let i = 4; i <= 10; i++) {
      moreAgents.push(
        await createAgent({
          id: `agent_${uuidv4().slice(0, 12)}`,
          name: `Agent A${i}`,
          provider: 'openai',
          model: 'gpt-4',
          author: userA,
        }),
      );
    }
    const allIds = asIds([agentA1, agentA2, agentA3, ...moreAgents]);

    const page1 = await getListAgentsByAccess({ accessibleIds: allIds, otherParams: {}, limit: 5 });
    expect(page1.data).toHaveLength(5);
    expect(page1.has_more).toBe(true);
    expect(page1.after).toBeTruthy();

    const page2 = await getListAgentsByAccess({
      accessibleIds: allIds,
      otherParams: {},
      limit: 5,
      after: page1.after,
    });
    expect(page2.data).toHaveLength(5);
    expect(page2.has_more).toBe(false);

    const overlap = page1.data
      .map((a) => a.id)
      .filter((id) => page2.data.map((b) => b.id).includes(id));
    expect(overlap).toHaveLength(0);
  });

  test('returns empty list when accessibleIds contains non-existent IDs', async () => {
    const fakeIds = [newId(), newId()] as unknown as mongoose.Types.ObjectId[];
    const result = await getListAgentsByAccess({ accessibleIds: fakeIds, otherParams: {} });
    expect(result.data).toHaveLength(0);
    expect(result.has_more).toBe(false);
  });

  test('handles undefined accessibleIds as empty array', async () => {
    const result = await getListAgentsByAccess({ accessibleIds: undefined, otherParams: {} });
    expect(result.data).toHaveLength(0);
  });

  test('combines accessibleIds with author filter correctly', async () => {
    const agentB1 = await createAgent({
      id: `agent_${uuidv4().slice(0, 12)}`,
      name: 'Agent B1',
      provider: 'openai',
      model: 'gpt-4',
      author: userB,
    });
    const result = await getListAgentsByAccess({
      accessibleIds: asIds([agentA1, agentB1]),
      otherParams: { author: userB },
    });
    expect(result.data).toHaveLength(1);
    expect(result.data[0].id).toBe(agentB1.id);
    expect(result.data[0].author).toBe(userB);
  });

  test('caps results at the default page size when limit is omitted', async () => {
    const extra: IAgent[] = [];
    for (let i = 0; i < 102; i++) {
      extra.push(
        await createAgent({
          id: `agent_${uuidv4().slice(0, 12)}`,
          name: `Bulk ${i}`,
          provider: 'openai',
          model: 'gpt-4',
          author: userA,
        }),
      );
    }
    const result = await getListAgentsByAccess({ accessibleIds: asIds(extra), otherParams: {} });
    expect(result.data).toHaveLength(100);
    expect(result.has_more).toBe(true);
    expect(result.after).toBeTruthy();
  });

  test('returns all agents when limit is explicitly null', async () => {
    const extra: IAgent[] = [];
    for (let i = 0; i < 102; i++) {
      extra.push(
        await createAgent({
          id: `agent_${uuidv4().slice(0, 12)}`,
          name: `Bulk ${i}`,
          provider: 'openai',
          model: 'gpt-4',
          author: userA,
        }),
      );
    }
    const result = await getListAgentsByAccess({
      accessibleIds: asIds(extra),
      otherParams: {},
      limit: null,
    });
    expect(result.data).toHaveLength(102);
    expect(result.has_more).toBe(false);
    expect(result.after).toBeNull();
  });

  test('honors explicit limits above the legacy 100 cap', async () => {
    const extra: IAgent[] = [];
    for (let i = 0; i < 105; i++) {
      extra.push(
        await createAgent({
          id: `agent_${uuidv4().slice(0, 12)}`,
          name: `Bulk ${i}`,
          provider: 'openai',
          model: 'gpt-4',
          author: userA,
        }),
      );
    }
    const result = await getListAgentsByAccess({
      accessibleIds: asIds(extra),
      otherParams: {},
      limit: 500,
    });
    expect(result.data).toHaveLength(105);
    expect(result.has_more).toBe(false);
  });
});
