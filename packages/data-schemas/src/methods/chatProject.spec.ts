import mongoose from 'mongoose';
import { and, eq } from 'drizzle-orm';

import type { TestDb } from '../testing/db';

import { createChatProjectMethods, type ChatProjectMethods } from './chatProject';
import { createTestDb, seedUser, truncateAllTables } from '../testing';
import { chatProjects, conversations } from '~/db/schema';
import { getDb, getInsertTenantId, newId, setDbForTests } from '~/db';
import { tenantStorage } from '~/config/tenantContext';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const TENANT = 'tenant-chat-project-spec';
const run = <T>(fn: () => Promise<T>): Promise<T> => tenantStorage.run({ tenantId: TENANT }, fn);

let t: TestDb;
const methods: ChatProjectMethods = createChatProjectMethods(mongoose);

type ConversationSeed = Partial<typeof conversations.$inferInsert>;

const seedConversation = async (
  userId: string,
  overrides: ConversationSeed = {},
): Promise<string> => {
  const conversationId = overrides.conversationId ?? newId();
  await getDb()
    .insert(conversations)
    .values({
      endpoint: 'openAI',
      ...overrides,
      conversationId,
      userId,
      tenantId: getInsertTenantId(),
    });
  return conversationId;
};

const setLastConversationAt = (projectId: string, date: Date): Promise<unknown> =>
  getDb()
    .update(chatProjects)
    .set({ lastConversationAt: date })
    .where(eq(chatProjects.id, projectId));

const rawConversationProject = async (conversationId: string): Promise<string | null> => {
  const [row] = await getDb()
    .select({ chatProjectId: conversations.chatProjectId })
    .from(conversations)
    .where(eq(conversations.conversationId, conversationId))
    .limit(1);
  return row.chatProjectId;
};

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
});

