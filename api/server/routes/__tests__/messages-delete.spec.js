const express = require('express');
const request = require('supertest');
const { v4: uuidv4 } = require('uuid');
const { setDbForTests, createMethods } = require('@librechat/data-schemas');
const { createTestDb, seedUser, truncateAllTables } = require('@librechat/data-schemas/testing');

jest.mock('@librechat/agents', () => ({
  sleep: jest.fn(),
}));

jest.mock('@librechat/api', () => ({
  unescapeLaTeX: jest.fn((x) => x),
  countTokens: jest.fn().mockResolvedValue(10),
  sendFeedbackScore: jest.fn().mockResolvedValue(undefined),
  traceIdForMessage: jest.fn((messageId) => `trace-${messageId}`),
}));

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
}));

jest.mock('~/models', () => ({
  saveConvo: jest.fn(),
  getMessage: jest.fn(),
  saveMessage: jest.fn(),
  getMessages: jest.fn(),
  updateMessage: jest.fn(),
  deleteMessages: jest.fn(),
  getConvosQueried: jest.fn(),
  searchMessages: jest.fn(),
  getMessagesByCursor: jest.fn(),
}));

jest.mock('~/server/services/Artifacts/update', () => ({
  findAllArtifacts: jest.fn(),
  replaceArtifactContent: jest.fn(),
}));

jest.mock('~/server/middleware/requireJwtAuth', () => (req, res, next) => next());

jest.mock('~/server/middleware', () => {
  const validateMessageReq = jest.fn((req, res, next) => next());
  const prepareMessageRequestValidation = jest.fn((req, res, next) => {
    req.messageRequestValidation = {
      conversationId: 'convo-1',
      shouldFetchMessages: true,
      promise: Promise.resolve({ ok: true }),
    };
    next();
  });
  const sendValidationResponse = jest.fn((res, result) => {
    if (result.send) {
      return res.status(result.status).send(result.body);
    }
    return res.status(result.status).json(result.body);
  });

  return {
    requireJwtAuth: (req, res, next) => next(),
    validateMessageReq,
    sendValidationResponse,
    prepareMessageRequestValidation,
    configMiddleware: (req, res, next) => next(),
  };
});

/* ─── DAL-level tests: real Postgres, proves cross-user deletion is prevented ─── */

describe('deleteMessages – DAL-level IDOR prevention', () => {
  let t;
  let saveMessage;
  let deleteMessages;
  let getMessages;
  let ownerUserId;
  let attackerUserId;

  beforeAll(async () => {
    t = await createTestDb();
    setDbForTests(t.app);
    // Build the real PG-backed message methods directly (avoids `~/models`, which pulls in
    // getLogStores / the fully mocked `@librechat/api` the route-level suite needs stubbed).
    ({ saveMessage, deleteMessages, getMessages } = createMethods());
  });

  afterAll(async () => {
    setDbForTests(undefined);
    await t.drop();
  });

  beforeEach(async () => {
    await truncateAllTables(t);
    ownerUserId = await seedUser(t.db);
    attackerUserId = await seedUser(t.db);
  });

  it("should NOT delete another user's message when attacker supplies victim messageId", async () => {
    const conversationId = uuidv4();
    const victimMsgId = uuidv4();

    await saveMessage(
      { userId: ownerUserId },
      { messageId: victimMsgId, conversationId, user: ownerUserId, text: 'Sensitive owner data' },
    );

    await deleteMessages({ messageId: victimMsgId, user: attackerUserId });

    const rows = await getMessages({ messageId: victimMsgId });
    expect(rows).toHaveLength(1);
    expect(rows[0].user).toBe(ownerUserId);
    expect(rows[0].text).toBe('Sensitive owner data');
  });

  it("should delete the user's own message", async () => {
    const conversationId = uuidv4();
    const ownMsgId = uuidv4();

    await saveMessage(
      { userId: ownerUserId },
      { messageId: ownMsgId, conversationId, user: ownerUserId, text: 'My message' },
    );

    const result = await deleteMessages({ messageId: ownMsgId, user: ownerUserId });
    expect(result.deletedCount).toBe(1);

    const rows = await getMessages({ messageId: ownMsgId });
    expect(rows).toHaveLength(0);
  });

  it('should scope deletion by conversationId, messageId, and user together', async () => {
    const convoA = uuidv4();
    const convoB = uuidv4();
    const msgA1 = uuidv4();
    const msgB1 = uuidv4();

    await saveMessage(
      { userId: ownerUserId },
      { messageId: msgA1, conversationId: convoA, user: ownerUserId, text: 'A1' },
    );
    await saveMessage(
      { userId: ownerUserId },
      { messageId: msgB1, conversationId: convoB, user: ownerUserId, text: 'B1' },
    );

    await deleteMessages({ messageId: msgA1, conversationId: convoA, user: attackerUserId });

    const remaining = await getMessages({ user: ownerUserId });
    expect(remaining).toHaveLength(2);
  });
});

/* ─── Route-level tests: supertest + mocked deleteMessages ─── */

describe('DELETE /:conversationId/:messageId – route handler', () => {
  let app;
  const { deleteMessages } = require('~/models');

  const authenticatedUserId = 'user-owner-123';

  beforeAll(() => {
    const messagesRouter = require('../messages');

    app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = { id: authenticatedUserId };
      next();
    });
    app.use('/api/messages', messagesRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should pass user and conversationId in the deleteMessages filter', async () => {
    deleteMessages.mockResolvedValue({ deletedCount: 1 });

    await request(app).delete('/api/messages/convo-1/msg-1');

    expect(deleteMessages).toHaveBeenCalledTimes(1);
    expect(deleteMessages).toHaveBeenCalledWith({
      messageId: 'msg-1',
      conversationId: 'convo-1',
      user: authenticatedUserId,
    });
  });

  it('should return 204 on successful deletion', async () => {
    deleteMessages.mockResolvedValue({ deletedCount: 1 });

    const response = await request(app).delete('/api/messages/convo-1/msg-owned');

    expect(response.status).toBe(204);
    expect(deleteMessages).toHaveBeenCalledWith({
      messageId: 'msg-owned',
      conversationId: 'convo-1',
      user: authenticatedUserId,
    });
  });

  it('should return 500 when deleteMessages throws', async () => {
    deleteMessages.mockRejectedValue(new Error('DB failure'));

    const response = await request(app).delete('/api/messages/convo-1/msg-1');

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: 'Internal server error' });
  });
});
