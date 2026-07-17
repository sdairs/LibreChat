import mongoose from 'mongoose';
import { eq } from 'drizzle-orm';

import type { TestDb } from '../testing/db';

import { createTestDb, seedUser, truncateAllTables } from '../testing';
import { getDb, setDbForTests } from '~/db';
import { tenantStorage } from '~/config/tenantContext';
import { createSessionMethods } from './session';
import { sessions } from '~/db/schema';

jest.mock('~/config/winston', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const TENANT = 'tenant-session-spec';
const run = <T>(fn: () => Promise<T>): Promise<T> => tenantStorage.run({ tenantId: TENANT }, fn);

let t: TestDb;
const methods = createSessionMethods(mongoose);
const newUser = () => seedUser(getDb());

beforeAll(async () => {
  process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret';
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

describe('Session Methods', () => {
  describe('createSession', () => {
    test('persists a session findable by its refresh token and counts as active', async () => {
      await run(async () => {
        const user = await newUser();
        const { session, refreshToken } = await methods.createSession(user);

        expect(refreshToken).toBeTruthy();
        expect(session._id).toBeTruthy();
        expect(session.refreshTokenHash).toBeTruthy();
        expect(session.expiration).toBeInstanceOf(Date);

        const found = await methods.findSession({ refreshToken });
        expect(found).not.toBeNull();
        expect(found?._id?.toString()).toBe(session._id?.toString());
        expect(found?.user.toString()).toBe(user.toString());

        expect(await methods.countActiveSessions(user)).toBe(1);
      });
    });

    test('honors an explicit expiration and hides expired sessions', async () => {
      await run(async () => {
        const user = await newUser();
        const { refreshToken } = await methods.createSession(user, {
          expiration: new Date(Date.now() - 1000),
        });

        expect(await methods.findSession({ refreshToken })).toBeNull();
        expect(await methods.countActiveSessions(user)).toBe(0);
      });
    });

    test('throws when userId is missing (not wrapped)', async () => {
      await run(async () => {
        await expect(methods.createSession('')).rejects.toThrow('User ID is required');
      });
    });
  });

  describe('findSession', () => {
    test('finds by userId + refreshToken and by sessionId', async () => {
      await run(async () => {
        const user = await newUser();
        const { session, refreshToken } = await methods.createSession(user);

        const byUserAndToken = await methods.findSession({ userId: user, refreshToken });
        expect(byUserAndToken?._id?.toString()).toBe(session._id?.toString());

        const bySessionId = await methods.findSession({ sessionId: String(session._id) });
        expect(bySessionId?._id?.toString()).toBe(session._id?.toString());
      });
    });

    test('rejects (wrapped) when no parameters are provided', async () => {
      await run(async () => {
        await expect(methods.findSession({})).rejects.toThrow('Failed to find session');
      });
    });

    test('rejects (wrapped) on an invalid session id format', async () => {
      await run(async () => {
        await expect(methods.findSession({ sessionId: 'not-a-uuid' })).rejects.toThrow(
          'Failed to find session',
        );
      });
    });
  });

  describe('deleteSession / deleteAllUserSessions', () => {
    test('deleteSession removes by refresh token; deleteAllUserSessions clears the rest', async () => {
      await run(async () => {
        const user = await newUser();
        const { refreshToken } = await methods.createSession(user);
        await methods.createSession(user);
        expect(await methods.countActiveSessions(user)).toBe(2);

        const del = await methods.deleteSession({ refreshToken });
        expect(del.deletedCount).toBe(1);
        expect(await methods.countActiveSessions(user)).toBe(1);

        await methods.deleteAllUserSessions(user);
        expect(await methods.countActiveSessions(user)).toBe(0);
      });
    });

    test('deleteSession rejects (wrapped) with no parameters', async () => {
      await run(async () => {
        await expect(methods.deleteSession({})).rejects.toThrow('Failed to delete session');
      });
    });

    test('deleteAllUserSessions can exclude the current session', async () => {
      await run(async () => {
        const user = await newUser();
        const { session: keep } = await methods.createSession(user);
        await methods.createSession(user);
        await methods.createSession(user);
        expect(await methods.countActiveSessions(user)).toBe(3);

        await methods.deleteAllUserSessions(user, {
          excludeCurrentSession: true,
          currentSessionId: String(keep._id),
        });

        expect(await methods.countActiveSessions(user)).toBe(1);
        const remaining = await getDb().select().from(sessions).where(eq(sessions.userId, user));
        expect(remaining).toHaveLength(1);
        expect(remaining[0].id).toBe(String(keep._id));
      });
    });

    test('accepts the { userId } object form', async () => {
      await run(async () => {
        const user = await newUser();
        await methods.createSession(user);
        const del = await methods.deleteAllUserSessions({ userId: user });
        expect(del.deletedCount).toBe(1);
      });
    });
  });

  describe('generateRefreshToken', () => {
    test('regenerating rotates the stored hash on the same session row', async () => {
      await run(async () => {
        const user = await newUser();
        const { refreshToken: firstToken } = await methods.createSession(user);

        const session = await methods.findSession({ userId: user, refreshToken: firstToken });
        expect(session).not.toBeNull();

        const secondToken = await methods.generateRefreshToken(session!);
        expect(secondToken).not.toBe(firstToken);

        // The new token resolves to the same (single) row; the old hash no longer matches.
        const byNew = await methods.findSession({ refreshToken: secondToken });
        expect(byNew?._id?.toString()).toBe(session!._id?.toString());
        expect(await methods.findSession({ refreshToken: firstToken })).toBeNull();
        expect(await methods.countActiveSessions(user)).toBe(1);
      });
    });
  });

  describe('updateExpiration', () => {
    test('extends a session expiration by session document', async () => {
      await run(async () => {
        const user = await newUser();
        const { refreshToken } = await methods.createSession(user, { expiresIn: 1000 * 60 });
        const session = await methods.findSession({ userId: user, refreshToken });
        const original = session!.expiration.getTime();

        const newExpiration = new Date(Date.now() + 1000 * 60 * 60 * 24);
        const updated = await methods.updateExpiration(session!, newExpiration);

        expect(updated.expiration.getTime()).toBe(newExpiration.getTime());
        expect(updated.expiration.getTime()).toBeGreaterThan(original);
      });
    });

    test('rejects (wrapped) for an unknown session id', async () => {
      await run(async () => {
        await expect(
          methods.updateExpiration('00000000-0000-7000-8000-000000000000'),
        ).rejects.toThrow('Failed to update session expiration');
      });
    });
  });
});
