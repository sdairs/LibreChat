import mongoose from 'mongoose';
import { nanoid } from 'nanoid';
import { eq } from 'drizzle-orm';
import { Constants } from 'librechat-data-provider';

import type { TestDb } from '~/testing';
import type { IMessage, SharedFileSnapshot } from '~/types';

import { createShareMethods, anonymizeSharedContent, type ShareMethods } from './share';
import { searchConversationsIndex } from '~/models/plugins/mongoMeili';
import { createTestDb, seedUser, truncateAllTables } from '~/testing';
import { getInsertTenantId, newId, setDbForTests } from '~/db';
import { conversations, files, messages, sharedLinks } from '~/db/schema';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('~/models/plugins/mongoMeili', () => ({
  searchConversationsIndex: jest.fn().mockResolvedValue([]),
}));

const searchConvosMock = searchConversationsIndex as jest.Mock;

/** NO_PARENT as a plain string (the enum member is not directly assignable to a `string` column). */
const NO_PARENT: string = Constants.NO_PARENT;

let t: TestDb;
let shareMethods: ShareMethods;

/** Monotonic clock so directly-inserted messages get a deterministic `created_at` order. */
let msgClock = 0;

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
  shareMethods = createShareMethods(mongoose);
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
  jest.clearAllMocks();
  searchConvosMock.mockResolvedValue([]);
  msgClock = 0;
});

/** Seeds a conversation row for a user. */
async function seedConversation(
  userId: string,
  conversationId: string,
  title = 'Test Conversation',
) {
  await t.db.insert(conversations).values({
    id: newId(),
    conversationId,
    userId,
    title,
    tenantId: getInsertTenantId(),
  });
}

interface MessageInput {
  conversationId: string;
  userId: string;
  messageId?: string;
  parentMessageId?: string;
  text?: string;
  isCreatedByUser?: boolean;
  model?: string;
  iconURL?: string;
  content?: unknown;
  files?: unknown;
  attachments?: unknown;
  manualSkills?: string[];
  alwaysAppliedSkills?: string[];
  quotes?: string[];
}

/** Inserts a message row directly (with a deterministic `created_at`) and returns its ids. */
async function insertMessage(input: MessageInput): Promise<{ id: string; messageId: string }> {
  const id = newId();
  const messageId = input.messageId ?? newId();
  await t.db.insert(messages).values({
    id,
    messageId,
    conversationId: input.conversationId,
    userId: input.userId,
    parentMessageId: input.parentMessageId,
    text: input.text,
    isCreatedByUser: input.isCreatedByUser ?? false,
    model: input.model,
    iconUrl: input.iconURL,
    content: input.content as never,
    files: input.files as never,
    attachments: input.attachments as never,
    manualSkills: input.manualSkills,
    alwaysAppliedSkills: input.alwaysAppliedSkills,
    quotes: input.quotes,
    createdAt: new Date(1700000000000 + msgClock++),
    tenantId: getInsertTenantId(),
  });
  return { id, messageId };
}

interface FileInput {
  file_id?: string;
  filename?: string;
  filepath?: string;
  type?: string;
  bytes?: number;
  source?: string;
  storageKey?: string;
  width?: number;
  height?: number;
}

/** Inserts a file owned by `userId`, returning its `file_id` (uuid). */
async function insertFile(userId: string, overrides: FileInput = {}): Promise<string> {
  const fileId = overrides.file_id ?? newId();
  await t.db.insert(files).values({
    id: newId(),
    userId,
    fileId,
    filename: overrides.filename ?? 'report.pdf',
    filepath: overrides.filepath ?? `/uploads/${userId}/${fileId}`,
    type: overrides.type ?? 'application/pdf',
    bytes: overrides.bytes ?? 1024,
    source: overrides.source ?? 'local',
    storageKey: overrides.storageKey,
    width: overrides.width,
    height: overrides.height,
    tenantId: getInsertTenantId(),
  });
  return fileId;
}

interface ShareInput {
  shareId: string;
  conversationId: string;
  user?: string | null;
  title?: string;
  messages?: string[];
  targetMessageId?: string;
  expiredAt?: Date;
  snapshotFiles?: boolean;
  fileSnapshots?: SharedFileSnapshot[];
  createdAt?: Date;
}

/** Inserts a shared_link row directly, returning its internal id. */
async function insertShare(input: ShareInput): Promise<string> {
  const id = newId();
  await t.db.insert(sharedLinks).values({
    id,
    shareId: input.shareId,
    conversationId: input.conversationId,
    userId: input.user ?? null,
    title: input.title,
    messageIds: input.messages ?? [],
    targetMessageId: input.targetMessageId,
    expiredAt: input.expiredAt,
    snapshotFiles: input.snapshotFiles,
    fileSnapshots: input.fileSnapshots,
    createdAt: input.createdAt,
    tenantId: getInsertTenantId(),
  });
  return id;
}

/** Reads a shared_link row by its share id. */
async function selectShare(shareId: string) {
  const [row] = await t.db
    .select()
    .from(sharedLinks)
    .where(eq(sharedLinks.shareId, shareId))
    .limit(1);
  return row;
}

/** Reads a message row by its internal id. */
async function selectMessage(id: string) {
  const [row] = await t.db.select().from(messages).where(eq(messages.id, id)).limit(1);
  return row;
}

