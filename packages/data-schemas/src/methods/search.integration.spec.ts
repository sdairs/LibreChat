import { EModelEndpoint } from 'librechat-data-provider';

import type { TestSearch, TestDb } from '~/testing';
import type { ConversationMethods } from './conversation';
import type { MessageMethods } from './message';

import {
  createTestDb,
  createTestSearch,
  awaitSettled,
  seedUser,
  truncateAllTables,
} from '~/testing';
import { searchMessagesIndex, searchConversationsIndex } from '~/clickhouse';
import { createConversationMethods } from './conversation';
import { createMessageMethods } from './message';
import { setDbForTests, newId } from '~/db';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

jest.setTimeout(120_000);

let pg: TestDb;
let search: TestSearch;
let messageMethods: MessageMethods;
let conversationMethods: ConversationMethods;
let userA: string;
let userB: string;

interface Hit {
  id: string;
  text?: string;
  sender?: string;
  title?: string;
}

/** FINAL, `is_deleted = 0` message rows visible to a `(conversation, user)` slice. */
async function visibleMessages(conversationId: string, userId: string): Promise<Hit[]> {
  const rs = await search.client.query({
    query: `SELECT message_id AS id, text, sender FROM messages_search FINAL
            WHERE conversation_id = {c:UUID} AND user_id = {u:UUID} AND is_deleted = 0
            ORDER BY updated_at`,
    query_params: { c: conversationId, u: userId },
    format: 'JSONEachRow',
  });
  return rs.json<Hit>();
}

/** FINAL, `is_deleted = 0` conversation rows visible to a `(conversation, user)` slice. */
async function visibleConvos(conversationId: string, userId: string): Promise<Hit[]> {
  const rs = await search.client.query({
    query: `SELECT conversation_id AS id, title FROM convos_search FINAL
            WHERE conversation_id = {c:UUID} AND user_id = {u:UUID} AND is_deleted = 0`,
    query_params: { c: conversationId, u: userId },
    format: 'JSONEachRow',
  });
  return rs.json<Hit>();
}

/** Physical (non-FINAL) row count for a conversation in a table; excludes lightweight-deleted rows. */
async function physicalCount(
  table: 'messages_search' | 'convos_search',
  conversationId: string,
): Promise<number> {
  const rs = await search.client.query({
    query: `SELECT count() AS n FROM ${table} WHERE conversation_id = {c:UUID}`,
    query_params: { c: conversationId },
    format: 'JSONEachRow',
  });
  const [row] = await rs.json<{ n: string }>();
  return Number(row?.n ?? 0);
}

beforeAll(async () => {
  pg = await createTestDb();
  setDbForTests(pg.app);
  search = await createTestSearch();
  messageMethods = createMessageMethods();
  conversationMethods = createConversationMethods({
    getMessages: messageMethods.getMessages,
    deleteMessages: messageMethods.deleteMessages,
  });
});

afterAll(async () => {
  await search.drop();
  setDbForTests(undefined);
  await pg.drop();
});

beforeEach(async () => {
  await truncateAllTables(pg);
  userA = await seedUser(pg.db);
  userB = await seedUser(pg.db);
});

