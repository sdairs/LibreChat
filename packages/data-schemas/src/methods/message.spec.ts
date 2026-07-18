import { eq } from 'drizzle-orm';
import { RetentionMode } from 'librechat-data-provider';

import type { TestDb } from '~/testing';
import type { IMessage } from '~/types';

import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { tenantStorage, runAsSystem } from '~/config/tenantContext';
import { getDb, getInsertTenantId, newId, setDbForTests } from '~/db';
import { createMessageMethods } from './message';
import { messages } from '~/db/schema';
import logger from '~/config/winston';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const waitForTimestampTick = () => new Promise((resolve) => setTimeout(resolve, 3));

let t: TestDb;
const methods = createMessageMethods();
const {
  saveMessage,
  getMessages,
  updateMessage,
  deleteMessages,
  bulkSaveMessages,
  updateMessageText,
  deleteMessagesSince,
  recordMessage,
  getMessagesByCursor,
} = methods;

/** Logical user names seeded before each test; values are the real (FK-satisfying) uuid ids. */
const USER_NAMES = [
  'user123',
  'user456',
  'user4',
  'victim123',
  'attacker123',
  'otherUser',
  'other',
] as const;
let users: Record<(typeof USER_NAMES)[number], string>;

/** Reads a persisted message row directly (bypasses the DAL projection) for DB-state assertions. */
async function findRow(messageId: string): Promise<typeof messages.$inferSelect | undefined> {
  const [row] = await getDb()
    .select()
    .from(messages)
    .where(eq(messages.messageId, messageId))
    .limit(1);
  return row;
}

/** Inserts a message with an explicit timestamp (bypasses save-time timestamp management). */
async function insertMessageAt(
  conversationId: string,
  userId: string,
  text: string,
  createdAt: Date,
): Promise<string> {
  const messageId = newId();
  await getDb().insert(messages).values({
    id: newId(),
    messageId,
    conversationId,
    userId,
    text,
    searchText: text,
    createdAt,
    updatedAt: createdAt,
    tenantId: getInsertTenantId(),
  });
  return messageId;
}

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  jest.clearAllMocks();
  await truncateAllTables(t);
  const entries = await Promise.all(USER_NAMES.map(async (name) => [name, await seedUser(t.db)]));
  users = Object.fromEntries(entries) as Record<(typeof USER_NAMES)[number], string>;
});

