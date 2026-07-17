import mongoose from 'mongoose';
import { asc, eq } from 'drizzle-orm';

import type { TestDb } from '../testing/db';

import { createConversationTagMethods, decrementTagCounts } from './conversationTag';
import { createTestDb, seedUser, truncateAllTables } from '../testing';
import { conversations, conversationTags } from '~/db/schema';
import { getDb, getInsertTenantId, newId, setDbForTests } from '~/db';
import { tenantStorage } from '~/config/tenantContext';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const TENANT = 'tenant-conversation-tag-spec';
const run = <T>(fn: () => Promise<T>): Promise<T> => tenantStorage.run({ tenantId: TENANT }, fn);

let t: TestDb;
const methods = createConversationTagMethods(mongoose);

const seedConversation = async (userId: string, tags: string[]): Promise<string> => {
  const conversationId = newId();
  await getDb()
    .insert(conversations)
    .values({ conversationId, userId, endpoint: 'openAI', tags, tenantId: getInsertTenantId() });
  return conversationId;
};

const seedTag = (userId: string, tag: string, position: number, count = 0): Promise<unknown> =>
  getDb()
    .insert(conversationTags)
    .values({ tag, userId, position, count, tenantId: getInsertTenantId() });

const tagsFor = async (
  userId: string,
): Promise<{ tag: string; position: number; count: number }[]> =>
  getDb()
    .select({
      tag: conversationTags.tag,
      position: conversationTags.position,
      count: conversationTags.count,
    })
    .from(conversationTags)
    .where(eq(conversationTags.userId, userId))
    .orderBy(asc(conversationTags.position));

