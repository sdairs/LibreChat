const { setDbForTests } = require('@librechat/data-schemas');
const { createTestDb, seedUser, truncateAllTables } = require('@librechat/data-schemas/testing');
const { actionDelimiter } = require('librechat-data-provider');

jest.mock('~/server/services/PermissionService', () => ({
  findPubliclyAccessibleResources: jest.fn(),
  findAccessibleResources: jest.fn(),
  hasPublicPermission: jest.fn(),
  grantPermission: jest.fn().mockResolvedValue({}),
}));

jest.mock('~/server/services/Config', () => ({
  getCachedTools: jest.fn(),
  getMCPServerTools: jest.fn(),
}));

const { createAgent, updateAction, getActions } = require('~/models');
const { duplicateAgent } = require('../v1');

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
});

describe('duplicateAgentHandler — action domain extraction', () => {
  it('builds duplicated action entries using metadata.domain, not action_id', async () => {
    const userId = await seedUser(t.db);
    const originalAgentId = `agent_original`;

    const agent = await createAgent({
      id: originalAgentId,
      name: 'Test Agent',
      author: userId,
      provider: 'openai',
      model: 'gpt-4',
      tools: [],
      actions: [`api.example.com${actionDelimiter}act_original`],
    });

    await updateAction(
      { action_id: 'act_original', agent_id: originalAgentId, user: userId },
      { metadata: { domain: 'api.example.com' } },
    );

    const req = {
      params: { id: agent.id },
      user: { id: userId },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await duplicateAgent(req, res);

    expect(res.status).toHaveBeenCalledWith(201);

    const { agent: newAgent, actions: newActions } = res.json.mock.calls[0][0];

    expect(newAgent.id).not.toBe(originalAgentId);
    expect(String(newAgent.author)).toBe(userId);
    expect(newActions).toHaveLength(1);
    expect(newActions[0].metadata.domain).toBe('api.example.com');
    expect(newActions[0].agent_id).toBe(newAgent.id);

    for (const actionEntry of newAgent.actions) {
      const [domain, actionId] = actionEntry.split(actionDelimiter);
      expect(domain).toBe('api.example.com');
      expect(actionId).toBeTruthy();
      expect(actionId).not.toBe('act_original');
    }

    const allActions = await getActions({}, true);
    expect(allActions).toHaveLength(2);

    const originalAction = allActions.find((a) => a.action_id === 'act_original');
    expect(originalAction.agent_id).toBe(originalAgentId);

    const duplicatedAction = allActions.find((a) => a.action_id !== 'act_original');
    expect(duplicatedAction.agent_id).toBe(newAgent.id);
    expect(duplicatedAction.metadata.domain).toBe('api.example.com');
  });

  it('strips sensitive metadata fields from duplicated actions', async () => {
    const userId = await seedUser(t.db);
    const originalAgentId = 'agent_sensitive';

    await createAgent({
      id: originalAgentId,
      name: 'Sensitive Agent',
      author: userId,
      provider: 'openai',
      model: 'gpt-4',
      tools: [],
      actions: [`secure.api.com${actionDelimiter}act_secret`],
    });

    await updateAction(
      { action_id: 'act_secret', agent_id: originalAgentId, user: userId },
      {
        metadata: {
          domain: 'secure.api.com',
          api_key: 'sk-secret-key-12345',
          oauth_client_id: 'client_id_xyz',
          oauth_client_secret: 'client_secret_xyz',
        },
      },
    );

    const req = {
      params: { id: originalAgentId },
      user: { id: userId },
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await duplicateAgent(req, res);

    expect(res.status).toHaveBeenCalledWith(201);

    const allActions = await getActions({}, true);
    const duplicatedAction = allActions.find((a) => a.agent_id !== originalAgentId);

    expect(duplicatedAction.metadata.domain).toBe('secure.api.com');
    expect(duplicatedAction.metadata.api_key).toBeUndefined();
    expect(duplicatedAction.metadata.oauth_client_id).toBeUndefined();
    expect(duplicatedAction.metadata.oauth_client_secret).toBeUndefined();

    const originalAction = allActions.find((a) => a.action_id === 'act_secret');
    expect(originalAction.metadata.api_key).toBe('sk-secret-key-12345');
  });
});
