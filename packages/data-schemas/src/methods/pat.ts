import { and, desc, eq } from 'drizzle-orm';
import { PAT_PREFIX } from 'librechat-data-provider';

import type { PatCreateResult, PatCreateData, PatListItem } from '~/types';

import { personalAccessTokens, publicPersonalAccessTokensColumns } from '~/db/schema';
import { getDb, getInsertTenantId, newId } from '~/db';
import { hashToken, getRandomValues } from '~/crypto';
import logger from '~/config/winston';

const PAT_RANDOM_BYTES = 32;
const PAT_PREFIX_DISPLAY_LENGTH = 12;

/** Only re-touch `last_used_at` when it is null or older than this, to keep the hot path cheap. */
const LAST_USED_TOUCH_THRESHOLD_MS = 5 * 60 * 1000;

export function createPatMethods(): {
  createPat: (data: PatCreateData) => Promise<PatCreateResult>;
  validatePat: (token: string) => Promise<{ userId: string; patId: string } | null>;
  listPats: (userId: string) => Promise<PatListItem[]>;
  deletePat: (patId: string, userId: string) => Promise<boolean>;
  deleteAllPats: (userId: string) => Promise<number>;
} {
  async function generatePat(): Promise<{ token: string; keyHash: string; keyPrefix: string }> {
    const randomPart = await getRandomValues(PAT_RANDOM_BYTES);
    const token = `${PAT_PREFIX}${randomPart}`;
    const keyHash = await hashToken(token);
    const keyPrefix = token.slice(0, PAT_PREFIX_DISPLAY_LENGTH);
    return { token, keyHash, keyPrefix };
  }

  function toListItem(row: {
    id: string;
    name: string;
    keyPrefix: string;
    lastUsedAt: Date | null;
    expiresAt: Date | null;
    createdAt: Date;
  }): PatListItem {
    return {
      id: row.id,
      name: row.name,
      keyPrefix: row.keyPrefix,
      lastUsedAt: row.lastUsedAt ?? undefined,
      expiresAt: row.expiresAt ?? undefined,
      createdAt: row.createdAt,
    };
  }

  async function createPat(data: PatCreateData): Promise<PatCreateResult> {
    try {
      const { token, keyHash, keyPrefix } = await generatePat();

      const rows = await getDb()
        .insert(personalAccessTokens)
        .values({
          id: newId(),
          userId: String(data.userId),
          name: data.name,
          keyHash,
          keyPrefix,
          expiresAt: data.expiresAt ?? null,
          tenantId: getInsertTenantId(),
        })
        .returning(publicPersonalAccessTokensColumns);

      const row = rows[0];
      return {
        id: row.id,
        name: row.name,
        keyPrefix,
        token,
        createdAt: row.createdAt,
        expiresAt: row.expiresAt ?? undefined,
      };
    } catch (error) {
      logger.error('[createPat] Error creating personal access token:', error);
      throw error;
    }
  }

  function touchLastUsed(patId: string, lastUsedAt: Date | null): void {
    const now = Date.now();
    if (lastUsedAt && now - new Date(lastUsedAt).getTime() < LAST_USED_TOUCH_THRESHOLD_MS) {
      return;
    }
    void getDb()
      .update(personalAccessTokens)
      .set({ lastUsedAt: new Date(now) })
      .where(eq(personalAccessTokens.id, patId))
      .catch((error) => logger.error('[validatePat] Error touching last_used_at:', error));
  }

  async function validatePat(token: string): Promise<{ userId: string; patId: string } | null> {
    try {
      if (!token.startsWith(PAT_PREFIX)) {
        return null;
      }
      const keyHash = await hashToken(token);

      const rows = await getDb()
        .select({
          id: personalAccessTokens.id,
          userId: personalAccessTokens.userId,
          expiresAt: personalAccessTokens.expiresAt,
          lastUsedAt: personalAccessTokens.lastUsedAt,
        })
        .from(personalAccessTokens)
        .where(eq(personalAccessTokens.keyHash, keyHash))
        .limit(1);

      if (rows.length === 0) {
        return null;
      }

      const row = rows[0];
      if (row.expiresAt && new Date(row.expiresAt) < new Date()) {
        return null;
      }

      touchLastUsed(row.id, row.lastUsedAt);

      return { userId: row.userId, patId: row.id };
    } catch (error) {
      logger.error('[validatePat] Error validating personal access token:', error);
      return null;
    }
  }

  async function listPats(userId: string): Promise<PatListItem[]> {
    try {
      const rows = await getDb()
        .select(publicPersonalAccessTokensColumns)
        .from(personalAccessTokens)
        .where(eq(personalAccessTokens.userId, String(userId)))
        .orderBy(desc(personalAccessTokens.createdAt));
      return rows.map(toListItem);
    } catch (error) {
      logger.error('[listPats] Error listing personal access tokens:', error);
      throw error;
    }
  }

  async function deletePat(patId: string, userId: string): Promise<boolean> {
    try {
      const rows = await getDb()
        .delete(personalAccessTokens)
        .where(
          and(
            eq(personalAccessTokens.id, String(patId)),
            eq(personalAccessTokens.userId, String(userId)),
          ),
        )
        .returning({ id: personalAccessTokens.id });
      return rows.length > 0;
    } catch (error) {
      logger.error('[deletePat] Error deleting personal access token:', error);
      throw error;
    }
  }

  async function deleteAllPats(userId: string): Promise<number> {
    try {
      const rows = await getDb()
        .delete(personalAccessTokens)
        .where(eq(personalAccessTokens.userId, String(userId)))
        .returning({ id: personalAccessTokens.id });
      return rows.length;
    } catch (error) {
      logger.error('[deleteAllPats] Error deleting all personal access tokens:', error);
      throw error;
    }
  }

  return {
    createPat,
    validatePat,
    listPats,
    deletePat,
    deleteAllPats,
  };
}

export type PatMethods = ReturnType<typeof createPatMethods>;