describe('message dual-write (PG + ClickHouse)', () => {
  it('saveMessage indexes a searchable row carrying the derived search text', async () => {
    const conversationId = newId();
    const messageId = newId();
    await messageMethods.saveMessage(
      { userId: userA },
      { messageId, conversationId, user: userA, text: 'the quick brown fox', sender: 'User' },
    );

    await awaitSettled(async () => (await visibleMessages(conversationId, userA)).length === 1);
    const [hit] = await visibleMessages(conversationId, userA);
    expect(hit.id).toBe(messageId);
    expect(hit.text).toBe('the quick brown fox');
    expect(hit.sender).toBe('User');
  });

  it('updateMessage replaces the prior version in place', async () => {
    const conversationId = newId();
    const messageId = newId();
    await messageMethods.saveMessage(
      { userId: userA },
      { messageId, conversationId, user: userA, text: 'original text' },
    );
    await awaitSettled(async () => (await visibleMessages(conversationId, userA)).length === 1);

    await messageMethods.updateMessage(userA, { messageId, text: 'edited text' });

    await awaitSettled(async () => {
      const hits = await visibleMessages(conversationId, userA);
      return hits.length === 1 && hits[0].text === 'edited text';
    });
    const hits = await visibleMessages(conversationId, userA);
    expect(hits).toHaveLength(1);
    expect(hits[0].text).toBe('edited text');
  });

  it('updateMessageText updates the indexed body', async () => {
    const conversationId = newId();
    const messageId = newId();
    await messageMethods.saveMessage(
      { userId: userA },
      { messageId, conversationId, user: userA, text: 'before' },
    );
    await awaitSettled(async () => (await visibleMessages(conversationId, userA)).length === 1);

    await messageMethods.updateMessageText(userA, { messageId, text: 'after' });

    await awaitSettled(async () => {
      const hits = await visibleMessages(conversationId, userA);
      return hits.length === 1 && hits[0].text === 'after';
    });
    const hits = await visibleMessages(conversationId, userA);
    expect(hits).toHaveLength(1);
    expect(hits[0].text).toBe('after');
  });

  it('a temporary save is tombstoned, not searchable', async () => {
    const conversationId = newId();
    const messageId = newId();
    await messageMethods.saveMessage(
      { userId: userA, isTemporary: true, interfaceConfig: { temporaryChatRetention: 24 } },
      { messageId, conversationId, user: userA, text: 'ephemeral secret' },
    );

    await awaitSettled(async () => (await physicalCount('messages_search', conversationId)) >= 1);
    expect(await visibleMessages(conversationId, userA)).toHaveLength(0);
  });

  it('a visible→temporary flip hides the row; un-temporary makes it reappear', async () => {
    const conversationId = newId();
    const messageId = newId();
    await messageMethods.saveMessage(
      { userId: userA },
      { messageId, conversationId, user: userA, text: 'visible body' },
    );
    await awaitSettled(async () => (await visibleMessages(conversationId, userA)).length === 1);

    await messageMethods.saveMessage(
      { userId: userA, isTemporary: true, interfaceConfig: { temporaryChatRetention: 24 } },
      { messageId, conversationId, user: userA, text: 'visible body' },
    );
    await awaitSettled(async () => (await visibleMessages(conversationId, userA)).length === 0);

    await messageMethods.saveMessage(
      { userId: userA, isTemporary: false },
      { messageId, conversationId, user: userA, text: 'visible body' },
    );
    await awaitSettled(async () => (await visibleMessages(conversationId, userA)).length === 1);
    expect(await visibleMessages(conversationId, userA)).toHaveLength(1);
  });

  it('deleteMessagesSince tombstones the messages after the anchor', async () => {
    const conversationId = newId();
    const anchorId = newId();
    const laterId = newId();
    await messageMethods.saveMessage(
      { userId: userA },
      { messageId: anchorId, conversationId, user: userA, text: 'anchor' },
    );
    /** Awaiting the anchor's visibility guarantees the later message gets a strictly-greater createdAt. */
    await awaitSettled(async () => (await visibleMessages(conversationId, userA)).length === 1);
    await messageMethods.saveMessage(
      { userId: userA },
      { messageId: laterId, conversationId, user: userA, text: 'later' },
    );
    await awaitSettled(async () => (await visibleMessages(conversationId, userA)).length === 2);

    await messageMethods.deleteMessagesSince(userA, { messageId: anchorId, conversationId });

    await awaitSettled(async () => {
      const hits = await visibleMessages(conversationId, userA);
      return hits.length === 1 && hits[0].id === anchorId;
    });
    const hits = await visibleMessages(conversationId, userA);
    expect(hits.map((h) => h.id)).toEqual([anchorId]);
  });

  it('bulkSaveMessages indexes every row', async () => {
    const conversationId = newId();
    const messageId = newId();
    await messageMethods.bulkSaveMessages([
      { messageId, conversationId, user: userA, text: 'bulk message body' },
    ]);

    await awaitSettled(async () => {
      const hits = await visibleMessages(conversationId, userA);
      return hits.length === 1 && hits[0].text === 'bulk message body';
    });
    const hits = await visibleMessages(conversationId, userA);
    expect(hits).toHaveLength(1);
    expect(hits[0].text).toBe('bulk message body');
  });

  it('scopes search rows by user — user B never sees user A ids', async () => {
    const convoA = newId();
    const convoB = newId();
    await messageMethods.saveMessage(
      { userId: userA },
      { messageId: newId(), conversationId: convoA, user: userA, text: 'private to A' },
    );
    await messageMethods.saveMessage(
      { userId: userB },
      { messageId: newId(), conversationId: convoB, user: userB, text: 'private to B' },
    );

    await awaitSettled(async () => (await visibleMessages(convoA, userA)).length === 1);
    await awaitSettled(async () => (await visibleMessages(convoB, userB)).length === 1);
    expect(await visibleMessages(convoA, userB)).toHaveLength(0);
    expect(await visibleMessages(convoB, userA)).toHaveLength(0);
  });
});

