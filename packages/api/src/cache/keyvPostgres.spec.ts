import { Keyv } from 'keyv';
import { setDbForTests } from '@librechat/data-schemas';
import { createTestDb, truncateAllTables } from '@librechat/data-schemas/testing';

import { KeyvPostgres } from './keyvPostgres';

// Mock only the logger; the real setDbForTests + DAL functions stay so the injected test DB and the
// method code share one module instance (p2-conventions §7).
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

// The published `./testing` subpath ships no `.d.ts`, so the handle loses the opaque brand that
// setDbForTests expects — bridge the two views with one widening assertion (dist-types gap).
const injectTestDb = setDbForTests as (handle: unknown) => void;

const HOUR = 60 * 60 * 1000;

let t: Awaited<ReturnType<typeof createTestDb>>;

function storeFor(namespace: string): KeyvPostgres {
  const store = new KeyvPostgres();
  store.namespace = namespace;
  return store;
}

beforeAll(async () => {
  t = await createTestDb();
  injectTestDb(t.app);
});

afterAll(async () => {
  injectTestDb(undefined);
  await t.drop();
});

beforeEach(async () => {
  await truncateAllTables(t);
});

describe('KeyvPostgres store contract', () => {
  it('round-trips a value by key', async () => {
    const store = storeFor('ns');
    await store.set('k1', 'hello');
    expect(await store.get('k1')).toBe('hello');
  });

  it('returns undefined for an unknown key', async () => {
    const store = storeFor('ns');
    expect(await store.get('missing')).toBeUndefined();
  });

  it('overwrites an existing key on set (upsert)', async () => {
    const store = storeFor('ns');
    await store.set('k1', 'first');
    await store.set('k1', 'second');
    expect(await store.get('k1')).toBe('second');
  });

  it('persists indefinitely when no ttl is given', async () => {
    const store = storeFor('ns');
    await store.set('k1', 'forever');
    expect(await store.get('k1')).toBe('forever');
  });

  it('honors a future ttl and ignores an expired one', async () => {
    const store = storeFor('ns');
    await store.set('live', 'v', HOUR);
    await store.set('dead', 'v', -HOUR);

    expect(await store.get('live')).toBe('v');
    expect(await store.get('dead')).toBeUndefined();
  });

  it('deletes a key and reports whether a row was removed', async () => {
    const store = storeFor('ns');
    await store.set('k1', 'v');

    expect(await store.delete('k1')).toBe(true);
    expect(await store.get('k1')).toBeUndefined();
    expect(await store.delete('k1')).toBe(false);
  });

  it('isolates keys by namespace and scopes clear to one namespace', async () => {
    const a = storeFor('nsA');
    const b = storeFor('nsB');

    await a.set('shared', 'from-a');
    await b.set('shared', 'from-b');

    expect(await a.get('shared')).toBe('from-a');
    expect(await b.get('shared')).toBe('from-b');

    await a.clear();

    expect(await a.get('shared')).toBeUndefined();
    expect(await b.get('shared')).toBe('from-b');
  });

  it('clears every key within its own namespace', async () => {
    const store = storeFor('ns');
    await store.set('k1', 'a');
    await store.set('k2', 'b');

    await store.clear();

    expect(await store.get('k1')).toBeUndefined();
    expect(await store.get('k2')).toBeUndefined();
  });
});

describe('KeyvPostgres wrapped in Keyv', () => {
  it('round-trips a serialized object through Keyv', async () => {
    const keyv = new Keyv({ store: new KeyvPostgres(), namespace: 'wrap' });
    await keyv.set('obj', { banned: true, count: 3 });
    expect(await keyv.get('obj')).toEqual({ banned: true, count: 3 });
  });

  it('expires a wrapped entry once its ttl elapses', async () => {
    const keyv = new Keyv({ store: new KeyvPostgres(), namespace: 'wrap' });
    await keyv.set('short', 'value', 20);
    expect(await keyv.get('short')).toBe('value');

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(await keyv.get('short')).toBeUndefined();
  });
});