describe('Share Methods', () => {
  describe('createSharedLink', () => {
    test('should create a new shared link', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();

      await seedConversation(userId, conversationId);
      await insertMessage({ conversationId, userId, text: 'Hello', isCreatedByUser: true });
      await insertMessage({ conversationId, userId, text: 'World', model: 'gpt-4' });

      const result = await shareMethods.createSharedLink(userId, conversationId);

      expect(result).toBeDefined();
      expect(result._id).toBeDefined();
      expect(result.shareId).toBeDefined();
      expect(result.conversationId).toBe(conversationId);

      const savedShare = await selectShare(result.shareId);
      expect(savedShare).toBeDefined();
      expect(savedShare?.userId).toBe(userId);
      expect(savedShare?.title).toBe('Test Conversation');
      expect(savedShare?.messageIds).toHaveLength(2);
    });

    test('should throw error if share already exists', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();

      await seedConversation(userId, conversationId);
      await insertMessage({ conversationId, userId, text: 'Test message', isCreatedByUser: true });

      await shareMethods.createSharedLink(userId, conversationId);

      await expect(shareMethods.createSharedLink(userId, conversationId)).rejects.toThrow(
        'Share already exists',
      );
    });

    test('should ignore expired shares when checking for duplicates', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      const expiredShareId = `share_${nanoid()}`;

      await seedConversation(userId, conversationId);
      const message = await insertMessage({
        conversationId,
        userId,
        text: 'Test message',
        isCreatedByUser: true,
      });

      await insertShare({
        shareId: expiredShareId,
        conversationId,
        user: userId,
        messages: [message.id],
        expiredAt: new Date(Date.now() - 60 * 60 * 1000),
      });

      const result = await shareMethods.createSharedLink(userId, conversationId);

      expect(result.shareId).toBeDefined();
      expect(result.shareId).not.toBe(expiredShareId);
      expect(result.conversationId).toBe(conversationId);
    });

    test('should throw error with missing parameters', async () => {
      await expect(shareMethods.createSharedLink('', newId())).rejects.toThrow(
        'Missing required parameters',
      );

      await expect(shareMethods.createSharedLink(newId(), '')).rejects.toThrow(
        'Missing required parameters',
      );
    });

    test('should only include messages from the same user', async () => {
      const userId1 = await seedUser(t.db);
      const userId2 = await seedUser(t.db);
      const conversationId = newId();

      await seedConversation(userId1, conversationId);
      await insertMessage({
        conversationId,
        userId: userId1,
        text: 'User 1 message',
        isCreatedByUser: true,
      });
      await insertMessage({
        conversationId,
        userId: userId2,
        text: 'User 2 message',
        isCreatedByUser: true,
      });

      const result = await shareMethods.createSharedLink(userId1, conversationId);

      const savedShare = await selectShare(result.shareId);
      expect(savedShare?.messageIds).toHaveLength(1);
      const message = await selectMessage(savedShare!.messageIds[0]);
      expect(message?.text).toBe('User 1 message');
    });

    test('should not allow user to create shared link for conversation they do not own', async () => {
      const ownerUserId = await seedUser(t.db);
      const otherUserId = await seedUser(t.db);
      const conversationId = newId();

      await seedConversation(ownerUserId, conversationId, 'Owner Conversation');
      await insertMessage({
        conversationId,
        userId: ownerUserId,
        text: 'Owner message',
        isCreatedByUser: true,
      });

      await expect(shareMethods.createSharedLink(otherUserId, conversationId)).rejects.toThrow(
        'Conversation not found or access denied',
      );

      const shares = await t.db
        .select()
        .from(sharedLinks)
        .where(eq(sharedLinks.conversationId, conversationId));
      expect(shares).toHaveLength(0);
    });

    test('should not allow creating share for conversation with no messages', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();

      await seedConversation(userId, conversationId, 'Empty Conversation');

      await expect(shareMethods.createSharedLink(userId, conversationId)).rejects.toThrow(
        'No messages to share',
      );

      const shares = await t.db
        .select()
        .from(sharedLinks)
        .where(eq(sharedLinks.conversationId, conversationId));
      expect(shares).toHaveLength(0);
    });
  });

  describe('getSharedMessages', () => {
    test('should retrieve and anonymize shared messages', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      const shareId = `share_${nanoid()}`;

      const first = await insertMessage({
        conversationId,
        userId,
        text: 'Hello',
        isCreatedByUser: true,
        parentMessageId: NO_PARENT,
      });
      const second = await insertMessage({
        conversationId,
        userId,
        text: 'World',
        model: 'gpt-4',
        parentMessageId: NO_PARENT,
      });

      await insertShare({
        shareId,
        conversationId,
        user: userId,
        title: 'Test Share',
        messages: [first.id, second.id],
      });

      const result = await shareMethods.getSharedMessages(shareId);

      expect(result).toBeDefined();
      expect(result?.shareId).toBe(shareId);
      expect(result?.conversationId).not.toBe(conversationId);
      expect(result?.messages).toHaveLength(2);

      result?.messages.forEach((msg) => {
        expect(msg.messageId).toMatch(/^msg_/);
        expect(msg.messageId).not.toBe(first.messageId);
        expect(msg.conversationId).toBe(result.conversationId);
        expect((msg as Record<string, unknown>).user).toBeUndefined();
      });
    });

    test('should return null for non-existent share', async () => {
      const result = await shareMethods.getSharedMessages('non_existent_share');
      expect(result).toBeNull();
    });

    test('should return null for expired share', async () => {
      const userId = await seedUser(t.db);
      const shareId = `share_${nanoid()}`;

      await insertShare({
        shareId,
        conversationId: newId(),
        user: userId,
        expiredAt: new Date(Date.now() - 60 * 60 * 1000),
      });

      const result = await shareMethods.getSharedMessages(shareId);
      expect(result).toBeNull();
    });

    test('should handle messages with attachments', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      const shareId = `share_${nanoid()}`;

      const message = await insertMessage({
        conversationId,
        userId,
        text: 'Message with attachment',
        isCreatedByUser: true,
        attachments: [{ file_id: 'file123', filename: 'test.pdf', type: 'application/pdf' }],
      });

      await insertShare({ shareId, conversationId, user: userId, messages: [message.id] });

      const result = await shareMethods.getSharedMessages(shareId);

      expect(result?.messages[0].attachments).toHaveLength(1);
      expect(
        (result?.messages[0].attachments?.[0] as unknown as IMessage | undefined)?.messageId,
      ).toBe(result?.messages[0].messageId);
      expect(
        (result?.messages[0].attachments?.[0] as unknown as IMessage | undefined)?.conversationId,
      ).toBe(result?.conversationId);
    });

    test('strips storage-internal fields while preserving shared render data', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      const shareId = `share_${nanoid()}`;

      const message = await insertMessage({
        conversationId,
        userId,
        text: 'safe text',
        model: 'gpt-4',
        iconURL: 'https://cdn.example.com/icon.png',
        manualSkills: ['research'],
        alwaysAppliedSkills: ['brand-voice'],
        quotes: ['the quoted excerpt'],
        files: [
          {
            file_id: 'file123',
            filename: 'upload.png',
            type: 'image/png',
            width: 100,
            height: 100,
            filepath: '/images/upload.png',
            conversationId,
            user: userId,
            tenantId: 'tenant-a',
            storageKey: 'private/upload.png',
            source: 's3',
          },
        ],
        attachments: [
          {
            toolCallId: 'call_abc',
            type: 'web_search',
            web_search: { results: [{ title: 'Cited source', link: 'https://example.com' }] },
            filename: 'result.json',
            filepath: '/images/result.json',
            storageKey: 'private/result.json',
            metadata: { codeEnvRef: 'internal-ref' },
          },
        ],
      });

      await insertShare({ shareId, conversationId, user: userId, messages: [message.id] });

      const result = await shareMethods.getSharedMessages(shareId);
      const shared = result?.messages[0];

      expect(shared?.text).toBe('safe text');
      expect(shared?.iconURL).toBe('https://cdn.example.com/icon.png');
      // Non-assistant model and internal message fields must not be disclosed.
      expect(shared?.model).toBeUndefined();
      expect(shared).not.toHaveProperty('endpoint');
      expect(shared).not.toHaveProperty('feedback');
      expect(shared?.manualSkills).toEqual(['research']);
      expect(shared?.alwaysAppliedSkills).toEqual(['brand-voice']);
      expect(shared?.quotes).toEqual(['the quoted excerpt']);

      const file = shared?.files?.[0];
      expect(file).toMatchObject({ filename: 'upload.png', type: 'image/png' });
      expect(file).not.toHaveProperty('filepath');
      expect(file).not.toHaveProperty('preview');
      expect(file).not.toHaveProperty('storageKey');
      expect(file).not.toHaveProperty('user');
      expect(file).not.toHaveProperty('tenantId');
      expect(file).not.toHaveProperty('source');
      expect(file?.conversationId).toBe(shared?.conversationId);
      expect(file?.conversationId).not.toBe(conversationId);

      const attachment = shared?.attachments?.[0];
      expect(attachment).toMatchObject({
        toolCallId: 'call_abc',
        type: 'web_search',
        web_search: { results: [{ title: 'Cited source', link: 'https://example.com' }] },
      });
      expect(attachment).not.toHaveProperty('filepath');
      expect(attachment).not.toHaveProperty('storageKey');
      expect(attachment).not.toHaveProperty('metadata');
    });

    test('strips steer-part files from content when the link excludes files', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      const shareId = `share_${nanoid()}`;

      const message = await insertMessage({
        conversationId,
        userId,
        text: '',
        content: [
          { type: 'text', text: 'partial answer' },
          {
            type: 'steer',
            steer: 'use the attached notes',
            steerId: 'steer-1',
            files: [
              {
                file_id: 'steer-file-1',
                filename: 'notes.pdf',
                type: 'application/pdf',
                filepath: '/uploads/owner/notes.pdf',
                bytes: 1234,
              },
            ],
          },
        ],
      });

      await insertShare({
        shareId,
        conversationId,
        user: userId,
        messages: [message.id],
        snapshotFiles: false,
      });

      const result = await shareMethods.getSharedMessages(shareId);
      const content = result?.messages[0]?.content as Array<Record<string, unknown>>;

      expect(content[0]).toMatchObject({ type: 'text', text: 'partial answer' });
      expect(content[1]).toMatchObject({ type: 'steer', steer: 'use the attached notes' });
      expect(content[1]).not.toHaveProperty('files');
    });

    test('rewrites steer-part file refs to the share route when files are included', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      const shareId = `share_${nanoid()}`;
      const steerFileId = newId();

      await insertFile(userId, {
        file_id: steerFileId,
        filename: 'steer.png',
        filepath: '/uploads/owner/steer.png',
        storageKey: 'private/steer.png',
        source: 'local',
        type: 'image/png',
        bytes: 2048,
      });

      const message = await insertMessage({
        conversationId,
        userId,
        text: '',
        content: [
          {
            type: 'steer',
            steer: 'look at this screenshot',
            steerId: 'steer-2',
            files: [
              {
                file_id: steerFileId,
                filename: 'steer.png',
                type: 'image/png',
                filepath: '/uploads/owner/steer.png',
                storageKey: 'private/steer.png',
                user: userId,
                conversationId,
                width: 640,
                height: 480,
              },
            ],
          },
        ],
      });

      await insertShare({ shareId, conversationId, user: userId, messages: [message.id] });

      const result = await shareMethods.getSharedMessages(shareId);
      const content = result?.messages[0]?.content as Array<Record<string, unknown>>;
      const steerFile = (content[0].files as Array<Record<string, unknown>>)[0];

      expect(steerFile.filepath).toBe(`/api/share/${shareId}/files/${steerFileId}`);
      expect(steerFile).toMatchObject({ filename: 'steer.png', type: 'image/png' });
      expect(steerFile).not.toHaveProperty('storageKey');
      expect(steerFile).not.toHaveProperty('user');
      expect(steerFile.conversationId).toBe(result?.conversationId);
      expect(steerFile.conversationId).not.toBe(conversationId);

      const share = await selectShare(shareId);
      expect(
        (share?.fileSnapshots as SharedFileSnapshot[]).map((snapshot) => snapshot.file_id),
      ).toContain(steerFileId);
    });

    test('leaves non-steer content untouched (same array reference when no steer part)', () => {
      const plainContent = [
        { type: 'text', text: 'no steers here' },
        { type: 'tool_call', tool_call: { id: 'call_1' } },
      ];
      const params = {
        newConvoId: 'convo_anon',
        newMessageId: 'msg_anon',
        shareId: 'share_ref',
        snapshotIds: new Set<string>(),
        includeFiles: true,
      };

      expect(anonymizeSharedContent(plainContent, params)).toBe(plainContent);
      expect(anonymizeSharedContent(undefined, params)).toBeUndefined();

      const withSteer = [...plainContent, { type: 'steer', steer: 'go', files: [] }];
      const sanitized = anonymizeSharedContent(withSteer, params) as Array<Record<string, unknown>>;
      expect(sanitized).not.toBe(withSteer);
      expect(sanitized[0]).toBe(plainContent[0]);
      expect(sanitized[1]).toBe(plainContent[1]);
      expect(sanitized[2]).not.toHaveProperty('files');
    });
  });

  describe('getSharedLinks', () => {
    test('should retrieve paginated shared links for a user', async () => {
      const userId = await seedUser(t.db);

      await Promise.all(
        Array.from({ length: 15 }, (_, i) =>
          insertShare({
            shareId: `share_${i}`,
            conversationId: newId(),
            user: userId,
            title: `Share ${i}`,
            createdAt: new Date(Date.now() - i * 1000 * 60),
          }),
        ),
      );

      const result = await shareMethods.getSharedLinks(userId, undefined, 10);

      expect(result.links).toHaveLength(10);
      expect(result.hasNextPage).toBe(true);
      expect(result.nextCursor).toBeDefined();

      expect(result.links[0].title).toBe('Share 0');
      expect(result.links[9].title).toBe('Share 9');
    });

    test('should exclude expired shares', async () => {
      const userId = await seedUser(t.db);

      await insertShare({
        shareId: 'active_share',
        conversationId: newId(),
        user: userId,
        title: 'Active Share',
        expiredAt: new Date(Date.now() + 60 * 60 * 1000),
      });
      await insertShare({
        shareId: 'expired_share',
        conversationId: newId(),
        user: userId,
        title: 'Expired Share',
        expiredAt: new Date(Date.now() - 60 * 60 * 1000),
      });

      const result = await shareMethods.getSharedLinks(userId, undefined, 10);

      expect(result.links).toHaveLength(1);
      expect(result.links[0].shareId).toBe('active_share');
    });

    test('should narrow by the search index and the user filter', async () => {
      const userId = await seedUser(t.db);
      const matchingConvo = newId();

      searchConvosMock.mockResolvedValue([matchingConvo]);

      await insertShare({
        shareId: 'share1',
        conversationId: matchingConvo,
        user: userId,
        title: 'Matching Share',
      });
      await insertShare({
        shareId: 'share2',
        conversationId: newId(),
        user: userId,
        title: 'Non-matching Share',
      });

      const result = await shareMethods.getSharedLinks(
        userId,
        undefined,
        10,
        'createdAt',
        'desc',
        'search term',
      );

      expect(result.links).toHaveLength(1);
      expect(result.links[0].title).toBe('Matching Share');
      expect(searchConvosMock).toHaveBeenCalledWith('search term', {
        filter: `user = "${userId}"`,
      });
    });

    test('should handle empty results', async () => {
      const userId = await seedUser(t.db);
      const result = await shareMethods.getSharedLinks(userId);

      expect(result.links).toHaveLength(0);
      expect(result.hasNextPage).toBe(false);
      expect(result.nextCursor).toBeUndefined();
    });

    test('should return empty when the search index has no hits', async () => {
      const userId = await seedUser(t.db);
      searchConvosMock.mockResolvedValue([]);

      await insertShare({
        shareId: 'share1',
        conversationId: newId(),
        user: userId,
        title: 'Share',
      });

      const result = await shareMethods.getSharedLinks(
        userId,
        undefined,
        10,
        'createdAt',
        'desc',
        'search term',
      );

      expect(result.links).toHaveLength(0);
      expect(result.hasNextPage).toBe(false);
    });

    test('should only return shares for the specified user', async () => {
      const userId1 = await seedUser(t.db);
      const userId2 = await seedUser(t.db);

      await insertShare({
        shareId: 'share1',
        conversationId: newId(),
        user: userId1,
        title: 'User 1 Share',
      });
      await insertShare({
        shareId: 'share2',
        conversationId: newId(),
        user: userId2,
        title: 'User 2 Share',
      });
      await insertShare({
        shareId: 'share3',
        conversationId: newId(),
        user: userId1,
        title: 'Another User 1 Share',
      });

      const result1 = await shareMethods.getSharedLinks(userId1);
      const result2 = await shareMethods.getSharedLinks(userId2);

      expect(result1.links).toHaveLength(2);
      expect(result1.links.every((link) => link.title.includes('User 1'))).toBe(true);

      expect(result2.links).toHaveLength(1);
      expect(result2.links[0].title).toBe('User 2 Share');
    });
  });

  describe('updateSharedLink', () => {
    test('should update shared link with new messages', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      const oldShareId = `share_${nanoid()}`;

      const initial = await insertMessage({
        conversationId,
        userId,
        text: 'Initial message',
        isCreatedByUser: true,
      });

      await insertShare({
        shareId: oldShareId,
        conversationId,
        user: userId,
        messages: [initial.id],
      });

      await insertMessage({ conversationId, userId, text: 'New message' });

      const result = await shareMethods.updateSharedLink(userId, oldShareId);

      expect(result._id).toBeDefined();
      expect(result.shareId).not.toBe(oldShareId);
      expect(result.conversationId).toBe(conversationId);

      const updatedShare = await selectShare(result.shareId);
      expect(updatedShare?.messageIds).toHaveLength(2);
    });

    test('should preserve stale expiration when updating without an expiration decision', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      const shareId = `share_${nanoid()}`;
      const expiresAt = new Date('2030-01-01T00:00:00.000Z');

      await insertShare({ shareId, conversationId, user: userId, expiredAt: expiresAt });
      await insertMessage({
        conversationId,
        userId,
        text: 'Retained no longer applies',
        isCreatedByUser: true,
      });

      const result = await shareMethods.updateSharedLink(userId, shareId);
      const updatedShare = await selectShare(result.shareId);

      expect(updatedShare?.expiredAt?.toISOString()).toBe(expiresAt.toISOString());
    });

    test('should clear stale expiration when updating with null expiration', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      const shareId = `share_${nanoid()}`;
      const expiresAt = new Date('2030-01-01T00:00:00.000Z');

      await insertShare({ shareId, conversationId, user: userId, expiredAt: expiresAt });
      await insertMessage({
        conversationId,
        userId,
        text: 'Retained no longer applies',
        isCreatedByUser: true,
      });

      const result = await shareMethods.updateSharedLink(userId, shareId, undefined, null);
      const updatedShare = await selectShare(result.shareId);

      expect(updatedShare?.expiredAt).toBeNull();
    });

    test('should throw error if share not found', async () => {
      await expect(
        shareMethods.updateSharedLink(await seedUser(t.db), 'non_existent'),
      ).rejects.toThrow('Share not found');
    });

    test('should throw error with missing parameters', async () => {
      await expect(shareMethods.updateSharedLink('', 'share123')).rejects.toThrow(
        'Missing required parameters',
      );
    });

    test('should only update with messages from the same user', async () => {
      const userId = await seedUser(t.db);
      const otherUserId = await seedUser(t.db);
      const conversationId = newId();
      const shareId = `share_${nanoid()}`;

      await insertShare({ shareId, conversationId, user: userId, messages: [] });

      await insertMessage({
        conversationId,
        userId,
        text: 'User message',
        isCreatedByUser: true,
      });
      await insertMessage({
        conversationId,
        userId: otherUserId,
        text: 'Other user message',
        isCreatedByUser: true,
      });

      const result = await shareMethods.updateSharedLink(userId, shareId);

      const updatedShare = await selectShare(result.shareId);
      expect(updatedShare?.messageIds).toHaveLength(1);
      const message = await selectMessage(updatedShare!.messageIds[0]);
      expect(message?.text).toBe('User message');
    });

    test('should update branch target to the latest refreshed message', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      const shareId = `share_${nanoid()}`;
      const rootMessageId = newId();
      const oldAnswerId = newId();
      const rerunPromptId = newId();
      const rerunAnswerId = newId();

      await seedConversation(userId, conversationId, 'Analysis Conversation');

      const root = await insertMessage({
        messageId: rootMessageId,
        conversationId,
        userId,
        text: 'Analyze February 2023 to October 2025',
        isCreatedByUser: true,
        parentMessageId: NO_PARENT,
      });
      const oldAnswer = await insertMessage({
        messageId: oldAnswerId,
        conversationId,
        userId,
        text: 'Old analysis result',
        parentMessageId: rootMessageId,
      });

      await insertShare({
        shareId,
        conversationId,
        user: userId,
        messages: [root.id, oldAnswer.id],
        targetMessageId: oldAnswerId,
      });

      await insertMessage({
        messageId: rerunPromptId,
        conversationId,
        userId,
        text: 'Rerun for March 2023 to January 2026',
        isCreatedByUser: true,
        parentMessageId: oldAnswerId,
      });
      await insertMessage({
        messageId: rerunAnswerId,
        conversationId,
        userId,
        text: 'Updated analysis result',
        parentMessageId: rerunPromptId,
      });

      const result = await shareMethods.updateSharedLink(userId, shareId, rerunAnswerId);
      const updatedShare = await selectShare(result.shareId);
      const sharedMessages = await shareMethods.getSharedMessages(result.shareId);

      expect(result.shareId).not.toBe(shareId);
      expect(result.targetMessageId).toBe(rerunAnswerId);
      expect(updatedShare?.targetMessageId).toBe(rerunAnswerId);
      expect(updatedShare?.messageIds).toHaveLength(4);
      expect(sharedMessages?.messages.map((message) => message.text)).toEqual([
        'Analyze February 2023 to October 2025',
        'Old analysis result',
        'Rerun for March 2023 to January 2026',
        'Updated analysis result',
      ]);
    });

    test('should preserve existing branch target when refresh has no target override', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      const shareId = `share_${nanoid()}`;
      const targetMessageId = newId();

      await insertShare({ shareId, conversationId, user: userId, messages: [], targetMessageId });

      const result = await shareMethods.updateSharedLink(userId, shareId);
      const updatedShare = await selectShare(result.shareId);

      expect(result.targetMessageId).toBe(targetMessageId);
      expect(updatedShare?.targetMessageId).toBe(targetMessageId);
    });

    test('should not allow user to update shared link they do not own', async () => {
      const ownerUserId = await seedUser(t.db);
      const otherUserId = await seedUser(t.db);
      const conversationId = newId();
      const shareId = `share_${nanoid()}`;

      await insertShare({ shareId, conversationId, user: ownerUserId, messages: [] });

      await expect(shareMethods.updateSharedLink(otherUserId, shareId)).rejects.toThrow(
        'Share not found',
      );

      const originalShare = await selectShare(shareId);
      expect(originalShare).toBeDefined();
      expect(originalShare?.userId).toBe(ownerUserId);
    });
  });

  describe('deleteSharedLink', () => {
    test('should delete shared link', async () => {
      const userId = await seedUser(t.db);
      const shareId = `share_${nanoid()}`;

      await insertShare({ shareId, conversationId: newId(), user: userId });

      const result = await shareMethods.deleteSharedLink(userId, shareId);

      expect(result).toBeDefined();
      expect(result?.success).toBe(true);
      expect(result?.shareId).toBe(shareId);

      expect(await selectShare(shareId)).toBeUndefined();
    });

    test('should return null if share not found', async () => {
      const result = await shareMethods.deleteSharedLink(await seedUser(t.db), 'non_existent');
      expect(result).toBeNull();
    });

    test('should not delete share from different user', async () => {
      const userId1 = await seedUser(t.db);
      const userId2 = await seedUser(t.db);
      const shareId = `share_${nanoid()}`;

      await insertShare({ shareId, conversationId: newId(), user: userId1 });

      const result = await shareMethods.deleteSharedLink(userId2, shareId);
      expect(result).toBeNull();

      expect(await selectShare(shareId)).toBeDefined();
    });

    test('should handle missing parameters for deleteSharedLink', async () => {
      await expect(shareMethods.deleteSharedLink('', 'share123')).rejects.toThrow(
        'Missing required parameters',
      );

      await expect(shareMethods.deleteSharedLink('user123', '')).rejects.toThrow(
        'Missing required parameters',
      );
    });
  });

  describe('getSharedLink', () => {
    test('should retrieve existing shared link', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      const shareId = `share_${nanoid()}`;

      await insertShare({ shareId, conversationId, user: userId });

      const result = await shareMethods.getSharedLink(userId, conversationId);

      expect(result._id).toBeDefined();
      expect(result.success).toBe(true);
      expect(result.shareId).toBe(shareId);
    });

    test('should return null shareId if not found', async () => {
      const result = await shareMethods.getSharedLink(await seedUser(t.db), newId());

      expect(result.success).toBe(false);
      expect(result.shareId).toBeNull();
    });

    test('should return null shareId for expired shares', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();

      await insertShare({
        shareId: 'share123',
        conversationId,
        user: userId,
        expiredAt: new Date(Date.now() - 60 * 60 * 1000),
      });

      const result = await shareMethods.getSharedLink(userId, conversationId);

      expect(result.success).toBe(false);
      expect(result.shareId).toBeNull();
    });

    test('should not return share from different user', async () => {
      const userId1 = await seedUser(t.db);
      const userId2 = await seedUser(t.db);
      const conversationId = newId();

      await insertShare({ shareId: 'share123', conversationId, user: userId1 });

      const result = await shareMethods.getSharedLink(userId2, conversationId);

      expect(result.success).toBe(false);
      expect(result.shareId).toBeNull();
    });

    test('should handle missing parameters for getSharedLink', async () => {
      await expect(shareMethods.getSharedLink('', 'conv123')).rejects.toThrow(
        'Missing required parameters',
      );

      await expect(shareMethods.getSharedLink('user123', '')).rejects.toThrow(
        'Missing required parameters',
      );
    });
  });

  describe('deleteAllSharedLinks', () => {
    test('should delete all shared links for a user', async () => {
      const userId = await seedUser(t.db);
      const otherUserId = await seedUser(t.db);

      await insertShare({ shareId: 'share1', conversationId: newId(), user: userId });
      await insertShare({ shareId: 'share2', conversationId: newId(), user: userId });
      await insertShare({ shareId: 'share3', conversationId: newId(), user: otherUserId });

      const result = await shareMethods.deleteAllSharedLinks(userId);

      expect(result.deletedCount).toBe(2);
      expect(result.deletedIds).toHaveLength(2);
      expect(result.message).toContain('successfully');

      const remaining = await t.db.select().from(sharedLinks);
      expect(remaining).toHaveLength(1);
      expect(remaining[0].userId).toBe(otherUserId);
    });

    test('should handle when no shares exist', async () => {
      const result = await shareMethods.deleteAllSharedLinks(await seedUser(t.db));

      expect(result.deletedCount).toBe(0);
      expect(result.message).toContain('successfully');
    });
  });

  describe('deleteConvoSharedLink', () => {
    test('should delete all shared links for a specific conversation', async () => {
      const userId = await seedUser(t.db);
      const conversationId1 = newId();
      const conversationId2 = newId();

      await insertShare({ shareId: 'share1', conversationId: conversationId1, user: userId });
      await insertShare({ shareId: 'share2', conversationId: conversationId1, user: userId });
      await insertShare({ shareId: 'share3', conversationId: conversationId2, user: userId });

      const result = await shareMethods.deleteConvoSharedLink(userId, conversationId1);

      expect(result.deletedCount).toBe(2);
      expect(result.message).toContain('successfully');

      const remaining = await t.db.select().from(sharedLinks);
      expect(remaining).toHaveLength(1);
      expect(remaining[0].conversationId).toBe(conversationId2);
    });

    test('should only delete shares for the specified user and conversation', async () => {
      const userId1 = await seedUser(t.db);
      const userId2 = await seedUser(t.db);
      const conversationId = newId();
      const otherConversationId = newId();

      await insertShare({ shareId: 'share1', conversationId, user: userId1 });
      await insertShare({ shareId: 'share2', conversationId, user: userId2 });
      await insertShare({ shareId: 'share3', conversationId: otherConversationId, user: userId1 });

      const result = await shareMethods.deleteConvoSharedLink(userId1, conversationId);

      expect(result.deletedCount).toBe(1);

      const remaining = await t.db.select().from(sharedLinks);
      expect(remaining).toHaveLength(2);
      expect(
        remaining.some((s) => s.userId === userId2 && s.conversationId === conversationId),
      ).toBe(true);
      expect(
        remaining.some((s) => s.userId === userId1 && s.conversationId === otherConversationId),
      ).toBe(true);
    });

    test('should handle when no shares exist for the conversation', async () => {
      const result = await shareMethods.deleteConvoSharedLink(await seedUser(t.db), newId());

      expect(result.deletedCount).toBe(0);
      expect(result.message).toContain('successfully');
    });

    test('should throw error when userId is missing', async () => {
      await expect(shareMethods.deleteConvoSharedLink('', 'conv123')).rejects.toThrow(
        'Missing required parameters',
      );
    });

    test('should throw error when conversationId is missing', async () => {
      await expect(shareMethods.deleteConvoSharedLink('user123', '')).rejects.toThrow(
        'Missing required parameters',
      );
    });
  });

  describe('route helpers', () => {
    test('getSharedLinkConversationId resolves the owning conversation, null otherwise', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      const shareId = `share_${nanoid()}`;
      await insertShare({ shareId, conversationId, user: userId });

      expect(await shareMethods.getSharedLinkConversationId(userId, shareId)).toBe(conversationId);
      expect(await shareMethods.getSharedLinkConversationId(userId, 'missing')).toBeNull();
      expect(
        await shareMethods.getSharedLinkConversationId(await seedUser(t.db), shareId),
      ).toBeNull();
    });

    test('getSharedLinkOwner resolves the owner by internal id', async () => {
      const userId = await seedUser(t.db);
      const shareId = `share_${nanoid()}`;
      const id = await insertShare({ shareId, conversationId: newId(), user: userId });

      expect(await shareMethods.getSharedLinkOwner(id)).toBe(userId);
      expect(await shareMethods.getSharedLinkOwner(newId())).toBeNull();
    });
  });

  describe('Anonymization', () => {
    test('should consistently anonymize IDs', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      const shareId = `share_${nanoid()}`;
      const messageId1 = newId();
      const messageId2 = newId();

      const first = await insertMessage({
        messageId: messageId1,
        conversationId,
        userId,
        text: 'First message',
        isCreatedByUser: true,
        parentMessageId: NO_PARENT,
      });
      const second = await insertMessage({
        messageId: messageId2,
        conversationId,
        userId,
        text: 'Second message',
        parentMessageId: messageId1,
      });

      await insertShare({ shareId, conversationId, user: userId, messages: [first.id, second.id] });

      const result = await shareMethods.getSharedMessages(shareId);

      expect(result?.messages).toHaveLength(2);
      expect(result?.messages[1].parentMessageId).toBe(result?.messages[0].messageId);
      expect(result?.messages[0].conversationId).toBe(result?.conversationId);
      expect(result?.messages[1].conversationId).toBe(result?.conversationId);
    });

    test('should handle NO_PARENT constant correctly', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      const shareId = `share_${nanoid()}`;

      const message = await insertMessage({
        conversationId,
        userId,
        text: 'Root message',
        isCreatedByUser: true,
        parentMessageId: NO_PARENT,
      });

      await insertShare({ shareId, conversationId, user: userId, messages: [message.id] });

      const result = await shareMethods.getSharedMessages(shareId);

      expect(result?.messages[0].parentMessageId).toBe(Constants.NO_PARENT);
    });

    test('should handle messages with assistant_id model', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      const shareId = `share_${nanoid()}`;

      const message = await insertMessage({
        conversationId,
        userId,
        text: 'Assistant message',
        model: 'asst_123456',
      });

      await insertShare({ shareId, conversationId, user: userId, messages: [message.id] });

      const result = await shareMethods.getSharedMessages(shareId);

      expect(result?.messages[0].model).toMatch(/^a_/);
    });

    test('should handle concurrent share creation', async () => {
      const userId = await seedUser(t.db);
      const conversationIds = Array.from({ length: 5 }, () => newId());

      for (const id of conversationIds) {
        await seedConversation(userId, id, `Conversation ${id}`);
        await insertMessage({
          conversationId: id,
          userId,
          text: `Message for ${id}`,
          isCreatedByUser: true,
        });
      }

      const results = await Promise.all(
        conversationIds.map((id) => shareMethods.createSharedLink(userId, id)),
      );

      expect(results).toHaveLength(5);
      results.forEach((result, index) => {
        expect(result.shareId).toBeDefined();
        expect(result.conversationId).toBe(conversationIds[index]);
      });
    });
  });

  describe('file snapshots', () => {
    test('createSharedLink captures snapshots from message files and attachments', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      await seedConversation(userId, conversationId, 'Files Convo');

      const imageId = await insertFile(userId, {
        type: 'image/png',
        filename: 'pic.png',
        filepath: `/images/${userId}/pic.png`,
        width: 100,
        height: 80,
      });
      const docId = await insertFile(userId);

      await insertMessage({
        conversationId,
        userId,
        text: 'with image',
        isCreatedByUser: true,
        files: [{ file_id: imageId, type: 'image/png', filepath: `/images/${userId}/pic.png` }],
      });
      await insertMessage({
        conversationId,
        userId,
        text: 'with attachment',
        attachments: [{ file_id: docId, type: 'application/pdf' }],
      });

      const result = await shareMethods.createSharedLink(userId, conversationId);
      const saved = await selectShare(result.shareId);
      const snapshots = saved?.fileSnapshots as SharedFileSnapshot[];

      expect(snapshots).toHaveLength(2);
      const byId = new Map(snapshots.map((s) => [s.file_id, s]));
      expect(byId.get(imageId)?.source).toBe('local');
      expect(byId.get(imageId)?.storageKey).toBeUndefined();
      expect(byId.get(docId)?.filename).toBe('report.pdf');
      expect(byId.get(docId)?.filepath).toBe(`/uploads/${userId}/${docId}`);
    });

    test('createSharedLink with snapshotFiles=false stores no snapshots', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      await seedConversation(userId, conversationId, 'Files Convo');
      const docId = await insertFile(userId);
      await insertMessage({
        conversationId,
        userId,
        text: 'hi',
        isCreatedByUser: true,
        files: [{ file_id: docId }],
      });

      const result = await shareMethods.createSharedLink(
        userId,
        conversationId,
        undefined,
        undefined,
        false,
      );
      const saved = await selectShare(result.shareId);
      expect(saved?.fileSnapshots).toBeNull();
    });

    test('snapshots skip non-streamable sources and missing file records', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      await seedConversation(userId, conversationId, 'Files Convo');

      const remoteId = await insertFile(userId, { source: 'openai' });
      const ghostId = newId();

      await insertMessage({
        conversationId,
        userId,
        text: 'hi',
        isCreatedByUser: true,
        files: [{ file_id: remoteId }, { file_id: ghostId }],
      });

      const result = await shareMethods.createSharedLink(userId, conversationId);
      const saved = await selectShare(result.shareId);
      expect((saved?.fileSnapshots as SharedFileSnapshot[]) ?? []).toHaveLength(0);
    });

    test('getSharedMessages rewrites snapshotted file URLs to the share route', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      await seedConversation(userId, conversationId, 'Files Convo');
      const docId = await insertFile(userId);

      await insertMessage({
        conversationId,
        userId,
        text: 'doc',
        isCreatedByUser: true,
        files: [
          { file_id: docId, type: 'application/pdf', filepath: `/uploads/${userId}/${docId}` },
        ],
      });

      const { shareId } = await shareMethods.createSharedLink(userId, conversationId);
      const result = await shareMethods.getSharedMessages(shareId);

      const file = (result?.messages[0].files?.[0] ?? {}) as Record<string, unknown>;
      expect(file.filepath).toBe(`/api/share/${shareId}/files/${docId}`);
      expect(String(file.filepath)).not.toContain(userId);
    });

    test('getSharedMessages neutralizes URLs for non-snapshotted files', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      await seedConversation(userId, conversationId, 'Files Convo');
      const remoteId = await insertFile(userId, { source: 'openai' });
      const originalPath = `/uploads/${userId}/${remoteId}`;

      await insertMessage({
        conversationId,
        userId,
        text: 'doc',
        isCreatedByUser: true,
        files: [{ file_id: remoteId, filepath: originalPath }],
      });

      const { shareId } = await shareMethods.createSharedLink(userId, conversationId);
      const result = await shareMethods.getSharedMessages(shareId);
      const file = (result?.messages[0].files?.[0] ?? {}) as Record<string, unknown>;
      expect(file.filepath).toBeUndefined();
      expect(file.preview).toBeUndefined();
    });

    test('updateSharedLink recomputes snapshots from current messages', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      await seedConversation(userId, conversationId, 'Files Convo');
      await insertMessage({
        conversationId,
        userId,
        text: 'no files yet',
        isCreatedByUser: true,
      });

      const created = await shareMethods.createSharedLink(userId, conversationId);
      let saved = await selectShare(created.shareId);
      expect((saved?.fileSnapshots as SharedFileSnapshot[]) ?? []).toHaveLength(0);

      const docId = await insertFile(userId);
      await insertMessage({
        conversationId,
        userId,
        text: 'now with a file',
        files: [{ file_id: docId }],
      });

      const updated = await shareMethods.updateSharedLink(userId, created.shareId);
      saved = await selectShare(updated.shareId);
      const snapshots = saved?.fileSnapshots as SharedFileSnapshot[];
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0].file_id).toBe(docId);
    });

    test('getSharedLinkFile returns the entry, null for unknown files', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      await seedConversation(userId, conversationId, 'Files Convo');
      const docId = await insertFile(userId);
      await insertMessage({
        conversationId,
        userId,
        text: 'doc',
        isCreatedByUser: true,
        files: [{ file_id: docId }],
      });

      const { shareId } = await shareMethods.createSharedLink(userId, conversationId);

      const found = await shareMethods.getSharedLinkFile(shareId, docId);
      expect(found.file?.file_id).toBe(docId);
      expect(found.hasSnapshots).toBe(true);

      const missing = await shareMethods.getSharedLinkFile(shareId, newId());
      expect(missing.file).toBeNull();
      expect(missing.hasSnapshots).toBe(true);
    });

    test('backfillSharedLinkFiles populates a legacy share missing snapshots', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      await seedConversation(userId, conversationId, 'Files Convo');
      const docId = await insertFile(userId);
      const message = await insertMessage({
        conversationId,
        userId,
        text: 'doc',
        isCreatedByUser: true,
        files: [{ file_id: docId }],
      });

      const shareId = `share_${nanoid()}`;
      await insertShare({ shareId, conversationId, user: userId, messages: [message.id] });

      const before = await shareMethods.getSharedLinkFile(shareId, docId);
      expect(before.file).toBeNull();
      expect(before.hasSnapshots).toBe(false);

      const backfilled = await shareMethods.backfillSharedLinkFiles(shareId, docId);
      expect((backfilled as SharedFileSnapshot)?.file_id).toBe(docId);

      const saved = await selectShare(shareId);
      expect(saved?.fileSnapshots as SharedFileSnapshot[]).toHaveLength(1);
    });

    test('does not snapshot a file owned by another user', async () => {
      const userId = await seedUser(t.db);
      const otherUserId = await seedUser(t.db);
      const conversationId = newId();
      await seedConversation(userId, conversationId, 'Files Convo');
      const victimId = await insertFile(otherUserId);

      await insertMessage({
        conversationId,
        userId,
        text: 'borrowed file id',
        isCreatedByUser: true,
        files: [{ file_id: victimId }],
      });

      const result = await shareMethods.createSharedLink(userId, conversationId);
      const saved = await selectShare(result.shareId);
      expect((saved?.fileSnapshots as SharedFileSnapshot[]) ?? []).toHaveLength(0);
    });

    test('getSharedMessages strips files when the admin feature is disabled', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      await seedConversation(userId, conversationId, 'Files Convo');
      const docId = await insertFile(userId);
      const originalPath = `/uploads/${userId}/${docId}`;
      await insertMessage({
        conversationId,
        userId,
        text: 'doc',
        isCreatedByUser: true,
        files: [{ file_id: docId, filepath: originalPath }],
      });

      const { shareId } = await shareMethods.createSharedLink(userId, conversationId);
      const result = await shareMethods.getSharedMessages(shareId, undefined, {
        snapshotFiles: false,
      });
      expect(result?.messages[0].files).toBeUndefined();
    });

    test('createSharedLink with snapshotFiles=false strips files and skips snapshots', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      await seedConversation(userId, conversationId, 'Files Convo');
      const docId = await insertFile(userId);
      const originalPath = `/uploads/${userId}/${docId}`;
      await insertMessage({
        conversationId,
        userId,
        text: 'doc with file',
        isCreatedByUser: true,
        files: [{ file_id: docId, type: 'image/png', filepath: originalPath }],
      });

      const { shareId } = await shareMethods.createSharedLink(
        userId,
        conversationId,
        undefined,
        undefined,
        false,
      );

      const saved = await selectShare(shareId);
      expect(saved?.snapshotFiles).toBe(false);
      expect(saved?.fileSnapshots).toBeNull();

      const result = await shareMethods.getSharedMessages(shareId, undefined, {
        snapshotFiles: true,
      });
      expect(result?.messages[0].files).toBeUndefined();

      const after = await selectShare(shareId);
      expect(after?.fileSnapshots).toBeNull();
    });

    test('getSharedLink surfaces the per-link snapshotFiles choice', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      await seedConversation(userId, conversationId, 'Files Convo');
      await insertMessage({ conversationId, userId, text: 'hi', isCreatedByUser: true });

      await shareMethods.createSharedLink(userId, conversationId, undefined, undefined, false);
      const link = await shareMethods.getSharedLink(userId, conversationId);
      expect(link.snapshotFiles).toBe(false);
    });

    test('getSharedMessages backfills and rewrites a legacy share on read', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      await seedConversation(userId, conversationId, 'Files Convo');
      const docId = await insertFile(userId);
      const message = await insertMessage({
        conversationId,
        userId,
        text: 'doc',
        isCreatedByUser: true,
        files: [{ file_id: docId, filepath: `/uploads/${userId}/${docId}` }],
      });

      const shareId = `share_${nanoid()}`;
      await insertShare({ shareId, conversationId, user: userId, messages: [message.id] });

      const result = await shareMethods.getSharedMessages(shareId);
      const file = (result?.messages[0].files?.[0] ?? {}) as Record<string, unknown>;
      expect(file.filepath).toBe(`/api/share/${shareId}/files/${docId}`);

      const saved = await selectShare(shareId);
      expect(saved?.fileSnapshots as SharedFileSnapshot[]).toHaveLength(1);
    });

    test('does not snapshot transient text-source files', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      await seedConversation(userId, conversationId, 'Files Convo');
      const textId = await insertFile(userId, { source: 'text' });
      await insertMessage({
        conversationId,
        userId,
        text: 'rag context',
        isCreatedByUser: true,
        files: [{ file_id: textId }],
      });

      const result = await shareMethods.createSharedLink(userId, conversationId);
      const saved = await selectShare(result.shareId);
      expect((saved?.fileSnapshots as SharedFileSnapshot[]) ?? []).toHaveLength(0);
    });

    test('updateSharedLink clears snapshots when snapshotFiles is disabled', async () => {
      const userId = await seedUser(t.db);
      const conversationId = newId();
      await seedConversation(userId, conversationId, 'Files Convo');
      const docId = await insertFile(userId);
      await insertMessage({
        conversationId,
        userId,
        text: 'doc',
        isCreatedByUser: true,
        files: [{ file_id: docId }],
      });

      const created = await shareMethods.createSharedLink(userId, conversationId);
      let saved = await selectShare(created.shareId);
      expect(saved?.fileSnapshots as SharedFileSnapshot[]).toHaveLength(1);

      const updated = await shareMethods.updateSharedLink(
        userId,
        created.shareId,
        undefined,
        undefined,
        false,
      );
      saved = await selectShare(updated.shareId);
      expect(saved?.fileSnapshots).toBeNull();
    });
  });
});
