import type { TestSearch, TestDb } from '~/testing';
import type { MessageSearchRow, ConvoSearchRow } from './rows';

import { createTestDb, createTestSearch, seedUser, truncateAllTables } from '~/testing';
import { reconcileSearchIndexes } from './reconcile';
import { messages, conversations } from '~/db/schema';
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
let userA: string;
let userB: string;

/** Inserts a `messages` row directly (no dual-write), so ClickHouse starts out of sync. */
async function insertPgMessage(
  userId: string,
  conversationId: string,
  overrides: { text?: string; sender?: string; isTemporary?: boolean; expiredAt?: Date } = {},
): Promise<string> {
  const messageId = newId();
  const text = overrides.text ?? 'reconcile body';
  await pg.db.insert(messages).values({
    messageId,
    conversationId,
    userId,
    tenantId: '',
    sender: overrides.sender ?? 'User',
    text,
    searchText: text,
    isTemporary: overrides.isTemporary ?? false,
    expiredAt: overrides.expiredAt,
  });
  return messageId;
}

/** Inserts a `conversations` row directly (no dual-write). */
async function insertPgConvo(userId: string, title: string): Promise<string> {
  const conversationId = newId();
  await pg.db.insert(conversations).values({ conversationId, userId, tenantId: '', title });
  return conversationId;
}

/** Directly inserts search rows (settled), used to seed CH orphans and drift. */
async function insertChRows(
  table: 'messages_search' | 'convos_search',
  rows: Array<MessageSearchRow | ConvoSearchRow>,
): Promise<void> {
  await search.client.insert({
    table,
    values: rows,
    format: 'JSONEachRow',
    clickhouse_settings: { async_insert: 1, wait_for_async_insert: 1 },
  });
}

/** Visible (FINAL, non-tombstone) message ids + text for a user. */
async function visibleMessages(userId: string): Promise<Array<{ id: string; text: string }>> {
  const rs = await search.client.query({
    query: `SELECT message_id AS id, text FROM messages_search FINAL
            WHERE user_id = {u:UUID} AND is_deleted = 0 ORDER BY updated_at`,
    query_params: { u: userId },
    format: 'JSONEachRow',
  });
  return rs.json<{ id: string; text: string }>();
}

/** Visible (FINAL, non-tombstone) conversation ids + title for a user. */
async function visibleConvos(userId: string): Promise<Array<{ id: string; title: string }>> {
  const rs = await search.client.query({
    query: `SELECT conversation_id AS id, title FROM convos_search FINAL
            WHERE user_id = {u:UUID} AND is_deleted = 0 ORDER BY updated_at`,
    query_params: { u: userId },
    format: 'JSONEachRow',
  });
  return rs.json<{ id: string; title: string }>();
}

beforeAll(async () => {
  pg = await createTestDb();
  setDbForTests(pg.app);
  search = await createTestSearch();
});

afterAll(async () => {
  await search.drop();
  setDbForTests(undefined);
  await pg.drop();
});

beforeEach(async () => {
  await truncateAllTables(pg);
  await search.client.command({ query: 'TRUNCATE TABLE messages_search' });
  await search.client.command({ query: 'TRUNCATE TABLE convos_search' });
  userA = await seedUser(pg.db);
  userB = await seedUser(pg.db);
});

