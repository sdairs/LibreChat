import mongoose from 'mongoose';
import { ErrorTypes } from 'librechat-data-provider';
import { and, eq } from 'drizzle-orm';

import type { TestDb } from '../testing/db';

import { createTestDb, seedUser, truncateAllTables } from '../testing';
import { getDb, setDbForTests } from '~/db';
import { tenantStorage } from '~/config/tenantContext';
import { createKeyMethods } from './key';
import { keys } from '~/db/schema';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('~/crypto', () => ({
  encrypt: jest.fn(async (value: string) => `enc:${value}`),
  decrypt: jest.fn(async (value: string) => value.replace(/^enc:/, '')),
}));

const TENANT = 'tenant-key-spec';
const run = <T>(fn: () => Promise<T>): Promise<T> => tenantStorage.run({ tenantId: TENANT }, fn);

let t: TestDb;
const methods = createKeyMethods(mongoose);
const newUser = () => seedUser(getDb());

const rowFor = (userId: string, name: string) =>
  getDb()
    .select()
    .from(keys)
    .where(and(eq(keys.userId, userId), eq(keys.name, name)))
    .limit(1);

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

describe('Key Methods', () => {
  describe('updateUserKey / getUserKey', () => {
    test('inserts an encrypted key and reads it back decrypted', async () => {
      await run(async () => {
        const userId = await newUser();
        await methods.updateUserKey({ userId, name: 'openAI', value: 'sk-secret' });

        const value = await methods.getUserKey({ userId, name: 'openAI' });
        expect(value).toBe('sk-secret');

        const [row] = await rowFor(userId, 'openAI');
        expect(row.value).toBe('enc:sk-secret'); // stored encrypted, never plaintext
      });
    });

    test('is an upsert on (userId, name): a second write replaces the value in place', async () => {
      await run(async () => {
        const userId = await newUser();
        await methods.updateUserKey({ userId, name: 'openAI', value: 'first' });
        await methods.updateUserKey({ userId, name: 'openAI', value: 'second' });

        expect(await methods.getUserKey({ userId, name: 'openAI' })).toBe('second');

        const rows = await getDb().select().from(keys).where(eq(keys.userId, userId));
        expect(rows).toHaveLength(1);
      });
    });

    test('getUserKey throws NO_USER_KEY when the key is absent', async () => {
      await run(async () => {
        const userId = await newUser();
        await expect(methods.getUserKey({ userId, name: 'missing' })).rejects.toThrow(
          ErrorTypes.NO_USER_KEY,
        );
      });
    });
  });

  describe('getUserKeyValues', () => {
    test('parses the decrypted JSON payload', async () => {
      await run(async () => {
        const userId = await newUser();
        await methods.updateUserKey({
          userId,
          name: 'azureOpenAI',
          value: JSON.stringify({ apiKey: 'abc', instanceName: 'inst' }),
        });

        const values = await methods.getUserKeyValues({ userId, name: 'azureOpenAI' });
        expect(values).toEqual({ apiKey: 'abc', instanceName: 'inst' });
      });
    });

    test('throws INVALID_USER_KEY when the decrypted value is not JSON', async () => {
      await run(async () => {
        const userId = await newUser();
        await methods.updateUserKey({ userId, name: 'plain', value: 'not-json' });

        await expect(methods.getUserKeyValues({ userId, name: 'plain' })).rejects.toThrow(
          ErrorTypes.INVALID_USER_KEY,
        );
      });
    });
  });

  describe('getUserKeyExpiry', () => {
    test('returns null when the key does not exist', async () => {
      await run(async () => {
        const userId = await newUser();
        expect(await methods.getUserKeyExpiry({ userId, name: 'nope' })).toEqual({
          expiresAt: null,
        });
      });
    });

    test("returns 'never' when the key has no expiry", async () => {
      await run(async () => {
        const userId = await newUser();
        await methods.updateUserKey({ userId, name: 'noexp', value: 'v' });
        expect(await methods.getUserKeyExpiry({ userId, name: 'noexp' })).toEqual({
          expiresAt: 'never',
        });
      });
    });

    test('returns the stored expiry Date, then clears it on a write without expiresAt', async () => {
      await run(async () => {
        const userId = await newUser();
        const expiresAt = new Date(Date.now() + 3600000);
        await methods.updateUserKey({ userId, name: 'exp', value: 'v', expiresAt });

        const withExpiry = await methods.getUserKeyExpiry({ userId, name: 'exp' });
        expect(withExpiry.expiresAt).toBeInstanceOf(Date);
        expect((withExpiry.expiresAt as Date).getTime()).toBe(expiresAt.getTime());

        // A subsequent write with no expiresAt clears it (SET NULL), mirroring Mongo `$unset`.
        await methods.updateUserKey({ userId, name: 'exp', value: 'v2' });
        expect(await methods.getUserKeyExpiry({ userId, name: 'exp' })).toEqual({
          expiresAt: 'never',
        });
      });
    });
  });

  describe('deleteUserKey', () => {
    test('deletes a single named key', async () => {
      await run(async () => {
        const userId = await newUser();
        await methods.updateUserKey({ userId, name: 'a', value: '1' });
        await methods.updateUserKey({ userId, name: 'b', value: '2' });

        await methods.deleteUserKey({ userId, name: 'a' });

        const rows = await getDb().select().from(keys).where(eq(keys.userId, userId));
        expect(rows).toHaveLength(1);
        expect(rows[0].name).toBe('b');
      });
    });

    test('deletes all keys for a user when all is set', async () => {
      await run(async () => {
        const userId = await newUser();
        await methods.updateUserKey({ userId, name: 'a', value: '1' });
        await methods.updateUserKey({ userId, name: 'b', value: '2' });

        const result = await methods.deleteUserKey({ userId, all: true });
        expect(result).toEqual({ deletedCount: 2 });

        const rows = await getDb().select().from(keys).where(eq(keys.userId, userId));
        expect(rows).toHaveLength(0);
      });
    });

    test('does not delete keys belonging to another user', async () => {
      await run(async () => {
        const userA = await newUser();
        const userB = await newUser();
        await methods.updateUserKey({ userId: userA, name: 'shared', value: 'a' });
        await methods.updateUserKey({ userId: userB, name: 'shared', value: 'b' });

        await methods.deleteUserKey({ userId: userA, name: 'shared' });

        const rowsB = await getDb().select().from(keys).where(eq(keys.userId, userB));
        expect(rowsB).toHaveLength(1);
      });
    });
  });
});
