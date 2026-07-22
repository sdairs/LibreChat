const express = require('express');
const passport = require('passport');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { setDbForTests } = require('@librechat/data-schemas');
const { createTestDb, seedUser, truncateAllTables } = require('@librechat/data-schemas/testing');
const { createPatHandlers } = require('@librechat/api');
const { SystemRoles } = require('librechat-data-provider');

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

jest.mock('~/cache', () => ({
  getLogStores: jest.fn(() => ({ get: jest.fn(), set: jest.fn() })),
}));

const models = require('~/models');
const { jwtLogin, patLogin } = require('~/strategies');
const requireJwtAuth = require('~/server/middleware/requireJwtAuth');

let t;
let app;

const buildApp = () => {
  passport.use(jwtLogin());
  passport.use('pat', patLogin());

  const server = express();
  server.use(express.json());
  server.use(passport.initialize());

  const handlers = createPatHandlers({
    createPat: models.createPat,
    listPats: models.listPats,
    deletePat: models.deletePat,
  });

  server.post('/api/auth/pat', requireJwtAuth, handlers.createPat);
  server.get('/api/auth/pat', requireJwtAuth, handlers.listPats);
  server.delete('/api/auth/pat/current', requireJwtAuth, handlers.deleteCurrentPat);
  server.delete('/api/auth/pat/:id', requireJwtAuth, handlers.deletePat);
  server.get('/api/probe', requireJwtAuth, (req, res) =>
    res.json({ userId: req.user.id, strategy: req.authStrategy }),
  );
  return server;
};

const jwtFor = (id) => jwt.sign({ id }, process.env.JWT_SECRET);

beforeAll(async () => {
  t = await createTestDb();
  setDbForTests(t.app);
  app = buildApp();
});

afterAll(async () => {
  setDbForTests(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
});

describe('PAT auth — end to end through requireJwtAuth', () => {
  it('mints with a JWT, authenticates on a protected route, lists, blocks PAT-mint, and revokes', async () => {
    const userId = await seedUser(t.db, { role: SystemRoles.USER });
    const bearerJwt = jwtFor(userId);

    // 1. mint with a JWT
    const mint = await request(app)
      .post('/api/auth/pat')
      .set('Authorization', `Bearer ${bearerJwt}`)
      .send({ name: 'librecode @ ci' });
    expect(mint.status).toBe(201);
    const token = mint.body.token;
    expect(token).toMatch(/^lcp_[0-9a-f]{64}$/);

    // 2. the PAT authenticates a requireJwtAuth-protected probe route
    const probe = await request(app).get('/api/probe').set('Authorization', `Bearer ${token}`);
    expect(probe.status).toBe(200);
    expect(probe.body.userId).toBe(userId);
    expect(probe.body.strategy).toBe('pat');

    // 3. list shows the token without its hash/value
    const list = await request(app).get('/api/auth/pat').set('Authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);
    expect(list.body.tokens).toHaveLength(1);
    expect(list.body.tokens[0]).not.toHaveProperty('keyHash');
    expect(list.body.tokens[0]).not.toHaveProperty('token');

    // 4. a PAT cannot mint another PAT
    const escalate = await request(app)
      .post('/api/auth/pat')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'nope' });
    expect(escalate.status).toBe(403);

    // 5. revoke the calling token, then it no longer authenticates
    const revoke = await request(app)
      .delete('/api/auth/pat/current')
      .set('Authorization', `Bearer ${token}`);
    expect(revoke.status).toBe(204);

    const afterRevoke = await request(app)
      .get('/api/probe')
      .set('Authorization', `Bearer ${token}`);
    expect(afterRevoke.status).toBe(401);
  });

  it('rejects a garbage lcp_ token with 401 while JWT still works', async () => {
    const userId = await seedUser(t.db, { role: SystemRoles.USER });

    const garbage = await request(app)
      .get('/api/probe')
      .set('Authorization', `Bearer lcp_${'0'.repeat(64)}`);
    expect(garbage.status).toBe(401);

    const withJwt = await request(app)
      .get('/api/probe')
      .set('Authorization', `Bearer ${jwtFor(userId)}`);
    expect(withJwt.status).toBe(200);
    expect(withJwt.body.strategy).toBe('jwt');
  });
});
