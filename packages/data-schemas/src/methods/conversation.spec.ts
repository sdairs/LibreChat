import { eq } from 'drizzle-orm';
import { EModelEndpoint, RetentionMode } from 'librechat-data-provider';

import type { TestDb } from '~/testing';
import type { IConversation } from '../types';
import type { ConversationMethods } from './conversation';

import { createConversationMethods } from './conversation';
import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { getInsertTenantId, newId, setDbForTests } from '~/db';
import { tenantStorage, runAsSystem } from '~/config/tenantContext';
import { chatProjects, conversations } from '~/db/schema';
import { refreshChatProjectStatsForUser } from './chatProject';
import {
  purgeConversationsFromSearch,
  searchConversationsIndex,
  syncConversationToSearch,
} from '~/clickhouse';
import { decrementTagCounts } from './conversationTag';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

/** Cross-domain collaborators (chatProject / conversationTag) are ported by concurrent agents; the
 * conversation DAL only orchestrates them, so we assert the calls via spies here. */
jest.mock('./chatProject', () => ({
  refreshChatProjectStatsForUser: jest.fn().mockResolvedValue(null),
  updateChatProjectLastConversationForUser: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('./conversationTag', () => ({
  decrementTagCounts: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('~/clickhouse', () => ({
  syncConversationToSearch: jest.fn().mockResolvedValue(undefined),
  purgeConversationsFromSearch: jest.fn().mockResolvedValue(undefined),
  searchConversationsIndex: jest.fn().mockResolvedValue([]),
}));

const refreshStatsMock = refreshChatProjectStatsForUser as jest.Mock;
const decrementTagCountsMock = decrementTagCounts as jest.Mock;
const syncConvoMock = syncConversationToSearch as jest.Mock;
const purgeConvosMock = purgeConversationsFromSearch as jest.Mock;
const searchConvosMock = searchConversationsIndex as jest.Mock;

let t: TestDb;
let methods: ConversationMethods;
let userId: string;

const getMessages = jest.fn().mockResolvedValue([]);
const deleteMessages = jest.fn().mockResolvedValue({ acknowledged: true, deletedCount: 0 });

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
  methods = createConversationMethods({ getMessages, deleteMessages });
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
  jest.clearAllMocks();
  getMessages.mockResolvedValue([]);
  deleteMessages.mockResolvedValue({ acknowledged: true, deletedCount: 0 });
  searchConvosMock.mockResolvedValue([]);
  userId = await seedUser(t.db);
});

/** Inserts a conversation row directly (bypassing the DAL) for read/list fixtures. */
async function insertConvo(
  overrides: Partial<typeof conversations.$inferInsert> = {},
): Promise<typeof conversations.$inferSelect> {
  const [row] = await t.db
    .insert(conversations)
    .values({
      id: newId(),
      conversationId: overrides.conversationId ?? newId(),
      userId: overrides.userId ?? userId,
      tenantId: getInsertTenantId(),
      ...overrides,
    })
    .returning();
  return row;
}

/** Reads a single conversation row by its client-facing id. */
async function selectConvo(
  conversationId: string,
): Promise<typeof conversations.$inferSelect | undefined> {
  const [row] = await t.db
    .select()
    .from(conversations)
    .where(eq(conversations.conversationId, conversationId))
    .limit(1);
  return row;
}

/** Inserts a chat project owned by `owner` (defaults to the seeded user). */
async function insertProject(name: string, owner: string = userId): Promise<string> {
  const id = newId();
  await t.db
    .insert(chatProjects)
    .values({ id, name, userId: owner, tenantId: getInsertTenantId() });
  return id;
}

const saveConvo = (...args: Parameters<ConversationMethods['saveConvo']>) =>
  methods.saveConvo(...args) as Promise<IConversation | null>;
const getConvo = (...args: Parameters<ConversationMethods['getConvo']>) =>
  methods.getConvo(...args);
const getConvoRetention = (...args: Parameters<ConversationMethods['getConvoRetention']>) =>
  methods.getConvoRetention(...args);
const getConvoTitle = (...args: Parameters<ConversationMethods['getConvoTitle']>) =>
  methods.getConvoTitle(...args);
const getConvoFiles = (...args: Parameters<ConversationMethods['getConvoFiles']>) =>
  methods.getConvoFiles(...args);
const deleteConvos = (...args: Parameters<ConversationMethods['deleteConvos']>) =>
  methods.deleteConvos(...args);
const getConvosByCursor = (...args: Parameters<ConversationMethods['getConvosByCursor']>) =>
  methods.getConvosByCursor(...args);
const getConvosQueried = (...args: Parameters<ConversationMethods['getConvosQueried']>) =>
  methods.getConvosQueried(...args);
const deleteNullOrEmptyConversations = (
  ...args: Parameters<ConversationMethods['deleteNullOrEmptyConversations']>
) => methods.deleteNullOrEmptyConversations(...args);
const searchConversation = (...args: Parameters<ConversationMethods['searchConversation']>) =>
  methods.searchConversation(...args);

describe('Conversation Operations', () => {
  let mockCtx: {
    userId: string;
    isTemporary?: boolean;
    interfaceConfig?: { temporaryChatRetention?: number; retentionMode?: RetentionMode };
  };
  let mockConversationData: {
    conversationId: string;
    title: string;
    endpoint: string;
  };

  beforeEach(() => {
    mockCtx = {
      userId,
      interfaceConfig: { temporaryChatRetention: 24 },
    };
    mockConversationData = {
      conversationId: newId(),
      title: 'Test Conversation',
      endpoint: EModelEndpoint.openAI,
    };
  });

  describe('saveConvo', () => {
    it('should save a conversation for an authenticated user', async () => {
      const result = await saveConvo(mockCtx, mockConversationData);

      expect(result?.conversationId).toBe(mockConversationData.conversationId);
      expect(result?.user).toBe(userId);
      expect(result?.title).toBe('Test Conversation');
      expect(result?.endpoint).toBe(EModelEndpoint.openAI);

      const savedConvo = await selectConvo(mockConversationData.conversationId);
      expect(savedConvo).toBeTruthy();
      expect(savedConvo?.title).toBe('Test Conversation');
    });

    it('routes non-promoted preset fields into the settings JSONB bag', async () => {
      await saveConvo(mockCtx, {
        ...mockConversationData,
        temperature: 0.7,
        promptPrefix: 'be concise',
      });

      const row = await selectConvo(mockConversationData.conversationId);
      expect(row?.settings).toEqual({ temperature: 0.7, promptPrefix: 'be concise' });
      /** The merged read contract surfaces settings at the top level. */
      const doc = await getConvo(userId, mockConversationData.conversationId);
      expect((doc as unknown as { temperature?: number }).temperature).toBe(0.7);
      expect((doc as unknown as { promptPrefix?: string }).promptPrefix).toBe('be concise');
    });

    it('round-trips a full conversation payload through save → get', async () => {
      const payload = {
        ...mockConversationData,
        model: 'gpt-4o',
        temperature: 0.5,
        top_p: 0.9,
        maxContextTokens: 4096,
        greeting: 'hello',
        tags: ['a', 'b'],
      };
      const saved = await saveConvo(mockCtx, payload);
      const fetched = await getConvo(userId, mockConversationData.conversationId);

      for (const key of Object.keys(payload) as Array<keyof typeof payload>) {
        expect((saved as unknown as Record<string, unknown>)[key]).toEqual(payload[key]);
        expect((fetched as unknown as Record<string, unknown>)[key]).toEqual(payload[key]);
      }
      expect(saved?.user).toBe(userId);
      expect(fetched?.user).toBe(userId);
    });

    it('should handle newConversationId when provided', async () => {
      const newConversationId = newId();
      const result = await saveConvo(mockCtx, {
        ...mockConversationData,
        newConversationId,
      });

      expect(result?.conversationId).toBe(newConversationId);
    });

    it('refreshes project stats when archiving a project conversation', async () => {
      const chatProjectId = await insertProject('Project Stats');
      const firstConversationId = newId();
      const secondConversationId = newId();

      await saveConvo(mockCtx, {
        conversationId: firstConversationId,
        title: 'First',
        endpoint: EModelEndpoint.openAI,
        chatProjectId,
      });
      await saveConvo(mockCtx, {
        conversationId: secondConversationId,
        title: 'Second',
        endpoint: EModelEndpoint.openAI,
        chatProjectId,
      });
      refreshStatsMock.mockClear();

      await saveConvo(mockCtx, {
        conversationId: secondConversationId,
        isArchived: true,
      });

      expect(refreshStatsMock).toHaveBeenCalledWith(userId, chatProjectId);
    });

    it('bulkSaveConvos keeps owned project ids and strips orphan ones', async () => {
      const ownedId = await insertProject('Bulk Project');
      const orphanId = newId();
      const ownedConvoId = newId();
      const orphanConvoId = newId();

      await methods.bulkSaveConvos([
        {
          conversationId: ownedConvoId,
          user: userId,
          endpoint: EModelEndpoint.openAI,
          chatProjectId: ownedId,
        },
        {
          conversationId: orphanConvoId,
          user: userId,
          endpoint: EModelEndpoint.openAI,
          chatProjectId: orphanId,
        },
      ]);

      const ownedConvo = await selectConvo(ownedConvoId);
      const orphanConvo = await selectConvo(orphanConvoId);

      expect(ownedConvo?.chatProjectId).toBe(ownedId);
      expect(orphanConvo?.chatProjectId).toBeNull();
      expect(refreshStatsMock).toHaveBeenCalledWith(userId, ownedId);
    });

    it('refreshes both projects when a save moves a conversation between them', async () => {
      const projectAId = await insertProject('Project A');
      const projectBId = await insertProject('Project B');
      const conversationId = newId();

      await saveConvo(mockCtx, {
        conversationId,
        title: 'Moving',
        endpoint: EModelEndpoint.openAI,
        chatProjectId: projectAId,
      });
      refreshStatsMock.mockClear();
      await saveConvo(mockCtx, {
        conversationId,
        endpoint: EModelEndpoint.openAI,
        chatProjectId: projectBId,
      });

      expect(refreshStatsMock).toHaveBeenCalledWith(userId, projectAId);
      expect(refreshStatsMock).toHaveBeenCalledWith(userId, projectBId);
    });

    it('bulkSaveConvos refreshes the project a conversation leaves', async () => {
      const projectAId = await insertProject('Bulk Project A');
      const projectBId = await insertProject('Bulk Project B');
      const conversationId = newId();

      await saveConvo(mockCtx, {
        conversationId,
        title: 'Bulk Moving',
        endpoint: EModelEndpoint.openAI,
        chatProjectId: projectAId,
      });
      refreshStatsMock.mockClear();
      await methods.bulkSaveConvos([
        {
          conversationId,
          user: userId,
          endpoint: EModelEndpoint.openAI,
          chatProjectId: projectBId,
        },
      ]);

      expect(refreshStatsMock).toHaveBeenCalledWith(userId, projectAId);
      expect(refreshStatsMock).toHaveBeenCalledWith(userId, projectBId);
    });

    it('should not create a conversation when noUpsert is true and conversation does not exist', async () => {
      const nonExistentId = newId();
      const result = await saveConvo(
        mockCtx,
        { conversationId: nonExistentId, title: 'Ghost Title' },
        { noUpsert: true },
      );

      expect(result).toBeNull();
      expect(await selectConvo(nonExistentId)).toBeUndefined();
    });

    it('should update an existing conversation when noUpsert is true', async () => {
      await saveConvo(mockCtx, mockConversationData);

      const result = await saveConvo(
        mockCtx,
        { conversationId: mockConversationData.conversationId, title: 'Updated Title' },
        { noUpsert: true },
      );

      expect(result).not.toBeNull();
      expect(result?.title).toBe('Updated Title');
      expect(result?.conversationId).toBe(mockConversationData.conversationId);
    });

    it('should still upsert by default when noUpsert is not provided', async () => {
      const id = newId();
      const result = await saveConvo(mockCtx, {
        conversationId: id,
        title: 'New Conversation',
        endpoint: EModelEndpoint.openAI,
      });

      expect(result).not.toBeNull();
      expect(result?.conversationId).toBe(id);
      expect(result?.title).toBe('New Conversation');
    });

    it('should handle unsetFields metadata for a settings key', async () => {
      await saveConvo(mockCtx, { ...mockConversationData, promptPrefix: 'keep me' });

      await saveConvo(
        mockCtx,
        { conversationId: mockConversationData.conversationId, title: 'Test Conversation' },
        { unsetFields: { promptPrefix: 1 } },
      );

      const row = await selectConvo(mockConversationData.conversationId);
      expect(row?.settings ?? {}).not.toHaveProperty('promptPrefix');
    });

    it('should set createdAt from metadata only on insert', async () => {
      const firstAnchor = new Date('2024-02-03T04:05:06.000Z');
      const secondAnchor = new Date('2025-02-03T04:05:06.000Z');

      const firstSave = await saveConvo(mockCtx, mockConversationData, {
        createdAtOnInsert: firstAnchor,
      });
      const secondSave = await saveConvo(
        mockCtx,
        { ...mockConversationData, title: 'Updated title' },
        { createdAtOnInsert: secondAnchor },
      );

      expect(new Date(firstSave?.createdAt ?? 0).toISOString()).toBe(firstAnchor.toISOString());
      expect(new Date(secondSave?.createdAt ?? 0).toISOString()).toBe(firstAnchor.toISOString());
      expect(secondSave?.title).toBe('Updated title');
    });

    it('syncs the saved conversation to search from the RETURNING row', async () => {
      await saveConvo(mockCtx, mockConversationData);
      expect(syncConvoMock).toHaveBeenCalledTimes(1);
      const doc = syncConvoMock.mock.calls[0][0];
      expect(doc.conversationId).toBe(mockConversationData.conversationId);
      expect(doc.title).toBe('Test Conversation');
      expect(doc.isTemporary).toBe(false);
    });
  });

  describe('isTemporary conversation handling', () => {
    it('should save a conversation with expiredAt when isTemporary is true', async () => {
      mockCtx.interfaceConfig = { temporaryChatRetention: 24 };
      mockCtx.isTemporary = true;

      const beforeSave = new Date();
      const result = await saveConvo(mockCtx, mockConversationData);
      const afterSave = new Date();

      expect(result?.conversationId).toBe(mockConversationData.conversationId);
      expect(result?.expiredAt).toBeInstanceOf(Date);

      const expectedExpirationTime = new Date(beforeSave.getTime() + 24 * 60 * 60 * 1000);
      const actualExpirationTime = new Date(result?.expiredAt ?? 0);

      expect(actualExpirationTime.getTime()).toBeGreaterThanOrEqual(
        expectedExpirationTime.getTime() - 1000,
      );
      expect(actualExpirationTime.getTime()).toBeLessThanOrEqual(
        new Date(afterSave.getTime() + 24 * 60 * 60 * 1000 + 1000).getTime(),
      );
    });

    it('should save a conversation without expiredAt when isTemporary is false', async () => {
      mockCtx.isTemporary = false;
      const result = await saveConvo(mockCtx, mockConversationData);
      expect(result?.conversationId).toBe(mockConversationData.conversationId);
      expect(result?.expiredAt).toBeNull();
    });

    it('should save a conversation without expiredAt when isTemporary is not provided', async () => {
      mockCtx.isTemporary = undefined;
      const result = await saveConvo(mockCtx, mockConversationData);
      expect(result?.conversationId).toBe(mockConversationData.conversationId);
      expect(result?.expiredAt).toBeUndefined();
    });

    it('should use custom retention period from config', async () => {
      mockCtx.interfaceConfig = { temporaryChatRetention: 48 };
      mockCtx.isTemporary = true;

      const beforeSave = new Date();
      const result = await saveConvo(mockCtx, mockConversationData);

      const expectedExpirationTime = new Date(beforeSave.getTime() + 48 * 60 * 60 * 1000);
      const actualExpirationTime = new Date(result?.expiredAt ?? 0);

      expect(actualExpirationTime.getTime()).toBeGreaterThanOrEqual(
        expectedExpirationTime.getTime() - 1000,
      );
      expect(actualExpirationTime.getTime()).toBeLessThanOrEqual(
        expectedExpirationTime.getTime() + 1000,
      );
    });

    it('should handle minimum retention period (1 hour)', async () => {
      mockCtx.interfaceConfig = { temporaryChatRetention: 0.5 };
      mockCtx.isTemporary = true;

      const beforeSave = new Date();
      const result = await saveConvo(mockCtx, mockConversationData);

      const expectedExpirationTime = new Date(beforeSave.getTime() + 1 * 60 * 60 * 1000);
      const actualExpirationTime = new Date(result?.expiredAt ?? 0);

      expect(actualExpirationTime.getTime()).toBeGreaterThanOrEqual(
        expectedExpirationTime.getTime() - 1000,
      );
      expect(actualExpirationTime.getTime()).toBeLessThanOrEqual(
        expectedExpirationTime.getTime() + 1000,
      );
    });

    it('should handle maximum retention period (8760 hours)', async () => {
      mockCtx.interfaceConfig = { temporaryChatRetention: 10000 };
      mockCtx.isTemporary = true;

      const beforeSave = new Date();
      const result = await saveConvo(mockCtx, mockConversationData);

      const expectedExpirationTime = new Date(beforeSave.getTime() + 8760 * 60 * 60 * 1000);
      const actualExpirationTime = new Date(result?.expiredAt ?? 0);

      expect(actualExpirationTime.getTime()).toBeGreaterThanOrEqual(
        expectedExpirationTime.getTime() - 1000,
      );
      expect(actualExpirationTime.getTime()).toBeLessThanOrEqual(
        expectedExpirationTime.getTime() + 1000,
      );
    });

    it('should handle missing config gracefully', async () => {
      mockCtx.interfaceConfig = undefined;
      mockCtx.isTemporary = true;

      const beforeSave = new Date();
      const result = await saveConvo(mockCtx, mockConversationData);
      const afterSave = new Date();

      expect(result?.conversationId).toBe(mockConversationData.conversationId);
      expect(result?.expiredAt).toBeInstanceOf(Date);

      const expectedExpirationTime = new Date(beforeSave.getTime() + 720 * 60 * 60 * 1000);
      const actualExpirationTime = new Date(result?.expiredAt ?? 0);

      expect(actualExpirationTime.getTime()).toBeGreaterThanOrEqual(
        expectedExpirationTime.getTime() - 1000,
      );
      expect(actualExpirationTime.getTime()).toBeLessThanOrEqual(
        new Date(afterSave.getTime() + 720 * 60 * 60 * 1000 + 1000).getTime(),
      );
    });

    it('should update expiredAt when saving existing temporary conversation', async () => {
      mockCtx.interfaceConfig = { temporaryChatRetention: 24 };
      mockCtx.isTemporary = true;
      const firstSave = await saveConvo(mockCtx, mockConversationData);
      const originalExpiredAt = firstSave?.expiredAt ?? new Date(0);

      await new Promise((resolve) => setTimeout(resolve, 100));

      const secondSave = await saveConvo(mockCtx, {
        ...mockConversationData,
        title: 'Updated Title',
      });

      expect(secondSave?.title).toBe('Updated Title');
      expect(secondSave?.expiredAt).toBeInstanceOf(Date);
      expect(new Date(secondSave?.expiredAt ?? 0).getTime()).toBeGreaterThan(
        new Date(originalExpiredAt).getTime(),
      );
    });

    it('should preserve temporary retention when saving without isTemporary', async () => {
      mockCtx.interfaceConfig = { temporaryChatRetention: 24 };
      mockCtx.isTemporary = true;
      const firstSave = await saveConvo(mockCtx, mockConversationData);
      const originalExpiredAt = firstSave?.expiredAt;

      mockCtx.isTemporary = undefined;
      const secondSave = await saveConvo(mockCtx, {
        ...mockConversationData,
        title: 'Updated Title',
      });

      expect(secondSave?.title).toBe('Updated Title');
      expect(secondSave?.isTemporary).toBe(true);
      expect(secondSave?.expiredAt).toEqual(originalExpiredAt);
    });

    it('should not set expiredAt when updating non-temporary conversation', async () => {
      mockCtx.isTemporary = false;
      const firstSave = await saveConvo(mockCtx, mockConversationData);
      expect(firstSave?.expiredAt).toBeNull();

      mockCtx.isTemporary = undefined;
      const secondSave = await saveConvo(mockCtx, {
        ...mockConversationData,
        title: 'Updated Title',
      });

      expect(secondSave?.title).toBe('Updated Title');
      expect(secondSave?.expiredAt).toBeNull();
    });

    it('should set expiredAt for non-temporary conversation when retentionMode is ALL', async () => {
      mockCtx.isTemporary = false;
      mockCtx.interfaceConfig = { temporaryChatRetention: 24, retentionMode: RetentionMode.ALL };
      const result = await saveConvo(mockCtx, mockConversationData);
      expect(result?.expiredAt).toBeInstanceOf(Date);
      expect(result?.isTemporary).toBe(false);
    });

    it('should mark retained conversation non-temporary when retentionMode is ALL and isTemporary is omitted', async () => {
      mockCtx.isTemporary = undefined;
      mockCtx.interfaceConfig = { temporaryChatRetention: 24, retentionMode: RetentionMode.ALL };

      const result = await saveConvo(mockCtx, mockConversationData);

      expect(result?.expiredAt).toBeInstanceOf(Date);
      expect(result?.isTemporary).toBe(false);
    });

    it('should preserve existing temporary flag when retentionMode is ALL and isTemporary is omitted', async () => {
      mockCtx.isTemporary = true;
      mockCtx.interfaceConfig = { temporaryChatRetention: 24, retentionMode: RetentionMode.ALL };

      const firstSave = await saveConvo(mockCtx, mockConversationData);

      mockCtx.isTemporary = undefined;
      const secondSave = await saveConvo(mockCtx, {
        ...mockConversationData,
        title: 'Updated Title',
      });

      expect(firstSave?.isTemporary).toBe(true);
      expect(secondSave?.title).toBe('Updated Title');
      expect(secondSave?.isTemporary).toBe(true);
      expect(secondSave?.expiredAt).toBeInstanceOf(Date);
    });

    it('should not set expiredAt when retentionMode is temporary and not isTemporary', async () => {
      mockCtx.isTemporary = false;
      mockCtx.interfaceConfig = {
        temporaryChatRetention: 24,
        retentionMode: RetentionMode.TEMPORARY,
      };
      const result = await saveConvo(mockCtx, mockConversationData);
      expect(result?.expiredAt).toBeNull();
      expect(result?.isTemporary).toBe(false);
    });

    it('should filter out temporary/expired conversations in getConvosByCursor', async () => {
      const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
      const past = new Date(Date.now() - 60 * 60 * 1000);

      const visibleA = await insertConvo({
        title: 'Non-temporary future expiry',
        endpoint: EModelEndpoint.openAI,
        isTemporary: false,
        expiredAt: future,
      });
      const visibleB = await insertConvo({
        title: 'Non-temporary no expiry',
        endpoint: EModelEndpoint.openAI,
        isTemporary: false,
        expiredAt: null,
      });
      const visibleC = await insertConvo({
        title: 'Another non-temporary',
        endpoint: EModelEndpoint.openAI,
        isTemporary: false,
      });
      const expired = await insertConvo({
        title: 'Expired retained',
        endpoint: EModelEndpoint.openAI,
        isTemporary: false,
        expiredAt: past,
      });
      const temporary = await insertConvo({
        title: 'Temporary',
        endpoint: EModelEndpoint.openAI,
        isTemporary: true,
        expiredAt: future,
      });

      const result = await getConvosByCursor(userId);

      const convoIds = result.conversations.map((c) => c.conversationId);
      expect(convoIds).toHaveLength(3);
      expect(convoIds).toContain(visibleA.conversationId);
      expect(convoIds).toContain(visibleB.conversationId);
      expect(convoIds).toContain(visibleC.conversationId);
      expect(convoIds).not.toContain(expired.conversationId);
      expect(convoIds).not.toContain(temporary.conversationId);
    });

    it('should filter out temporary/expired conversations in getConvosQueried', async () => {
      const future = new Date(Date.now() + 24 * 60 * 60 * 1000);
      const past = new Date(Date.now() - 60 * 60 * 1000);

      const visibleA = await insertConvo({
        title: 'Non-temporary future expiry',
        endpoint: EModelEndpoint.openAI,
        isTemporary: false,
        expiredAt: future,
      });
      const visibleB = await insertConvo({
        title: 'Non-temporary no expiry',
        endpoint: EModelEndpoint.openAI,
        isTemporary: false,
      });
      const expired = await insertConvo({
        title: 'Expired retained',
        endpoint: EModelEndpoint.openAI,
        isTemporary: false,
        expiredAt: past,
      });
      const temporary = await insertConvo({
        title: 'Temporary',
        endpoint: EModelEndpoint.openAI,
        isTemporary: true,
        expiredAt: future,
      });

      const convoIds = [visibleA, visibleB, expired, temporary].map((c) => ({
        conversationId: c.conversationId,
      }));

      const result = await getConvosQueried(userId, convoIds);

      const resultIds = result.conversations.map((c) => c.conversationId);
      expect(resultIds).toHaveLength(2);
      expect(resultIds).toContain(visibleA.conversationId);
      expect(resultIds).toContain(visibleB.conversationId);
      expect(result.convoMap[visibleA.conversationId]).toBeDefined();
      expect(result.convoMap[visibleB.conversationId]).toBeDefined();
      expect(result.convoMap[expired.conversationId]).toBeUndefined();
      expect(result.convoMap[temporary.conversationId]).toBeUndefined();
    });
  });

  describe('searchConversation', () => {
    it('should find a conversation by conversationId', async () => {
      await insertConvo({
        conversationId: mockConversationData.conversationId,
        title: 'Test',
        endpoint: EModelEndpoint.openAI,
      });

      const result = await searchConversation(mockConversationData.conversationId);

      expect(result).toBeTruthy();
      expect(result!.conversationId).toBe(mockConversationData.conversationId);
      expect(result!.user).toBe(userId);
      expect((result as unknown as { title?: string }).title).toBeUndefined();
    });

    it('should return null if conversation not found', async () => {
      const result = await searchConversation(newId());
      expect(result).toBeNull();
    });
  });

  describe('getConvo', () => {
    it('should retrieve a conversation for a user', async () => {
      await insertConvo({
        conversationId: mockConversationData.conversationId,
        title: 'Test Conversation',
        endpoint: EModelEndpoint.openAI,
      });

      const result = await getConvo(userId, mockConversationData.conversationId);

      expect(result!.conversationId).toBe(mockConversationData.conversationId);
      expect(result!.user).toBe(userId);
      expect(result!.title).toBe('Test Conversation');
    });

    it('should return null if conversation not found', async () => {
      const result = await getConvo(userId, newId());
      expect(result).toBeNull();
    });
  });

  describe('getConvoRetention', () => {
    it('should retrieve only retention fields for a user conversation', async () => {
      await insertConvo({
        conversationId: mockConversationData.conversationId,
        title: 'Test Conversation',
        endpoint: EModelEndpoint.openAI,
        expiredAt: new Date('2030-01-01T00:00:00.000Z'),
      });

      const result = await getConvoRetention(userId, mockConversationData.conversationId);

      expect(result?.expiredAt).toEqual(new Date('2030-01-01T00:00:00.000Z'));
      expect(result).not.toHaveProperty('title');
      expect(result).not.toHaveProperty('messages');
    });
  });

  describe('getConvoTitle', () => {
    it('should return the conversation title', async () => {
      await insertConvo({
        conversationId: mockConversationData.conversationId,
        title: 'Test Title',
        endpoint: EModelEndpoint.openAI,
      });

      const result = await getConvoTitle(userId, mockConversationData.conversationId);
      expect(result).toBe('Test Title');
    });

    it('should return null if conversation has an empty title', async () => {
      await insertConvo({
        conversationId: mockConversationData.conversationId,
        title: '',
        endpoint: EModelEndpoint.openAI,
      });

      const result = await getConvoTitle(userId, mockConversationData.conversationId);
      expect(result).toBeNull();
    });

    it('should return "New Chat" if conversation not found', async () => {
      const result = await getConvoTitle(userId, newId());
      expect(result).toBe('New Chat');
    });
  });

  describe('getConvoFiles', () => {
    it('should return conversation files', async () => {
      const files = [newId(), newId()];
      await insertConvo({
        conversationId: mockConversationData.conversationId,
        endpoint: EModelEndpoint.openAI,
        files,
      });

      const result = await getConvoFiles(mockConversationData.conversationId);
      expect(result).toEqual(files);
    });

    it('should return empty array if no files', async () => {
      await insertConvo({
        conversationId: mockConversationData.conversationId,
        endpoint: EModelEndpoint.openAI,
      });

      const result = await getConvoFiles(mockConversationData.conversationId);
      expect(result).toEqual([]);
    });

    it('should return empty array if conversation not found', async () => {
      const result = await getConvoFiles(newId());
      expect(result).toEqual([]);
    });
  });

  describe('deleteConvos', () => {
    it('should delete conversations and associated messages', async () => {
      await insertConvo({
        conversationId: mockConversationData.conversationId,
        title: 'To Delete',
        endpoint: EModelEndpoint.openAI,
      });

      deleteMessages.mockResolvedValue({ acknowledged: true, deletedCount: 5 });

      const result = await deleteConvos(userId, {
        conversationId: mockConversationData.conversationId,
      });

      expect(result.deletedCount).toBe(1);
      expect(result.messages.deletedCount).toBe(5);
      expect(deleteMessages).toHaveBeenCalledWith({
        conversationIds: [mockConversationData.conversationId],
        user: userId,
      });
      expect(purgeConvosMock).toHaveBeenCalledWith([mockConversationData.conversationId]);
      expect(await selectConvo(mockConversationData.conversationId)).toBeUndefined();
    });

    it('should throw error if no conversations found', async () => {
      await expect(deleteConvos(userId, { conversationId: newId() })).rejects.toThrow(
        'Conversation not found or already deleted.',
      );
    });

    it('decrements every distinct tag on the deleted conversation', async () => {
      const convoId = newId();
      await insertConvo({
        conversationId: convoId,
        endpoint: EModelEndpoint.openAI,
        tags: ['work', 'personal'],
      });

      await deleteConvos(userId, { conversationId: convoId });

      expect(decrementTagCountsMock).toHaveBeenCalledWith(userId, ['work', 'personal']);
    });

    it('decrements a shared tag once per deleted conversation when clearing all', async () => {
      await insertConvo({ endpoint: EModelEndpoint.openAI, tags: ['work'] });
      await insertConvo({ endpoint: EModelEndpoint.openAI, tags: ['work'] });

      await deleteConvos(userId, {});

      expect(decrementTagCountsMock).toHaveBeenCalledWith(userId, ['work', 'work']);
    });

    it('does not double-decrement duplicate tag entries within one conversation', async () => {
      const convoId = newId();
      await insertConvo({
        conversationId: convoId,
        endpoint: EModelEndpoint.openAI,
        tags: ['work', 'work'],
      });

      await deleteConvos(userId, { conversationId: convoId });

      expect(decrementTagCountsMock).toHaveBeenCalledWith(userId, ['work']);
    });

    it('does not delete or decrement tags for another user', async () => {
      const otherUser = await seedUser(t.db);
      const otherConvoId = newId();
      await insertConvo({
        conversationId: otherConvoId,
        userId: otherUser,
        endpoint: EModelEndpoint.openAI,
        tags: ['work'],
      });

      await expect(deleteConvos(userId, { conversationId: otherConvoId })).rejects.toThrow(
        'Conversation not found or already deleted.',
      );
      expect(decrementTagCountsMock).not.toHaveBeenCalled();
      expect(await selectConvo(otherConvoId)).toBeTruthy();
    });

    it('does not decrement tag counts when nothing was deleted (atomic delete)', async () => {
      await expect(deleteConvos(userId, { conversationId: newId() })).rejects.toThrow(
        'Conversation not found or already deleted.',
      );
      expect(decrementTagCountsMock).not.toHaveBeenCalled();
    });

    it('still decrements tag counts AND returns the deleted ids when message deletion fails', async () => {
      const convoId = newId();
      await insertConvo({
        conversationId: convoId,
        endpoint: EModelEndpoint.openAI,
        tags: ['work'],
      });

      deleteMessages.mockRejectedValueOnce(new Error('message cleanup failed'));

      const result = await deleteConvos(userId, { conversationId: convoId });
      expect(result.deletedCount).toBe(1);
      expect(result.conversationIds).toEqual([convoId]);
      expect(result.messages.deletedCount).toBe(0);
      expect(decrementTagCountsMock).toHaveBeenCalledWith(userId, ['work']);
      expect(await selectConvo(convoId)).toBeUndefined();
    });
  });

  describe('deleteNullOrEmptyConversations', () => {
    it('sweeps only orphaned messages; conversation_id is NOT NULL so no convo is deleted', async () => {
      await insertConvo({
        conversationId: mockConversationData.conversationId,
        endpoint: EModelEndpoint.openAI,
      });

      deleteMessages.mockResolvedValue({ acknowledged: true, deletedCount: 0 });

      const result = await deleteNullOrEmptyConversations();

      expect(result.conversations.deletedCount).toBe(0);
      expect(result.messages.deletedCount).toBe(0);
      expect(deleteMessages).toHaveBeenCalledWith({ nullOrEmptyConversationId: true });
      expect(await selectConvo(mockConversationData.conversationId)).toBeTruthy();
    });
  });

  describe('Error Handling', () => {
    it('should return an error object when saveConvo hits a database error', async () => {
      const result = (await saveConvo(mockCtx, {
        conversationId: 'not-a-valid-uuid',
        title: 'Broken',
      })) as unknown as { message: string };

      expect(result).toEqual({ message: 'Error saving conversation' });
    });
  });

  describe('getConvosByCursor pagination', () => {
    const createConvoWithTimestamps = async (index: number, createdAt: Date, updatedAt: Date) =>
      insertConvo({
        title: `Conversation ${index}`,
        endpoint: EModelEndpoint.openAI,
        isArchived: false,
        expiredAt: null,
        createdAt,
        updatedAt,
      });

    it('should not skip conversations at page boundaries', async () => {
      const baseTime = new Date('2026-01-01T00:00:00.000Z');
      for (let i = 0; i < 30; i++) {
        const updatedAt = new Date(baseTime.getTime() - i * 60000);
        await createConvoWithTimestamps(i, updatedAt, updatedAt);
      }

      const page1 = await getConvosByCursor(userId, { limit: 25 });
      expect(page1.conversations).toHaveLength(25);
      expect(page1.nextCursor).toBeTruthy();

      const page2 = await getConvosByCursor(userId, { limit: 25, cursor: page1.nextCursor });
      expect(page2.conversations).toHaveLength(5);
      expect(page2.nextCursor).toBeNull();

      const allIds = [
        ...page1.conversations.map((c) => c.conversationId),
        ...page2.conversations.map((c) => c.conversationId),
      ];
      expect(new Set(allIds).size).toBe(30);
      expect(allIds.length).toBe(30);
    });

    it('should include conversation at exact page boundary (item 26)', async () => {
      const baseTime = new Date('2026-01-01T12:00:00.000Z');
      const convos: Array<typeof conversations.$inferSelect> = [];
      for (let i = 0; i < 26; i++) {
        const updatedAt = new Date(baseTime.getTime() - i * 60000);
        convos.push(await createConvoWithTimestamps(i, updatedAt, updatedAt));
      }
      const item26 = convos[25];

      const page1 = await getConvosByCursor(userId, { limit: 25 });
      expect(page1.conversations).toHaveLength(25);
      expect(page1.conversations.map((c) => c.conversationId)).not.toContain(item26.conversationId);

      const page2 = await getConvosByCursor(userId, { limit: 25, cursor: page1.nextCursor });
      expect(page2.conversations).toHaveLength(1);
      expect(page2.conversations[0].conversationId).toBe(item26.conversationId);
    });

    it('should sort by updatedAt DESC by default', async () => {
      const convo1 = await createConvoWithTimestamps(
        1,
        new Date('2026-01-01T00:00:00.000Z'),
        new Date('2026-01-03T00:00:00.000Z'),
      );
      const convo2 = await createConvoWithTimestamps(
        2,
        new Date('2026-01-02T00:00:00.000Z'),
        new Date('2026-01-02T00:00:00.000Z'),
      );
      const convo3 = await createConvoWithTimestamps(
        3,
        new Date('2026-01-03T00:00:00.000Z'),
        new Date('2026-01-01T00:00:00.000Z'),
      );

      const result = await getConvosByCursor(userId);
      expect(result.conversations).toHaveLength(3);
      expect(result.conversations[0].conversationId).toBe(convo1.conversationId);
      expect(result.conversations[1].conversationId).toBe(convo2.conversationId);
      expect(result.conversations[2].conversationId).toBe(convo3.conversationId);
    });

    it('should handle conversations with same updatedAt (id tiebreaker)', async () => {
      const sameTime = new Date('2026-01-01T12:00:00.000Z');
      const convo1 = await createConvoWithTimestamps(1, sameTime, sameTime);
      const convo2 = await createConvoWithTimestamps(2, sameTime, sameTime);
      const convo3 = await createConvoWithTimestamps(3, sameTime, sameTime);

      const result = await getConvosByCursor(userId);
      expect(result.conversations).toHaveLength(3);
      const ids = result.conversations.map((c) => c.conversationId);
      expect(ids).toContain(convo1.conversationId);
      expect(ids).toContain(convo2.conversationId);
      expect(ids).toContain(convo3.conversationId);
    });

    it('paginates the full set with an id tiebreaker across identical timestamps', async () => {
      const sameTime = new Date('2026-01-01T12:00:00.000Z');
      for (let i = 0; i < 30; i++) {
        await createConvoWithTimestamps(i, sameTime, sameTime);
      }

      const page1 = await getConvosByCursor(userId, { limit: 25 });
      const page2 = await getConvosByCursor(userId, { limit: 25, cursor: page1.nextCursor });

      const allIds = [
        ...page1.conversations.map((c) => c.conversationId),
        ...page2.conversations.map((c) => c.conversationId),
      ];
      expect(new Set(allIds).size).toBe(30);
    });

    it('should correctly decode and use cursor for pagination', async () => {
      const baseTime = new Date('2026-01-01T00:00:00.000Z');
      for (let i = 0; i < 30; i++) {
        const updatedAt = new Date(baseTime.getTime() - i * 60000);
        await createConvoWithTimestamps(i, updatedAt, updatedAt);
      }

      const page1 = await getConvosByCursor(userId, { limit: 25 });
      const decodedCursor = JSON.parse(
        Buffer.from(page1.nextCursor as string, 'base64').toString(),
      );
      const lastReturnedItem = page1.conversations[24];

      expect(new Date(decodedCursor.primary).getTime()).toBe(
        new Date(lastReturnedItem.updatedAt ?? 0).getTime(),
      );
      expect(decodedCursor.id).toBeTruthy();
    });

    it('should support sortBy createdAt when explicitly requested', async () => {
      const convo1 = await createConvoWithTimestamps(
        1,
        new Date('2026-01-03T00:00:00.000Z'),
        new Date('2026-01-01T00:00:00.000Z'),
      );
      const convo2 = await createConvoWithTimestamps(
        2,
        new Date('2026-01-01T00:00:00.000Z'),
        new Date('2026-01-03T00:00:00.000Z'),
      );

      const result = await getConvosByCursor(userId, { sortBy: 'createdAt' });
      expect(result.conversations).toHaveLength(2);
      expect(result.conversations[0].conversationId).toBe(convo1.conversationId);
      expect(result.conversations[1].conversationId).toBe(convo2.conversationId);
    });

    it('should handle empty result set gracefully', async () => {
      const result = await getConvosByCursor(userId);
      expect(result.conversations).toHaveLength(0);
      expect(result.nextCursor).toBeNull();
    });

    it('should handle exactly limit number of conversations (no next page)', async () => {
      const baseTime = new Date('2026-01-01T00:00:00.000Z');
      for (let i = 0; i < 25; i++) {
        const updatedAt = new Date(baseTime.getTime() - i * 60000);
        await createConvoWithTimestamps(i, updatedAt, updatedAt);
      }

      const result = await getConvosByCursor(userId, { limit: 25 });
      expect(result.conversations).toHaveLength(25);
      expect(result.nextCursor).toBeNull();
    });

    it('routes a search query through searchConversationsIndex then hydrates from PG', async () => {
      const matching = await insertConvo({
        title: 'Matched by search',
        endpoint: EModelEndpoint.openAI,
      });
      await insertConvo({ title: 'Unmatched', endpoint: EModelEndpoint.openAI });
      searchConvosMock.mockResolvedValue([matching.conversationId]);

      const result = await getConvosByCursor(userId, { search: 'matched' });

      expect(searchConvosMock).toHaveBeenCalledWith('matched', { user: userId });
      expect(result.conversations).toHaveLength(1);
      expect(result.conversations[0].conversationId).toBe(matching.conversationId);
    });

    it('returns an empty page when search matches nothing', async () => {
      await insertConvo({ title: 'Present', endpoint: EModelEndpoint.openAI });
      searchConvosMock.mockResolvedValue([]);

      const result = await getConvosByCursor(userId, { search: 'nothing' });
      expect(result.conversations).toHaveLength(0);
      expect(result.nextCursor).toBeNull();
    });
  });

  describe('tenantId handling', () => {
    it('saveConvo ignores a caller-supplied tenantId and persists the context tenant', async () => {
      const conversationId = newId();
      const result = await saveConvo(
        { userId },
        { conversationId, tenantId: 'malicious-tenant', title: 'Tenant Test' },
      );

      expect(result).not.toBeNull();
      const row = await selectConvo(conversationId);
      expect(row?.title).toBe('Tenant Test');
      expect(row?.tenantId).toBe('');
    });

    it('bulkSaveConvos does not overwrite the stored tenant via the update payload', async () => {
      const conversationId = newId();

      await tenantStorage.run({ tenantId: 'real-tenant' }, async () => {
        const tenantUser = await seedUser(t.db);
        await methods.saveConvo(
          { userId: tenantUser },
          { conversationId, title: 'Original', endpoint: EModelEndpoint.openAI },
        );
        await methods.bulkSaveConvos([
          {
            conversationId,
            user: tenantUser,
            title: 'Updated',
            tenantId: 'malicious-tenant',
            endpoint: EModelEndpoint.openAI,
          },
        ]);
      });

      const row = await runAsSystem(async () => selectConvo(conversationId));
      expect(row?.title).toBe('Updated');
      expect(row?.tenantId).toBe('real-tenant');
    });
  });

  /**
   * Regression for the P2 import bug: imported conversations carry ISO-string timestamps. The old
   * ORM cast them; the ported DAL must coerce string/epoch dates to `Date` at the boundary rather than
   * throw on the `timestamp` binding or silently drop them (the pre-fix `instanceof Date` guard).
   */
  describe('bulkSaveConvos timestamp coercion', () => {
    it('persists ISO-string createdAt/updatedAt/expiredAt as Date', async () => {
      const conversationId = newId();
      const createdAt = '2024-04-09T14:32:05.230Z';
      const updatedAt = '2024-04-09T14:35:10.500Z';
      const expiredAt = '2024-05-01T00:00:00.000Z';

      await expect(
        methods.bulkSaveConvos([
          {
            conversationId,
            user: userId,
            title: 'Imported',
            endpoint: EModelEndpoint.openAI,
            createdAt,
            updatedAt,
            expiredAt,
          },
        ]),
      ).resolves.toBeDefined();

      const row = await selectConvo(conversationId);
      expect(row?.createdAt).toBeInstanceOf(Date);
      expect(row?.createdAt?.toISOString()).toBe(createdAt);
      expect(row?.updatedAt?.toISOString()).toBe(updatedAt);
      expect(row?.expiredAt?.toISOString()).toBe(expiredAt);
    });
  });
});