describe('ChatProject methods', () => {
  it('creates, reads, updates, and lists private projects', async () => {
    await run(async () => {
      const user = await seedUser(getDb());
      const project = await methods.createChatProject(user, {
        name: 'Customer Alpha',
        description: 'Support work',
      });

      expect(project.name).toBe('Customer Alpha');
      expect(project.conversationCount).toBe(0);
      expect(project._id).toEqual(expect.any(String));

      const readProject = await methods.getChatProject(user, project._id!.toString());
      expect(readProject?.description).toBe('Support work');

      const updatedProject = await methods.updateChatProject(user, project._id!.toString(), {
        name: 'Customer Alpha Updated',
      });
      expect(updatedProject?.name).toBe('Customer Alpha Updated');

      const list = await methods.listChatProjects(user, { sortBy: 'name', sortDirection: 'asc' });
      expect(list.projects).toHaveLength(1);
      expect(list.projects[0].name).toBe('Customer Alpha Updated');
    });
  });

  it('paginates projects deterministically when latest activity is null', async () => {
    await run(async () => {
      const user = await seedUser(getDb());
      const staleProject = await methods.createChatProject(user, { name: 'Stale' });
      await methods.createChatProject(user, { name: 'Quiet A' });
      await methods.createChatProject(user, { name: 'Quiet B' });
      const recentProject = await methods.createChatProject(user, { name: 'Recent' });

      await setLastConversationAt(
        staleProject._id!.toString(),
        new Date('2026-01-01T00:00:00.000Z'),
      );
      await setLastConversationAt(
        recentProject._id!.toString(),
        new Date('2026-02-01T00:00:00.000Z'),
      );

      const firstPage = await methods.listChatProjects(user, {
        sortBy: 'lastConversationAt',
        sortDirection: 'desc',
        limit: 3,
      });
      const secondPage = await methods.listChatProjects(user, {
        sortBy: 'lastConversationAt',
        sortDirection: 'desc',
        limit: 3,
        cursor: firstPage.nextCursor,
      });
      const names = [...firstPage.projects, ...secondPage.projects].map((project) => project.name);

      expect(firstPage.projects[0].name).toBe('Recent');
      expect(firstPage.projects[1].name).toBe('Stale');
      expect(firstPage.nextCursor).toBeTruthy();
      expect(secondPage.projects.every((project) => project.lastConversationAt == null)).toBe(true);
      expect(names).toEqual(expect.arrayContaining(['Recent', 'Stale', 'Quiet A', 'Quiet B']));
      expect(new Set(names).size).toBe(4);

      const invalidCursor = Buffer.from(
        JSON.stringify({ primary: 'not-a-date', id: recentProject._id!.toString() }),
      ).toString('base64');
      const invalidCursorPage = await methods.listChatProjects(user, {
        sortBy: 'lastConversationAt',
        sortDirection: 'desc',
        limit: 1,
        cursor: invalidCursor,
      });

      expect(invalidCursorPage.projects[0].name).toBe('Recent');
    });
  });

  it('paginates chat-less projects when a page ends on the last dated project', async () => {
    await run(async () => {
      const user = await seedUser(getDb());
      const staleProject = await methods.createChatProject(user, { name: 'Stale' });
      await methods.createChatProject(user, { name: 'Quiet A' });
      await methods.createChatProject(user, { name: 'Quiet B' });
      const recentProject = await methods.createChatProject(user, { name: 'Recent' });

      await setLastConversationAt(
        staleProject._id!.toString(),
        new Date('2026-01-01T00:00:00.000Z'),
      );
      await setLastConversationAt(
        recentProject._id!.toString(),
        new Date('2026-02-01T00:00:00.000Z'),
      );

      const firstPage = await methods.listChatProjects(user, {
        sortBy: 'lastConversationAt',
        sortDirection: 'desc',
        limit: 2,
      });
      const secondPage = await methods.listChatProjects(user, {
        sortBy: 'lastConversationAt',
        sortDirection: 'desc',
        limit: 2,
        cursor: firstPage.nextCursor,
      });

      expect(firstPage.projects.map((project) => project.name)).toEqual(['Recent', 'Stale']);
      expect(firstPage.nextCursor).toBeTruthy();
      expect(secondPage.projects.map((project) => project.name).sort()).toEqual([
        'Quiet A',
        'Quiet B',
      ]);
      expect(secondPage.projects.every((project) => project.lastConversationAt == null)).toBe(true);
    });
  });

  it('assigns many conversations to one project and updates stats', async () => {
    await run(async () => {
      const user = await seedUser(getDb());
      const project = await methods.createChatProject(user, { name: 'Customer Alpha' });
      const c1 = await seedConversation(user, { title: 'First' });
      const c2 = await seedConversation(user, { title: 'Second' });

      await methods.assignConversationToProject(user, c1, project._id!.toString());
      await methods.assignConversationToProject(user, c2, project._id!.toString());

      const assigned = await getDb()
        .select({ id: conversations.id })
        .from(conversations)
        .where(
          and(
            eq(conversations.userId, user),
            eq(conversations.chatProjectId, project._id!.toString()),
          ),
        );
      const refreshedProject = await methods.getChatProject(user, project._id!.toString());

      expect(assigned).toHaveLength(2);
      expect(refreshedProject?.conversationCount).toBe(2);
      expect(refreshedProject?.lastConversationId).toBeDefined();
    });
  });

  it('excludes retention-hidden conversations from project stats', async () => {
    await run(async () => {
      const user = await seedUser(getDb());
      const project = await methods.createChatProject(user, { name: 'Visible Stats' });
      const chatProjectId = project._id!.toString();
      const visibleDate = new Date('2026-01-01T00:00:00.000Z');
      const hiddenDate = new Date('2026-02-01T00:00:00.000Z');

      const visibleConvo = await seedConversation(user, {
        title: 'Visible',
        chatProjectId,
        isTemporary: false,
        expiredAt: null,
        createdAt: visibleDate,
        updatedAt: visibleDate,
      });
      await seedConversation(user, {
        title: 'Temporary',
        chatProjectId,
        isTemporary: true,
        expiredAt: new Date('2027-03-01T00:00:00.000Z'),
        createdAt: hiddenDate,
        updatedAt: hiddenDate,
      });
      await seedConversation(user, {
        title: 'Expired',
        chatProjectId,
        isTemporary: false,
        expiredAt: new Date('2025-12-01T00:00:00.000Z'),
        createdAt: hiddenDate,
        updatedAt: hiddenDate,
      });

      const refreshedProject = await methods.refreshChatProjectStats(user, chatProjectId);

      expect(refreshedProject?.conversationCount).toBe(1);
      expect(refreshedProject?.lastConversationId).toBe(visibleConvo);
      expect(refreshedProject?.lastConversationAt?.toISOString()).toBe(visibleDate.toISOString());
    });
  });

  it('enforces one project per chat when moving conversations', async () => {
    await run(async () => {
      const user = await seedUser(getDb());
      const firstProject = await methods.createChatProject(user, { name: 'First' });
      const secondProject = await methods.createChatProject(user, { name: 'Second' });
      const c1 = await seedConversation(user, { title: 'First' });

      await methods.assignConversationToProject(user, c1, firstProject._id!.toString());
      await methods.assignConversationToProject(user, c1, secondProject._id!.toString());

      const refreshedFirst = await methods.getChatProject(user, firstProject._id!.toString());
      const refreshedSecond = await methods.getChatProject(user, secondProject._id!.toString());

      expect(await rawConversationProject(c1)).toBe(secondProject._id!.toString());
      expect(refreshedFirst?.conversationCount).toBe(0);
      expect(refreshedSecond?.conversationCount).toBe(1);
    });
  });

  it('deleting a project unassigns chats instead of deleting them', async () => {
    await run(async () => {
      const user = await seedUser(getDb());
      const project = await methods.createChatProject(user, { name: 'Delete me' });
      const c1 = await seedConversation(user, { title: 'First' });
      await methods.assignConversationToProject(user, c1, project._id!.toString());

      const result = await methods.deleteChatProject(user, project._id!.toString());

      expect(result.deletedCount).toBe(1);
      expect(result.modifiedCount).toBe(1);
      expect(await rawConversationProject(c1)).toBeNull();
    });
  });

  it('isolates projects and assignments by user', async () => {
    await run(async () => {
      const user = await seedUser(getDb());
      const otherUser = await seedUser(getDb());
      const project = await methods.createChatProject(user, { name: 'Mine' });
      const theirConvo = await seedConversation(otherUser, { title: 'Theirs' });

      const otherRead = await methods.getChatProject(otherUser, project._id!.toString());
      const assignment = await methods.assignConversationToProject(
        user,
        theirConvo,
        project._id!.toString(),
      );
      const deleteResult = await methods.deleteChatProject(otherUser, project._id!.toString());

      expect(otherRead).toBeNull();
      expect(assignment).toBeNull();
      expect(deleteResult.deletedCount).toBe(0);
    });
  });
});
