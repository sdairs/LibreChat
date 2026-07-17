import mongoose from 'mongoose';

import type { TestDb } from '~/testing';
import type { IToolCallData, ToolCallMethods } from './toolCall';

import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { createToolCallMethods } from './toolCall';
import { newId, setDbForTests } from '~/db';

let t: TestDb;
let methods: ToolCallMethods;

/** Builds a valid tool-call payload for `user`, defaulting the uuid ref columns. */
function makeData(user: string, overrides: Partial<IToolCallData> = {}): IToolCallData {
  return {
    conversationId: newId(),
    messageId: newId(),
    toolId: `tool_${newId()}`,
    user,
    result: { output: 'ok' },
    ...overrides,
  };
}

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
  methods = createToolCallMethods(mongoose);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
});

describe('createToolCall / getToolCallById', () => {
  test('creates a tool call and reads it back with a string _id and user ref', async () => {
    const user = await seedUser(t.db);
    const data = makeData(user);

    const created = await methods.createToolCall(data);
    expect(typeof created._id).toBe('string');
    expect(created.user).toBe(user);
    expect(created.toolId).toBe(data.toolId);
    expect(created.result).toEqual({ output: 'ok' });

    const fetched = await methods.getToolCallById(created._id as string);
    expect(fetched?.toolId).toBe(data.toolId);
    expect(fetched?.conversationId).toBe(data.conversationId);
  });

  test('getToolCallById returns null when absent', async () => {
    expect(await methods.getToolCallById(newId())).toBeNull();
  });
});

describe('getToolCallsByConvo / getToolCallsByMessage', () => {
  test('returns only the requesting user tool calls for a conversation', async () => {
    const userA = await seedUser(t.db);
    const userB = await seedUser(t.db);
    const conversationId = newId();

    await methods.createToolCall(makeData(userA, { conversationId }));
    await methods.createToolCall(makeData(userA, { conversationId }));
    await methods.createToolCall(makeData(userB, { conversationId }));

    const forA = await methods.getToolCallsByConvo(conversationId, userA);
    expect(forA).toHaveLength(2);
    expect(forA.every((c) => c.user === userA)).toBe(true);

    const forB = await methods.getToolCallsByConvo(conversationId, userB);
    expect(forB).toHaveLength(1);
  });

  test('fetches tool calls scoped by message and user', async () => {
    const user = await seedUser(t.db);
    const messageId = newId();
    await methods.createToolCall(makeData(user, { messageId }));
    await methods.createToolCall(makeData(user));

    const byMessage = await methods.getToolCallsByMessage(messageId, user);
    expect(byMessage).toHaveLength(1);
    expect(byMessage[0].messageId).toBe(messageId);
  });
});

describe('updateToolCall', () => {
  test('updates fields and returns the new record', async () => {
    const user = await seedUser(t.db);
    const created = await methods.createToolCall(makeData(user));

    const updated = await methods.updateToolCall(created._id as string, {
      result: { output: 'revised' },
      partIndex: 3,
    });
    expect(updated?.result).toEqual({ output: 'revised' });
    expect(updated?.partIndex).toBe(3);
  });

  test('returns null when no row matches', async () => {
    expect(await methods.updateToolCall(newId(), { partIndex: 1 })).toBeNull();
  });
});

describe('deleteToolCalls', () => {
  test('deletes by user and conversation', async () => {
    const user = await seedUser(t.db);
    const conversationId = newId();
    await methods.createToolCall(makeData(user, { conversationId }));
    await methods.createToolCall(makeData(user, { conversationId }));
    await methods.createToolCall(makeData(user));

    const result = await methods.deleteToolCalls(user, conversationId);
    expect(result).toEqual({ acknowledged: true, deletedCount: 2 });
    expect(await methods.getToolCallsByConvo(conversationId, user)).toHaveLength(0);
  });

  test('deletes all user tool calls when no conversation is given', async () => {
    const user = await seedUser(t.db);
    await methods.createToolCall(makeData(user));
    await methods.createToolCall(makeData(user));

    const result = await methods.deleteToolCalls(user);
    expect(result.deletedCount).toBe(2);
  });

  test('does not delete another user tool calls', async () => {
    const userA = await seedUser(t.db);
    const userB = await seedUser(t.db);
    await methods.createToolCall(makeData(userA));
    const bCall = await methods.createToolCall(makeData(userB));

    await methods.deleteToolCalls(userA);
    expect(await methods.getToolCallById(bCall._id as string)).not.toBeNull();
  });
});
