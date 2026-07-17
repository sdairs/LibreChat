import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';

import type { QueryOptions } from 'mongoose';
import type { SQL } from 'drizzle-orm';
import type {
  IToken,
  TokenCreateData,
  TokenDeleteResult,
  TokenQuery,
  TokenUpdateData,
} from '~/types';

import { getDb, getInsertTenantId, stripNulls } from '~/db';
import { tokens } from '~/db/schema';
import logger from '~/config/winston';

type TokenRow = typeof tokens.$inferSelect;

/**
 * Boundary cast mirroring mongoose `.lean<T>()`: a PG row is mapped to the lean-doc shape here and
 * presented as the P0 client-contract type (a mongoose `Document` subtype at the type level; a
 * plain object with string ids at runtime, which is exactly what the frozen surface consumers read).
 */
function toLean<T>(doc: object): T {
  return doc as T;
}

/** Maps a `tokens` row to the lean `IToken` read contract (`_id` string, `user_id` → `userId`). */
function toTokenDoc(row: TokenRow): IToken {
  return toLean<IToken>(
    stripNulls({
      _id: row.id,
      userId: row.userId,
      email: row.email,
      type: row.type,
      identifier: row.identifier,
      token: row.token,
      metadata: row.metadata,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      tenantId: row.tenantId,
    }),
  );
}

/** Sortable columns for `findToken`'s `options.sort` (mongoose sort object → drizzle `orderBy`). */
const TOKEN_SORT_COLUMNS = {
  createdAt: tokens.createdAt,
  updatedAt: tokens.updatedAt,
  expiresAt: tokens.expiresAt,
  email: tokens.email,
  type: tokens.type,
  identifier: tokens.identifier,
  token: tokens.token,
} as const;

function buildTokenOrderBy(sort: QueryOptions['sort']): SQL[] {
  if (sort == null || typeof sort !== 'object' || Array.isArray(sort)) {
    return [];
  }
  const order: SQL[] = [];
  for (const [field, direction] of Object.entries(sort)) {
    const column = TOKEN_SORT_COLUMNS[field as keyof typeof TOKEN_SORT_COLUMNS];
    if (!column) {
      continue;
    }
    const descending = direction === -1 || direction === 'desc' || direction === 'descending';
    order.push(descending ? desc(column) : asc(column));
  }
  return order;
}

/**
 * Condition for a token `identifier` query member. Preserves the Mongo behavior where a `RegExp`
 * matches by pattern (ported to the PG `~` operator), an explicit `null` matches absent identifiers,
 * and a string matches exactly.
 */
function identifierCondition(value: string | RegExp | null): SQL {
  if (value === null) {
    return isNull(tokens.identifier);
  }
  if (value instanceof RegExp) {
    return sql`${tokens.identifier} ~ ${value.source}`;
  }
  return eq(tokens.identifier, value);
}

/**
 * Factory function that takes the (now unused) mongoose instance and returns the token methods,
 * ported to Postgres. The `mongoose` param is retained for the frozen `createMethods` wiring and
 * is dropped by the final P2 cleanup agent.
 */