describe('reconcileSearchIndexes', () => {
  it('backfills an empty ClickHouse from Postgres (both tables)', async () => {
    const conversationId = await insertPgConvo(userA, 'Backfilled Chat');
    const messageId = await insertPgMessage(userA, conversationId, { text: 'backfilled message' });

    const summary = await reconcileSearchIndexes();

    expect(summary.messages.rebuilt).toBe(1);
    expect(summary.conversations.rebuilt).toBe(1);
    const msgs = await visibleMessages(userA);
    expect(msgs).toEqual([{ id: messageId, text: 'backfilled message' }]);
    const convos = await visibleConvos(userA);
    expect(convos).toEqual([{ id: conversationId, title: 'Backfilled Chat' }]);
  });

  it('is idempotent — a second pass rebuilds nothing when already in sync', async () => {
    const conversationId = await insertPgConvo(userA, 'Stable Chat');
    await insertPgMessage(userA, conversationId, { text: 'stable message' });

    await reconcileSearchIndexes();
    const second = await reconcileSearchIndexes();

    expect(second.messages.rebuilt).toBe(0);
    expect(second.messages.orphaned).toBe(0);
    expect(second.conversations.rebuilt).toBe(0);
    expect(second.conversations.orphaned).toBe(0);
  });

  it('rebuilds a user slice whose ClickHouse rows were deleted', async () => {
    const conversationId = await insertPgConvo(userA, 'Recoverable Chat');
    const messageId = await insertPgMessage(userA, conversationId, { text: 'recoverable' });
    await reconcileSearchIndexes();
    expect(await visibleMessages(userA)).toHaveLength(1);

    await search.client.command({
      query: `DELETE FROM messages_search WHERE user_id = {u:UUID}`,
      query_params: { u: userA },
      clickhouse_settings: { lightweight_deletes_sync: '1' },
    });
    expect(await visibleMessages(userA)).toHaveLength(0);

    const summary = await reconcileSearchIndexes();
    expect(summary.messages.rebuilt).toBe(1);
    expect(await visibleMessages(userA)).toEqual([{ id: messageId, text: 'recoverable' }]);
  });

  it('deletes an orphaned ClickHouse user slice with no Postgres rows', async () => {
    const orphanConvo = newId();
    const orphanMsg = newId();
    await insertChRows('messages_search', [
      {
        message_id: orphanMsg,
        conversation_id: orphanConvo,
        user_id: userB,
        tenant_id: '',
        sender: 'User',
        text: 'orphaned message',
        updated_at: new Date().toISOString(),
        is_deleted: 0,
      },
    ]);
    await insertChRows('convos_search', [
      {
        conversation_id: orphanConvo,
        user_id: userB,
        tenant_id: '',
        title: 'orphaned convo',
        tags: [],
        updated_at: new Date().toISOString(),
        is_deleted: 0,
      },
    ]);
    expect(await visibleMessages(userB)).toHaveLength(1);
    expect(await visibleConvos(userB)).toHaveLength(1);

    const summary = await reconcileSearchIndexes();

    expect(summary.messages.orphaned).toBe(1);
    expect(summary.conversations.orphaned).toBe(1);
    expect(await visibleMessages(userB)).toHaveLength(0);
    expect(await visibleConvos(userB)).toHaveLength(0);
  });

  it('rebuilds a slice whose ClickHouse updated_at drifted from Postgres', async () => {
    const conversationId = await insertPgConvo(userA, 'Drift Chat');
    const messageId = await insertPgMessage(userA, conversationId, { text: 'authoritative' });
    await reconcileSearchIndexes();

    await insertChRows('messages_search', [
      {
        message_id: messageId,
        conversation_id: conversationId,
        user_id: userA,
        tenant_id: '',
        sender: 'User',
        text: 'tampered future version',
        updated_at: new Date(Date.now() + 3_600_000).toISOString(),
        is_deleted: 0,
      },
    ]);
    expect((await visibleMessages(userA))[0].text).toBe('tampered future version');

    const summary = await reconcileSearchIndexes();

    expect(summary.messages.rebuilt).toBe(1);
    expect(await visibleMessages(userA)).toEqual([{ id: messageId, text: 'authoritative' }]);
  });

  it('never backfills temporary or expired Postgres rows', async () => {
    const conversationId = await insertPgConvo(userA, 'Mixed Chat');
    const visibleId = await insertPgMessage(userA, conversationId, { text: 'visible' });
    await insertPgMessage(userA, conversationId, { text: 'ephemeral', isTemporary: true });
    await insertPgMessage(userA, conversationId, {
      text: 'expired',
      expiredAt: new Date(Date.now() - 60_000),
    });

    await reconcileSearchIndexes();

    expect(await visibleMessages(userA)).toEqual([{ id: visibleId, text: 'visible' }]);
  });
});