describe('conversation dual-write (PG + ClickHouse)', () => {
  it('saveConvo indexes a searchable conversation row', async () => {
    const conversationId = newId();
    await conversationMethods.saveConvo(
      { userId: userA },
      { conversationId, title: 'My Searchable Chat', endpoint: EModelEndpoint.openAI },
    );

    await awaitSettled(async () => {
      const hits = await visibleConvos(conversationId, userA);
      return hits.length === 1 && hits[0].title === 'My Searchable Chat';
    });
    const hits = await visibleConvos(conversationId, userA);
    expect(hits).toHaveLength(1);
    expect(hits[0].title).toBe('My Searchable Chat');
  });

  it('bulkSaveConvos indexes every conversation', async () => {
    const conversationId = newId();
    await conversationMethods.bulkSaveConvos([
      { conversationId, user: userA, title: 'Bulk Chat', endpoint: EModelEndpoint.openAI },
    ]);

    await awaitSettled(async () => {
      const hits = await visibleConvos(conversationId, userA);
      return hits.length === 1 && hits[0].title === 'Bulk Chat';
    });
    const hits = await visibleConvos(conversationId, userA);
    expect(hits).toHaveLength(1);
    expect(hits[0].title).toBe('Bulk Chat');
  });

  it('deleteConvos purges both the conversation and its messages from search', async () => {
    const conversationId = newId();
    await conversationMethods.saveConvo(
      { userId: userA },
      { conversationId, title: 'Doomed Chat', endpoint: EModelEndpoint.openAI },
    );
    await messageMethods.saveMessage(
      { userId: userA },
      { messageId: newId(), conversationId, user: userA, text: 'message under doomed chat' },
    );
    await awaitSettled(async () => (await visibleConvos(conversationId, userA)).length === 1);
    await awaitSettled(async () => (await visibleMessages(conversationId, userA)).length === 1);

    await conversationMethods.deleteConvos(userA, { conversationId });

    await awaitSettled(async () => (await physicalCount('convos_search', conversationId)) === 0);
    await awaitSettled(async () => (await physicalCount('messages_search', conversationId)) === 0);
    expect(await physicalCount('convos_search', conversationId)).toBe(0);
    expect(await physicalCount('messages_search', conversationId)).toBe(0);
  });
});

describe('search read path (Meilisearch parity)', () => {
  it('matches case-insensitively on both haystack and query', async () => {
    const conversationId = newId();
    const messageId = newId();
    await messageMethods.saveMessage(
      { userId: userA },
      { messageId, conversationId, user: userA, text: 'Zanzibar Protocol Overview' },
    );
    await conversationMethods.saveConvo(
      { userId: userA },
      { conversationId, title: 'Zanzibar Planning', endpoint: EModelEndpoint.openAI },
    );
    await awaitSettled(async () => (await visibleMessages(conversationId, userA)).length === 1);
    await awaitSettled(async () => (await visibleConvos(conversationId, userA)).length === 1);

    expect(await searchMessagesIndex('zanzibar', { user: userA })).toContain(messageId);
    expect(await searchMessagesIndex('ZANZIBAR protocol', { user: userA })).toContain(messageId);
    expect(await searchConversationsIndex('zanzibar', { user: userA })).toContain(conversationId);
    expect(await searchConversationsIndex('PLANNING', { user: userA })).toContain(conversationId);
  });

  it('engages the text skip-index for the raw-column hasAnyTokens predicate', async () => {
    const rs = await search.client.query({
      query: `EXPLAIN indexes = 1
              SELECT message_id FROM messages_search FINAL
              WHERE tenant_id = {t:String} AND user_id = {u:UUID} AND hasAnyTokens(text, {q:String})
              ORDER BY updated_at DESC LIMIT 100`,
      query_params: { t: '', u: userA, q: 'zanzibar' },
      format: 'JSONEachRow',
    });
    const plan = (await rs.json<{ explain: string }>()).map((row) => row.explain).join('\n');
    expect(plan).toContain('idx_text');
  });
});
