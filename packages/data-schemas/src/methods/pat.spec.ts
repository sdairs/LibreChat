import { eq, sql } from 'drizzle-orm';

import type { TestDb } from '../testing/db';

import { createTestDb, seedUser, truncateAllTables } from '../testing';
import { tenantStorage } from '~/config/tenantContext';
import { getDb, setDbForTests } from '~/db';
import { deleteExpired } from '~/db/sweeper';
import { personalAccessTokens } from '~/db/schema';
import { hashToken } from '~/crypto';
import { createPatMethods } from './pat';

jest.mock('~/config/winston', () => ({
  __esModule: true,
  default: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

const TENANT = 'tenant-pat-spec';
const run = <T>(fn: () => Promise<T>): Promise<T> => tenantStorage.run({ tenantId: TENANT }, fn);

let t: TestDb;
const methods = createPatMethods();
const newUser = () => seedUser(getDb());

const rowById = (id: string) =>
  getDb().select().from(personalAccessTokens).where(eq(personalAccessTokens.id, id)).limit(1);

const setLastUsed = (id: string, lastUsedAt: Date | null) =>
  getDb().update(personalAccessTokens).set({ lastUsedAt }).where(eq(personalAccessTokens.id, id));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The touch is fire-and-forget, so poll until the row settles (or the deadline elapses). */
async function waitForLastUsed(
  id: string,
  predicate: (v: Date | null) => boolean,
): Promise<Date | null> {
  for (let i = 0; i < 40; i++) {
    const [row] = await rowById(id);
    if (predicate(row.lastUsedAt)) {
      return row.lastUsedAt;
    }
    await sleep(25);
  }
  const [row] = await rowById(id);
  return row.lastUsedAt;
}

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

describe('Personal Access Token Methods', () => {
  describe('createPat', () => {
    test('returns a full lcp_-prefixed 68-char token once and stores only its hash', async () => {
      await run(async () => {
        const userId = await newUser();
        const result = await methods.createPat({ userId, name: 'librecode @ host' });

        expect(result.token).toMatch(/^lcp_[0-9a-f]{64}$/);
        expect(result.token).toHaveLength(68);
        expect(result.keyPrefix).toBe(result.token.slice(0, 12));

        const [row] = await rowById(result.id);
        expect(row.keyHash).toBe(await hashToken(result.token));
        expect(row.keyHash).not.toBe(result.token);
        expect(row.keyPrefix).toBe(result.keyPrefix);
        expect(row.name).toBe('librecode @ host');
      });
    });

    test('persists a provided expiresAt', async () => {
      await run(async () => {
        const userId = await newUser();
        const expiresAt = new Date(Date.now() + 3600_000);
        const result = await methods.createPat({ userId, name: 'exp', expiresAt });
        expect(result.expiresAt?.getTime()).toBe(expiresAt.getTime());
      });
    });
  });

  describe('validatePat', () => {
    test('round-trips { userId, patId } for a valid token', async () => {
      await run(async () => {
        const userId = await newUser();
        const { id, token } = await methods.createPat({ userId, name: 'v' });
        expect(await methods.validatePat(token)).toEqual({ userId, patId: id });
      });
    });

    test('returns null for an unknown token, a tampered token, and a non-lcp_ token', async () => {
      await run(async () => {
        const userId = await newUser();
        const { token } = await methods.createPat({ userId, name: 'v' });

        expect(await methods.validatePat('lcp_' + 'f'.repeat(64))).toBeNull();
        const tampered = token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a');
        expect(await methods.validatePat(tampered)).toBeNull();
        expect(await methods.validatePat('sk-' + 'a'.repeat(64))).toBeNull();
      });
    });

    test('honors expiry: past → null, future → valid, null → valid', async () => {
      await run(async () => {
        const userId = await newUser();

        const past = await methods.createPat({
          userId,
          name: 'past',
          expiresAt: new Date(Date.now() - 1000),
        });
        expect(await methods.validatePat(past.token)).toBeNull();

        const future = await methods.createPat({
          userId,
          name: 'future',
          expiresAt: new Date(Date.now() + 3600_000),
        });
        expect(await methods.validatePat(future.token)).not.toBeNull();

        const never = await methods.createPat({ userId, name: 'never' });
        expect(await methods.validatePat(never.token)).not.toBeNull();
      });
    });
  });

  describe('validatePat — last_used_at touch throttle', () => {
    test('first validate touches last_used_at when null', async () => {
      await run(async () => {
        const userId = await newUser();
        const { id, token } = await methods.createPat({ userId, name: 'touch' });

        const [before] = await rowById(id);
        expect(before.lastUsedAt).toBeNull();

        await methods.validatePat(token);
        const after = await waitForLastUsed(id, (v) => v != null);
        expect(after).not.toBeNull();
      });
    });

    test('does not re-write when last_used_at is fresh (< threshold)', async () => {
      await run(async () => {
        const userId = await newUser();
        const { id, token } = await methods.createPat({ userId, name: 'fresh' });

        const fresh = new Date(Date.now() - 60_000);
        await setLastUsed(id, fresh);

        await methods.validatePat(token);
        await sleep(150);

        const [row] = await rowById(id);
        expect(row.lastUsedAt?.getTime()).toBe(fresh.getTime());
      });
    });

    test('re-writes when last_used_at is stale (> threshold)', async () => {
      await run(async () => {
        const userId = await newUser();
        const { id, token } = await methods.createPat({ userId, name: 'stale' });

        const stale = new Date(Date.now() - 10 * 60_000);
        await setLastUsed(id, stale);

        await methods.validatePat(token);
        const after = await waitForLastUsed(id, (v) => v != null && v.getTime() > stale.getTime());
        expect(after?.getTime()).toBeGreaterThan(stale.getTime());
      });
    });
  });

  describe('listPats', () => {
    test('returns public columns only (no keyHash), newest first, own rows only', async () => {
      await run(async () => {
        const userA = await newUser();
        const userB = await newUser();
        await methods.createPat({ userId: userA, name: 'first' });
        await new Promise((r) => setTimeout(r, 5));
        await methods.createPat({ userId: userA, name: 'second' });
        await methods.createPat({ userId: userB, name: 'other' });

        const list = await methods.listPats(userA);
        expect(list).toHaveLength(2);
        expect(list[0].name).toBe('second');
        expect(list[1].name).toBe('first');
        for (const item of list) {
          expect(item).not.toHaveProperty('keyHash');
        }
      });
    });
  });

  describe('deletePat / deleteAllPats', () => {
    test("deletes only the owner's token", async () => {
      await run(async () => {
        const userA = await newUser();
        const userB = await newUser();
        const a = await methods.createPat({ userId: userA, name: 'a' });

        expect(await methods.deletePat(a.id, userB)).toBe(false);
        expect((await rowById(a.id)).length).toBe(1);

        expect(await methods.deletePat(a.id, userA)).toBe(true);
        expect((await rowById(a.id)).length).toBe(0);
      });
    });

    test('deleteAllPats returns the count and clears the user rows', async () => {
      await run(async () => {
        const userId = await newUser();
        await methods.createPat({ userId, name: '1' });
        await methods.createPat({ userId, name: '2' });

        expect(await methods.deleteAllPats(userId)).toBe(2);
        expect(await methods.listPats(userId)).toHaveLength(0);
      });
    });
  });

  describe('cascade on user delete', () => {
    test('deleting the owning user removes its tokens', async () => {
      await run(async () => {
        const userId = await newUser();
        const { id } = await methods.createPat({ userId, name: 'c' });

        await getDb().execute(sql`DELETE FROM users WHERE id = ${userId}`);

        expect((await rowById(id)).length).toBe(0);
      });
    });
  });

  describe('sweeper', () => {
    test('deletes an expired token but keeps a non-expiring one', async () => {
      await run(async () => {
        const userId = await newUser();
        const expired = await methods.createPat({
          userId,
          name: 'expired',
          expiresAt: new Date(Date.now() - 3600_000),
        });
        const eternal = await methods.createPat({ userId, name: 'eternal' });

        await deleteExpired();

        expect((await rowById(expired.id)).length).toBe(0);
        expect((await rowById(eternal.id)).length).toBe(1);
      });
    });
  });

  describe('tenant isolation', () => {
    test('a token created under tenant A does not validate under tenant B', async () => {
      let token = '';
      await tenantStorage.run({ tenantId: 'tenant-A' }, async () => {
        const userId = await seedUser(getDb());
        token = (await methods.createPat({ userId, name: 'A' })).token;
        expect(await methods.validatePat(token)).not.toBeNull();
      });
      await tenantStorage.run({ tenantId: 'tenant-B' }, async () => {
        expect(await methods.validatePat(token)).toBeNull();
      });
    });
  });
});
