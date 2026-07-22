import { createMethods, setDbForTests } from '@librechat/data-schemas';
import { createTestDb, seedUser, truncateAllTables } from '@librechat/data-schemas/testing';
import type { Request, Response } from 'express';
import type { ServerRequest } from '~/types';
import { createPatHandlers } from './handlers';

const injectTestDb = setDbForTests as (handle: unknown) => void;

let t: Awaited<ReturnType<typeof createTestDb>>;
let methods: ReturnType<typeof createMethods>;
let handlers: ReturnType<typeof createPatHandlers>;

interface CapturedResponse {
  status: number;
  body: unknown;
}

const mockRes = (): { res: Response; captured: CapturedResponse } => {
  const captured: CapturedResponse = { status: 0, body: undefined };
  const res = {
    status(code: number) {
      captured.status = code;
      return this;
    },
    json(payload: unknown) {
      captured.body = payload;
      return this;
    },
    send() {
      return this;
    },
  } as unknown as Response;
  return { res, captured };
};

const mkReq = (
  over: Partial<Request> & { user?: { id: string }; patId?: string; authStrategy?: string },
) => ({ body: {}, params: {}, ...over }) as unknown as ServerRequest;

beforeAll(async () => {
  t = await createTestDb();
  injectTestDb(t.app);
  methods = createMethods();
  handlers = createPatHandlers({
    createPat: methods.createPat,
    listPats: methods.listPats,
    deletePat: methods.deletePat,
  });
});

afterAll(async () => {
  injectTestDb(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
});

describe('createPatHandlers', () => {
  test('mint returns 201 with the one-time token and prefix', async () => {
    const userId = await seedUser(t.db);
    const { res, captured } = mockRes();
    await handlers.createPat(mkReq({ user: { id: userId }, body: { name: 'dev' } }), res);

    expect(captured.status).toBe(201);
    const body = captured.body as { token: string; keyPrefix: string; name: string };
    expect(body.token).toMatch(/^lcp_[0-9a-f]{64}$/);
    expect(body.keyPrefix).toBe(body.token.slice(0, 12));
    expect(body.name).toBe('dev');
  });

  test('mint rejects a missing name with 400', async () => {
    const userId = await seedUser(t.db);
    const { res, captured } = mockRes();
    await handlers.createPat(mkReq({ user: { id: userId }, body: { name: '  ' } }), res);
    expect(captured.status).toBe(400);
  });

  test('mint rejects a past expiresAt with 400', async () => {
    const userId = await seedUser(t.db);
    const { res, captured } = mockRes();
    await handlers.createPat(
      mkReq({
        user: { id: userId },
        body: { name: 'x', expiresAt: new Date(Date.now() - 1000).toISOString() },
      }),
      res,
    );
    expect(captured.status).toBe(400);
  });

  test('mint is forbidden (403) when the request is PAT-authenticated', async () => {
    const userId = await seedUser(t.db);
    const { res, captured } = mockRes();
    await handlers.createPat(
      mkReq({ user: { id: userId }, authStrategy: 'pat', body: { name: 'x' } }),
      res,
    );
    expect(captured.status).toBe(403);
  });

  test('list returns { tokens } with public columns only (no hash)', async () => {
    const userId = await seedUser(t.db);
    await methods.createPat({ userId, name: 'a' });
    const { res, captured } = mockRes();
    await handlers.listPats(mkReq({ user: { id: userId } }), res);

    expect(captured.status).toBe(200);
    const body = captured.body as { tokens: Array<Record<string, unknown>> };
    expect(body.tokens).toHaveLength(1);
    expect(body.tokens[0]).not.toHaveProperty('keyHash');
    expect(body.tokens[0]).not.toHaveProperty('token');
  });

  test('deleteCurrent requires PAT auth (400 without patId), else 204', async () => {
    const userId = await seedUser(t.db);
    const { id } = await methods.createPat({ userId, name: 'cur' });

    const noPat = mockRes();
    await handlers.deleteCurrentPat(mkReq({ user: { id: userId } }), noPat.res);
    expect(noPat.captured.status).toBe(400);

    const withPat = mockRes();
    await handlers.deleteCurrentPat(mkReq({ user: { id: userId }, patId: id }), withPat.res);
    expect(withPat.captured.status).toBe(204);
    expect(await methods.listPats(userId)).toHaveLength(0);
  });

  test('delete by id returns 204, and 404 for a non-owner', async () => {
    const userA = await seedUser(t.db);
    const userB = await seedUser(t.db);
    const { id } = await methods.createPat({ userId: userA, name: 'a' });

    const asB = mockRes();
    await handlers.deletePat(mkReq({ user: { id: userB }, params: { id } }), asB.res);
    expect(asB.captured.status).toBe(404);

    const asA = mockRes();
    await handlers.deletePat(mkReq({ user: { id: userA }, params: { id } }), asA.res);
    expect(asA.captured.status).toBe(204);
  });
});
