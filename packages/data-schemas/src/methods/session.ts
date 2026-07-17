import { validate as uuidValidate } from 'uuid';
import { and, eq, gt, ne, sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type * as t from '~/types/session';

import { getDb, getInsertTenantId, newId, stripNulls } from '~/db';
import { signPayload, hashToken } from '~/crypto';
import { sessions } from '~/db/schema';
import logger from '~/config/winston';

export class SessionError extends Error {
  public code: string;

  constructor(message: string, code: string = 'SESSION_ERROR') {
    super(message);
    this.name = 'SessionError';
    this.code = code;
  }
}

/** Default refresh token expiry: 7 days in milliseconds */
export const DEFAULT_REFRESH_TOKEN_EXPIRY: number = 1000 * 60 * 60 * 24 * 7;

type SessionRow = typeof sessions.$inferSelect;

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a PG row is mapped to the lean-doc shape here and
 * presented as the P0 client-contract type (a mongoose `Document` subtype at the type level; a
 * plain object with string ids at runtime, which is exactly what the frozen surface consumers read).
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/** Maps a `sessions` row to the lean `ISession` read contract (`_id` string, `user_id` → `user`). */
function toSessionDoc(row: SessionRow): t.ISession {
  return toLean<t.ISession>(
    stripNulls({
      _id: row.id,
      user: row.userId,
      refreshTokenHash: row.refreshTokenHash,
      expiration: row.expiration,
      tenantId: row.tenantId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
  );
}

/** Resolves the string session id from the loose `{ sessionId }` | string search-param shape. */
function extractSessionId(sessionId: string | { sessionId: string }): string {
  return typeof sessionId === 'object' && sessionId !== null && 'sessionId' in sessionId
    ? sessionId.sessionId
    : sessionId;
}

/**
 * Factory function that takes the (now unused) mongoose instance and returns the session methods,
 * ported to Postgres. The `mongoose` param is retained for the frozen `createMethods` wiring and
 * is dropped by the final P2 cleanup agent.
 */
export function createSessionMethods(_mongoose: typeof import('mongoose')): {
  findSession: (
    params: t.SessionSearchParams,
    options?: t.SessionQueryOptions,
  ) => Promise<t.ISession | null>;
  SessionError: typeof SessionError;
  deleteSession: (params: t.DeleteSessionParams) => Promise<{ deletedCount?: number }>;
  createSession: (userId: string, options?: t.CreateSessionOptions) => Promise<t.SessionResult>;
  updateExpiration: (
    session: t.ISession | string,
    newExpiration?: Date,
    options?: t.UpdateExpirationOptions,
  ) => Promise<t.ISession>;
  countActiveSessions: (userId: string) => Promise<number>;
  generateRefreshToken: (session: t.ISession) => Promise<string>;
  deleteAllUserSessions: (
    userId: string | { userId: string },
    options?: t.DeleteAllSessionsOptions,
  ) => Promise<{ deletedCount?: number }>;
} {
  /**
   * Creates a new session for a user and persists it via the refresh-token flow. The returned
   * `session` carries its `_id`, `expiration`, and `refreshTokenHash`.
   */
  async function createSession(
    userId: string,
    options: t.CreateSessionOptions = {},
  ): Promise<t.SessionResult> {
    if (!userId) {
      throw new SessionError('User ID is required', 'INVALID_USER_ID');
    }

    const expiresIn = options.expiresIn ?? DEFAULT_REFRESH_TOKEN_EXPIRY;

    try {
      const session = {
        _id: newId(),
        user: userId,
        expiration: options.expiration || new Date(Date.now() + expiresIn),
      };
      const refreshToken = await generateRefreshToken(toLean<t.ISession>(session));

      return { session: toLean<Partial<t.ISession>>(session), refreshToken };
    } catch (error) {
      logger.error('[createSession] Error creating session:', error);
      throw new SessionError('Failed to create session', 'CREATE_SESSION_FAILED');
    }
  }

  /**
   * Finds a valid (non-expired) session by refresh token, user id, and/or session id. At least one
   * search parameter is required.
   */
  async function findSession(
    params: t.SessionSearchParams,
    _options: t.SessionQueryOptions = { lean: true },
  ): Promise<t.ISession | null> {
    try {
      if (!params.refreshToken && !params.userId && !params.sessionId) {
        throw new SessionError(
          'At least one search parameter is required',
          'INVALID_SEARCH_PARAMS',
        );
      }

      const conditions: SQL[] = [];

      if (params.refreshToken) {
        conditions.push(eq(sessions.refreshTokenHash, await hashToken(params.refreshToken)));
      }

      if (params.userId) {
        conditions.push(eq(sessions.userId, params.userId));
      }

      if (params.sessionId) {
        const sessionId = extractSessionId(params.sessionId);
        if (!uuidValidate(sessionId)) {
          throw new SessionError('Invalid session ID format', 'INVALID_SESSION_ID');
        }
        conditions.push(eq(sessions.id, sessionId));
      }

      conditions.push(gt(sessions.expiration, new Date()));

      const [row] = await getDb()
        .select()
        .from(sessions)
        .where(and(...conditions))
        .limit(1);

      return row ? toSessionDoc(row) : null;
    } catch (error) {
      logger.error('[findSession] Error finding session:', error);
      throw new SessionError('Failed to find session', 'FIND_SESSION_FAILED');
    }
  }

  /**
   * Updates a session's expiration, resolving the target by id (string) or by the passed doc's
   * `_id`. Throws when the session does not exist.
   */
  async function updateExpiration(
    session: t.ISession | string,
    newExpiration?: Date,
    options: t.UpdateExpirationOptions = {},
  ): Promise<t.ISession> {
    const expiresIn = options.expiresIn ?? DEFAULT_REFRESH_TOKEN_EXPIRY;

    try {
      const sessionId = typeof session === 'string' ? session : String(session._id);
      const expiration = newExpiration || new Date(Date.now() + expiresIn);

      const [row] = await getDb()
        .update(sessions)
        .set({ expiration })
        .where(eq(sessions.id, sessionId))
        .returning();

      if (!row) {
        throw new SessionError('Session not found', 'SESSION_NOT_FOUND');
      }

      return toSessionDoc(row);
    } catch (error) {
      logger.error('[updateExpiration] Error updating session:', error);
      throw new SessionError('Failed to update session expiration', 'UPDATE_EXPIRATION_FAILED');
    }
  }

  /**
   * Deletes a session by refresh token or session id. At least one of the two is required.
   */
  async function deleteSession(params: t.DeleteSessionParams): Promise<{ deletedCount?: number }> {
    try {
      if (!params.refreshToken && !params.sessionId) {
        throw new SessionError(
          'Either refreshToken or sessionId is required',
          'INVALID_DELETE_PARAMS',
        );
      }

      const conditions: SQL[] = [];

      if (params.refreshToken) {
        conditions.push(eq(sessions.refreshTokenHash, await hashToken(params.refreshToken)));
      }

      if (params.sessionId) {
        conditions.push(eq(sessions.id, params.sessionId));
      }

      const deleted = await getDb()
        .delete(sessions)
        .where(and(...conditions))
        .returning({ id: sessions.id });

      if (deleted.length === 0) {
        logger.warn('[deleteSession] No session found to delete');
      }

      return { deletedCount: deleted.length };
    } catch (error) {
      logger.error('[deleteSession] Error deleting session:', error);
      throw new SessionError('Failed to delete session', 'DELETE_SESSION_FAILED');
    }
  }

  /**
   * Deletes all sessions for a user, optionally excluding the current session.
   */
  async function deleteAllUserSessions(
    userId: string | { userId: string },
    options: t.DeleteAllSessionsOptions = {},
  ): Promise<{ deletedCount?: number }> {
    try {
      if (!userId) {
        throw new SessionError('User ID is required', 'INVALID_USER_ID');
      }

      const userIdString =
        typeof userId === 'object' && userId !== null ? userId.userId : (userId as string);

      if (!uuidValidate(userIdString)) {
        throw new SessionError('Invalid user ID format', 'INVALID_USER_ID_FORMAT');
      }

      const conditions: SQL[] = [eq(sessions.userId, userIdString)];

      if (options.excludeCurrentSession && options.currentSessionId) {
        conditions.push(ne(sessions.id, options.currentSessionId));
      }

      const deleted = await getDb()
        .delete(sessions)
        .where(and(...conditions))
        .returning({ id: sessions.id });

      if (deleted.length > 0) {
        logger.debug(
          `[deleteAllUserSessions] Deleted ${deleted.length} sessions for user ${userIdString}.`,
        );
      }

      return { deletedCount: deleted.length };
    } catch (error) {
      logger.error('[deleteAllUserSessions] Error deleting user sessions:', error);
      throw new SessionError('Failed to delete user sessions', 'DELETE_ALL_SESSIONS_FAILED');
    }
  }

  /**
   * Signs a refresh-token JWT for the session, stores its hash, and upserts the session row by id.
   * The hashing flow is preserved verbatim from the Mongo implementation.
   */
  async function generateRefreshToken(session: t.ISession): Promise<string> {
    if (!session || !session.user) {
      throw new SessionError('Invalid session object', 'INVALID_SESSION');
    }

    try {
      const expiresAtMs = session.expiration
        ? session.expiration.getTime()
        : Date.now() + DEFAULT_REFRESH_TOKEN_EXPIRY;

      if (!session.expiration) {
        session.expiration = new Date(expiresAtMs);
      }

      const sessionId = session._id ? String(session._id) : newId();

      const refreshToken = await signPayload({
        payload: {
          id: session.user,
          sessionId,
        },
        secret: process.env.JWT_REFRESH_SECRET!,
        expirationTime: Math.floor((expiresAtMs - Date.now()) / 1000),
      });

      session.refreshTokenHash = await hashToken(refreshToken);

      await getDb()
        .insert(sessions)
        .values({
          id: sessionId,
          userId: String(session.user),
          refreshTokenHash: session.refreshTokenHash,
          expiration: session.expiration,
          tenantId: getInsertTenantId(),
        })
        .onConflictDoUpdate({
          target: sessions.id,
          set: {
            refreshTokenHash: session.refreshTokenHash,
            expiration: session.expiration,
          },
        });

      return refreshToken;
    } catch (error) {
      logger.error('[generateRefreshToken] Error generating refresh token:', error);
      throw new SessionError('Failed to generate refresh token', 'GENERATE_TOKEN_FAILED');
    }
  }

  /**
   * Counts a user's active (non-expired) sessions.
   */
  async function countActiveSessions(userId: string): Promise<number> {
    try {
      if (!userId) {
        throw new SessionError('User ID is required', 'INVALID_USER_ID');
      }

      const [row] = await getDb()
        .select({ value: sql<number>`count(*)::int` })
        .from(sessions)
        .where(and(eq(sessions.userId, userId), gt(sessions.expiration, new Date())));

      return row?.value ?? 0;
    } catch (error) {
      logger.error('[countActiveSessions] Error counting active sessions:', error);
      throw new SessionError('Failed to count active sessions', 'COUNT_SESSIONS_FAILED');
    }
  }

  return {
    findSession,
    SessionError,
    deleteSession,
    createSession,
    updateExpiration,
    countActiveSessions,
    generateRefreshToken,
    deleteAllUserSessions,
  };
}

export type SessionMethods = ReturnType<typeof createSessionMethods>;