export function createTokenMethods(_mongoose: typeof import('mongoose')): {
  findToken: (query: TokenQuery, options?: QueryOptions) => Promise<IToken | null>;
  createToken: (tokenData: TokenCreateData) => Promise<IToken>;
  updateToken: (query: TokenQuery, updateData: TokenUpdateData) => Promise<IToken | null>;
  deleteTokens: (query: TokenQuery) => Promise<TokenDeleteResult>;
} {
  /**
   * Creates a new Token. `expiresAt` is derived from `expiresIn` (seconds). The stored email is NOT
   * normalized (asymmetric with `findToken`/`deleteTokens`, which lowercase the query — P0 capture).
   */
  async function createToken(tokenData: TokenCreateData): Promise<IToken> {
    try {
      const currentTime = new Date();
      const expiresAt = new Date(currentTime.getTime() + tokenData.expiresIn * 1000);
      const metadata =
        tokenData.metadata instanceof Map
          ? Object.fromEntries(tokenData.metadata)
          : tokenData.metadata;

      const [row] = await getDb()
        .insert(tokens)
        .values({
          userId: tokenData.userId == null ? null : String(tokenData.userId),
          email: tokenData.email,
          type: tokenData.type,
          identifier: tokenData.identifier,
          token: tokenData.token,
          metadata,
          createdAt: currentTime,
          expiresAt,
          tenantId: getInsertTenantId(),
        })
        .returning();

      return toTokenDoc(row);
    } catch (error) {
      logger.debug('An error occurred while creating token:', error);
      throw error;
    }
  }

  /**
   * Updates the first Token matching every provided query field (AND semantics), returning the
   * updated document or `null` when none matched. The query email is matched verbatim here.
   */
  async function updateToken(
    query: TokenQuery,
    updateData: TokenUpdateData,
  ): Promise<IToken | null> {
    try {
      const conditions: SQL[] = [];
      if (query.userId !== undefined) {
        conditions.push(eq(tokens.userId, String(query.userId)));
      }
      if (query.token !== undefined) {
        conditions.push(eq(tokens.token, query.token));
      }
      if (query.email !== undefined) {
        conditions.push(
          query.email === null ? isNull(tokens.email) : eq(tokens.email, query.email),
        );
      }
      if (query.type !== undefined) {
        conditions.push(query.type === null ? isNull(tokens.type) : eq(tokens.type, query.type));
      }
      if (query.identifier !== undefined) {
        conditions.push(identifierCondition(query.identifier));
      }

      const where = conditions.length ? and(...conditions) : sql`false`;

      const setValues: Partial<typeof tokens.$inferInsert> = {};
      if (updateData.email !== undefined) {
        setValues.email = updateData.email;
      }
      if (updateData.type !== undefined) {
        setValues.type = updateData.type;
      }
      if (updateData.identifier !== undefined) {
        setValues.identifier = updateData.identifier;
      }
      if (updateData.token !== undefined) {
        setValues.token = updateData.token;
      }
      if (updateData.metadata !== undefined) {
        setValues.metadata =
          updateData.metadata instanceof Map
            ? Object.fromEntries(updateData.metadata)
            : updateData.metadata;
      }
      if (updateData.expiresAt !== undefined) {
        setValues.expiresAt = updateData.expiresAt;
      }
      if (updateData.expiresIn !== undefined) {
        setValues.expiresAt = new Date(Date.now() + updateData.expiresIn * 1000);
      }

      if (Object.keys(setValues).length === 0) {
        const [row] = await getDb().select().from(tokens).where(where).limit(1);
        return row ? toTokenDoc(row) : null;
      }

      const [row] = await getDb().update(tokens).set(setValues).where(where).returning();
      return row ? toTokenDoc(row) : null;
    } catch (error) {
      logger.debug('An error occurred while updating token:', error);
      throw error;
    }
  }

  /** Deletes all Token documents matching every provided field (AND semantics). */
  async function deleteTokens(query: TokenQuery): Promise<TokenDeleteResult> {
    try {
      const conditions: SQL[] = [];
      if (query.userId !== undefined) {
        conditions.push(eq(tokens.userId, String(query.userId)));
      }
      if (query.token !== undefined) {
        conditions.push(eq(tokens.token, query.token));
      }
      if (query.email !== undefined) {
        conditions.push(
          query.email === null
            ? isNull(tokens.email)
            : eq(tokens.email, query.email.trim().toLowerCase()),
        );
      }
      if (query.type !== undefined) {
        conditions.push(query.type === null ? isNull(tokens.type) : eq(tokens.type, query.type));
      }
      if (query.identifier !== undefined) {
        conditions.push(identifierCondition(query.identifier));
      }

      if (conditions.length === 0) {
        throw new Error('At least one query parameter must be provided');
      }

      const deleted = await getDb()
        .delete(tokens)
        .where(and(...conditions))
        .returning({ id: tokens.id });

      return { deletedCount: deleted.length };
    } catch (error) {
      logger.debug('An error occurred while deleting tokens:', error);
      throw error;
    }
  }

  /**
   * Finds a Token document that matches the provided query. Email is normalized to lowercase for
   * case-insensitive matching (asymmetric with `createToken`, which stores it verbatim).
   */
  async function findToken(query: TokenQuery, options?: QueryOptions): Promise<IToken | null> {
    try {
      const conditions: SQL[] = [];
      if (query.userId) {
        conditions.push(eq(tokens.userId, String(query.userId)));
      }
      if (query.token) {
        conditions.push(eq(tokens.token, query.token));
      }
      if (query.email !== undefined) {
        conditions.push(
          query.email === null
            ? isNull(tokens.email)
            : eq(tokens.email, query.email.trim().toLowerCase()),
        );
      }
      if (query.type !== undefined) {
        conditions.push(query.type === null ? isNull(tokens.type) : eq(tokens.type, query.type));
      }
      if (query.identifier !== undefined) {
        conditions.push(identifierCondition(query.identifier));
      }

      const [row] = await getDb()
        .select()
        .from(tokens)
        .where(conditions.length ? and(...conditions) : undefined)
        .orderBy(...buildTokenOrderBy(options?.sort))
        .limit(1);

      return row ? toTokenDoc(row) : null;
    } catch (error) {
      logger.debug('An error occurred while finding token:', error);
      throw error;
    }
  }

  return {
    findToken,
    createToken,
    updateToken,
    deleteTokens,
  };
}

export type TokenMethods = ReturnType<typeof createTokenMethods>;