describe('Message Operations', () => {
  let mockCtx: {
    userId: string;
    isTemporary?: boolean;
    interfaceConfig?: { temporaryChatRetention?: number; retentionMode?: RetentionMode };
  };
  let mockMessageData: Partial<IMessage> & { messageId: string };

  beforeEach(() => {
    mockCtx = {
      userId: users.user123,
      interfaceConfig: {
        temporaryChatRetention: 24,
      },
    };
    mockMessageData = {
      messageId: newId(),
      conversationId: newId(),
      text: 'Hello, world!',
      user: users.user123,
    };
  });

  describe('saveMessage', () => {
    it('should save a message for an authenticated user', async () => {
      const result = await saveMessage(mockCtx, mockMessageData);

      expect(result?.messageId).toBe(mockMessageData.messageId);
      expect(result?.user).toBe(users.user123);
      expect(result?.text).toBe('Hello, world!');

      const savedMessage = await findRow(mockMessageData.messageId);
      expect(savedMessage).toBeTruthy();
      expect(savedMessage?.text).toBe('Hello, world!');
      /** `search_text` is app-computed at save (search flattening parity). */
      expect(savedMessage?.searchText).toBe('Hello, world!');
    });

    it('should throw an error for unauthenticated user', async () => {
      mockCtx.userId = null as unknown as string;
      await expect(saveMessage(mockCtx, mockMessageData)).rejects.toThrow('User not authenticated');
    });

    it('should handle invalid conversation ID gracefully', async () => {
      mockMessageData.conversationId = 'invalid-id';
      const result = await saveMessage(mockCtx, mockMessageData);
      expect(result).toBeUndefined();
    });

    it('should not log message params for invalid conversation IDs', async () => {
      mockMessageData.conversationId = 'invalid-id';
      mockMessageData.text = 'Sensitive prompt text';

      await saveMessage(mockCtx, mockMessageData, { context: 'message-save-test' });

      expect(logger.warn).toHaveBeenCalledWith(
        'Invalid conversation ID: invalid-id (context: message-save-test)',
      );
      expect(logger.info).not.toHaveBeenCalled();
    });

    it('should derive search_text from content parts including steered words', async () => {
      const result = await saveMessage(mockCtx, {
        ...mockMessageData,
        content: [
          { type: 'text', text: 'assistant reply' },
          { type: 'steer', steer: 'user interjection' },
        ],
      });

      expect(result).toBeTruthy();
      const row = await findRow(mockMessageData.messageId);
      expect(row?.searchText).toBe('assistant reply user interjection');
    });
  });

  describe('updateMessageText', () => {
    it('should update message text for the authenticated user', async () => {
      await saveMessage(mockCtx, mockMessageData);

      await updateMessageText(mockCtx.userId, {
        messageId: mockMessageData.messageId,
        text: 'Updated text',
      });

      const updatedMessage = await findRow(mockMessageData.messageId);
      expect(updatedMessage?.text).toBe('Updated text');
      expect(updatedMessage?.searchText).toBe('Updated text');
    });
  });

  describe('updateMessage', () => {
    it('should update a message for the authenticated user', async () => {
      await saveMessage(mockCtx, mockMessageData);

      const result = await updateMessage(mockCtx.userId, {
        messageId: mockMessageData.messageId,
        text: 'Updated text',
      });

      expect(result?.messageId).toBe(mockMessageData.messageId);
      expect(result?.text).toBe('Updated text');

      const updatedMessage = await findRow(mockMessageData.messageId);
      expect(updatedMessage?.text).toBe('Updated text');
    });

    it('should throw an error if message is not found', async () => {
      await expect(
        updateMessage(mockCtx.userId, { messageId: newId(), text: 'Test' }),
      ).rejects.toThrow('Message not found or user not authorized.');
    });
  });

  describe('deleteMessagesSince', () => {
    it('should delete messages only for the authenticated user', async () => {
      const conversationId = newId();
      const msg1 = newId();
      const msg2 = newId();
      const msg3 = newId();

      await saveMessage(mockCtx, {
        messageId: msg1,
        conversationId,
        text: 'First message',
        user: users.user123,
      });
      await saveMessage(mockCtx, {
        messageId: msg2,
        conversationId,
        text: 'Second message',
        user: users.user123,
      });

      await waitForTimestampTick();

      await saveMessage(mockCtx, {
        messageId: msg3,
        conversationId,
        text: 'Third message',
        user: users.user123,
      });

      await deleteMessagesSince(mockCtx.userId, { messageId: msg2, conversationId });

      const remainingMessages = await getMessages({ conversationId, user: users.user123 });
      expect(remainingMessages).toHaveLength(2);
      expect(remainingMessages.map((m) => m.messageId)).toContain(msg1);
      expect(remainingMessages.map((m) => m.messageId)).toContain(msg2);
      expect(remainingMessages.map((m) => m.messageId)).not.toContain(msg3);
    });

    it('should return undefined if no message is found', async () => {
      const result = await deleteMessagesSince(mockCtx.userId, {
        messageId: newId(),
        conversationId: newId(),
      });
      expect(result).toBeUndefined();
    });
  });

  describe('getMessages', () => {
    it('should retrieve messages with the correct filter', async () => {
      const conversationId = newId();
      const msg1 = newId();
      const msg2 = newId();

      await saveMessage(mockCtx, {
        messageId: msg1,
        conversationId,
        text: 'First message',
        user: users.user123,
      });
      await waitForTimestampTick();
      await saveMessage(mockCtx, {
        messageId: msg2,
        conversationId,
        text: 'Second message',
        user: users.user123,
      });

      const found = await getMessages({ conversationId });
      expect(found).toHaveLength(2);
      expect(found[0].text).toBe('First message');
      expect(found[1].text).toBe('Second message');
    });

    it('should limit retrieved messages when requested', async () => {
      const conversationId = newId();
      for (let i = 0; i < 3; i++) {
        await saveMessage(mockCtx, {
          messageId: newId(),
          conversationId,
          text: `Message ${i}`,
          user: users.user123,
        });
        await waitForTimestampTick();
      }

      const found = await getMessages({ conversationId }, undefined, { limit: 2 });
      expect(found).toHaveLength(2);
    });

    it('should honor a field-inclusion projection (only _id and named fields)', async () => {
      await saveMessage(mockCtx, mockMessageData);
      const [doc] = await getMessages({ conversationId: mockMessageData.conversationId }, '_id');
      expect(doc._id).toBeTruthy();
      expect(doc.text).toBeUndefined();
      expect(doc.messageId).toBeUndefined();
    });
  });

  describe('deleteMessages', () => {
    it('should delete messages with the correct filter', async () => {
      await saveMessage(mockCtx, mockMessageData);
      await saveMessage(
        { userId: users.user456 },
        {
          messageId: newId(),
          conversationId: newId(),
          text: 'Other user message',
          user: users.user456,
        },
      );

      await deleteMessages({ user: users.user123 });

      const user123Messages = await getMessages({ user: users.user123 });
      const user456Messages = await getMessages({ user: users.user456 });

      expect(user123Messages).toHaveLength(0);
      expect(user456Messages).toHaveLength(1);
    });
  });

  describe('Conversation Hijacking Prevention', () => {
    it("should not allow editing a message in another user's conversation", async () => {
      const victimConversationId = newId();
      const victimMessageId = newId();

      await saveMessage(
        { userId: users.victim123 },
        {
          messageId: victimMessageId,
          conversationId: victimConversationId,
          text: 'Victim message',
          user: users.victim123,
        },
      );

      await expect(
        updateMessage(users.attacker123, {
          messageId: victimMessageId,
          conversationId: victimConversationId,
          text: 'Hacked message',
        }),
      ).rejects.toThrow('Message not found or user not authorized.');

      const originalMessage = await findRow(victimMessageId);
      expect(originalMessage?.text).toBe('Victim message');
    });

    it("should not allow deleting messages from another user's conversation", async () => {
      const victimConversationId = newId();
      const victimMessageId = newId();

      await saveMessage(
        { userId: users.victim123 },
        {
          messageId: victimMessageId,
          conversationId: victimConversationId,
          text: 'Victim message',
          user: users.victim123,
        },
      );

      const result = await deleteMessagesSince(users.attacker123, {
        messageId: victimMessageId,
        conversationId: victimConversationId,
      });

      expect(result).toBeUndefined();

      const victimMessage = await findRow(victimMessageId);
      expect(victimMessage).toBeTruthy();
      expect(victimMessage?.text).toBe('Victim message');
    });

    it("should not allow inserting a new message into another user's conversation", async () => {
      const victimConversationId = newId();
      const newMessageId = newId();

      const result = await saveMessage(
        { userId: users.attacker123 },
        {
          conversationId: victimConversationId,
          text: 'Inserted malicious message',
          messageId: newMessageId,
          user: users.attacker123,
        },
      );

      expect(result).toBeTruthy();
      expect(result?.user).toBe(users.attacker123);

      const savedMessage = await findRow(newMessageId);
      expect(savedMessage?.userId).toBe(users.attacker123);
      expect(savedMessage?.conversationId).toBe(victimConversationId);
    });

    it('should allow retrieving messages from any conversation', async () => {
      const victimConversationId = newId();
      const victimMessageId = newId();

      await saveMessage(
        { userId: users.victim123 },
        {
          messageId: victimMessageId,
          conversationId: victimConversationId,
          text: 'Victim message',
          user: users.victim123,
        },
      );

      const found = await getMessages({ conversationId: victimConversationId });
      expect(found).toHaveLength(1);
      expect(found[0].text).toBe('Victim message');
    });
  });

  describe('isTemporary message handling', () => {
    it('should save a message with expiredAt when isTemporary is true', async () => {
      mockCtx.interfaceConfig = { temporaryChatRetention: 24 };
      mockCtx.isTemporary = true;

      const beforeSave = new Date();
      const result = await saveMessage(mockCtx, mockMessageData);
      const afterSave = new Date();

      expect(result?.messageId).toBe(mockMessageData.messageId);
      expect(result?.expiredAt).toBeDefined();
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

    it('should save a message without expiredAt when isTemporary is false', async () => {
      mockCtx.isTemporary = false;
      const result = await saveMessage(mockCtx, mockMessageData);
      expect(result?.messageId).toBe(mockMessageData.messageId);
      expect(result?.expiredAt).toBeNull();
    });

    it('should save a message without expiredAt when isTemporary is not provided', async () => {
      const result = await saveMessage(mockCtx, mockMessageData);
      expect(result?.messageId).toBe(mockMessageData.messageId);
      expect(result?.expiredAt).toBeUndefined();
    });

    it('should use custom retention period from config', async () => {
      mockCtx.interfaceConfig = { temporaryChatRetention: 48 };
      mockCtx.isTemporary = true;

      const beforeSave = new Date();
      const result = await saveMessage(mockCtx, mockMessageData);

      expect(result?.expiredAt).toBeDefined();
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
      const result = await saveMessage(mockCtx, mockMessageData);

      expect(result?.expiredAt).toBeDefined();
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
      const result = await saveMessage(mockCtx, mockMessageData);

      expect(result?.expiredAt).toBeDefined();
      const expectedExpirationTime = new Date(beforeSave.getTime() + 8760 * 60 * 60 * 1000);
      const actualExpirationTime = new Date(result?.expiredAt ?? 0);
      expect(actualExpirationTime.getTime()).toBeGreaterThanOrEqual(
        expectedExpirationTime.getTime() - 1000,
      );
      expect(actualExpirationTime.getTime()).toBeLessThanOrEqual(
        expectedExpirationTime.getTime() + 1000,
      );
    });

    it('should set expiredAt for non-temporary message when retentionMode is ALL', async () => {
      mockCtx.isTemporary = false;
      mockCtx.interfaceConfig = {
        temporaryChatRetention: 24,
        retentionMode: RetentionMode.ALL,
      };
      const result = await saveMessage(mockCtx, mockMessageData);
      expect(result?.expiredAt).toBeDefined();
      expect(result?.expiredAt).toBeInstanceOf(Date);
    });

    it('should mark retained message non-temporary when retentionMode is ALL and isTemporary is omitted', async () => {
      mockCtx.isTemporary = undefined;
      mockCtx.interfaceConfig = {
        temporaryChatRetention: 24,
        retentionMode: RetentionMode.ALL,
      };

      const result = await saveMessage(mockCtx, mockMessageData);

      expect(result?.expiredAt).toBeDefined();
      expect(result?.isTemporary).toBe(false);
    });

    it('should preserve existing temporary flag when retentionMode is ALL and isTemporary is omitted', async () => {
      mockCtx.isTemporary = true;
      mockCtx.interfaceConfig = {
        temporaryChatRetention: 24,
        retentionMode: RetentionMode.ALL,
      };

      const firstSave = await saveMessage(mockCtx, mockMessageData);

      mockCtx.isTemporary = undefined;
      const secondSave = await saveMessage(mockCtx, { ...mockMessageData, text: 'Updated text' });

      expect(firstSave?.isTemporary).toBe(true);
      expect(secondSave?.text).toBe('Updated text');
      expect(secondSave?.isTemporary).toBe(true);
      expect(secondSave?.expiredAt).toBeDefined();
    });

    it('should not set expiredAt when retentionMode is temporary and not isTemporary', async () => {
      mockCtx.isTemporary = false;
      mockCtx.interfaceConfig = {
        temporaryChatRetention: 24,
        retentionMode: RetentionMode.TEMPORARY,
      };
      const result = await saveMessage(mockCtx, mockMessageData);
      expect(result?.expiredAt).toBeNull();
    });

    it('should handle missing config gracefully', async () => {
      delete mockCtx.interfaceConfig;
      mockCtx.isTemporary = true;

      const beforeSave = new Date();
      const result = await saveMessage(mockCtx, mockMessageData);
      const afterSave = new Date();

      expect(result?.messageId).toBe(mockMessageData.messageId);
      expect(result?.expiredAt).toBeDefined();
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

    it('should use default retention when config is not provided', async () => {
      mockCtx.interfaceConfig = undefined;
      mockCtx.isTemporary = true;

      const beforeSave = new Date();
      const result = await saveMessage(mockCtx, mockMessageData);

      expect(result?.expiredAt).toBeDefined();
      const expectedExpirationTime = new Date(beforeSave.getTime() + 30 * 24 * 60 * 60 * 1000);
      const actualExpirationTime = new Date(result?.expiredAt ?? 0);
      expect(actualExpirationTime.getTime()).toBeGreaterThanOrEqual(
        expectedExpirationTime.getTime() - 1000,
      );
      expect(actualExpirationTime.getTime()).toBeLessThanOrEqual(
        expectedExpirationTime.getTime() + 1000,
      );
    });

    it('should not update expiredAt on message update', async () => {
      mockCtx.interfaceConfig = { temporaryChatRetention: 24 };
      mockCtx.isTemporary = true;
      const savedMessage = await saveMessage(mockCtx, mockMessageData);
      const originalExpiredAt = savedMessage?.expiredAt;

      const updatedMessage = await updateMessage(mockCtx.userId, {
        messageId: mockMessageData.messageId,
        text: 'Updated text',
      });

      /** `updateMessage` returns a sanitized subset that never includes `expiredAt`. */
      expect(updatedMessage?.expiredAt).toBeUndefined();

      const dbMessage = await findRow(mockMessageData.messageId);
      expect(dbMessage?.expiredAt).toEqual(originalExpiredAt);
    });

    it('should create a new expiredAt when saving an existing temporary message', async () => {
      mockCtx.interfaceConfig = { temporaryChatRetention: 24 };
      mockCtx.isTemporary = true;
      const firstSave = await saveMessage(mockCtx, mockMessageData);
      const originalExpiredAt = firstSave?.expiredAt;

      await new Promise((resolve) => setTimeout(resolve, 100));

      const secondSave = await saveMessage(mockCtx, { ...mockMessageData, text: 'Updated text' });

      expect(secondSave?.text).toBe('Updated text');
      expect(secondSave?.expiredAt).toBeDefined();
      expect(new Date(secondSave?.expiredAt ?? 0).getTime()).toBeGreaterThan(
        new Date(originalExpiredAt ?? 0).getTime(),
      );
    });

    it('should preserve temporary retention when saving without isTemporary', async () => {
      mockCtx.interfaceConfig = { temporaryChatRetention: 24 };
      mockCtx.isTemporary = true;
      const firstSave = await saveMessage(mockCtx, mockMessageData);
      const originalExpiredAt = firstSave?.expiredAt;

      mockCtx.isTemporary = undefined;
      const secondSave = await saveMessage(mockCtx, { ...mockMessageData, text: 'Updated text' });

      expect(secondSave?.text).toBe('Updated text');
      expect(secondSave?.isTemporary).toBe(true);
      expect(secondSave?.expiredAt).toEqual(originalExpiredAt);
    });

    it('should handle bulk operations with temporary messages', async () => {
      const bulk1 = newId();
      const bulk2 = newId();
      await bulkSaveMessages([
        {
          messageId: bulk1,
          conversationId: newId(),
          text: 'Bulk message 1',
          user: users.user123,
          expiredAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        },
        {
          messageId: bulk2,
          conversationId: newId(),
          text: 'Bulk message 2',
          user: users.user123,
          expiredAt: null,
        },
      ]);

      const row1 = await findRow(bulk1);
      const row2 = await findRow(bulk2);

      expect(row1?.expiredAt).toBeInstanceOf(Date);
      expect(row2?.expiredAt).toBeNull();
    });
  });

  describe('Message cursor pagination', () => {
    const paginate = async ({
      conversationId,
      user,
      pageSize = 25,
      cursor = null as string | null,
      sortBy = 'createdAt',
      sortDirection = 'desc',
    }: {
      conversationId: string;
      user: string;
      pageSize?: number;
      cursor?: string | null;
      sortBy?: string;
      sortDirection?: string;
    }) => {
      const sortOrder = sortDirection === 'asc' ? 1 : -1;
      const sortField = ['createdAt', 'updatedAt'].includes(sortBy) ? sortBy : 'createdAt';
      return getMessagesByCursor(
        { conversationId, user },
        { sortField, sortOrder, limit: pageSize, cursor },
      );
    };

    it('should return messages for a conversation with pagination', async () => {
      const conversationId = newId();
      const baseTime = new Date('2026-01-01T00:00:00.000Z');
      for (let i = 0; i < 30; i++) {
        const createdAt = new Date(baseTime.getTime() - i * 60000);
        await insertMessageAt(conversationId, users.user123, `Message ${i}`, createdAt);
      }

      const page1 = await paginate({ conversationId, user: users.user123, pageSize: 25 });
      expect(page1.messages).toHaveLength(25);
      expect(page1.nextCursor).toBeTruthy();

      const page2 = await paginate({
        conversationId,
        user: users.user123,
        pageSize: 25,
        cursor: page1.nextCursor,
      });
      expect(page2.messages).toHaveLength(5);
      expect(page2.nextCursor).toBeNull();

      const allMessageIds = [
        ...page1.messages.map((m) => m.messageId),
        ...page2.messages.map((m) => m.messageId),
      ];
      expect(new Set(allMessageIds).size).toBe(30);
      expect(allMessageIds.length).toBe(30);
    });

    it('should not skip message at page boundary (item 26 bug fix)', async () => {
      const conversationId = newId();
      const baseTime = new Date('2026-01-01T12:00:00.000Z');
      const ids: string[] = [];
      for (let i = 0; i < 26; i++) {
        const createdAt = new Date(baseTime.getTime() - i * 60000);
        ids.push(await insertMessageAt(conversationId, users.user123, `Message ${i}`, createdAt));
      }
      const item26 = ids[25];

      const page1 = await paginate({ conversationId, user: users.user123, pageSize: 25 });
      expect(page1.messages).toHaveLength(25);
      expect(page1.nextCursor).toBeTruthy();
      expect(page1.messages.map((m) => m.messageId)).not.toContain(item26);

      const page2 = await paginate({
        conversationId,
        user: users.user123,
        pageSize: 25,
        cursor: page1.nextCursor,
      });
      expect(page2.messages).toHaveLength(1);
      expect(page2.messages[0].messageId).toBe(item26);
    });

    it('should sort by createdAt DESC by default', async () => {
      const conversationId = newId();
      const msg1 = await insertMessageAt(
        conversationId,
        users.user123,
        'a',
        new Date('2026-01-01T00:00:00.000Z'),
      );
      const msg2 = await insertMessageAt(
        conversationId,
        users.user123,
        'b',
        new Date('2026-01-02T00:00:00.000Z'),
      );
      const msg3 = await insertMessageAt(
        conversationId,
        users.user123,
        'c',
        new Date('2026-01-03T00:00:00.000Z'),
      );

      const result = await paginate({ conversationId, user: users.user123 });
      expect(result.messages).toHaveLength(3);
      expect(result.messages[0].messageId).toBe(msg3);
      expect(result.messages[1].messageId).toBe(msg2);
      expect(result.messages[2].messageId).toBe(msg1);
    });

    it('should support ascending sort direction', async () => {
      const conversationId = newId();
      const msg1 = await insertMessageAt(
        conversationId,
        users.user123,
        'a',
        new Date('2026-01-01T00:00:00.000Z'),
      );
      const msg2 = await insertMessageAt(
        conversationId,
        users.user123,
        'b',
        new Date('2026-01-02T00:00:00.000Z'),
      );

      const result = await paginate({
        conversationId,
        user: users.user123,
        sortDirection: 'asc',
      });
      expect(result.messages).toHaveLength(2);
      expect(result.messages[0].messageId).toBe(msg1);
      expect(result.messages[1].messageId).toBe(msg2);
    });

    it('should handle empty conversation', async () => {
      const result = await paginate({ conversationId: newId(), user: users.user123 });
      expect(result.messages).toHaveLength(0);
      expect(result.nextCursor).toBeNull();
    });

    it('should only return messages for the specified user', async () => {
      const conversationId = newId();
      const createdAt = new Date();
      await insertMessageAt(conversationId, users.user123, 'User message', createdAt);
      await insertMessageAt(conversationId, users.otherUser, 'Other user message', createdAt);

      const result = await paginate({ conversationId, user: users.user123 });
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0].user).toBe(users.user123);
    });

    it('should handle exactly pageSize number of messages (no next page)', async () => {
      const conversationId = newId();
      const baseTime = new Date('2026-01-01T00:00:00.000Z');
      for (let i = 0; i < 25; i++) {
        await insertMessageAt(
          conversationId,
          users.user123,
          `Message ${i}`,
          new Date(baseTime.getTime() - i * 60000),
        );
      }

      const result = await paginate({ conversationId, user: users.user123, pageSize: 25 });
      expect(result.messages).toHaveLength(25);
      expect(result.nextCursor).toBeNull();
    });

    it('should handle pageSize of 1', async () => {
      const conversationId = newId();
      const baseTime = new Date('2026-01-01T00:00:00.000Z');
      for (let i = 0; i < 3; i++) {
        await insertMessageAt(
          conversationId,
          users.user123,
          `Message ${i}`,
          new Date(baseTime.getTime() - i * 60000),
        );
      }

      let cursor: string | null = null;
      const allMessages: IMessage[] = [];
      for (let page = 0; page < 5; page++) {
        const result = await paginate({
          conversationId,
          user: users.user123,
          pageSize: 1,
          cursor,
        });
        allMessages.push(...result.messages);
        cursor = result.nextCursor;
        if (!cursor) {
          break;
        }
      }

      expect(allMessages).toHaveLength(3);
      expect(new Set(allMessages.map((m) => m.messageId)).size).toBe(3);
    });

    it('carries full millisecond precision in the cursor (sanctioned behavior change)', async () => {
      const conversationId = newId();
      const baseTime = new Date('2026-01-01T00:00:00.123Z');
      for (let i = 0; i < 30; i++) {
        await insertMessageAt(
          conversationId,
          users.user123,
          `Message ${i}`,
          new Date(baseTime.getTime() - i * 1),
        );
      }

      const page1 = await paginate({ conversationId, user: users.user123, pageSize: 25 });
      const decoded = new Date(page1.nextCursor as string);
      const last = page1.messages[page1.messages.length - 1];
      expect(decoded.getTime()).toBe(new Date(last.createdAt ?? 0).getTime());
      /** Adjacent messages are 1ms apart — a lossy (second-precision) cursor would collide. */
      const page2 = await paginate({
        conversationId,
        user: users.user123,
        pageSize: 25,
        cursor: page1.nextCursor,
      });
      const allIds = [
        ...page1.messages.map((m) => m.messageId),
        ...page2.messages.map((m) => m.messageId),
      ];
      expect(new Set(allIds).size).toBe(30);
    });
  });

  describe('tenantId stripping', () => {
    it('saveMessage should not write caller-supplied tenantId to the document', async () => {
      const messageId = newId();
      const conversationId = newId();
      const result = await saveMessage(
        { userId: users.user123 },
        {
          messageId,
          conversationId,
          text: 'Tenant test',
          tenantId: 'malicious-tenant',
          user: users.user123,
        },
      );

      expect(result).toBeDefined();
      const row = await findRow(messageId);
      expect(row?.text).toBe('Tenant test');
      expect(row?.tenantId).toBe('');
    });

    it('bulkSaveMessages should not overwrite tenantId via update payload', async () => {
      const messageId = newId();
      const conversationId = newId();

      await tenantStorage.run({ tenantId: 'real-tenant' }, async () => {
        await bulkSaveMessages([
          {
            messageId,
            conversationId,
            user: users.user123,
            text: 'Original',
          },
        ]);
      });

      await tenantStorage.run({ tenantId: 'real-tenant' }, async () => {
        await bulkSaveMessages([
          {
            messageId,
            conversationId,
            user: users.user123,
            text: 'Updated',
            tenantId: 'malicious-tenant',
          },
        ]);
      });

      const [row] = await runAsSystem(async () =>
        getDb().select().from(messages).where(eq(messages.messageId, messageId)).limit(1),
      );
      expect(row?.text).toBe('Updated');
      expect(row?.tenantId).toBe('real-tenant');
    });

    it('recordMessage should not write caller-supplied tenantId to the document', async () => {
      const messageId = newId();
      const conversationId = newId();
      await recordMessage({
        user: users.user123,
        messageId,
        conversationId,
        text: 'Record tenant test',
        tenantId: 'malicious-tenant',
      });

      const row = await findRow(messageId);
      expect(row?.text).toBe('Record tenant test');
      expect(row?.tenantId).toBe('');
    });

    it('updateMessage should not write caller-supplied tenantId to the document', async () => {
      const messageId = newId();
      const conversationId = newId();
      await saveMessage(
        { userId: users.user123 },
        { messageId, conversationId, text: 'Original', user: users.user123 },
      );

      await updateMessage(users.user123, {
        messageId,
        text: 'Updated',
        tenantId: 'malicious-tenant',
      });

      const row = await findRow(messageId);
      expect(row?.text).toBe('Updated');
      expect(row?.tenantId).toBe('');
    });
  });
});

/**
 * Regression for the P2 import bug: LibreChat exports carry ISO-string timestamps. The old ORM used
 * to cast them; the drizzle `timestamp` binding throws `value.toISOString is not a function` on a raw
 * string. `bulkSaveMessages` must coerce string/epoch dates to `Date` at the DAL boundary.
 */
describe('bulkSaveMessages timestamp coercion', () => {
  /** Import docs arrive from parsed JSON with string timestamps, not the `Date` the type promises. */
  type ImportMessage = Omit<Partial<IMessage>, 'createdAt' | 'updatedAt' | 'expiredAt'> & {
    createdAt?: string | Date;
    updatedAt?: string | Date;
    expiredAt?: string | Date | null;
  };

  const saveImportMessages = (docs: ImportMessage[]) =>
    bulkSaveMessages(docs as Array<Partial<IMessage>>, true);

  it('persists ISO-string createdAt/updatedAt as Date without throwing', async () => {
    const messageId = newId();
    const conversationId = newId();
    const createdAt = '2024-04-09T14:32:05.230Z';
    const updatedAt = '2024-04-09T14:35:10.500Z';

    await expect(
      saveImportMessages([
        { messageId, conversationId, user: users.user123, text: 'Imported', createdAt, updatedAt },
      ]),
    ).resolves.toBeDefined();

    const row = await findRow(messageId);
    expect(row?.createdAt).toBeInstanceOf(Date);
    expect(row?.createdAt?.toISOString()).toBe(createdAt);
    expect(row?.updatedAt?.toISOString()).toBe(updatedAt);
  });

  it('coerces a string expiredAt and preserves an explicit null', async () => {
    const withExpiry = newId();
    const withoutExpiry = newId();
    const conversationId = newId();
    const expiredAt = '2024-05-01T00:00:00.000Z';

    await saveImportMessages([
      { messageId: withExpiry, conversationId, user: users.user123, text: 'Temp', expiredAt },
      {
        messageId: withoutExpiry,
        conversationId,
        user: users.user123,
        text: 'Kept',
        expiredAt: null,
      },
    ]);

    const expiring = await findRow(withExpiry);
    expect(expiring?.expiredAt).toBeInstanceOf(Date);
    expect(expiring?.expiredAt?.toISOString()).toBe(expiredAt);

    const kept = await findRow(withoutExpiry);
    expect(kept?.expiredAt).toBeNull();
  });
});
