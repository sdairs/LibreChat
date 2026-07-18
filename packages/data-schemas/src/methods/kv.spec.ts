import type { TestDb } from '../testing';

import { createTestDb, truncateAllTables } from '../testing';
import { setDbForTests } from '../db';
import { getKv, setKv, deleteKv, clearKv } from './kv';

const HOUR = 60 * 60 * 1000;

let t: TestDb;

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

describe('kv DAL methods', () => {
  it('round-trips a value by (namespace, key)', async () => {
    await setKv('ns', 'k1', 'hello', null);
    expect(await getKv('ns', 'k1')).toBe('hello');
  });

  it('returns null for a missing key', async () => {
    expect(await getKv('ns', 'missing')).toBeNull();
  });

  it('upserts on conflicting (namespace, key)', async () => {
    await setKv('ns', 'k1', 'first', null);
    await setKv('ns', 'k1', 'second', null);
    expect(await getKv('ns', 'k1')).toBe('second');
  });

  it('stores structured JSON values', async () => {
    await setKv('ns', 'obj', { banned: true, count: 2 }, null);
    expect(await getKv('ns', 'obj')).toEqual({ banned: true, count: 2 });
  });

  it('filters out entries whose expiry has passed', async () => {
    await setKv('ns', 'live', 'v', new Date(Date.now() + HOUR));
    await setKv('ns', 'dead', 'v', new Date(Date.now() - HOUR));

    expect(await getKv('ns', 'live')).toBe('v');
    expect(await getKv('ns', 'dead')).toBeNull();
  });

  it('reports whether a delete removed a row', async () => {
    await setKv('ns', 'k1', 'v', null);
    expect(await deleteKv('ns', 'k1')).toBe(true);
    expect(await deleteKv('ns', 'k1')).toBe(false);
    expect(await getKv('ns', 'k1')).toBeNull();
  });

  it('scopes clear to a single namespace', async () => {
    await setKv('nsA', 'k', 'a', null);
    await setKv('nsB', 'k', 'b', null);

    await clearKv('nsA');

    expect(await getKv('nsA', 'k')).toBeNull();
    expect(await getKv('nsB', 'k')).toBe('b');
  });
});
