const express = require('express');
const request = require('supertest');
const { v7: uuidv7 } = require('uuid');
const { setDbForTests } = require('@librechat/data-schemas');
const {
  seedUser,
  createTestDb,
  createTestSearch,
  truncateAllTables,
} = require('@librechat/data-schemas/testing');

// Bypass auth on every mounted router; the per-request user is injected below.
jest.mock('~/server/middleware', () => {
  const actual = jest.requireActual('~/server/middleware');
  return { ...actual, requireJwtAuth: (req, res, next) => next() };
});
jest.mock('~/server/middleware/requireJwtAuth', () => (req, res, next) => next());

const db = require('~/models');

/** Inserts CH search rows and waits for the async insert so a FINAL read sees them immediately. */
async function insertSearchRows(client, table, rows) {
  await client.insert({
    table,
    values: rows,
    format: 'JSONEachRow',
    clickhouse_settings: { async_insert: 1, wait_for_async_insert: 1 },
  });
}

describe('Search endpoints (ClickHouse read path)', () => {
  let app;
  let t;
  let search;
  let currentUser;
  let userA;
  let userB;
  let convoId;
  let messageId;

  const nowIso = () => new Date().toISOString();

  beforeAll(async () => {
    t = await createTestDb();
    setDbForTests(t.app);
    search = await createTestSearch();

    app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = { id: currentUser, role: 'USER' };
      next();
    });
    app.use('/api/messages', require('./messages'));
    app.use('/api/convos', require('./convos'));
    app.use('/api/share', require('./share'));
    app.use('/api/search', require('./search'));
  });

  afterAll(async () => {
    await search.drop();
    setDbForTests(undefined);
    await t.drop();
  });

  beforeEach(async () => {
    await truncateAllTables(t);
    await search.client.command({ query: `TRUNCATE TABLE messages_search` });
    await search.client.command({ query: `TRUNCATE TABLE convos_search` });

    userA = await seedUser(t.db, { email: 'a@example.com' });
    userB = await seedUser(t.db, { email: 'b@example.com' });
    convoId = uuidv7();
    messageId = uuidv7();

    await db.saveConvo(
      { userId: userA },
      { conversationId: convoId, title: 'Zebra safari notes', endpoint: 'openAI' },
    );
    await db.saveMessage(
      { userId: userA },
      { messageId, conversationId: convoId, text: 'the quick brown fox', user: userA },
    );
    await db.createSharedLink(userA, convoId);

    await insertSearchRows(search.client, 'messages_search', [
      {
        message_id: messageId,
        conversation_id: convoId,
        user_id: userA,
        tenant_id: '',
        sender: 'User',
        text: 'the quick brown fox',
        updated_at: nowIso(),
        is_deleted: 0,
      },
    ]);
    await insertSearchRows(search.client, 'convos_search', [
      {
        conversation_id: convoId,
        user_id: userA,
        tenant_id: '',
        title: 'Zebra safari notes',
        tags: [],
        updated_at: nowIso(),
        is_deleted: 0,
      },
    ]);
  });

  describe('GET /api/messages?search', () => {
    it('hydrates matching messages with the convo title and a null cursor', async () => {
      currentUser = userA;
      const res = await request(app).get('/api/messages').query({ search: 'quick' });

      expect(res.status).toBe(200);
      expect(res.body.nextCursor).toBeNull();
      expect(res.body.messages).toHaveLength(1);
      expect(res.body.messages[0]).toMatchObject({
        messageId,
        conversationId: convoId,
        title: 'Zebra safari notes',
      });
    });

    it("does not return another user's messages (tenant/user scoping)", async () => {
      currentUser = userB;
      const res = await request(app).get('/api/messages').query({ search: 'quick' });

      expect(res.status).toBe(200);
      expect(res.body.messages).toEqual([]);
      expect(res.body.nextCursor).toBeNull();
    });

    it('returns no messages when nothing matches the query tokens', async () => {
      currentUser = userA;
      const res = await request(app).get('/api/messages').query({ search: 'nonexistentterm' });

      expect(res.status).toBe(200);
      expect(res.body.messages).toEqual([]);
    });
  });

  describe('GET /api/convos?search', () => {
    it('returns the conversation whose indexed title matches', async () => {
      currentUser = userA;
      const res = await request(app).get('/api/convos').query({ search: 'safari' });

      expect(res.status).toBe(200);
      expect(res.body.conversations).toHaveLength(1);
      expect(res.body.conversations[0].conversationId).toBe(convoId);
      expect(res.body.conversations[0].title).toBe('Zebra safari notes');
    });

    it("does not surface another user's conversation", async () => {
      currentUser = userB;
      const res = await request(app).get('/api/convos').query({ search: 'safari' });

      expect(res.status).toBe(200);
      expect(res.body.conversations).toEqual([]);
    });
  });

  describe('GET /api/share?search', () => {
    it('returns shared links whose conversation title matches', async () => {
      currentUser = userA;
      const res = await request(app).get('/api/share').query({ search: 'safari' });

      expect(res.status).toBe(200);
      expect(res.body.hasNextPage).toBe(false);
      expect(res.body.links).toHaveLength(1);
      expect(res.body.links[0].conversationId).toBe(convoId);
    });

    it('returns an empty page when the search matches nothing', async () => {
      currentUser = userA;
      const res = await request(app).get('/api/share').query({ search: 'nomatchhere' });

      expect(res.status).toBe(200);
      expect(res.body.links).toEqual([]);
      expect(res.body.hasNextPage).toBe(false);
    });
  });

  describe('GET /api/search/enable', () => {
    it('reports true when SEARCH is on and ClickHouse answers a ping', async () => {
      currentUser = userA;
      const res = await request(app).get('/api/search/enable');

      expect(res.status).toBe(200);
      expect(res.body).toBe(true);
    });

    it('reports false when SEARCH is disabled', async () => {
      currentUser = userA;
      const prior = process.env.SEARCH;
      delete process.env.SEARCH;
      try {
        const res = await request(app).get('/api/search/enable');
        expect(res.status).toBe(200);
        expect(res.body).toBe(false);
      } finally {
        process.env.SEARCH = prior;
      }
    });
  });
});