const convoTags = async (conversationId: string): Promise<string[]> => {
  const [row] = await getDb()
    .select({ tags: conversations.tags })
    .from(conversations)
    .where(eq(conversations.conversationId, conversationId))
    .limit(1);
  return row.tags;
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

describe('ConversationTag methods', () => {
  describe('deleteConversationTag', () => {
    it('removes the tag from all conversations that have it', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        await seedTag(userId, 'work', 1);
        const c1 = await seedConversation(userId, ['work', 'important']);
        const c2 = await seedConversation(userId, ['work']);
        const c3 = await seedConversation(userId, ['personal']);

        await methods.deleteConversationTag(userId, 'work');

        expect(await convoTags(c1)).toEqual(['important']);
        expect(await convoTags(c2)).toEqual([]);
        expect(await convoTags(c3)).toEqual(['personal']);
      });
    });

    it('deletes the tag document itself and returns it', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        await seedTag(userId, 'temp', 1);

        const result = await methods.deleteConversationTag(userId, 'temp');

        expect(result).toBeDefined();
        expect(result!.tag).toBe('temp');
        expect(await tagsFor(userId)).toHaveLength(0);
      });
    });

    it('returns null when the tag does not exist', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        const result = await methods.deleteConversationTag(userId, 'nonexistent');
        expect(result).toBeNull();
      });
    });

    it('adjusts positions of tags after the deleted one', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        await seedTag(userId, 'first', 1);
        await seedTag(userId, 'second', 2);
        await seedTag(userId, 'third', 3);

        await methods.deleteConversationTag(userId, 'first');

        const tags = await tagsFor(userId);
        expect(tags).toHaveLength(2);
        expect(tags[0]).toMatchObject({ tag: 'second', position: 1 });
        expect(tags[1]).toMatchObject({ tag: 'third', position: 2 });
      });
    });

    it('does not affect conversations of other users', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        const otherUser = await seedUser(getDb());
        await seedTag(userId, 'shared-name', 1);
        await seedTag(otherUser, 'shared-name', 1);
        const mine = await seedConversation(userId, ['shared-name']);
        const theirs = await seedConversation(otherUser, ['shared-name']);

        await methods.deleteConversationTag(userId, 'shared-name');

        expect(await convoTags(mine)).toEqual([]);
        expect(await convoTags(theirs)).toEqual(['shared-name']);
      });
    });

    it('removes every occurrence of a duplicated tag from a conversation', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        await seedTag(userId, 'dup', 1);
        const conversationId = await seedConversation(userId, ['dup', 'other', 'dup']);

        await methods.deleteConversationTag(userId, 'dup');

        expect(await convoTags(conversationId)).toEqual(['other']);
      });
    });
  });

  describe('createConversationTag', () => {
    it('assigns the next position and adds the tag to the conversation', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        await seedTag(userId, 'existing', 5);
        const conversationId = await seedConversation(userId, []);

        const created = await methods.createConversationTag(userId, {
          tag: 'new-tag',
          description: 'a note',
          addToConversation: true,
          conversationId,
        });

        expect(created!.position).toBe(6);
        expect(created!.count).toBe(1);
        expect(created!.description).toBe('a note');
        expect(created!._id).toEqual(expect.any(String));
        expect(await convoTags(conversationId)).toEqual(['new-tag']);
      });
    });

    it('returns the existing tag without touching the conversation when it already exists', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        await seedTag(userId, 'dupe', 2, 3);
        const conversationId = await seedConversation(userId, []);

        const result = await methods.createConversationTag(userId, {
          tag: 'dupe',
          addToConversation: true,
          conversationId,
        });

        expect(result!.count).toBe(3);
        expect(result!.position).toBe(2);
        expect(await convoTags(conversationId)).toEqual([]);
      });
    });
  });

  describe('updateConversationTag', () => {
    it('renames the tag and rewrites it across conversations', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        await seedTag(userId, 'old', 1);
        const conversationId = await seedConversation(userId, ['old', 'keep']);

        const updated = await methods.updateConversationTag(userId, 'old', { tag: 'renamed' });

        expect(updated!.tag).toBe('renamed');
        expect(await convoTags(conversationId)).toEqual(['renamed', 'keep']);
      });
    });

    it('throws when renaming onto an existing tag', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        await seedTag(userId, 'a', 1);
        await seedTag(userId, 'b', 2);

        await expect(methods.updateConversationTag(userId, 'a', { tag: 'b' })).rejects.toThrow();
      });
    });

    it('shifts sibling positions when moving a tag down', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        await seedTag(userId, 'first', 1);
        await seedTag(userId, 'second', 2);
        await seedTag(userId, 'third', 3);

        await methods.updateConversationTag(userId, 'first', { position: 3 });

        const tags = await tagsFor(userId);
        expect(tags).toEqual([
          expect.objectContaining({ tag: 'second', position: 1 }),
          expect.objectContaining({ tag: 'third', position: 2 }),
          expect.objectContaining({ tag: 'first', position: 3 }),
        ]);
      });
    });

    it('returns null when the tag does not exist', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        expect(await methods.updateConversationTag(userId, 'missing', { tag: 'x' })).toBeNull();
      });
    });
  });

  describe('updateTagsForConversation', () => {
    it('increments added tags, decrements removed tags, and writes the tag set', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        await seedTag(userId, 'keep', 1, 1);
        await seedTag(userId, 'remove', 2, 2);
        const conversationId = await seedConversation(userId, ['keep', 'remove']);

        const result = await methods.updateTagsForConversation(userId, conversationId, [
          'keep',
          'add',
        ]);

        expect(result.sort()).toEqual(['add', 'keep']);
        const byTag = new Map((await tagsFor(userId)).map((r) => [r.tag, r.count]));
        expect(byTag.get('keep')).toBe(1);
        expect(byTag.get('remove')).toBe(1);
        expect(byTag.get('add')).toBe(1);
      });
    });

    it('throws when the conversation does not exist', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        await expect(methods.updateTagsForConversation(userId, newId(), ['x'])).rejects.toThrow();
      });
    });
  });

  describe('bulkIncrementTagCounts', () => {
    it('increments existing tags only and dedupes the input', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        await seedTag(userId, 'known', 1, 4);

        await methods.bulkIncrementTagCounts(userId, ['known', 'known', 'unknown']);

        const byTag = new Map((await tagsFor(userId)).map((r) => [r.tag, r.count]));
        expect(byTag.get('known')).toBe(5);
        expect(byTag.has('unknown')).toBe(false);
      });
    });
  });

  describe('decrementTagCounts', () => {
    it('decrements once per flattened entry and clamps at zero', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        await seedTag(userId, 'many', 1, 5);
        await seedTag(userId, 'floor', 2, 1);

        await decrementTagCounts(mongoose, userId, ['many', 'many', 'floor', 'floor']);

        const byTag = new Map((await tagsFor(userId)).map((r) => [r.tag, r.count]));
        expect(byTag.get('many')).toBe(3);
        expect(byTag.get('floor')).toBe(0);
      });
    });
  });

  describe('getConversationTags', () => {
    it('returns a user tags ordered by position ascending', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        await seedTag(userId, 'b', 2);
        await seedTag(userId, 'a', 1);
        await seedTag(userId, 'c', 3);

        const tags = await methods.getConversationTags(userId);
        expect(tags.map((tagDoc) => tagDoc.tag)).toEqual(['a', 'b', 'c']);
      });
    });
  });

  describe('deleteConversationTags', () => {
    it('deletes every tag matching the user filter and returns the count', async () => {
      await run(async () => {
        const userId = await seedUser(getDb());
        const otherUser = await seedUser(getDb());
        await seedTag(userId, 'one', 1);
        await seedTag(userId, 'two', 2);
        await seedTag(otherUser, 'other', 1);

        const deleted = await methods.deleteConversationTags({ user: userId });

        expect(deleted).toBe(2);
        expect(await tagsFor(userId)).toHaveLength(0);
        expect(await tagsFor(otherUser)).toHaveLength(1);
      });
    });
  });
});
