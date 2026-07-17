import { setDbForTests } from '@librechat/data-schemas';
import { createTestDb, truncateAllTables } from '@librechat/data-schemas/testing';
import { PgSessionStore } from './sessions';

import type { SessionData } from 'express-session';

// Mock only the logger; the real setDbForTests + DAL functions stay so the injected test DB and the
// method code share one module instance (p2-conventions §7).
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

// The published `./testing` subpath ships no `.d.ts`, so the handle loses the opaque brand that
// setDbForTests expects — bridge the two views with one widening assertion (dist-types gap).
const injectTestDb = setDbForTests as (handle: unknown) => void;

type TestSession = SessionData & { note?: string };

const HOUR = 60 * 60 * 1000;

function withExpires(expires: Date, note?: string): TestSession {
  return { cookie: { originalMaxAge: null, expires }, note };
}

function withMaxAge(maxAge: number, note?: string): TestSession {
  return { cookie: { originalMaxAge: maxAge, maxAge }, note };
}

let t: Awaited<ReturnType<typeof createTestDb>>;
let store: PgSessionStore;

const get = (sid: string): Promise<SessionData | null | undefined> =>
  new Promise((resolve, reject) =>
    store.get(sid, (err, session) => (err ? reject(err) : resolve(session))),
  );

const set = (sid: string, session: SessionData): Promise<void> =>
  new Promise((resolve, reject) =>
    store.set(sid, session, (err) => (err ? reject(err) : resolve())),
  );

const touch = (sid: string, session: SessionData): Promise<void> =>
  new Promise((resolve, reject) =>
    store.touch(sid, session, (err) => (err ? reject(err) : resolve())),
  );

const destroy = (sid: string): Promise<void> =>
  new Promise((resolve, reject) => store.destroy(sid, (err) => (err ? reject(err) : resolve())));

const all = (): Promise<{ [sid: string]: SessionData } | null | undefined> =>
  new Promise((resolve, reject) => store.all((err, obj) => (err ? reject(err) : resolve(obj))));

const length = (): Promise<number | undefined> =>
  new Promise((resolve, reject) =>
    store.length((err, count) => (err ? reject(err) : resolve(count))),
  );

const clear = (): Promise<void> =>
  new Promise((resolve, reject) => store.clear((err) => (err ? reject(err) : resolve())));

beforeAll(async () => {
  t = await createTestDb();
  injectTestDb(t.app);
  store = new PgSessionStore();
});

afterAll(async () => {
  injectTestDb(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
});

describe('PgSessionStore', () => {
  it('round-trips a session by sid', async () => {
    await set('sid-1', withMaxAge(HOUR, 'hello'));

    const found = (await get('sid-1')) as TestSession | null;
    expect(found).toBeTruthy();
    expect(found?.note).toBe('hello');
  });

  it('returns null for an unknown sid', async () => {
    expect(await get('missing')).toBeNull();
  });

  it('overwrites an existing session on set (upsert by sid)', async () => {
    await set('sid-1', withMaxAge(HOUR, 'first'));
    await set('sid-1', withMaxAge(HOUR, 'second'));

    const found = (await get('sid-1')) as TestSession | null;
    expect(found?.note).toBe('second');
    expect(await length()).toBe(1);
  });

  it('ignores an expired session on get', async () => {
    await set('sid-expired', withExpires(new Date(Date.now() - HOUR), 'stale'));
    expect(await get('sid-expired')).toBeNull();
  });

  it('touch extends expiry without rewriting the payload', async () => {
    await set('sid-touch', withExpires(new Date(Date.now() + HOUR), 'original'));

    // touch passes a different payload, but only the expiry should be persisted
    await touch('sid-touch', withExpires(new Date(Date.now() + 2 * HOUR), 'ignored'));

    const found = (await get('sid-touch')) as TestSession | null;
    expect(found?.note).toBe('original');
  });

  it('touch to a past expiry makes the session unreadable', async () => {
    await set('sid-touch2', withExpires(new Date(Date.now() + HOUR), 'live'));
    await touch('sid-touch2', withExpires(new Date(Date.now() - HOUR), 'live'));

    expect(await get('sid-touch2')).toBeNull();
  });

  it('destroys a session by sid', async () => {
    await set('sid-del', withMaxAge(HOUR, 'bye'));
    await destroy('sid-del');

    expect(await get('sid-del')).toBeNull();
    expect(await length()).toBe(0);
  });

  it('lists and counts only live sessions, and clears them all', async () => {
    await set('live-1', withMaxAge(HOUR, 'a'));
    await set('live-2', withMaxAge(HOUR, 'b'));
    await set('dead-1', withExpires(new Date(Date.now() - HOUR), 'c'));

    expect(await length()).toBe(2);

    const sessions = (await all()) as { [sid: string]: TestSession };
    expect(Object.keys(sessions).sort()).toEqual(['live-1', 'live-2']);
    expect(sessions['live-1'].note).toBe('a');

    await clear();
    expect(await length()).toBe(0);
    expect(await all()).toEqual({});
  });
});
