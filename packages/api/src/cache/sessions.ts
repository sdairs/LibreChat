import { Store } from 'express-session';
import { Time } from 'librechat-data-provider';
import {
  getExpressSession,
  setExpressSession,
  touchExpressSession,
  destroyExpressSession,
  listExpressSessions,
  clearExpressSessions,
  countExpressSessions,
} from '@librechat/data-schemas';

import type { SessionData } from 'express-session';

/** Fallback session TTL when a cookie carries neither `expires` nor `maxAge`. */
const DEFAULT_SESSION_TTL_MS = Time.ONE_DAY;

/**
 * PostgreSQL-backed {@link Store} for the OpenID/SAML express-session middleware, replacing
 * `memorystore`. Sessions survive an app restart (the gap the in-memory store left for SSO), and
 * their rows live in `express_sessions`, purged by the P4 sweeper once expired.
 *
 * The row's absolute `expire` is derived from the session cookie (`cookie.expires`, else
 * `Date.now() + cookie.maxAge`, else {@link DEFAULT_SESSION_TTL_MS}); reads ignore expired rows.
 * All persistence goes through the tenant-unaware `expressSession` DAL methods.
 */
export class PgSessionStore extends Store {
  private readonly defaultTtlMs: number;

  constructor(options: { ttl?: number } = {}) {
    super();
    this.defaultTtlMs = options.ttl && options.ttl > 0 ? options.ttl : DEFAULT_SESSION_TTL_MS;
  }

  private expireFor(sess: SessionData): Date {
    const cookie = sess.cookie;
    if (cookie?.expires) {
      return new Date(cookie.expires);
    }
    const maxAge = cookie?.maxAge;
    const ttl = typeof maxAge === 'number' && maxAge > 0 ? maxAge : this.defaultTtlMs;
    return new Date(Date.now() + ttl);
  }

  get(sid: string, callback: (err: unknown, session?: SessionData | null) => void): void {
    getExpressSession<SessionData>(sid).then(
      (session) => callback(null, session),
      (err) => callback(err),
    );
  }

  set(sid: string, session: SessionData, callback?: (err?: unknown) => void): void {
    setExpressSession(sid, session, this.expireFor(session)).then(
      () => callback?.(),
      (err) => callback?.(err),
    );
  }

  touch(sid: string, session: SessionData, callback?: (err?: unknown) => void): void {
    touchExpressSession(sid, this.expireFor(session)).then(
      () => callback?.(),
      (err) => callback?.(err),
    );
  }

  destroy(sid: string, callback?: (err?: unknown) => void): void {
    destroyExpressSession(sid).then(
      () => callback?.(),
      (err) => callback?.(err),
    );
  }

  all(callback: (err: unknown, obj?: { [sid: string]: SessionData } | null) => void): void {
    listExpressSessions<SessionData>().then(
      (rows) => {
        const sessions: { [sid: string]: SessionData } = {};
        for (const row of rows) {
          sessions[row.sid] = row.sess;
        }
        callback(null, sessions);
      },
      (err) => callback(err),
    );
  }

  length(callback: (err: unknown, length?: number) => void): void {
    countExpressSessions().then(
      (count) => callback(null, count),
      (err) => callback(err),
    );
  }

  clear(callback?: (err?: unknown) => void): void {
    clearExpressSessions().then(
      () => callback?.(),
      (err) => callback?.(err),
    );
  }
}
